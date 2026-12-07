// Summary of the run journal for `agy.mjs stats`: counts by status, exit
// code, provider, model, mode and transport, durations, token usage and
// policy counts where the journal recorded them, and the latest failures.
// Pure functions over journal entries; reading the journal is journal.mjs's.

const SINCE_UNITS_MS = Object.freeze({
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000,
});
const SINCE_MAX_MS = 3650 * SINCE_UNITS_MS.d;
const MAX_KEYS_PER_DIMENSION = 50;
const MAX_LABEL_CHARS = 80;
const MAX_ERROR_CHARS = 160;
const SUCCESS_STATUS = 'SUCCESS';
const NON_FAILURE_STATUSES = new Set([SUCCESS_STATUS, 'RUNNING']);

/**
 * Parses a `--since` window: `<N>m`, `<N>h`, `<N>d`, `<N>w`, or an ISO 8601
 * date or time in the past. Returns the window's start in epoch ms, or null
 * when the value is not one of those forms.
 * @param {unknown} raw
 * @param {number} now
 * @returns {{sinceMs: number, label: string} | null}
 */
export function parseSince(raw, now) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  const rel = /^(\d{1,6})([mhdw])$/i.exec(value);
  if (rel) {
    const amount = Number(rel[1]);
    const unit = /** @type {keyof typeof SINCE_UNITS_MS} */ (rel[2].toLowerCase());
    const span = amount * SINCE_UNITS_MS[unit];
    if (amount <= 0 || span > SINCE_MAX_MS) return null;
    return { sinceMs: now - span, label: `${amount}${unit}` };
  }
  if (!/^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms > now || now - ms > SINCE_MAX_MS) return null;
  return { sinceMs: ms, label: new Date(ms).toISOString() };
}

/**
 * @param {unknown} raw
 * @returns {number | null}
 */
