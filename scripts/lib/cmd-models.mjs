import path from 'node:path';
import { resolveAgyBinary, runQuickSync } from './binary.mjs';
import { parseQuotaGroups, writeQuotaCache } from './budget/quota.mjs';
import { QUOTA_RE } from './classify.mjs';
import { ANSI_ESCAPE_RE, EXIT, emitJson, fail, stripFormatFlags } from './cli.mjs';
import { buildCleanEnv, getEffectiveHomeDir, resolveCacheDirForIo } from './host-env.mjs';
import { computeModelsFingerprint, loadModelsCache, saveModelsCache } from './models.mjs';
import { AGY_STATE_DIR_RE, AUTH_RE, HOST_SANDBOX_RE } from './util.mjs';

export function parseModelsOutput(rawText) {
  const cleaned = String(rawText || '').replace(ANSI_ESCAPE_RE, '');
  const models = [];
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^Fetching available models/i.test(line) || /^Available models:?$/i.test(line) || /^[-=]+$/.test(line)) continue;
    const pair = /^([A-Za-z0-9][A-Za-z0-9._:/-]*)(?:\t+|\s{2,})(.+)$/.exec(line);
    if (pair) models.push({ slug: pair[1], name: pair[2].trim() });
    else if (!/\s/.test(line) && /[-_/.]/.test(line)) models.push({ slug: line, name: line });
    else models.push({ slug: null, name: line });
  }
  return models;
}

export async function cmdModels(rest = []) {
  const { args: allArgs, pretty } = stripFormatFlags(rest, Boolean(process.stdout.isTTY));
  // Loaded on demand: the provider registry imports this module.
  const { extractProviderFlag, providerModelCatalog } = await import('./providers/commands.mjs');
  const { provider, rest: args } = extractProviderFlag(allArgs);
  if (provider !== null && provider !== 'agy') {
    if (args.length > 0) fail(`Unexpected arguments for models: ${args.join(' ')}`);
    const catalog = providerModelCatalog(provider);
    emitJson(catalog, pretty);
    return /** @type {number} */ (catalog.exit_code);
  }
  let refresh = false;
  for (const tok of args) {
    if (tok === '--refresh') refresh = true;
    else fail(`Unexpected arguments for models: ${args.join(' ')}`);
  }
  const resolved = resolveAgyBinary();
  // Without cacheOnly the catalog is read from the CLI, never null.
  const catalog = /** @type {ModelCatalog} */ (getModelCatalog(resolved, buildCleanEnv(), resolveCacheDirForIo(), getEffectiveHomeDir(), { refresh }));
  emitJson(catalog, pretty);
  return catalog.exit_code;
}

/**
 * @typedef {{ ok: true, status: 'SUCCESS', exit_code: number, models: any[], cached: boolean, raw: string | null }} ModelCatalogListing
 * @typedef {{ ok: false, status: string, exit_code: number, models: any[], raw: string, error: string }} ModelCatalogFailure
 * @typedef {ModelCatalogListing | ModelCatalogFailure} ModelCatalog
 */

/**
 * The CLI's model list, from the cache when it is fresh. Returns null when
 * `cacheOnly` is set and the cache has no list.
 *
 * @param {{ command: string, prefixArgs: string[], displayPath: string }} resolved
 * @param {NodeJS.ProcessEnv} cleanEnv
 * @param {string | null} cacheDir
 * @param {string} homeDir
 * @param {{ refresh?: boolean, cacheOnly?: boolean }} [options]
 * @returns {ModelCatalog | null}
 */
