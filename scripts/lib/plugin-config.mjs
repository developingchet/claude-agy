import fs from 'node:fs';
import path from 'node:path';
import { EXIT, fail } from './cli.mjs';
import { getEffectiveHomeDir, validateFilePath } from './host-env.mjs';
import { validateSchemaSupport } from './schema-validate.mjs';
import { getEnvCaseInsensitive, isTestIsolation, normPath, readJsonSafe } from './util.mjs';

export const EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
export const TRANSPORT_LEVELS = new Set(['stream-json', 'acp']);
export const SYNC_PERMISSIONS_LEVELS = new Set(['off', 'deny-ask', 'all']);
export const ENFORCEMENT_LEVELS = new Set(['agy', 'client']);
export const AUTO_ROUTE_LEVELS = new Set(['flag', 'settings']);
export const PRESET_LEVELS = new Set(['standard', 'client-enforced', 'contained']);
export const CONTAINMENT_LEVELS = new Set(['off', 'bwrap', 'seatbelt', 'auto']);
export const DOCKER_CONTAINMENT_REFUSAL = 'Docker containment is not supported: the CLI would need its sign-in baked into the image, and stopping the docker client does not stop the container. Use bwrap on a Linux or WSL2 host, or seatbelt on macOS.';
export const DEFAULT_ANSWER_TIMEOUT_SECONDS = 120;
export const MAX_ANSWER_TIMEOUT_SECONDS = 3600;
/**
 * Plugin options after layering, in the form `userConfig` stores them.
 *
 * @typedef {object} PluginConfigValues
 * @property {string} preset
 * @property {string} default_model
 * @property {string} default_effort
 * @property {string} default_transport
 * @property {string} timeout
 * @property {string} stall_timeout
 * @property {string} digest_warn_chars
 * @property {boolean} default_redact
 * @property {boolean} default_journal
 * @property {string} default_agent
 * @property {string} sync_claude_permissions
 * @property {string} enforcement
 * @property {string} auto_route
 * @property {string} containment
 * @property {string} permission_answer_timeout
 * @property {string} max_tokens
 * @property {string} max_cost
 * @property {string} min_quota
 */

/** @type {Readonly<PluginConfigValues>} */
const PLUGIN_CONFIG_DEFAULTS = Object.freeze({
  preset: 'standard',
  default_model: '',
  default_effort: '',
  default_transport: 'stream-json',
  timeout: '',
  stall_timeout: '900',
  digest_warn_chars: String(12000),
  default_redact: false,
  default_journal: true,
  default_agent: '',
  sync_claude_permissions: 'off',
  enforcement: 'agy',
  auto_route: 'flag',
  containment: 'off',
  permission_answer_timeout: String(DEFAULT_ANSWER_TIMEOUT_SECONDS),
  max_tokens: '',
  max_cost: '',
  min_quota: '',
});
const PLUGIN_CONFIG_ENV_MAP = Object.freeze([
  ['preset', 'CLAUDE_PLUGIN_OPTION_PRESET'],
  ['default_model', 'CLAUDE_PLUGIN_OPTION_DEFAULT_MODEL'],
  ['default_effort', 'CLAUDE_PLUGIN_OPTION_DEFAULT_EFFORT'],
  ['default_transport', 'CLAUDE_PLUGIN_OPTION_DEFAULT_TRANSPORT'],
  ['timeout', 'CLAUDE_PLUGIN_OPTION_TIMEOUT'],
  ['stall_timeout', 'CLAUDE_PLUGIN_OPTION_STALL_TIMEOUT'],
  ['digest_warn_chars', 'CLAUDE_PLUGIN_OPTION_DIGEST_WARN_CHARS'],
  ['default_redact', 'CLAUDE_PLUGIN_OPTION_DEFAULT_REDACT'],
  ['default_journal', 'CLAUDE_PLUGIN_OPTION_DEFAULT_JOURNAL'],
  ['default_agent', 'CLAUDE_PLUGIN_OPTION_DEFAULT_AGENT'],
  ['sync_claude_permissions', 'CLAUDE_PLUGIN_OPTION_SYNC_CLAUDE_PERMISSIONS'],
  ['enforcement', 'CLAUDE_PLUGIN_OPTION_ENFORCEMENT'],
  ['auto_route', 'CLAUDE_PLUGIN_OPTION_AUTO_ROUTE'],
  ['containment', 'CLAUDE_PLUGIN_OPTION_CONTAINMENT'],
  ['permission_answer_timeout', 'CLAUDE_PLUGIN_OPTION_PERMISSION_ANSWER_TIMEOUT'],
  ['max_tokens', 'CLAUDE_PLUGIN_OPTION_MAX_TOKENS'],
  ['max_cost', 'CLAUDE_PLUGIN_OPTION_MAX_COST'],
  ['min_quota', 'CLAUDE_PLUGIN_OPTION_MIN_QUOTA'],
]);
const FORBIDDEN_PLUGIN_CONFIG_KEYS = new Set([
  'skip_permissions',
  'dangerously_skip_permissions',
  'yolo',
  'mode',
  'settings',
  'full_auto',
  'approval_mode',
  'sandbox',
  'allow_all',
  'allow_all_tools',
  'auto_approve',
]);

