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
import { isHookConfigPath } from './hooks.mjs';
import { createBackupSnapshot, loadManifest, saveManifest } from './manifest.mjs';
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
    ...operations.json_entry_removals.map((j) => j.file),
    ...(operations.permission_rule_removals || []).map((pr) => pr.file),
    ...operations.agents_line_removals.map((a) => a.file),
    ...(operations.restore_files || []).filter((r) => r.action === 'restore').map((r) => r.path),
  ];
  const backupRecord = createBackupSnapshot(paths.backupsRoot, targetsToBackup, [
    paths.homeDir,
    paths.geminiConfigDir,
    path.dirname(paths.geminiCliSettingsPath),
    ...(operations.restore_files || []).map((r) => r.owning_root),
  ]);
  if (backupRecord) {
    const preManifest = loadManifest(paths.manifestPath);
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
    unlinkWithRetrySync(f.path);
    appliedChanges.push({ type: 'remove_file', target: f.path });
  }

  // 2. Surgically update or remove JSON files (skills.json, agents.json)
  for (const j of operations.json_entry_removals) {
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
    if (a.delete_file) {
      unlinkWithRetrySync(a.file);
      appliedChanges.push({ type: 'remove_agents_md', target: a.file });
    } else {
      atomicWriteFileSync(a.file, a.next_content);
      appliedChanges.push({ type: 'remove_agents_lines', target: a.file });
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

  // 5. Restore files migration overwrote, then update or remove manifest.json
  const skippedJsonFiles = Array.isArray(operations.skipped_json_files) ? operations.skipped_json_files : [];
  const manifest = loadManifest(paths.manifestPath);
  const remainingModified = [];

  for (const rec of manifest.modified_files) {
    if (!rec || !rec.path) continue;
    const resolved = path.resolve(rec.path);
    if (!isRegularFile(resolved)) {
      if (rec.action === 'quarantined_hooks') {
        manualRestores.push({ path: resolved, reason: 'active hooks.json was quarantined during migration; re-enable manually if intended' });
      }
      continue;
    }
    const currentHash = sha256Hex(fs.readFileSync(resolved));
    if (rec.sha256 && currentHash !== rec.sha256) {
      manualRestores.push({ path: resolved, reason: 'edited after migration; restore manually' });
      remainingModified.push(rec);
      continue;
    }
    if (isHookConfigPath(resolved)) {
      manualRestores.push({ path: resolved, reason: 'hooks stay disabled in hooks.proposed.json; re-enable manually if intended' });
      remainingModified.push(rec);
      continue;
    }
    const backup = manifest.backups
      .flatMap((snapshot) => (Array.isArray(snapshot?.files) ? snapshot.files : []))
      .find((entry) => entry && normalizePathForCompare(entry.original) === normalizePathForCompare(resolved));
    if (!backup || !isRegularFile(backup.backup)) {
      manualRestores.push({ path: resolved, reason: 'no migration backup found; restore manually' });
      remainingModified.push(rec);
      continue;
    }
    const backupMode = Number.isInteger(backup.mode) ? backup.mode & 0o777 : null;
    atomicWriteFileSync(
      resolved,
      fs.readFileSync(backup.backup),
      process.platform !== 'win32' ? { mode: backupMode ?? 0o600 } : {}
    );
    restoredFiles.push(resolved);
    appliedChanges.push({ type: 'restore_file', target: resolved });
  }
  manifest.modified_files = remainingModified;

  if (operations.skipped_modified_files.length === 0 && skippedJsonFiles.length === 0 && remainingModified.length === 0) {
    unlinkWithRetrySync(paths.manifestPath);
  } else {
    const preservedFileSet = new Set(operations.skipped_modified_files.map((s) => normalizePathForCompare(s.path)));
    const preservedJsonSet = new Set(skippedJsonFiles.map((s) => normalizePathForCompare(s.file)));
    manifest.created_files = manifest.created_files.filter((f) => preservedFileSet.has(normalizePathForCompare(f.path)));
    manifest.modified_json_entries = manifest.modified_json_entries.filter((e) =>
      e && e.file && preservedJsonSet.has(normalizePathForCompare(e.file))
    );
    manifest.modified_permission_rules = manifest.modified_permission_rules.filter((e) =>
      e && e.file && preservedJsonSet.has(normalizePathForCompare(e.file))
    );
    manifest.appended_lines = [];
    manifest.created_dirs = manifest.created_dirs.filter((d) => isDirectory(d));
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
