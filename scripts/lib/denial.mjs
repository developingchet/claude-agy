// Names the actions AGY refused, for the warnings of a run: the command, file
// or URL and the rule, as far as AGY or the synced Claude Code rules tell. It
// also keeps the agent's text, which a result that a refusal ended can leave
// out.

import { visibleText, WRITE_TOOL_RE } from './acp-policy.mjs';
import { decideCommand, decidePath, decideUrl } from './client-rules.mjs';
import { redactSecrets } from './review.mjs';

/**
 * @typedef {object} RefusedAction
 * @property {string} tool
 * @property {'command'|'url'|'path'|null} kind what the target is
 * @property {string} target empty when AGY did not say
 * @property {string} rule the rule AGY named, or empty
 *
 * @typedef {object} DenialRecord
 * @property {string} text the agent's text
 * @property {boolean} truncated
 * @property {RefusedAction[]} refused
 */

export const MAX_KEPT_TEXT = 65536;
const MAX_PENDING_CALLS = 100;
const MAX_NAMED = 10;
const MAX_TARGET = 4096;
const MAX_SHOWN = 240;

const TARGET_KEYS = /** @type {const} */ ([
  ['command', ['CommandLine', 'command', 'Command']],
  ['url', ['Url', 'url', 'URL']],
  ['path', ['TargetFile', 'AbsolutePath', 'Path', 'path', 'file_path', 'DirectoryPath', 'SearchPath']],
]);
const REFUSED_STATUS_RE = /^(?:permission_)?denied$/i;
// A program's own "Permission denied" is not a refusal by AGY.
const REFUSED_MESSAGE_RE = /\b(?:permission_denied|auto-denied|denied by (?:the )?(?:user|policy|permissions?))\b/i;

/**
 * @param {unknown} v
 * @returns {Record<string, any>}
 */
function obj(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? /** @type {Record<string, any>} */ (v) : {};
}

/**
 * @param {...unknown} values
 * @returns {string} the first one that is a non-empty string
 */
function firstText(...values) {
  return String(values.find((v) => typeof v === 'string' && v.trim()) ?? '');
}

/**
 * What a target is when only the tool's name tells.
 * @param {string} tool
 * @returns {RefusedAction['kind']}
 */
function kindOf(tool) {
  if (/command$/i.test(tool)) return 'command';
  if (/url|fetch/i.test(tool)) return 'url';
  return /file|dir/i.test(tool) ? 'path' : null;
}

/**
 * @param {string} tool
 * @param {Record<string, any>} params
 * @returns {Pick<RefusedAction, 'kind'|'target'>}
 */
function targetIn(tool, params) {
  for (const [kind, keys] of TARGET_KEYS) {
    const target = firstText(...keys.map((k) => params[k]));
    if (target) return { kind, target: target.slice(0, MAX_TARGET) };
  }
  const target = firstText(params.target).slice(0, MAX_TARGET);
  return { kind: target ? kindOf(tool) : null, target };
}

/**
 * An entry of a result's `denied_actions`: a tool name, `tool(target)`, or an
 * object with the tool, the target and perhaps the rule.
 * @param {unknown} entry
 * @returns {RefusedAction}
 */
function reportedAction(entry) {
  if (typeof entry === 'string') {
    const m = /^(\w+)\(([^]+)\)$/.exec(entry.trim());
    return m ? { tool: m[1], rule: '', ...targetIn(m[1], { target: m[2] }) } : { tool: entry, rule: '', kind: null, target: '' };
  }
  const o = obj(entry);
  const tool = firstText(o.tool, o.tool_name, o.name, o.action);
  return { tool, rule: firstText(o.rule, o.matched_rule), ...targetIn(tool, { ...obj(o.parameters ?? o.input), ...o }) };
}

/**
 * Watches the step events of one run. A step can carry its parameters first
 * and its refusal later, so both are joined by the call, never by "the last
 * tool"; of the parameters only the target is kept.
 */
