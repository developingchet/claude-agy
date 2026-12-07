/**
 * Plans and applies the restoration of one backup.
 */

import fs from 'node:fs';
import path from 'node:path';

import { PLAN_ID_PATTERN } from './constants.mjs';
import {
  atomicWriteFileSync,
  computePlanId,
  isRegularFile,
  normalizePathForCompare,
  sha256Hex,
} from './fs-utils.mjs';
import { assertSafeDestination, unsafeDestinationReason } from './destination-guard.mjs';
import { createBackupSnapshot, loadManifest, manifestIntegrity, manifestTrustProblem, saveManifest } from './manifest.mjs';
import {
  canonicalAbsolutePath,
  resolveContainedDestination,
  resolveContainedRealpath,
  resolveRuntimePaths,
} from './path-guard.mjs';
import { findBackupRecord, listBackupRecords } from './status.mjs';

/**
 * @typedef {object} RestoreFile
 * @property {string} path
 * @property {string | null} real_path
 * @property {string} backup_path
 * @property {string | null} owning_root
 * @property {string | null} current_sha256
 * @property {string | null} backup_sha256
 * @property {string | null} expected_sha256  the hash the signed manifest recorded for the backup
 * @property {number | null} mode
 * @property {'restore' | 'skip'} action
 * @property {string | null} reason
 */

/**
 * @typedef {object} RestorePlan
 * @property {true} ok
 * @property {ReturnType<typeof resolveRuntimePaths>} paths
 * @property {string} backup_id
 * @property {string} backup_dir
 * @property {string} plan_id
 * @property {{ restore_files: RestoreFile[] }} operations
 * @property {Array<{ type: string, target: string, detail: string }>} planned_changes
 * @property {number} restorable_count
 * @property {'verified' | 'unverified' | 'absent'} manifest_integrity
 * @property {Array<{ category: string, target: string, message: string }>} compatibility_warnings
 * @property {string} manifest_path
 */

/** @typedef {{ ok: false, exitCode: number, error: string, available_backups: string[] }} RestoreLookupFailure */

/**
 * A restore that did not run or stopped partway; which fields are set
 * depends on how far it got.
 *
 * @typedef {object} RestoreResult
 * @property {false} ok
 * @property {number} [exitCode]
 * @property {string} [error]
 * @property {string[]} [available_backups]
 * @property {string} [backup_id]
 * @property {string} [backup_dir]
 * @property {string} [plan_id]
 * @property {string} [manifest_path]
 * @property {string} [expected_plan_id]
 * @property {string | null} [provided_plan_id]
 * @property {'partial'} [apply_state]
 * @property {Array<{ type: string, target: string, from: string }>} [applied_changes]
 * @property {string | null} [backup_of_restore]
 */

/**
 * @typedef {RestorePlan & { applied_changes: Array<{ type: string, target: string, from: string }>, backup_of_restore: string | null }} RestoreApplied
 */

/**
 * Why a backup record carries no hash the signed manifest vouches for.
 * @param {Record<string, any>} record  a record from listBackupRecords
 */
function unverifiedBackupWhy(record) {
  if (record.source === 'index') return 'it is listed only in its own backup-index.json, not in the signed manifest';
  return 'the manifest that lists it could not be verified, or it was taken before backups recorded a hash';
}

/**
 * @param {Record<string, any>} [options]  parsed CLI options
 * @returns {RestorePlan | RestoreLookupFailure}
 */
