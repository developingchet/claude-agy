// Token accounting for per-run budgets. CLIs name their usage counters
// differently (AGY stream-json reports input_tokens, output_tokens,
// thinking_tokens and cache_read_tokens per agent step; ACP and the provider
// CLIs use camelCase or nested forms), so every report is normalised first.
//
// The budgeted figure is input + output + thinking tokens. Cache reads are
// reported separately and are not counted: AGY's input_tokens already
// excludes them, and they are billed at a fraction of the input price.

/**
 * @typedef {object} TokenUsage
 * @property {number} input
 * @property {number} output
 * @property {number} thinking
 * @property {number} cache_read
 * @property {number} tokens   input + output + thinking, or the reported total when only a total is given
 */

/**
 * @typedef {object} BudgetLimits
 * @property {number | null} tokens
 * @property {number | null} cost_usd
 * @property {number | null} min_quota_percent
 */

/**
 * @typedef {object} PriceRates
 * @property {number} input       USD per million input tokens
 * @property {number} output      USD per million output tokens
 * @property {number} thinking    USD per million thinking tokens
 * @property {number} cache_read  USD per million cache-read tokens
 */

const INPUT_KEYS = ['input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens', 'promptTokenCount', 'input'];
const OUTPUT_KEYS = ['output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens', 'candidatesTokenCount', 'output'];
const THINKING_KEYS = [
  'thinking_tokens', 'thinkingTokens', 'thought_tokens', 'thoughtTokens', 'thoughtsTokenCount',
  'reasoning_tokens', 'reasoningTokens', 'reasoning_output_tokens', 'reasoning',
];
const CACHE_READ_KEYS = [
  'cache_read_tokens', 'cacheReadTokens', 'cached_input_tokens', 'cachedInputTokens', 'cachedReadTokens',
  'cache_read_input_tokens', 'cachedContentTokenCount',
];
const TOTAL_KEYS = ['total_tokens', 'totalTokens', 'totalTokenCount', 'total'];

/**
 * @param {Record<string, unknown>} obj
 * @param {string[]} keys
 * @returns {number | null}
 */
function pick(obj, keys) {
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  }
  return null;
}

/**
 * Normalise one usage report. Returns null when it carries no token counter
 * (for example an ACP context-size update with only `used` and `size`).
 * @param {unknown} raw
 * @returns {TokenUsage | null}
 */
export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = /** @type {Record<string, unknown>} */ (raw);
  const input = pick(obj, INPUT_KEYS);
  const output = pick(obj, OUTPUT_KEYS);
  const thinking = pick(obj, THINKING_KEYS);
  let cacheRead = pick(obj, CACHE_READ_KEYS);
  const cache = obj.cache;
  if (cacheRead === null && cache && typeof cache === 'object' && !Array.isArray(cache)) {
    cacheRead = pick(/** @type {Record<string, unknown>} */ (cache), ['read']);
  }
  const total = pick(obj, TOTAL_KEYS);
  if (input === null && output === null && thinking === null && total === null) return null;
  const counted = (input ?? 0) + (output ?? 0) + (thinking ?? 0);
  return {
    input: input ?? 0,
    output: output ?? 0,
    thinking: thinking ?? 0,
    cache_read: cacheRead ?? 0,
    tokens: input === null && output === null && thinking === null ? /** @type {number} */ (total) : counted,
  };
}

/** @returns {TokenUsage} */
function zeroUsage() {
  return { input: 0, output: 0, thinking: 0, cache_read: 0, tokens: 0 };
}

/**
 * @param {TokenUsage} a
 * @param {TokenUsage} b
 * @returns {TokenUsage}
 */
export function addUsage(a, b) {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    thinking: a.thinking + b.thinking,
    cache_read: a.cache_read + b.cache_read,
    tokens: a.tokens + b.tokens,
  };
}

/**
 * @param {TokenUsage} a
 * @param {TokenUsage} b
 * @returns {TokenUsage}
 */
function maxUsage(a, b) {
  return {
    input: Math.max(a.input, b.input),
    output: Math.max(a.output, b.output),
    thinking: Math.max(a.thinking, b.thinking),
    cache_read: Math.max(a.cache_read, b.cache_read),
    tokens: Math.max(a.tokens, b.tokens),
  };
}

/**
 * Estimated cost in USD, rounded to a millionth of a dollar.
 * @param {TokenUsage} usage
 * @param {PriceRates} rates
 * @returns {number}
 */