function timestampOf(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

/**
 * When a run started; journal entries written before the run finished carry
 * only `started_at`, finished ones also `updated_at`.
 * @param {Record<string, any>} entry
 * @returns {number | null}
 */
export function entryStartMs(entry) {
  return timestampOf(entry.started_at) ?? timestampOf(entry.updated_at) ?? timestampOf(entry.timestamp);
}

/**
 * @template {string | null} F
 * @param {unknown} value
 * @param {F} fallback
 * @returns {string | F}
 */
function label(value, fallback) {
  if (typeof value !== 'string' && typeof value !== 'number') return fallback;
  const text = String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
  if (!text) return fallback;
  return text.length > MAX_LABEL_CHARS ? `${text.slice(0, MAX_LABEL_CHARS - 3)}...` : text;
}

/**
 * @param {Map<string, number>} counts
 * @param {string} key
 */
function bump(counts, key) {
  if (counts.has(key)) {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  } else if (counts.size < MAX_KEYS_PER_DIMENSION) {
    counts.set(key, 1);
  } else {
    counts.set('(other)', (counts.get('(other)') ?? 0) + 1);
  }
}

/**
 * Counts as a plain object, largest first, ties by key.
 * @param {Map<string, number>} counts
 * @returns {Record<string, number>}
 */
function sortedCounts(counts) {
  const out = {};
  for (const [key, n] of [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) out[key] = n;
  return out;
}

/**
 * Nearest-rank percentile of an ascending list.
 * @param {number[]} sorted
 * @param {number} p between 0 and 100
 * @returns {number | null}
 */
export function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

/**
 * @param {number[]} sorted
 * @returns {number | null}
 */
export function median(sorted) {
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/**
 * @param {unknown} n
 * @returns {number | null}
 */
function nonNegative(n) {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * @param {Record<string, any>} entry
 * @returns {boolean}
 */
function isFailure(entry) {
  const status = label(entry.status, '').toUpperCase();
  if (status) return !NON_FAILURE_STATUSES.has(status);
  return Number.isInteger(entry.exit_code) && entry.exit_code !== 0;
}

/**
 * @param {Record<string, any>} entry
 * @param {number | null} startMs
 */
function failureRecord(entry, startMs) {
  const error = typeof entry.error === 'string' && entry.error.trim()
    ? label(entry.error.length > MAX_ERROR_CHARS ? `${entry.error.slice(0, MAX_ERROR_CHARS - 3)}...` : entry.error, '')
    : null;
  return {
    run_id: label(entry.run_id, null),
    conversation_id: label(entry.conversation_id, null),
    status: label(entry.status, 'UNKNOWN').toUpperCase(),
    exit_code: Number.isInteger(entry.exit_code) ? entry.exit_code : null,
    provider: label(entry.provider, 'agy'),
    model: label(entry.model, null),
    started_at: startMs === null ? null : new Date(startMs).toISOString(),
    duration_ms: nonNegative(entry.duration_ms),
    error,
  };
}

/**
 * Summarizes journal entries (oldest first) whose start lies in
 * [sinceMs, now]. Entries with no readable time count only when no window is
 * set. Prompt and response text are never read: the journal holds neither.
 * @param {Record<string, any>[]} entries
 * @param {{sinceMs?: number | null, now?: number, failureLimit?: number}} [opts]
 */
export function computeRunStats(entries, { sinceMs = null, now = Date.now(), failureLimit = 10 } = {}) {
  const byStatus = new Map();
  const byExit = new Map();
  const byProvider = new Map();
  const byModel = new Map();
  const byMode = new Map();
  const byTransport = new Map();
  const durations = [];
  const tokens = { runs_with_usage: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  const policy = { runs_with_policy_data: 0, permission_denials: 0, policy_violations: 0, denied_actions: 0 };
  const failures = [];
  let total = 0;
  let succeeded = 0;
  let failed = 0;
  let running = 0;
  /** @type {number | null} */
  let oldestMs = null;
  /** @type {number | null} */
  let newestMs = null;

  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry !== 'object') continue;
    const startMs = entryStartMs(entry);
    if (sinceMs !== null && (startMs === null || startMs < sinceMs || startMs > now)) continue;
    total += 1;
    if (startMs !== null) {
      oldestMs = oldestMs === null ? startMs : Math.min(oldestMs, startMs);
      newestMs = newestMs === null ? startMs : Math.max(newestMs, startMs);
    }

    const status = label(entry.status, 'UNKNOWN').toUpperCase();
    bump(byStatus, status);
    if (status === SUCCESS_STATUS) succeeded += 1;
    else if (status === 'RUNNING') running += 1;
    if (Number.isInteger(entry.exit_code)) bump(byExit, String(entry.exit_code));
    bump(byProvider, label(entry.provider, 'agy'));
    bump(byModel, label(entry.model, '(default)'));
    bump(byMode, label(entry.mode, '(unknown)'));
    bump(byTransport, label(entry.transport, '(unknown)'));

    const duration = nonNegative(entry.duration_ms);
    if (duration !== null && status !== 'RUNNING') durations.push(duration);

    const usage = entry.usage && typeof entry.usage === 'object' ? entry.usage : null;
    if (usage) {
      const input = nonNegative(usage.input_tokens) ?? 0;
      const output = nonNegative(usage.output_tokens) ?? 0;
      const totalTokens = nonNegative(usage.total_tokens) ?? input + output;
      if (input > 0 || output > 0 || totalTokens > 0) {
        tokens.runs_with_usage += 1;
        tokens.input_tokens += input;
        tokens.output_tokens += output;
        tokens.total_tokens += totalTokens;
      }
    }

    const denials = nonNegative(entry.policy_denial_count);
    const violations = nonNegative(entry.policy_violation_count);
    const deniedActions = nonNegative(entry.denied_action_count);
    if (denials !== null || violations !== null || deniedActions !== null) {
      policy.runs_with_policy_data += 1;
      policy.permission_denials += denials ?? 0;
      policy.policy_violations += violations ?? 0;
      policy.denied_actions += deniedActions ?? 0;
    }

    if (isFailure(entry)) {
      failed += 1;
      failures.push(failureRecord(entry, startMs));
    }
  }

  durations.sort((a, b) => a - b);
  const recentFailures = failures
    .map((f, index) => ({ f, index }))
    .sort((a, b) => (Date.parse(b.f.started_at ?? '') || 0) - (Date.parse(a.f.started_at ?? '') || 0) || b.index - a.index)
    .slice(0, Math.max(0, failureLimit))
    .map(({ f }) => f);

  return {
    total,
    succeeded,
    failed,
    running,
    first_started_at: oldestMs === null ? null : new Date(oldestMs).toISOString(),
    last_started_at: newestMs === null ? null : new Date(newestMs).toISOString(),
    by_status: sortedCounts(byStatus),
    by_exit_code: sortedCounts(byExit),
    by_provider: sortedCounts(byProvider),
    by_model: sortedCounts(byModel),
    by_mode: sortedCounts(byMode),
    by_transport: sortedCounts(byTransport),
    duration_ms: {
      count: durations.length,
      median: median(durations),
      p95: percentile(durations, 95),
      max: durations.length > 0 ? durations[durations.length - 1] : null,
    },
    tokens,
    policy,
    recent_failures: recentFailures,
  };
}
