// Route a task to a provider, model, effort and mode. The task type comes
// from keywords in the task text and from flags (read-only, verification
// commands); the model comes from the editable cost table in models.json,
// preferring the cheapest suitable family whose quota group still has room
// according to `agy quota` (cached for a few minutes).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT, emitJson, fail } from '../cli.mjs';
import { resolveCacheDirForIo } from '../host-env.mjs';
import { atomicWriteFile } from '../journal.mjs';
import { readJsonSafe } from '../util.mjs';
import { parseFlags } from './args.mjs';
import { runAgySubcommand } from './child-run.mjs';

export const ROUTER_CONFIG_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'models.json');
export const TASK_TYPES = Object.freeze(['review', 'research', 'implement', 'refactor', 'test-fix', 'docs']);
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const QUOTA_CACHE_NAME = 'router-quota.json';

/** @type {Record<string, {re: RegExp, weight: number}[]>} */
const KEYWORDS = {
  review: [
    { re: /\b(?:review|audit|second opinion|critique|look over|sanity[- ]check|code review)\b/gi, weight: 3 },
    { re: /\b(?:find (?:bugs|issues|problems)|regressions?|vulnerabilit(?:y|ies))\b/gi, weight: 2 },
  ],
  research: [
    { re: /\b(?:research|investigate|look up|find out|compare|survey|what is|how does|which (?:library|version))\b/gi, weight: 3 },
    { re: /\b(?:upstream|release notes|changelog of|api reference|best practice)\b/gi, weight: 1 },
  ],
  'test-fix': [
    { re: /\b(?:failing tests?|test failures?|fix (?:the )?(?:failing )?tests?|flaky|broken build|ci (?:is )?(?:red|failing)|make (?:the )?tests? pass)\b/gi, weight: 4 },
    { re: /\b(?:assertion|stack trace|traceback|exit code [1-9])\b/gi, weight: 1 },
  ],
  refactor: [
    { re: /\b(?:refactor|restructure|rename|extract|split (?:up|into)|clean ?up|simplify|deduplicate|move .+ into)\b/gi, weight: 3 },
  ],
  docs: [
    { re: /\b(?:readme|documentation|docs?|changelog|docstrings?|comments?|typos?|user guide)\b/gi, weight: 2 },
    { re: /\b(?:document|write up|explain in the)\b/gi, weight: 1 },
  ],
  implement: [
    { re: /\b(?:implement|add|build|create|support|introduce|wire up|write a)\b/gi, weight: 1 },
  ],
};

// Ties break toward the narrower task type.
const TIE_ORDER = ['test-fix', 'review', 'refactor', 'docs', 'research', 'implement'];

/**
 * @typedef {{id: string, provider: string, quota_group: string, cost_tier: number, slug: string, efforts: string[]}} Family
 * @typedef {{mode: 'read-only'|'write', effort: string, allow_url?: boolean, prefer: string[]}} TaskTypeRule
 * @typedef {{version: number, default_provider: string, families: Family[], task_types: Record<string, TaskTypeRule>, quota: {low_fraction: number, exhausted_fraction: number, cache_seconds: number}}} RouterConfig
 * @typedef {{source: 'live'|'cache'|'skipped'|'unavailable', groups: Record<string, {name: string, remaining: number}>, error?: string|null}} QuotaInfo
 */

/**
 * Load and check the cost table.
 * @param {string} [file]
 * @returns {RouterConfig}
 */