export function getModelCatalog(resolved, cleanEnv, cacheDir, homeDir, { refresh = false, cacheOnly = false } = {}) {
  const cacheFile = cacheDir ? path.join(cacheDir, 'models-cache.json') : null;
  const fingerprint = cacheDir ? computeModelsFingerprint({ agyBinPath: resolved.displayPath, homeDir }) : null;

  if (cacheFile && !refresh) {
    const cached = loadModelsCache(cacheFile, fingerprint);
    if (cached) {
      return { ok: true, status: 'SUCCESS', exit_code: EXIT.SUCCESS, models: cached, cached: true, raw: null };
    }
  }

  if (cacheOnly) return null;
  const res = runQuickSync(resolved, ['models'], cleanEnv, 30000);
  if (res.error?.code === 'ENOENT') fail(res.error.message, EXIT.AGY_MISSING, 'AGY_MISSING');
  const raw = `${res.stdout || ''}`;
  const errText = `${res.stderr || ''}`.trim();
  if (res.error?.code === 'ETIMEDOUT') {
    return { ok: false, status: 'TIMEOUT', exit_code: EXIT.TIMEOUT, models: [], raw, error: 'agy models timed out' };
  }
  if (res.status !== 0) {
    const combined = `${raw}\n${errText}`;
    const sandboxDenied = HOST_SANDBOX_RE.test(errText) && AGY_STATE_DIR_RE.test(errText);
    const auth = !sandboxDenied && AUTH_RE.test(combined);
    const exitCode = auth ? EXIT.AUTH_REQUIRED : EXIT.AGY_FAILED;
    const status = auth ? 'AUTH_REQUIRED' : 'AGY_FAILED';
    const baseErr = sandboxDenied
      ? 'HOST_SANDBOX_DENIED: host blocked access to Antigravity CLI state directory'
      : (errText || res.error?.message || `agy models exited ${res.status}`);
    const error = auth ? `${baseErr}. Hint: Run "agy login" in an interactive terminal to authenticate.` : baseErr;
    return { ok: false, status, exit_code: exitCode, models: [], raw, error };
  }
  const parsedModels = parseModelsOutput(raw);
  if (cacheFile && fingerprint && parsedModels.length > 0) {
    try { saveModelsCache(cacheFile, fingerprint, parsedModels); } catch {}
  }
  return { ok: true, status: 'SUCCESS', exit_code: EXIT.SUCCESS, models: parsedModels, cached: false, raw };
}

function probeZeroQuotaSlash(resolved, slashCmd, cleanEnv) {
  const res = runQuickSync(resolved, ['-p', slashCmd, '--output-format', 'json'], cleanEnv, 15000);
  if (res.error?.code === 'ENOENT') fail(res.error.message, EXIT.AGY_MISSING, 'AGY_MISSING');
  const rawOut = `${res.stdout || ''}`.trim();
  const rawErr = `${res.stderr || ''}`.trim();
  const sandboxDenied = HOST_SANDBOX_RE.test(rawErr) && AGY_STATE_DIR_RE.test(rawErr);
  const timedOut = res.error?.code === 'ETIMEDOUT';
  const auth = !sandboxDenied && AUTH_RE.test(`${rawOut}\n${rawErr}`);
  let parsed = null;
  if (rawOut) {
    try { parsed = JSON.parse(rawOut); } catch {}
  }
  const ok = res.status === 0 && !sandboxDenied && !res.error && !auth;
  return {
    ok,
    exit_code: res.status,
    parsed,
    raw: rawOut || null,
    error: ok ? null : (res.error?.message || rawErr || `exit ${res.status}`),
    _sandboxDenied: sandboxDenied,
    _timedOut: timedOut,
    _auth: auth,
  };
}

// `/usage` reports limits as buckets with a remaining fraction; a probe can exit 0
// while every window is used up, so success alone does not mean quota remains.
// A window that is used up for one model group (for example Claude/GPT while the
// Gemini windows still have capacity) says nothing about the account as a whole,
// so exhaustion requires every reported figure to be zero. Fractions describe the
// model windows and take precedence; credits only decide when no window is listed.
function collectQuotaRemaining(probe) {
  const fractions = [];
  const credits = [];
  if (!probe || probe.ok !== true) return { fractions, credits };
  const seen = new Set();
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 8 || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const value of node) walk(value, depth + 1);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (typeof value !== 'number') {
        walk(value, depth + 1);
        continue;
      }
      if (/^(?:remaining_?(?:fraction|pct|percent))$/i.test(key)) {
        fractions.push(value);
      } else if (/^(?:remaining_credits|remainingCredits|balance_usd|balanceUsd)$/i.test(key)) {
        credits.push(value);
      }
      walk(value, depth + 1);
    }
  };
  walk(probe.parsed, 0);
  return { fractions, credits };
}

