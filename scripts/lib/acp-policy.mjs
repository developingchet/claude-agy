// Client-side permission broker for `--enforce client` over ACP. AGY runs in
// its `default` mode, where it asks the client before shell commands and some
// reads; each request is decided by the Claude Code rules (deny > ask >
// allow), and an ask goes to the person through the answer channel. AGY does
// not ask before file writes, so writes are audited from the tool-call
// stream instead: a refused write stops the run at once and is reverted from
// the pre-run workspace copy when it lies in the workspace.
//
// Defaults when no rule matches: a write inside the workspace is allowed, a
// write outside it is refused (stop, reported unreverted), and a command,
// read or other request goes to the person.
//
// Commands run in AGY's terminal sandbox. A command that asks to bypass it
// (`BypassSandbox`) goes to the person even when an allow rule covers it: the
// rule allows the command, not running it with full disk and network access.

import { decideCommand, decidePath, decideUrl } from './client-rules.mjs';
import { newRequestId, waitForAnswer } from './permission-answers.mjs';
import { DEFAULT_ANSWER_TIMEOUT_SECONDS } from './plugin-config.mjs';
import { normalizeReportedPath, resolveRealPath } from './workspace-guard.mjs';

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
 * @property {'rule'|'default'|'person'|'timeout'|'no-answer-channel'|'aborted'|'invalid'} source
 * @property {string|null} rule
 *
 * @typedef {object} PolicyViolation
 * @property {string} tool
 * @property {string} [path]
 * @property {string} [command]
 * @property {'deny'|'ask'} decision
 * @property {string|null} rule
 * @property {string} reason
 * @property {boolean} reverted
 * @property {string} [revert_detail]
 */

const WRITE_KINDS = new Set(['edit', 'delete', 'move']);
const WRITE_TOOL_RE = /^(?:write_file|write_to_file|create_file|edit_file|replace_file_content|multi_replace_file_content|replace_in_file|delete_file|move_file|rename_file)$/i;
const READ_TOOL_RE = /^(?:view_file|read_file|view_file_outline|list_dir|grep_search|find_by_name)$/i;
const COMMAND_TOOL_RE = /^(?:run_command|run_shell_command|execute_command)$/i;
const FETCH_TOOL_RE = /^(?:read_url_content|read_url|fetch_url|web_fetch)$/i;
const PATH_KEYS = ['Path', 'path', 'TargetFile', 'AbsolutePath', 'file_path', 'filePath', 'SearchPath', 'DirectoryPath', 'Destination', 'Source'];
const FINISHED_STATUSES = new Set(['completed', 'failed', 'done', 'error']);

/**
 * @param {unknown} v
 * @returns {Record<string, unknown>}
 */
function obj(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? /** @type {Record<string, unknown>} */ (v) : {};
}

/**
 * Describe a tool call from a permission request or a session update.
 * @param {unknown} rawCall
 * @returns {ToolRequest}
 */
export function describeToolCall(rawCall) {
  const call = obj(rawCall);
  const input = { ...obj(call.args), ...obj(call.rawInput) };
  const tool = String(call.name ?? call.title ?? call.kind ?? 'unknown_tool');
  const kind = String(call.kind ?? '').toLowerCase();
  /** @type {string[]} */
  const paths = [];
  // Both the reported path and its real location are judged, so a link inside
  // the workspace cannot carry a write past a rule on its target.
  const addPath = (/** @type {unknown} */ raw) => {
    const p = normalizeReportedPath(raw);
    if (!p) return;
    for (const candidate of [p, resolveRealPath(p)]) {
      if (!paths.includes(candidate)) paths.push(candidate);
    }
  };
  for (const key of PATH_KEYS) addPath(input[key]);
  if (Array.isArray(call.locations)) for (const loc of call.locations) addPath(obj(loc).path);
  const commandText = input.CommandLine ?? input.command ?? input.Command ?? null;
  const urlText = input.Url ?? input.url ?? input.URL ?? null;
  const name = String(call.name ?? '');
  let reqKind = /** @type {ToolRequest['kind']} */ ('other');
  if (kind === 'execute' || COMMAND_TOOL_RE.test(name)) reqKind = 'command';
  else if (WRITE_KINDS.has(kind) || WRITE_TOOL_RE.test(name)) reqKind = 'write';
  else if (kind === 'fetch' || FETCH_TOOL_RE.test(name)) reqKind = 'fetch';
  else if (kind === 'read' || kind === 'search' || READ_TOOL_RE.test(name)) reqKind = 'read';
  return {
    kind: reqKind,
    tool,
    command: typeof commandText === 'string' ? commandText : null,
    paths,
    url: typeof urlText === 'string' ? urlText : null,
    bypassSandbox: reqKind === 'command' && (input.BypassSandbox === true || input.bypassSandbox === true || input.BypassSandbox === 'true'),
  };
}

