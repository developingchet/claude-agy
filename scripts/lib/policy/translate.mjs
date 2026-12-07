// One Claude Code permission rule translated for Antigravity, with refusals
// classified for reporting. Rules for tools Antigravity has no action for
// (Skill, Agent, WebSearch, ...) are refused quietly; a refused rule that
// names a command, path, domain or MCP tool, a rule Claude Code cannot parse,
// and Antigravity's own `action(target)` syntax, which Claude Code does not
// apply, are refused as reportable.

import { compileForAgy } from './compile-agy.mjs';
import { parseClaudeRule } from './rules.mjs';

/** Antigravity permission actions (https://antigravity.google/docs/permissions). */
export const AGY_ACTIONS = Object.freeze(new Set([
  'read_file', 'write_file', 'read_url', 'execute_url', 'download_url', 'command', 'mcp', 'unsandboxed',
]));

/**
 * @typedef {{ok: true, rules: string[], notes: string[], unmatched?: string|null}
 *   | {ok: false, reason: string, reportable: boolean}} Translation
 */

/**
 * Translate one Claude Code rule from an allow, ask or deny list.
 * @param {unknown} text rule text as written in settings
 * @param {import('./rules.mjs').RuleList} list
 * @param {import('./compile-agy.mjs').CompileContext} [ctx]
 * @returns {Translation}
 */
export function translateClaudeRule(text, list, ctx = {}) {
  if (typeof text !== 'string') return { ok: false, reason: 'rule is not a string', reportable: false };
  if (!text.trim()) return { ok: false, reason: 'empty rule', reportable: false };
  const parsed = parseClaudeRule(text, { list });
  if (!parsed.errors.length && parsed.kind === 'tool' && AGY_ACTIONS.has(parsed.tool)) {
    return { ok: false, reason: `${parsed.source} is Antigravity syntax, which Claude Code does not apply`, reportable: true };
  }
  const result = compileForAgy(parsed, { ...ctx, list });
  if (result.ok) return { ok: true, rules: result.agyRules, notes: result.notes, ...(result.unmatched ? { unmatched: result.unmatched } : {}) };
  const prefix = `${parsed.source}: `;
  const reason = result.reason.startsWith(prefix) ? result.reason.slice(prefix.length) : result.reason;
  return { ok: false, reason, reportable: parsed.kind !== 'tool' };
}