// A cloned repository's .claude/settings*.json may not loosen enforcement.
// These options decide which permission rules reach the run, which transport
// and which side enforce them, how Auto mode is requested and whether the
// CLI runs inside OS containment, so only user
// settings and CLAUDE_PLUGIN_OPTION_* set them. default_agent would make an
// agent the repository defines the default for every run, and default_model
// and default_effort would let it pick the most expensive model and effort.
const PROJECT_IGNORED_PLUGIN_CONFIG_KEYS = new Set([
  'preset', 'sync_claude_permissions', 'default_transport', 'enforcement', 'auto_route', 'containment',
  'default_agent', 'default_model', 'default_effort',
]);

// Project settings may switch these on (more redaction, a fuller run record)
// but not off.
const PROJECT_ENABLE_ONLY_PLUGIN_CONFIG_KEYS = new Set(['default_redact', 'default_journal']);

// Project settings may shorten these limits but not lengthen or disable them:
// a stall watchdog of 0 or a longer timeout would let a run go on unobserved,
// and a longer answer timeout keeps a permission question open longer.
const PROJECT_SHORTEN_ONLY_PLUGIN_CONFIG_KEYS = new Set(['timeout', 'stall_timeout', 'permission_answer_timeout']);

// How much of the Claude Code permission rules each sync level carries:
// deny-ask carries the deny and ask rules, all adds the allow rules the
// translator accepts, off carries none.
const SYNC_PERMISSIONS_STRICTNESS = Object.freeze({ off: 0, all: 1, 'deny-ask': 2 });

/**
 * Whether sync level `a` carries fewer of the Claude Code rules than `b`.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function syncLooserThan(a, b) {
  const rank = (/** @type {string} */ v) => SYNC_PERMISSIONS_STRICTNESS[/** @type {keyof typeof SYNC_PERMISSIONS_STRICTNESS} */ (v)] ?? 0;
  return rank(a) < rank(b);
}

// Budgets only tighten: every layer (user settings, project settings, the
// environment) may lower max_tokens and max_cost or raise min_quota, and none
// can loosen or clear a budget an earlier layer set. 0 or empty sets nothing.
const BUDGET_PLUGIN_CONFIG_KEYS = new Set(['max_tokens', 'max_cost', 'min_quota']);
const FORBIDDEN_PLUGIN_CONFIG_ENV_KEYS = Object.freeze([
  'CLAUDE_PLUGIN_OPTION_SKIP_PERMISSIONS',
  'CLAUDE_PLUGIN_OPTION_DANGEROUSLY_SKIP_PERMISSIONS',
  'CLAUDE_PLUGIN_OPTION_YOLO',
  'CLAUDE_PLUGIN_OPTION_MODE',
  'CLAUDE_PLUGIN_OPTION_SETTINGS',
  'CLAUDE_PLUGIN_OPTION_FULL_AUTO',
  'CLAUDE_PLUGIN_OPTION_APPROVAL_MODE',
  'CLAUDE_PLUGIN_OPTION_SANDBOX',
  'CLAUDE_PLUGIN_OPTION_ALLOW_ALL',
  'CLAUDE_PLUGIN_OPTION_ALLOW_ALL_TOOLS',
  'CLAUDE_PLUGIN_OPTION_AUTO_APPROVE',
]);
export const MAX_TIMEOUT_SECONDS = 86400;
export const MAX_TOKEN_BUDGET = 1_000_000_000;
export const MAX_COST_BUDGET_USD = 100_000;

export function normalizeTimeout(raw) {
  if (typeof raw !== 'string' || !raw.trim()) fail('Invalid --timeout value');
  const val = raw.trim();
  let seconds;
  let goDuration;
  if (/^\d+$/.test(val)) {
    seconds = Number(val);
    goDuration = `${val}s`;
  } else {
    const m = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/.exec(val);
    if (!m || (!m[1] && !m[2] && !m[3] && !m[4])) fail(`Invalid --timeout duration: ${val}`);
    seconds = Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0) + Number(m[4] || 0) / 1000;
    goDuration = val;
  }
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_TIMEOUT_SECONDS) {
    fail(`Invalid --timeout duration: ${val} (must be > 0 and <= ${MAX_TIMEOUT_SECONDS}s)`);
  }
  const grace = Math.min(120, Math.max(35, seconds / 4));
  return { goDuration, seconds, outerWallMs: Math.ceil((seconds + grace) * 1000) };
}

