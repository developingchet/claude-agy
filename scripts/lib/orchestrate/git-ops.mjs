// Git plumbing for the orchestration commands: repository state, snapshot
// trees built in a private index, diffs between trees, restoring a
// snapshot, worktrees and merge-tree simulation.
//
// These commands run git in trees a delegated agent has just written to, so
// nothing the agent could have planted may make git execute it:
// - every call runs with an empty private hooks directory, fsmonitor off, an
//   empty global attributes file, a private system config that carries only
//   the real one's line-ending settings (GIT_CONFIG_SYSTEM), no inherited
//   GIT_* variables, no auto gc or maintenance, and --no-textconv
//   --no-ext-diff on diffs;
// - filter, diff and merge drivers cannot be switched off as a class, so a
//   RepoGuard records, at a moment the tree is trusted, the git directory and
//   hashes of everything that can define or select one (the repository and
//   worktree config and the files they include, info/attributes, every
//   .gitattributes, the worktree's .git pointer and commondir). Commands that
//   read or write the agent-touched work tree check the guard first, refuse
//   when anything changed, and locate the repository through the recorded
//   git directory instead of the tree's own .git.

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { filterEnv } from '../host-env.mjs';
import { redactSecrets } from '../review.mjs';
import { isInsideRoot } from '../util.mjs';

export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const REF_RE = /^[A-Za-z0-9._/@~^-]+$/;
const CARRIED_SYSTEM_KEYS = ['core.autocrlf', 'core.eol', 'core.longpaths', 'core.symlinks'];

/**
 * @typedef {object} GitResult
 * @property {number|null} status
 * @property {string} stdout
 * @property {string} stderr
 * @property {Error|undefined} error
 *
 * @typedef {object} RepoGuard
 * @property {string} root work tree root
 * @property {string} gitDir absolute git directory of this work tree
 * @property {string} commonDir absolute common git directory
 * @property {Record<string, string>} files hash per guarded path
 *
 * @typedef {object} RepoState
 * @property {string} root
 * @property {string|null} head
 * @property {string|null} branch
 * @property {boolean} clean
 * @property {string[]} dirty porcelain records
 *
 * @typedef {object} Snapshot
 * @property {string} root
 * @property {string|null} head
 * @property {string|null} branch
 * @property {string} indexTree
 * @property {string} workTree
 * @property {string|null} commit
 * @property {boolean} dirty
 * @property {RepoGuard} guard
 *
 * @typedef {{env?: NodeJS.ProcessEnv, extraEnv?: Record<string, string>, timeout?: number, input?: string, repo?: RepoGuard|null}} GitOptions
 */

export class GitIntegrityError extends Error {
  /**
   * @param {string[]} changed
   */
  constructor(changed) {
    super(`refused to run git in a work tree whose git configuration changed during the task (${changed.join(', ')}); `
      + 'hooks, filters or a repointed git directory could run code. Inspect these files before running git there.');
    this.changed = changed;
  }
}

/** @type {{dir: string, hooks: string, attributes: string, systemConfig: string}|null} */
let guardFiles = null;

/**
 * Private empty hooks directory, empty attributes file and system config
 * for this process. The system config holds only the real system config's
 * line-ending settings, so they keep system precedence below the
 * repository's own values and nothing else from it is read.
 */
