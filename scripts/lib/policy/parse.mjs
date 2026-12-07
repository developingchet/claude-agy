// Entry point for the shell tokenizers, and a renderer that turns a parsed
// line back into canonical text for the same shell.

import { tokenizeCmd } from './tokenize-cmd.mjs';
import { tokenizePosix } from './tokenize-posix.mjs';
import { tokenizePowerShell } from './tokenize-powershell.mjs';
import { quoteArg } from './words.mjs';

/**
 * Parse a command line for the given shell.
 * @param {string} line
 * @param {import('./words.mjs').ShellKind} [shell]
 * @returns {import('./words.mjs').ParsedLine}
 */
export function parseCommandLine(line, shell = 'posix') {
  if (shell === 'powershell') return tokenizePowerShell(line);
  if (shell === 'cmd') return tokenizeCmd(line);
  return tokenizePosix(line);
}

/**
 * Top-level commands in source order.
 * @param {import('./words.mjs').ParsedLine} parsed
 * @returns {import('./words.mjs').SimpleCommand[]}
 */
export function topLevelCommands(parsed) {
  return parsed.commands.filter((c) => c.depth === 0);
}

/**
 * @param {import('./words.mjs').Word} word
 * @param {import('./words.mjs').ShellKind} shell
 * @returns {string|null}
 */
function renderWord(word, shell) {
  if (word.expansion || word.substitution) return word.raw;
  return quoteArg(word.value, shell);
}

/**
 * @param {import('./words.mjs').SimpleCommand} cmd
 * @param {import('./words.mjs').ShellKind} shell
 * @returns {string|null}
 */
function renderCommand(cmd, shell) {
  /** @type {string[]} */
  const parts = [];
  for (const a of cmd.assignments) {
    const value = a.word.expansion || a.word.substitution ? a.word.raw.slice(a.word.raw.indexOf('=') + 1) : quoteArg(a.value, shell);
    if (value === null) return null;
    parts.push(`${a.name}=${value}`);
  }
  for (const [index, word] of cmd.words.entries()) {
    const text = renderWord(word, shell);
    if (text === null) return null;
    if (index === 0 && shell === 'powershell' && /^['"$@(]/.test(text)) parts.push('&');
    parts.push(text);
  }
  for (const r of cmd.redirections) {
    if (r.kind === 'heredoc') return null;
    if (!r.target) {
      parts.push(r.op);
      continue;
    }
    const text = renderWord(r.target, shell);
    if (text === null) return null;
    parts.push(r.kind === 'fd' ? `${r.op}${text}` : `${r.op} ${text}`);
  }
  return parts.join(' ');
}

/**
 * Render the top-level commands of a parsed line as canonical text. Returns
 * null for lines that cannot be rendered faithfully: unparseable lines,
 * groups, here-documents and arguments the shell cannot quote.
 * @param {import('./words.mjs').ParsedLine} parsed
 * @returns {string|null}
 */
export function renderCommandLine(parsed) {
  if (parsed.unparseable || parsed.hasGrouping) return null;
  let out = '';
  for (const cmd of topLevelCommands(parsed)) {
    const text = renderCommand(cmd, parsed.shell);
    if (text === null) return null;
    out += text;
    if (cmd.op === '\n') out += '\n';
    else if (cmd.op) out += ` ${cmd.op} `;
  }
  return out;
}