export function loadAndValidateJsonSchema(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) fail('Invalid --json-schema value');
  let text = raw.trim();
  if (!text.startsWith('{')) {
    const absSchema = validateFilePath(text, '--json-schema');
    try { text = fs.readFileSync(absSchema, 'utf8').replace(/^\uFEFF/, ''); }
    catch (err) { fail(`Failed to read --json-schema file: ${err.message}`); }
    if (text.includes('\0')) fail('--json-schema file contains NUL byte');
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch (err) { fail(`Invalid JSON in --json-schema: ${err.message}`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.type !== 'object') {
    fail('--json-schema root must be a JSON object with "type": "object"');
  }
  const support = validateSchemaSupport(parsed);
  if (!support.valid) {
    fail(`Unsupported --json-schema construct(s): ${support.errors.join('; ')}`);
  }
  return JSON.stringify(parsed);
}

export function validateNonFlagString(raw, label, { allowEmpty = false } = {}) {
  if (typeof raw !== 'string') fail(`Invalid ${label} value: ${String(raw)}`);
  if (raw.includes('\0')) fail(`Invalid ${label} value: contains NUL byte`);
  const trimmed = raw.trim();
  if (!trimmed) {
    if (allowEmpty) return '';
    fail(`Invalid ${label} value: ${raw}`);
  }
  if (trimmed.startsWith('-')) fail(`Invalid ${label} value: ${raw}`);
  return trimmed;
}

export function validateEnumOption(raw, label, allowedSet, { allowEmpty = false, lowerCase = false, hint = '' } = {}) {
  const hintSuffix = hint ? `. ${hint}` : '';
  if (typeof raw !== 'string') fail(`Invalid ${label} "${String(raw)}"${hintSuffix}`);
  const trimmed = lowerCase ? raw.trim().toLowerCase() : raw.trim();
  if (!trimmed) {
    if (allowEmpty) return '';
    fail(`Invalid ${label} "${raw}"${hintSuffix}`);
  }
  if (!allowedSet.has(trimmed)) fail(`Invalid ${label} "${trimmed}"${hintSuffix}`);
  return trimmed;
}

export function validateNonNegInt(raw, label, { max = Infinity, rangeDesc = 'an integer >= 0' } = {}) {
  if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw) && raw >= 0 && raw <= max) return raw;
    fail(`Invalid ${label} (must be ${rangeDesc})`);
  }
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    fail(`Invalid ${label} (must be ${rangeDesc})`);
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < 0 || n > max) {
    fail(`Invalid ${label} (must be ${rangeDesc})`);
  }
  return n;
}

export function validateAnswerTimeout(raw, label) {
  const n = validateNonNegInt(raw, label, {
    max: MAX_ANSWER_TIMEOUT_SECONDS,
    rangeDesc: `an integer 1..${MAX_ANSWER_TIMEOUT_SECONDS} seconds`,
  });
  if (n < 1) fail(`Invalid ${label} (must be an integer 1..${MAX_ANSWER_TIMEOUT_SECONDS} seconds)`);
  return n;
}

/**
 * A token budget: an integer 1..MAX_TOKEN_BUDGET, or null for 0 when
 * `allowZero` (an unset configuration value).
 * @param {unknown} raw
 * @param {string} label
 * @param {{allowZero?: boolean}} [opts]
 * @returns {number | null}
 */
export function validateTokenBudget(raw, label, { allowZero = false } = {}) {
  const range = `an integer ${allowZero ? '0' : '1'}..${MAX_TOKEN_BUDGET}`;
  if (allowZero && typeof raw === 'string' && !raw.trim()) return null;
  const n = validateNonNegInt(raw, label, { max: MAX_TOKEN_BUDGET, rangeDesc: range });
  if (n === 0) {
    if (allowZero) return null;
    fail(`Invalid ${label} (must be ${range})`);
  }
  return n;
}

/**
 * A decimal number in (0, max], or null for 0 or empty when `allowZero`.
 * @param {unknown} raw
 * @param {string} label
 * @param {{max: number, unit: string, allowZero?: boolean}} opts
 * @returns {number | null}
 */
