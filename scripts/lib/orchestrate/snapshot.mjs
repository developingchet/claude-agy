// The state of a work tree before a task, and the rollback to it. The
// snapshot commit holds the files as git stores them. For a rollback a
// record beside it holds what a commit cannot: how each file looked on disk,
// the exact bytes where git's conversions would give others, the files git
// ignores, the commit of every repository inside this one and the index
// file. After a rollback every recorded path is compared, and one that is
// not as it was, or could not be checked, is reported.

import fs from 'node:fs';
import path from 'node:path';
import { parsePorcelainStatus } from '../git-snapshot.mjs';
import {
  GITLINK_MODE,
  GitIntegrityError,
  assertRepoUnchanged,
  captureRepoGuard,
  changedBetween,
  git,
  gitOk,
  repoState,
  submoduleHead,
  withPrivateIndex,
  workTreeTree,
} from './git-ops.mjs';
import {
  changedIgnoredEntries,
  clearTheWay,
  differentlyCasedNames,
  fileDifference,
  fileSystemTime,
  isBehindNewLink,
  isUntouched,
  linkedDirectories,
  lstatOrNull,
  mayWrite,
  putIndexBack,
  recordFiles,
  recordIgnoredEntries,
  removeCreatedFiles,
  replaceFile,
  restoreMode,
  restoreNameCase,
} from './rollback-files.mjs';

const MAX_NAMED_FILES = 5;
// Largest file whose exact bytes are kept beside what git's filters store.
const MAX_RAW_BYTES = 32 * 1024 * 1024;
const GIT_TIMEOUT_MS = 300000;
// What git keeps in the git directory while an operation waits for the
// person to finish it.
/** @type {[string, string][]} */
const OPEN_OPERATIONS = [
  ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
  ['rebase-merge', 'rebase'],
  ['rebase-apply', 'rebase'],
  ['sequencer', 'cherry-pick or revert'],
];

/**
 * @typedef {import('./git-ops.mjs').RepoGuard} RepoGuard
 * @typedef {import('./git-ops.mjs').GitOptions} GitOptions
 * @typedef {import('./rollback-files.mjs').FileRecord} FileRecord
 * @typedef {import('./rollback-files.mjs').LeftoverFile} LeftoverFile
 *
 * @typedef {object} WorkTreeRecord
 * @property {FileRecord[]} files files of the snapshot tree that are on disk
 * @property {{path: string, head: string|null}[]} repositories submodules and embedded repositories with their commit
 * @property {Map<string, string|null>} links links that stand where the snapshot tree has a directory
 * @property {Map<string, string>} names names on disk that differ by case from the path git has
 * @property {import('./rollback-files.mjs').IgnoredEntry[]|null} ignored paths git ignores, null when they could not be listed
 * @property {LeftoverFile[]} unchecked paths that could not be recorded
 * @property {import('./rollback-files.mjs').IndexCopy|null} index the index file
 * @property {string|null} operation the merge, rebase or the like that was open
 *
 * @typedef {object} Snapshot
 * @property {string} root
 * @property {string|null} head
 * @property {string|null} branch
 * @property {string} workTree
 * @property {string|null} commit
 * @property {boolean} dirty
 * @property {RepoGuard} guard
 * @property {number} takenAt file system time just before the snapshot
 * @property {WorkTreeRecord|null} record null when no rollback was asked for or there is no commit to go back to
 */

/**
 * @param {string} gitDir
 * @returns {string|null}
 */
function openOperationIn(gitDir) {
  return OPEN_OPERATIONS.find(([name]) => lstatOrNull(path.join(gitDir, name)))?.[1] ?? null;
}

/**
 * The merge, cherry-pick, revert or rebase that is open in a work tree. Its
 * state lives in the git directory, where a snapshot does not reach.
 * @param {string} cwd
 * @returns {string|null}
 */
export function openOperation(cwd) {
  return openOperationIn(path.resolve(gitOk(cwd, ['rev-parse', '--absolute-git-dir']).trim()));
}

/**
 * Paths git ignores in a work tree, with a directory that an ignore rule
 * matches listed as one path.
 * @param {RepoGuard} repo
 * @returns {string[]|null} null when git cannot list them
 */