export function createDenialTracker() {
  let text = '';
  let truncated = false;
  /** @type {unknown} */
  let textStep;
  /** @type {Map<unknown, RefusedAction>} */
  const pending = new Map();
  /** @type {Map<unknown, RefusedAction>} */
  const refused = new Map();
  return {
    /** @param {any} ev a normalized `step_update` event */
    observe(ev) {
      const step = ev.step_index ?? ev.step;
      if (ev.step_type === 'agent_response' && typeof ev.text_delta === 'string') {
        const added = (text && step !== textStep ? '\n\n' : '') + ev.text_delta;
        const room = MAX_KEPT_TEXT - text.length;
        textStep = step;
        truncated ||= added.length > room;
        text += added.slice(0, room);
      }
      const info = obj(ev.tool_info ?? ev.tool_call);
      const id = ev.tool_call_id ?? info.id ?? step;
      const known = id === undefined ? undefined : pending.get(id);
      const tool = firstText(ev.tool_name, info.name, known?.tool);
      if (!tool) return;
      const reported = targetIn(tool, { ...obj(info.input), ...obj(info.parameters) });
      const { kind, target } = !reported.target && known ? known : reported;
      const error = info.error ?? ev.error;
      const call = { tool, kind, target, rule: firstText(obj(error).rule, info.rule) };
      if (id !== undefined) {
        pending.set(id, call);
        if (pending.size > MAX_PENDING_CALLS) pending.delete(pending.keys().next().value);
      }
      const isRefused = [ev.state, ev.status, info.status, obj(error).type, obj(error).code]
        .some((s) => typeof s === 'string' && REFUSED_STATUS_RE.test(s))
        || REFUSED_MESSAGE_RE.test(firstText(error, obj(error).message));
      if (isRefused && refused.size < MAX_NAMED) refused.set(id ?? Symbol('call'), call);
    },
    /** @returns {DenialRecord} */
    finish: () => ({ text, truncated, refused: [...refused.values()] }),
  };
}

/**
 * @param {string} text
 * @returns {string} with control characters visible, cut short
 */
function short(text) {
  const visible = visibleText(text);
  return visible.length > MAX_SHOWN ? `${visible.slice(0, MAX_SHOWN - 3)}...` : visible;
}

/** A shell word or what is left of one, quoted parts included. */
const WORD = String.raw`(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|\\.|[^\s"'\\])+`;
const USER_OPTION = String.raw`(?:^|\s)(?:-[A-Za-z]{0,16}[uU]|--(?:proxy-)?user)(?:\s+|=)?`;
const SSHPASS_OPTIONS = String.raw`(?:-v+\s+|-P\s*${WORD}\s+)*`;
/** Passwords that only their option gives away; the first group is kept. */
const PASSWORD_ARGUMENTS = [
  // `-u name:password`, with both or only the password in quotes.
  new RegExp(String.raw`(${USER_OPTION}"[^":]*:)(?!//)[^"]+`, 'g'),
  new RegExp(String.raw`(${USER_OPTION}'[^':]*:)(?!//)[^']+`, 'g'),
  new RegExp(String.raw`(${USER_OPTION}[^\s"':]+:)(?!//)${WORD}`, 'g'),
  new RegExp(String.raw`(\bsshpass(?:\.exe)?\s+${SSHPASS_OPTIONS}-v*p\s*)${WORD}`, 'g'),
];
/** The MySQL and MariaDB clients read a password only when it is attached to `-p`. */
const MYSQL_ARGUMENTS_RE = /\b(?:mysql|mariadb)[^]*/i;
const ATTACHED_PASSWORD_RE = new RegExp(String.raw`([\s"']-p)${WORD}`, 'g');

/**
 * Quoted text for a warning. A command line can carry a credential no token
 * pattern knows, so the values of headers, options and variables named for one
 * are masked as well.
 * @param {string} text
 * @returns {string}
 */
