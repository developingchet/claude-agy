// Data helpers for the AGY run pane and /agy-stats: what a finished run's
// envelope leaves for the pane to show, the bounded diff drawn from it, and
// the text summary of the run journal. Pure functions with no engine calls,
// so they hold to the same rules as register.mjs and are tested directly.

export const DETAIL_LIMITS = Object.freeze({
  text: 240,
  warnings: 10,
  deniedActions: 10,
  decisions: 20,
  violations: 20,
  files: 30,
  diffChars: 6000,
  diffFiles: 20,
  refused: 200,
  usageKeys: 8,
  budgetKeys: 8,
});

// C0 and C1 controls, zero-width and bidirectional marks: a drawn string may
// hold none of them, and a run's output must not reorder or hide pane text.
const HIDDEN_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
// The same set without tab and newline, which a diff keeps.
const HIDDEN_DIFF_CHARS_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const SCALAR_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,40}$/;

/**
 * One line of text safe to draw: hidden characters become spaces, runs of
 * whitespace collapse, and anything past `max` characters is cut.
 * @param {unknown} value
 * @param {number} [max]
 * @returns {string}
 */
export function cleanText(value, max = DETAIL_LIMITS.text) {
  if (value === null || value === undefined) return '';
  const text = String(value).replace(HIDDEN_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, Math.max(0, max - 3))}...` : text;
}

/**
 * One denied action as text. Antigravity reports a bare tool name in
 * stream-json and an object in some ACP results; both become a stable
 * description instead of the string "[object Object]".
 * @param {unknown} value
 * @returns {string}
 */
export function formatDeniedAction(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = /** @type {Record<string, unknown>} */ (value);
    for (const key of ['tool', 'name', 'action', 'toolName']) {
      const field = record[key];
      if (typeof field === 'string' && field.trim()) return field;
    }
    for (const key of ['reason', 'detail']) {
      const field = record[key];
      if (typeof field === 'string' && field.trim()) return field;
    }
    try {
      return JSON.stringify(value);
    } catch {
      return 'unknown action';
    }
  }
  return value === null || value === undefined ? '' : String(value);
}

/**
 * @param {unknown} list
 * @returns {string[]}
 */
export function formatDeniedActions(list) {
  return Array.isArray(list) ? list.map(formatDeniedAction).filter((v) => v.trim()) : [];
}

/**
 * @param {unknown} list
 * @param {number} limit
 * @returns {{items: string[], more: number}}
 */
function cleanList(list, limit) {
  const all = Array.isArray(list) ? list.filter((v) => typeof v === 'string' && v.trim()) : [];
  return { items: all.slice(0, limit).map((v) => cleanText(v)), more: Math.max(0, all.length - limit) };
}

/**
 * @param {unknown} list
 * @param {number} limit
 * @returns {{items: string[], more: number}}
 */
function deniedActionList(list, limit) {
  const all = formatDeniedActions(list);
  return { items: all.slice(0, limit).map((v) => cleanText(v)), more: Math.max(0, all.length - limit) };
}

/**
 * Numeric token counts agy reported, keyed as it named them.
 * @param {unknown} usage
 * @returns {Record<string, number> | null}
 */
export function pickUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const out = {};
  for (const [key, value] of Object.entries(usage)) {
    if (Object.keys(out).length >= DETAIL_LIMITS.usageKeys) break;
    if (!SCALAR_KEY_RE.test(key)) continue;
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) out[key] = Math.round(value);
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Scalar fields of an object such as a budget report, cleaned for drawing.
 * @param {unknown} source
 * @returns {Record<string, string | number | boolean> | null}
 */
function pickScalars(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (Object.keys(out).length >= DETAIL_LIMITS.budgetKeys) break;
    if (!SCALAR_KEY_RE.test(key)) continue;
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'string' && value.trim()) out[key] = cleanText(value, 80);
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * A run's token and cost budget as the wrapper reports it (`limits`, `used`,
 * `exceeded`), in the envelope's `budget` or a `budget` progress event.
 * @param {unknown} budget
 * @returns {{limits: Record<string, string | number | boolean> | null, used: Record<string, string | number | boolean> | null, exceeded: string | null, measurement?: string} | null}
 */
export function summarizeBudget(budget) {
  if (!budget || typeof budget !== 'object' || Array.isArray(budget)) return null;
  const b = /** @type {Record<string, unknown>} */ (budget);
  const limits = pickScalars(b.limits);
  const used = pickScalars(b.used);
  const exceeded = typeof b.exceeded === 'string' && b.exceeded ? cleanText(b.exceeded, 60) : null;
  if (!limits && !used && !exceeded) return null;
  const measurement = b.measurement === 'unknown' || b.measurement === 'live' ||
    b.measurement === 'final' || b.measurement === 'not_started' ? b.measurement : null;
  return { limits, used, exceeded, ...(measurement ? { measurement } : {}) };
}

/**
 * `used tokens 1,200, cost_usd 0.01 | limits max_tokens 5,000 | exceeded max_tokens`.
 * @param {ReturnType<typeof summarizeBudget>} budget
 * @returns {string}
 */
export function budgetLine(budget) {
  if (!budget) return '';
  const fmt = (/** @type {Record<string, unknown> | null} */ o) => Object.entries(o ?? {})
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([k, v]) => `${k === 'cost_usd' && o === budget.used ? 'estimated USD' : k} ${typeof v === 'number' && Number.isInteger(v) ? groupDigits(v) : v}`)
    .join(', ');
  const parts = [];
  const used = fmt(budget.used);
  const limits = fmt(budget.limits);
  if (budget.measurement) parts.push(`usage ${budget.measurement}`);
  if (used) parts.push(`used ${used}`);
  if (limits) parts.push(`limits ${limits}`);
  if (budget.exceeded) parts.push(`exceeded ${budget.exceeded}`);
  return parts.join(' | ');
}

/**
 * @param {unknown} p
 * @returns {string}
 */
function normalizeRefPath(p) {
  return String(p ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
}

/**
 * Paths a policy refused in this run: the paths of policy violations, the
 * targets of denied permission requests and the denied actions. `all` is set
 * when a refused write named no path, so no file of the diff can be cleared.
 * @param {any} envelope
 * @returns {{paths: string[], all: boolean}}
 */
export function refusedTargets(envelope) {
  const env = envelope && typeof envelope === 'object' ? envelope : {};
  const paths = new Set();
  let all = false;
  const add = (value) => {
    const p = normalizeRefPath(value);
    if (p && paths.size < DETAIL_LIMITS.refused) paths.add(p);
  };
  for (const v of Array.isArray(env.policy_violations) ? env.policy_violations : []) {
    if (!v || typeof v !== 'object') continue;
    if (typeof v.path === 'string' && v.path.trim()) add(v.path);
    else if (v.access === 'write') all = true;
  }
  for (const d of Array.isArray(env.policy_decisions) ? env.policy_decisions : []) {
    if (d && typeof d === 'object' && d.decision === 'deny' && typeof d.target === 'string') add(d.target);
  }
  for (const a of Array.isArray(env.denied_actions) ? env.denied_actions : []) {
    if (typeof a === 'string') add(a);
  }
  return { paths: [...paths], all };
}

/**
 * @param {string} candidate normalized diff path
 * @param {string[]} refused normalized refused paths
 */
function isRefusedPath(candidate, refused) {
  if (!candidate) return false;
  return refused.some((r) => r === candidate || r.endsWith(`/${candidate}`) || candidate.endsWith(`/${r}`));
}

/**
 * Whether a changed file is one a policy refused, so the run diff leaves it
 * out. `refused` comes from `refusedTargets`; its `all` flag is the caller's
 * to check.
 * @param {string} p path relative to the repository root
 * @param {{paths: string[]}} refused
 * @returns {boolean}
 */
export function isRefusedDiffPath(p, refused) {
  return isRefusedPath(normalizeRefPath(p), refused.paths);
}

/** @type {Readonly<Record<string, string>>} */
const C_STRING_ESCAPES = Object.freeze({ a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '"': '"', '\\': '\\' });

/**
 * A path as git writes it in diff headers, with C-style quoting removed:
 * git quotes a name that holds a double quote, a backslash or a control
 * character (`"a/sec\"ret.txt"`) and spells bytes it will not print as
 * octal escapes of their UTF-8 encoding. A name that is not quoted, or does
 * not decode, comes back as is.
 * @param {string} value
 * @returns {string}
 */
export function unquoteGitPath(value) {
  if (value.length < 2 || !value.startsWith('"') || !value.endsWith('"')) return value;
  const inner = value.slice(1, -1);
  if (!/^(?:[^\\"]|\\(?:[0-3][0-7]{2}|[abfnrtv"\\]))*$/.test(inner)) return value;
  try {
    return decodeURIComponent(inner.replace(/\\([0-3][0-7]{2}|[abfnrtv"\\])|[^\\]+/g, (chunk, esc) => {
      if (esc === undefined) return encodeURIComponent(chunk);
      if (esc.length === 3) return `%${parseInt(esc, 8).toString(16).padStart(2, '0')}`;
      return encodeURIComponent(C_STRING_ESCAPES[esc]);
    }));
  } catch {
    return value;
  }
}

/**
 * A `---` or `+++` operand as a path: unquoted, the `a/` or `b/` prefix and
 * a trailing timestamp dropped, `/dev/null` kept as is.
 * @param {string} raw
 */
function diffOperandPath(raw) {
  const value = raw.split('\t')[0].trim();
  if (value === '/dev/null') return value;
  return unquoteGitPath(value).replace(/^[ab]\//, '');
}

/**
 * The new path of a `diff --git a/x b/x` header, either operand quoted or
 * not. A quoted operand holds no unescaped quote, so ` "b/` only starts one.
 * @param {string} line
 */
