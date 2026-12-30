/**
 * Dry-run-first repair of legacy unverified manifest records (`--repair-manifest`).
 * Re-verifies unchanged records against a fresh migration plan, forgets missing
 * entries, and (with `--prune-stale`) backs up and removes unmodified stale
 * files inside migration-owned namespaces while keeping user-edited files intact.
 */

import fs from 'node:fs';
import path from 'node:path';

import { buildMigrationPlan } from './build-plan.mjs';
import { parseOnlyGroups } from './cli-args.mjs';
import { removableNamespaceRoot, unsafeDestinationReason } from './destination-guard.mjs';
import {
  computePlanId,
  normalizePathForCompare,
  sha256Hex,
} from './fs-utils.mjs';
import {
  createBackupSnapshot,
  loadManifest,
  manifestIntegrity,
  saveManifest,
} from './manifest.mjs';
import { restoreMigrationOptions } from './migration-options.mjs';
import { resolveRuntimePaths } from './path-guard.mjs';
import { destinationState } from './sync-classify.mjs';

/**
 * Collect every destination hash the fresh plan would write or confirmed unchanged.
 * @param {Record<string, any>} freshPlan
 * @returns {Map<string, string>}
 */
function buildProducedHashes(freshPlan) {
  /** @type {Map<string, string>} */
  const map = new Map();
  for (const op of freshPlan.operations?.files_to_write || []) {
    map.set(normalizePathForCompare(op.path), sha256Hex(Buffer.from(op.content, 'utf8')));
  }
  for (const op of freshPlan.operations?.copied_plugin_files || []) {
    map.set(normalizePathForCompare(op.target), op.sha256);
  }
  for (const item of freshPlan.unchanged_files || []) {
    if (item && typeof item.target === 'string' && typeof item.sha256 === 'string') {
      map.set(normalizePathForCompare(item.target), item.sha256);
    }
  }
  return map;
}

/**
 * Build a read-only manifest repair plan.
 * @param {Record<string, any>} options
 */