function ignoredPaths(repo) {
  const res = git(repo.root, ['status', '--porcelain=v1', '-z', '-uall', '--ignored=matching'], { repo, timeout: GIT_TIMEOUT_MS });
  if (res.status !== 0) return null;
  return parsePorcelainStatus(res.stdout).filter(({ xy }) => xy === '!!').map(({ filePath }) => filePath);
}

/**
 * Blob ids of the exact bytes of files, without the conversions git applies
 * when it adds one.
 * @param {RepoGuard} repo
 * @param {string[]} rels
 * @param {{store?: boolean}} [opts] store the blobs in the repository too
 * @returns {Map<string, string>}
 */
function rawBlobIds(repo, rels, { store = false } = {}) {
  /** @type {Map<string, string>} */
  const ids = new Map();
  const write = store ? ['-w'] : [];
  // Git reads one path per line and unquotes one that starts with a quote.
  const byLine = rels.filter((rel) => !/^"|[\r\n]/.test(rel));
  if (byLine.length > 0) {
    const out = gitOk(repo.root, ['hash-object', ...write, '--no-filters', '--stdin-paths'], {
      repo, timeout: GIT_TIMEOUT_MS, input: `${byLine.join('\n')}\n`,
    }).split('\n');
    byLine.forEach((rel, i) => ids.set(rel, out[i]));
  }
  for (const rel of rels) {
    if (ids.has(rel)) continue;
    const input = fs.readFileSync(path.join(repo.root, rel));
    ids.set(rel, gitOk(repo.root, ['hash-object', ...write, '--stdin'], { repo, timeout: GIT_TIMEOUT_MS, input }).trim());
  }
  return ids;
}

/**
 * Files and repositories in the snapshot tree. Files a sparse checkout
 * leaves out are not among them.
 * @param {RepoGuard} repo
 * @param {string} workTree
 * @returns {{blobs: {path: string, oid: string}[], repositories: WorkTreeRecord['repositories']}}
 */
function snapshotEntries(repo, workTree) {
  const skipped = new Set(repo.skipped);
  /** @type {{path: string, oid: string}[]} */
  const blobs = [];
  /** @type {WorkTreeRecord['repositories']} */
  const repositories = [];
  for (const rec of gitOk(repo.root, ['ls-tree', '-r', '-z', workTree], { repo, timeout: GIT_TIMEOUT_MS }).split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab === -1) continue;
    const rel = rec.slice(tab + 1);
    const [mode, , oid] = rec.slice(0, tab).split(' ');
    if (mode === GITLINK_MODE) repositories.push({ path: rel, head: submoduleHead(path.join(repo.root, rel)) });
    else if (!skipped.has(rel)) blobs.push({ path: rel, oid });
  }
  return { blobs, repositories };
}

/**
 * Note the exact content of the files that differ from HEAD, which no commit
 * of the person's holds, and store it where git's conversions change it.
 * @param {RepoGuard} repo
 * @param {string} head
 * @param {string} workTree
 * @param {FileRecord[]} files
 */
function recordUncommittedContent(repo, head, workTree, files) {
  const { added, modified } = changedBetween(repo.root, `${head}^{tree}`, workTree, { repo });
  const differs = new Set([...added, ...modified]);
  const uncommitted = files.filter((file) => file.kind === 'file' && differs.has(file.path));
  const ids = rawBlobIds(repo, uncommitted.map((file) => file.path));
  for (const file of uncommitted) file.rawOid = ids.get(file.path) ?? null;
  const converted = uncommitted.filter((file) => file.rawOid !== file.oid && file.size <= MAX_RAW_BYTES);
  const stored = rawBlobIds(repo, converted.map((file) => file.path), { store: true });
  for (const file of converted) file.rawStored = stored.get(file.path) === file.rawOid;
}

/**
 * @param {RepoGuard} repo
 * @param {string} head
 * @param {string} workTree
 * @returns {WorkTreeRecord}
 */
