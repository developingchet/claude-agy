/**
 * Builds the surgical uninstall plan from the migration manifest.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  computePlanId,
  deepEqual,
  isRegularFile,
  normalizePathForCompare,
  readJsonSafe,
  sha256Hex,
} from './fs-utils.mjs';
import { isRepositoryRoot, linkBelowRoot, unsafeDestinationReason } from './destination-guard.mjs';
import { isHookConfigPath } from './hooks.mjs';
import { countUnverifiedRecords, loadManifest, manifestIntegrity, manifestTrustProblem, signedBackupHash } from './manifest.mjs';
import {
  canonicalAbsolutePath,
  isDangerousRecordPath,
  isInsideRoot,
  resolveContainedRealpath,
  resolveRuntimePaths,
} from './path-guard.mjs';
import { isServerRecord, isWorkspaceMcpConfig, workspaceServerHash } from './workspace-mcp.mjs';

const SHA256_RE = /^[0-9a-f]{64}$/;
// A server added by hand between two migrations is part of the file's last
// recorded hash, so that hash does not make every server migration's.
const UNTOLD_SERVERS = 'more than one migration wrote to it, and the manifest does not say which MCP servers they added';

// The manifest is editable by anything that can write the AGY profile, so each
// record's path must be a migration destination before uninstall acts on it.
function recordRefusal(rawPath, paths) {
  if (isDangerousRecordPath(rawPath)) return 'the manifest records an unsafe path';
  return unsafeDestinationReason(path.resolve(rawPath), paths);
}

function sameFile(a, b) {
  return normalizePathForCompare(a) === normalizePathForCompare(b);
}

// Directories uninstall may remove when empty: below the AGY configuration,
// the AGY settings directory, or a repository's .agents/ directory.
function isCleanupDir(dir, paths) {
  const abs = path.resolve(dir);
  const configDir = path.resolve(paths.geminiConfigDir);
  /** @type {string | null} */
  let root = null;
  if (isInsideRoot(configDir, abs) && !sameFile(configDir, abs)) root = configDir;
  else if (sameFile(abs, path.dirname(paths.geminiCliSettingsPath))) root = path.dirname(abs);
  else {
    const parts = abs.split(path.sep);
    const agentsIndex = parts.indexOf('.agents');
    if (agentsIndex > 0) {
      const repo = parts.slice(0, agentsIndex).join(path.sep);
      if (repo && !repo.endsWith(':') && isRepositoryRoot(repo, paths.homeDir)) root = repo;
    }
  }
  return Boolean(root) && !linkBelowRoot(/** @type {string} */ (root), abs);
}

// The earliest recorded backup of a file, with the hash the signed manifest
// vouches for (null when it vouches for none).
function findRecordedBackup(manifest, target, paths) {
  const none = { entry: null, path: null, sha256: null, mode: null, expected: null };
  /** @type {{ snapshot: any, file: any } | null} */
  let found = null;
  for (const snapshot of manifest.backups) {
    const files = snapshot && Array.isArray(snapshot.files) ? snapshot.files : [];
    // A retired copy belongs to a migration that was uninstalled since.
    const file = files.find((candidate) => candidate && candidate.retired !== true
      && typeof candidate.original === 'string' && sameFile(candidate.original, target));
    if (file) {
      found = { snapshot, file };
      break;
    }
  }
  if (!found || typeof found.file.backup !== 'string') return none;
  const entry = found.file;
  const expected = signedBackupHash(manifest, found.snapshot, entry);
  // A backup must really lie inside the backup directory; a record cannot
  // point uninstall at an arbitrary file to copy from.
  const real = resolveContainedRealpath(canonicalAbsolutePath(paths.backupsRoot), path.resolve(entry.backup));
  if (!real || !isRegularFile(real)) return { ...none, entry, expected };
  const mode = Number.isInteger(entry.mode) ? entry.mode & 0o777 : null;
  return { entry, path: real, sha256: sha256Hex(fs.readFileSync(real)), mode, expected };
}

