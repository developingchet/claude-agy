// Parsed-command permission policy: shell tokenizers, launcher unwrapping,
// Claude Code rule parsing and evaluation, and compilation to Antigravity
// permission rules.
//
// Sources: Claude Code permission rules (https://code.claude.com/docs/en/permissions):
// deny > ask > allow; `*` matches any text and a trailing ` *` or `:*` also
// matches the bare command; compound commands need every subcommand allowed;
// timeout, time, nice, nohup, stdbuf, command, builtin, noglob and bare xargs
// are stripped before matching; Read/Edit paths use gitignore patterns
// anchored by `//`, `~/`, `/` (settings source) or the working directory, in
// POSIX form on Windows. Antigravity permissions
// (https://antigravity.google/docs/permissions): `action(target)` rules for
// read_file, write_file, read_url, execute_url, download_url, command, mcp
// and unsandboxed; `command(...)` matches word prefixes on POSIX shells, full
// lines on Windows shells, and `regex:` patterns against the raw line;
// Deny > Ask > Allow.

export { parseCommandLine, renderCommandLine, topLevelCommands } from './parse.mjs';
export { tokenizePosix } from './tokenize-posix.mjs';
export { tokenizePowerShell } from './tokenize-powershell.mjs';
export { tokenizeCmd } from './tokenize-cmd.mjs';
export { quoteArg } from './words.mjs';
export { unwrapCommand } from './wrappers.mjs';
export { analyseInterpreter } from './interpreters.mjs';
export { canonicalProgram, interpreterFamily, programBaseName } from './programs.mjs';
export { parseClaudeRule, ruleMatchesArgv } from './rules.mjs';
export { compileRuleSet, evaluate } from './evaluate.mjs';
export {
  collectMcpPreToolUseMatchers,
  compileForAgy,
  isGuardedMcpAgyRule,
  matchesGuardedMcpHook,
} from './compile-agy.mjs';
export { AGY_ACTIONS, translateClaudeRule } from './translate.mjs';
export { interpreterCanaries } from './canaries.mjs';
export { caseInsensitiveVolume, resolveRequestPath, resolveRulePath, toPosixForm } from './paths.mjs';