export function buildRestorePlan(options = {}) {
  const paths = resolveRuntimePaths(options);
  const records = listBackupRecords(paths);
  const manifest = loadManifest(paths);
  const integrity = manifestIntegrity(manifest).status;
  const trustProblem = manifestTrustProblem(manifest, paths.manifestPath);
  const { record, matches } = findBackupRecord(records, options.restore);
  if (!record) {
    const detail = matches.length > 1
      ? `Backup ID "${options.restore}" is ambiguous: ${matches.map((m) => m.id).join(', ')}`
      : `Backup ID "${options.restore}" was not found.`;
    return {
      ok: false,
      exitCode: 1,
      error: `${detail} Run --status to list available backup IDs.`,
      available_backups: records.map((r) => r.id),
    };
  }

  const backupsRoot = canonicalAbsolutePath(paths.backupsRoot);
  // Restores are confined to the roots recorded with the backup at creation
  // time. Backups from before roots were recorded fall back to the standard
  // migration roots plus the file's own directory, which still binds the exact
  // destination into the plan ID. Every root and target is canonicalized, so a
  // symlinked parent cannot redirect the restore outside its recorded root.
  const defaultRoots = [paths.homeDir, paths.geminiConfigDir, path.dirname(paths.geminiCliSettingsPath)]
    .map((root) => canonicalAbsolutePath(root));
  const recordedRoots = (record.roots || [])
    .map((root) => path.resolve(root))
    .filter((root) => path.isAbsolute(root) && path.dirname(root) !== root);
  // A recorded root was canonical at backup time. If it now resolves through a
  // different real path, a symlinked parent changed after the backup; fail
  // closed rather than restore into the new target.
  const recordedRootsChanged = recordedRoots.some(
    (root) => normalizePathForCompare(canonicalAbsolutePath(root)) !== normalizePathForCompare(root)
  );
  const restoreRoots = recordedRoots.length > 0
    ? (recordedRootsChanged ? [] : recordedRoots)
    : defaultRoots;
  /** @type {RestoreFile[]} */
  const restoreFiles = [];
  for (const file of record.files) {
    const original = path.resolve(file.original);
    const backupPath = resolveContainedRealpath(backupsRoot, path.resolve(file.backup));
    /** @type {string | null} */
    let owningRoot = null;
    /** @type {string | null} */
    let realOriginal = null;
    for (const root of restoreRoots) {
      const candidate = resolveContainedDestination(root, original);
      if (candidate) {
        owningRoot = root;
        realOriginal = candidate;
        break;
      }
    }
    if (!owningRoot && recordedRoots.length === 0) {
      const fallbackRoot = canonicalAbsolutePath(path.dirname(original));
      const candidate = resolveContainedDestination(fallbackRoot, original);
      if (candidate) {
        owningRoot = fallbackRoot;
        realOriginal = candidate;
      }
    }
    const backupContained = typeof backupPath === 'string' && backupPath !== '' && isRegularFile(backupPath);
    const currentStat = realOriginal && isRegularFile(realOriginal) ? fs.statSync(realOriginal) : null;
    const currentHash = currentStat && realOriginal ? sha256Hex(fs.readFileSync(realOriginal)) : null;
    const recordedMode = Number.isInteger(file.mode) ? file.mode & 0o777 : null;
    const restoreMode = process.platform === 'win32' ? null : recordedMode ?? 0o600;
    // Backup indexes and recorded roots live in the writable AGY profile, so
    // the original must also be a fixed migration destination.
    const destinationRefusal = unsafeDestinationReason(original, paths);
    const backupHash = backupContained ? sha256Hex(fs.readFileSync(backupPath)) : null;
    const expectedHash = typeof file.signed_sha256 === 'string' ? file.signed_sha256 : null;
    /** @type {string | null} */
    let reason = null;
    if (!backupContained) {
      reason = 'backup file is missing or outside the migration backup directory';
    } else if (destinationRefusal) {
      reason = `original path is not a migration destination: ${destinationRefusal}`;
    } else if (!owningRoot || !realOriginal) {
      reason = 'original path is outside the roots recorded for this backup';
    } else if (!expectedHash) {
      reason = `the backup is unverified (${unverifiedBackupWhy(record)}); check ${backupPath} and copy it to ${original} by hand if it is the content you want`;
    } else if (backupHash !== expectedHash) {
      reason = `the backup no longer matches the hash recorded when it was taken (recorded ${expectedHash.slice(0, 12)}, now ${String(backupHash).slice(0, 12)})`;
    }
    restoreFiles.push({
      path: original,
      real_path: realOriginal,
      backup_path: backupPath || path.resolve(file.backup),
      owning_root: owningRoot,
      current_sha256: currentHash,
      backup_sha256: backupHash,
      expected_sha256: expectedHash,
      mode: restoreMode,
      action: reason ? 'skip' : 'restore',
      reason,
    });
  }
  restoreFiles.sort((a, b) => a.path.localeCompare(b.path));

  const planId = computePlanId({
    mode: 'restore',
    manifest_integrity: integrity,
    backup_id: record.id,
    files: restoreFiles.map((f) => ({
      path: f.path,
      real_path: f.real_path,
      backup_path: f.backup_path,
      owning_root: f.owning_root,
      current_sha256: f.current_sha256,
      backup_sha256: f.backup_sha256,
      expected_sha256: f.expected_sha256,
      mode: f.mode,
      action: f.action,
    })),
  });

  const restorable = restoreFiles.filter((f) => f.action === 'restore');
  return {
    ok: true,
    paths,
    backup_id: record.id,
    backup_dir: record.backup_dir,
    plan_id: planId,
    operations: { restore_files: restoreFiles },
    planned_changes: restoreFiles.map((f) => ({
      type: f.action === 'restore' ? 'restore_file' : 'skip_restore',
      target: f.path,
      detail: f.action === 'restore'
        ? `Restore from ${record.id}`
        : `Skipped: ${f.reason}`,
    })),
    restorable_count: restorable.length,
    manifest_integrity: integrity,
    compatibility_warnings: [
      ...(trustProblem
        ? [{
          category: 'manifest_integrity',
          target: paths.manifestPath,
          message: `${trustProblem}, so the backups it lists cannot be verified and are not restored.`,
        }]
        : []),
      ...restoreFiles.filter((f) => f.action === 'skip' && f.backup_sha256 !== null && f.expected_sha256 !== f.backup_sha256).map((f) => ({
        category: 'backup_unverified',
        target: f.path,
        message: `Not restored: ${f.reason}.`,
      })),
    ],
    manifest_path: paths.manifestPath,
  };
}