function gitHeaderPath(line) {
  const rest = line.slice('diff --git '.length);
  if (rest.endsWith('"')) {
    const quoted = rest.lastIndexOf(' "b/');
    const name = quoted === -1 ? '' : unquoteGitPath(rest.slice(quoted + 1));
    if (name.startsWith('b/')) return name.slice(2);
  }
  const at = rest.lastIndexOf(' b/');
  return at === -1 ? '' : rest.slice(at + 3);
}

/**
 * @typedef {{headerPath: string, oldLabel: string | null, newLabel: string | null, oldPath: string | null, newPath: string | null, hunks: string[]}} DiffFile
 */

/**
 * Splits unified-diff text into files and their complete hunks. A hunk whose
 * line counts its header does not meet (a diff cut short) is dropped, and so
 * is any hunk outside a file's `---`/`+++` pair, so nothing is drawn that
 * cannot be attributed to a path.
 * @param {string} text
 * @returns {DiffFile[]}
 */
export function parseUnifiedDiff(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').replace(HIDDEN_DIFF_CHARS_RE, '?').split('\n');
  /** @type {DiffFile[]} */
  const files = [];
  /** @type {DiffFile | null} */
  let cur = null;
  /**
   * @param {string} headerPath
   * @returns {DiffFile}
   */
  const startFile = (headerPath) => {
    const file = { headerPath, oldLabel: null, newLabel: null, oldPath: null, newPath: null, hunks: [] };
    files.push(file);
    return file;
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith('diff --git ')) {
      cur = startFile(gitHeaderPath(line));
      i += 1;
      continue;
    }
    if (line.startsWith('--- ') && (lines[i + 1] ?? '').startsWith('+++ ')) {
      const file = cur && cur.newLabel === null && cur.hunks.length === 0 ? cur : startFile('');
      cur = file;
      file.oldLabel = line.slice(4).split('\t')[0];
      file.newLabel = lines[i + 1].slice(4).split('\t')[0];
      file.oldPath = diffOperandPath(line.slice(4));
      file.newPath = diffOperandPath(lines[i + 1].slice(4));
      i += 2;
      continue;
    }
    const hunk = HUNK_RE.exec(line);
    if (hunk && cur && cur.newLabel !== null) {
      let oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      let newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
      const body = [line];
      i += 1;
      while (i < lines.length && (oldLeft > 0 || newLeft > 0)) {
        const l = lines[i];
        const isLast = i === lines.length - 1;
        if (l.startsWith(' ') || (l === '' && !isLast)) { oldLeft -= 1; newLeft -= 1; }
        else if (l.startsWith('-')) oldLeft -= 1;
        else if (l.startsWith('+')) newLeft -= 1;
        else if (!l.startsWith('\\')) break;
        body.push(l);
        i += 1;
      }
      if (i < lines.length && lines[i].startsWith('\\')) {
        body.push(lines[i]);
        i += 1;
      }
      if (oldLeft === 0 && newLeft === 0) cur.hunks.push(body.join('\n'));
      continue;
    }
    i += 1;
  }
  return files;
}