export function loadRouterConfig(file = ROUTER_CONFIG_FILE) {
  const res = readJsonSafe(file, { requireObject: true });
  if (!res.ok || !res.exists || res.empty) fail(`Cannot read router config ${file}: ${res.message || 'missing or empty'}`);
  const cfg = /** @type {RouterConfig} */ (res.data);
  if (!Array.isArray(cfg.families) || cfg.families.length === 0) fail('Router config needs a non-empty "families" array');
  const ids = new Set();
  for (const f of cfg.families) {
    if (!f || typeof f.id !== 'string' || typeof f.slug !== 'string' || !Array.isArray(f.efforts) || f.efforts.length === 0) {
      fail('Each router family needs id, slug and a non-empty efforts list');
    }
    if (typeof f.cost_tier !== 'number' || f.cost_tier < 0) fail(`Router family ${f.id} needs a numeric cost_tier`);
    if (f.efforts.some((e) => !EFFORT_ORDER.includes(e))) fail(`Router family ${f.id} lists an unknown effort`);
    ids.add(f.id);
  }
  if (!cfg.task_types || typeof cfg.task_types !== 'object') fail('Router config needs "task_types"');
  for (const type of TASK_TYPES) {
    const rule = cfg.task_types[type];
    if (!rule || !Array.isArray(rule.prefer) || rule.prefer.length === 0) fail(`Router config needs task_types.${type}.prefer`);
    for (const id of rule.prefer) if (!ids.has(id)) fail(`task_types.${type}.prefer names unknown family ${id}`);
    if (rule.mode !== 'read-only' && rule.mode !== 'write') fail(`task_types.${type}.mode must be read-only or write`);
    if (!EFFORT_ORDER.includes(rule.effort)) fail(`task_types.${type}.effort is not a known effort`);
  }
  const q = cfg.quota || /** @type {any} */ ({});
  cfg.quota = {
    low_fraction: typeof q.low_fraction === 'number' ? q.low_fraction : 0.2,
    exhausted_fraction: typeof q.exhausted_fraction === 'number' ? q.exhausted_fraction : 0.02,
    cache_seconds: typeof q.cache_seconds === 'number' ? q.cache_seconds : 600,
  };
  cfg.default_provider = typeof cfg.default_provider === 'string' ? cfg.default_provider : 'agy';
  return cfg;
}

/**
 * Classify a task by keywords and flags.
 * @param {string} text
 * @param {{readOnly?: boolean, hasVerify?: boolean}} [hints]
 * @returns {{type: string, scores: Record<string, number>, matched: Record<string, string[]>}}
 */
export function classifyTask(text, { readOnly = false, hasVerify = false } = {}) {
  /** @type {Record<string, number>} */
  const scores = {};
  /** @type {Record<string, string[]>} */
  const matched = {};
  for (const type of TASK_TYPES) {
    scores[type] = 0;
    matched[type] = [];
    for (const { re, weight } of KEYWORDS[type]) {
      for (const m of String(text || '').matchAll(re)) {
        scores[type] += weight;
        if (matched[type].length < 5) matched[type].push(m[0].toLowerCase());
      }
    }
  }
  if (readOnly) {
    scores.review += 2;
    scores.research += 2;
    for (const t of ['implement', 'refactor', 'test-fix', 'docs']) scores[t] = Math.min(scores[t], 0);
  }
  if (hasVerify) scores['test-fix'] += 1;
  let best = 'implement';
  let bestScore = 0;
  for (const type of TIE_ORDER) {
    if (scores[type] > bestScore) { best = type; bestScore = scores[type]; }
  }
  if (readOnly && best !== 'review' && best !== 'research') best = 'review';
  return { type: best, scores, matched };
}

/**
 * Map a usage group name from `agy quota` to a quota_group key.
 * @param {string} name
 * @returns {string|null}
 */
function quotaGroupKey(name) {
  if (/gemini/i.test(name)) return 'gemini';
  if (/claude|gpt/i.test(name)) return 'claude';
  return null;
}

/**
 * Remaining quota per group from a `quota` envelope: the smallest remaining
 * fraction across the group's windows.
 * @param {any} envelope
 * @returns {Record<string, {name: string, remaining: number}>}
 */
export function parseQuotaGroups(envelope) {
  /** @type {Record<string, {name: string, remaining: number}>} */
  const out = {};
  const groups = envelope?.usage?.parsed?.command?.data?.groups;
  if (!Array.isArray(groups)) return out;
  for (const g of groups) {
    const key = typeof g?.name === 'string' ? quotaGroupKey(g.name) : null;
    if (!key || !Array.isArray(g.buckets)) continue;
    const fractions = g.buckets.map((/** @type {any} */ b) => b?.remaining_fraction).filter((/** @type {any} */ v) => typeof v === 'number');
    if (fractions.length === 0) continue;
    const remaining = Math.min(...fractions);
    if (!out[key] || remaining < out[key].remaining) out[key] = { name: g.name, remaining };
  }
  return out;
}

/**
 * Remaining quota, from the cache when fresh, otherwise from `agy quota`.
 * @param {{cacheSeconds: number, env?: NodeJS.ProcessEnv}} opts
 * @returns {Promise<QuotaInfo>}
 */