/**
 * Keep a progress line under the stream's line budget.
 * @param {string} text
 * @returns {string}
 */
function clip(text) {
  return text.length > 600 ? `${text.slice(0, 597)}...` : text;
}

/**
 * @param {ToolRequest} req
 * @returns {string}
 */
function targetOf(req) {
  return req.command ?? req.url ?? req.paths[0] ?? req.tool;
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
  const auditedCommands = new Set();
  let finalized = false;

  const isInside = (/** @type {string} */ p) => (guard ? guard.isInside(p) : false);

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
    const id = newRequestId();
    emit({
      event: 'permission_request',
      id,
      tool: req.tool,
      ...(req.command !== null ? { command: clip(req.command) } : {}),
      ...(req.paths.length > 0 ? { path: clip(req.paths[0]) } : {}),
      ...(req.url !== null ? { url: clip(req.url) } : {}),
      ...(req.bypassSandbox ? { sandbox_bypass: true } : {}),
      reason: clip(d.reason),
      rule: d.rule,
      timeout_ms: answerTimeoutMs,
    });
    const answer = await waitForAnswer({ answerDir, id, timeoutMs: answerTimeoutMs, signal });
    emit({ event: 'permission_resolved', id, decision: answer.decision, source: answer.source });
    return { ...base, decision: answer.decision, source: answer.source };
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
      const req = describeToolCall(call);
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
      } else if (!d.ruleMatched && req.kind === 'write' && req.paths.length > 0 && req.paths.every(isInside)) {
        record = { tool: req.tool, target: targetOf(req), decision: 'allow', source: 'default', rule: null };
      } else {
        record = await askPerson(req, d, signal);
      }
      decisions.push(record);
      return record;
    },

    /**
     * Audit a `tool_call` or `tool_call_update`. Returns kill: true when the
     * run must stop at once.
     * @param {unknown} update
     * @returns {{kill: boolean}}
     */
    audit(update) {
      const call = obj(update);
      const req = describeToolCall(call);
      const callId = String(call.toolCallId ?? call.id ?? '');
      let kill = false;
      if (req.kind === 'write') {
        for (const p of req.paths) {
          const key = `${callId}\0${p}`;
          if (auditedWrites.has(key)) continue;
          auditedWrites.add(key);
          const d = decidePath('Edit', p, rules, ctx);
          const inside = isInside(p);
          if (d.decision === 'allow' || (d.decision === 'ask' && !d.ruleMatched && inside)) continue;
          violations.push({
            tool: req.tool,
            path: p,
            decision: d.decision === 'deny' ? 'deny' : 'ask',
            rule: d.rule,
            reason: d.ruleMatched ? d.reason : 'unmatched write outside the workspace',
            reverted: false,
          });
          kill = true;
        }
      } else if (req.kind === 'command' && callId && !answeredCalls.has(callId) && !auditedCommands.has(callId)
        && FINISHED_STATUSES.has(String(call.status ?? '').toLowerCase())) {
        // A command that finished without a permission request bypassed the
        // policy; it cannot be undone, so the run stops.
        auditedCommands.add(callId);
        const d = decideCommand(req.command ?? '', rules, ctx);
        if (d.decision !== 'allow' || req.bypassSandbox) {
          violations.push({
            tool: req.tool,
            command: req.command ?? req.tool,
            decision: d.decision === 'deny' ? 'deny' : 'ask',
            rule: d.rule,
            reason: `ran without a permission request${req.bypassSandbox ? ' outside the terminal sandbox' : ''}: ${d.reason}`,
            reverted: false,
          });
          kill = true;
        }
      }
      return { kill };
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
          if (!v.path) continue;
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