/**
 * The part of a run's diff the pane may draw: whole hunks of files no policy
 * refused, at most `maxChars` characters and `maxFiles` files. Never cuts a
 * hunk, since a cut hunk does not parse as a diff.
 * @param {string} text
 * @param {{paths: string[], all: boolean}} refused
 * @param {{maxChars?: number, maxFiles?: number}} [limits]
 * @returns {{text: string, files: number, omitted: number, truncated: boolean}}
 */
export function boundDiff(text, refused, { maxChars = DETAIL_LIMITS.diffChars, maxFiles = DETAIL_LIMITS.diffFiles } = {}) {
  const files = parseUnifiedDiff(text);
  const withHunks = files.filter((f) => f.hunks.length > 0 && f.newLabel !== null);
  if (refused.all) return { text: '', files: 0, omitted: withHunks.length, truncated: false };
  const blocks = [];
  let used = 0;
  let omitted = 0;
  let truncated = false;
  for (const file of withHunks) {
    const candidates = [file.headerPath, file.oldPath, file.newPath]
      .filter((p) => typeof p === 'string' && p && p !== '/dev/null')
      .map(normalizeRefPath);
    if (candidates.some((p) => isRefusedPath(p, refused.paths))) {
      omitted += 1;
      continue;
    }
    if (blocks.length >= maxFiles) {
      truncated = true;
      break;
    }
    let block = `--- ${file.oldLabel}\n+++ ${file.newLabel}`;
    let kept = 0;
    for (const hunk of file.hunks) {
      if (used + block.length + hunk.length + 2 > maxChars) {
        truncated = true;
        break;
      }
      block += `\n${hunk}`;
      kept += 1;
    }
    if (kept > 0) {
      blocks.push(block);
      used += block.length + 1;
    }
    if (truncated) break;
  }
  return { text: blocks.join('\n'), files: blocks.length, omitted, truncated };
}

