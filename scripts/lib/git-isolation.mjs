/**
 * Config that keeps git out of submodules: no recursion into them on
 * checkout, reset or read-tree, and no submodule summary or dirty check on
 * diff and status (which runs `git status` inside each submodule).
 */
export const SUBMODULE_ISOLATION_CONFIG = Object.freeze([
  '-c', 'diff.ignoreSubmodules=all',
  '-c', 'status.submoduleSummary=false',
  '-c', 'submodule.recurse=false',
]);
const IGNORE_SUBMODULES_COMMANDS = new Set(['status', 'diff', 'diff-index', 'diff-files']);

/**
 * `args` with --ignore-submodules=all after the subcommand when it is one
 * that compares the work tree with submodules in it. Global options before
 * the subcommand (`-c key=value`, `--literal-pathspecs`) are skipped.
 * @param {string[]} args
 * @returns {string[]}
 */
export function withSubmodulesIgnored(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) i += args[i] === '-c' || args[i] === '-C' ? 2 : 1;
  if (i >= args.length || !IGNORE_SUBMODULES_COMMANDS.has(args[i])) return args;
  return [...args.slice(0, i + 1), '--ignore-submodules=all', ...args.slice(i + 1)];
}