function nothingToUninstall(paths, integrity) {
  return {
    paths,
    has_manifest: false,
    already_uninstalled: integrity !== 'absent',
    manifest_integrity: integrity,
    unverified_records: 0,
    plan_id: computePlanId({ mode: 'uninstall', has_manifest: false }),
    operations: {
      files_to_remove: [],
      skipped_modified_files: [],
      skipped_json_files: [],
      already_missing_files: [],
      refused_records: [],
      restore_files: [],
      json_entry_removals: [],
      permission_rule_removals: [],
      agents_line_removals: [],
      mcp_server_removals: [],
      dirs_to_cleanup: [],
    },
    planned_changes: [],
    compatibility_warnings: [],
  };
}

// An uninstall that left nothing behind keeps the manifest for its backups.
function recordsOnlyBackups(manifest) {
  return manifest.apply_state === 'uninstalled' && [
    manifest.created_files,
    manifest.modified_files,
    manifest.modified_json_entries,
    manifest.modified_permission_rules,
    manifest.appended_lines,
    manifest.workspace_mcp_servers,
  ].every((records) => records.length === 0);
}

/**
 * Plan the removal of the servers migration wrote into repositories'
 * .agents/mcp_config.json. A server that no longer has its recorded hash was
 * edited and stays, as does every server migration did not write. One that
 * neither a record nor the file's original explains is named: a migration
 * that kept no record of its servers may have written it.
 */
function planMcpServerRemovals(manifest, paths, { refuse, skipModified, skipUnparsed, reportUnrecorded }) {
  const groups = new Map();
  for (const rec of manifest.workspace_mcp_servers) {
    if (!isServerRecord(rec)) continue;
    const refusal = isWorkspaceMcpConfig(rec.file)
      ? recordRefusal(rec.file, paths)
      : 'it is not a repository .agents/mcp_config.json';
    if (refusal) {
      refuse(path.resolve(rec.file), refusal);
      continue;
    }
    const key = normalizePathForCompare(rec.file);
    if (!groups.has(key)) groups.set(key, { file: path.resolve(rec.file), records: [] });
    groups.get(key).records.push(rec);
  }

  const removals = [];
  for (const { file, records } of groups.values()) {
    if (!isRegularFile(file)) continue;
    const raw = fs.readFileSync(file);
    const parsed = readJsonSafe(file);
    const servers = parsed.ok && parsed.data && typeof parsed.data === 'object' ? parsed.data.mcpServers : null;
    if (!parsed.ok) {
      skipUnparsed(file, parsed.error);
      continue;
    }
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) continue;
    const present = records.filter((rec) => Object.prototype.hasOwnProperty.call(servers, rec.name));
    const removed = present.filter((rec) => workspaceServerHash(servers[rec.name]) === rec.sha256);
    const edited = present.filter((rec) => !removed.includes(rec));
    if (edited.length > 0) {
      skipModified(file, sha256Hex(raw), `MCP server(s) ${edited.map((rec) => rec.name).join(', ')} were edited after migration; preserving them.`);
    }
    const createdByMigration = manifest.created_files.some((rec) => rec && typeof rec.path === 'string' && sameFile(rec.path, file));
    const explained = new Set([
      ...present.map((rec) => rec.name),
      ...(createdByMigration ? [] : originalServerNames(manifest, file, paths)),
    ]);
    const unrecorded = Object.keys(servers).filter((name) => !explained.has(name)).sort();
    if (unrecorded.length > 0) reportUnrecorded(file, unrecorded);
    if (removed.length === 0) continue;

    const names = new Set(removed.map((rec) => rec.name));
    const next = {
      ...parsed.data,
      mcpServers: Object.fromEntries(Object.entries(servers).filter(([name]) => !names.has(name))),
    };
    const deleteFile = createdByMigration && Object.keys(next).length === 1 && Object.keys(next.mcpServers).length === 0;
    removals.push({
      file,
      sha256: sha256Hex(raw),
      servers: [...names].sort(),
      delete_file: deleteFile,
      next_content: deleteFile ? null : originalOrFormatted(manifest, file, next, paths),
    });
  }
  return { removals: removals.sort((a, b) => a.file.localeCompare(b.file)), files: new Set(groups.keys()) };
}

