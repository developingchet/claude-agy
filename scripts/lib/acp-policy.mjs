// Client-side permission broker for `--enforce client` over ACP. AGY runs in
// its `default` mode, where it asks the client before shell commands and some
// reads; each request is decided by the Claude Code rules (deny > ask >
// allow), and an ask goes to the person through the answer channel. AGY does
// not ask before file writes, so writes are audited from the tool-call
// stream instead: a refused write stops the run at once and is reverted from
// the pre-run workspace copy when it lies in the workspace.
//
// Defaults when no rule matches: a write inside the workspace is allowed
// unless it touches a protected path (`.git`, agent and editor configuration,
// agent instruction files), a write outside it is refused (stop, reported
// unreverted), and a command, read or other request goes to the person.
//
// Reads and fetches AGY runs without asking are checked once they finish: one
// a deny or ask rule covers stops the run. The disclosure cannot be undone;
// the stop keeps it from going further.
//
// Commands run in AGY's terminal sandbox. A command that asks to bypass it
// (`BypassSandbox`) goes to the person even when an allow rule covers it: the
// rule allows the command, not running it with full disk and network access.

import { decideCommand, decidePath, decideUrl } from './client-rules.mjs';
import { answerFile, newAnswerTokens, newRequestId, waitForAnswer } from './permission-answers.mjs';
import { DEFAULT_ANSWER_TIMEOUT_SECONDS } from './plugin-config.mjs';
import { normalizeReportedPath, resolveRealPath, win32FileName } from './workspace-guard.mjs';

/**
 * @typedef {import('./client-rules.mjs').ClientRules} ClientRules
 * @typedef {import('./client-rules.mjs').PolicyContext} PolicyContext
 * @typedef {import('./client-rules.mjs').PolicyDecision} PolicyDecision
 * @typedef {import('./workspace-guard.mjs').WorkspaceGuard} WorkspaceGuard
 *
 * @typedef {object} ToolRequest
 * @property {'command'|'read'|'write'|'fetch'|'other'} kind
 * @property {string} tool AGY tool name
 * @property {string|null} command
 * @property {string[]} paths
 * @property {string|null} url
 * @property {boolean} bypassSandbox the command asks to run outside the terminal sandbox
 *
 * @typedef {object} DecisionRecord
 * @property {string} tool
 * @property {string} target
 * @property {'allow'|'deny'} decision
 * @property {'rule'|'default'|'person'|'timeout'|'no-answer-channel'|'aborted'|'invalid'|'too-long'} source
 * @property {string|null} rule
 *
 * @typedef {object} PolicyViolation
 * @property {string} tool
 * @property {'write'|'read'|'fetch'|'command'} access
 * @property {string} [path]
 * @property {string} [url]
 * @property {string} [command]
 * @property {'deny'|'ask'} decision
 * @property {string|null} rule
 * @property {string} reason
 * @property {boolean} reverted
 * @property {string} [revert_detail]
 */

const WRITE_KINDS = new Set(['edit', 'delete', 'move']);
export const WRITE_TOOL_RE = /^(?:write_file|write_to_file|create_file|edit_file|replace_file_content|multi_replace_file_content|replace_in_file|delete_file|move_file|rename_file|apply_patch|multi_edit|multiedit|notebook_edit|edit_notebook|str_replace|str_replace_editor|insert_edit_into_file|create_directory|delete_directory)$/i;
const READ_TOOL_RE = /^(?:view_file|read_file|view_file_outline|list_dir|grep_search|find_by_name)$/i;
const COMMAND_TOOL_RE = /^(?:run_command|run_shell_command|execute_command)$/i;
const FETCH_TOOL_RE = /^(?:read_url_content|read_url|fetch_url|web_fetch)$/i;
const PATH_KEYS = new Set(['Path', 'path', 'TargetFile', 'AbsolutePath', 'file_path', 'filePath', 'SearchPath', 'DirectoryPath', 'Destination', 'Source', 'paths', 'Paths']);
// Argument names that carry a path whatever tool reports them: FilePath,
// TargetDirectory, notebook_path, Uri, OldPath and the like.
const PATH_KEY_RE = /(?:path|uri|directory|destination|target_?file)$/i;
const PATCH_KEY_RE = /^(?:patch|input|diff|Patch|Input|Diff)$/;
const BYPASS_KEY_RE = /^bypass_?sandbox$/i;
const FINISHED_STATUSES = new Set(['completed', 'failed', 'done', 'error']);