/**
 * @param {unknown} list
 */
function cleanPaths(list) {
  return Array.isArray(list) ? list.filter((p) => typeof p === 'string' && p).map((p) => cleanText(p, 160)) : [];
}

/**
 * @param {any} cf
 */
function summarizeChangedFiles(cf) {
  if (!cf || typeof cf !== 'object' || !(cf.is_git_repo || cf.isolated)) return null;
  const added = cleanPaths(cf.added);
  const modified = cleanPaths(cf.modified);
  const deleted = cleanPaths(cf.deleted);
  const total = added.length + modified.length + deleted.length;
  let room = DETAIL_LIMITS.files;
  const take = (list) => {
    const kept = list.slice(0, Math.max(0, room));
    room -= kept.length;
    return kept;
  };
  return {
    added: take(added),
    modified: take(modified),
    deleted: take(deleted),
    total,
    skipped: Boolean(cf.skipped),
    error: cf.error ? cleanText(cf.error) : null,
  };
}

/**
 * What the pane keeps of a finished run's envelope, every list and string
 * bounded: token usage, a budget report when the wrapper adds one, warnings,
 * denied actions, policy decisions and violations, changed files and the
 * drawable part of the diff.
 * @param {any} envelope
 */
export function summarizeEnvelope(envelope) {
  if (!envelope || typeof envelope !== 'object') return null;
  const refused = refusedTargets(envelope);
  const cf = envelope.changed_files && typeof envelope.changed_files === 'object' ? envelope.changed_files : null;
  const rawDiff = cf && typeof cf.diff === 'string' ? cf.diff : (typeof envelope.diff === 'string' ? envelope.diff : '');
  const diff = rawDiff ? boundDiff(rawDiff, refused) : null;
  const warnings = cleanList(envelope.warnings, DETAIL_LIMITS.warnings);
  const denied = deniedActionList(envelope.denied_actions, DETAIL_LIMITS.deniedActions);
  const decisions = Array.isArray(envelope.policy_decisions) ? envelope.policy_decisions.filter((d) => d && typeof d === 'object') : [];
  const violations = Array.isArray(envelope.policy_violations) ? envelope.policy_violations.filter((v) => v && typeof v === 'object') : [];
  const budget = summarizeBudget(envelope.budget);
  const budgetUsed = envelope.budget && typeof envelope.budget === 'object' ? envelope.budget.used : null;
  return {
    status: cleanText(envelope.status, 40) || null,
    error: envelope.ok ? null : (cleanText(envelope.error) || null),
    usage: pickUsage(envelope.usage) ?? pickUsage(budgetUsed && typeof budgetUsed === 'object'
      ? Object.fromEntries(Object.entries(budgetUsed).filter(([k]) => k.endsWith('tokens')))
      : null),
    budget,
    warnings: warnings.items,
    moreWarnings: warnings.more,
    deniedActions: denied.items,
    moreDeniedActions: denied.more,
    policyDecisions: decisions.slice(0, DETAIL_LIMITS.decisions).map((d) => ({
      tool: cleanText(d.tool, 60) || 'tool',
      target: cleanText(d.target, 160),
      decision: cleanText(d.decision, 20) || 'unknown',
      source: cleanText(d.source, 20),
      rule: cleanText(d.rule, 120),
    })),
    moreDecisions: Math.max(0, decisions.length - DETAIL_LIMITS.decisions),
    policyViolations: violations.slice(0, DETAIL_LIMITS.violations).map((v) => ({
      tool: cleanText(v.tool, 60) || 'tool',
      access: cleanText(v.access, 20),
      target: cleanText(v.path ?? v.command ?? v.url ?? '', 160),
      decision: cleanText(v.decision, 20) || 'deny',
      reason: cleanText(v.reason, 160),
      reverted: v.reverted === true,
    })),
    moreViolations: Math.max(0, violations.length - DETAIL_LIMITS.violations),
    changedFiles: summarizeChangedFiles(cf),
    diff: diff && diff.text ? diff.text : null,
    diffFiles: diff ? diff.files : 0,
    diffOmitted: diff ? diff.omitted : 0,
    diffTruncated: diff ? diff.truncated : false,
  };
}

const CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * Whether a value can be passed to the wrapper as a conversation id.
 * @param {unknown} value
 * @returns {value is string}
 */
export function isConversationId(value) {
  return typeof value === 'string' && CONVERSATION_ID_RE.test(value);
}

/**
 * The prompt line that continues a finished run's conversation: it asks for
 * the same subagent with an `AGY resume:` header, ending where the person
 * types the follow-up.
 * @param {{conversationId?: unknown, subagentType?: unknown, role?: unknown}} run
 * @returns {string | null}
 */
export function resumeInstruction(run) {
  if (!run || !isConversationId(run.conversationId)) return null;
  const role = typeof run.role === 'string' && /^[a-z]+$/.test(run.role) ? run.role : 'worker';
  const type = typeof run.subagentType === 'string' && /^agy:[a-z]+$/.test(run.subagentType) ? run.subagentType : `agy:${role}`;
  return `Continue AGY conversation ${run.conversationId} with the ${type} subagent: start its task with the line "AGY resume: ${run.conversationId}", then this follow-up: `;
}

/**
 * @param {number} n
 * @returns {string}
 */
export function groupDigits(n) {
  const sign = n < 0 ? '-' : '';
  const digits = String(Math.abs(Math.round(n)));
  return sign + digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * `in 1,234 | out 567 | total 1,801`, from whichever counts are present.
 * @param {Record<string, number> | null | undefined} usage
 * @returns {string}
 */
export function usageLine(usage) {
  if (!usage || typeof usage !== 'object') return '';
  const input = usage.input_tokens ?? usage.inputTokens ?? usage.prompt_tokens;
  const output = usage.output_tokens ?? usage.outputTokens ?? usage.completion_tokens;
  const total = usage.total_tokens ?? usage.totalTokens
    ?? (Number.isFinite(input) || Number.isFinite(output) ? (input ?? 0) + (output ?? 0) : undefined);
  const parts = [];
  if (Number.isFinite(input)) parts.push(`in ${groupDigits(input)}`);
  if (Number.isFinite(output)) parts.push(`out ${groupDigits(output)}`);
  if (Number.isFinite(total)) parts.push(`total ${groupDigits(total)}`);
  if (parts.length === 0) {
    for (const [key, value] of Object.entries(usage)) parts.push(`${key} ${groupDigits(value)}`);
  }
  return parts.join(' | ');
}

/**
 * @param {unknown} ms
 * @returns {string}
 */
export function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.round((ms % 60000) / 1000);
  return minutes < 60 ? `${minutes}m ${seconds}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * `SUCCESS 12, TIMEOUT 2`, at most `limit` keys.
 * @param {unknown} counts
 * @param {number} [limit]
 */
function countsLine(counts, limit = 8) {
  if (!counts || typeof counts !== 'object') return '';
  const entries = Object.entries(counts).filter(([, n]) => typeof n === 'number');
  const shown = entries.slice(0, limit).map(([k, n]) => `${cleanText(k, 60)} ${n}`);
  if (entries.length > limit) shown.push(`+${entries.length - limit} more`);
  return shown.join(', ');
}

/**
 * The /agy-stats text for a `stats` JSON result.
 * @param {any} parsed
 * @returns {string}
 */
export function formatStatsReport(parsed) {
  const label = parsed?.window?.label && parsed.window.label !== 'all' ? `last ${cleanText(parsed.window.label, 40)}` : 'all retained runs';
  const total = Number(parsed?.total) || 0;
  const lines = [`AGY stats (${label}): ${total} run${total === 1 ? '' : 's'}, ${Number(parsed?.succeeded) || 0} succeeded, ${Number(parsed?.failed) || 0} failed${parsed?.running ? `, ${parsed.running} running` : ''}`];
  if (parsed?.journal?.journaled === false) {
    lines.push('The run journal is not available here, so there is nothing to summarize.');
    return lines.join('\n');
  }
  if (total === 0) {
    lines.push('No journal entries in this window.');
    return lines.join('\n');
  }
  const rows = [
    ['Status', parsed.by_status],
    ['Exit codes', parsed.by_exit_code],
    ['Models', parsed.by_model],
    ['Modes', parsed.by_mode],
    ['Transports', parsed.by_transport],
  ];
  for (const [name, counts] of rows) {
    const text = countsLine(counts);
    if (text) lines.push(`${name}: ${text}`);
  }
  const d = parsed.duration_ms;
  if (d && d.count > 0) {
    lines.push(`Duration: median ${formatDuration(d.median)}, p95 ${formatDuration(d.p95)}, max ${formatDuration(d.max)} (${d.count} finished run${d.count === 1 ? '' : 's'})`);
  }
  const t = parsed.tokens;
  lines.push(t && t.runs_with_usage > 0
    ? `Tokens: in ${groupDigits(t.input_tokens)}, out ${groupDigits(t.output_tokens)}, total ${groupDigits(t.total_tokens)} (${t.runs_with_usage} run${t.runs_with_usage === 1 ? '' : 's'} recorded usage)`
    : 'Tokens: not recorded in the journal for these runs.');
  const p = parsed.policy;
  lines.push(p && p.runs_with_policy_data > 0
    ? `Policy: ${p.permission_denials} permission denial(s), ${p.policy_violations} violation(s), ${p.denied_actions} denied action(s) (${p.runs_with_policy_data} run${p.runs_with_policy_data === 1 ? '' : 's'} recorded policy data)`
    : 'Policy: denials and violations not recorded in the journal for these runs.');
  const failures = Array.isArray(parsed.recent_failures) ? parsed.recent_failures : [];
  if (failures.length > 0) {
    lines.push('Recent failures:');
    for (const f of failures) {
      const meta = [];
      if (Number.isInteger(f.exit_code)) meta.push(`exit ${f.exit_code}`);
      if (f.model) meta.push(cleanText(f.model, 60));
      const duration = formatDuration(f.duration_ms);
      if (duration) meta.push(duration);
      if (f.started_at) meta.push(cleanText(f.started_at, 30).slice(0, 16).replace('T', ' '));
      const id = cleanText(f.conversation_id || f.run_id || 'unknown', 80);
      const err = f.error ? ` - ${cleanText(f.error, 120)}` : '';
      lines.push(`- ${id} [${cleanText(f.status, 40)}] (${meta.join(', ')})${err}`);
    }
  }
  if (parsed.journal?.truncated) lines.push('Only the newest part of a large journal was read.');
  return lines.join('\n');
}

/** Add the retained records to completed turns already evicted from the pane.
 * @param {any[]} runs
 * @param {{tracked:number, measured:number, tokens:number|null, priced:number, estimated_usd:number|null}|null} [archive]
 */
export function sessionTotals(runs, archive = null) {
  let measured = archive?.measured ?? 0;
  let tokens = archive?.tokens ?? 0;
  let priced = archive?.priced ?? 0;
  let cost = archive?.estimated_usd ?? 0;
  for (const run of runs) {
    const budget = run.detail?.budget ?? run.liveBudget;
    const u = run.detail?.usage;
    const parts = [u?.input_tokens ?? u?.inputTokens ?? u?.prompt_tokens,
      u?.output_tokens ?? u?.outputTokens ?? u?.completion_tokens,
      u?.thinking_tokens ?? u?.thinkingTokens ?? u?.reasoning_tokens];
    const total = budget?.used?.tokens ?? u?.total_tokens ?? u?.totalTokens ??
      (parts.some(Number.isFinite) ? parts.reduce((n, v) => n + (Number.isFinite(v) ? v : 0), 0) : null);
    if (Number.isFinite(total) && total >= 0) { measured++; tokens += total; }
    const dollars = budget?.used?.cost_usd;
    if (Number.isFinite(dollars) && dollars >= 0) { priced++; cost += dollars; }
  }
  return { tracked: runs.length + (archive?.tracked ?? 0), measured, tokens: measured ? tokens : null, priced, estimated_usd: priced ? Number(cost.toFixed(6)) : null,
    unresolved: runs.filter(run => run.status === 'orphaned').length };
}

// Run lifecycle, cancellation reconciliation and progress events.
// Bound the transcript shown in the run pane.
export const RUN_TRANSCRIPT_LINES = 40;
const MAX_TRACKED_RUNS = 50;

// Characters that render as nothing or as blank space without being
// whitespace: control and format characters (bidirectional marks, zero-width
// characters, the Arabic letter mark U+061C, tag characters U+E0000-E007F),
// line and paragraph separators, variation selectors, combining marks that
// show nothing, and the Hangul and Braille blanks. Characters above U+FFFF
// are matched as surrogate pairs.
const HIDDEN_CHAR_RE = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb]|\udb40[\udc00-\udc7f\udd00-\uddef]|\ud804[\udcbd\udccd]|\ud80d[\udc30-\udc3f]|\ud82f[\udca0-\udca3]|\ud834[\udd73-\udd7a]/g;
// Runs of more than three blanks are shown as a count, so a long run cannot
// push the rest of a command out of view.
const BLANK_RUN_RE = /[ \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]{4,}/g;

// Invisible characters become visible escapes and long blank runs a marked
// count, so a request cannot forge lines or hide text in the approval
// question.
export function visibleText(text) {
  return String(text)
    .replace(/\r\n|\r|\n/g, ' \u23CE ')
    .replace(HIDDEN_CHAR_RE, (c) => {
      const cp = c.codePointAt(0) ?? 0;
      return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, '0')}`;
    })
    .replace(BLANK_RUN_RE, (run) => ` [${run.length} blanks] `);
}

