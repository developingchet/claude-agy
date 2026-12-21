// Git plumbing for the orchestration commands: repository state, snapshot
// trees built in a private index, diffs between trees, restoring a
// snapshot, worktrees and merge-tree simulation.
//
// These commands run git in trees a delegated agent has just written to, so
// nothing the agent could have planted may make git execute it:
// - every call runs with an empty private hooks directory, fsmonitor off, an
//   empty global attributes file, a private system config that carries only
//   the real one's line-ending settings and the stock Git LFS filter
//   (GIT_CONFIG_SYSTEM), no inherited
//   GIT_* variables, no auto gc or maintenance, and --no-textconv
//   --no-ext-diff on diffs;
// - git never descends into a submodule: status and diff run with
//   --ignore-submodules=all, submodule recursion is off, and the work-tree
//   tree leaves gitlinks out of `git add -A` (which checks a submodule for
//   changes by running `git status` inside it, under the submodule's own
//   config and attributes) and reads each submodule's HEAD instead;
// - filter, diff and merge drivers cannot be switched off as a class, so a
//   RepoGuard records, at a moment the tree is trusted, the git directory and
//   hashes of everything that can define or select one (the repository and
//   worktree config and the files they include, .lfsconfig, info/attributes,
//   every .gitattributes, the worktree's .git pointer and commondir, and the same
//   files of every submodule: its config, config.worktree and info/attributes
//   under modules/, its .git pointer and the .gitattributes in its work
//   tree). Commands that read or write the agent-touched work tree check the
//   guard first, refuse when anything changed, and locate the repository
//   through the recorded git directory instead of the tree's own .git.
// - hooks never run in these commands, but the person's own git runs them
//   later, so the guard also records the entries of each hooks directory
//   (the common git directory's hooks/ and a configured core.hooksPath): a
//   hook that appears or changes during a task is reported like a changed
//   config file.

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SUBMODULE_ISOLATION_CONFIG, withSubmodulesIgnored } from '../git-isolation.mjs';
import { parsePorcelainStatus } from '../git-snapshot.mjs';
import { filterEnv } from '../host-env.mjs';
import { redactSecrets } from '../review.mjs';
import { isInsideRoot, realPathSafe } from '../util.mjs';
import { changedIgnoredEntries, fileSystemTime, recordIgnoredEntries, removeCreatedFiles } from './rollback-files.mjs';

export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const REF_RE = /^[A-Za-z0-9._/@~^-]+$/;
const CORE_SETTING_RE = /^[A-Za-z0-9]+$/;
// Settings read from the real system config, with the values that may be
// carried over. The filter values are the ones `git lfs install` writes; Git
// for Windows ships them in its system config. Any other command stays out.
/** @type {Record<string, RegExp>} */
const SYSTEM_SETTINGS = {
  'core.autocrlf': CORE_SETTING_RE,
  'core.eol': CORE_SETTING_RE,
  'core.longpaths': CORE_SETTING_RE,
  'core.symlinks': CORE_SETTING_RE,
  'filter.lfs.clean': /^git-lfs clean -- %f$/,
  'filter.lfs.smudge': /^git-lfs smudge (?:--skip )?-- %f$/,
  'filter.lfs.process': /^git-lfs filter-process(?: --skip)?$/,
  'filter.lfs.required': /^(?:true|false)$/,
};
const CARRIED_SYSTEM_KEYS = Object.keys(SYSTEM_SETTINGS);
const GITLINK_MODE = '160000';
const MAX_NAMED_FILES = 5;
// Directories of a submodule's git directory that hold no configuration and
// can be large; the walk for submodule config files does not enter them.
const MODULE_DATA_DIRS = new Set(['objects', 'refs', 'logs', 'hooks', 'lfs', 'rr-cache']);

export { SUBMODULE_ISOLATION_CONFIG, withSubmodulesIgnored };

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
 * @property {string[]} [submoduleFiles] guarded paths that belong to submodules
 * @property {string[]} [hookDirs] directories git runs hooks from, whether or not they exist
 *
 * @typedef {object} RepoState
 * @property {string} root
 * @property {string|null} head
 * @property {string|null} branch
 * @property {boolean} clean
 * @property {ReturnType<typeof parsePorcelainStatus>} dirty porcelain records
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
 * @property {import('./rollback-files.mjs').IgnoredEntry[]|null} ignored paths git ignored when the snapshot was taken, null when they could not be listed
 * @property {number} takenAt file system time just before the snapshot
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
 * Config text for one setting of the real system config, or null when its
 * value is not one of those carried over.
 * @param {string} key
 * @param {string} value
 * @returns {string|null}
 */
