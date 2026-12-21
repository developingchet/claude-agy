/**
 * Backup listing and the read-only --status report.
 */

import fs from 'node:fs';
import path from 'node:path';

import { isDirectory, normalizePathForCompare } from './fs-utils.mjs';
import { countUnverifiedRecords, loadManifest, manifestIntegrity, manifestTrustProblem, signedBackupHash } from './manifest.mjs';
import { isInsideRoot, resolveRuntimePaths } from './path-guard.mjs';

const BACKUP_ID_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Backups from the manifest first, then backup directories found on disk that
 * the manifest does not list. Each file carries `signed_sha256`, the hash the
 * signed manifest vouches for, or null; `source` says where the record came
 * from.
 * @param {import('./manifest.mjs').ManifestPaths & { backupsRoot: string }} paths
 */
export function listBackupRecords(paths) {
  const records = [];
  const seen = new Set();
  /**
   * @param {Record<string, any>} record
   * @param {'manifest' | 'index'} source
   * @param {(file: Record<string, any>) => string | null} signedHash
   */
  const add = (record, source, signedHash) => {
    if (!record || typeof record !== 'object' || !record.backup_dir) return;
    const resolved = path.resolve(record.backup_dir);
    if (!isInsideRoot(path.resolve(paths.backupsRoot), resolved)) return;
    const key = normalizePathForCompare(resolved);
    if (seen.has(key)) return;
    seen.add(key);
    records.push({
      timestamp: record.timestamp || record.created_at || null,
      backup_dir: resolved,
      id: path.basename(resolved),
      roots: Array.isArray(record.roots) ? record.roots.filter((r) => typeof r === 'string') : [],
      source,
      files: Array.isArray(record.files)
        ? record.files
          .filter((f) => f && typeof f.original === 'string' && typeof f.backup === 'string')
          .map((f) => ({ ...f, signed_sha256: signedHash(f) }))
        : [],
    });
  };

  const manifest = loadManifest(paths);
  for (const record of manifest.backups) {
    if (record && typeof record === 'object') add(record, 'manifest', (file) => signedBackupHash(manifest, record, file));
  }

  if (isDirectory(paths.backupsRoot)) {
    for (const entry of fs.readdirSync(paths.backupsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(paths.backupsRoot, entry.name);
      try {
        const index = JSON.parse(fs.readFileSync(path.join(dir, 'backup-index.json'), 'utf8'));
        add({ ...index, backup_dir: dir, id: entry.name }, 'index', () => null);
      } catch {
        // A backup directory without a readable index cannot be restored.
      }
    }
  }

  return records.sort((a, b) => String(b.timestamp || b.id).localeCompare(String(a.timestamp || a.id)));
}

export function findBackupRecord(records, rawId) {
  const id = String(rawId || '').trim();
  if (!id || !BACKUP_ID_RE.test(id)) return { record: null, matches: [] };
  const matches = records.filter((record) => (
    record.id === id
    || record.timestamp === id
    || record.id.startsWith(id)
    || String(record.timestamp || '').startsWith(id)
  ));
  return { record: matches.length === 1 ? matches[0] : null, matches };
}

export function buildStatusReport(options = {}) {
  const paths = resolveRuntimePaths(options);
  const manifest = loadManifest(paths);
  const backups = listBackupRecords(paths);
  const integrity = manifestIntegrity(manifest);
  const unverifiedRecords = countUnverifiedRecords(manifest);
  const trustProblem = manifestTrustProblem(manifest, paths.manifestPath);
  const summaryLines = [
    `Migration status (${paths.manifestPath})`,
    `Manifest integrity: ${integrity.status}${integrity.reason ? ` (${integrity.reason})` : ''}${unverifiedRecords > 0 ? `, ${unverifiedRecords} unverified file record(s)` : ''}`,
    `Apply state: ${manifest.apply_state || 'never applied'}`,
    `Last plan ID: ${manifest.last_plan_id || 'none'}`,
    `Created files: ${manifest.created_files.length}`,
    `Modified files: ${manifest.modified_files.length}`,
    `JSON entries: ${manifest.modified_json_entries.length}`,
    `Permission rules: ${manifest.modified_permission_rules.length}`,
    `Appended lines: ${manifest.appended_lines.length}`,
    `Workspace MCP servers: ${manifest.workspace_mcp_servers.length}`,
    `Backups: ${backups.length}`,
  ];
  for (const backup of backups) {
    const when = backup.timestamp || backup.id;
    summaryLines.push(`- ${backup.id} (${when}, ${backup.files.length} file(s))`);
  }
  return {
    ok: true,
    mode: 'status',
    manifest_path: paths.manifestPath,
    manifest_key_path: paths.manifestKeyPath,
    manifest_integrity: integrity.status,
    manifest_integrity_reason: integrity.reason,
    unverified_records: unverifiedRecords,
    compatibility_warnings: trustProblem
      ? [{
        category: 'manifest_integrity',
        target: paths.manifestPath,
        message: `${trustProblem}. --sync treats those recorded hashes as untrusted, and --uninstall and --restore warn before acting on them; the next applied migration or sync signs the manifest again.`,
      }]
      : [],
    manifest: {
      version: manifest.version,
      created_at: manifest.created_at,
      updated_at: manifest.updated_at,
      last_plan_id: manifest.last_plan_id,
      apply_state: manifest.apply_state,
      created_files: manifest.created_files.length,
      modified_files: manifest.modified_files.length,
      created_dirs: manifest.created_dirs.length,
      modified_json_entries: manifest.modified_json_entries.length,
      modified_permission_rules: manifest.modified_permission_rules.length,
      appended_lines: manifest.appended_lines.length,
      workspace_mcp_servers: manifest.workspace_mcp_servers.length,
      backups: manifest.backups.length,
    },
    backups: backups.map((backup) => ({
      id: backup.id,
      timestamp: backup.timestamp,
      backup_dir: backup.backup_dir,
      file_count: backup.files.length,
    })),
    summary: summaryLines.join('\n'),
  };
}