// Servers a workspace file had before migration first wrote to it.
function originalServerNames(manifest, file, paths) {
  const backup = findRecordedBackup(manifest, file, paths);
  const original = backup.path ? readJsonSafe(backup.path, { allowEmptyObject: true }) : null;
  const servers = original?.ok ? original.data?.mcpServers : null;
  return servers && typeof servers === 'object' ? Object.keys(servers) : [];
}

function countBackups(manifest, target) {
  return manifest.backups.filter((snapshot) => snapshot && Array.isArray(snapshot.files) && snapshot.files.some((file) => (
    file && file.retired !== true && typeof file.original === 'string' && sameFile(file.original, target)
  ))).length;
}

// The backed-up original when nothing but migration's servers was added since,
// so the user's own formatting comes back.
function originalOrFormatted(manifest, file, doc, paths) {
  const backup = findRecordedBackup(manifest, file, paths);
  if (backup.path && backup.expected && backup.sha256 === backup.expected) {
    const original = readJsonSafe(backup.path, { allowEmptyObject: true });
    if (original.ok && deepEqual({ mcpServers: {}, ...original.data }, doc)) return fs.readFileSync(backup.path, 'utf8');
  }
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export function buildUninstallPlan(options = {}) {
  const paths = resolveRuntimePaths(options);
  const warnings = [];

  if (!isRegularFile(paths.manifestPath)) return nothingToUninstall(paths, 'absent');

  const manifest = loadManifest(paths);
  const integrity = manifestIntegrity(manifest).status;
  if (recordsOnlyBackups(manifest)) return nothingToUninstall(paths, integrity);
  const unverifiedRecords = countUnverifiedRecords(manifest);
  const trustProblem = manifestTrustProblem(manifest, paths.manifestPath);
  if (trustProblem) {
    warnings.push({
      category: 'manifest_integrity',
      target: paths.manifestPath,
      message: `${trustProblem}, so its recorded hashes and paths may not be the ones migration wrote. Uninstall still acts only on migration destinations and removes or restores over a file only when it matches its recorded hash; check every remove_file and restore_file in this dry-run.`,
    });
  }

  const filesToRemove = [];
  const skippedModifiedFiles = [];
  const skippedJsonFiles = [];
  const alreadyMissingFiles = [];
  const jsonEntryRemovals = [];
  const permissionRuleRemovals = [];
  const agentsLineRemovals = [];
  const refusedRecords = [];
  const refuse = (target, reason) => {
    refusedRecords.push({ path: target, reason });
    warnings.push({
      category: 'uninstall_refused_record',
      target,
      message: `Left untouched: the manifest names ${target}, but ${reason}.`,
    });
  };

  const mcpServers = planMcpServerRemovals(manifest, paths, {
    refuse,
    skipModified: (file, actualHash, reason) => {
      skippedModifiedFiles.push({ path: file, expected_sha256: null, actual_sha256: actualHash, reason });
      warnings.push({ category: 'uninstall_user_modified', target: file, message: reason });
    },
    skipUnparsed: (file, error) => {
      skippedJsonFiles.push({
        file,
        error,
        reason: 'File could not be parsed as valid JSON during uninstall; preserving file and manifest entry.',
      });
      warnings.push({
        category: 'uninstall_json',
        target: file,
        message: `Could not parse ${file} during uninstall (${error}); its migrated MCP servers stay.`,
      });
    },
    reportUnrecorded: (file, names) => warnings.push({
      category: 'uninstall_unrecorded_server',
      target: file,
      message: `MCP server(s) ${names.join(', ')} in ${file} stay, because the manifest has no record of them. You or an earlier version of the migration added them; remove the ones you do not need by hand, since a definition can hold a credential.`,
    }),
  });
  const isServerFile = (file) => mcpServers.files.has(normalizePathForCompare(file));
  // A path recorded as both created and overwritten was created by migration
  // and written again by a later one, so either hash shows it is unedited.
  const createdPaths = new Set();
  const overwrittenHashes = new Map(manifest.modified_files
    .filter((rec) => rec && typeof rec.path === 'string' && rec.action === 'overwritten')
    .map((rec) => [normalizePathForCompare(rec.path), rec.sha256]));

  // 1. Tracked created_files (verify SHA-256 hash before removing!)
  for (const rec of manifest.created_files) {
    if (!rec || typeof rec.path !== 'string' || isServerFile(rec.path)) continue;
    createdPaths.add(normalizePathForCompare(rec.path));
    const refusal = recordRefusal(rec.path, paths);
    if (refusal) {
      refuse(path.resolve(rec.path), refusal);
      continue;
    }
    const resolved = path.resolve(rec.path);
    if (!isRegularFile(resolved)) {
      alreadyMissingFiles.push(resolved);
      continue;
    }
    const currentHash = sha256Hex(fs.readFileSync(resolved));
    if (!SHA256_RE.test(String(rec.sha256 || ''))) {
      skippedModifiedFiles.push({
        path: resolved,
        expected_sha256: null,
        actual_sha256: currentHash,
        reason: 'The manifest records no valid hash for this file, so it cannot be verified as unmodified; preserving it.',
      });
      warnings.push({
        category: 'uninstall_user_modified',
        target: resolved,
        message: 'Skipped deletion because the manifest records no valid hash for this file.',
      });
    } else if (isWorkspaceMcpConfig(resolved)
      && (currentHash === rec.sha256 ? countBackups(manifest, resolved) > 0
        : currentHash === overwrittenHashes.get(normalizePathForCompare(resolved)))) {
      // A later migration backs the file up and records its new hash, so a
      // backup of a file migration created means that it was written again.
      const reason = `${UNTOLD_SERVERS}; remove the migrated ones by hand`;
      skippedModifiedFiles.push({ path: resolved, expected_sha256: rec.sha256, actual_sha256: currentHash, reason });
      warnings.push({ category: 'uninstall_unrecorded_server', target: resolved, message: `Left ${resolved} as it is: ${reason}.` });
    } else if (currentHash !== rec.sha256 && currentHash !== overwrittenHashes.get(normalizePathForCompare(resolved))) {
      skippedModifiedFiles.push({
        path: resolved,
        expected_sha256: rec.sha256,
        actual_sha256: currentHash,
        reason: 'File was modified by user after migration; preserving user edits.',
      });
      warnings.push({
        category: 'uninstall_user_modified',
        target: resolved,
        message: 'Skipped deletion because file contents changed after migration (preserving user edits).',
      });
    } else {
      filesToRemove.push({ path: resolved, sha256: currentHash });
    }
  }

  // 2. Tracked modified_json_entries (e.g. skills.json, agents.json)
  const jsonGroups = new Map();
  const registryFiles = [paths.skillsJsonPath, paths.agentsJsonPath];
  for (const item of manifest.modified_json_entries) {
    if (!item || typeof item.file !== 'string') continue;
    const resolved = path.resolve(item.file);
    const refusal = registryFiles.some((f) => sameFile(f, resolved))
      ? recordRefusal(item.file, paths)
      : 'it is not skills.json or agents.json in the AGY configuration';
    if (refusal) {
      refuse(resolved, refusal);
      continue;
    }
    const key = normalizePathForCompare(resolved);
    if (!jsonGroups.has(key)) {
      jsonGroups.set(key, { file: resolved, items: [] });
    }
    jsonGroups.get(key).items.push(item);
  }

  for (const group of jsonGroups.values()) {
    if (!isRegularFile(group.file)) continue;
    const parsed = readJsonSafe(group.file);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      skippedJsonFiles.push({
        file: group.file,
        error: parsed.error || 'invalid JSON',
        reason: 'File could not be parsed as valid JSON during uninstall; preserving file and manifest entry.',
      });
      warnings.push({
        category: 'uninstall_json',
        target: group.file,
        message: `Could not parse ${group.file} during uninstall (${parsed.error}); skipping JSON rollback for this file.`,
      });
      continue;
    }

    const updatedDoc = JSON.parse(JSON.stringify(parsed.data));
    let removedCount = 0;
    // A later migration that adds to a file the first one created records it
    // as existing, so one record of the creation is enough.
    const createdByMigration = group.items.some((item) => item.created_file === true);

    for (const item of group.items) {
      const arr = updatedDoc[item.path_key];
      if (!Array.isArray(arr)) continue;

      const idx = arr.findIndex((candidate) => {
        if (deepEqual(candidate, item.entry)) return true;
        if (
          candidate &&
          typeof candidate === 'object' &&
          item.entry &&
          typeof item.entry === 'object' &&
          typeof candidate.path === 'string' &&
          typeof item.entry.path === 'string' &&
          normalizePathForCompare(candidate.path) === normalizePathForCompare(item.entry.path) &&
          deepEqual(candidate.exclude || [], item.entry.exclude || [])
        ) {
          return true;
        }
        return false;
      });

      if (idx !== -1) {
        arr.splice(idx, 1);
        removedCount += 1;
      }
    }

    if (removedCount === 0) continue;

    const topKeys = Object.keys(updatedDoc);
    const onlyEmptyTrackedArrays = topKeys.every((k) => {
      const wasTrackedKey = group.items.some((i) => i.path_key === k);
      return wasTrackedKey && Array.isArray(updatedDoc[k]) && updatedDoc[k].length === 0;
    });

    const deleteFile = createdByMigration && onlyEmptyTrackedArrays;
    jsonEntryRemovals.push({
      file: group.file,
      removed_count: removedCount,
      delete_file: deleteFile,
      next_content: deleteFile ? null : `${JSON.stringify(updatedDoc, null, 2)}\n`,
    });
  }

  // 2b. Tracked modified_permission_rules (e.g. ~/.gemini/antigravity-cli/settings.json)
  const permGroups = new Map();
  for (const rec of manifest.modified_permission_rules) {
    if (!rec || typeof rec.file !== 'string') continue;
    const resolved = path.resolve(rec.file);
    if (!sameFile(resolved, paths.geminiCliSettingsPath) || recordRefusal(rec.file, paths)) {
      refuse(resolved, 'it is not the AGY settings file');
      continue;
    }
    const key = normalizePathForCompare(resolved);
    if (!permGroups.has(key)) {
      permGroups.set(key, {
        file: resolved,
        created_file: Boolean(rec.created_file),
        allow: [],
        ask: [],
        deny: [],
      });
    }
    const g = permGroups.get(key);
    if (rec.created_file === true) g.created_file = true;
    for (const bucket of ['allow', 'ask', 'deny']) {
      if (Array.isArray(rec[bucket])) {
        for (const r of rec[bucket]) {
          if (typeof r === 'string' && !g[bucket].includes(r)) {
            g[bucket].push(r);
          }
        }
      }
    }
  }

  for (const group of permGroups.values()) {
    if (!isRegularFile(group.file)) continue;
    const parsed = readJsonSafe(group.file);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      skippedJsonFiles.push({
        file: group.file,
        error: parsed.error || 'invalid JSON',
        reason: 'Permissions settings file could not be parsed as valid JSON during uninstall; preserving file and manifest entry.',
      });
      warnings.push({
        category: 'uninstall_json',
        target: group.file,
        message: `Could not parse ${group.file} during uninstall (${parsed.error || 'not an object'}); skipping permission rollback for this file.`,
      });
      continue;
    }

    const updatedDoc = JSON.parse(JSON.stringify(parsed.data));
    if (!updatedDoc.permissions || typeof updatedDoc.permissions !== 'object' || Array.isArray(updatedDoc.permissions)) {
      continue;
    }

    let removedCount = 0;
    for (const bucket of ['allow', 'ask', 'deny']) {
      const toRemove = group[bucket];
      if (toRemove.length === 0 || !Array.isArray(updatedDoc.permissions[bucket])) continue;
      for (const rule of toRemove) {
        const idx = updatedDoc.permissions[bucket].indexOf(rule);
        if (idx !== -1) {
          updatedDoc.permissions[bucket].splice(idx, 1);
          removedCount += 1;
        }
      }
      if (updatedDoc.permissions[bucket].length === 0) {
        delete updatedDoc.permissions[bucket];
      }
    }

    if (removedCount === 0) continue;

    if (Object.keys(updatedDoc.permissions).length === 0) {
      delete updatedDoc.permissions;
    }

    const deleteFile = group.created_file && Object.keys(updatedDoc).length === 0;
    permissionRuleRemovals.push({
      file: group.file,
      removed_count: removedCount,
      delete_file: deleteFile,
      next_content: deleteFile ? null : `${JSON.stringify(updatedDoc, null, 2)}\n`,
    });
  }

  // 3. Tracked appended_lines (e.g. AGENTS.md)
  const lineGroups = new Map();
  for (const item of manifest.appended_lines) {
    if (!item || typeof item.file !== 'string' || typeof item.line !== 'string') continue;
    const resolved = path.resolve(item.file);
    const refusal = path.basename(resolved) === 'AGENTS.md'
      ? recordRefusal(item.file, paths)
      : 'it is not a repository AGENTS.md';
    if (refusal) {
      refuse(resolved, refusal);
      continue;
    }
    const key = normalizePathForCompare(resolved);
    if (!lineGroups.has(key)) {
      lineGroups.set(key, { file: resolved, lines: [], created_file: false });
    }
    const g = lineGroups.get(key);
    g.lines.push(item.line);
    if (item.created_file === true) g.created_file = true;
  }

  for (const group of lineGroups.values()) {
    if (!isRegularFile(group.file)) continue;
    const raw = fs.readFileSync(group.file, 'utf8');
    const hasBom = raw.charCodeAt(0) === 0xfeff;
    const text = hasBom ? raw.slice(1) : raw;
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const splitLines = text.split(/\r?\n/);

    // Track remaining lines to remove (each tracked line removed once)
    const remainingToRemove = [...group.lines];
    const keptLines = [];
    let removedCount = 0;

    for (const line of splitLines) {
      const idx = remainingToRemove.findIndex((target) => target.trim() === line.trim());
      if (idx !== -1) {
        remainingToRemove.splice(idx, 1);
        removedCount += 1;
      } else {
        keptLines.push(line);
      }
    }

    if (removedCount === 0) continue;

    const joined = keptLines.join(eol);
    const isEffectivelyEmpty = joined.trim().length === 0;
    const deleteFile = group.created_file && isEffectivelyEmpty;

    /** @type {string | null} */
    let nextContent = null;
    if (!deleteFile) {
      const trimmedTrailing = joined.replace(/(?:\r?\n)+$/, '');
      nextContent = `${hasBom ? '\uFEFF' : ''}${trimmedTrailing}${trimmedTrailing.length > 0 ? eol : ''}`;
    }

    agentsLineRemovals.push({
      file: group.file,
      removed_lines: group.lines,
      removed_count: removedCount,
      delete_file: deleteFile,
      next_content: nextContent,
    });
  }

  // 4. Candidate directories to clean up if empty (deepest first)
  const dirSet = new Map();
  for (const d of manifest.created_dirs) {
    if (typeof d !== 'string' || isDangerousRecordPath(d) || !isCleanupDir(d, paths)) continue;
    const resolved = path.resolve(d);
    dirSet.set(normalizePathForCompare(resolved), resolved);
  }
  // Also include parent dirs of removed files inside pluginsDir
  const pluginsNorm = normalizePathForCompare(paths.pluginsDir);
  for (const f of filesToRemove) {
    let cursor = path.dirname(f.path);
    while (cursor && normalizePathForCompare(cursor).startsWith(`${pluginsNorm}/`)) {
      dirSet.set(normalizePathForCompare(cursor), cursor);
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }

  const dirsToCleanup = [...dirSet.values()].sort((a, b) => {
    const depthDiff = b.split(path.sep).length - a.split(path.sep).length;
    return depthDiff !== 0 ? depthDiff : a.localeCompare(b);
  });

  filesToRemove.sort((a, b) => a.path.localeCompare(b.path));
  jsonEntryRemovals.sort((a, b) => a.file.localeCompare(b.file));
  permissionRuleRemovals.sort((a, b) => a.file.localeCompare(b.file));
  agentsLineRemovals.sort((a, b) => a.file.localeCompare(b.file));

  // Files migration overwrote are restored from their backup, not removed. The
  // dry-run has to preview them so its plan_id binds what apply will do.
  const restoreFiles = [];
  for (const rec of manifest.modified_files) {
    if (!rec || typeof rec.path !== 'string' || isServerFile(rec.path)) continue;
    if (rec.action === 'overwritten' && createdPaths.has(normalizePathForCompare(rec.path))) continue;
    const resolved = path.resolve(rec.path);
    const refusal = recordRefusal(rec.path, paths);
    const currentHash = !refusal && isRegularFile(resolved) ? sha256Hex(fs.readFileSync(resolved)) : null;
    const backup = refusal ? { path: null, sha256: null, mode: null, expected: null } : findRecordedBackup(manifest, resolved, paths);
    const hashValid = SHA256_RE.test(String(rec.sha256 || ''));
    /** @type {string | null} */
    let reason = null;
    if (refusal) reason = `not restored: ${refusal}`;
    else if (currentHash === null) {
      reason = rec.action === 'quarantined_hooks'
        ? 'active hooks.json was quarantined during migration; re-enable manually if intended'
        : 'file is missing';
    } else if (!hashValid) reason = 'the manifest records no valid hash for this file; restore manually';
    else if (currentHash !== rec.sha256) reason = 'edited after migration; restore manually';
    else if (isHookConfigPath(resolved)) reason = 'hooks stay disabled; re-enable manually';
    else if (isWorkspaceMcpConfig(resolved) && countBackups(manifest, resolved) > 1) reason = `${UNTOLD_SERVERS}; remove the migrated ones by hand`;
    else if (!backup.path) reason = 'no migration backup found inside the backup directory; restore manually';
    else if (!backup.expected) reason = `its backup is unverified (the signed manifest records no hash for it); check ${backup.path} and restore it by hand`;
    else if (backup.sha256 !== backup.expected) reason = `its backup ${backup.path} no longer matches the hash recorded when it was taken; restore manually`;
    restoreFiles.push({
      path: resolved,
      sha256: currentHash,
      backup_path: backup.path,
      backup_sha256: backup.sha256,
      backup_mode: backup.mode,
      backup_expected_sha256: backup.expected,
      action: reason ? 'manual' : 'restore',
      reason,
      // Records of files that are gone are dropped; the rest stay so a later
      // uninstall or a person can finish the restore.
      keep_record: Boolean(reason) && currentHash !== null,
      report: Boolean(reason) && (currentHash !== null || rec.action === 'quarantined_hooks' || Boolean(refusal)),
    });
  }
  restoreFiles.sort((a, b) => a.path.localeCompare(b.path));

  const hashPayload = {
    mode: 'uninstall',
    manifest_integrity: integrity,
    unverified_records: unverifiedRecords,
    refused_records: refusedRecords,
    restore_files: restoreFiles,
    files_to_remove: filesToRemove,
    json_entry_removals: jsonEntryRemovals.map((j) => ({
      file: j.file,
      delete_file: j.delete_file,
      next_content: j.next_content,
    })),
    permission_rule_removals: permissionRuleRemovals.map((pr) => ({
      file: pr.file,
      delete_file: pr.delete_file,
      next_content: pr.next_content,
    })),
    agents_line_removals: agentsLineRemovals.map((a) => ({
      file: a.file,
      delete_file: a.delete_file,
      next_content: a.next_content,
    })),
    mcp_server_removals: mcpServers.removals,
    dirs_to_cleanup: dirsToCleanup,
  };

  const planId = computePlanId(hashPayload);

  const plannedChanges = [
    ...filesToRemove.map((f) => ({
      type: 'remove_file',
      target: f.path,
      detail: 'Remove unmodified file created by migrator',
    })),
    ...jsonEntryRemovals.map((j) => ({
      type: j.delete_file ? 'remove_json_file' : 'remove_json_entry',
      target: j.file,
      detail: j.delete_file
        ? `Remove migrator-created ${path.basename(j.file)} (no remaining entries)`
        : `Remove ${j.removed_count} migrator entry(ies) while preserving user entries`,
    })),
    ...permissionRuleRemovals.map((pr) => ({
      type: pr.delete_file ? 'remove_permission_settings_file' : 'remove_permission_rules',
      target: pr.file,
      detail: pr.delete_file
        ? `Remove migrator-created ${path.basename(pr.file)} (no remaining settings)`
        : `Remove ${pr.removed_count} migrator-added permission rule(s) while preserving user settings`,
    })),
    ...agentsLineRemovals.map((a) => ({
      type: a.delete_file ? 'remove_agents_md' : 'remove_agents_lines',
      target: a.file,
      detail: a.delete_file
        ? 'Remove migrator-created AGENTS.md (no remaining lines)'
        : `Remove ${a.removed_count} migrator-appended CLAUDE.md reference line(s) while preserving user content`,
    })),
    ...mcpServers.removals.map((m) => ({
      type: m.delete_file ? 'remove_workspace_mcp_file' : 'remove_workspace_mcp_servers',
      target: m.file,
      servers: m.servers,
      detail: m.delete_file
        ? 'Remove migrator-created mcp_config.json (no remaining servers)'
        : `Remove migrated MCP server(s) ${m.servers.join(', ')} while preserving the other servers and settings`,
    })),
    ...restoreFiles.map((r) => ({
      type: r.action === 'restore' ? 'restore_file' : 'manual_restore',
      target: r.path,
      detail: r.action === 'restore'
        ? `Restore the file migration overwrote from its backup (current ${String(r.sha256).slice(0, 12)}, backup ${String(r.backup_sha256).slice(0, 12)})`
        : `Restore manually: ${r.reason}`,
    })),
  ];

  return {
    paths,
    has_manifest: true,
    already_uninstalled: false,
    manifest_integrity: integrity,
    unverified_records: unverifiedRecords,
    plan_id: planId,
    operations: {
      restore_files: restoreFiles,
      files_to_remove: filesToRemove,
      refused_records: refusedRecords,
      skipped_modified_files: skippedModifiedFiles,
      skipped_json_files: skippedJsonFiles,
      already_missing_files: alreadyMissingFiles,
      json_entry_removals: jsonEntryRemovals,
      permission_rule_removals: permissionRuleRemovals,
      agents_line_removals: agentsLineRemovals,
      mcp_server_removals: mcpServers.removals,
      dirs_to_cleanup: dirsToCleanup,
    },
    planned_changes: plannedChanges,
    compatibility_warnings: warnings,
  };
}