function guardPaths() {
  if (guardFiles) return guardFiles;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-git-'));
  const hooks = path.join(dir, 'hooks');
  const attributes = path.join(dir, 'attributes');
  const systemConfig = path.join(dir, 'gitconfig');
  fs.mkdirSync(hooks);
  fs.writeFileSync(attributes, '');
  process.once('exit', () => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  /** @type {string[]} */
  const lines = [];
  for (const key of CARRIED_SYSTEM_KEYS) {
    const res = spawnSync('git', ['config', '--system', '--get', key], {
      env: filterEnv(process.env, (upper) => upper.startsWith('GIT_')),
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 10000,
    });
    const value = typeof res.stdout === 'string' ? res.stdout.trim() : '';
    if (res.status === 0 && /^[A-Za-z0-9]+$/.test(value)) lines.push(`\t${key.slice('core.'.length)} = ${value}`);
  }
  fs.writeFileSync(systemConfig, lines.length ? `[core]\n${lines.join('\n')}\n` : '');
  guardFiles = { dir, hooks, attributes, systemConfig };
  return guardFiles;
}

/**
 * Run git with repository hooks, fsmonitor, system config and inherited GIT_*
 * variables out of play. With `repo`, the repository is located through the
 * guard's recorded git directory and work tree.
 * @param {string} cwd
 * @param {string[]} args
 * @param {GitOptions} [opts]
 * @returns {GitResult}
 */
export function git(cwd, args, { env = process.env, extraEnv = {}, timeout = 60000, input, repo = null } = {}) {
  const g = guardPaths();
  const res = spawnSync('git', [
    '-c', `core.hooksPath=${g.hooks}`,
    '-c', 'core.fsmonitor=false',
    '-c', `core.attributesFile=${g.attributes}`,
    '-c', 'core.quotepath=false',
    '-c', 'core.untrackedCache=false',
    '-c', 'gc.auto=0',
    '-c', 'maintenance.auto=false',
    '--no-optional-locks',
    ...(repo ? [`--git-dir=${repo.gitDir}`, `--work-tree=${repo.root}`] : []),
    ...args,
  ], {
    cwd: repo ? repo.root : cwd,
    env: { ...filterEnv(env, (upper) => upper.startsWith('GIT_')), GIT_CONFIG_SYSTEM: g.systemConfig, ...extraEnv },
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    ...(input !== undefined ? { input } : {}),
  });
  return {
    status: res.status,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
    stderr: typeof res.stderr === 'string' ? res.stderr : '',
    error: res.error,
  };
}

/**
 * Run git and throw with its stderr on failure.
 * @param {string} cwd
 * @param {string[]} args
 * @param {GitOptions} [opts]
 * @returns {string}
 */
export function gitOk(cwd, args, opts) {
  const res = git(cwd, args, opts);
  if (res.status !== 0) {
    const detail = res.stderr.trim() || res.error?.message || `exit ${res.status}`;
    throw new Error(`git ${args[0]} failed: ${detail}`);
  }
  return res.stdout;
}

/**
 * @param {unknown} ref
 * @returns {boolean}
 */
export function isSafeRef(ref) {
  return typeof ref === 'string' && ref.length > 0 && ref.length <= 200 && !ref.startsWith('-') && REF_RE.test(ref);
}

/**
 * @param {string} file
 * @returns {string}
 */
function fileHash(file) {
  let st;
  try { st = fs.lstatSync(file); } catch { return 'absent'; }
  if (st.isSymbolicLink()) {
    try { return `symlink:${fs.readlinkSync(file)}`; } catch { return 'symlink'; }
  }
  if (st.isDirectory()) return 'directory';
  if (!st.isFile()) return 'other';
  try { return `sha256:${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`; } catch { return 'unreadable'; }
}

/**
 * Config files that the repository and worktree config include.
 * @param {string} root
 * @param {string} gitDir
 * @param {string} commonDir
 * @returns {string[]}
 */
function includedConfigFiles(root, gitDir, commonDir) {
  const res = git(root, ['config', '--show-origin', '-z', '--get-regexp', '^include(if\\..+)?\\.path$'], {
    repo: { root, gitDir, commonDir, files: {} },
  });
  if (res.status !== 0) return [];
  /** @type {string[]} */
  const out = [];
  const parts = res.stdout.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const origin = parts[i].startsWith('file:') ? path.resolve(root, parts[i].slice(5)) : null;
    const nl = parts[i + 1].indexOf('\n');
    const value = nl === -1 ? '' : parts[i + 1].slice(nl + 1);
    if (!origin || !value) continue;
    if (!isInsideRoot(origin, commonDir) && !isInsideRoot(origin, gitDir)) continue;
    const target = value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : path.resolve(path.dirname(origin), value);
    out.push(target);
  }
  return out;
}

/**
 * Hashes of every file that can make git run a program in this work tree.
 * @param {string} root
 * @param {string} gitDir
 * @param {string} commonDir
 * @returns {Record<string, string>}
 */
function guardedFileHashes(root, gitDir, commonDir) {
  const repo = { root, gitDir, commonDir, files: {} };
  /** @type {Record<string, string>} */
  const files = {};
  const add = (/** @type {string} */ p) => { files[path.resolve(p)] = fileHash(p); };
  add(path.join(root, '.git'));
  add(path.join(commonDir, 'config'));
  add(path.join(gitDir, 'config.worktree'));
  add(path.join(gitDir, 'commondir'));
  add(path.join(commonDir, 'info', 'attributes'));
  for (const p of includedConfigFiles(root, gitDir, commonDir)) add(p);
  const ls = gitOk(root, ['ls-files', '-z', '--cached', '--others', '--', ':(glob)**/.gitattributes'], { repo, timeout: 300000 });
  for (const rel of new Set(ls.split('\0').filter(Boolean))) add(path.join(root, rel));
  return files;
}

/**
 * Record a work tree's git directory and the files that select programs
 * git may run. Call it while the tree is trusted (before a task runs).
 * @param {string} cwd
 * @returns {RepoGuard|null} null outside a work tree
 */