function shown(text) {
  const masked = PASSWORD_ARGUMENTS
    .reduce((kept, re) => kept.replace(re, '$1[REDACTED]'), redactSecrets(text.slice(0, MAX_TARGET)).text)
    .replace(MYSQL_ARGUMENTS_RE, (args) => args.replace(ATTACHED_PASSWORD_RE, '$1[REDACTED]'))
    .replace(/\b((?:(?=[\w-]{0,64}auth)[\w-]{1,128}|cookie|x-[\w-]{0,64}(?:key|token)):\s*)[^"'\r\n]+/gi, '$1[REDACTED]')
    .replace(/((?:password|passwd|secret|token|api[_-]?key|access[_-]?key)[\w-]{0,64}["']?[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s"']+)/gi, '$1[REDACTED]')
    .replace(/((?:^|\s)--?[\w-]{0,64}(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)\s+)(?:"[^"]*"|'[^']*'|[^\s"']+)/gi, '$1[REDACTED]')
    .replace(/(:\/\/)[^\s/@]+@/g, '$1[REDACTED]@');
  return `"${short(masked)}"`;
}

/**
 * The synced Claude rule that covers a refused action, or null. AGY applies
 * the translated rules with its own matcher, so this is a likely cause, not
 * the rule AGY reports.
 * @param {RefusedAction} action
 * @param {import('./permissions.mjs').SyncedRules | null} synced
 * @returns {string | null}
 */
function syncedRule({ tool, kind, target }, synced) {
  if (!synced || !kind || !target || target.length >= MAX_TARGET) return null;
  const { rules, ctx } = synced;
  /** @type {import('./client-rules.mjs').PolicyDecision} */
  let found;
  if (kind === 'command') found = decideCommand(target, rules, ctx);
  else if (kind === 'url') found = decideUrl(target, rules);
  else found = decidePath(WRITE_TOOL_RE.test(tool) ? 'Write' : 'Read', target, rules, ctx);
  const { decision, ruleMatched, rule } = found;
  if (!ruleMatched || !rule || decision === 'allow') return null;
  const source = rules.groups.find((g) => g[decision].includes(rule))?.source;
  return `Likely cause: the synced Claude ${decision} rule ${shown(rule)}${source ? ` from ${source}` : ''}.`;
}

/**
 * One warning per refused action that can be named. A run that ended with the
 * refusal gets one that says so when none can.
 * @param {{refused: RefusedAction[], reported: unknown[], ended: boolean}} denial
 * @param {import('./permissions.mjs').SyncedRules | null} synced
 * @returns {string[]}
 */
export function denialWarnings({ refused, reported, ended }, synced) {
  const seen = new Set(refused.map((a) => a.target));
  const actions = [
    ...reported.slice(0, MAX_NAMED).map(reportedAction).filter((a) => a.rule || !seen.has(a.target)),
    ...refused,
  ].filter((a) => a.target || a.rule);
  if (actions.length === 0) {
    return ended ? ['AGY did not name the target or the rule of the refusal. Check the last tool step of the conversation before resuming it.'] : [];
  }
  return [...new Set(actions.map((a) => {
    const target = a.target ? shown(a.target) : '(target not reported)';
    const cause = a.rule ? `AGY names the rule ${shown(a.rule)}.`
      : syncedRule(a, synced)
        ?? 'AGY did not name the rule; check permissions in ~/.gemini/antigravity-cli/settings.json and admin_settings.json.';
    return `Refused: ${short(a.tool) || 'action'} ${target}. ${cause}`;
  }))];
}

/** Why a decision no rule made refused an action, by its source. */
const REFUSAL_REASONS = /** @type {Record<string, string>} */ ({
  person: 'The approval question was answered with a denial.',
  timeout: 'Nobody answered the approval question in time.',
  'no-answer-channel': 'No rule allows it and there was nobody to ask.',
  'too-long': 'It is too long to show in full in an approval question.',
});

/**
 * One warning per action client enforcement refused.
 * @param {import('./acp-policy.mjs').DecisionRecord[]} decisions
 * @returns {string[]}
 */
export function clientDenialWarnings(decisions) {
  const denied = decisions.filter((d) => d.decision === 'deny').slice(0, MAX_NAMED);
  return [...new Set(denied.map((d) => [
    `Refused: ${short(d.tool)} ${shown(d.target)}.`,
    d.rule ? `Claude rule: ${shown(d.rule)}.` : '',
    REFUSAL_REASONS[d.source] ?? '',
  ].filter(Boolean).join(' ')))];
}
