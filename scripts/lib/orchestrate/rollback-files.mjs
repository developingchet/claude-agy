// File bookkeeping for a task's rollback: which files git ignored when the
// snapshot was taken, and which files the task created. Git has no copy of an
// ignored file, so a rollback leaves those alone and reports the ones the
// task deleted or changed.

import fs from 'node:fs';
import path from 'node:path';

const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';

/**
 * @typedef {object} IgnoredEntry
 * @property {string} path relative to the work tree root, with forward slashes
 * @property {boolean} directory a directory ignored as a whole
 * @property {number} size
 * @property {number} mtimeMs
 *
 * @typedef {{path: string, reason: string}} LeftoverFile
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
function lstatOrNull(file) {
  try { return fs.lstatSync(file); } catch { return null; }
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
 * Current time on the clock of the file system that holds `dir`, which can
 * differ from this machine's on a network or virtual drive.
 * @param {string} dir
 * @returns {number}
 */
export function fileSystemTime(dir) {
  const probe = path.join(dir, `claude-agy-clock-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(probe, '', { flag: 'wx' });
    return bornMs(fs.lstatSync(probe));
  } catch {
    return Date.now();
  } finally {
    try { fs.rmSync(probe, { force: true }); } catch {}
  }
}

/**
 * State of the paths git ignores. A directory ignored as a whole
 * (node_modules/) stays one entry, so its files are neither listed nor read.
 * @param {string} root
 * @param {string[]} relPaths paths as `git status --ignored=matching` prints them
 * @returns {IgnoredEntry[]}
 */
export function recordIgnoredEntries(root, relPaths) {
  /** @type {IgnoredEntry[]} */
  const out = [];
  for (const rel of relPaths) {
    const st = lstatOrNull(path.join(root, rel));
    if (st) out.push({ path: rel, directory: st.isDirectory(), size: st.size, mtimeMs: st.mtimeMs });
  }
  return out;
}

/**
 * Recorded ignored paths that are gone or no longer the same. Changes inside
 * a directory ignored as a whole are not looked for.
 * @param {string} root
 * @param {IgnoredEntry[]} entries
 * @returns {LeftoverFile[]}
 */
export function changedIgnoredEntries(root, entries) {
  /** @type {LeftoverFile[]} */
  const out = [];
  for (const entry of entries) {
    const st = lstatOrNull(path.join(root, entry.path));
    if (!st) out.push({ path: entry.path, reason: 'ignored by git and deleted during the task' });
    else if (!entry.directory && (st.size !== entry.size || st.mtimeMs !== entry.mtimeMs)) {
      out.push({ path: entry.path, reason: 'ignored by git and changed during the task' });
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
    if (!st) continue;
    if (bornMs(st) < since) {
      left.push({ path: rel, reason: 'older than the task, so it was moved here from somewhere else' });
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
