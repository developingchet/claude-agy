// Route a task to a model, effort and mode. The task type comes
// from keywords in the task text and from flags (read-only, verification
// commands); the model comes from the editable cost table in models.json,
// preferring the cheapest suitable family whose quota group still has room
// according to `agy quota` (cached for a few minutes).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT, emitJson, fail } from '../cli.mjs';
import { parseQuotaGroups, readQuotaCache, writeQuotaCache } from '../budget/quota.mjs';
import { getCacheDir } from '../models.mjs';
import { readJsonSafe } from '../util.mjs';
import { parseFlags } from './args.mjs';
import { runAgySubcommand } from './child-run.mjs';

export const ROUTER_CONFIG_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'models.json');
export const TASK_TYPES = Object.freeze(['review', 'research', 'implement', 'refactor', 'test-fix', 'docs']);
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const PRICE_KEYS = ['input', 'output', 'thinking', 'cache_read'];

export { parseQuotaGroups };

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
 * @typedef {{input: number, output: number, thinking?: number, cache_read?: number}} FamilyPrice USD per million tokens
 * @typedef {{id: string, quota_group: string, cost_tier: number, slug: string, efforts: string[], price_usd_per_mtok?: FamilyPrice}} Family
 * `cost_tier` is derived from the price when the load runs; it is never read from the file.
 * @typedef {{mode: 'read-only'|'write', effort: string, allow_url?: boolean, prefer: string[]}} TaskTypeRule
 * @typedef {{version: number, families: Family[], task_types: Record<string, TaskTypeRule>, quota: {low_fraction: number, exhausted_fraction: number, cache_seconds: number, budget_cache_seconds: number}}} RouterConfig
 * @typedef {{source: 'live'|'cache'|'skipped'|'unavailable', groups: Record<string, {name: string, remaining: number}>, error?: string|null}} QuotaInfo
 */

/**
 * A family price needs input and output rates; thinking and cache_read are
 * optional. Every rate is a non-negative number of USD per million tokens.
 * @param {Family} f
 */
function checkPrice(f) {
  const price = /** @type {Record<string, unknown>} */ (f.price_usd_per_mtok);
  if (!price || typeof price !== 'object' || Array.isArray(price)) fail(`Router family ${f.id}: price_usd_per_mtok must be an object`);
  for (const [key, value] of Object.entries(price)) {
    if (!PRICE_KEYS.includes(key)) fail(`Router family ${f.id}: unknown price key ${key}`);
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) fail(`Router family ${f.id}: price ${key} must be a number >= 0`);
  }
  if (typeof price.input !== 'number' || typeof price.output !== 'number') fail(`Router family ${f.id}: price_usd_per_mtok needs input and output`);
}

/**
 * The cheaper of two families is the one with the lower list price for a
 * million input plus a million output tokens. Tiers are dense ranks from 1,
 * so families at the same price share a tier; a family without a price
 * ranks after every priced family.
 * @param {Family[]} families
 */
export function assignCostTiers(families) {
  const blended = (/** @type {Family} */ f) => (f.price_usd_per_mtok ? f.price_usd_per_mtok.input + f.price_usd_per_mtok.output : null);
  const prices = [...new Set(families.map(blended).filter((v) => v !== null))].sort((a, b) => a - b);
  for (const f of families) {
    const price = blended(f);
    f.cost_tier = price === null ? prices.length + 1 : prices.indexOf(price) + 1;
  }
}

/**
 * Validate a single router model family entry.
 * @param {any} f
 */
export function validateFamily(f) {
  if (!f || typeof f.id !== 'string' || !f.id.trim() || typeof f.slug !== 'string' || !f.slug.trim() || !Array.isArray(f.efforts) || f.efforts.length === 0) {
    fail('Each router family needs id, slug and a non-empty efforts list');
  }
  if (typeof f.quota_group !== 'string' || !f.quota_group.trim()) {
    fail(`Router family ${f.id} needs a non-empty quota_group`);
  }
  if (f.efforts.some((e) => !EFFORT_ORDER.includes(e))) fail(`Router family ${f.id} lists an unknown effort`);
  if (f.price_usd_per_mtok !== undefined) checkPrice(f);
}

