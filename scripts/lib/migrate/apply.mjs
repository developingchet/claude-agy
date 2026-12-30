/**
 * Applies a migration plan whose plan_id the caller confirmed.
 */

import path from 'node:path';

import {
  appendAgentsMd,
  applyJsonMerges,
  applyPermissionMerges,
  copyPluginFiles,
  writeTextFiles,
} from './apply-steps.mjs';
import { buildMigrationPlan } from './build-plan.mjs';
import { PLAN_ID_PATTERN } from './constants.mjs';
import { isRegularFile, normalizePathForCompare } from './fs-utils.mjs';
import { isBroadDirectory } from './destination-guard.mjs';
import {
  createBackupSnapshot,
  loadManifest,
  manifestIntegrity,
  recordCreatedFile,
  recordModifiedFile,
  saveManifest,
} from './manifest.mjs';
import { pickMigrationOptions, recordMigrationOptions } from './migration-options.mjs';
import { executeNativePluginImports } from './native-import.mjs';
import { buildExcludeList, validateCliPath } from './path-guard.mjs';

/**
 * Check a caller's --plan-id against the plan just rebuilt from live state.
 * @template {Record<string, any>} P
 * @param {P} plan
 * @param {Record<string, any>} options
 * @param {{ missing: string, mismatch: string }} messages
 */
export function verifyPlanId(plan, options, messages) {
  const providedPlanId = typeof options.planId === 'string' ? options.planId.trim().toLowerCase() : '';
  if (!providedPlanId || !PLAN_ID_PATTERN.test(providedPlanId)) {
    return {
      ok: false,
      exitCode: 1,
      error: `${messages.missing} --plan-id ${plan.plan_id}.`,
      expected_plan_id: plan.plan_id,
      provided_plan_id: providedPlanId || null,
      plan,
    };
  }
  if (providedPlanId !== plan.plan_id) {
    return {
      ok: false,
      exitCode: 1,
      error: `Plan ID mismatch (provided: ${providedPlanId}, current: ${plan.plan_id}). ${messages.mismatch}`,
      expected_plan_id: plan.plan_id,
      provided_plan_id: providedPlanId,
      plan,
    };
  }
  return null;
}

export function applyMigrationPlan(options = {}) {
  const plan = buildMigrationPlan(options);
  const refusal = verifyPlanId(plan, options, {
    missing: 'Refusing to --apply without a valid 8-char hex --plan-id. Run dry-run first, review the plan, and pass',
    mismatch: 'Files changed since dry-run or flags differ; re-run dry-run and confirm the new plan_id.',
  });
  if (refusal) return refusal;
  if (plan.planned_changes.length === 0) {
    return { ok: true, exitCode: 0, plan, backup_dir: null, applied_changes: [] };
  }
  if (plan.refused_destinations.length > 0) {
    const { path: target, reason } = plan.refused_destinations[0];
    return {
      ok: false,
      exitCode: 1,
      error: `Nothing was written: refusing to write ${target}: ${reason}. See refused_destinations for all ${plan.refused_destinations.length} affected path(s).`,
      plan,
    };
  }
  return executeMigrationPlan(plan, options, {
    recordOptions: pickMigrationOptions(options),
    registerProjects: options.registerProjects || [],
  });
}

function backupTargets(operations, extraBackupTargets) {
  return [
    ...operations.json_merges.map((m) => m.path),
    ...(operations.json_entry_removals || []).map((j) => j.file),
    ...operations.permission_merges.map((pm) => pm.path),
    ...(operations.permission_rule_removals || []).map((pr) => pr.path),
    ...operations.files_to_write.map((f) => f.path),
    ...operations.copied_plugin_files.map((f) => f.target),
    ...operations.agents_md_appends.map((a) => a.path),
    ...(operations.agents_line_removals || []).map((a) => a.file),
    ...extraBackupTargets,
  ];
}

// Targets that already existed for reasons other than a previous migration stay
// user-owned: uninstall must never delete a file it merely overwrote. A path
// already tracked in created_files is migrator-owned (re-run), so it keeps
// being updated rather than reclassified.
function createWriteRecorder(operations, manifest) {
  const preExistingWriteTargets = new Set(
    [
      ...operations.files_to_write.map((f) => f.path),
      ...operations.copied_plugin_files.map((f) => f.target),
    ]
      .filter((target) => isRegularFile(target))
      .map((target) => normalizePathForCompare(target)),
  );
  // Index once for this application only. Keep the signed manifest format unchanged.
  const index = (files) => {
    const entries = new Map();
    for (const rec of files ?? []) {
      if (!rec?.path) continue;
      const key = normalizePathForCompare(rec.path);
      if (!entries.has(key)) entries.set(key, rec);
    }
    return entries;
  };
  const created = index(manifest.created_files);
  const modified = index(manifest.modified_files);
  return (target, hash, category = null) => {
    const key = normalizePathForCompare(target);
    if (created.has(key) || !preExistingWriteTargets.has(key)) {
      recordCreatedFile(manifest, target, hash, created, category);
    } else {
      recordModifiedFile(manifest, target, hash, 'overwritten', modified, category);
    }
  };
}

