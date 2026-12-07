// Host-side git around a contained run.
//
// After a contained run the wrapper runs git on the host to list changed
// files, in a tree the sandboxed agent could write. A filter, diff driver or
// fsmonitor the agent configured (.git/config, an included config file,
// info/attributes, any .gitattributes, a repointed .git file) would make
// that git call run the agent's command outside the sandbox. So the run
// records the orchestration RepoGuard before it starts, keeps the
// repository's config, hooks and attributes read-only inside the sandbox,
// runs every host git call with the orchestration hardening (private hooks
// directory, fsmonitor off, empty global attributes, no inherited GIT_*
// variables, the recorded git directory), and skips the post-run git calls
// when a guarded file changed. Nested .gitattributes files can still be
// written inside the sandbox; the guard sees them and the git calls are
// skipped.

import fs from 'node:fs';
import path from 'node:path';
import { captureRepoGuard, git, guardChanges } from '../orchestrate/git-ops.mjs';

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
 * Files to mount read-only in the sandbox so the agent cannot change what
 * host git runs: the repository and worktree config, the hooks directory,
 * info/attributes, and the .git pointer file of a linked worktree.
 *
 * @param {RepoGuard} guard
 * @returns {string[]}
 */
export function gitProtectPaths(guard) {
  const paths = [
    path.join(guard.commonDir, 'config'),
    path.join(guard.gitDir, 'config.worktree'),
    path.join(guard.commonDir, 'hooks'),
    path.join(guard.commonDir, 'info', 'attributes'),
  ];
  const dotGit = path.join(guard.root, '.git');
  try {
    if (fs.lstatSync(dotGit).isFile()) paths.push(dotGit);
  } catch {}
  return paths;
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
