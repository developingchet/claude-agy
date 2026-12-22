// Programs that read commands from their standard input. An allow rule names
// the arguments of such a program, not what a pipe or a redirection feeds it.

import { modelledProgram } from './programs.mjs';
import { isNullDevice } from './words.mjs';
import { unwrapCommand } from './wrappers.mjs';

/** @typedef {import('./words.mjs').SimpleCommand} SimpleCommand */

const PIPE_OPS = new Set(['|', '|&']);

/**
 * sqlite3 and gdb run a shell for `.shell` and `shell`, the vim family for
 * `:!`, sftp for `!`, and ssh without a command starts a remote shell.
 */
const COMMAND_READERS = new Set(['sqlite3', 'gdb', 'vim', 'vi', 'nvim', 'view', 'vimdiff', 'ex', 'gvim', 'sftp', 'ssh']);

/**
 * @param {SimpleCommand} cmd
 * @param {import('./words.mjs').ShellKind} shell
 * @returns {boolean}
 */
function redirectsInput(cmd, shell) {
  return cmd.redirections.some((r) => {
    if (r.kind === 'heredoc' || r.kind === 'herestring') return true;
    if (!r.op.includes('<')) return false;
    return r.kind === 'fd' ? r.target?.value !== '-' : !r.target || !isNullDevice(r.target, shell);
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
  const started = [u.program, ...u.layers.map((l) => modelledProgram(cmd.argv[l.inner] ?? '', shell))];
  const reader = started.find((name) => COMMAND_READERS.has(name));
  if (!reader) return null;
  const earlier = parsed.commands.slice(0, index);
  const piped = (/** @type {SimpleCommand|undefined} */ c) => c !== undefined && (PIPE_OPS.has(c.op) || PIPE_OPS.has(c.groupOp ?? ''));
  const fed = redirectsInput(cmd, shell)
    || piped(earlier.at(-1))
    // `exec < file` replaces the input of everything that follows.
    || earlier.some((c) => c.argv.includes('exec') && redirectsInput(c, shell))
    || (parsed.hasGrouping && (earlier.some(piped) || parsed.commands.some((c) => !c.argv.length && redirectsInput(c, shell))));
  return fed ? reader : null;
}