function recordWorkTree(repo, head, workTree) {
  const { blobs, repositories } = snapshotEntries(repo, workTree);
  const { files, unchecked } = recordFiles(repo.root, blobs);
  recordUncommittedContent(repo, head, workTree, files);
  const filePaths = files.map((file) => file.path);
  const directories = repositories.map((repository) => repository.path);
  const listed = ignoredPaths(repo);
  const ignored = listed && recordIgnoredEntries(repo.root, listed, { tracked: new Set(filePaths) });
  const indexFile = path.join(repo.gitDir, 'index');
  const indexStat = lstatOrNull(indexFile);
  return {
    files,
    repositories,
    links: linkedDirectories(repo.root, filePaths, directories),
    names: differentlyCasedNames(repo.root, [...filePaths, ...directories]),
    ignored: ignored && ignored.entries,
    unchecked: [...unchecked, ...(ignored?.unchecked ?? [])],
    index: indexStat && { content: fs.readFileSync(indexFile), mode: indexStat.mode & 0o777, mtimeMs: indexStat.mtimeMs },
    operation: openOperationIn(repo.gitDir),
  };
}

/**
 * Record the repository state so it can be restored later. No ref, index or
 * file changes. Without `rollback` only the snapshot commit is made, which is
 * enough for a diff.
 * @param {string} cwd
 * @param {{rollback?: boolean}} [opts]
 * @returns {Snapshot}
 */
export function createSnapshot(cwd, { rollback = true } = {}) {
  const guard = captureRepoGuard(cwd);
  if (!guard) throw new Error('not inside a git work tree');
  const takenAt = fileSystemTime(guard.gitDir);
  const state = /** @type {import('./git-ops.mjs').RepoState} */ (repoState(cwd, { repo: guard }));
  // Fails while the index has conflicts, which no snapshot can hold.
  gitOk(guard.root, ['write-tree'], { repo: guard });
  const workTree = workTreeTree(guard.root, state.head, { repo: guard });
  /** @type {string|null} */
  let commit = null;
  let dirty = !state.clean;
  if (state.head) {
    commit = gitOk(guard.root, [
      '-c', 'user.name=claude-agy', '-c', 'user.email=claude-agy@localhost',
      'commit-tree', workTree, '-p', state.head, '-m', 'claude-agy task snapshot',
    ], { repo: guard }).trim();
    // Status does not show an edit in a file marked --assume-unchanged.
    dirty ||= workTree !== gitOk(guard.root, ['rev-parse', '--verify', `${state.head}^{tree}`], { repo: guard }).trim();
  }
  return {
    root: guard.root,
    head: state.head,
    branch: state.branch,
    workTree,
    commit,
    dirty,
    guard,
    takenAt,
    record: rollback && state.head ? recordWorkTree(guard, state.head, workTree) : null,
  };
}

/**
 * Put the work tree, index, branch and HEAD back to a snapshot, without
 * letting git delete a file on the way: HEAD moves first, the snapshot's
 * files are written over the ones the task touched, and then the untracked
 * files the task created are removed. The index file comes back as it was.
 * Files git ignores stay as the task left them. Refuses when the guard finds
 * a changed git configuration.
 *
 * `performed` tells whether the rollback ran. `ok` is false when a path is
 * not as it was or could not be checked, and `unrestored` lists those paths.
 * @param {Snapshot} snap
 * @returns {{ok: boolean, performed: boolean, steps: string[], error: string|null, unrestored?: LeftoverFile[], changed?: string[]}}
 */
