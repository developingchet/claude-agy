import { EXIT } from './cli.mjs';
import { redactSecrets } from './review.mjs';

export function redactValueDeep(value, stats) {
  if (typeof value === 'string') {
    const res = redactSecrets(value);
    stats.count += res.redactionCount;
    for (const k of res.kinds) stats.kinds.add(k);
    return res.text;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValueDeep(item, stats));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactValueDeep(v, stats);
    }
    return out;
  }
  return value;
}

// A sign-in URL's query and fragment carry per-session OAuth state (state,
// PKCE challenge, login hints). The URL belongs to a process the wrapper has
// already stopped, so the host and path are enough to show where sign-in
// would go; `agy login` starts a fresh flow.
export function redactAuthUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return rawUrl;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return '[REDACTED:AUTH_URL]';
  }
  if (!parsed.search && !parsed.hash && !parsed.username && !parsed.password) return rawUrl;
  return `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search ? '?[REDACTED]' : ''}`;
}

export function makeEnvelope(fields) {
  return {
    ok: false, status: 'AGY_FAILED', exit_code: EXIT.AGY_FAILED, mode: null,
    conversation_id: null, model: null, response: null, structured_output: null,
    denied_actions: [], finished_reason: null, usage: null, duration_ms: 0,
    dispatched: false, changed_files: null, error: null, agy_error: null, warnings: [], ...fields,
  };
}

export function tryParseJsonFromResponse(text) {
  if (typeof text !== 'string') return { ok: false, value: null };
  let trimmed = text.trim();
  if (!trimmed) return { ok: false, value: null };
  const fence = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  if (fence) {
    trimmed = fence[1].trim();
  }
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false, value: null };
  }
}