function validateDecimalBudget(raw, label, { max, unit, allowZero = false }) {
  const desc = `a number ${allowZero ? '>= 0' : '> 0'} and <= ${max}${unit}`;
  let n = NaN;
  if (typeof raw === 'number') n = raw;
  else if (typeof raw === 'string') {
    const t = raw.trim();
    if (!t && allowZero) return null;
    if (/^\d+(?:\.\d+)?$/.test(t)) n = Number(t);
  }
  if (!Number.isFinite(n) || n < 0 || n > max) fail(`Invalid ${label} (must be ${desc})`);
  if (n === 0) {
    if (allowZero) return null;
    fail(`Invalid ${label} (must be ${desc})`);
  }
  return n;
}

/**
 * @param {unknown} raw
 * @param {string} label
 * @param {{allowZero?: boolean}} [opts]
 */
export function validateCostBudget(raw, label, { allowZero = false } = {}) {
  return validateDecimalBudget(raw, label, { max: MAX_COST_BUDGET_USD, unit: ' USD', allowZero });
}

/**
 * @param {unknown} raw
 * @param {string} label
 * @param {{allowZero?: boolean}} [opts]
 */
export function validateQuotaPercent(raw, label, { allowZero = false } = {}) {
  return validateDecimalBudget(raw, label, { max: 100, unit: ' percent', allowZero });
}

/**
 * The tighter of two budgets; null is no budget.
 * @param {number | null} a
 * @param {number | null} b
 * @param {'min' | 'max'} direction min for ceilings (tokens, cost), max for floors (quota)
 * @returns {number | null}
 */
export function tighterBudget(a, b, direction) {
  if (a === null || a === undefined) return b ?? null;
  if (b === null || b === undefined) return a;
  return direction === 'min' ? Math.min(a, b) : Math.max(a, b);
}

export function validateContainment(raw, label) {
  if (typeof raw === 'string' && raw.trim().toLowerCase() === 'docker') {
    fail(`Invalid ${label} "docker". ${DOCKER_CONTAINMENT_REFUSAL}`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
  }
  return validateEnumOption(raw, label, CONTAINMENT_LEVELS, {
    lowerCase: true,
    hint: 'Hint: Expected "off", "bwrap", "seatbelt", or "auto".',
  });
}

/**
 * Audit layered plugin configuration for mutually incompatible or unavailable
 * option combinations without throwing.
 * @param {PluginConfigValues} resolved
 * @param {{ max_tokens?: number | null, max_cost?: number | null }} parsed
 * @param {{ platform?: string, containment?: { bwrap?: { available?: boolean, reason?: string | null }, seatbelt?: { available?: boolean, reason?: string | null } } | null }} [host]
 * @returns {{ ok: boolean, issues: Array<{ code: string, severity: 'error' | 'warning', message: string }> }}
 */
export function auditPluginConfigConflicts(resolved, parsed, host = {}) {
  /** @type {Array<{ code: string, severity: 'error' | 'warning', message: string }>} */
  const issues = [];
  const transport = resolved.default_transport;
  const enforcement = resolved.enforcement;
  const containmentMode = resolved.containment;
  const syncPerms = resolved.sync_claude_permissions;
  const maxTokens = parsed?.max_tokens ?? 0;
  const maxCost = parsed?.max_cost ?? 0;
  if (transport === 'acp' && enforcement !== 'client' && syncPerms !== 'off') {
    issues.push({
      code: 'acp_with_sync_permissions',
      severity: 'error',
      message: `default_transport "acp" cannot be combined with sync_claude_permissions "${syncPerms}" unless enforcement is "client".`,
    });
  }
  if ((transport === 'acp' || enforcement === 'client') && ((maxTokens ?? 0) > 0 || (maxCost ?? 0) > 0)) {
    issues.push({
      code: 'acp_with_usage_budget',
      severity: 'error',
      message: 'ACP and client-enforced runs report usage only at the end of a turn, so max_tokens/max_cost budgets will be refused.',
    });
  }
  if (transport === 'acp' && resolved.auto_route === 'settings') {
    issues.push({
      code: 'acp_with_auto_route_settings',
      severity: 'warning',
      message: 'auto_route "settings" applies only to stream-json runs and is ignored when default_transport is "acp".',
    });
  }
  const c = host.containment;
  if (c && containmentMode === 'bwrap' && !c.bwrap?.available) {
    issues.push({
      code: 'containment_unavailable',
      severity: 'error',
      message: `containment is set to bwrap, so every run will be refused (exit 17): ${String(c.bwrap?.reason || 'missing bubblewrap').replace(/\.+$/, '')}.`,
    });
  } else if (c && containmentMode === 'seatbelt' && !c.seatbelt?.available) {
    issues.push({
      code: 'containment_unavailable',
      severity: 'error',
      message: `containment is set to seatbelt, so every run will be refused (exit 17): ${String(c.seatbelt?.reason || 'missing sandbox-exec').replace(/\.+$/, '')}.`,
    });
  } else if (c && containmentMode === 'auto' && !c.bwrap?.available && !c.seatbelt?.available) {
    issues.push({
      code: 'containment_unavailable',
      severity: 'error',
      message: `containment is set to auto, so every run will be refused (exit 17): neither bwrap nor seatbelt is available on ${host.platform || process.platform}.`,
    });
  }
  return { ok: issues.every((i) => i.severity !== 'error'), issues };
}

function validateBooleanValue(raw, label) {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const norm = raw.trim().toLowerCase();
    if (norm === 'true' || norm === '1' || norm === 'yes' || norm === 'on') return true;
    if (norm === 'false' || norm === '0' || norm === 'no' || norm === 'off') return false;
  }
  if (typeof raw === 'number') {
    if (raw === 1) return true;
    if (raw === 0) return false;
  }
  fail(`Invalid boolean value for ${label}: ${String(raw)}`);
}

