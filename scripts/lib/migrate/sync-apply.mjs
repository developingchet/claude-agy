/**
 * Applies a confirmed `--sync` plan with the same backups, atomic writes and
 * manifest records as a migration, then removes the files whose source is gone.
 */

import fs from 'node:fs';
import path from 'node:path';

import { executeMigrationPlan, verifyPlanId } from './apply.mjs';
import { removableNamespaceRoot } from './destination-guard.mjs';
import {
  deepEqual,
  normalizePathForCompare,
  rmdirWithRetrySync,
  safeRealpath,
  unlinkWithRetrySync,
} from './fs-utils.mjs';
import { loadManifest, reverifyRecord, saveManifest } from './manifest.mjs';
import { recordMigrationOptions } from './migration-options.mjs';
import { isInsideRoot } from './path-guard.mjs';
import { destinationState, stateFingerprint } from './sync-classify.mjs';
import { buildSyncPlan } from './sync-plan.mjs';

/**
 * A check that a target still matches the state the plan bound for it.
 * @param {Map<string, { path: string, sha256: string | null }>} expected
 */
function createUnchangedAssertion(expected) {
  return (target) => {
    const bound = expected.get(normalizePathForCompare(target));
    if (!bound) return;
    if (stateFingerprint(destinationState(target)) !== bound.sha256) {
      throw new Error(`${target} changed after the --sync plan was built; run --sync again and review the new plan`);
    }
  };
}

function changedSincePlan(expected) {
  const changed = [];
  for (const bound of expected.values()) {
    if (stateFingerprint(destinationState(bound.path)) !== bound.sha256) changed.push(bound.path);
  }
  return changed;
}

function dirKeys(dirPath) {
  return [normalizePathForCompare(dirPath), normalizePathForCompare(safeRealpath(dirPath))];
}

function isRealDirectory(dirPath) {
  try {
    return fs.lstatSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

// Remove the now-empty directories migration created above a removed file,
// stopping at the first directory that is not empty, not migration-created or
// outside the file's migration-owned namespace (created_dirs comes from the
// manifest and is not trusted to bound the walk).
function removeEmptyCreatedDirs(filePath, namespace, manifest, appliedChanges) {
  const namespaceReal = safeRealpath(namespace);
  let createdDirs = new Set(manifest.created_dirs.flatMap((d) => dirKeys(d)));
  let cursor = path.dirname(filePath);
  while (
    isInsideRoot(namespaceReal, safeRealpath(cursor))
    && dirKeys(cursor).some((key) => createdDirs.has(key))
    && isRealDirectory(cursor)
  ) {
    if (fs.readdirSync(cursor).length > 0) return;
    const removedKeys = new Set(dirKeys(cursor));
    rmdirWithRetrySync(cursor);
    manifest.created_dirs = manifest.created_dirs.filter((d) => !dirKeys(d).some((key) => removedKeys.has(key)));
    createdDirs = new Set(manifest.created_dirs.flatMap((d) => dirKeys(d)));
    appliedChanges.push({ type: 'remove_dir', target: cursor });
    const parent = path.dirname(cursor);
    if (parent === cursor) return;
    cursor = parent;
  }
}

function dropCreatedRecord(manifest, filePath) {
  const norm = normalizePathForCompare(filePath);
  manifest.created_files = manifest.created_files.filter((rec) => !rec || normalizePathForCompare(rec.path) !== norm);
}

function createRemovalStep(plan, assertUnchanged) {
  const { operations, paths } = plan;
  const manifestPath = paths.manifestPath;
  return (manifest, appliedChanges) => {
    for (const removal of operations.removals) {
      assertUnchanged(removal.path);
      const namespace = removableNamespaceRoot(removal.path, paths, plan.plan_repos);
      if (!namespace || normalizePathForCompare(namespace) !== normalizePathForCompare(removal.containment_root)) {
        throw new Error(`Refusing to remove ${removal.path}: it is no longer in a migration-owned directory with no link on the way`);
      }
      unlinkWithRetrySync(removal.path);
      dropCreatedRecord(manifest, removal.path);
      appliedChanges.push({ type: 'remove_file', target: removal.path });
      removeEmptyCreatedDirs(removal.path, namespace, manifest, appliedChanges);
      saveManifest(manifestPath, manifest);
    }
    for (const record of operations.forgotten) {
      dropCreatedRecord(manifest, record.path);
      appliedChanges.push({ type: 'drop_manifest_record', target: record.path });
    }
    for (const record of operations.reverified) {
      assertUnchanged(record.path);
      reverifyRecord(manifest, record.path, record.sha256);
      appliedChanges.push({ type: 'reverify_record', target: record.path });
    }
    if (plan.selection) manifest.sync_selection = plan.selection.stored;
    saveManifest(manifestPath, manifest);
  };
}

/**
 * @param {Record<string, any>} options  parsed CLI options with sync: true
 */
export function applySyncPlan(options = {}) {
  const plan = buildSyncPlan(options);
  if (!plan.ok) return plan;
  const refusal = verifyPlanId(plan, options, {
    missing: 'Refusing to --sync --apply without a valid 8-char hex --plan-id. Run --sync first, review the plan, and pass',
    mismatch: 'Claude Code sources, migrated destinations or flags changed since the --sync dry-run; review the new plan and confirm its plan_id.',
  });
  if (refusal) return refusal;
  if (plan.planned_changes.length === 0) {
    let selectionRecorded = false;
    let optionsRecorded = false;
    const manifest = (plan.selection?.changed || plan.record_options) ? loadManifest(plan.paths) : null;
    if (manifest && plan.selection && plan.selection.changed) {
      manifest.sync_selection = plan.selection.stored;
      selectionRecorded = true;
    }
    if (manifest && plan.record_options && !deepEqual(manifest.migration_options, plan.record_options)) {
      recordMigrationOptions(manifest, plan.record_options);
      optionsRecorded = true;
    }
    if (manifest && (selectionRecorded || optionsRecorded)) {
      saveManifest(plan.paths.manifestPath, manifest);
    }
    return { ok: true, exitCode: 0, plan, backup_dir: null, applied_changes: [], selection_recorded: selectionRecorded };
  }

  // The plan was rebuilt from live state a moment ago; check once more right
  // before the first write so nothing is written over a change made since.
  const changed = changedSincePlan(plan.expected_hashes);
  if (changed.length > 0) {
    return {
      ok: false,
      exitCode: 1,
      error: `Nothing was written: ${changed.join(', ')} changed after the --sync plan was built. Run --sync again and review the new plan.`,
      plan,
    };
  }

  const assertUnchanged = createUnchangedAssertion(plan.expected_hashes);
  const pruneTargets = [
    ...(plan.operations.json_entry_removals || []).map((j) => j.file),
    ...(plan.operations.permission_rule_removals || []).map((p) => p.path),
    ...(plan.operations.agents_line_removals || []).map((a) => a.file),
  ];
  return executeMigrationPlan(plan, plan.options, {
    recordOptions: plan.record_options,
    extraBackupTargets: [...plan.operations.removals.map((r) => r.path), ...pruneTargets],
    assertUnchanged,
    afterSteps: createRemovalStep(plan, assertUnchanged),
  });
}