export function approvalTarget(approval) {
  const paths = Array.isArray(approval.paths) ? approval.paths.filter((p) => typeof p === 'string') : [];
  let target = approval.command || approval.url || '';
  if (!target && paths.length > 0) {
    const more = Number.isFinite(approval.path_count) && approval.path_count > paths.length ? ` and ${approval.path_count - paths.length} more` : '';
    target = `${paths.join(', ')}${more}`;
  }
  if (!target) target = approval.path || '';
  const tool = visibleText(approval.tool || 'tool');
  return target ? `${tool}: ${visibleText(target)}` : tool;
}

export function pruneCompletedRuns(runs, maxEntries = MAX_TRACKED_RUNS) {
  const keys = Object.keys(runs);
  if (keys.length <= maxEntries) return runs;
  const completed = [];
  for (const key of keys) {
    const entry = runs[key];
    if (!entry || (entry.status !== 'running' && entry.status !== 'starting' && entry.status !== 'orphaned')) {
      completed.push({ key, ts: Number.isFinite(entry?.updatedAt) ? entry.updatedAt : 0 });
    }
  }
  const excess = keys.length - maxEntries;
  if (excess <= 0 || completed.length === 0) return runs;
  completed.sort((a, b) => a.ts - b.ts);
  const toDrop = new Set(completed.slice(0, excess).map((c) => c.key));
  const pruned = {};
  for (const key of keys) {
    if (!toDrop.has(key)) pruned[key] = runs[key];
  }
  return pruned;
}