export function carriedSystemSetting(key, value) {
  if (!Object.hasOwn(SYSTEM_SETTINGS, key) || !SYSTEM_SETTINGS[key].test(value)) return null;
  const [section, ...rest] = key.split('.');
  const name = rest.pop();
  return `[${section}${rest.length ? ` "${rest.join('.')}"` : ''}]\n\t${name} = ${value}\n`;
}

/**
 * Private empty hooks directory, empty attributes file and system config
 * for this process. The system config holds only the real system config's
 * line-ending settings and stock Git LFS filter, so they keep system
 * precedence below the repository's own values and nothing else from it is
 * read.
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
    const setting = res.status === 0 ? carriedSystemSetting(key, value) : null;
    if (setting) lines.push(setting);
  }
  fs.writeFileSync(systemConfig, lines.join(''));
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
    ...SUBMODULE_ISOLATION_CONFIG,
    '--no-optional-locks',
    ...(repo ? [`--git-dir=${repo.gitDir}`, `--work-tree=${repo.root}`] : []),
    ...withSubmodulesIgnored(args),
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
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function samePath(a, b) {
  return isInsideRoot(a, b) && isInsideRoot(b, a);
}

/**
 * Config files that the repository and worktree config include, directly or
 * through another included file. Includes of the user's global config are
 * not followed.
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
  // Git lists an included file's entries right after the include that read
  // it, so one pass in order sees every nested include of a repository file.
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const origin = parts[i].startsWith('file:') ? path.resolve(root, parts[i].slice(5)) : null;
    const nl = parts[i + 1].indexOf('\n');
    const value = nl === -1 ? '' : parts[i + 1].slice(nl + 1);
    if (!origin || !value) continue;
    const fromRepository = isInsideRoot(origin, commonDir) || isInsideRoot(origin, gitDir)
      || out.some((included) => samePath(origin, included));
    if (!fromRepository) continue;
    const target = value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : path.resolve(path.dirname(origin), value);
    out.push(target);
  }
  return out;
}

/**
 * @param {string} dir
 * @returns {fs.Dirent[]}
 */
function listDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * Config and attributes files under a modules/ directory, where git keeps
 * the git directories of submodules (nested submodules under their parent's
 * modules/). Only files that exist are listed: one created later shows up as
 * a new guarded path. Symbolic links are listed by their target and not
 * followed.
 * @param {string} modulesDir
 * @param {string[]} out
 */
function moduleControlFiles(modulesDir, out) {
  for (const entry of listDir(modulesDir)) {
    const full = path.join(modulesDir, entry.name);
    if (entry.isSymbolicLink()) out.push(full);
    else if (entry.isFile() && (entry.name === 'config' || entry.name === 'config.worktree')) out.push(full);
    else if (entry.isDirectory() && entry.name === 'info') {
      if (fs.existsSync(path.join(full, 'attributes'))) out.push(path.join(full, 'attributes'));
    } else if (entry.isDirectory() && !MODULE_DATA_DIRS.has(entry.name)) moduleControlFiles(full, out);
  }
}

/**
 * The .git entries and .gitattributes files in a submodule's work tree, its
 * nested submodules included. A .git directory (a submodule cloned before
 * git absorbed them into modules/) adds its own config and attributes.
 * Symbolic links are not followed.
 * @param {string} dir
 * @param {string[]} out
 */
function submoduleTreeControlFiles(dir, out) {
  for (const entry of listDir(dir)) {
    const full = path.join(dir, entry.name);
    if (entry.name === '.git') {
      out.push(full);
      if (entry.isDirectory()) {
        for (const rel of ['config', 'config.worktree', path.join('info', 'attributes')]) {
          if (fs.existsSync(path.join(full, rel))) out.push(path.join(full, rel));
        }
      }
    } else if (entry.name === '.gitattributes' && !entry.isDirectory()) {
      out.push(full);
    } else if (entry.isDirectory()) {
      submoduleTreeControlFiles(full, out);
    }
  }
}

/**
 * Submodule gitlinks in an index (the repository's own, or the private one
 * in `extraEnv.GIT_INDEX_FILE`): path and recorded commit.
 * @param {string} root
 * @param {GitOptions} opts
 * @returns {{path: string, oid: string}[]}
 */