// Writes here change what runs or instructs agents later, outside any
// sandbox; `.git` is also outside the pre-run copy, so a write there cannot
// be reverted. Without a rule that allows it, such a write is refused.
const PROTECTED_DIRS = new Set(['.git', '.claude', '.gemini', '.agents', '.vscode', '.idea', '.husky', '.githooks']);
const PROTECTED_FILES = new Set(['.mcp.json', '.envrc', 'claude.md', 'claude.local.md', 'agents.md', 'gemini.md']);

const COMMAND_SHOW_MAX = 4000;
const FIELD_SHOW_MAX = 600;
const PATHS_SHOWN = 8;

/**
 * @param {unknown} v
 * @returns {Record<string, unknown>}
 */
function obj(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? /** @type {Record<string, unknown>} */ (v) : {};
}

/**
 * Paths named in a patch body (`*** Update File: x`, `+++ b/x`).
 * @param {string} text
 * @returns {string[]}
 */
function patchPaths(text) {
  /** @type {string[]} */
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line)
      ?? /^\*\*\* Move to: (.+)$/.exec(line)
      ?? /^(?:\+\+\+|---) (?:[ab]\/)?(.+?)(?:\t.*)?$/.exec(line);
    if (m && m[1].trim() && m[1].trim() !== '/dev/null') out.push(m[1].trim());
  }
  return out;
}

/**
 * Whether a path lies under a protected directory or is a protected file.
 * @param {string} p
 * @returns {boolean}
 */
export function isProtectedPath(p) {
  const segs = p.split(/[\\/]+/).filter(Boolean).map((s) => s.toLowerCase());
  if (segs.length === 0) return false;
  if (PROTECTED_FILES.has(segs[segs.length - 1])) return true;
  return segs.slice(0, -1).some((s) => PROTECTED_DIRS.has(s)) || PROTECTED_DIRS.has(segs[segs.length - 1]);
}

/**
 * Describe a tool call from a permission request or a session update.
 * @param {unknown} rawCall
 * @param {{cwd?: string|null, platform?: string}} [opts] session directory relative paths resolve against
 * @returns {ToolRequest}
 */