/**
 * Read cached `agy models` slugs without spawning `agy`.
 * Returns null when no usable cache file exists.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[] | null}
 */
export function readCachedModelSlugs(env = process.env) {
  const cacheDir = getCacheDir({ env });
  const cacheFile = path.join(cacheDir, 'models.json');
  const res = readJsonSafe(cacheFile, { requireObject: true });
  if (!res.ok || !res.exists || res.empty) return null;
  const models = /** @type {any} */ (res.data)?.models;
  if (!Array.isArray(models) || models.length === 0) return null;
  /** @type {string[]} */
  const slugs = [];
  for (const entry of models) {
    const slug = typeof entry === 'string' ? entry : (entry && typeof entry.id === 'string' ? entry.id : (entry && typeof entry.slug === 'string' ? entry.slug : ''));
    if (slug && slug.trim()) slugs.push(slug.trim());
  }
  return slugs.length > 0 ? slugs : null;
}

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
    validateFamily(f);
    ids.add(f.id);
  }
  assignCostTiers(cfg.families);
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
    budget_cache_seconds: typeof q.budget_cache_seconds === 'number' && q.budget_cache_seconds >= 0 ? q.budget_cache_seconds : 3600,
  };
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
 * Remaining quota, from the cache when fresh, otherwise from `agy quota`.
 * @param {{cacheSeconds: number, env?: NodeJS.ProcessEnv}} opts
 * @returns {Promise<QuotaInfo>}
 */