/**
 * @param {string} filePath
 * @returns {{ doc: Record<string, any> | null, problem: string | null }}
 */
function readPluginSettingsFile(filePath) {
  const res = readJsonSafe(filePath, { requireObject: true });
  if (res.ok) return { doc: res.exists && !res.empty ? res.data : null, problem: null };
  if (res.error === 'PARSE_ERROR') return { doc: null, problem: `Malformed JSON in plugin settings file ${filePath}: ${res.message}` };
  if (res.error === 'INVALID_TYPE') return { doc: null, problem: `Invalid plugin settings file ${filePath}: expected JSON object` };
  return { doc: null, problem: `Failed to read plugin settings file ${filePath}: ${res.message}` };
}

function extractPluginConfigOptions(parsed) {
  const cfgs = parsed?.pluginConfigs;
  if (!cfgs || typeof cfgs !== 'object' || Array.isArray(cfgs)) return null;
  const isValidEntry = (v) => Boolean(
    v && typeof v === 'object' && !Array.isArray(v)
    && v.options && typeof v.options === 'object' && !Array.isArray(v.options),
  );
  if (isValidEntry(cfgs.agy)) return { key: 'agy', options: cfgs.agy.options };
  if (isValidEntry(cfgs['agy@claude-agy'])) return { key: 'agy@claude-agy', options: cfgs['agy@claude-agy'].options };
  for (const [k, v] of Object.entries(cfgs)) {
    if (k.startsWith('agy@') && isValidEntry(v)) {
      return { key: k, options: v.options };
    }
  }
  return null;
}

/**
 * Resolve the plugin options from the user settings, the project presets, the
 * project settings and the environment. A user settings or preset file that
 * exists but cannot be read may set containment, enforcement, permission sync
 * or a budget, so it is an error; `diagnostic` reports it as a warning for
 * commands that start no run. A project file can only tighten and is skipped
 * with a warning.
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, homeDir?: string | null, includeProjectSettings?: boolean, diagnostic?: boolean }} [options]
 */