export function restoreSnapshot(snap) {
  /** @type {string[]} */
  const steps = [];
  const { guard: repo, record } = snap;
  const run = (/** @type {string[]} */ args) => {
    gitOk(snap.root, args, { repo, timeout: GIT_TIMEOUT_MS });
    steps.push(`git ${args.join(' ')}`);
  };
  try {
    if (!snap.head) throw new Error('the repository had no commit when the snapshot was taken');
    if (!record) throw new Error('the snapshot was taken for a diff only');
    if (record.operation) throw new Error(`a ${record.operation} was open when the snapshot was taken`);
    assertRepoUnchanged(repo);
    const current = git(snap.root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { repo });
    const currentBranch = current.status === 0 ? current.stdout.trim() : null;
    if (snap.branch && currentBranch !== snap.branch) run(['symbolic-ref', 'HEAD', `refs/heads/${snap.branch}`]);
    else if (!snap.branch) run(['update-ref', '--no-deref', 'HEAD', snap.head]);
    run(['reset', '--mixed', '--quiet', snap.head]);
    /** @type {LeftoverFile[]} */
    let unrestored;
    try {
      unrestored = restoreFiles(snap, record, steps);
    } finally {
      putIndexBack(repo.gitDir, record.index);
      steps.push('put the index file back');
    }
    const operation = openOperationIn(repo.gitDir);
    if (operation) unrestored.push({ path: '.git', reason: `a ${operation} the task started is still open` });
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
 * Write the snapshot's files over the ones the task touched, remove what it
 * created and list every path that is not as it was.
 * @param {Snapshot} snap
 * @param {WorkTreeRecord} record
 * @param {string[]} steps
 * @returns {LeftoverFile[]}
 */
function restoreFiles(snap, record, steps) {
  const { root, guard: repo } = snap;
  const files = record.files.map((file) => file.path);
  const directories = record.repositories.map((repository) => repository.path);
  return withPrivateIndex((extraEnv) => {
    /** @type {GitOptions} */
    const opts = { repo, extraEnv, timeout: GIT_TIMEOUT_MS };
    gitOk(root, ['read-tree', snap.workTree], opts);
    if (repo.skipped?.length) {
      gitOk(root, ['update-index', '-z', '--force-remove', '--stdin'], { ...opts, input: `${repo.skipped.join('\0')}\0` });
    }
    const { blocked, left } = clearTheWay(root, { files, directories, linkedBefore: record.links, since: snap.takenAt });
    const reachable = [...files, ...directories].filter((rel) => mayWrite(rel, blocked));
    const names = new Map([...record.names].filter(([rel]) => mayWrite(rel, blocked)));
    restoreNameCase(root, reachable, names);
    const writable = record.files.filter((file) => mayWrite(file.path, blocked));
    const touched = writable.filter((file) => !isUntouched(root, file));
    const failure = writeFilesBack(repo, touched, record.links, opts);
    if (touched.length > 0) steps.push(`write ${touched.length} file(s) back from the snapshot`);
    for (const rel of directories) {
      if (mayWrite(rel, blocked) && !lstatOrNull(path.join(root, rel))) fs.mkdirSync(path.join(root, rel), { recursive: true });
    }
    left.push(...restoreNameCase(root, reachable, names));

    const untracked = gitOk(root, ['ls-files', '-z', '--others', '--exclude-standard'], opts).split('\0').filter(Boolean);
    left.push(...settleUntrackedFiles(snap, record, untracked, steps));

    const wrong = wrongFiles(repo, writable, record.links);
    if (failure) {
      for (const [file, reason] of unwrittenFiles(repo, touched, opts)) if (!wrong.has(file)) wrong.set(file, reason);
    }
    for (const [file, reason] of wrong) {
      left.push({ path: file.path, reason: failure ? `${reason} (${failure})` : reason });
    }
    for (const { path: rel, head } of record.repositories) {
      if (!mayWrite(rel, blocked)) continue;
      const now = submoduleHead(path.join(root, rel));
      if (now === head) continue;
      left.push({ path: rel, reason: now === null ? 'the git repository in it is gone' : 'the git repository in it is at another commit than before the task' });
    }
    return [...left, ...record.unchecked];
  });
}

/**
 * Check files out of the private index. Where git's conversions give other
 * bytes than the file had (an LF file under core.autocrlf), the exact bytes
 * are written from the blob that holds them.
 * @param {RepoGuard} repo
 * @param {FileRecord[]} files
 * @param {Map<string, string|null>} links links that were there before the task
 * @param {GitOptions} opts options that select the private index
 * @returns {string|null} git's message when it failed
 */
function writeFilesBack(repo, files, links, opts) {
  if (files.length === 0) return null;
  const res = git(repo.root, ['checkout-index', '--force', '--quiet', '-z', '--stdin'], {
    ...opts, input: `${files.map((file) => file.path).join('\0')}\0`,
  });
  for (const file of files) if (!isBehindNewLink(repo.root, file.path, links)) restoreMode(repo.root, file);
  for (const [file] of wrongFiles(repo, files, links)) {
    const oid = file.rawStored && file.rawOid ? file.rawOid : file.oid;
    if (file.kind !== 'file' || file.size > MAX_RAW_BYTES) continue;
    const blob = git(repo.root, ['cat-file', 'blob', oid], { ...opts, encoding: 'latin1' });
    const bytes = Buffer.from(blob.stdout, 'latin1');
    if (blob.status !== 0 || bytes.length !== file.size || isBehindNewLink(repo.root, file.path, links)) continue;
    // The comparison after the rollback reports a file this cannot write.
    if (replaceFile(repo.root, file.path, bytes)) restoreMode(repo.root, file);
  }
  return res.status === 0 ? null : res.stderr.trim().split('\n')[0] || res.error?.message || `git exit ${res.status}`;
}

/**
 * Recorded files that are not as they were, with the reason. Files that
 * differed from HEAD are compared by content.
 * @param {RepoGuard} repo
 * @param {FileRecord[]} files
 * @param {Map<string, string|null>} links links that were there before the task
 * @returns {Map<FileRecord, string>}
 */
function wrongFiles(repo, files, links) {
  /** @type {Map<FileRecord, string>} */
  const wrong = new Map();
  const linked = new Set([...linkedDirectories(repo.root, files.map((file) => file.path)).keys()].filter((dir) => !links.has(dir)));
  /** @type {FileRecord[]} */
  const toHash = [];
  for (const file of files) {
    const reason = mayWrite(file.path, linked) ? fileDifference(repo.root, file) : 'behind a link the task created';
    if (reason) wrong.set(file, reason);
    else if (file.rawOid) toHash.push(file);
  }
  /** @type {Map<string, string>} */
  let ids;
  try {
    ids = rawBlobIds(repo, toHash.map((file) => file.path));
  } catch (err) {
    for (const file of toHash) wrong.set(file, `not checked: ${err?.message || err}`);
    return wrong;
  }
  for (const file of toHash) if (ids.get(file.path) !== file.rawOid) wrong.set(file, 'its content differs from before the task');
  return wrong;
}

/**
 * Files git did not write back, found by content: a change that keeps a
 * file's size shows in nothing else. Only needed after git reported a
 * failure, since it reads every file in the tree.
 * @param {RepoGuard} repo
 * @param {FileRecord[]} files
 * @param {GitOptions} opts options that select the private index
 * @returns {Map<FileRecord, string>}
 */
function unwrittenFiles(repo, files, opts) {
  const committed = files.filter((file) => !file.rawOid);
  git(repo.root, ['update-index', '-q', '--refresh'], opts);
  const res = git(repo.root, ['diff-files', '--name-only', '-z', '--ignore-submodules'], opts);
  if (res.status !== 0) return new Map(committed.map((file) => [file, 'not checked: git could not compare it']));
  const differs = new Set(res.stdout.split('\0'));
  return new Map(committed.filter((file) => differs.has(file.path)).map((file) => [file, 'its content differs from before the task']));
}

/**
 * Remove the untracked files the task created, and list the ones it cannot
 * tell apart and the ignored files that changed.
 * @param {Snapshot} snap
 * @param {WorkTreeRecord} record
 * @param {string[]} untracked files that are not in the snapshot tree
 * @param {string[]} steps
 * @returns {LeftoverFile[]}
 */
function settleUntrackedFiles(snap, { ignored }, untracked, steps) {
  if (!ignored) {
    return [
      { path: '.', reason: 'not checked: the files git ignores could not be listed before the task' },
      ...untracked.map((rel) => ({ path: rel, reason: 'left in place: the files git ignored before the task are not known' })),
    ];
  }
  const { removed, left } = removeCreatedFiles(snap.root, untracked, { ignored, since: snap.takenAt });
  if (removed > 0) steps.push(`remove ${removed} file(s) the task created`);
  return [...left, ...changedIgnoredEntries(snap.root, ignored)];
}

/**
 * @param {LeftoverFile[]} unrestored
 * @returns {string}
 */
function describeUnrestored(unrestored) {
  const shown = unrestored.slice(0, MAX_NAMED_FILES).map(({ path: rel, reason }) => `${rel} (${reason})`).join('; ');
  const more = unrestored.length > MAX_NAMED_FILES ? `; and ${unrestored.length - MAX_NAMED_FILES} more` : '';
  return `${unrestored.length} path(s) are not as they were before the task, or could not be checked: ${shown}${more}`;
}