// Store the rollup with the records in one compare-and-set operation. Read
// pre-upgrade sessions in their original map form until the first eviction.
export function unpackRunState(value) {
  if (value?.schema === 2 && value.records && value.archived) return value;
  return { records: value && typeof value === 'object' ? value : {}, archived: null };
}

export function nextRunState(value, mutator) {
  const { records, archived } = unpackRunState(value);
  const changed = mutator(records);
  const retired = [];
  for (const [id, prior] of Object.entries(records)) {
    if (!prior || isActiveRun(prior) || prior.status === 'orphaned') continue;
    const next = changed[id];
    if (!next || next.status === 'starting' || next.turnId !== prior.turnId) retired.push(prior);
  }
  const kept = pruneCompletedRuns(changed);
  for (const [id, record] of Object.entries(changed)) {
    if (record && !Object.hasOwn(kept, id)) retired.push(record);
  }
  if (!archived && !retired.length) return kept;
  return { schema: 2, records: kept, archived: sessionTotals(retired, archived) };
}

export function isActiveRun(run) {
  return run.status === 'running' || run.status === 'starting';
}

// `<pid>@<start ms>` lets kill-pids refuse a PID the OS has since reused.
export function killPidSpec(run) {
  const started = run.agyStartedAt;
  return Number.isSafeInteger(started) && started > 0 ? `${run.agyPid}@${started}` : String(run.agyPid);
}

export function sameRun(cur, run) {
  return cur && cur.turnId === run.turnId && cur.startedAt === run.startedAt
    && cur.cancelFile === run.cancelFile;
}

export function settleTrackedStops(all, active, signaled, confirmed, now, finalStatus, neverStarted) {
  const stopped = new Set();
  const unresolved = [];
  const next = { ...all };
  for (const run of active) {
    const cur = all[run.agentId];
    const same = sameRun(cur, run);
    const tracked = same && (isActiveRun(cur) || cur.status === 'orphaned');
    const unchanged = tracked && cur.agyPid === run.agyPid && cur.agyStartedAt === run.agyStartedAt;
    const killed = unchanged && (neverStarted && !cur.agyPid || confirmed?.has(cur.agyPid));
    if (killed) stopped.add(run.agentId);
    else unresolved.push({ agentId: run.agentId, pid: same ? cur.agyPid : run.agyPid });
    if (!tracked) continue;
    const pending = !killed && !cur.agyPid && signaled.has(run.agentId);
    next[run.agentId] = {
      ...cur,
      status: killed ? finalStatus : 'orphaned',
      phase: killed ? (finalStatus === 'aborted' ? 'aborted' : 'done') : pending ? 'cancellation_requested' : 'orphaned',
      cancelRequestedAt: signaled.has(run.agentId) ? now : cur.cancelRequestedAt ?? null,
      activeTool: killed ? null : cur.activeTool ?? null,
      agyPid: killed ? null : cur.agyPid ?? null,
      agyStartedAt: killed ? null : cur.agyStartedAt ?? null,
      updatedAt: now,
    };
  }
  return { next, stopped, unresolved };
}