export function captureRepoGuard(cwd) {
  const top = git(cwd, ['rev-parse', '--show-toplevel'], { timeout: 15000 });
  if (top.status !== 0 || !top.stdout.trim()) return null;
  const root = path.resolve(top.stdout.trim());
  const gitDir = path.resolve(gitOk(root, ['rev-parse', '--absolute-git-dir']).trim());
  const commonDir = path.resolve(gitOk(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim());
  return { root, gitDir, commonDir, files: guardedFileHashes(root, gitDir, commonDir) };
}

/**
 * Guarded paths that differ from the record.
 * @param {RepoGuard} guard
 * @returns {string[]}
 */
export function guardChanges(guard) {
  let now;
  try {
    now = guardedFileHashes(guard.root, guard.gitDir, guard.commonDir);
  } catch (err) {
    return [`(cannot list attributes files: ${err?.message || err})`];
  }
  const changed = new Set();
  for (const [p, h] of Object.entries(guard.files)) if (now[p] !== h) changed.add(p);
  for (const p of Object.keys(now)) if (!Object.prototype.hasOwnProperty.call(guard.files, p)) changed.add(p);
  return [...changed].sort();
}

/**
 * Throw GitIntegrityError when a guarded file changed.
 * @param {RepoGuard} guard
 */
export function assertRepoUnchanged(guard) {
  const changed = guardChanges(guard);
  if (changed.length > 0) throw new GitIntegrityError(changed);
}

/**
 * Repository state for a directory, or null outside a work tree. Pass a
 * guard (already checked) for a tree the agent has touched.
 * @param {string} cwd
 * @param {{repo?: RepoGuard|null}} [opts]
 * @returns {RepoState|null}
 */
export function repoState(cwd, { repo = null } = {}) {
  let root;
  if (repo) {
    root = repo.root;
  } else {
    const top = git(cwd, ['rev-parse', '--show-toplevel'], { timeout: 15000 });
    if (top.status !== 0 || !top.stdout.trim()) return null;
    root = path.resolve(top.stdout.trim());
  }
  const head = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { repo });
  const branch = git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { repo });
  const status = gitOk(root, ['status', '--porcelain=v1', '-z', '-uall'], { repo });
  const dirty = status.split('\0').filter((r) => r.length >= 4);
  return {
    root,
    head: head.status === 0 ? head.stdout.trim() : null,
    branch: branch.status === 0 ? branch.stdout.trim() : null,
    clean: dirty.length === 0,
    dirty,
  };
}

/**
 * Current HEAD commit through a guard's git directory (no work-tree access).
 * @param {RepoGuard} repo
 * @returns {string|null}
 */
export function headOf(repo) {
  const res = git(repo.root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { repo });
  return res.status === 0 ? res.stdout.trim() : null;
}

/**
 * Tree of the work tree as `git add -A` would stage it, built in a private
 * index so the real index stays as it is. With a guard, the guard is checked
 * first.
 * @param {string} root
 * @param {string|null} head
 * @param {{repo?: RepoGuard|null}} [opts]
 * @returns {string}
 */