export async function fetchQuota({ cacheSeconds, env = process.env }) {
  /** @type {string|null} */
  let cacheFile = null;
  try {
    const dir = resolveCacheDirForIo(env);
    if (dir) cacheFile = path.join(dir, QUOTA_CACHE_NAME);
  } catch {}
  if (cacheFile && cacheSeconds > 0) {
    const cached = readJsonSafe(cacheFile, { requireObject: true });
    const data = cached.ok && cached.exists ? cached.data : null;
    if (data && typeof data.fetched_at === 'number' && Date.now() - data.fetched_at < cacheSeconds * 1000 && data.groups) {
      return { source: 'cache', groups: data.groups };
    }
  }
  const res = await runAgySubcommand('quota', [], { env, timeoutMs: 90000 });
  if (!res.json) return { source: 'unavailable', groups: {}, error: res.spawnError || 'quota printed no JSON' };
  const groups = parseQuotaGroups(res.json);
  if (res.json.status === 'QUOTA_EXHAUSTED' && Object.keys(groups).length === 0) {
    return { source: 'live', groups: { gemini: { name: 'all', remaining: 0 }, claude: { name: 'all', remaining: 0 } } };
  }
  if (cacheFile && Object.keys(groups).length > 0) {
    try { atomicWriteFile(cacheFile, `${JSON.stringify({ fetched_at: Date.now(), groups })}\n`); } catch {}
  }
  return { source: 'live', groups, error: res.json.ok ? null : res.json.error ?? null };
}

/**
 * @param {Family} family
 * @param {string} wanted
 * @param {number} lower how many levels to step down
 * @returns {string}
 */
function pickEffort(family, wanted, lower) {
  let idx = Math.max(0, EFFORT_ORDER.indexOf(wanted) - lower);
  while (idx > 0 && !family.efforts.includes(EFFORT_ORDER[idx])) idx -= 1;
  const effort = EFFORT_ORDER[idx];
  return family.efforts.includes(effort) ? effort : family.efforts[0];
}

/**
 * Recommend a route for a task.
 * @param {{text: string, readOnly?: boolean, hasVerify?: boolean, taskType?: string|null, quota?: QuotaInfo|null, config: RouterConfig}} input
 */
export function decideRoute({ text, readOnly = false, hasVerify = false, taskType = null, quota = null, config }) {
  const cls = taskType && TASK_TYPES.includes(taskType)
    ? { type: taskType, scores: {}, matched: {} }
    : classifyTask(text, { readOnly, hasVerify });
  const rule = config.task_types[cls.type];
  const families = new Map(config.families.map((f) => [f.id, f]));
  const groups = quota?.groups || {};
  /** @type {string[]} */
  const reasons = [];
  const words = cls.matched[cls.type] || [];
  reasons.push(taskType ? `task type ${cls.type} was given` : `classified as ${cls.type}${words.length ? ` (matched: ${words.join(', ')})` : ' (no stronger keyword match)'}`);

  const candidates = rule.prefer.map((id) => {
    const family = /** @type {Family} */ (families.get(id));
    const remaining = groups[family.quota_group]?.remaining ?? null;
    let state = 'unknown';
    if (remaining !== null) {
      if (remaining <= config.quota.exhausted_fraction) state = 'exhausted';
      else if (remaining < config.quota.low_fraction) state = 'low';
      else state = 'ok';
    }
    return { family, remaining, state };
  });
  for (const c of candidates) {
    reasons.push(`${c.family.id} (cost tier ${c.family.cost_tier}, ${c.family.quota_group} quota ${c.remaining === null ? 'unknown' : `${Math.round(c.remaining * 100)}% left`})`);
  }
  let choice = candidates.find((c) => c.state === 'ok' || c.state === 'unknown') || candidates.find((c) => c.state === 'low') || null;
  if (!choice) {
    const fallback = config.families
      .map((family) => ({ family, remaining: groups[family.quota_group]?.remaining ?? null }))
      .filter((c) => c.remaining === null || c.remaining > config.quota.exhausted_fraction)
      .sort((a, b) => a.family.cost_tier - b.family.cost_tier)[0];
    if (fallback) {
      choice = { ...fallback, state: 'fallback' };
      reasons.push(`every preferred family is out of quota; falling back to ${fallback.family.id}`);
    }
  }
  if (!choice) {
    return { ok: false, task_type: cls.type, reasons, error: 'No model family has quota left. Hint: wait for the quota windows to reset.' };
  }
  const lower = choice.state === 'low' ? 1 : 0;
  if (lower) reasons.push(`${choice.family.quota_group} quota is low, so effort is lowered one step`);
  const effort = pickEffort(choice.family, rule.effort, lower);
  const model = choice.family.slug.replace('{effort}', effort);
  const provider = choice.family.provider || config.default_provider;
  const runArgs = [
    ...(provider !== config.default_provider ? ['--provider', provider] : []),
    '--model', model,
    ...(rule.mode === 'read-only' ? ['--read-only'] : []),
    ...(rule.mode === 'read-only' && rule.allow_url ? ['--allow-url'] : []),
  ];
  return {
    ok: true,
    task_type: cls.type,
    provider,
    family: choice.family.id,
    model,
    effort,
    mode: rule.mode,
    allow_url: Boolean(rule.allow_url),
    cost_tier: choice.family.cost_tier,
    quota_state: choice.state,
    scores: cls.scores,
    alternatives: candidates.filter((c) => c !== choice).map((c) => ({ family: c.family.id, state: c.state })),
    run_args: runArgs,
    reasons,
  };
}

