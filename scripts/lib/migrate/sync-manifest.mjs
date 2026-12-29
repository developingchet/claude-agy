/**
 * Validation of the manifest's file records before `--sync` plans with them.
 *
 * The manifest is editable by anything with write access to the AGY profile,
 * so its records are checked for shape before use: every file record needs a
 * safe path and a SHA-256 hash, a path may be recorded once (identical
 * duplicates are merged), and no path may be both created and overwritten.
 * Anything else makes the manifest invalid, and sync refuses it rather than
 * stopping partway through an apply. A record the manifest key does not vouch
 * for (marked `unverified` by loadManifest) is indexed as untrusted.
 */

import path from 'node:path';

import { normalizePathForCompare } from './fs-utils.mjs';
import { isDangerousRecordPath } from './path-guard.mjs';

const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * @typedef {{ path: string, sha256: string, kind: 'created' | 'modified', trusted: boolean, action?: string, category?: string }} TrackedFile
 * @typedef {{ ok: true, tracked: Map<string, TrackedFile>, created: TrackedFile[], modified: TrackedFile[] }
 *   | { ok: false, error: string }} ManifestIndex
 */

function indexList(records, kind, index, listName) {
  const list = [];
  for (const rec of records) {
    if (!rec || typeof rec.path !== 'string' || isDangerousRecordPath(rec.path)) {
      return `${listName} holds a record without a usable path`;
    }
    if (!SHA256_RE.test(String(rec.sha256 || ''))) {
      return `${listName} records ${rec.path} without a valid SHA-256 hash`;
    }
    const key = normalizePathForCompare(rec.path);
    const existing = index.get(key);
    if (existing) {
      if (existing.kind !== kind) return `${rec.path} is recorded as both created and overwritten`;
      if (existing.sha256 !== rec.sha256) return `${listName} records ${rec.path} twice with different hashes`;
      if (rec.unverified === true) existing.trusted = false;
      continue;
    }
    /** @type {TrackedFile} */
    const entry = { path: path.resolve(rec.path), sha256: rec.sha256, kind, trusted: rec.unverified !== true };
    if (typeof rec.action === 'string') entry.action = rec.action;
    if (typeof rec.category === 'string') entry.category = rec.category;
    index.set(key, entry);
    list.push(entry);
  }
  return list;
}

/**
 * @param {Record<string, any>} manifest
 * @param {string} manifestPath
 * @returns {ManifestIndex}
 */
export function indexManifestFiles(manifest, manifestPath) {
  /** @type {Map<string, TrackedFile>} */
  const tracked = new Map();
  const created = indexList(manifest.created_files, 'created', tracked, 'created_files');
  const modified = typeof created === 'string' ? created : indexList(manifest.modified_files, 'modified', tracked, 'modified_files');
  const problem = typeof created === 'string' ? created : (typeof modified === 'string' ? modified : null);
  if (problem !== null || typeof created === 'string' || typeof modified === 'string') {
    return {
      ok: false,
      error: `The manifest at ${manifestPath} is invalid: ${problem}. --sync does not plan against it; inspect it with --status, and run --uninstall or a normal migration.`,
    };
  }
  return { ok: true, tracked, created, modified };
}
