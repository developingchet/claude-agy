/**
 * The migration manifest (what was created or modified) and pre-write backup snapshots.
 * Both live in the state directory, outside plugins/.
 *
 * Every manifest write carries an HMAC-SHA256 keyed outside the AGY profile
 * (manifest-key.mjs), and every read verifies it. A manifest whose MAC is
 * missing or wrong is still loaded, but its created_files and modified_files
 * records are marked `unverified`, and the mark is signed with them on the
 * next write. Only a later write of the same file, or a sync that finds the
 * file already holding the new conversion, clears it. --sync does not trust
 * the recorded hash of a marked record.
 *
 * Each backup entry records the SHA-256 of every file it copied. Backup
 * entries of an unverified manifest are marked the same way and never lose
 * the mark, so --restore and --uninstall copy a backup only when its hash
 * comes from a signed, unmarked entry and still matches.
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
import {
  MANIFEST_MAC_ALGORITHM,
  computeManifestMac,
  ensureManifestKey,
  readManifestKey,
  verifyManifestMac,
} from './manifest-key.mjs';
import { canonicalAbsolutePath } from './path-guard.mjs';

/**
 * @typedef {{ status: 'verified' | 'unverified' | 'absent', reason: 'missing_mac' | 'missing_key' | 'mac_mismatch' | null }} ManifestIntegrity
 * @typedef {{ manifestPath: string, manifestKeyPath: string, homeDir: string, geminiConfigDir: string, stateDir: string }} ManifestPaths
 */

/** @type {WeakMap<object, { paths: ManifestPaths, key: Buffer | null, integrity: ManifestIntegrity }>} */
const manifestContext = new WeakMap();

function emptyManifest() {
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
    workspace_mcp_servers: [],
    backups: [],
    migration_options: null,
    migration_options_mixed: false,
    sync_selection: null,
  };
}

function markUnverified(records) {
  return records.map((rec) => (rec && typeof rec === 'object' && !Array.isArray(rec) ? { ...rec, unverified: true } : rec));
}

/**
 * Load the manifest and verify its MAC. The key is read, and an unsafe key
 * file refused, even when there is no manifest yet, so an apply stops before
 * its first write; the key itself is created by the first manifest write.
 * @param {ManifestPaths} paths
 */
export function loadManifest(paths) {
  const { manifestPath } = paths;
  const key = readManifestKey(paths);
  if (!isRegularFile(manifestPath)) {
    const fresh = emptyManifest();
    manifestContext.set(fresh, { paths, key, integrity: { status: 'absent', reason: null } });
    return fresh;
  }
  const parsed = readJsonSafe(manifestPath);
  if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object') {
    throw new Error(`Existing manifest is unreadable (${manifestPath}): ${parsed.error || 'invalid JSON'}`);
  }
  const integrity = /** @type {ManifestIntegrity} */ (verifyManifestMac(key, parsed.data));
  const fileRecords = (list) => {
    const records = Array.isArray(list) ? list : [];
    return integrity.status === 'verified' ? records : markUnverified(records);
  };
  const manifest = {
    version: 1,
    created_at: parsed.data.created_at || new Date().toISOString(),
    updated_at: parsed.data.updated_at || new Date().toISOString(),
    last_plan_id: parsed.data.last_plan_id || null,
    apply_state: typeof parsed.data.apply_state === 'string' ? parsed.data.apply_state : null,
    created_files: fileRecords(parsed.data.created_files),
    modified_files: fileRecords(parsed.data.modified_files),
    created_dirs: Array.isArray(parsed.data.created_dirs) ? parsed.data.created_dirs : [],
    modified_json_entries: Array.isArray(parsed.data.modified_json_entries) ? parsed.data.modified_json_entries : [],
    modified_permission_rules: Array.isArray(parsed.data.modified_permission_rules)
      ? parsed.data.modified_permission_rules
      : [],
    appended_lines: Array.isArray(parsed.data.appended_lines) ? parsed.data.appended_lines : [],
    // Servers written into repositories' .agents/mcp_config.json, by file, name
    // and hash (workspace-mcp.mjs).
    workspace_mcp_servers: fileRecords(parsed.data.workspace_mcp_servers),
    backups: fileRecords(parsed.data.backups),
    // The scope flags of the last apply, which --sync reuses. Older manifests
    // do not have them.
    migration_options: parsed.data.migration_options && typeof parsed.data.migration_options === 'object'
      ? parsed.data.migration_options
      : null,
    migration_options_mixed: parsed.data.migration_options_mixed === true,
    // The asset groups the last --sync managed, or null for every group in
    // the migration's recorded scope.
    sync_selection: Array.isArray(parsed.data.sync_selection)
      ? parsed.data.sync_selection.filter((group) => typeof group === 'string')
      : null,
  };
  manifestContext.set(manifest, { paths, key, integrity });
  return manifest;
}

/**
 * Whether the manifest's MAC verified when it was loaded: `absent` when there
 * was no manifest, `unverified` (with a reason) when the MAC was missing, made
 * with another key or did not match.
 * @param {object} manifest  a manifest returned by loadManifest
 * @returns {ManifestIntegrity}
 */
export function manifestIntegrity(manifest) {
  const context = manifestContext.get(manifest);
  if (!context) throw new Error('The manifest was not loaded with loadManifest');
  return context.integrity;
}

/**
 * File records whose hash the manifest key does not vouch for.
 * @param {Record<string, any>} manifest
 */