/**
 * Route a task, fetching quota unless told not to.
 * @param {{text: string, readOnly?: boolean, hasVerify?: boolean, taskType?: string|null, noQuota?: boolean, configFile?: string|null, env?: NodeJS.ProcessEnv}} input
 */
export async function routeTask({ text, readOnly = false, hasVerify = false, taskType = null, noQuota = false, configFile = null, env = process.env }) {
  const config = loadRouterConfig(configFile || ROUTER_CONFIG_FILE);
  /** @type {QuotaInfo} */
  const quota = noQuota ? { source: 'skipped', groups: {} } : await fetchQuota({ cacheSeconds: config.quota.cache_seconds, env });
  const decision = decideRoute({ text, readOnly, hasVerify, taskType, quota, config });
  return { ...decision, quota };
}

const ROUTE_FLAGS = {
  '--task': { type: 'string', key: 'task' },
  '--task-file': { type: 'string', key: 'taskFile' },
  '--type': { type: 'string', key: 'type' },
  '--read-only': { type: 'bool', key: 'readOnly' },
  '--verify': { type: 'multi', key: 'verify' },
  '--no-quota': { type: 'bool', key: 'noQuota' },
  '--config': { type: 'string', key: 'config' },
  '--json': { type: 'bool', key: 'json' },
};

/**
 * `route` subcommand.
 * @param {string[]} rest
 * @returns {Promise<number>}
 */
export async function cmdRoute(rest) {
  const { opts, passthrough, pretty } = parseFlags(rest, /** @type {any} */ (ROUTE_FLAGS), 'route');
  if (passthrough.length > 0) fail('route takes no run flags');
  if (opts.task !== null && opts.taskFile !== null) fail('Specify only one of --task and --task-file');
  let text = opts.task;
  if (opts.taskFile !== null) {
    try { text = fs.readFileSync(opts.taskFile, 'utf8'); } catch (err) { fail(`Cannot read --task-file: ${err.message}`); }
  }
  if (typeof text !== 'string' || !text.trim()) fail('Missing task text: pass --task "<text>" or --task-file <path>');
  if (opts.type !== null && !TASK_TYPES.includes(opts.type)) fail(`--type must be one of ${TASK_TYPES.join(', ')}`);
  const result = await routeTask({
    text,
    readOnly: opts.readOnly,
    hasVerify: opts.verify.length > 0,
    taskType: opts.type,
    noQuota: opts.noQuota,
    configFile: opts.config,
  });
  const exitCode = result.ok ? EXIT.SUCCESS : EXIT.QUOTA_EXHAUSTED;
  const envelope = { ...result, status: result.ok ? 'SUCCESS' : 'QUOTA_EXHAUSTED', exit_code: exitCode };
  if (opts.json || !process.stdout.isTTY) {
    emitJson(envelope, pretty);
  } else if (result.ok && result.run_args) {
    process.stdout.write(`${result.task_type}: ${result.provider} ${result.model} (${result.mode}, effort ${result.effort})\n  run flags: ${result.run_args.join(' ')}\n${result.reasons.map((r) => `  - ${r}`).join('\n')}\n`);
  } else {
    process.stdout.write(`${result.error}\n`);
  }
  return exitCode;
}
