// Protected configuration files that a contained run created.
//
// A configuration file that exists before the run is mounted read-only. One
// that does not exist cannot be covered: a bind mount needs a mount point,
// and bubblewrap would leave that point on the host as an empty file, which
// the CLI would then read as broken JSON or TOML. So the run may create the
// file, and the wrapper moves it out of the CLI's load path afterwards: the
// entry is renamed next to where it was, with a suffix no CLI loads, and made
// owner-only. Nothing is deleted, and the file is never opened, read or
// copied; only its type is looked at.
//
// If a directory above the file became a link during the run (the plan
// refuses one that was a link before), the file the CLI would load lies
// wherever that link points, so the link itself is moved aside instead.
//
// The check cannot tell who created the file. One that another process wrote
// at that path while the contained run was going (the person, an uncontained
// run of the same CLI, or the CLI itself on its first start) is moved aside
// too and reported the same way; renaming it back restores it. Two contained
// runs that finish together may both find the file; whichever renames it
// first reports it, and the other finds it gone and reports nothing.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const QUARANTINE_MARKER = '.agy-quarantined-';

/**
 * @typedef {object} QuarantineFs
 * @property {(p: string) => 'file' | 'dir' | 'link' | 'other' | null} kind  Type of the entry, links not followed; null when absent.
 * @property {(from: string, to: string) => void} rename
 * @property {(p: string, mode: number) => void} chmod
 */

/** @type {QuarantineFs} */
export const HOST_QUARANTINE_FS = Object.freeze({
  kind: (/** @type {string} */ p) => {
    let st;
    try { st = fs.lstatSync(p); } catch { return null; }
    if (st.isSymbolicLink()) return 'link';
    if (st.isDirectory()) return 'dir';
    return st.isFile() ? 'file' : 'other';
  },
  rename: (/** @type {string} */ from, /** @type {string} */ to) => fs.renameSync(from, to),
  chmod: (/** @type {string} */ p, /** @type {number} */ mode) => fs.chmodSync(p, mode),
});

/**
 * @typedef {object} QuarantineResult
 * @property {{ path: string, moved_to: string }[]} quarantined
 * @property {{ path: string, error: string }[]} failed   Created files that are still in place.
 */

/**
 * @param {Date} now
 */
function stamp(now) {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

/**
 * The entry to move for a watched file that exists: the first directory
 * between the state directory and the file that is now a link, or the file.
 *
 * @param {string} file
 * @param {string} stateDir
 * @param {QuarantineFs} fsApi
 */
function entryToMove(file, stateDir, fsApi) {
  const parts = path.posix.relative(stateDir, file).split('/');
  for (let i = 1; i < parts.length; i += 1) {
    const dir = path.posix.join(stateDir, ...parts.slice(0, i));
    if (fsApi.kind(dir) === 'link') return dir;
  }
  return file;
}

/**
 * Moves aside every protected file the plan watched (missing before the
 * run) that exists now.
 *
 * @param {{ watchedFiles: readonly string[], stateMounts: readonly { dest: string }[] } | null} plan
 * @param {{ fsApi?: QuarantineFs, now?: Date, randomHex?: () => string }} [opts]
 * @returns {QuarantineResult}
 */
export function quarantineCreatedConfig(plan, { fsApi = HOST_QUARANTINE_FS, now = new Date(), randomHex = () => crypto.randomBytes(6).toString('hex') } = {}) {
  /** @type {QuarantineResult} */
  const result = { quarantined: [], failed: [] };
  if (!plan) return result;
  const moved = new Set();
  for (const file of plan.watchedFiles) {
    const owner = plan.stateMounts.find((m) => file.startsWith(`${m.dest}/`));
    if (!owner || fsApi.kind(file) === null) continue;
    const entry = entryToMove(file, owner.dest, fsApi);
    if (moved.has(entry)) continue;
    let target = `${entry}${QUARANTINE_MARKER}${stamp(now)}-${randomHex()}`;
    while (fsApi.kind(target) !== null) target = `${entry}${QUARANTINE_MARKER}${stamp(now)}-${randomHex()}`;
    const kind = fsApi.kind(entry);
    try {
      fsApi.rename(entry, target);
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
      if (code !== 'ENOENT') result.failed.push({ path: file, error: code || String(err?.message || err) });
      continue;
    }
    moved.add(entry);
    result.quarantined.push({ path: entry, moved_to: target });
    // chmod follows links, so a moved link keeps its mode.
    if (kind === 'file' || kind === 'dir') {
      try { fsApi.chmod(target, kind === 'dir' ? 0o700 : 0o600); } catch {}
    }
  }
  return result;
}

/**
 * Warnings for configuration a contained run created.
 * @param {QuarantineResult} quarantine
 * @returns {string[]}
 */
export function quarantineWarnings(quarantine) {
  const out = [];
  if (quarantine.quarantined.length > 0) {
    const moves = quarantine.quarantined.map((q) => `${q.path} -> ${q.moved_to}`).join(', ');
    out.push(`QUARANTINED CONFIGURATION: the contained run created configuration that a later run of the CLI, or git on the host, would load; it was moved aside unread (${moves}). Inspect it before renaming it back.`);
  }
  if (quarantine.failed.length > 0) {
    const failed = quarantine.failed.map((f) => `${f.path} (${f.error})`).join(', ');
    out.push(`UNPROTECTED CONFIGURATION CREATED: the contained run created ${failed}, which could not be moved aside and which a later uncontained run of the CLI, or git on the host, loads. Inspect or remove it before running either.`);
  }
  return out;
}