export function describeToolCall(rawCall, { cwd = null, platform = process.platform } = {}) {
  const call = obj(rawCall);
  const input = { ...obj(call.args), ...obj(call.rawInput) };
  const tool = String(call.name ?? call.title ?? call.kind ?? 'unknown_tool');
  const kind = String(call.kind ?? '').toLowerCase();
  const name = String(call.name ?? '');
  let reqKind = /** @type {ToolRequest['kind']} */ ('other');
  if (kind === 'execute' || COMMAND_TOOL_RE.test(name)) reqKind = 'command';
  else if (WRITE_KINDS.has(kind) || WRITE_TOOL_RE.test(name)) reqKind = 'write';
  else if (kind === 'fetch' || FETCH_TOOL_RE.test(name)) reqKind = 'fetch';
  else if (kind === 'read' || kind === 'search' || READ_TOOL_RE.test(name)) reqKind = 'read';

  /** @type {string[]} */
  const paths = [];
  // Both the reported path and its real location are judged, so a link inside
  // the workspace cannot carry a write past a rule on its target. On Windows
  // so is the name the system opens for it.
  const addPath = (/** @type {unknown} */ raw) => {
    const p = normalizeReportedPath(raw, cwd);
    if (!p) return;
    for (const name of platform === 'win32' ? [p, win32FileName(p)] : [p]) {
      for (const candidate of [name, resolveRealPath(name)]) {
        if (!paths.includes(candidate)) paths.push(candidate);
      }
    }
  };
  for (const [key, value] of Object.entries(input)) {
    if (reqKind !== 'command' && (PATH_KEYS.has(key) || PATH_KEY_RE.test(key))) {
      if (Array.isArray(value)) value.forEach(addPath);
      else if (typeof value === 'string' && !/[\r\n]/.test(value)) addPath(value);
    } else if (reqKind === 'write' && PATCH_KEY_RE.test(key) && typeof value === 'string') {
      patchPaths(value).forEach(addPath);
    }
  }
  if (Array.isArray(call.locations)) for (const loc of call.locations) addPath(obj(loc).path);
  const commandText = input.CommandLine ?? input.command ?? input.Command ?? null;
  const urlText = input.Url ?? input.url ?? input.URL ?? null;
  const bypass = Object.entries(input).some(([k, v]) => BYPASS_KEY_RE.test(k)
    && (v === true || v === 1 || (typeof v === 'string' && /^(?:true|1|yes)$/i.test(v.trim()))));
  return {
    kind: reqKind,
    tool,
    command: typeof commandText === 'string' ? commandText : null,
    paths,
    url: typeof urlText === 'string' ? urlText : null,
    bypassSandbox: reqKind === 'command' && bypass,
  };
}

// Characters that render as nothing or as blank space without being
// whitespace: control and format characters (bidirectional marks, zero-width
// characters, the Arabic letter mark U+061C, tag characters U+E0000-E007F),
// line and paragraph separators, variation selectors, combining marks that
// show nothing, and the Hangul and Braille blanks (U+115F, U+1160, U+3164,
// U+FFA0, U+2800).
const HIDDEN_CHAR_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\ufe00-\ufe0f\uffa0\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;
// Runs of more than three blank characters are shown as a count, so a long
// run cannot push the rest of a command out of view.
const BLANK_RUN_RE = /[ \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]{4,}/g;

/**
 * Text as the person will see it: control, format, bidirectional, zero-width
 * and other invisible characters become visible escapes, and long runs of
 * blanks a marked count, so a request cannot forge lines or hide part of
 * itself in the approval question.
 * @param {string} text
 * @returns {string}
 */