function quotaProbesExhausted(probes) {
  const fractions = [];
  const credits = [];
  for (const [, probe] of probes) {
    const found = collectQuotaRemaining(probe);
    fractions.push(...found.fractions);
    credits.push(...found.credits);
  }
  if (fractions.length > 0) return fractions.every((value) => value <= 0);
  if (credits.length > 0) return credits.every((value) => value <= 0);
  return probes.some(([, probe]) => QUOTA_RE.test(probe.raw || '') || QUOTA_RE.test(probe.error || ''));
}

export async function cmdQuota(rest = []) {
  const { args, pretty } = stripFormatFlags(rest, Boolean(process.stdout.isTTY));
  if (args.length > 0) fail(`Unexpected arguments for quota: ${args.join(' ')}`);
  const resolved = resolveAgyBinary();
  const cleanEnv = buildCleanEnv();
  const warnings = [];

  const usageProbe = probeZeroQuotaSlash(resolved, '/usage', cleanEnv);
  const creditsProbe = probeZeroQuotaSlash(resolved, '/credits', cleanEnv);
  const quotaProbe = probeZeroQuotaSlash(resolved, '/quota', cleanEnv);

  /** @type {Array<[string, ReturnType<typeof probeZeroQuotaSlash>]>} */
  const probes = [
    ['/usage', usageProbe],
    ['/credits', creditsProbe],
    ['/quota', quotaProbe],
  ];
  const stripMeta = ({ _sandboxDenied, _timedOut, _auth, ...pub }) => pub;
  const usage = stripMeta(usageProbe);
  const credits = stripMeta(creditsProbe);
  const quota = stripMeta(quotaProbe);
  // Every reading refreshes the cache that `route` and `run --min-quota` use.
  if (usageProbe.ok) writeQuotaCache(parseQuotaGroups({ usage }));

  if (probes.some(([, p]) => p._sandboxDenied)) {
    emitJson({
      ok: false,
      status: 'AGY_FAILED',
      exit_code: EXIT.AGY_FAILED,
      usage,
      credits,
      quota,
      warnings,
      error: 'HOST_SANDBOX_DENIED: host blocked access to Antigravity CLI state directory',
    }, pretty);
    return EXIT.AGY_FAILED;
  }
  if (probes.some(([, p]) => p._auth)) {
    emitJson({
      ok: false,
      status: 'AUTH_REQUIRED',
      exit_code: EXIT.AUTH_REQUIRED,
      usage,
      credits,
      quota,
      warnings,
      error: 'Authentication required for agy CLI. Hint: Run "agy login" in an interactive terminal to authenticate.',
    }, pretty);
    return EXIT.AUTH_REQUIRED;
  }

  for (const [name, p] of probes) {
    if (!p.ok) {
      warnings.push(`${name} probe failed: ${p.error || 'unknown error'}`);
    }
  }

  const anyOk = probes.some(([, p]) => p.ok);
  const anyTimeout = probes.some(([, p]) => p._timedOut);
  if (quotaProbesExhausted(probes)) {
    emitJson({
      ok: false,
      status: 'QUOTA_EXHAUSTED',
      exit_code: EXIT.QUOTA_EXHAUSTED,
      usage,
      credits,
      quota,
      warnings,
      error: 'QUOTA_EXHAUSTED: /usage, /credits, /quota report no remaining quota or credits. Hint: Wait for quota reset or switch to a model with available capacity.',
    }, pretty);
    return EXIT.QUOTA_EXHAUSTED;
  }

  if (!anyOk) {
    const exitCode = anyTimeout ? EXIT.TIMEOUT : EXIT.AGY_FAILED;
    const status = anyTimeout ? 'TIMEOUT' : 'AGY_FAILED';
    emitJson({
      ok: false,
      status,
      exit_code: exitCode,
      usage,
      credits,
      quota,
      warnings,
      error: anyTimeout ? 'All agy quota probes timed out' : 'All agy quota probes failed',
    }, pretty);
    return exitCode;
  }

  emitJson({
    ok: true,
    status: 'SUCCESS',
    exit_code: EXIT.SUCCESS,
    usage,
    credits,
    quota,
    warnings,
  }, pretty);
  return EXIT.SUCCESS;
}
