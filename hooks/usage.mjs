// Shared, host-independent normalization for the wrapper and Claude hook VM.
/**
 * @typedef {object} TokenUsage
 * @property {number} input
 * @property {number} output
 * @property {number} thinking
 * @property {number} cache_read
 * @property {number} tokens   input + output + thinking, or a higher total when the breakdown is incomplete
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
    tokens: Math.max(counted, total ?? 0),
  };
}