export function workTreeTree(root, head, { repo = null } = {}) {
  if (repo) assertRepoUnchanged(repo);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-index-'));
  const extraEnv = { GIT_INDEX_FILE: path.join(tmpDir, 'index') };
  try {
    gitOk(root, ['read-tree', head || EMPTY_TREE], { extraEnv, repo });
    gitOk(root, ['add', '-A', '--', '.'], { extraEnv, repo, timeout: 300000 });
    return gitOk(root, ['write-tree'], { extraEnv, repo }).trim();
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Record the repository state so it can be restored later. The snapshot is
 * a dangling commit object; no ref, index or file changes.
 * @param {string} cwd
 * @returns {Snapshot}
 */
export function createSnapshot(cwd) {
  const guard = captureRepoGuard(cwd);
  if (!guard) throw new Error('not inside a git work tree');
  const state = /** @type {RepoState} */ (repoState(cwd, { repo: guard }));
  const indexTree = gitOk(guard.root, ['write-tree'], { repo: guard }).trim();
  const workTree = workTreeTree(guard.root, state.head, { repo: guard });
  /** @type {string|null} */
  let commit = null;
  if (state.head) {
    commit = gitOk(guard.root, [
      '-c', 'user.name=claude-agy', '-c', 'user.email=claude-agy@localhost',
      'commit-tree', workTree, '-p', state.head, '-m', 'claude-agy task snapshot',
    ], { repo: guard }).trim();
  }
  return {
    root: guard.root,
    head: state.head,
    branch: state.branch,
    indexTree,
    workTree,
    commit,
    dirty: !state.clean,
    guard,
  };
}

/**
 * Put the work tree, index, branch and HEAD back to a snapshot. Files the
 * task created are removed unless git ignores them. Refuses when the guard
 * finds a changed git configuration.
 * @param {Snapshot} snap
 * @returns {{ok: boolean, steps: string[], error: string|null, changed?: string[]}}
 */
export function restoreSnapshot(snap) {
  /** @type {string[]} */
  const steps = [];
  const repo = snap.guard;
  const run = (/** @type {string[]} */ args) => {
    gitOk(snap.root, args, { repo, timeout: 300000 });
    steps.push(`git ${args.join(' ')}`);
  };
  try {
    if (!snap.head) throw new Error('the repository had no commit when the snapshot was taken');
    assertRepoUnchanged(repo);
    const current = git(snap.root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { repo });
    const currentBranch = current.status === 0 ? current.stdout.trim() : null;
    if (snap.branch && currentBranch !== snap.branch) run(['checkout', '--force', snap.branch]);
    else if (!snap.branch) run(['checkout', '--force', '--detach', snap.head]);
    run(['reset', '--hard', snap.head]);
    run(['clean', '-fd']);
    if (snap.dirty) {
      run(['read-tree', '-u', '--reset', snap.workTree]);
      run(['read-tree', snap.indexTree]);
    }
    return { ok: true, steps, error: null };
  } catch (err) {
    return {
      ok: false,
      steps,
      error: err?.message || String(err),
      ...(err instanceof GitIntegrityError ? { changed: err.changed } : {}),
    };
  }
}

/**
 * Files that differ between two trees or commits.
 * @param {string} root
 * @param {string} from
 * @param {string} to
 * @param {{repo?: RepoGuard|null}} [opts]
 * @returns {{added: string[], modified: string[], deleted: string[]}}
 */
export function changedBetween(root, from, to, { repo = null } = {}) {
  const out = gitOk(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-status', '-z', from, to], { repo });
  const toks = out.split('\0');
  /** @type {{added: string[], modified: string[], deleted: string[]}} */
  const res = { added: [], modified: [], deleted: [] };
  for (let i = 0; i + 1 < toks.length; i += 2) {
    const code = toks[i];
    const file = toks[i + 1];
    if (!code || !file) continue;
    if (code === 'A') res.added.push(file);
    else if (code === 'D') res.deleted.push(file);
    else res.modified.push(file);
  }
  return res;
}

/**
 * `git diff --stat` between two trees.
 * @param {string} root
 * @param {string} from
 * @param {string} to
 * @param {{repo?: RepoGuard|null}} [opts]
 * @returns {string}
 */
export function diffStat(root, from, to, { repo = null } = {}) {
  return gitOk(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--stat=120', from, to], { repo }).trimEnd();
}

/**
 * Bounded, redacted unified diff between two trees.
 * @param {string} root
 * @param {string} from
 * @param {string} to
 * @param {number} maxChars
 * @param {{repo?: RepoGuard|null}} [opts]
 * @returns {{text: string, truncated: boolean, chars: number, redactions: number}}
 */
export function boundedDiff(root, from, to, maxChars, { repo = null } = {}) {
  const raw = gitOk(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', from, to], { repo });
  const red = redactSecrets(raw);
  const truncated = red.text.length > maxChars;
  const text = truncated
    ? `${red.text.slice(0, Math.max(0, maxChars))}\n...[diff truncated at ${maxChars} characters; ${red.text.length} in total]...`
    : red.text;
  return { text, truncated, chars: red.text.length, redactions: red.redactionCount };
}

/**
 * Files changed in the work tree relative to HEAD, untracked ones included
 * and deletions left out. For a tree no task has touched yet.
 * @param {string} cwd
 * @returns {string[]}
 */
export function touchedFiles(cwd) {
  const state = repoState(cwd);
  if (!state) return [];
  /** @type {string[]} */
  const files = [];
  for (const rec of state.dirty) {
    const xy = rec.slice(0, 2);
    if (xy.includes('D')) continue;
    files.push(rec.slice(3));
  }
  const prefix = path.relative(state.root, path.resolve(cwd)).split(path.sep).join('/');
  return files
    .filter((f) => !prefix || f === prefix || f.startsWith(`${prefix}/`))
    .map((f) => (prefix ? f.slice(prefix.length + 1) : f))
    .filter(Boolean);
}

/**
 * Merge two commits in memory with `git merge-tree --write-tree`.
 * @param {string} root
 * @param {string} ours
 * @param {string} theirs
 * @param {{repo?: RepoGuard|null}} [opts]
 * @returns {{clean: boolean, tree: string|null, conflicts: string[], error: string|null}}
 */
export function mergeTree(root, ours, theirs, { repo = null } = {}) {
  const res = git(root, ['merge-tree', '--write-tree', '--name-only', '--no-messages', ours, theirs], { repo });
  if (res.status !== 0 && res.status !== 1) {
    return { clean: false, tree: null, conflicts: [], error: res.stderr.trim() || `exit ${res.status}` };
  }
  const lines = res.stdout.split(/\r?\n/).filter(Boolean);
  const tree = lines.shift() || null;
  return { clean: res.status === 0, tree, conflicts: [...new Set(lines)], error: null };
}
