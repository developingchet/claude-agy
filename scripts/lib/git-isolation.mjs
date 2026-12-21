import fs from 'node:fs';
import path from 'node:path';
import { getEnvCaseInsensitive } from './util.mjs';

/** @type {Map<string, string>} */
const resolvedGit = new Map();

/** @param {string} p */
function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

/**
 * The git program to spawn. On Windows a bare name is looked up in the child's
 * working directory before PATH, so a `git.exe` in a checked-out repository
 * would run in place of Git; there the program is the first `git.exe` in an
 * absolute PATH directory. Without one the result is a path that does not
 * exist, so the spawn fails with ENOENT instead of searching.
 * @param {Record<string, string | undefined>} env environment git will run with
 * @param {string} [platform]
 * @returns {string}
 */
export function gitProgram(env, platform = process.platform) {
  if (platform !== 'win32') return 'git';
  const pathValue = String(getEnvCaseInsensitive(env, 'PATH') ?? '');
  let program = resolvedGit.get(pathValue);
  if (program === undefined) {
    program = pathValue.split(';')
      .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
      .filter((dir) => /^(?:[A-Za-z]:|\\\\[^\\]+)[\\/]/.test(dir))
      .map((dir) => path.win32.join(dir, 'git.exe'))
      .find(isFile) ?? path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'git.exe');
    resolvedGit.set(pathValue, program);
  }
  return program;
}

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