export function visibleText(text) {
  return text
    .replace(/\r\n|\r|\n/g, ' \u23CE ')
    .replace(HIDDEN_CHAR_RE, (c) => {
      const cp = /** @type {number} */ (c.codePointAt(0));
      return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, '0')}`;
    })
    .replace(BLANK_RUN_RE, (run) => ` [${run.length} blanks] `);
}

/**
 * @param {string} text
 * @param {number} [max]
 * @returns {string}
 */
function shown(text, max = FIELD_SHOW_MAX) {
  const v = visibleText(text);
  return v.length > max ? `${v.slice(0, max - 3)}...` : v;
}

/**
 * @param {ToolRequest} req
 * @returns {string}
 */
function targetOf(req) {
  return req.command ?? req.url ?? req.paths[0] ?? req.tool;
}

// Fields of a tool call the policy reads.
const CALL_FIELDS = /** @type {const} */ (['name', 'title', 'kind', 'args', 'rawInput', 'locations']);

/**
 * A tool call with a later update applied. An update names only what changed,
 * so a field it leaves out, or sends empty, keeps its earlier value.
 * @param {Record<string, unknown>} known
 * @param {Record<string, unknown>} update
 * @returns {Record<string, unknown>}
 */
function mergeCall(known, update) {
  const merged = { ...known, ...update };
  for (const field of CALL_FIELDS) {
    const value = update[field];
    const empty = value === undefined || value === null || value === ''
      || (typeof value === 'object' && Object.keys(value).length === 0);
    if (empty && known[field] !== undefined) merged[field] = known[field];
  }
  return merged;
}

/**
 * Create the broker for one run.
 * @param {object} opts
 * @param {ClientRules} opts.rules
 * @param {PolicyContext} opts.ctx
 * @param {WorkspaceGuard|null} opts.guard
 * @param {string|null} [opts.answerDir]
 * @param {number} [opts.answerTimeoutMs]
 * @param {(payload: Record<string, unknown>) => void} [opts.emit] progress line writer
 */
export function createAcpPolicyBroker({
  rules, ctx, guard, answerDir = null, answerTimeoutMs = DEFAULT_ANSWER_TIMEOUT_SECONDS * 1000, emit = () => {},
}) {
  /** @type {DecisionRecord[]} */
  const decisions = [];
  /** @type {PolicyViolation[]} */
  const violations = [];
  /** @type {Set<string>} */
  const answeredCalls = new Set();
  /** @type {Set<string>} */
  const auditedWrites = new Set();
  /** @type {Set<string>} */
  const refusedWrites = new Set();
  /** @type {Set<string>} */
  const auditedCalls = new Set();
  /** @type {Set<string>} */
  const writesWithPaths = new Set();
  // Calls that have not finished, as reported so far.
  /** @type {Map<string, Record<string, unknown>>} */
  const openCalls = new Map();
  let finalized = false;

  const describe = (/** @type {unknown} */ call) => describeToolCall(call, { cwd: ctx.cwd, platform: ctx.platform });
  const landsAt = (/** @type {string} */ p) => resolveRealPath(ctx.platform === 'win32' ? win32FileName(p) : p);
  const isInside = (/** @type {string} */ p) => (guard ? guard.isInside(p) : false);
  // An unmatched write is allowed by default only inside the workspace and
  // off the protected paths.
  const defaultAllowsWrite = (/** @type {string} */ p) => isInside(p) && !isProtectedPath(p);

  /**
   * Rule decision for a request, before any person is asked.
   * @param {ToolRequest} req
   * @returns {PolicyDecision}
   */
  const ruleDecision = (req) => {
    if (req.kind === 'command') return decideCommand(req.command ?? '', rules, ctx);
    if (req.kind === 'fetch' && req.url) return decideUrl(req.url, rules);
    if ((req.kind === 'read' || req.kind === 'write') && req.paths.length > 0) {
      const tool = req.kind === 'read' ? 'Read' : 'Edit';
      const each = req.paths.map((p) => decidePath(tool, p, rules, ctx));
      return each.find((d) => d.decision === 'deny')
        ?? each.find((d) => d.decision === 'ask' && d.ruleMatched)
        ?? each.find((d) => d.decision === 'ask')
        ?? each[0];
    }
    return { decision: 'ask', ruleMatched: false, rule: null, reason: `no rule covers ${req.tool}` };
  };

  /**
   * Route an undecided request to the person.
   * @param {ToolRequest} req
   * @param {PolicyDecision} d
   * @param {AbortSignal|null} signal
   * @returns {Promise<DecisionRecord>}
   */
  const askPerson = async (req, d, signal) => {
    const base = { tool: req.tool, target: targetOf(req), rule: d.rule };
    if (!answerDir) return { ...base, decision: 'deny', source: 'no-answer-channel' };
    // A command the question cannot show in full is refused rather than asked
    // about by its first part. The raw length counts too: a counted blank run
    // is short on screen but still sends the whole command.
    if (req.command !== null && (req.command.length > COMMAND_SHOW_MAX || visibleText(req.command).length > COMMAND_SHOW_MAX)) {
      return { ...base, decision: 'deny', source: 'too-long' };
    }
    const id = newRequestId();
    const tokens = newAnswerTokens();
    emit({
      event: 'permission_request',
      id,
      answer_file: answerFile(answerDir, id),
      tool: shown(req.tool, 120),
      ...(req.command !== null ? { command: visibleText(req.command) } : {}),
      ...(req.paths.length > 0 ? {
        path: shown(req.paths[0]),
        paths: req.paths.slice(0, PATHS_SHOWN).map((p) => shown(p)),
        path_count: req.paths.length,
      } : {}),
      ...(req.url !== null ? { url: shown(req.url) } : {}),
      ...(req.bypassSandbox ? { sandbox_bypass: true } : {}),
      reason: shown(d.reason),
      rule: d.rule === null ? null : shown(d.rule),
      timeout_ms: answerTimeoutMs,
      answer_tokens: tokens,
    });
    const answer = await waitForAnswer({ answerDir, id, tokens, timeoutMs: answerTimeoutMs, signal });
    emit({ event: 'permission_resolved', id, decision: answer.decision, source: answer.source });
    return { ...base, decision: answer.decision, source: answer.source };
  };

  /**
   * @param {ToolRequest} req
   * @param {string} callId
   * @param {Record<string, unknown>} call
   * @returns {boolean} kill
   */
  const auditWrite = (req, callId, call) => {
    let kill = false;
    if (req.paths.length > 0) writesWithPaths.add(callId);
    for (const p of req.paths) {
      const key = `${callId}\0${p}`;
      if (auditedWrites.has(key)) continue;
      auditedWrites.add(key);
      const d = decidePath('Edit', p, rules, ctx);
      if (d.decision === 'allow' || (d.decision === 'ask' && !d.ruleMatched && defaultAllowsWrite(p))) continue;
      // A write is judged under its reported path and its real location; it
      // is one refused write when both name the same file.
      const file = `${callId}\0${landsAt(p)}`;
      if (refusedWrites.has(file)) continue;
      refusedWrites.add(file);
      let reason = d.reason;
      if (!d.ruleMatched) reason = isInside(p) ? 'unmatched write to a protected path' : 'unmatched write outside the workspace';
      violations.push({ tool: req.tool, access: 'write', path: p, decision: d.decision === 'deny' ? 'deny' : 'ask', rule: d.rule, reason, reverted: false });
      kill = true;
    }
    const finished = FINISHED_STATUSES.has(String(call.status ?? '').toLowerCase());
    if (finished && !writesWithPaths.has(callId) && !auditedCalls.has(callId)) {
      auditedCalls.add(callId);
      violations.push({ tool: req.tool, access: 'write', decision: 'ask', rule: null, reason: 'the write names no path the policy can check', reverted: false });
      kill = true;
    }
    return kill;
  };

  /**
   * Reads, fetches and commands that ran without a permission request.
   * @param {ToolRequest} req
   * @param {string} callId
   * @returns {boolean} kill
   */
  const auditUnasked = (req, callId) => {
    const key = callId || `${req.kind}\0${targetOf(req)}`;
    if (auditedCalls.has(key)) return false;
    auditedCalls.add(key);
    if (req.kind === 'command') {
      // A command that finished without a permission request bypassed the
      // policy; it cannot be undone, so the run stops.
      const d = decideCommand(req.command ?? '', rules, ctx);
      if (d.decision === 'allow' && !req.bypassSandbox && callId) return false;
      const why = !callId ? 'no tool call id' : `${req.bypassSandbox ? 'outside the terminal sandbox: ' : ''}${d.reason}`;
      violations.push({ tool: req.tool, access: 'command', command: req.command ?? req.tool, decision: d.decision === 'deny' ? 'deny' : 'ask', rule: d.rule, reason: `ran without a permission request (${why})`, reverted: false });
      return true;
    }
    if (req.kind === 'read') {
      for (const p of req.paths) {
        const d = decidePath('Read', p, rules, ctx);
        if (!d.ruleMatched || d.decision === 'allow') continue;
        violations.push({ tool: req.tool, access: 'read', path: p, decision: d.decision === 'deny' ? 'deny' : 'ask', rule: d.rule, reason: `read without a permission request: ${d.reason}`, reverted: false });
        return true;
      }
      return false;
    }
    if (req.kind === 'fetch' && req.url) {
      const d = decideUrl(req.url, rules);
      if (!d.ruleMatched || d.decision === 'allow') return false;
      violations.push({ tool: req.tool, access: 'fetch', url: req.url, decision: d.decision === 'deny' ? 'deny' : 'ask', rule: d.rule, reason: `fetched without a permission request: ${d.reason}`, reverted: false });
      return true;
    }
    return false;
  };

  return {
    /**
     * Decide one `session/request_permission`.
     * @param {unknown} params
     * @param {AbortSignal|null} [signal]
     * @returns {Promise<DecisionRecord>}
     */
    async decide(params, signal = null) {
      const call = obj(obj(params).toolCall);
      const req = describe(call);
      const callId = call.toolCallId ?? call.id;
      if (typeof callId === 'string') answeredCalls.add(callId);
      const ruled = ruleDecision(req);
      const d = req.bypassSandbox && ruled.decision === 'allow'
        ? { ...ruled, decision: /** @type {const} */ ('ask'), reason: `asks to run outside the terminal sandbox; ${ruled.reason} inside it only` }
        : ruled;
      /** @type {DecisionRecord} */
      let record;
      if (d.decision === 'allow' || d.decision === 'deny') {
        record = { tool: req.tool, target: targetOf(req), decision: d.decision, source: 'rule', rule: d.rule };
      } else if (!d.ruleMatched && req.kind === 'write' && req.paths.length > 0 && req.paths.every(defaultAllowsWrite)) {
        record = { tool: req.tool, target: targetOf(req), decision: 'allow', source: 'default', rule: null };
      } else {
        record = await askPerson(req, d, signal);
      }
      decisions.push(record);
      return record;
    },

    /**
     * Audit a `tool_call` or `tool_call_update`. Returns kill: true when the
     * run must stop at once. Keep calling it until the process tree has
     * exited, so writes made while the stop is under way are still recorded.
     * @param {unknown} update
     * @returns {{kill: boolean}}
     */
    audit(update) {
      const reported = obj(update);
      const callId = String(reported.toolCallId ?? reported.id ?? '');
      const call = mergeCall(openCalls.get(callId) ?? {}, reported);
      const finished = FINISHED_STATUSES.has(String(call.status ?? '').toLowerCase());
      if (finished) openCalls.delete(callId);
      else if (callId) openCalls.set(callId, Object.fromEntries(CALL_FIELDS.map((field) => [field, call[field]])));
      const req = describe(call);
      if (req.kind === 'write') return { kill: auditWrite(req, callId, call) };
      if (!finished || (callId && answeredCalls.has(callId))) return { kill: false };
      return { kill: auditUnasked(req, callId) };
    },

    /**
     * Record a message too large to read. It can be the report of a write, so
     * the run must stop.
     * @returns {{kill: boolean}}
     */
    auditSkipped() {
      violations.push({ tool: 'unknown_tool', access: 'write', decision: 'ask', rule: null, reason: 'a message over 8 MiB could not be checked against the policy', reverted: false });
      return { kill: true };
    },

    /**
     * Revert refused writes once the process tree has stopped. Returns the
     * violations with their revert outcome.
     * @returns {PolicyViolation[]}
     */
    finalize() {
      if (!finalized) {
        finalized = true;
        for (const v of violations) {
          if (v.access !== 'write') {
            v.revert_detail = v.access === 'command' ? 'a command cannot be undone' : 'a disclosure cannot be undone';
            continue;
          }
          if (!v.path) {
            v.revert_detail = 'no path was reported, so nothing could be restored';
            continue;
          }
          const res = guard ? guard.restore(v.path) : { reverted: false, detail: 'no workspace copy was taken' };
          v.reverted = res.reverted;
          v.revert_detail = res.detail;
        }
      }
      return violations.map((v) => ({ ...v }));
    },

    decisions: () => decisions.map((d) => ({ ...d })),
    hasViolations: () => violations.length > 0,
  };
}