export function applyProgressEvent(currentRun, ev) {
  const next = { ...currentRun, updatedAt: Date.now() };
  const transcriptLine = progressEventToThinkingText(ev);
  if (transcriptLine) {
    next.transcript = [...(Array.isArray(currentRun.transcript) ? currentRun.transcript : []), transcriptLine.trim()]
      .slice(-RUN_TRANSCRIPT_LINES);
  }
  if (ev.event === 'child_pid' && Number.isInteger(ev.pid) && ev.pid > 0) {
    next.agyPid = ev.pid;
    next.agyStartedAt = Number.isSafeInteger(ev.started_at) && ev.started_at > 0 ? ev.started_at : null;
  } else if (ev.event === 'init') {
    next.phase = 'init';
    if (ev.model) next.model = ev.model;
    if (ev.conversation_id) next.conversationId = ev.conversation_id;
    if (ev.transport) next.transport = ev.transport;
    if (ev.mode) next.mode = ev.mode;
  } else if (ev.event === 'tool') {
    next.phase = 'tool';
    if (Number.isFinite(ev.step_index)) next.steps = Math.max(next.steps || 0, ev.step_index);
    next.lastTool = ev.name || next.lastTool || null;
    next.activeTool = ev.state === 'ACTIVE' ? (ev.name || 'tool') : null;
    if (typeof ev.preview === 'string' && ev.preview) next.lastPreview = ev.preview;
  } else if (ev.event === 'subagent') {
    next.phase = 'subagent';
    if (Number.isFinite(ev.count)) next.subagentCount = ev.count;
    if (Number.isFinite(ev.active)) next.subagentActive = ev.active;
  } else if (ev.event === 'budget') {
    next.liveBudget = summarizeBudget(ev);
  } else if (ev.event === 'heartbeat') {
    if (Number.isFinite(ev.elapsed_ms)) next.elapsedMs = ev.elapsed_ms;
    if (Number.isFinite(ev.steps)) next.steps = Math.max(next.steps || 0, ev.steps);
  } else if (ev.event === 'permission_request') {
    next.pendingApproval = {
      id: typeof ev.id === 'string' ? ev.id : '',
      tool: ev.tool || 'tool',
      command: typeof ev.command === 'string' ? ev.command : '',
      path: typeof ev.path === 'string' ? ev.path : '',
      url: typeof ev.url === 'string' ? ev.url : '',
    };
  } else if (ev.event === 'permission_resolved') {
    if (!next.pendingApproval || next.pendingApproval.id === ev.id) next.pendingApproval = null;
  } else if (ev.event === 'done') {
    next.phase = 'done';
    next.pendingApproval = null;
    next.activeTool = null;
    next.agyPid = null;
    next.agyStartedAt = null;
    next.status = ev.exit_code === 0 ? 'done' : 'error';
    if (Number.isFinite(ev.duration_ms)) next.durationMs = ev.duration_ms;
    if (Number.isInteger(ev.exit_code)) next.exitCode = ev.exit_code;
  }
  return next;
}

export function progressEventToThinkingText(ev) {
  if (ev.event === 'init') {
    const mode = ev.mode || 'auto';
    const model = ev.model ? ` | ${ev.model}` : '';
    const transport = ev.transport ? ` | ${ev.transport}` : '';
    return `[AGY ${mode}${model}${transport}] session initialized\n`;
  }
  if (ev.event === 'tool') {
    const step = Number.isFinite(ev.step_index) ? `step ${ev.step_index}` : 'step';
    const preview = ev.preview ? `: ${ev.preview}` : '';
    return `[AGY ${step}] ${ev.name || 'tool'} (${ev.state || 'ACTIVE'})${preview}\n`;
  }
  if (ev.event === 'subagent') {
    return `[AGY subagents] ${ev.active ?? 0}/${ev.count ?? 0} active\n`;
  }
  if (ev.event === 'permission_request') {
    return `[AGY approval] waiting for the person: ${approvalTarget(ev)}\n`;
  }
  if (ev.event === 'permission_resolved') {
    return `[AGY approval] ${ev.decision === 'allow' ? 'allowed' : 'denied'} (${ev.source || 'person'})\n`;
  }
  return '';
}
