// The diff a run's envelope carries in `changed_files.diff`: what the run
// changed in the files it touched, against the commit checked out before it
// started, redacted and cut to whole hunks of at most 20 files and about 6000
// characters. Files a policy refused are left out: git is never asked for
// them (paths are passed as literal pathspecs), and the diff text is
// filtered again by the paths in its headers. Git runs hardened (no hooks,
// fsmonitor, external diff drivers or textconv, submodules ignored, fixed
// path prefixes) and only through a repository guard recorded before the
// run: diffing the work tree runs the clean filters .gitattributes selects,
// so a run that changed git configuration or attributes gets no diff.

import fs from 'node:fs';
import path from 'node:path';
import { boundDiff, isRefusedDiffPath, refusedTargets } from '../../hooks/run-detail.mjs';
import { captureRepoGuard, git as hardenedGit, guardChanges } from './orchestrate/git-ops.mjs';
import { redactSecrets } from './review.mjs';

export const RUN_DIFF_LIMITS = Object.freeze({
  // Paths passed to git; the bounded diff keeps far fewer files.
  paths: 200,
  // An untracked file larger than this is not read into the diff.
  untrackedBytes: 256 * 1024,
});

// Fixed prefixes and no colour, so a user's diff.noprefix, mnemonicPrefix or
// color settings cannot change how paths are read for the refused-file check.
const DIFF_FLAGS = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/'];

/**
 * @typedef {(cwd: string, args: string[], env: NodeJS.ProcessEnv, opts?: {timeout?: number}) => {status: number | null, stdout: string | Buffer, stderr?: string | Buffer}} GitRunner
 */

/**
 * Records the repository's git configuration and attributes files before an
 * uncontained run, for `withRunDiff` to check afterwards. Null outside a
 * repository or when they cannot be read, which leaves the run without a
 * diff.
 * @param {string} cwd
 * @returns {import('./orchestrate/git-ops.mjs').RepoGuard | null}
 */
export function captureDiffGuard(cwd) {
  try {
    return captureRepoGuard(cwd);
  } catch {
    return null;
  }
}

/**
 * @param {import('./orchestrate/git-ops.mjs').RepoGuard} guard
 * @returns {GitRunner}
 */
function guardedRunner(guard) {
  return (cwd, args, env, opts = {}) => hardenedGit(cwd, args, { env, timeout: opts.timeout ?? 30000, repo: guard });
}

/**
 * @param {any} changedFiles
 * @returns {string[]}
 */
function changedPaths(changedFiles) {
  return [...changedFiles.modified, ...changedFiles.added, ...changedFiles.deleted]
    .filter((p) => typeof p === 'string' && p && !p.startsWith('/') && !p.split('/').includes('..'));
}

/**
 * @param {GitRunner} runGit
 * @param {string} repoRoot
 * @param {string[]} paths
 * @returns {Set<string>}
 */
function untrackedAmong(runGit, repoRoot, paths) {
  if (paths.length === 0) return new Set();
  const res = runGit(repoRoot, ['--literal-pathspecs', 'ls-files', '--others', '-z', '--', ...paths], process.env, { timeout: 15000 });
  if (res.status !== 0) return new Set();
  return new Set(String(res.stdout).split('\0').filter(Boolean));
}

/**
 * Raw unified diff of `paths` against `baseHead`, with untracked added files
 * diffed against /dev/null.
 * @param {GitRunner} runGit
 * @param {string} repoRoot
 * @param {string | null} baseHead
 * @param {string[]} paths
 * @param {string[]} added
 * @returns {string}
 */