/**
 * @param {Record<string, any>} [options]  parsed CLI options
 * @returns {RestoreResult | RestoreApplied}
 */
export function applyRestorePlan(options = {}) {
  const plan = buildRestorePlan(options);
  if (!plan.ok) return plan;

  const providedPlanId = typeof options.planId === 'string' ? options.planId.trim().toLowerCase() : '';
  if (!providedPlanId || !PLAN_ID_PATTERN.test(providedPlanId)) {
    return {
      ...plan,
      ok: false,
      exitCode: 1,
      error: `Refusing to --restore --apply without a valid 8-char hex --plan-id. Run --restore ${plan.backup_id} first, then pass --plan-id ${plan.plan_id}.`,
      expected_plan_id: plan.plan_id,
      provided_plan_id: providedPlanId || null,
    };
  }
  if (providedPlanId !== plan.plan_id) {
    return {
      ...plan,
      ok: false,
      exitCode: 1,
      error: `Restore Plan ID mismatch (provided: ${providedPlanId}, current: ${plan.plan_id}). Re-run --restore ${plan.backup_id} and confirm the new plan_id.`,
      expected_plan_id: plan.plan_id,
      provided_plan_id: providedPlanId,
    };
  }

  const restorable = plan.operations.restore_files.filter((f) => f.action === 'restore');
  if (restorable.length === 0) {
    return { ...plan, applied_changes: [], backup_of_restore: null };
  }

  const paths = plan.paths;
  const manifest = loadManifest(paths);
  const safety = createBackupSnapshot(
    paths.backupsRoot,
    restorable.map((f) => f.path),
    restorable.map((f) => f.owning_root)
  );
  if (safety) {
    manifest.backups.push(safety);
    saveManifest(paths.manifestPath, manifest);
  }

  const appliedChanges = [];
  const backupsRoot = canonicalAbsolutePath(paths.backupsRoot);
  try {
    for (const file of restorable) {
      // The plan bound the real destination root, both hashes and the file
      // mode. Re-check them now so a file changed after the plan was shown, a
      // symlinked parent, or a tampered backup index cannot redirect a write.
      if (!file.owning_root || !file.real_path) {
        throw new Error(`Refusing to restore ${file.path}: no recorded destination root`);
      }
      assertSafeDestination(file.path, paths, 'restore');
      const owningRoot = canonicalAbsolutePath(file.owning_root);
      if (normalizePathForCompare(owningRoot) !== normalizePathForCompare(file.owning_root)) {
        throw new Error(`Refusing to restore ${file.path}: destination root changed since the plan was built`);
      }
      const realTarget = resolveContainedDestination(owningRoot, file.path);
      if (!realTarget || normalizePathForCompare(realTarget) !== normalizePathForCompare(file.real_path)) {
        throw new Error(`Refusing to restore ${file.path}: destination changed since the plan was built`);
      }
      const backupPath = resolveContainedRealpath(backupsRoot, file.backup_path);
      if (!backupPath || normalizePathForCompare(backupPath) !== normalizePathForCompare(file.backup_path)) {
        throw new Error(`Refusing to restore ${file.path}: backup path changed since the plan was built`);
      }
      if (!isRegularFile(backupPath)) {
        throw new Error(`Refusing to restore ${file.path}: backup file is missing`);
      }
      const backupHash = sha256Hex(fs.readFileSync(backupPath));
      if (backupHash !== file.backup_sha256) {
        throw new Error(`Refusing to restore ${file.path}: backup file changed since the plan was built`);
      }
      if (!file.expected_sha256 || backupHash !== file.expected_sha256) {
        throw new Error(`Refusing to restore ${file.path}: backup does not match the hash the signed manifest recorded`);
      }
      const currentHash = isRegularFile(realTarget) ? sha256Hex(fs.readFileSync(realTarget)) : null;
      if (currentHash !== file.current_sha256) {
        throw new Error(`Refusing to restore ${file.path}: target changed since the plan was built`);
      }
      atomicWriteFileSync(
        realTarget,
        fs.readFileSync(backupPath),
        process.platform !== 'win32' && file.mode !== null && file.mode !== undefined ? { mode: file.mode } : {}
      );
      appliedChanges.push({ type: 'restore_file', target: realTarget, from: backupPath });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ...plan,
      ok: false,
      exitCode: 1,
      apply_state: 'partial',
      error: `Restore stopped partway: ${message}`,
      applied_changes: appliedChanges,
      backup_of_restore: safety ? safety.backup_dir : null,
    };
  }

  return {
    ...plan,
    applied_changes: appliedChanges,
    backup_of_restore: safety ? safety.backup_dir : null,
  };
}
