/**
 * Applies a confirmed uninstall plan.
 */

import fs from 'node:fs';
import path from 'node:path';

import { PLAN_ID_PATTERN } from './constants.mjs';
import {
  atomicWriteFileSync,
  isDirectory,
  isRegularFile,
  normalizePathForCompare,
  rmdirWithRetrySync,
  sha256Hex,
  unlinkWithRetrySync,
} from './fs-utils.mjs';
import { assertSafeDestination, migrationDestinationRoot } from './destination-guard.mjs';
import { createBackupSnapshot, loadManifest, saveManifest } from './manifest.mjs';
import { canonicalAbsolutePath, resolveContainedRealpath } from './path-guard.mjs';
import { buildUninstallPlan } from './uninstall-plan.mjs';

export function applyUninstallPlan(options = {}) {
  const plan = buildUninstallPlan(options);
  const providedPlanId = typeof options.planId === 'string' ? options.planId.trim().toLowerCase() : '';

  if (!providedPlanId || !PLAN_ID_PATTERN.test(providedPlanId)) {
    return {
      ok: false,
      exitCode: 1,
      error: `Refusing to --uninstall --apply without a valid 8-char hex --plan-id. Run --uninstall first to review removals, then pass --plan-id ${plan.plan_id}.`,
      expected_plan_id: plan.plan_id,
      provided_plan_id: providedPlanId || null,
      plan,
    };
  }

  if (providedPlanId !== plan.plan_id) {
    return {
      ok: false,
      exitCode: 1,
      error: `Uninstall Plan ID mismatch (provided: ${providedPlanId}, current: ${plan.plan_id}). Re-run --uninstall dry-run and confirm the new plan_id.`,
      expected_plan_id: plan.plan_id,
      provided_plan_id: providedPlanId,
      plan,
    };
  }

  if (!plan.has_manifest) {
    return {
      ok: true,
      exitCode: 0,
      plan,
      backup_dir: null,
      applied_changes: [],
    };
  }

  const { paths, operations } = plan;
  const targetsToBackup = [
    ...operations.files_to_remove.map((f) => f.path),
    ...operations.json_entry_removals.map((j) => j.file),
    ...(operations.permission_rule_removals || []).map((pr) => pr.file),
    ...operations.agents_line_removals.map((a) => a.file),
    ...operations.mcp_server_removals.map((m) => m.file),
    ...(operations.restore_files || []).filter((r) => r.action === 'restore').map((r) => r.path),
  ];
  // Repositories can lie outside the home directory, and --restore writes only
  // below a root recorded with the backup.
  const backupRecord = createBackupSnapshot(paths.backupsRoot, targetsToBackup, [
    paths.homeDir,
    paths.geminiConfigDir,
    path.dirname(paths.geminiCliSettingsPath),
    ...targetsToBackup.map((target) => migrationDestinationRoot(target, paths)),
  ]);
  if (backupRecord) {
    const preManifest = loadManifest(paths);
    preManifest.backups.push(backupRecord);
    saveManifest(paths.manifestPath, preManifest);
  }

  const appliedChanges = [];
  const removedDirs = [];
  const restoredFiles = [];
  const manualRestores = [];

  try {

  // 1. Remove verified unmodified files
  for (const f of operations.files_to_remove) {
    assertSafeDestination(f.path, paths, 'remove');
    if (!isRegularFile(f.path) || sha256Hex(fs.readFileSync(f.path)) !== f.sha256) {
      throw new Error(`Refusing to remove ${f.path}: it changed after the plan was built`);
    }
    unlinkWithRetrySync(f.path);
    appliedChanges.push({ type: 'remove_file', target: f.path });
  }

  // 2. Surgically update or remove JSON files (skills.json, agents.json)
  for (const j of operations.json_entry_removals) {
    assertSafeDestination(j.file, paths, 'update');
    if (j.delete_file) {
      unlinkWithRetrySync(j.file);
      appliedChanges.push({ type: 'remove_json_file', target: j.file });
    } else {
      atomicWriteFileSync(j.file, j.next_content);
      appliedChanges.push({ type: 'remove_json_entry', target: j.file });
    }
  }

  // 2b. Surgically update or remove AGY settings.json permission rules
  for (const pr of operations.permission_rule_removals || []) {
    assertSafeDestination(pr.file, paths, 'update');
    if (pr.delete_file) {
      unlinkWithRetrySync(pr.file);
      appliedChanges.push({ type: 'remove_permission_settings_file', target: pr.file });
    } else {
      atomicWriteFileSync(pr.file, pr.next_content, { mode: 0o600 });
      appliedChanges.push({ type: 'remove_permission_rules', target: pr.file });
    }
  }

  // 3. Surgically update or remove AGENTS.md files
  for (const a of operations.agents_line_removals) {
    assertSafeDestination(a.file, paths, 'update');
    if (a.delete_file) {
      unlinkWithRetrySync(a.file);
      appliedChanges.push({ type: 'remove_agents_md', target: a.file });
    } else {
      atomicWriteFileSync(a.file, a.next_content);
      appliedChanges.push({ type: 'remove_agents_lines', target: a.file });
    }
  }

  // 3b. Remove the servers migration added to repositories' .agents/mcp_config.json
  for (const m of operations.mcp_server_removals) {
    assertSafeDestination(m.file, paths, 'update');
    if (!isRegularFile(m.file) || sha256Hex(fs.readFileSync(m.file)) !== m.sha256) {
      throw new Error(`Refusing to update ${m.file}: it changed after the plan was built`);
    }
    if (m.delete_file) {
      unlinkWithRetrySync(m.file);
      appliedChanges.push({ type: 'remove_workspace_mcp_file', target: m.file });
    } else {
      atomicWriteFileSync(m.file, m.next_content, { mode: 0o600 });
      appliedChanges.push({ type: 'remove_workspace_mcp_servers', target: m.file });
    }
  }

  // 4. Clean up empty tracked/plugin directories (deepest first; never delete non-empty dirs)
  for (const dir of operations.dirs_to_cleanup) {
    if (!isDirectory(dir)) continue;
    try {
      const remaining = fs.readdirSync(dir);
      if (remaining.length === 0) {
        rmdirWithRetrySync(dir);
        removedDirs.push(dir);
      }
    } catch {
      // Ignore if non-empty or already removed
    }
  }

  // 5. Restore files migration overwrote, then update the manifest
  const skippedJsonFiles = Array.isArray(operations.skipped_json_files) ? operations.skipped_json_files : [];
  const manifest = loadManifest(paths);
  const remainingModified = [];

  const keptRecords = new Set();
  for (const entry of operations.restore_files || []) {
    if (entry.action !== 'restore') {
      if (entry.report) manualRestores.push({ path: entry.path, reason: entry.reason });
      if (entry.keep_record) keptRecords.add(normalizePathForCompare(entry.path));
      continue;
    }
    // The plan bound the target hash and the backup hash; check both again so
    // a file or backup changed since the dry-run is never written.
    assertSafeDestination(entry.path, paths, 'restore');
    const currentHash = isRegularFile(entry.path) ? sha256Hex(fs.readFileSync(entry.path)) : null;
    if (currentHash !== entry.sha256) {
      throw new Error(`Refusing to restore ${entry.path}: it changed after the plan was built`);
    }
    const backupReal = resolveContainedRealpath(canonicalAbsolutePath(paths.backupsRoot), entry.backup_path);
    const backupHash = backupReal ? sha256Hex(fs.readFileSync(backupReal)) : null;
    if (!backupReal || backupHash !== entry.backup_sha256) {
      throw new Error(`Refusing to restore ${entry.path}: its backup changed after the plan was built`);
    }
    if (!entry.backup_expected_sha256 || backupHash !== entry.backup_expected_sha256) {
      throw new Error(`Refusing to restore ${entry.path}: its backup does not match the hash the signed manifest recorded`);
    }
    atomicWriteFileSync(
      entry.path,
      fs.readFileSync(backupReal),
      process.platform !== 'win32' ? { mode: entry.backup_mode ?? 0o600 } : {}
    );
    restoredFiles.push(entry.path);
    appliedChanges.push({ type: 'restore_file', target: entry.path });
  }
  for (const rec of manifest.modified_files) {
    if (rec && typeof rec.path === 'string' && keptRecords.has(normalizePathForCompare(path.resolve(rec.path)))) {
      remainingModified.push(rec);
    }
  }
  manifest.modified_files = remainingModified;

  const nothingKept = operations.skipped_modified_files.length === 0 && skippedJsonFiles.length === 0
    && remainingModified.length === 0;
  if (nothingKept && manifest.backups.length === 0) {
    unlinkWithRetrySync(paths.manifestPath);
  } else {
    // The manifest stays while it lists backups: --restore accepts only a
    // backup whose hashes a signed manifest records. The copies are retired, so
    // a later migration and uninstall never take them for the user's originals.
    for (const file of manifest.backups.flatMap((backup) => (backup && Array.isArray(backup.files) ? backup.files : []))) {
      if (file && typeof file.original === 'string' && !keptRecords.has(normalizePathForCompare(file.original))) file.retired = true;
    }
    const preservedFileSet = new Set(operations.skipped_modified_files.map((s) => normalizePathForCompare(s.path)));
    const preservedJsonSet = new Set(skippedJsonFiles.map((s) => normalizePathForCompare(s.file)));
    const isPreserved = (file) => typeof file === 'string'
      && (preservedFileSet.has(normalizePathForCompare(file)) || preservedJsonSet.has(normalizePathForCompare(file)));
    manifest.created_files = manifest.created_files.filter((f) => f && isPreserved(f.path));
    manifest.workspace_mcp_servers = manifest.workspace_mcp_servers.filter((rec) => rec && isPreserved(rec.file));
    manifest.modified_json_entries = manifest.modified_json_entries.filter((e) =>
      e && e.file && preservedJsonSet.has(normalizePathForCompare(e.file))
    );
    manifest.modified_permission_rules = manifest.modified_permission_rules.filter((e) =>
      e && e.file && preservedJsonSet.has(normalizePathForCompare(e.file))
    );
    manifest.appended_lines = [];
    manifest.created_dirs = manifest.created_dirs.filter((d) => isDirectory(d));
    // The kept records describe preserved files, not a migration in place, so
    // --sync must not plan against them.
    manifest.apply_state = 'uninstalled';
    manifest.migration_options = null;
    manifest.migration_options_mixed = false;
    saveManifest(paths.manifestPath, manifest);
  }

  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      exitCode: 1,
      apply_state: 'partial',
      error: `Uninstall stopped partway: ${message}`,
      plan,
      backup_dir: backupRecord ? backupRecord.backup_dir : null,
      removed_dirs: removedDirs,
      applied_changes: appliedChanges,
    };
  }

  return {
    ok: true,
    exitCode: 0,
    plan,
    backup_dir: backupRecord ? backupRecord.backup_dir : null,
    removed_dirs: removedDirs,
    restored_files: restoredFiles,
    manual_restores: manualRestores,
    applied_changes: appliedChanges,
  };
}