function rawDiff(runGit, repoRoot, baseHead, paths, added) {
  const parts = [];
  if (baseHead) {
    const res = runGit(repoRoot, ['--literal-pathspecs', 'diff', ...DIFF_FLAGS, baseHead, '--', ...paths], process.env, { timeout: 30000 });
    if (res.status === 0 && res.stdout) parts.push(String(res.stdout));
  }
  const untracked = untrackedAmong(runGit, repoRoot, added);
  for (const rel of added) {
    if (!untracked.has(rel)) continue;
    let size;
    try {
      const st = fs.lstatSync(path.join(repoRoot, rel));
      if (!st.isFile()) continue;
      size = st.size;
    } catch {
      continue;
    }
    if (size > RUN_DIFF_LIMITS.untrackedBytes) continue;
    // --no-index exits 1 when the files differ, which a new file always does.
    const res = runGit(repoRoot, ['diff', '--no-index', ...DIFF_FLAGS, '--', '/dev/null', rel], process.env, { timeout: 15000 });
    if ((res.status === 0 || res.status === 1) && res.stdout) parts.push(String(res.stdout));
  }
  return parts.join('');
}

/**
 * Adds `diff` (and `diff_truncated`, `diff_files_omitted` when they apply) to
 * a run's changed files. Returns the record unchanged when no diff can be
 * taken: an isolated run, no repository, collection skipped or failed (for
 * example after a contained run changed git configuration), nothing changed,
 * or neither a contained run's guarded runner nor a guard to check. When the
 * guard shows that an uncontained run changed git configuration or
 * attributes, no git runs and the record gets `diff_skipped` and
 * `git_config_changed`.
 * @param {any} changedFiles the envelope's `changed_files`
 * @param {any} envelope the run's envelope, for the paths a policy refused
 * @param {{repoRoot?: string | null, baseHead?: string | null, runGit?: GitRunner | null, guard?: import('./orchestrate/git-ops.mjs').RepoGuard | null}} source
 *   `runGit` is a contained run's runner, whose guard collection already
 *   checked; otherwise `guard` comes from `captureDiffGuard` before the run.
 * @returns {any}
 */
export function withRunDiff(changedFiles, envelope, { repoRoot = null, baseHead = null, runGit = null, guard = null } = {}) {
  const cf = changedFiles;
  if (!cf || typeof cf !== 'object' || !cf.is_git_repo || cf.isolated || cf.skipped || cf.error || !repoRoot) return cf;
  if (!Array.isArray(cf.added) || !Array.isArray(cf.modified) || !Array.isArray(cf.deleted)) return cf;
  const changedList = changedPaths(cf).slice(0, RUN_DIFF_LIMITS.paths);
  if (changedList.length === 0) return cf;
  let runner = runGit;
  if (!runner) {
    if (!guard) return cf;
    const changed = guardChanges(guard);
    if (changed.length > 0) {
      return { ...cf, diff_skipped: 'the run changed git configuration or attributes, so git was not run on the work tree', git_config_changed: changed };
    }
    runner = guardedRunner(guard);
  }
  const refused = refusedTargets(envelope);
  if (refused.all) return { ...cf, diff_files_omitted: changedList.length };
  const paths = changedList.filter((p) => !isRefusedDiffPath(p, refused));
  const refusedCount = changedList.length - paths.length;
  const withOmitted = refusedCount > 0 ? { ...cf, diff_files_omitted: refusedCount } : cf;
  if (paths.length === 0) return withOmitted;
  const added = cf.added.filter((/** @type {string} */ p) => paths.includes(p));
  let text;
  try {
    text = rawDiff(runner, repoRoot, baseHead, paths, added);
  } catch {
    return withOmitted;
  }
  if (!text) return withOmitted;
  const bounded = boundDiff(redactSecrets(text).text, refused);
  const omitted = bounded.omitted + refusedCount;
  if (!bounded.text) return omitted > 0 ? { ...cf, diff_files_omitted: omitted } : cf;
  return {
    ...cf,
    diff: bounded.text,
    ...(bounded.truncated ? { diff_truncated: true } : {}),
    ...(omitted > 0 ? { diff_files_omitted: omitted } : {}),
  };
}
