// File bookkeeping for a task's rollback. The snapshot tree holds what git
// stores; this module records how the work tree itself looked (file stats,
// links, the case of names, the files git ignores), prepares it for git to
// write the snapshot's files back, removes what the task created and names
// every path that is not as it was. Git has no copy of an ignored file, so a
// rollback leaves those alone and reports the ones the task changed.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';
const POSIX_MODES = process.platform !== 'win32';

// How many files inside directories ignored as a whole are compared, and how
// many of them are named per directory.
export const IGNORED_LIMITS = Object.freeze({
  filesPerDirectory: 50000,
  files: 200000,
  namedPerDirectory: 20,
});

export const UNREADABLE_NAME = 'not checked: its name cannot be read as UTF-8';

/**
 * @typedef {object} IgnoredEntry
 * @property {string} path relative to the work tree root, with forward slashes
 * @property {boolean} directory a directory ignored as a whole
 * @property {number} size
 * @property {number} mtimeMs
 * @property {IgnoredFile[]|null} [files] files inside the directory, null when there are too many to compare
 *
 * @typedef {{path: string, size: number, mtimeMs: number}} IgnoredFile
 *
 * @typedef {object} FileRecord
 * @property {string} path
 * @property {string} oid blob in the snapshot tree
 * @property {'file'|'link'|'directory'|'other'} kind
 * @property {number} size
 * @property {number} mtimeMs
 * @property {number} ctimeMs
 * @property {number} mode permission bits
 * @property {string|null} target where a link points
 * @property {string|null} rawOid blob with the exact bytes, known for files that differ from HEAD
 * @property {boolean} rawStored whether the repository holds that blob
 *
 * @typedef {{path: string, reason: string}} LeftoverFile
 * @typedef {{content: Buffer, mode: number, mtimeMs: number}} IndexCopy
 */

/**
 * @param {string} rel
 * @returns {string}
 */
function pathKey(rel) {
  const key = rel.replace(/\/+$/, '');
  return CASE_INSENSITIVE ? key.toLowerCase() : key;
}

/**
 * @param {string} file
 * @returns {fs.Stats|null}
 */
export function lstatOrNull(file) {
  try { return fs.lstatSync(file); } catch { return null; }
}

/**
 * @param {string} link
 * @returns {string|null}
 */
function linkTarget(link) {
  try { return fs.readlinkSync(link).replace(/\\/g, '/').replace(/\/+$/, ''); } catch { return null; }
}

/**
 * When a file came into being. File systems without a creation time report
 * none; the modification time stands in for it.
 * @param {fs.Stats} st
 * @returns {number}
 */
function bornMs(st) {
  return st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
}

/**
 * Whether a path git printed holds bytes that are not UTF-8. The replacement
 * character stands for them, so the file cannot be opened by that name.
 * @param {string} rel
 * @returns {boolean}
 */
function hasUnreadableName(rel) {
  return rel.includes('\uFFFD');
}

/**
 * Create a file with an unpredictable name in a directory a task may write
 * to. It fails when the name exists, so a link planted there is not followed.
 * @param {string} dir
 * @param {string} name
 * @param {number} [mode]
 * @returns {{path: string, fd: number}}
 */
export function createPrivateFile(dir, name, mode = 0o600) {
  const file = path.join(dir, `${name}.claude-agy-${crypto.randomBytes(12).toString('hex')}`);
  return { path: file, fd: fs.openSync(file, 'wx', mode) };
}

/**
 * Write a file anew at a path of the work tree. A link that stands there is
 * removed, not followed.
 * @param {string} root
 * @param {string} rel
 * @param {Buffer} bytes
 * @returns {boolean} false when it could not be written
 */