export function countUnverifiedRecords(manifest) {
  return [...manifest.created_files, ...manifest.modified_files].filter((rec) => rec && rec.unverified === true).length;
}

const UNVERIFIED_REASONS = Object.freeze({
  missing_mac: 'carries no MAC (written by an older version, or edited)',
  missing_key: 'carries a MAC, but the manifest key is missing',
  mac_mismatch: 'does not match its MAC (edited after migration wrote it, or signed with another key)',
});

/**
 * Why the manifest's file records are not all vouched for by the manifest
 * key, or null when they are.
 * @param {Record<string, any>} manifest  a manifest returned by loadManifest
 * @param {string} manifestPath
 */
export function manifestTrustProblem(manifest, manifestPath) {
  const integrity = manifestIntegrity(manifest);
  if (integrity.status === 'unverified') {
    return `The manifest at ${manifestPath} ${UNVERIFIED_REASONS[integrity.reason || 'missing_mac']}`;
  }
  const unverified = countUnverifiedRecords(manifest);
  return unverified > 0
    ? `${unverified} file record(s) in ${manifestPath} come from a manifest that could not be verified`
    : null;
}

const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * The SHA-256 a signed manifest vouches for one backed-up file, or null when
 * the manifest did not verify, the backup entry is marked unverified, or the
 * entry records no hash (backups taken before hashes were recorded).
 * @param {Record<string, any>} manifest  a manifest returned by loadManifest
 * @param {Record<string, any>} snapshot  one of manifest.backups
 * @param {Record<string, any>} file  one of snapshot.files
 * @returns {string | null}
 */
export function signedBackupHash(manifest, snapshot, file) {
  if (manifestIntegrity(manifest).status !== 'verified') return null;
  if (!snapshot || snapshot.unverified === true || !file) return null;
  return SHA256_RE.test(String(file.sha256 || '')) ? file.sha256 : null;
}

/**
 * Sign and write the manifest, creating the key on the first write.
 * @param {string} manifestPath
 * @param {Record<string, any>} manifest  a manifest returned by loadManifest
 */
export function saveManifest(manifestPath, manifest) {
  const context = manifestContext.get(manifest);
  if (!context) throw new Error('The manifest was not loaded with loadManifest');
  if (!context.key) context.key = ensureManifestKey(context.paths);
  manifest.updated_at = new Date().toISOString();
  // Sign exactly what a later read parses back.
  const { integrity: _unused, ...body } = manifest;
  // Serialize the growing body once. Preserve JSON's treatment of omitted fields
  // and sign the exact value a reader will recover, as in earlier manifests.
  const json = JSON.stringify(body, null, 2);
  const integrity = { algorithm: MANIFEST_MAC_ALGORITHM, mac: computeManifestMac(context.key, JSON.parse(json)) };
  const suffix = JSON.stringify({ integrity }, null, 2).slice(1);
  atomicWriteFileSync(manifestPath, `${json.slice(0, -2)},${suffix}\n`, { mode: 0o600 });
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
    // The hash of what the backup holds, which the signed manifest keeps so a
    // backup changed later is never restored.
    const backupHash = sha256Hex(fs.readFileSync(backupFile));
    backedUpFiles.push({ original, backup: backupFile, mode: originalMode, sha256: backupHash });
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

/**
 * @param {Record<string, any>} manifest
 * @param {string} filePath
 * @param {string} hash
 * @param {Map<string, any> | null} [index]
 * @param {string | null} [category]
 */
export function recordCreatedFile(manifest, filePath, hash, index = null, category = null) {
  const resolved = path.resolve(filePath);
  const norm = normalizePathForCompare(resolved);
  const existing = index ? index.get(norm) : manifest.created_files.find((f) => normalizePathForCompare(f.path) === norm);
  if (existing) {
    existing.sha256 = hash;
    delete existing.unverified;
    if (category) existing.category = category;
  } else {
    const record = { path: resolved, sha256: hash };
    if (category) record.category = category;
    manifest.created_files.push(record);
    index?.set(norm, record);
  }
}

/**
 * Record a file's hash again and clear its unverified mark, keeping whether it
 * is a created or an overwritten file.
 * @param {Record<string, any>} manifest
 * @param {string} filePath
 * @param {string} hash
 */
export function reverifyRecord(manifest, filePath, hash) {
  const norm = normalizePathForCompare(path.resolve(filePath));
  for (const rec of [...manifest.created_files, ...manifest.modified_files]) {
    if (!rec || typeof rec.path !== 'string' || normalizePathForCompare(rec.path) !== norm) continue;
    rec.sha256 = hash;
    delete rec.unverified;
  }
}

/**
 * @param {Record<string, any>} manifest
 * @param {string} filePath
 * @param {string} hash
 * @param {string} [action]
 * @param {Map<string, any> | null} [index]
 * @param {string | null} [category]
 */
export function recordModifiedFile(manifest, filePath, hash, action = 'overwritten', index = null, category = null) {
  if (!Array.isArray(manifest.modified_files)) {
    manifest.modified_files = [];
  }
  const resolved = path.resolve(filePath);
  const norm = normalizePathForCompare(resolved);
  const existing = index ? index.get(norm) : manifest.modified_files.find((f) => normalizePathForCompare(f.path) === norm);
  if (existing) {
    existing.sha256 = hash;
    existing.action = action;
    delete existing.unverified;
    if (category) existing.category = category;
  } else {
    const record = { path: resolved, sha256: hash, action };
    if (category) record.category = category;
    manifest.modified_files.push(record);
    index?.set(norm, record);
  }
}
