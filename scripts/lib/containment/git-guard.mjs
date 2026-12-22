// Host-side git around a contained run.
//
// After a contained run the wrapper runs git on the host to list changed
// files, in a tree the sandboxed agent could write. A filter, diff driver or
// fsmonitor the agent configured (.git/config, an included config file,
// info/attributes, any .gitattributes, a repointed .git file) would make
// that git call run the agent's command outside the sandbox, and so would
// the same files of a submodule (its config under .git/modules/, its
// .gitattributes) if host git descended into it. A hook the agent wrote would
// run at the person's next commit. So the run records the orchestration
// RepoGuard before it starts, keeps the repository's and its submodules'
// config and attributes read-only inside the sandbox, and the hooks
// directories too, an empty read-only tmpfs where one does not exist yet
// (a run where any of them is a link inside the workspace is refused, since
// the agent could replace the link),
// moves aside a control file that did not exist before and that the run
// created (a commondir file sends git to another configuration and hooks),
// runs every host git call with the orchestration hardening (private hooks
// directory, fsmonitor off, empty global attributes, no inherited GIT_*
// variables, submodules ignored, the recorded git directory), and skips the
// post-run git calls when a guarded file changed. Nested .gitattributes
// files of the repository itself can still be written inside the sandbox;
// the guard sees them and the git calls are skipped.

import fs from 'node:fs';
import path from 'node:path';
import { captureRepoGuard, git, guardChanges, includedConfigFiles } from '../orchestrate/git-ops.mjs';

/** @typedef {import('../orchestrate/git-ops.mjs').RepoGuard} RepoGuard */

/**
 * @param {string} cwd
 * @returns {{ guard: RepoGuard | null, error: string | null }}
 */
export function captureRunRepoGuard(cwd) {
  try {
    return { guard: captureRepoGuard(cwd), error: null };
  } catch (err) {
    return { guard: null, error: err?.message || String(err) };
  }
}

/**
 * A runGitSync replacement that runs git with the orchestration hardening,
 * locating the repository through the recorded git directory.
 *
 * @param {RepoGuard} guard
 * @returns {(cwd: string, args: string[], env: NodeJS.ProcessEnv, opts?: { timeout?: number }) => { status: number | null, stdout: string, stderr: string, error: Error | undefined }}
 */
export function hardenedGitRunner(guard) {
  return (cwd, args, env, opts = {}) => git(cwd, args, { env, timeout: opts.timeout ?? 15000, repo: guard });
}

/**
 * @param {string} p
 * @returns {boolean}
 */
function isFile(p) {
  try {
    return fs.lstatSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * @param {string} p
 * @returns {boolean}
 */
function isLink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * @param {string} p
 * @returns {string}
 */
function realPath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Files that redirect git or add configuration, and that an ordinary
 * repository does not have: commondir and config.worktree in every git
 * directory a person may run git in (the repository's, its linked
 * worktrees' and its submodules'), and the files the repository's
 * configuration includes. Listed whether or not they exist.
 *
 * @param {RepoGuard} guard
 * @returns {string[]}
 */
function optionalControls(guard) {
  const dirs = new Set([guard.gitDir, guard.commonDir]);
  const worktrees = path.join(guard.commonDir, 'worktrees');
  try {
    for (const name of fs.readdirSync(worktrees)) dirs.add(path.join(worktrees, name));
  } catch {}
  for (const p of guard.submoduleFiles ?? []) {
    if (path.basename(p) === 'config') dirs.add(path.dirname(p));
  }
  const files = [...dirs].flatMap((dir) => [path.join(dir, 'commondir'), path.join(dir, 'config.worktree')]);
  return [...new Set([...files, ...includedConfigFiles(guard.root, guard.gitDir, guard.commonDir)])];
}

/**
 * Files to mount read-only in the sandbox so the agent cannot change what
 * host git runs: the repository config and the files it includes,
 * info/attributes, commondir and config.worktree of every git directory,
 * the .git pointer file of a linked worktree, and the guarded submodule
 * files that exist (config and info/attributes under modules/, each
 * submodule's .git pointer file and .gitattributes files). A path that does
 * not exist is not mounted; watchGitControls covers it.
 *
 * @param {RepoGuard} guard
 * @returns {string[]}
 */
export function gitProtectPaths(guard) {
  const paths = [
    path.join(guard.commonDir, 'config'),
    path.join(guard.commonDir, 'info', 'attributes'),
    ...optionalControls(guard),
  ];
  const dotGit = path.join(guard.root, '.git');
  // A linked .git is named too, so that containment refuses it: the link
  // itself could be replaced inside the workspace.
  if (isFile(dotGit) || isLink(dotGit)) paths.push(dotGit);
  for (const p of guard.submoduleFiles ?? []) {
    if (isFile(p) && !paths.includes(p)) paths.push(p);
  }
  return paths;
}

/**
 * The control files that do not exist before a contained run and that it
 * could create in a writable directory, in the form quarantineCreatedConfig
 * takes. They cannot be mounted: a mount would leave an empty file on the
 * host, and an empty commondir breaks the repository.
 *
 * @param {RepoGuard | null} guard
 * @param {string[]} writableDirs
 * @returns {{ watchedFiles: string[], stateMounts: { dest: string }[] }}
 */
export function watchGitControls(guard, writableDirs) {
  if (!guard) return { watchedFiles: [], stateMounts: [] };
  const roots = writableDirs.map(realPath);
  return {
    watchedFiles: optionalControls(guard).filter((p) => !fs.lstatSync(p, { throwIfNoEntry: false })),
    stateMounts: roots.map((dest) => ({ dest })),
  };
}

/**
 * Directories git runs hooks from (the common git directory's hooks/ and a
 * configured core.hooksPath), existing or not. A contained run mounts each
 * one inside the workspace read-only, or covers it with an empty read-only
 * tmpfs when it does not exist, so no hook can be added for the host.
 *
 * @param {RepoGuard} guard
 * @returns {string[]}
 */
export function gitHookDirs(guard) {
  return [...(guard.hookDirs ?? [path.join(guard.commonDir, 'hooks')])];
}

/**
 * Guarded files that changed during the run.
 *
 * @param {RepoGuard} guard
 * @returns {string[]}
 */
export function changedGitControls(guard) {
  return guardChanges(guard);
}