export function replaceFile(root, rel, bytes) {
  const full = path.join(root, rel);
  try {
    fs.rmSync(full, { force: true });
    fs.writeFileSync(full, bytes, { flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Current time on the clock of the file system that holds `dir`, which can
 * differ from this machine's on a network or virtual drive.
 * @param {string} dir
 * @returns {number}
 */
export function fileSystemTime(dir) {
  let probe;
  try {
    probe = createPrivateFile(dir, 'clock');
    return bornMs(fs.fstatSync(probe.fd));
  } catch {
    return Date.now();
  } finally {
    if (probe) {
      try { fs.closeSync(probe.fd); } catch {}
      try { fs.rmSync(probe.path, { force: true }); } catch {}
    }
  }
}

/**
 * Every directory above the given files, and the given directories with the
 * ones above them, parents before children.
 * @param {string[]} files
 * @param {string[]} [directories]
 * @returns {string[]}
 */
function parentDirectories(files, directories = []) {
  /** @type {Set<string>} */
  const dirs = new Set();
  for (const rel of [...files, ...directories.map((dir) => `${dir}/`)]) {
    for (let at = rel.lastIndexOf('/'); at > 0; at = rel.lastIndexOf('/', at - 1)) {
      const dir = rel.slice(0, at);
      if (dirs.has(dir)) break;
      dirs.add(dir);
    }
  }
  return [...dirs].sort((a, b) => a.length - b.length);
}

/**
 * @param {string} rel
 * @param {Set<string>} dirs
 * @returns {boolean}
 */
function isBelow(rel, dirs) {
  if (dirs.size === 0) return false;
  for (let at = rel.lastIndexOf('/'); at > 0; at = rel.lastIndexOf('/', at - 1)) {
    if (dirs.has(rel.slice(0, at))) return true;
  }
  return false;
}

/**
 * @param {fs.Stats} st
 * @returns {FileRecord['kind']}
 */
function kindOf(st) {
  if (st.isSymbolicLink()) return 'link';
  if (st.isFile()) return 'file';
  return st.isDirectory() ? 'directory' : 'other';
}

/**
 * How the files of the snapshot tree look in the work tree.
 * @param {string} root
 * @param {{path: string, oid: string}[]} entries
 * @returns {{files: FileRecord[], unchecked: LeftoverFile[]}}
 */
export function recordFiles(root, entries) {
  /** @type {FileRecord[]} */
  const files = [];
  /** @type {LeftoverFile[]} */
  const unchecked = [];
  for (const { path: rel, oid } of entries) {
    const full = path.join(root, rel);
    const st = lstatOrNull(full);
    if (!st) {
      unchecked.push({ path: rel, reason: hasUnreadableName(rel) ? UNREADABLE_NAME : 'not checked: it could not be read before the task' });
      continue;
    }
    const kind = kindOf(st);
    files.push({
      path: rel,
      oid,
      kind,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      mode: st.mode & 0o777,
      target: kind === 'link' ? linkTarget(full) : null,
      rawOid: null,
      rawStored: false,
    });
  }
  return { files, unchecked };
}

/**
 * Whether nothing has written to a recorded file. The change time moves with
 * every write, also one that puts the modification time back.
 * @param {string} root
 * @param {FileRecord} file
 * @returns {boolean}
 */
export function isUntouched(root, file) {
  const st = lstatOrNull(path.join(root, file.path));
  return st !== null && kindOf(st) === file.kind && st.size === file.size
    && st.mtimeMs === file.mtimeMs && st.ctimeMs === file.ctimeMs && (st.mode & 0o777) === file.mode;
}

/**
 * What tells a file from its record, or null when they agree. Contents are
 * compared by size here; the caller compares hashes where it has them.
 * @param {string} root
 * @param {FileRecord} file
 * @returns {string|null}
 */
export function fileDifference(root, file) {
  const full = path.join(root, file.path);
  const st = lstatOrNull(full);
  if (!st) return 'missing after the rollback';
  if (kindOf(st) !== file.kind) return `not a ${file.kind} any more`;
  if (file.kind === 'link') return linkTarget(full) === file.target ? null : 'a link that points somewhere else';
  if (file.kind === 'file' && st.size !== file.size) return 'its content differs from before the task';
  if (POSIX_MODES && file.kind === 'file' && (st.mode & 0o777) !== file.mode) return 'its permissions differ from before the task';
  return null;
}

/**
 * Give a rewritten file its recorded permissions. Git restores only the
 * execute bit.
 * @param {string} root
 * @param {FileRecord} file
 */
export function restoreMode(root, file) {
  if (!POSIX_MODES || file.kind !== 'file') return;
  const full = path.join(root, file.path);
  const st = lstatOrNull(full);
  if (!st?.isFile() || (st.mode & 0o777) === file.mode) return;
  try { fs.chmodSync(full, file.mode); } catch {}
}

/**
 * Links that stand above the given files or in place of the given
 * directories, with their targets. Git for Windows follows a junction as if
 * it were a directory.
 * @param {string} root
 * @param {string[]} files
 * @param {string[]} [directories]
 * @returns {Map<string, string|null>}
 */
export function linkedDirectories(root, files, directories = []) {
  /** @type {Map<string, string|null>} */
  const links = new Map();
  for (const dir of parentDirectories(files, directories)) {
    const full = path.join(root, dir);
    if (lstatOrNull(full)?.isSymbolicLink()) links.set(dir, linkTarget(full));
  }
  return links;
}

/**
 * @param {string} root
 * @param {string} rel
 * @param {Map<string, string|null>} linkedBefore links that were there before the task
 * @returns {boolean}
 */
export function isBehindNewLink(root, rel, linkedBefore) {
  return [...linkedDirectories(root, [rel])].some(([dir, target]) => linkedBefore.get(dir) !== target);
}

/**
 * Whether a directory holds anything older than the snapshot. Links are not
 * followed, and what cannot be read counts as older.
 * @param {string} dir
 * @param {number} since
 * @returns {boolean}
 */
function holdsOlderFiles(dir, since) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return true; }
  return entries.some((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return holdsOlderFiles(full, since);
    const st = lstatOrNull(full);
    return !st || bornMs(st) < since;
  });
}

/**
 * Clear what the task left in the way of the snapshot's files, so git
 * neither writes through a link into another folder nor deletes files that
 * were moved there. Only the link itself is removed, never what is behind it.
 * @param {string} root
 * @param {{files: string[], directories?: string[], linkedBefore: Map<string, string|null>, since: number}} record
 *   files of the snapshot, and directories in it that hold a repository of their own
 * @returns {{blocked: Set<string>, left: LeftoverFile[]}} paths git must not write to or below, and what to report
 */
export function clearTheWay(root, { files, directories = [], linkedBefore, since }) {
  /** @type {Set<string>} */
  const blocked = new Set();
  /** @type {LeftoverFile[]} */
  const left = [];
  const block = (/** @type {string} */ rel, /** @type {string} */ reason) => {
    blocked.add(rel);
    left.push({ path: rel, reason });
  };
  for (const dir of parentDirectories(files, directories)) {
    if (isBelow(dir, blocked)) continue;
    const full = path.join(root, dir);
    const st = lstatOrNull(full);
    if (st?.isSymbolicLink()) {
      if (linkedBefore.has(dir) && linkTarget(full) === linkedBefore.get(dir)) continue;
      try {
        fs.unlinkSync(full);
      } catch (err) {
        block(dir, `a link stands in place of this directory and could not be removed: ${err?.code || err?.message || err}`);
        continue;
      }
    } else if (st && !st.isDirectory() && bornMs(st) < since) {
      block(dir, 'a file older than the task was moved over this directory');
      continue;
    }
    if (linkedBefore.has(dir)) left.push({ path: dir, reason: 'a link the task removed or replaced' });
  }
  for (const rel of files) {
    if (isBelow(rel, blocked)) continue;
    const full = path.join(root, rel);
    if (lstatOrNull(full)?.isDirectory() && holdsOlderFiles(full, since)) {
      block(rel, 'a directory with files older than the task stands in its place');
    }
  }
  return { blocked, left };
}

/**
 * Whether git may write a path: nothing blocked is above it or in its place.
 * @param {string} rel
 * @param {Set<string>} blocked
 * @returns {boolean}
 */
export function mayWrite(rel, blocked) {
  return !blocked.has(rel) && !isBelow(rel, blocked);
}

/**
 * Names on disk that differ from the given paths only by case. A file system
 * that ignores case finds a file by either name, so only the directory
 * listing tells them apart.
 * @param {string} root
 * @param {string[]} paths
 * @returns {Map<string, string>} path to the name on disk
 */
export function differentlyCasedNames(root, paths) {
  /** @type {Map<string, string>} */
  const found = new Map();
  /** @type {Map<string, Set<string>|null>} */
  const listings = new Map();
  const namesIn = (/** @type {string} */ dir) => {
    let names = listings.get(dir);
    if (names === undefined) {
      try { names = new Set(fs.readdirSync(path.join(root, dir))); } catch { names = null; }
      listings.set(dir, names);
    }
    return names;
  };
  for (const rel of [...parentDirectories(paths), ...paths.map((p) => p.replace(/\/+$/, ''))]) {
    const at = rel.lastIndexOf('/');
    const name = rel.slice(at + 1);
    const names = namesIn(at === -1 ? '' : rel.slice(0, at));
    if (!names || names.has(name) || !lstatOrNull(path.join(root, rel))) continue;
    const other = [...names].filter((n) => n.toLowerCase() === name.toLowerCase());
    if (other.length === 1) found.set(rel, other[0]);
  }
  return found;
}

/**
 * Undo renames that changed only the case of a name.
 * @param {string} root
 * @param {string[]} paths
 * @param {Map<string, string>} before what differentlyCasedNames gave for the snapshot
 * @returns {LeftoverFile[]} names that could not be put back
 */
export function restoreNameCase(root, paths, before) {
  /** @type {LeftoverFile[]} */
  const left = [];
  const now = differentlyCasedNames(root, paths);
  const renamed = [...new Set([...before.keys(), ...now.keys()])].sort((a, b) => a.length - b.length);
  for (const rel of renamed) {
    const listed = path.posix.basename(rel);
    const was = before.get(rel) ?? listed;
    const is = now.get(rel) ?? listed;
    if (was === is || !lstatOrNull(path.join(root, rel))) continue;
    const dir = path.join(root, path.posix.dirname(rel));
    try {
      fs.renameSync(path.join(dir, is), path.join(dir, was));
    } catch (err) {
      left.push({ path: rel, reason: `renamed to ${is} during the task and could not be renamed back: ${err?.code || err?.message || err}` });
    }
  }
  return left;
}

/**
 * Files inside a directory, or null when there are more than `limit`. Links
 * are listed and not followed.
 * @param {string} root
 * @param {string} dir relative, without a trailing slash
 * @param {number} limit
 * @param {Set<string>} tracked paths the snapshot tree holds, which git restores
 * @param {LeftoverFile[]} unchecked receives what cannot be read
 * @returns {IgnoredFile[]|null}
 */
function filesInside(root, dir, limit, tracked, unchecked) {
  /** @type {IgnoredFile[]} */
  const files = [];
  const pending = [dir];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    let entries;
    try {
      entries = fs.readdirSync(path.join(root, next), { withFileTypes: true });
    } catch (err) {
      unchecked.push({ path: `${next}/`, reason: `not checked: the directory could not be read (${err?.code || err?.message || err})` });
      continue;
    }
    for (const entry of entries) {
      const rel = `${next}/${entry.name}`;
      if (entry.isDirectory()) {
        pending.push(rel);
        continue;
      }
      if (tracked.has(rel)) continue;
      const st = lstatOrNull(path.join(root, rel));
      if (st) files.push({ path: rel, size: st.size, mtimeMs: st.mtimeMs });
      else if (hasUnreadableName(rel)) unchecked.push({ path: rel, reason: UNREADABLE_NAME });
      if (files.length > limit) return null;
    }
  }
  return files;
}

/**
 * State of the paths git ignores. A directory ignored as a whole
 * (node_modules/) is one entry with a listing of its files, up to a limit.
 * @param {string} root
 * @param {string[]} relPaths paths as `git status --ignored=matching` prints them
 * @param {{tracked?: Set<string>, limits?: {filesPerDirectory: number, files: number}}} [opts]
 * @returns {{entries: IgnoredEntry[], unchecked: LeftoverFile[]}}
 */
export function recordIgnoredEntries(root, relPaths, { tracked = new Set(), limits = IGNORED_LIMITS } = {}) {
  /** @type {IgnoredEntry[]} */
  const entries = [];
  /** @type {LeftoverFile[]} */
  const unchecked = [];
  let budget = limits.files;
  for (const rel of relPaths) {
    const st = lstatOrNull(path.join(root, rel.replace(/\/+$/, '')));
    if (!st) {
      if (hasUnreadableName(rel)) unchecked.push({ path: rel, reason: UNREADABLE_NAME });
      continue;
    }
    /** @type {IgnoredEntry} */
    const entry = { path: rel, directory: st.isDirectory(), size: st.size, mtimeMs: st.mtimeMs };
    if (entry.directory) {
      const limit = Math.min(limits.filesPerDirectory, budget);
      entry.files = filesInside(root, rel.replace(/\/+$/, ''), limit, tracked, unchecked);
      budget -= entry.files?.length ?? 0;
    }
    entries.push(entry);
  }
  return { entries, unchecked };
}

/**
 * Recorded ignored paths that are gone or no longer the same, files inside a
 * directory ignored as a whole included. A directory with too many files to
 * compare is named as such. Files the task added are not looked for.
 * @param {string} root
 * @param {IgnoredEntry[]} entries
 * @returns {LeftoverFile[]}
 */
export function changedIgnoredEntries(root, entries) {
  const DELETED = 'ignored by git and deleted during the task';
  const CHANGED = 'ignored by git and changed during the task';
  /** @type {LeftoverFile[]} */
  const out = [];
  for (const entry of entries) {
    const st = lstatOrNull(path.join(root, entry.path.replace(/\/+$/, '')));
    if (!st) {
      out.push({ path: entry.path, reason: DELETED });
    } else if (!entry.directory) {
      if (st.size !== entry.size || st.mtimeMs !== entry.mtimeMs) out.push({ path: entry.path, reason: CHANGED });
    } else if (!st.isDirectory()) {
      out.push({ path: entry.path, reason: CHANGED });
    } else if (!entry.files) {
      out.push({ path: entry.path, reason: 'ignored by git and not checked: it holds too many files to compare' });
    } else {
      let more = 0;
      let named = 0;
      for (const file of entry.files) {
        const now = lstatOrNull(path.join(root, file.path));
        if (now && now.size === file.size && now.mtimeMs === file.mtimeMs) continue;
        if (named < IGNORED_LIMITS.namedPerDirectory) {
          out.push({ path: file.path, reason: now ? CHANGED : DELETED });
          named += 1;
        } else {
          more += 1;
        }
      }
      if (more > 0) out.push({ path: entry.path, reason: `ignored by git, with ${more} more file(s) deleted or changed during the task` });
    }
  }
  return out;
}

/**
 * The first link on the way to `rel`, or `rel` itself when no parent
 * directory is one. Git for Windows lists files behind a junction as if they
 * were in the work tree.
 * @param {string} root
 * @param {string} rel
 * @returns {string}
 */
function firstLinkOrSelf(root, rel) {
  const parts = rel.split('/');
  for (let i = 1; i < parts.length; i += 1) {
    const prefix = parts.slice(0, i).join('/');
    if (lstatOrNull(path.join(root, prefix))?.isSymbolicLink()) return prefix;
  }
  return rel;
}

/**
 * Remove untracked files the task created, and the directories that leaves
 * empty. A path that was ignored at snapshot time stays, and so does a file
 * older than the snapshot: the task moved it here from a place git ignores.
 * @param {string} root
 * @param {string[]} untracked paths as `git ls-files --others` prints them
 * @param {{ignored: IgnoredEntry[], since: number}} record
 * @returns {{removed: number, left: LeftoverFile[]}}
 */
export function removeCreatedFiles(root, untracked, { ignored, since }) {
  const known = new Set(ignored.map((entry) => pathKey(entry.path)));
  const wasIgnored = (/** @type {string} */ rel) => {
    const parts = pathKey(rel).split('/');
    return parts.some((_, i) => known.has(parts.slice(0, i + 1).join('/')));
  };
  /** @type {LeftoverFile[]} */
  const left = [];
  /** @type {Set<string>} */
  const parents = new Set();
  let removed = 0;
  const targets = new Set(untracked.filter((rel) => !wasIgnored(rel)).map((rel) => firstLinkOrSelf(root, rel)));
  for (const rel of targets) {
    if (rel.endsWith('/')) {
      left.push({ path: rel, reason: 'a git repository created during the task' });
      continue;
    }
    const full = path.join(root, rel);
    const st = lstatOrNull(full);
    if (!st) {
      if (hasUnreadableName(rel)) left.push({ path: rel, reason: 'left in place: its name cannot be read as UTF-8' });
      continue;
    }
    if (bornMs(st) < since) {
      left.push({
        path: rel,
        reason: st.isSymbolicLink()
          ? 'a link older than the task, with files behind it that were not there before'
          : 'older than the task, so it was moved here from somewhere else',
      });
      continue;
    }
    try {
      fs.unlinkSync(full);
      removed += 1;
    } catch (err) {
      left.push({ path: rel, reason: `could not be removed: ${err?.code || err?.message || err}` });
      continue;
    }
    const parts = rel.split('/');
    for (let i = parts.length - 1; i > 0; i -= 1) parents.add(parts.slice(0, i).join('/'));
  }
  for (const rel of [...parents].sort((a, b) => b.length - a.length)) {
    const full = path.join(root, rel);
    const st = lstatOrNull(full);
    if (!st?.isDirectory() || wasIgnored(rel) || bornMs(st) < since) continue;
    try { fs.rmdirSync(full); } catch {}
  }
  return { removed, left };
}

/**
 * The index keeps what a tree cannot: which files a sparse checkout skips,
 * --assume-unchanged and --skip-worktree marks, and what was staged. Its old
 * modification time stays, because git compares it with the files' to tell
 * which entries it has to read again. The task could write to the git
 * directory, so the copy goes to a new file, never through a link, and the
 * rename replaces whatever stands at the index's name.
 * @param {string} gitDir
 * @param {IndexCopy|null} index
 */
export function putIndexBack(gitDir, index) {
  const file = path.join(gitDir, 'index');
  if (!index) {
    fs.rmSync(file, { force: true });
    return;
  }
  const { path: tmp, fd } = createPrivateFile(gitDir, 'index', index.mode);
  try {
    try {
      fs.writeFileSync(fd, index.content);
      const seconds = Math.floor(index.mtimeMs / 1000);
      fs.futimesSync(fd, seconds, seconds);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}