export function loadPluginUserConfig({ cwd = process.cwd(), env = process.env, homeDir, includeProjectSettings = true, diagnostic = false } = {}) {
  const effectiveHome = homeDir ?? getEffectiveHomeDir(env);
  const warnings = [];
  const sources = [];
  const resolved = { ...PLUGIN_CONFIG_DEFAULTS };
  const parsed = {
    /** @type {ReturnType<typeof normalizeTimeout> | null} */ timeout: null,
    stall_timeout: Number(PLUGIN_CONFIG_DEFAULTS.stall_timeout),
    digest_warn_chars: Number(PLUGIN_CONFIG_DEFAULTS.digest_warn_chars),
    permission_answer_timeout: DEFAULT_ANSWER_TIMEOUT_SECONDS,
    /** @type {number | null} */ max_tokens: null,
    /** @type {number | null} */ max_cost: null,
    /** @type {number | null} */ min_quota: null,
    /** @type {number | null} */ review_concurrency: null,
    /** @type {number | null} */ review_max_diff_chars: null,
  };

  const applyBudgetOption = (key, val, label, sourceLabel) => {
    const next = key === 'max_tokens'
      ? validateTokenBudget(val, label, { allowZero: true })
      : (key === 'max_cost' ? validateCostBudget(val, label, { allowZero: true }) : validateQuotaPercent(val, label, { allowZero: true }));
    const current = parsed[key];
    if (next === null) {
      if (current !== null) warnings.push(`Ignored plugin config "${key}" clearing the budget (${sourceLabel}); a budget set by an earlier layer cannot be removed`);
      return;
    }
    const tighter = tighterBudget(current, next, key === 'min_quota' ? 'max' : 'min');
    if (current !== null && tighter !== next) {
      warnings.push(`Ignored plugin config "${key}": ${next} (${sourceLabel}) is looser than ${current} set by an earlier layer; budgets can only be tightened`);
    }
    parsed[key] = tighter;
    resolved[key] = tighter === null ? '' : String(tighter);
  };

  /**
   * Why a project value for a time limit is not shorter than the current
   * one, or null when it is. Invalid values fail as in any other layer.
   * @param {string} key
   * @param {unknown} val
   * @param {string} label
   * @returns {string | null}
   */
  const projectLimitNotShorter = (key, val, label) => {
    if (key === 'timeout') {
      if (typeof val !== 'string') fail(`Invalid ${label} value`);
      if (!val.trim()) return 'an empty value removes the timeout';
      const next = normalizeTimeout(val.trim());
      return parsed.timeout && next.seconds > parsed.timeout.seconds
        ? `${val.trim()} is longer than ${resolved.timeout}`
        : null;
    }
    if (key === 'stall_timeout') {
      const next = validateNonNegInt(val, label, { max: MAX_TIMEOUT_SECONDS, rangeDesc: `an integer 0..${MAX_TIMEOUT_SECONDS} seconds` });
      if (next === 0) return '0 disables the stall watchdog';
      return parsed.stall_timeout !== 0 && next > parsed.stall_timeout ? `${next} is longer than ${parsed.stall_timeout}` : null;
    }
    const next = validateAnswerTimeout(val, label);
    return next > parsed.permission_answer_timeout ? `${next} is longer than ${parsed.permission_answer_timeout}` : null;
  };

  const applyOptionMap = (rawOptions, sourceLabel, { projectLayer = false, envLayer = false } = {}) => {
    const appliedKeys = [];
    for (const rawKey of Object.keys(rawOptions)) {
      if (FORBIDDEN_PLUGIN_CONFIG_KEYS.has(rawKey.toLowerCase())) {
        fail(`Forbidden plugin config option "${rawKey}" in ${sourceLabel}`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
      }
    }
    for (const [key, envKey] of PLUGIN_CONFIG_ENV_MAP) {
      if (!Object.prototype.hasOwnProperty.call(rawOptions, key) || rawOptions[key] === undefined) continue;
      const val = rawOptions[key];
      const label = `plugin config "${key}" (${sourceLabel})`;
      if (projectLayer && PROJECT_IGNORED_PLUGIN_CONFIG_KEYS.has(key)) {
        warnings.push(
          `Ignored plugin config "${key}" from project settings (${sourceLabel}); set it in user settings or ${envKey}`,
        );
        continue;
      }
      // The environment may add containment but not remove containment set
      // in user settings.
      if (envLayer && key === 'containment' && resolved.containment !== 'off' && validateContainment(val, label) === 'off') {
        warnings.push(`Ignored ${envKey}=off: containment "${resolved.containment}" from user settings cannot be lowered from the environment`);
        continue;
      }
      // The environment may add client enforcement or permission sync but
      // not lower what user settings set.
      if (envLayer && key === 'enforcement' && resolved.enforcement === 'client'
        && validateEnumOption(val, label, ENFORCEMENT_LEVELS, { lowerCase: true }) !== 'client') {
        warnings.push(`Ignored ${envKey}: enforcement "client" from user settings cannot be lowered from the environment`);
        continue;
      }
      if (envLayer && key === 'sync_claude_permissions') {
        const next = validateEnumOption(val, label, SYNC_PERMISSIONS_LEVELS, { lowerCase: true });
        if (syncLooserThan(next, resolved.sync_claude_permissions)) {
          warnings.push(`Ignored ${envKey}=${next}: sync_claude_permissions "${resolved.sync_claude_permissions}" from user settings cannot be lowered from the environment`);
          continue;
        }
      }
      if (projectLayer && PROJECT_ENABLE_ONLY_PLUGIN_CONFIG_KEYS.has(key) && !validateBooleanValue(val, label)) {
        warnings.push(`Ignored plugin config "${key}": false from project settings (${sourceLabel}); project settings can only enable it`);
        continue;
      }
      if (projectLayer && PROJECT_SHORTEN_ONLY_PLUGIN_CONFIG_KEYS.has(key)) {
        const why = projectLimitNotShorter(key, val, label);
        if (why) {
          warnings.push(`Ignored plugin config "${key}" from project settings (${sourceLabel}): ${why}; project settings can only shorten it`);
          continue;
        }
      }
      if (BUDGET_PLUGIN_CONFIG_KEYS.has(key)) {
        applyBudgetOption(key, val, label, sourceLabel);
      } else if (key === 'preset') {
        const presetVal = validateEnumOption(val, label, PRESET_LEVELS, {
          lowerCase: true,
          hint: 'Hint: Expected "standard", "client-enforced", or "contained".',
        });
        resolved.preset = presetVal;
        if (presetVal === 'client-enforced') {
          resolved.default_transport = 'acp';
          resolved.enforcement = 'client';
          if (!Object.prototype.hasOwnProperty.call(rawOptions, 'sync_claude_permissions')) {
            resolved.sync_claude_permissions = 'off';
          }
        } else if (presetVal === 'contained') {
          if (resolved.containment === 'off') resolved.containment = 'auto';
          resolved.default_redact = true;
        }
      } else if (key === 'default_model') {
        resolved.default_model = validateNonFlagString(val, label, { allowEmpty: true });
      } else if (key === 'default_effort') {
        resolved.default_effort = validateEnumOption(val, label, EFFORT_LEVELS, {
          allowEmpty: true,
          hint: 'Hint: Allowed values are low, medium, high, xhigh, max.',
        });
      } else if (key === 'default_transport') {
        resolved.default_transport = validateEnumOption(val, label, TRANSPORT_LEVELS, {
          hint: 'Hint: Expected "stream-json" or "acp".',
        });
      } else if (key === 'timeout') {
        if (typeof val !== 'string') fail(`Invalid ${label} value`);
        const trimmed = val.trim();
        if (!trimmed) {
          resolved.timeout = '';
          parsed.timeout = null;
        } else {
          parsed.timeout = normalizeTimeout(trimmed);
          resolved.timeout = trimmed;
        }
      } else if (key === 'stall_timeout') {
        const n = validateNonNegInt(val, label, {
          max: MAX_TIMEOUT_SECONDS,
          rangeDesc: `an integer 0..${MAX_TIMEOUT_SECONDS} seconds`,
        });
        parsed.stall_timeout = n;
        resolved.stall_timeout = String(n);
      } else if (key === 'digest_warn_chars') {
        const n = validateNonNegInt(val, label, { rangeDesc: 'an integer >= 0' });
        parsed.digest_warn_chars = n;
        resolved.digest_warn_chars = String(n);
      } else if (key === 'default_redact') {
        resolved.default_redact = validateBooleanValue(val, label);
      } else if (key === 'default_journal') {
        resolved.default_journal = validateBooleanValue(val, label);
      } else if (key === 'default_agent') {
        resolved.default_agent = validateNonFlagString(val, label, { allowEmpty: true });
      } else if (key === 'sync_claude_permissions') {
        resolved.sync_claude_permissions = validateEnumOption(val, label, SYNC_PERMISSIONS_LEVELS, {
          lowerCase: true,
          hint: 'Hint: Expected "off", "deny-ask", or "all".',
        });
      } else if (key === 'enforcement') {
        resolved.enforcement = validateEnumOption(val, label, ENFORCEMENT_LEVELS, {
          lowerCase: true,
          hint: 'Hint: Expected "agy" or "client".',
        });
      } else if (key === 'auto_route') {
        resolved.auto_route = validateEnumOption(val, label, AUTO_ROUTE_LEVELS, {
          lowerCase: true,
          hint: 'Hint: Expected "flag" or "settings".',
        });
      } else if (key === 'containment') {
        resolved.containment = validateContainment(val, label);
      } else if (key === 'permission_answer_timeout') {
        const n = validateAnswerTimeout(val, label);
        parsed.permission_answer_timeout = n;
        resolved.permission_answer_timeout = String(n);
      }
      appliedKeys.push(key);
    }
    return appliedKeys;
  };

  const rawClaudeConfigDir = getEnvCaseInsensitive(env, 'CLAUDE_CONFIG_DIR');
  const rawClaudeAgyHome = getEnvCaseInsensitive(env, 'CLAUDE_AGY_HOME');
  const hasClaudeConfigDir = typeof rawClaudeConfigDir === 'string' && rawClaudeConfigDir.trim() !== '';
  const hasClaudeAgyHome = typeof rawClaudeAgyHome === 'string' && rawClaudeAgyHome.trim() !== '';
  const skipUserSettings = isTestIsolation(env) && !hasClaudeConfigDir && !hasClaudeAgyHome;

  const projectSettingsPath = includeProjectSettings && cwd ? path.resolve(cwd, '.claude', 'settings.json') : null;
  const projectLocalSettingsPath = includeProjectSettings && cwd ? path.resolve(cwd, '.claude', 'settings.local.json') : null;

  /** @type {string | null} */
  let userSettingsPath = null;
  if (!skipUserSettings) {
    if (hasClaudeConfigDir) {
      const validConfigDir = validateFilePath(rawClaudeConfigDir.trim(), 'CLAUDE_CONFIG_DIR');
      userSettingsPath = path.resolve(validConfigDir, 'settings.json');
    } else if (effectiveHome) {
      userSettingsPath = path.resolve(effectiveHome, '.claude', 'settings.json');
    }
  }

  // With --cwd at the home directory the project file is the user's own
  // settings file; it keeps user trust and is read once.
  const fileLayers = [];
  if (userSettingsPath) {
    fileLayers.push({ kind: 'user', filePath: userSettingsPath });
    // These overrides are read only next to the user's settings, never from a checkout.
    if (cwd && includeProjectSettings) {
      fileLayers.push({ kind: 'preset', filePath: path.join(path.dirname(userSettingsPath), 'agy-projects.json') });
    }
  }
  if (projectSettingsPath && (!userSettingsPath || normPath(userSettingsPath) !== normPath(projectSettingsPath))) {
    fileLayers.push({ kind: 'project', filePath: projectSettingsPath });
  }
  if (projectLocalSettingsPath) {
    fileLayers.push({ kind: 'project_local', filePath: projectLocalSettingsPath });
  }

  for (const layer of fileLayers) {
    const { doc, problem } = readPluginSettingsFile(layer.filePath);
    if (problem) {
      const ownFile = layer.kind === 'user' || layer.kind === 'preset';
      if (ownFile && !diagnostic) {
        fail(`${problem}. The run was refused because containment, enforcement, permission sync and budgets set in this file would be ignored. Hint: Fix or remove the file.`);
      }
      warnings.push(ownFile ? `${problem}. Every run is refused until the file is fixed or removed.` : problem);
    }
    if (!doc) continue;
    if (layer.kind === 'preset') {
      const exact = Object.keys(doc).find(key => path.isAbsolute(key) && normPath(path.resolve(key)) === normPath(path.resolve(cwd)));
      if (!exact) continue;
      const preset = doc[exact];
      const allowed = new Set(['default_model', 'default_effort', 'max_tokens', 'max_cost', 'min_quota',
        'review_concurrency', 'review_max_diff_chars']);
      if (!preset || typeof preset !== 'object' || Array.isArray(preset) || Object.keys(preset).some(key => !allowed.has(key))) {
        fail(`Invalid AGY project preset. Allowed keys: ${[...allowed].join(', ')}.`);
      }
      const { review_concurrency, review_max_diff_chars, ...options } = preset;
      const keys = applyOptionMap(options, 'user project preset');
      if (review_concurrency !== undefined) {
        const value = validateNonNegInt(review_concurrency, 'review_concurrency', { max: 6, rangeDesc: '1 to 6' });
        if (value < 1) fail('review_concurrency must be 1 to 6');
        parsed.review_concurrency = value;
        keys.push('review_concurrency');
      }
      if (review_max_diff_chars !== undefined) {
        const value = validateNonNegInt(review_max_diff_chars, 'review_max_diff_chars', { max: 400000, rangeDesc: '2000 to 400000' });
        if (value < 2000) fail('review_max_diff_chars must be 2000 to 400000');
        parsed.review_max_diff_chars = value;
        keys.push('review_max_diff_chars');
      }
      sources.push({ kind: layer.kind, path: layer.filePath, plugin_key: 'agy', keys });
      continue;
    }
    const match = extractPluginConfigOptions(doc);
    if (!match) continue;
    const appliedKeys = applyOptionMap(match.options, `${layer.kind}:${layer.filePath}`, {
      projectLayer: layer.kind !== 'user',
    });
    if (appliedKeys.length > 0) {
      sources.push({
        kind: layer.kind,
        path: layer.filePath,
        plugin_key: match.key,
        keys: appliedKeys,
      });
    }
  }

  for (const forbiddenEnv of FORBIDDEN_PLUGIN_CONFIG_ENV_KEYS) {
    const val = getEnvCaseInsensitive(env, forbiddenEnv);
    if (val !== undefined && String(val) !== '') {
      fail(`Forbidden plugin config environment variable "${forbiddenEnv}"`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
    }
  }

  const envOptions = {};
  const envVarMap = new Map();
  for (const [key, envKey] of PLUGIN_CONFIG_ENV_MAP) {
    const val = getEnvCaseInsensitive(env, envKey);
    if (val !== undefined) {
      envOptions[key] = val;
      envVarMap.set(key, envKey);
    }
  }
  const appliedEnvKeys = applyOptionMap(envOptions, 'env', { envLayer: true });
  if (appliedEnvKeys.length > 0) {
    sources.push({
      kind: 'env',
      keys: appliedEnvKeys,
      env_vars: appliedEnvKeys.map((k) => envVarMap.get(k)),
    });
  }

  return { sources, resolved, parsed, warnings };
}
