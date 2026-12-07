/**
 * The migration manifest (what was created or modified) and pre-write backup snapshots.
 * Both live in the state directory, outside plugins/.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  atomicWriteFileSync,
  formatBackupStamp,
  isRegularFile,
  normalizePathForCompare,
  readJsonSafe,
  sha256Hex,
} from './fs-utils.mjs';
import { canonicalAbsolutePath } from './path-guard.mjs';

export function loadManifest(manifestPath) {
  if (!isRegularFile(manifestPath)) {
    return {
      version: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      last_plan_id: null,
      apply_state: null,
      created_files: [],
      modified_files: [],
      created_dirs: [],
      modified_json_entries: [],
      modified_permission_rules: [],
      appended_lines: [],
      backups: [],
      migration_options: null,
      migration_options_mixed: false,
    };
  }
  const parsed = readJsonSafe(manifestPath);
  if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object') {
    throw new Error(`Existing manifest is unreadable (${manifestPath}): ${parsed.error || 'invalid JSON'}`);
  }
  return {
    version: 1,
    created_at: parsed.data.created_at || new Date().toISOString(),
    updated_at: parsed.data.updated_at || new Date().toISOString(),
    last_plan_id: parsed.data.last_plan_id || null,
    apply_state: typeof parsed.data.apply_state === 'string' ? parsed.data.apply_state : null,
    created_files: Array.isArray(parsed.data.created_files) ? parsed.data.created_files : [],
    modified_files: Array.isArray(parsed.data.modified_files) ? parsed.data.modified_files : [],
    created_dirs: Array.isArray(parsed.data.created_dirs) ? parsed.data.created_dirs : [],
    modified_json_entries: Array.isArray(parsed.data.modified_json_entries) ? parsed.data.modified_json_entries : [],
    modified_permission_rules: Array.isArray(parsed.data.modified_permission_rules)
      ? parsed.data.modified_permission_rules
      : [],
    appended_lines: Array.isArray(parsed.data.appended_lines) ? parsed.data.appended_lines : [],
    backups: Array.isArray(parsed.data.backups) ? parsed.data.backups : [],
    // The scope flags of the last apply, which --sync reuses. Older manifests
    // do not have them.
    migration_options: parsed.data.migration_options && typeof parsed.data.migration_options === 'object'
      ? parsed.data.migration_options
      : null,
    migration_options_mixed: parsed.data.migration_options_mixed === true,
  };
}

export function saveManifest(manifestPath, manifest) {
  manifest.updated_at = new Date().toISOString();
  atomicWriteFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
}

export function ensureDirTracked(dirPath, manifest, manifestPath) {
  const resolved = path.resolve(dirPath);
  if (fs.existsSync(resolved)) return;

  // Walk upward to record every newly created directory in order
  const toCreate = [];
  let cursor = resolved;
  while (!fs.existsSync(cursor)) {
    toCreate.push(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  toCreate.reverse();

  const existingNorms = new Set(manifest.created_dirs.map(normalizePathForCompare));
  for (const d of toCreate) {
    fs.mkdirSync(d, { recursive: true });
    const norm = normalizePathForCompare(d);
    if (!existingNorms.has(norm)) {
      manifest.created_dirs.push(d);
      existingNorms.add(norm);
    }
  }
  saveManifest(manifestPath, manifest);
}

export function createBackupSnapshot(backupsRoot, targetPaths, roots = []) {
  const existingTargets = [];
  const seen = new Set();
  for (const p of targetPaths) {
    const resolved = path.resolve(p);
    const norm = normalizePathForCompare(resolved);
    if (seen.has(norm)) continue;
    seen.add(norm);
    if (isRegularFile(resolved)) {
      existingTargets.push(resolved);
    }
  }

  if (existingTargets.length === 0) {
    return null;
  }

  // The destination roots this backup may be restored into are recorded with
  // it as canonical paths, so a later symlink swap is detectable instead of
  // silently moving the restore target.
  const recordedRoots = [...new Set(roots.filter(Boolean).map((root) => canonicalAbsolutePath(root)))];

  const stamp = formatBackupStamp();
  const backupDir = path.join(backupsRoot, stamp);
  const filesDir = path.join(backupDir, 'files');
  fs.mkdirSync(filesDir, { recursive: true });

  const backedUpFiles = [];
  for (let idx = 0; idx < existingTargets.length; idx += 1) {
    const original = existingTargets[idx];
    const safeBase = path.basename(original).replace(/[^A-Za-z0-9._-]/g, '_');
    const hashPrefix = sha256Hex(original).slice(0, 8);
    const backupFile = path.join(filesDir, `${String(idx).padStart(3, '0')}-${hashPrefix}-${safeBase}`);
    fs.copyFileSync(original, backupFile);
    /** @type {number | null} */
    let originalMode = null;
    if (process.platform !== 'win32') {
      try { originalMode = fs.statSync(original).mode & 0o777; } catch {}
      try { fs.chmodSync(backupFile, 0o600); } catch {}
    }
    backedUpFiles.push({ original, backup: backupFile, mode: originalMode });
  }

  atomicWriteFileSync(
    path.join(backupDir, 'backup-index.json'),
    `${JSON.stringify({ created_at: new Date().toISOString(), roots: recordedRoots, files: backedUpFiles }, null, 2)}\n`,
    { mode: 0o600 }
  );

  return {
    timestamp: new Date().toISOString(),
    backup_dir: backupDir,
    roots: recordedRoots,
    files: backedUpFiles,
  };
}

export function recordCreatedFile(manifest, filePath, hash) {
  const resolved = path.resolve(filePath);
  const norm = normalizePathForCompare(resolved);
  const existing = manifest.created_files.find((f) => normalizePathForCompare(f.path) === norm);
  if (existing) {
    existing.sha256 = hash;
  } else {
    manifest.created_files.push({ path: resolved, sha256: hash });
  }
}

export function recordModifiedFile(manifest, filePath, hash, action = 'overwritten') {
  if (!Array.isArray(manifest.modified_files)) {
    manifest.modified_files = [];
  }
  const resolved = path.resolve(filePath);
  const norm = normalizePathForCompare(resolved);
  const existing = manifest.modified_files.find((f) => normalizePathForCompare(f.path) === norm);
  if (existing) {
    existing.sha256 = hash;
    existing.action = action;
  } else {
    manifest.modified_files.push({ path: resolved, sha256: hash, action });
  }
}