function gitlinks(root, opts) {
  const ls = gitOk(root, ['ls-files', '-z', '--stage'], { ...opts, timeout: 300000 });
  /** @type {{path: string, oid: string}[]} */
  const out = [];
  for (const rec of ls.split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab !== -1 && rec.startsWith(`${GITLINK_MODE} `)) out.push({ path: rec.slice(tab + 1), oid: rec.split(' ')[1] });
  }
  return out;
}

/**
 * Files in submodules that can make git run a program there: config and
 * attributes under modules/ in the git directory, and the .git pointer and
 * .gitattributes files in each submodule's work tree.
 * @param {RepoGuard} repo
 * @returns {string[]}
 */
function submoduleControlPaths(repo) {
  /** @type {string[]} */
  const out = [];
  const modulesDirs = new Set([path.join(repo.commonDir, 'modules'), path.join(repo.gitDir, 'modules')]);
  for (const dir of modulesDirs) moduleControlFiles(dir, out);
  for (const link of gitlinks(repo.root, { repo })) {
    const subRoot = path.join(repo.root, link.path);
    out.push(path.join(subRoot, '.git'));
    submoduleTreeControlFiles(subRoot, out);
  }
  return [...new Set(out.map((p) => path.resolve(p)))];
}

/**
 * Directories git runs hooks from in this work tree: hooks/ in the common
 * git directory, and the directory core.hooksPath names in any config git
 * reads for the repository (the command-line value these calls set
 * themselves is left out). A relative core.hooksPath is relative to the top
 * of the work tree, where git runs hooks.
 * @param {string} root
 * @param {string} gitDir
 * @param {string} commonDir
 * @returns {string[]}
 */
function hookDirectories(root, gitDir, commonDir) {
  const dirs = [path.join(commonDir, 'hooks')];
  const res = git(root, ['config', '--show-scope', '-z', '--type=path', '--get-all', 'core.hooksPath'], {
    repo: { root, gitDir, commonDir, files: {} },
  });
  if (res.status === 0) {
    const parts = res.stdout.split('\0');
    /** @type {string|null} */
    let configured = null;
    // The last value wins, as it does for git.
    for (let i = 0; i + 1 < parts.length; i += 2) {
      if (parts[i] !== 'command' && parts[i + 1]) configured = parts[i + 1];
    }
    if (configured) dirs.push(path.resolve(root, configured));
  }
  return [...new Set(dirs.map((d) => path.resolve(d)))];
}

/**
 * Hashes of every file that can make git run a program in this work tree,
 * the submodule files among them and the hooks directories.
 * @param {string} root
 * @param {string} gitDir
 * @param {string} commonDir
 * @returns {{files: Record<string, string>, submoduleFiles: string[], hookDirs: string[]}}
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
  add(path.join(root, '.lfsconfig'));
  for (const p of includedConfigFiles(root, gitDir, commonDir)) add(p);
  const ls = gitOk(root, ['ls-files', '-z', '--cached', '--others', '--', ':(glob)**/.gitattributes'], { repo, timeout: 300000 });
  for (const rel of new Set(ls.split('\0').filter(Boolean))) add(path.join(root, rel));
  const submoduleFiles = submoduleControlPaths(repo);
  for (const p of submoduleFiles) add(p);
  const hookDirs = hookDirectories(root, gitDir, commonDir);
  for (const dir of hookDirs) {
    add(dir);
    for (const entry of listDir(dir)) add(path.join(dir, entry.name));
  }
  return { files, submoduleFiles, hookDirs };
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
  const { files, submoduleFiles, hookDirs } = guardedFileHashes(root, gitDir, commonDir);
  return { root, gitDir, commonDir, files, submoduleFiles, hookDirs };
}

/**
 * Guarded paths that differ from the record.
 * @param {RepoGuard} guard
 * @returns {string[]}
 */
