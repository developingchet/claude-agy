/**
 * Applies a migration plan whose plan_id the caller confirmed.
 */

import fs from 'node:fs';
import path from 'node:path';

import { buildMigrationPlan } from './build-plan.mjs';
import { PLAN_ID_PATTERN } from './constants.mjs';
import {
  atomicWriteFileSync,
  deepEqual,
  isRegularFile,
  normalizePathForCompare,
  readJsonSafe,
  safeRealpath,
  sha256Hex,
} from './fs-utils.mjs';
import {
  createBackupSnapshot,
  ensureDirTracked,
  loadManifest,
  recordCreatedFile,
  recordModifiedFile,
  saveManifest,
} from './manifest.mjs';
import { executeNativePluginImports } from './native-import.mjs';
import { buildExcludeList, resolveContainedDestination } from './path-guard.mjs';

export function applyMigrationPlan(options = {}) {
  const plan = buildMigrationPlan(options);
  const providedPlanId = typeof options.planId === 'string' ? options.planId.trim().toLowerCase() : '';

  if (!providedPlanId || !PLAN_ID_PATTERN.test(providedPlanId)) {
    return {
      ok: false,
      exitCode: 1,
      error: `Refusing to --apply without a valid 8-char hex --plan-id. Run dry-run first, review the plan, and pass --plan-id ${plan.plan_id}.`,
      expected_plan_id: plan.plan_id,
      provided_plan_id: providedPlanId || null,
      plan,
    };
  }

  if (providedPlanId !== plan.plan_id) {
    return {
      ok: false,
      exitCode: 1,
      error: `Plan ID mismatch (provided: ${providedPlanId}, current: ${plan.plan_id}). Files changed since dry-run or flags differ; re-run dry-run and confirm the new plan_id.`,
      expected_plan_id: plan.plan_id,
      provided_plan_id: providedPlanId,
      plan,
    };
  }

  const { paths, operations } = plan;
  if (plan.planned_changes.length === 0) {
    return {
      ok: true,
      exitCode: 0,
      plan,
      backup_dir: null,
      applied_changes: [],
    };
  }

  // Backup ALL existing target files OUTSIDE plugins/ before mutating anything
  const allTargetFiles = [
    ...operations.json_merges.map((m) => m.path),
    ...operations.permission_merges.map((pm) => pm.path),
    ...operations.files_to_write.map((f) => f.path),
    ...operations.copied_plugin_files.map((f) => f.target),
    ...operations.agents_md_appends.map((a) => a.path),
  ];

  const backupRecord = createBackupSnapshot(paths.backupsRoot, allTargetFiles, [
    paths.homeDir,
    paths.geminiConfigDir,
    path.dirname(paths.geminiCliSettingsPath),
    ...operations.files_to_write.map((f) => f.containment_root),
    ...operations.agents_md_appends.map((a) => a.containment_root),
  ]);
  const manifest = loadManifest(paths.manifestPath);
  manifest.apply_state = 'in_progress';
  if (backupRecord) {
    manifest.backups.push(backupRecord);
  }
  saveManifest(paths.manifestPath, manifest);

  const appliedChanges = [];
  let nativeBackupRecord = null;

  // Targets that already existed for reasons other than a previous migration stay user-owned:
  // uninstall must never delete a file it merely overwrote. A path already tracked in
  // created_files is migrator-owned (re-run), so it keeps being updated rather than reclassified.
  const preExistingWriteTargets = new Set(
    [
      ...operations.files_to_write.map((f) => f.path),
      ...operations.copied_plugin_files.map((f) => f.target),
    ]
      .filter((target) => isRegularFile(target))
      .map((target) => normalizePathForCompare(target)),
  );
  const isMigratorOwnedFile = (target) => {
    const norm = normalizePathForCompare(target);
    return manifest.created_files.some((rec) => rec && rec.path && normalizePathForCompare(rec.path) === norm);
  };

  try {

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

  // Step 1: JSON merges (skills.json, agents.json)
  // Snapshot pre-existing file status BEFORE mutating so multi-entry merges into a
  // brand-new skills.json all record created_file: true (enabling clean --uninstall).
  const preExistingJsonFiles = new Map();
  for (const merge of operations.json_merges) {
    const norm = normalizePathForCompare(merge.path);
    if (!preExistingJsonFiles.has(norm)) {
      preExistingJsonFiles.set(norm, isRegularFile(merge.path));
    }
  }

  for (const merge of operations.json_merges) {
    const normPath = normalizePathForCompare(merge.path);
    const fileExistedBeforeRun = preExistingJsonFiles.get(normPath) === true;
    const fileExistsNow = isRegularFile(merge.path);
    ensureDirTracked(path.dirname(merge.path), manifest, paths.manifestPath);

    let doc = {};
    if (fileExistsNow) {
      const parsed = readJsonSafe(merge.path, { allowEmptyObject: true });
      if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
        throw new Error(`Cannot merge JSON into unreadable file: ${merge.path}`);
      }
      doc = parsed.data;
    }
    if (!Array.isArray(doc[merge.path_key])) {
      doc[merge.path_key] = [];
    }
    doc[merge.path_key].push(merge.entry);
    atomicWriteFileSync(merge.path, `${JSON.stringify(doc, null, 2)}\n`);

    const alreadyTracked = manifest.modified_json_entries.some(
      (e) =>
        normalizePathForCompare(e.file) === normPath &&
        e.path_key === merge.path_key &&
        deepEqual(e.entry, merge.entry)
    );
    if (!alreadyTracked) {
      manifest.modified_json_entries.push({
        file: merge.path,
        path_key: merge.path_key,
        entry: merge.entry,
        created_file: !fileExistedBeforeRun,
      });
    }
    checkpointManifest();
    appliedChanges.push({ type: 'json_merge', target: merge.path, detail: merge.detail });
  }
  checkpointManifest(true);

  // Step 1b: Safe AGY settings.json permission merges (--apply-permissions deny-ask | all)
  for (const pm of operations.permission_merges) {
    const fileExisted = isRegularFile(pm.path);
    ensureDirTracked(path.dirname(pm.path), manifest, paths.manifestPath);

    let doc = {};
    if (fileExisted) {
      const parsed = readJsonSafe(pm.path, { allowEmptyObject: true });
      if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
        throw new Error(`Cannot merge permissions into unreadable settings file: ${pm.path}`);
      }
      doc = parsed.data;
    }
    if (!doc.permissions || typeof doc.permissions !== 'object' || Array.isArray(doc.permissions)) {
      doc.permissions = {};
    }

    const addedBuckets = { allow: [], ask: [], deny: [] };
    for (const bucket of ['allow', 'ask', 'deny']) {
      const rulesToAdd = Array.isArray(pm[bucket]) ? pm[bucket] : [];
      if (rulesToAdd.length === 0) continue;
      if (!Array.isArray(doc.permissions[bucket])) {
        doc.permissions[bucket] = [];
      }
      const existingSet = new Set(doc.permissions[bucket]);
      for (const r of rulesToAdd) {
        if (!existingSet.has(r)) {
          doc.permissions[bucket].push(r);
          existingSet.add(r);
          addedBuckets[bucket].push(r);
        }
      }
    }

    atomicWriteFileSync(pm.path, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });

    const normTarget = normalizePathForCompare(pm.path);
    let existingRec = manifest.modified_permission_rules.find(
      (rec) => rec && rec.file && normalizePathForCompare(rec.file) === normTarget
    );
    if (!existingRec) {
      existingRec = {
        file: pm.path,
        created_file: !fileExisted,
        allow: [],
        ask: [],
        deny: [],
      };
      manifest.modified_permission_rules.push(existingRec);
    }
    for (const bucket of ['allow', 'ask', 'deny']) {
      if (!Array.isArray(existingRec[bucket])) existingRec[bucket] = [];
      const seen = new Set(existingRec[bucket]);
      for (const r of addedBuckets[bucket]) {
        if (!seen.has(r)) {
          existingRec[bucket].push(r);
          seen.add(r);
        }
      }
    }
    checkpointManifest();
    appliedChanges.push({
      type: 'permission_merge',
      target: pm.path,
      mode: pm.mode,
      allow_added: addedBuckets.allow.length,
      ask_added: addedBuckets.ask.length,
      deny_added: addedBuckets.deny.length,
      detail: pm.detail,
    });
  }
  checkpointManifest(true);

  // Step 2: Text files (plugins/claude-user/*, converted commands, plugin manifests, proposed hooks, notes)
  for (const fileOp of operations.files_to_write) {
    if (fileOp.containment_root) {
      const root = safeRealpath(fileOp.containment_root);
      const contained = resolveContainedDestination(root, fileOp.path);
      if (!contained) {
        throw new Error(`Refusing to write ${fileOp.path}: destination resolves outside ${fileOp.containment_root}`);
      }
    }
    ensureDirTracked(path.dirname(fileOp.path), manifest, paths.manifestPath);
    const writeOpts = path.basename(fileOp.path).toLowerCase() === 'mcp_config.json' ? { mode: 0o600 } : {};
    atomicWriteFileSync(fileOp.path, fileOp.content, writeOpts);
    const hash = sha256Hex(Buffer.from(fileOp.content, 'utf8'));
    const wasPreexisting = preExistingWriteTargets.has(normalizePathForCompare(fileOp.path));
    if (isMigratorOwnedFile(fileOp.path) || !wasPreexisting) {
      recordCreatedFile(manifest, fileOp.path, hash);
    } else {
      recordModifiedFile(manifest, fileOp.path, hash, 'overwritten');
    }
    checkpointManifest();
    appliedChanges.push({
      type: fileOp.action === 'create' ? 'create_file' : 'update_file',
      target: fileOp.path,
      detail: fileOp.detail,
    });
  }
  checkpointManifest(true);

  // Step 3: Copied plugin files
  for (const copyOp of operations.copied_plugin_files) {
    ensureDirTracked(path.dirname(copyOp.target), manifest, paths.manifestPath);
    const buf = fs.readFileSync(copyOp.source);
    atomicWriteFileSync(copyOp.target, buf);
    const hash = sha256Hex(buf);
    const wasPreexisting = preExistingWriteTargets.has(normalizePathForCompare(copyOp.target));
    if (isMigratorOwnedFile(copyOp.target) || !wasPreexisting) {
      recordCreatedFile(manifest, copyOp.target, hash);
    } else {
      recordModifiedFile(manifest, copyOp.target, hash, 'overwritten');
    }
    checkpointManifest();
    appliedChanges.push({
      type: 'copy_file',
      target: copyOp.target,
      source: copyOp.source,
      detail: copyOp.detail,
    });
  }
  checkpointManifest(true);

  // Step 3b: Optional native plugin import (`agy plugin import claude` in isolated temp HOME)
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

  // Step 4: Project AGENTS.md appends (zero symlinks)
  for (const appendOp of operations.agents_md_appends) {
    if (appendOp.containment_root) {
      const root = safeRealpath(appendOp.containment_root);
      const contained = resolveContainedDestination(root, appendOp.path);
      if (!contained) {
        throw new Error(`Refusing to update ${appendOp.path}: destination resolves outside ${appendOp.containment_root}`);
      }
    }
    const fileExisted = isRegularFile(appendOp.path);
    ensureDirTracked(path.dirname(appendOp.path), manifest, paths.manifestPath);

    let nextContent;
    if (fileExisted) {
      const existing = fs.readFileSync(appendOp.path, 'utf8');
      const eol = existing.includes('\r\n') ? '\r\n' : '\n';
      const separator = existing.length === 0 || existing.endsWith('\n') ? '' : eol;
      nextContent = `${existing}${separator}${appendOp.lines.join(eol)}${eol}`;
    } else {
      nextContent = `${appendOp.lines.join('\n')}\n`;
    }

    atomicWriteFileSync(appendOp.path, nextContent);

    for (const line of appendOp.lines) {
      const existsInManifest = manifest.appended_lines.some(
        (a) => normalizePathForCompare(a.file) === normalizePathForCompare(appendOp.path) && a.line === line
      );
      if (!existsInManifest) {
        manifest.appended_lines.push({
          file: appendOp.path,
          line,
          created_file: !fileExisted,
        });
      }
    }
    checkpointManifest();
    appliedChanges.push({
      type: fileExisted ? 'append_agents_md' : 'create_agents_md',
      target: appendOp.path,
      lines: appendOp.lines,
      detail: appendOp.detail,
    });
  }
  checkpointManifest(true);

  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    manifest.apply_state = 'partial';
    try {
      saveManifest(paths.manifestPath, manifest);
    } catch {
      // The manifest itself may be what failed; applied_changes still tells the operator what to inspect.
    }
    const partialBackupDir =
      (backupRecord && backupRecord.backup_dir) ||
      (nativeBackupRecord && nativeBackupRecord.backup_dir) ||
      null;
    return {
      ok: false,
      exitCode: 1,
      apply_state: 'partial',
      error: `Apply stopped partway: ${message}`,
      plan,
      backup_dir: partialBackupDir,
      applied_changes: appliedChanges,
    };
  }

  manifest.last_plan_id = plan.plan_id;
  manifest.apply_state = 'complete';
  saveManifest(paths.manifestPath, manifest);

  const effectiveBackupDir =
    (backupRecord && backupRecord.backup_dir) ||
    (nativeBackupRecord && nativeBackupRecord.backup_dir) ||
    null;

  return {
    ok: true,
    exitCode: 0,
    plan,
    backup_dir: effectiveBackupDir,
    applied_changes: appliedChanges,
  };
}