export function estimateCostUsd(usage, rates) {
  const micro = usage.input * rates.input
    + usage.output * rates.output
    + usage.thinking * rates.thinking
    + usage.cache_read * rates.cache_read;
  return Math.round(micro) / 1e6;
}

/**
 * @typedef {object} BudgetSnapshot
 * @property {BudgetLimits} limits
 * @property {{tokens: number, input_tokens: number, output_tokens: number, thinking_tokens: number, cache_read_tokens: number, cost_usd: number | null}} used
 * @property {'tokens' | 'cost' | 'min_quota' | null} exceeded
 * @property {boolean} live  Usage arrived while the turn was still running.
 */

/**
 * Tracks the usage of one run against its limits. Three kinds of report are
 * accepted:
 *   - observeStep(key, usage): one step's own usage (AGY stream-json); a
 *     repeated report for the same step replaces the earlier one;
 *   - observeDelta(usage): usage to add (provider CLIs that report each
 *     model request);
 *   - observeTotal(usage): a running total for the whole turn (ACP updates
 *     and final results); the larger of it and the sum of the others wins.
 * Each returns the limit that is exceeded, or null.
 *
 * @param {{limits: BudgetLimits, rates?: PriceRates | null}} input
 */
export function createBudgetMeter({ limits, rates = null }) {
  /** @type {Map<string, TokenUsage>} */
  const steps = new Map();
  let deltas = zeroUsage();
  let total = zeroUsage();
  let live = false;
  /** @type {'tokens' | 'cost' | 'min_quota' | null} */
  let exceeded = null;
  /** @type {((snapshot: BudgetSnapshot) => void)[]} */
  const listeners = [];

  const used = () => {
    let sum = deltas;
    for (const u of steps.values()) sum = addUsage(sum, u);
    return maxUsage(sum, total);
  };

  const check = () => {
    if (exceeded) return exceeded;
    const u = used();
    if (limits.tokens !== null && u.tokens > limits.tokens) exceeded = 'tokens';
    else if (limits.cost_usd !== null && rates && estimateCostUsd(u, rates) > limits.cost_usd) exceeded = 'cost';
    return exceeded;
  };

  /** @returns {BudgetSnapshot} */
  const snapshot = () => {
    const u = used();
    return {
      limits: { ...limits },
      used: {
        tokens: u.tokens,
        input_tokens: u.input,
        output_tokens: u.output,
        thinking_tokens: u.thinking,
        cache_read_tokens: u.cache_read,
        cost_usd: rates ? estimateCostUsd(u, rates) : null,
      },
      exceeded,
      live,
    };
  };

  const changed = () => {
    const snap = snapshot();
    for (const fn of listeners) {
      try { fn(snap); } catch {}
    }
  };

  /**
   * @param {() => boolean} apply
   * @param {boolean} final
   */
  const observe = (apply, final) => {
    if (!apply()) return exceeded;
    if (!final) live = true;
    const result = check();
    changed();
    return result;
  };

  return {
    limits,
    /**
     * @param {string | number} key
     * @param {unknown} raw
     */
    observeStep(key, raw) {
      return observe(() => {
        const u = normalizeUsage(raw);
        if (!u) return false;
        steps.set(String(key), u);
        return true;
      }, false);
    },
    /** @param {unknown} raw */
    observeDelta(raw) {
      return observe(() => {
        const u = normalizeUsage(raw);
        if (!u) return false;
        deltas = addUsage(deltas, u);
        return true;
      }, false);
    },
    /**
     * @param {unknown} raw
     * @param {{final?: boolean}} [opts] final: the turn has ended (a result event)
     */
    observeTotal(raw, { final = false } = {}) {
      return observe(() => {
        const u = normalizeUsage(raw);
        if (!u) return false;
        total = maxUsage(total, u);
        return true;
      }, final);
    },
    /** Marks a refusal before launch (quota below the minimum). */
    refuse() {
      exceeded = 'min_quota';
      changed();
    },
    exceeded: () => exceeded,
    snapshot,
    /** @param {(snapshot: BudgetSnapshot) => void} fn */
    onChange(fn) { listeners.push(fn); },
  };
}

/** @typedef {ReturnType<typeof createBudgetMeter>} BudgetMeter */

/**
 * Whether any limit is set.
 * @param {BudgetLimits} limits
 */
export function hasBudget(limits) {
  return limits.tokens !== null || limits.cost_usd !== null || limits.min_quota_percent !== null;
}