export async function fetchQuota({ cacheSeconds, env = process.env }) {
  if (cacheSeconds > 0) {
    const cached = readQuotaCache(env);
    if (cached && cached.ageSeconds < cacheSeconds) return { source: 'cache', groups: cached.groups };
  }
  const res = await runAgySubcommand('quota', [], { env, timeoutMs: 90000 });
  if (!res.json) return { source: 'unavailable', groups: {}, error: res.spawnError || 'quota printed no JSON' };
  const groups = parseQuotaGroups(res.json);
  if (res.json.status === 'QUOTA_EXHAUSTED' && Object.keys(groups).length === 0) {
    return { source: 'live', groups: { gemini: { name: 'all', remaining: 0 }, claude: { name: 'all', remaining: 0 } } };
  }
  writeQuotaCache(groups, env);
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
 * Pick the requested effort for a family, preferring the closest effort whose
 * resolved slug is present in `availableSet` when a live model cache is given.
 * @param {Family} family
 * @param {string} wanted
 * @param {number} lower
 * @param {Set<string> | null} availableSet
 * @returns {{ effort: string, model: string, matchedAvailable: boolean }}
 */
function pickEffortForAvailable(family, wanted, lower, availableSet) {
  const preferred = pickEffort(family, wanted, lower);
  const preferredModel = family.slug.replace('{effort}', preferred);
  if (!availableSet || availableSet.has(preferredModel.toLowerCase())) {
    return { effort: preferred, model: preferredModel, matchedAvailable: true };
  }
  const targetIdx = EFFORT_ORDER.indexOf(preferred);
  const ranked = [...family.efforts]
    .sort((a, b) => Math.abs(EFFORT_ORDER.indexOf(a) - targetIdx) - Math.abs(EFFORT_ORDER.indexOf(b) - targetIdx));
  for (const effort of ranked) {
    const candidate = family.slug.replace('{effort}', effort);
    if (availableSet.has(candidate.toLowerCase())) {
      return { effort, model: candidate, matchedAvailable: true };
    }
  }
  return { effort: preferred, model: preferredModel, matchedAvailable: false };
}

/**
 * Recommend a route for a task.
 * @param {{text: string, readOnly?: boolean, hasVerify?: boolean, taskType?: string|null, quota?: QuotaInfo|null, config: RouterConfig, availableModels?: readonly string[] | null}} input
 */
export function decideRoute({ text, readOnly = false, hasVerify = false, taskType = null, quota = null, config, availableModels = null }) {
  const cls = taskType && TASK_TYPES.includes(taskType)
    ? { type: taskType, scores: {}, matched: {} }
    : classifyTask(text, { readOnly, hasVerify });
  const rule = config.task_types[cls.type];
  const families = new Map(config.families.map((f) => [f.id, f]));
  const groups = quota?.groups || {};
  const availableSet = Array.isArray(availableModels) && availableModels.length > 0
    ? new Set(availableModels.map((m) => String(m).trim().toLowerCase()).filter(Boolean))
    : null;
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
    const lower = state === 'low' ? 1 : 0;
    const picked = pickEffortForAvailable(family, rule.effort, lower, availableSet);
    return { family, remaining, state, picked };
  });
  for (const c of candidates) {
    reasons.push(`${c.family.id} (cost tier ${c.family.cost_tier}, ${c.family.quota_group} quota ${c.remaining === null ? 'unknown' : `${Math.round(c.remaining * 100)}% left`})`);
  }
  const hasAvailableMatch = (c) => !availableSet || c.picked.matchedAvailable;
  let choice = candidates.find((c) => hasAvailableMatch(c) && (c.state === 'ok' || c.state === 'unknown'))
    || candidates.find((c) => hasAvailableMatch(c) && c.state === 'low')
    || null;
  if (!choice) {
    const allFamilies = config.families
      .map((family) => ({
        family,
        remaining: groups[family.quota_group]?.remaining ?? null,
        picked: pickEffortForAvailable(family, rule.effort, 0, availableSet),
      }))
      .filter((c) => c.remaining === null || c.remaining > config.quota.exhausted_fraction);
    const availableFallback = availableSet
      ? allFamilies
        .filter((c) => c.picked.matchedAvailable)
        .sort((a, b) => a.family.cost_tier - b.family.cost_tier)[0]
      : null;
    const fallback = availableFallback || allFamilies.sort((a, b) => a.family.cost_tier - b.family.cost_tier)[0];
    if (fallback) {
      choice = { ...fallback, state: availableFallback ? 'fallback' : 'fallback' };
      reasons.push(availableFallback
        ? `no preferred family matched cached agy models; falling back to ${fallback.family.id}`
        : `every preferred family is out of quota; falling back to ${fallback.family.id}`);
    }
  }
  if (!choice) {
    return { ok: false, task_type: cls.type, reasons, error: 'No model family has quota left. Hint: wait for the quota windows to reset.' };
  }
  if (choice.state === 'low') reasons.push(`${choice.family.quota_group} quota is low, so effort is lowered one step`);
  const { effort, model } = choice.picked;
  if (availableSet && choice.picked.matchedAvailable) {
    const defaultModel = choice.family.slug.replace('{effort}', pickEffort(choice.family, rule.effort, choice.state === 'low' ? 1 : 0));
    if (model !== defaultModel) {
      reasons.push(`selected ${model} from cached agy models (${defaultModel} is not listed)`);
    }
  }
  const runArgs = [
    '--model', model,
    ...(rule.mode === 'read-only' ? ['--read-only'] : []),
    ...(rule.mode === 'read-only' && rule.allow_url ? ['--allow-url'] : []),
  ];
  return {
    ok: true,
    task_type: cls.type,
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
 * @param {{text: string, readOnly?: boolean, hasVerify?: boolean, taskType?: string|null, noQuota?: boolean, configFile?: string|null, availableModels?: readonly string[] | null, env?: NodeJS.ProcessEnv}} input
 */
export async function routeTask({ text, readOnly = false, hasVerify = false, taskType = null, noQuota = false, configFile = null, availableModels = undefined, env = process.env }) {
  const config = loadRouterConfig(configFile || ROUTER_CONFIG_FILE);
  /** @type {QuotaInfo} */
  const quota = noQuota ? { source: 'skipped', groups: {} } : await fetchQuota({ cacheSeconds: config.quota.cache_seconds, env });
  const resolvedModels = availableModels === undefined ? readCachedModelSlugs(env) : availableModels;
  const decision = decideRoute({ text, readOnly, hasVerify, taskType, quota, config, availableModels: resolvedModels });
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
    process.stdout.write(`${result.task_type}: ${result.model} (${result.mode}, effort ${result.effort})\n  run flags: ${result.run_args.join(' ')}\n${result.reasons.map((r) => `  - ${r}`).join('\n')}\n`);
  } else {
    process.stdout.write(`${result.error}\n`);
  }
  return exitCode;
}