export function guardChanges(guard) {
  let now;
  try {
    ({ files: now } = guardedFileHashes(guard.root, guard.gitDir, guard.commonDir));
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
  const dirty = parsePorcelainStatus(status);
  return {
    root,
    head: head.status === 0 ? head.stdout.trim() : null,
    branch: branch.status === 0 ? branch.stdout.trim() : null,
    clean: dirty.length === 0,
    dirty,
  };
}

/**
 * A directory inside a work tree, relative to the root git reports for it.
 * Git reports the root at its real location, so a directory reached through
 * a link or an alias (macOS's `/var` for `/private/var`, a Windows 8.3 short
 * name such as `PROGRA~1`) is compared at its real location too.
 * @param {string} root work-tree root as git reports it
 * @param {string} dir
 * @returns {string} '' for the root itself
 */
export function pathInRepo(root, dir) {
  const escapes = (/** @type {string} */ rel) => rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  const direct = path.relative(root, path.resolve(dir));
  if (!escapes(direct)) return direct;
  try {
    const real = path.relative(realPathSafe(root), realPathSafe(path.resolve(dir)));
    if (!escapes(real)) return real;
  } catch {}
  return direct;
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
 * Commit checked out in a submodule's work tree, read without running
 * anything there; null when it has no repository or no commit.
 * @param {string} subRoot
 * @returns {string|null}
 */
function submoduleHead(subRoot) {
  if (!fs.existsSync(path.join(subRoot, '.git'))) return null;
  const res = git(subRoot, [`--git-dir=${path.join(subRoot, '.git')}`, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { timeout: 15000 });
  const oid = res.stdout.trim();
  return res.status === 0 && /^[0-9a-f]{40,64}$/.test(oid) ? oid : null;
}

/**
 * Stages the gitlinks `git add -A` left out: a submodule gone from the work
 * tree is removed, one replaced by a file is added as that file, and one
 * whose checked-out commit moved records the new commit.
 * @param {string} root
 * @param {{path: string, oid: string}[]} links
 * @param {GitOptions} opts
 */
function stageGitlinks(root, links, opts) {
  for (const { path: rel, oid: recorded } of links) {
    const full = path.join(root, rel);
    let st;
    try { st = fs.lstatSync(full); } catch { st = null; }
    if (!st) {
      gitOk(root, ['update-index', '--force-remove', '--', rel], opts);
    } else if (!st.isDirectory()) {
      // A gitlink whose path is now a file differs by type, so git adds it
      // without checking the submodule.
      gitOk(root, ['add', '-A', '--', literalPathspec(rel)], opts);
    } else {
      const oid = submoduleHead(full);
      if (oid && oid !== recorded) gitOk(root, ['update-index', '--cacheinfo', `${GITLINK_MODE},${oid},${rel}`], opts);
    }
  }
}

/**
 * @param {string} rel
 * @returns {string}
 */
function literalPathspec(rel) {
  return `:(top,literal)${rel}`;
}

/**
 * Adds the files the real index tracks although an ignore rule matches them
 * (`git add -f`), which `git add -A` leaves out of a private index.
 * @param {string} root
 * @param {RepoGuard|null} repo
 * @param {GitOptions} opts options that select the private index
 */
function stageForceAddedFiles(root, repo, opts) {
  const list = (/** @type {GitOptions} */ o) => gitOk(root, ['ls-files', '-z', '--stage'], { ...o, timeout: 300000 })
    .split('\0')
    .filter((rec) => rec.includes('\t') && !rec.startsWith(`${GITLINK_MODE} `))
    .map((rec) => rec.slice(rec.indexOf('\t') + 1));
  const staged = new Set(list(opts));
  const missing = [...new Set(list({ repo }))].filter((rel) => {
    if (staged.has(rel)) return false;
    try { return !fs.lstatSync(path.join(root, rel)).isDirectory(); } catch { return false; }
  });
  if (missing.length > 0) gitOk(root, ['update-index', '--add', '-z', '--stdin'], { ...opts, input: `${missing.join('\0')}\0` });
}

/**
 * Tree of the work tree as `git add -A` would stage it, files staged with
 * `git add -f` included, built in a private index so the real index stays as
 * it is. Submodules are recorded by the
 * commit checked out in them, never by asking git whether they changed. With
 * a guard, the guard is checked first.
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
    const links = gitlinks(root, { extraEnv, repo });
    const excluded = links.map((link) => `:(top,literal,exclude)${link.path}`);
    gitOk(root, ['add', '-A', '--', '.', ...excluded], { extraEnv, repo, timeout: 300000 });
    if (links.length > 0) stageGitlinks(root, links, { extraEnv, repo, timeout: 300000 });
    stageForceAddedFiles(root, repo, { extraEnv, repo, timeout: 300000 });
    return gitOk(root, ['write-tree'], { extraEnv, repo }).trim();
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Paths git ignores in a work tree, with a directory that an ignore rule
 * matches listed as one path.
 * @param {RepoGuard} repo
 * @returns {string[]|null} null when git cannot list them
 */
function ignoredPaths(repo) {
  const res = git(repo.root, ['status', '--porcelain=v1', '-z', '-uall', '--ignored=matching'], { repo, timeout: 300000 });
  if (res.status !== 0) return null;
  return parsePorcelainStatus(res.stdout).filter(({ xy }) => xy === '!!').map(({ filePath }) => filePath);
}

/**
 * Record the repository state so it can be restored later. The snapshot is
 * a dangling commit object and a list of the ignored paths, which the commit
 * leaves out; no ref, index or file changes.
 * @param {string} cwd
 * @returns {Snapshot}
 */
export function createSnapshot(cwd) {
  const guard = captureRepoGuard(cwd);
  if (!guard) throw new Error('not inside a git work tree');
  const takenAt = fileSystemTime(guard.gitDir);
  const ignored = ignoredPaths(guard);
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
    ignored: ignored && recordIgnoredEntries(guard.root, ignored),
    takenAt,
  };
}

/**
 * Put the work tree, index, branch and HEAD back to a snapshot, without
 * letting git delete a file on the way: HEAD and the index move first, the
 * snapshot's files are written over the task's, and then the untracked files
 * the task created are removed. Files git ignores stay as the task left
 * them. Refuses when the guard finds a changed git configuration.
 *
 * `ok` is false when a file could not be put back; `performed` tells whether
 * the tracked state was restored, and `unrestored` lists those files.
 * @param {Snapshot} snap
 * @returns {{ok: boolean, performed: boolean, steps: string[], error: string|null, unrestored?: import('./rollback-files.mjs').LeftoverFile[], changed?: string[]}}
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
    if (snap.branch && currentBranch !== snap.branch) run(['symbolic-ref', 'HEAD', `refs/heads/${snap.branch}`]);
    else if (!snap.branch) run(['update-ref', '--no-deref', 'HEAD', snap.head]);
    if (snap.dirty) {
      run(['reset', '--mixed', '--quiet', snap.head]);
      run(['read-tree', '--reset', snap.workTree]);
      // Exits 1 when a file differs, which checkout-index then writes.
      git(snap.root, ['update-index', '-q', '--refresh'], { repo, timeout: 300000 });
      run(['checkout-index', '--all', '--force', '--quiet']);
    } else {
      // With HEAD's entries alone in the index, the reset has none to delete.
      run(['read-tree', '--reset', snap.head]);
      run(['reset', '--hard', snap.head]);
    }
    const unrestored = settleUntrackedFiles(snap, steps);
    if (snap.dirty) run(['read-tree', snap.indexTree]);
    return {
      ok: unrestored.length === 0,
      performed: true,
      steps,
      error: unrestored.length > 0 ? describeUnrestored(unrestored) : null,
      ...(unrestored.length > 0 ? { unrestored } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      performed: false,
      steps,
      error: err?.message || String(err),
      ...(err instanceof GitIntegrityError ? { changed: err.changed } : {}),
    };
  }
}

/**
 * Remove the untracked files the task created and list what the rollback
 * cannot put back.
 * @param {Snapshot} snap
 * @param {string[]} steps
 * @returns {import('./rollback-files.mjs').LeftoverFile[]}
 */
function settleUntrackedFiles(snap, steps) {
  const untracked = gitOk(snap.root, ['ls-files', '-z', '--others', '--exclude-standard'], { repo: snap.guard, timeout: 300000 })
    .split('\0')
    .filter(Boolean);
  if (!snap.ignored) {
    return untracked.map((rel) => ({ path: rel, reason: 'left in place: the files git ignored before the task are not known' }));
  }
  const { removed, left } = removeCreatedFiles(snap.root, untracked, { ignored: snap.ignored, since: snap.takenAt });
  if (removed > 0) steps.push(`remove ${removed} file(s) the task created`);
  return [...left, ...changedIgnoredEntries(snap.root, snap.ignored)];
}

/**
 * @param {import('./rollback-files.mjs').LeftoverFile[]} unrestored
 * @returns {string}
 */
function describeUnrestored(unrestored) {
  const shown = unrestored.slice(0, MAX_NAMED_FILES).map(({ path: rel, reason }) => `${rel} (${reason})`).join('; ');
  const more = unrestored.length > MAX_NAMED_FILES ? `; and ${unrestored.length - MAX_NAMED_FILES} more` : '';
  return `${unrestored.length} file(s) are not as they were before the task: ${shown}${more}`;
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
  for (const { xy, filePath } of state.dirty) {
    if (xy.includes('D')) continue;
    files.push(filePath);
  }
  const prefix = pathInRepo(state.root, cwd).split(path.sep).join('/');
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
