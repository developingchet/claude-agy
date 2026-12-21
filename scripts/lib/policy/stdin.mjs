// Programs that read commands from their standard input. An allow rule names
// the arguments of such a program, not what a pipe or a redirection feeds it.

import { canonicalProgram } from './programs.mjs';
import { unwrapCommand } from './wrappers.mjs';

/** @typedef {import('./words.mjs').SimpleCommand} SimpleCommand */

const PIPE_OPS = new Set(['|', '|&']);
const EMPTY_INPUTS = new Set(['/dev/null', 'nul']);

/**
 * sqlite3 and gdb run a shell for `.shell` and `shell`, the vim family for
 * `:!`, sftp for `!`, and ssh without a command starts a remote shell.
 */
const COMMAND_READERS = new Set(['sqlite3', 'gdb', 'vim', 'vi', 'nvim', 'view', 'vimdiff', 'ex', 'gvim', 'sftp', 'ssh']);

/**
 * @param {SimpleCommand} cmd
 * @returns {boolean}
 */
function redirectsInput(cmd) {
  return cmd.redirections.some((r) => {
    if (r.kind === 'heredoc' || r.kind === 'herestring') return true;
    if (!r.op.includes('<')) return false;
    const target = r.target?.value.toLowerCase() ?? '';
    return r.kind === 'fd' ? target !== '-' : !EMPTY_INPUTS.has(target);
  });
}

/**
 * The program that reads its commands from what the line feeds the command at
 * `index`, or null. In a line with groups, a pipe or redirection of the group
 * reaches every command in it, so any earlier pipe and any redirection of a
 * group counts.
 * @param {import('./words.mjs').ParsedLine} parsed
 * @param {number} index
 * @returns {string|null}
 */
export function readerOfFedCommands(parsed, index) {
  const cmd = parsed.commands[index];
  const { shell } = parsed;
  if (!cmd.argv.length) return null;
  const u = unwrapCommand(cmd.argv, { shell });
  const started = [u.program, ...u.layers.map((l) => canonicalProgram(cmd.argv[l.inner] ?? '', shell))];
  const reader = started.find((name) => COMMAND_READERS.has(name));
  if (!reader) return null;
  const earlier = parsed.commands.slice(0, index);
  const piped = (/** @type {SimpleCommand|undefined} */ c) => c !== undefined && (PIPE_OPS.has(c.op) || PIPE_OPS.has(c.groupOp ?? ''));
  const fed = redirectsInput(cmd)
    || piped(earlier.at(-1))
    // `exec < file` replaces the input of everything that follows.
    || earlier.some((c) => c.argv.includes('exec') && redirectsInput(c))
    || (parsed.hasGrouping && (earlier.some(piped) || parsed.commands.some((c) => !c.argv.length && redirectsInput(c))));
  return fed ? reader : null;
}