export function buildRepairManifestPlan(options = {}) {
  const paths = resolveRuntimePaths(options);
  if (!fs.existsSync(paths.manifestPath)) {
    return { ok: /** @type {const} */ (false), exitCode: 1, error: `No migration manifest found at ${paths.manifestPath}.` };
  }
  const manifest = loadManifest(paths);
  if (manifest.apply_state !== 'complete') {
    return {
      ok: /** @type {const} */ (false),
      exitCode: 1,
      error: `Manifest apply_state is "${manifest.apply_state}" (expected "complete"). Complete a normal migration first.`,
    };
  }
  const integrity = manifestIntegrity(manifest);
  /** @type {Record<string, any>} */
  let recordedOpts = {};
  if (manifest.migration_options) {
    try {
      recordedOpts = restoreMigrationOptions(manifest.migration_options, parseOnlyGroups, paths.homeDir);
    } catch (err) {
      return { ok: /** @type {const} */ (false), exitCode: 1, error: `Cannot restore recorded migration flags: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  const freshPlan = buildMigrationPlan({
    ...options,
    ...recordedOpts,
    home: options.home,
    geminiConfig: options.geminiConfig,
    geminiSettings: options.geminiSettings,
    apply: false,
    sync: false,
    repairManifest: false,
    pruneStale: false,
  });
  const produced = buildProducedHashes(freshPlan);
  const planRepos = Array.isArray(recordedOpts.projects) ? recordedOpts.projects : [];
  const pruneStale = options.pruneStale === true;

  const reverified = [];
  const forgotten = [];
  const removals = [];
  const staleUnverified = [];
  const manualReview = [];
  const youCheck = [];
  const plannedChanges = [];

  for (const listName of ['created_files', 'modified_files']) {
    const records = Array.isArray(manifest[listName]) ? manifest[listName] : [];
    for (const rec of records) {
      if (!rec || typeof rec.path !== 'string') continue;
      if (!rec.unverified && integrity.status === 'verified') continue;
      const norm = normalizePathForCompare(rec.path);
      const state = destinationState(rec.path);
      if (state.kind === 'missing') {
        forgotten.push({ list: listName, path: rec.path });
        plannedChanges.push({
          type: 'forget_missing',
          target: rec.path,
          detail: `Drop missing record from ${listName}`,
        });
        continue;
      }
      if (state.kind !== 'file') {
        manualReview.push({ path: rec.path, list: listName, reason: 'destination is not a regular file (symlink or directory)' });
        continue;
      }
      const freshHash = produced.get(norm);
      if (freshHash) {
        if (state.sha256 === freshHash) {
          reverified.push({ list: listName, path: rec.path, sha256: freshHash });
          plannedChanges.push({
            type: 'reverify_record',
            target: rec.path,
            new_sha256: freshHash,
            detail: `Clear unverified mark: on-disk content matches current conversion (${freshHash.slice(0, 12)})`,
          });
        } else {
          manualReview.push({ path: rec.path, list: listName, reason: 'on-disk content differs from current conversion (possible user edit)' });
        }
        continue;
      }
      if (listName !== 'created_files') {
        manualReview.push({ path: rec.path, list: listName, reason: 'modified user file is no longer produced by the plan; kept intact' });
        continue;
      }
      const refusal = unsafeDestinationReason(rec.path, paths);
      const namespace = removableNamespaceRoot(rec.path, paths, planRepos);
      if (refusal || !namespace) {
        manualReview.push({
          path: rec.path,
          list: listName,
          reason: refusal || 'outside removable migration-owned plugin namespaces',
        });
        continue;
      }
      if (pruneStale) {
        removals.push({ path: rec.path, sha256: state.sha256, containment_root: namespace });
        plannedChanges.push({
          type: 'remove_stale_file',
          target: rec.path,
          current_sha256: state.sha256,
          detail: 'Back up and remove stale unverified file no longer produced by the migration plan',
        });
      } else {
        staleUnverified.push({ path: rec.path, current_sha256: state.sha256 });
        youCheck.push({
          category: 'repair_stale_unverified',
          target: rec.path,
          message: `${rec.path}: stale unverified file no longer produced by the migration plan. Re-run with --repair-manifest --prune-stale to back up and remove it.`,
        });
      }
    }
  }

  const planId = computePlanId({
    mode: 'repair-manifest',
    integrity: integrity.status,
    prune_stale: pruneStale,
    reverified: reverified.map((r) => ({ list: r.list, path: r.path, sha256: r.sha256 })),
    forgotten: forgotten.map((f) => ({ list: f.list, path: f.path })),
    removals: removals.map((r) => ({ path: r.path, sha256: r.sha256, containment_root: r.containment_root })),
  });

  return {
    ok: /** @type {const} */ (true),
    plan_id: planId,
    manifest_integrity: integrity.status,
    prune_stale: pruneStale,
    reverified,
    forgotten,
    removals,
    stale_unverified: staleUnverified,
    manual_review: manualReview,
    you_check: youCheck,
    planned_changes: plannedChanges,
    paths,
  };
}

/**
 * Remove empty parent directories strictly below `containmentRoot`.
 * @param {string} startDir
 * @param {string} containmentRoot
 */
function pruneEmptyDirs(startDir, containmentRoot) {
  const rootNorm = normalizePathForCompare(containmentRoot);
  const removed = [];
  let cursor = path.resolve(startDir);
  for (let i = 0; i < 16; i += 1) {
    const curNorm = normalizePathForCompare(cursor);
    if (curNorm === rootNorm || !curNorm.startsWith(rootNorm)) break;
    try {
      const entries = fs.readdirSync(cursor);
      if (entries.length > 0) break;
      fs.rmdirSync(cursor);
      removed.push(cursor);
    } catch {
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return removed;
}

/**
 * Apply a previously previewed `--repair-manifest` plan.
 * @param {Record<string, any>} options
 */
export function applyRepairManifestPlan(options = {}) {
  const plan = buildRepairManifestPlan(options);
  if (!plan.ok) return plan;
  if (!options.planId) {
    return {
      ok: /** @type {const} */ (false),
      exitCode: 1,
      error: `--apply requires --plan-id <id> from the dry-run (current plan_id: ${plan.plan_id}).`,
      plan,
    };
  }
  if (String(options.planId).toLowerCase() !== plan.plan_id) {
    return {
      ok: /** @type {const} */ (false),
      exitCode: 1,
      error: `plan_id mismatch: provided "${options.planId}", expected "${plan.plan_id}". Re-run --repair-manifest and review.`,
      expected_plan_id: plan.plan_id,
      provided_plan_id: options.planId,
      plan,
    };
  }

  // Re-verify every removal target before writing/deleting anything.
  for (const rem of plan.removals) {
    const refusal = unsafeDestinationReason(rem.path, plan.paths);
    if (refusal) {
      return { ok: /** @type {const} */ (false), exitCode: 1, error: `Refusing removal of ${rem.path}: ${refusal}.`, plan };
    }
    const state = destinationState(rem.path);
    if (state.kind !== 'file' || state.sha256 !== rem.sha256) {
      return { ok: /** @type {const} */ (false), exitCode: 1, error: `${rem.path} changed since the dry-run; re-run --repair-manifest.`, plan };
    }
  }

  const manifest = loadManifest(plan.paths);
  /** @type {string | null} */
  let backupDir = null;
  if (plan.removals.length > 0) {
    const roots = [
      ...new Set([
        plan.paths.homeDir,
        plan.paths.geminiConfigDir,
        path.dirname(plan.paths.geminiCliSettingsPath),
        ...plan.removals.map((r) => r.containment_root),
      ].filter(Boolean)),
    ];
    const snap = createBackupSnapshot(plan.paths.backupsRoot, plan.removals.map((r) => r.path), roots);
    if (snap) {
      manifest.backups.push(snap);
      backupDir = snap.backup_dir;
    }
  }

  const appliedChanges = [];
  const removedDirs = [];
  const forgottenSet = new Set(plan.forgotten.map((f) => `${f.list}\0${normalizePathForCompare(f.path)}`));
  const removalSet = new Set(plan.removals.map((r) => normalizePathForCompare(r.path)));
  const reverifiedMap = new Map(plan.reverified.map((r) => [`${r.list}\0${normalizePathForCompare(r.path)}`, r.sha256]));

  for (const rem of plan.removals) {
    fs.unlinkSync(rem.path);
    appliedChanges.push({ type: 'remove_stale_file', target: rem.path, sha256: rem.sha256 });
    removedDirs.push(...pruneEmptyDirs(path.dirname(rem.path), rem.containment_root));
  }

  for (const listName of ['created_files', 'modified_files']) {
    const next = [];
    for (const rec of Array.isArray(manifest[listName]) ? manifest[listName] : []) {
      if (!rec || typeof rec.path !== 'string') continue;
      const norm = normalizePathForCompare(rec.path);
      const key = `${listName}\0${norm}`;
      if (forgottenSet.has(key)) {
        appliedChanges.push({ type: 'forget_missing', target: rec.path });
        continue;
      }
      if (listName === 'created_files' && removalSet.has(norm)) {
        continue;
      }
      const nextHash = reverifiedMap.get(key);
      if (nextHash) {
        const updated = { ...rec, sha256: nextHash };
        delete updated.unverified;
        next.push(updated);
        appliedChanges.push({ type: 'reverify_record', target: rec.path, sha256: nextHash });
      } else {
        next.push(rec);
      }
    }
    manifest[listName] = next;
  }

  manifest.last_plan_id = plan.plan_id;
  saveManifest(plan.paths.manifestPath, manifest);

  return {
    ok: /** @type {const} */ (true),
    plan,
    applied_changes: appliedChanges,
    removed_dirs: [...new Set(removedDirs)],
    backup_dir: backupDir,
  };
}