/**
 * Execute a verified plan: back up every existing target outside plugins/, run
 * the write steps, and record the result in the manifest.
 *
 * @param {Record<string, any>} plan  a migration or sync plan
 * @param {Record<string, any>} options  parsed CLI options
 * @param {{
 *   recordOptions?: import('./migration-options.mjs').RecordedMigrationOptions,
 *   registerProjects?: string[],
 *   extraBackupTargets?: string[],
 *   assertUnchanged?: (target: string) => void,
 *   afterSteps?: (manifest: Record<string, any>, appliedChanges: object[]) => void,
 * }} [hooks]
 */
export function executeMigrationPlan(plan, options, hooks = {}) {
  const { paths, operations } = plan;
  const extraBackupTargets = hooks.extraBackupTargets || [];
  const manifest = loadManifest(paths);
  const loadedManifestVerified = manifestIntegrity(manifest).status === 'verified';
  const priorProjects = loadedManifestVerified && manifest.migration_options
    && Array.isArray(manifest.migration_options.projects)
    ? manifest.migration_options.projects.flatMap((project) => {
      if (typeof project !== 'string' || !project.trim()) return [];
      try {
        const resolved = validateCliPath(project, 'recorded project');
        return isBroadDirectory(resolved, paths.homeDir) ? [] : [resolved];
      } catch {
        return [];
      }
    })
    : [];
  const backupRecord = createBackupSnapshot(paths.backupsRoot, backupTargets(operations, extraBackupTargets), [
    paths.homeDir,
    paths.geminiConfigDir,
    path.dirname(paths.geminiCliSettingsPath),
    ...operations.files_to_write.map((f) => f.containment_root),
    ...operations.copied_plugin_files.map((f) => f.containment_root),
    ...operations.agents_md_appends.map((a) => a.containment_root),
    ...(operations.agents_line_removals || []).map((a) => a.containment_root),
  ]);
  manifest.apply_state = 'in_progress';
  if (backupRecord) {
    manifest.backups.push(backupRecord);
  }
  saveManifest(paths.manifestPath, manifest);

  const appliedChanges = [];
  /** @type {ReturnType<typeof createBackupSnapshot>} */
  let nativeBackupRecord = null;

  // Manifest writes are checkpoints: saving after every file made apply time
  // quadratic on large plugin trees. A checkpoint every 25 records bounds
  // crash loss while keeping the write count linear.
  let manifestCheckpointCount = 0;
  const checkpointManifest = (force = false) => {
    manifestCheckpointCount += 1;
    if (force || manifestCheckpointCount % 25 === 0) {
      saveManifest(paths.manifestPath, manifest);
    }
  };
  const stepContext = {
    operations,
    manifest,
    paths,
    appliedChanges,
    checkpointManifest,
    recordWrite: createWriteRecorder(operations, manifest),
    assertUnchanged: hooks.assertUnchanged || (() => {}),
  };

  try {
    // Optional native plugin import (`agy plugin import claude` in an isolated temp HOME).
    // It runs first because only AGY's output shows whether it can be installed.
    if (operations.native_plugin_imports && operations.native_plugin_imports.length > 0) {
      const { lowerSet: denySetLower } = buildExcludeList(options.excludes || []);
      nativeBackupRecord = executeNativePluginImports(
        operations.native_plugin_imports,
        paths,
        denySetLower,
        manifest,
        appliedChanges,
        plan.compatibility_warnings
      );
    }

    applyJsonMerges(stepContext);
    applyPermissionMerges(stepContext);
    writeTextFiles(stepContext);
    copyPluginFiles(stepContext);
    appendAgentsMd(stepContext);
    if (hooks.afterSteps) hooks.afterSteps(manifest, appliedChanges);
    manifest.last_plan_id = plan.plan_id;
    manifest.apply_state = 'complete';
    if (hooks.recordOptions) {
      const recorded = { ...hooks.recordOptions };
      if (Array.isArray(hooks.registerProjects) && hooks.registerProjects.length > 0) {
        recorded.projects = [...new Set([...priorProjects, ...(recorded.projects || [])])];
      }
      recordMigrationOptions(manifest, recorded);
    }
    saveManifest(paths.manifestPath, manifest);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    manifest.apply_state = 'partial';
    try {
      saveManifest(paths.manifestPath, manifest);
    } catch {
      // The manifest itself may be what failed; applied_changes still tells the operator what to inspect.
    }
    return {
      ok: false,
      exitCode: 1,
      apply_state: 'partial',
      error: `Apply stopped partway: ${message}`,
      plan,
      backup_dir: (backupRecord && backupRecord.backup_dir) || (nativeBackupRecord && nativeBackupRecord.backup_dir) || null,
      applied_changes: appliedChanges,
    };
  }

  return {
    ok: true,
    exitCode: 0,
    plan,
    backup_dir: (backupRecord && backupRecord.backup_dir) || (nativeBackupRecord && nativeBackupRecord.backup_dir) || null,
    applied_changes: appliedChanges,
  };
}
