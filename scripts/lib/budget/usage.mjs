// Token accounting for per-run budgets. CLIs name their usage counters
// differently (AGY stream-json reports input_tokens, output_tokens,
// thinking_tokens and cache_read_tokens per agent step; ACP uses camelCase
// or nested forms), so every report is normalised first.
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
 * @property {number} tokens   input + output + thinking, or a higher total when the breakdown is incomplete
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

import { normalizeUsage } from '../../../hooks/usage.mjs';
export { normalizeUsage };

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
    // Final and step reports can provide complementary parts of one total.
    tokens: Math.max(a.tokens, b.tokens, Math.max(a.input, b.input)
      + Math.max(a.output, b.output) + Math.max(a.thinking, b.thinking)),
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
 * Tracks the usage of one run against its limits. Two kinds of report are
 * accepted:
 *   - observeStep(key, usage): one step's own usage (AGY stream-json); a
 *     repeated report for the same step replaces the earlier one;
 *   - observeTotal(usage): a running total for the whole turn (ACP updates
 *     and final results); the larger of it and the sum of the steps wins.
 * Each returns the limit that is exceeded, or null.
 *
 * @param {{limits: BudgetLimits, rates?: PriceRates | null}} input
 */
export function createBudgetMeter({ limits, rates = null }) {
  /** @type {Map<string, TokenUsage>} */
  const steps = new Map();
  let total = zeroUsage();
  let sum = zeroUsage();
  let observed = false;
  let finalObserved = false;
  let live = false;
  /** @type {'tokens' | 'cost' | 'min_quota' | null} */
  let exceeded = null;
  /** @type {((snapshot: BudgetSnapshot) => void)[]} */
  const listeners = [];

  const used = () => maxUsage(sum, total);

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
        cost_usd: rates && u.tokens <= u.input + u.output + u.thinking ? estimateCostUsd(u, rates) : null,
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
    observed = true;
    if (!final) live = true;
    else finalObserved = true;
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
        const old = steps.get(String(key));
        if (old) {
          sum.input -= old.input;
          sum.output -= old.output;
          sum.thinking -= old.thinking;
          sum.cache_read -= old.cache_read;
          sum.tokens -= old.tokens;
        }
        sum = addUsage(sum, u);
        steps.set(String(key), u);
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
    observed: () => observed,
    finalObserved: () => finalObserved,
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
