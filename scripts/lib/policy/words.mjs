// Shared structures for the shell tokenizers: words, simple commands and the
// parsed-line result, plus canonical quoting used to render a parsed line back
// into text.

/** @typedef {'posix'|'powershell'|'cmd'} ShellKind */

/**
 * @typedef {object} Word
 * @property {number} start index of the word in its source line
 * @property {string} raw source text of the word
 * @property {string} value text after quote removal; expansions stay as written
 * @property {boolean} quoted any part of the word was quoted or escaped
 * @property {boolean} expansion the word contains a variable, glob, tilde or brace expansion
 * @property {boolean} substitution the word contains a command substitution, subexpression or script block
 */

/**
 * @typedef {object} Redirection
 * @property {string} op redirection operator as written (`>`, `2>`, `<<`, ...)
 * @property {'file'|'fd'|'heredoc'|'herestring'} kind
 * @property {boolean} output the redirection writes to its target
 * @property {Word|null} target
 */

/**
 * @typedef {object} Assignment
 * @property {string} name
 * @property {string} value
 * @property {Word} word
 */

/**
 * @typedef {object} SimpleCommand
 * @property {string[]} argv program and arguments after quote removal
 * @property {Word[]} words one entry per argv element
 * @property {Assignment[]} assignments leading `NAME=value` prefixes
 * @property {Redirection[]} redirections
 * @property {string} op operator that follows the command (`''` at the end of input)
 * @property {string} [groupOp] operator that follows the group this command ends
 * @property {number} depth 0 for top-level commands, higher inside groups and substitutions
 * @property {boolean} dynamicProgram the program name depends on an expansion or substitution
 */

/**
 * @typedef {object} ParsedLine
 * @property {ShellKind} shell
 * @property {string} source
 * @property {SimpleCommand[]} commands every simple command, nested ones included
 * @property {boolean} hasChaining more than one command runs (`;`, `&&`, `||`, `|`, `&`, newline)
 * @property {boolean} hasSubstitution command or process substitution, subexpression, script block or cmd `%VAR%`
 * @property {boolean} hasRedirection
 * @property {boolean} hasGrouping subshell, brace group, control-flow keyword or cmd block
 * @property {boolean} hasExpansion
 * @property {boolean} unparseable the line uses syntax the tokenizer does not fully understand
 * @property {string[]} reasons why the line is unparseable
 */

/**
 * @param {number} start
 * @returns {Word}
 */
export function newWord(start) {
  return { start, raw: '', value: '', quoted: false, expansion: false, substitution: false };
}

/**
 * Whether a redirection target is the null device of its shell. Elsewhere the
 * same name is a file: `nul` in a POSIX shell, `/dev/null` in cmd and in
 * PowerShell on Windows, and `'$null'` in quotes.
 * @param {Word} target
 * @param {ShellKind} shell
 * @returns {boolean}
 */
export function isNullDevice(target, shell) {
  if (shell === 'powershell' && !target.quoted && /^\$null$/i.test(target.value)) return true;
  if (target.expansion || target.substitution) return false;
  return shell === 'posix' ? target.value === '/dev/null' : /^nul$/i.test(target.value);
}

/**
 * @param {number} depth
 * @returns {SimpleCommand}
 */
export function newCommand(depth) {
  return { argv: [], words: [], assignments: [], redirections: [], op: '', depth, dynamicProgram: false };
}

/**
 * @param {ShellKind} shell
 * @param {string} source
 * @returns {ParsedLine}
 */
export function newResult(shell, source) {
  return {
    shell,
    source,
    commands: [],
    hasChaining: false,
    hasSubstitution: false,
    hasRedirection: false,
    hasGrouping: false,
    hasExpansion: false,
    unparseable: false,
    reasons: [],
  };
}

/**
 * Mark a result unparseable with a reason (kept once).
 * @param {ParsedLine} result
 * @param {string} reason
 * @returns {void}
 */
export function markUnparseable(result, reason) {
  result.unparseable = true;
  if (!result.reasons.includes(reason)) result.reasons.push(reason);
}

/**
 * Fold the commands and flags of a nested parse into its enclosing result.
 * @param {ParsedLine} result
 * @param {ParsedLine} nested
 * @returns {void}
 */
export function mergeNested(result, nested) {
  result.commands.push(...nested.commands);
  result.hasChaining ||= nested.hasChaining;
  result.hasSubstitution ||= nested.hasSubstitution;
  result.hasRedirection ||= nested.hasRedirection;
  result.hasGrouping ||= nested.hasGrouping;
  result.hasExpansion ||= nested.hasExpansion;
  for (const reason of nested.reasons) markUnparseable(result, reason);
}

/**
 * Set the summary flags that follow from the collected commands.
 * @param {ParsedLine} result
 * @param {number} units number of top-level pipeline elements and groups
 * @param {boolean} background a command was sent to the background with `&`
 * @returns {ParsedLine}
 */
export function finishResult(result, units, background) {
  if (units > 1 || background) result.hasChaining = true;
  for (const cmd of result.commands) {
    for (const w of cmd.words) {
      if (w.expansion) result.hasExpansion = true;
      if (w.substitution) result.hasSubstitution = true;
    }
    for (const a of cmd.assignments) {
      if (a.word.substitution) result.hasSubstitution = true;
    }
    for (const r of cmd.redirections) {
      if (r.target?.substitution) result.hasSubstitution = true;
    }
  }
  return result;
}

/**
 * Record a finished word as an argv element and flag a dynamic program name.
 * @param {SimpleCommand} cmd
 * @param {Word} word
 * @returns {void}
 */
export function pushArgWord(cmd, word) {
  cmd.words.push(word);
  cmd.argv.push(word.value);
  if (cmd.words.length === 1 && (word.expansion || word.substitution)) cmd.dynamicProgram = true;
}

const POSIX_SAFE_RE = /^[A-Za-z0-9_@%+=:,./-]+$/;
const PWSH_SAFE_RE = /^[A-Za-z0-9_+=:,./\\-]+$/;
const CMD_SAFE_RE = /^[A-Za-z0-9_+=:,.\\-]+$/;

/**
 * Quote one argument so that the given shell reads it back as the same value.
 * Returns null when no quoting form preserves the value (cmd.exe `%`, `"`).
 * @param {string} arg
 * @param {ShellKind} shell
 * @returns {string|null}
 */
export function quoteArg(arg, shell) {
  if (shell === 'powershell') {
    if (arg && PWSH_SAFE_RE.test(arg)) return arg;
    return `'${arg.replace(/'/g, "''")}'`;
  }
  if (shell === 'cmd') {
    if (arg && CMD_SAFE_RE.test(arg)) return arg;
    if (/["%!^\r\n]/.test(arg) || arg.endsWith('\\')) return null;
    return `"${arg}"`;
  }
  if (arg && POSIX_SAFE_RE.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}
