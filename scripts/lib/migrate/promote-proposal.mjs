/**
 * Dry-run-first, reversible promotion of validated assisted hook proposals
 * (`<stateDir>/proposals/<proposalId>/proposed/`) into a migrated AGY plugin
 * directory. Only `hooks.proposed.json`, `hook-bridge.json`, and the repository
 * `hook-bridge.mjs` are staged: active `hooks.json` is never written, hooks
 * stay strictly `"enabled": false`, and `proposed/permissions.json` is never
 * auto-merged.
 */

import fs from 'node:fs';
import path from 'node:path';

import { validateAssistProposals } from './assist.mjs';
import { HOOK_BRIDGE_SCRIPT_PATH, PLAN_ID_PATTERN } from './constants.mjs';
import { assertSafeDestination, unsafeDestinationReason } from './destination-guard.mjs';
import {
  atomicWriteFileSync,
  computePlanId,
  isRegularFile,
  normalizePathForCompare,
  sha256Hex,
} from './fs-utils.mjs';
import {
  createBackupSnapshot,
  loadManifest,
  recordCreatedFile,
  recordModifiedFile,
  saveManifest,
} from './manifest.mjs';
import { resolveRuntimePaths } from './path-guard.mjs';

const PLUGIN_SLUG_RE = /^claude-[a-z0-9-]+$/;

/**
 * @param {string} filePath
 * @returns {string | null}
 */
function currentFileHash(filePath) {
  if (!isRegularFile(filePath)) return null;
  try {
    return sha256Hex(fs.readFileSync(filePath));
  } catch {
    return null;
  }
}

/**
 * Build a read-only promotion plan for a validated assisted proposal.
 * @param {Record<string, any>} options
 */
export function buildPromoteProposalPlan(options = {}) {
  const paths = resolveRuntimePaths(options);
  const proposalId = typeof options.promoteProposal === 'string' ? options.promoteProposal.trim().toLowerCase() : '';
  if (!proposalId || !PLAN_ID_PATTERN.test(proposalId)) {
    return { ok: /** @type {const} */ (false), exitCode: 1, error: `--promote-proposal requires an 8-char hex proposal ID (got "${options.promoteProposal || ''}").` };
  }
  const proposalsDir = path.join(paths.stateDir, 'proposals', proposalId);
  const proposedDir = path.join(proposalsDir, 'proposed');
  const hooksPath = path.join(proposedDir, 'hooks.proposed.json');
  const bridgeConfigPath = path.join(proposedDir, 'hook-bridge.json');
  if (!isRegularFile(hooksPath)) {
    return { ok: /** @type {const} */ (false), exitCode: 1, error: `Proposal ${proposalId} has no proposed/hooks.proposed.json at ${hooksPath}.` };
  }
  if (!isRegularFile(bridgeConfigPath)) {
    return { ok: /** @type {const} */ (false), exitCode: 1, error: `Proposal ${proposalId} has no proposed/hook-bridge.json at ${bridgeConfigPath}.` };
  }

  const validation = validateAssistProposals(proposalsDir, { runFixtures: false });
  if (!validation.ok) {
    return {
      ok: /** @type {const} */ (false),
      exitCode: 1,
      error: `Proposal ${proposalId} failed validation: ${validation.errors.join('; ')}`,
      validation_errors: validation.errors,
    };
  }

  /** @type {Record<string, any>} */
  const hooksDoc = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  const hookIds = Object.keys(hooksDoc).filter((key) => key !== '_warning');
  if (hookIds.length !== 1) {
    return {
      ok: /** @type {const} */ (false),
      exitCode: 1,
      error: `Proposal ${proposalId} must target exactly one claude-* plugin definition in hooks.proposed.json (found ${hookIds.length}: ${hookIds.join(', ') || 'none'}).`,
    };
  }
  const targetPluginName = hookIds[0];
  if (!PLUGIN_SLUG_RE.test(targetPluginName)) {
    return {
      ok: /** @type {const} */ (false),
      exitCode: 1,
      error: `Proposal ${proposalId} hook definition "${targetPluginName}" is not a valid claude-* plugin slug.`,
    };
  }
  if (hooksDoc[targetPluginName]?.enabled !== false) {
    return {
      ok: /** @type {const} */ (false),
      exitCode: 1,
      error: `Proposal ${proposalId} hook definition "${targetPluginName}" must keep "enabled": false.`,
    };
  }

  const targetPluginDir = path.join(paths.pluginsDir, targetPluginName);
  const pluginRefusal = unsafeDestinationReason(path.join(targetPluginDir, 'hooks.proposed.json'), paths);
  if (pluginRefusal) {
    return { ok: /** @type {const} */ (false), exitCode: 1, error: `Refusing to promote into ${targetPluginDir}: ${pluginRefusal}.` };
  }

  const hooksContent = fs.readFileSync(hooksPath, 'utf8');
  const bridgeConfigContent = fs.readFileSync(bridgeConfigPath, 'utf8');
  const bridgeScriptContent = fs.readFileSync(HOOK_BRIDGE_SCRIPT_PATH, 'utf8');
  const usesSharedUserBridge = targetPluginName !== 'claude-user'
    && /\bnode\s+\.\.\/claude-user\/hook-bridge\.mjs\b/.test(hooksContent);
  const bridgeDest = usesSharedUserBridge
    ? path.resolve(path.join(paths.pluginsDir, 'claude-user', 'hook-bridge.mjs'))
    : path.resolve(path.join(targetPluginDir, 'hook-bridge.mjs'));
  const staged = [
    { dest: path.resolve(path.join(targetPluginDir, 'hooks.proposed.json')), name: 'hooks.proposed.json', content: hooksContent, category: targetPluginName === 'claude-user' ? 'user_hooks' : 'plugin_hooks' },
    { dest: path.resolve(path.join(targetPluginDir, 'hook-bridge.json')), name: 'hook-bridge.json', content: bridgeConfigContent, category: targetPluginName === 'claude-user' ? 'hook_bridge_config' : 'plugin_hook_bridge_config' },
    { dest: bridgeDest, name: 'hook-bridge.mjs', content: bridgeScriptContent, category: (targetPluginName === 'claude-user' || usesSharedUserBridge) ? 'hook_bridge' : 'plugin_hook_bridge' },
  ];

  const filesToWrite = [];
  const plannedChanges = [];
  const warnings = [];
  for (const item of staged) {
    const dest = item.dest;
    const refusal = unsafeDestinationReason(dest, paths);
    if (refusal) {
      return { ok: /** @type {const} */ (false), exitCode: 1, error: `Refusing destination ${dest}: ${refusal}.` };
    }
    const nextHash = sha256Hex(Buffer.from(item.content, 'utf8'));
    const curHash = currentFileHash(dest);
    if (curHash === nextHash) continue;
    const action = curHash === null ? 'create' : 'update';
    filesToWrite.push({
      path: dest,
      content: item.content,
      action,
      category: item.category,
      current_sha256: curHash,
      new_sha256: nextHash,
      detail: `Promote validated ${item.name} from proposal ${proposalId} into ${targetPluginName}`,
    });
    plannedChanges.push({
      type: action === 'create' ? 'create_file' : 'update_file',
      target: dest,
      detail: `Promote validated ${item.name} from proposal ${proposalId} into ${targetPluginName} (disabled)`,
    });
  }

  if (isRegularFile(path.join(proposedDir, 'permissions.json'))) {
    warnings.push({
      category: 'promote_permissions_skipped',
      target: path.join(proposedDir, 'permissions.json'),
      message: 'proposed/permissions.json was NOT promoted or merged automatically; apply reviewed permission rules through --apply-permissions.',
    });
  }

  const planId = computePlanId({
    mode: 'promote-proposal',
    proposal_id: proposalId,
    target_plugin: targetPluginName,
    files: filesToWrite.map((f) => ({
      path: f.path,
      action: f.action,
      current_sha256: f.current_sha256,
      new_sha256: f.new_sha256,
    })),
  });

  return {
    ok: /** @type {const} */ (true),
    paths,
    proposal_id: proposalId,
    target_plugin: targetPluginName,
    target_dir: targetPluginDir,
    plan_id: planId,
    files_to_write: filesToWrite,
    planned_changes: plannedChanges,
    compatibility_warnings: warnings,
    validation,
  };
}

/**
 * Apply a confirmed promotion plan after re-checking `plan_id` and hashes.
 * @param {Record<string, any>} options
 */
export function applyPromoteProposalPlan(options = {}) {
  const plan = buildPromoteProposalPlan(options);
  if (!plan.ok) return plan;
  const providedPlanId = typeof options.planId === 'string' ? options.planId.trim().toLowerCase() : '';
  if (!providedPlanId || !PLAN_ID_PATTERN.test(providedPlanId)) {
    return {
      ok: /** @type {const} */ (false),
      exitCode: 1,
      error: `Refusing to --apply without a valid 8-char hex --plan-id. Run dry-run first, review the plan, and pass --plan-id ${plan.plan_id}.`,
      expected_plan_id: plan.plan_id,
      provided_plan_id: providedPlanId || null,
      plan,
    };
  }
  if (providedPlanId !== plan.plan_id) {
    return {
      ok: /** @type {const} */ (false),
      exitCode: 1,
      error: `Plan ID mismatch (provided: ${providedPlanId}, current: ${plan.plan_id}). Re-run --promote-proposal and confirm the new plan_id.`,
      expected_plan_id: plan.plan_id,
      provided_plan_id: providedPlanId,
      plan,
    };
  }
  if (plan.files_to_write.length === 0) {
    return { ok: /** @type {const} */ (true), exitCode: 0, plan, backup_dir: null, applied_changes: [] };
  }

  for (const file of plan.files_to_write) {
    assertSafeDestination(file.path, plan.paths, 'write');
    const liveHash = currentFileHash(file.path);
    if (liveHash !== file.current_sha256) {
      return {
        ok: /** @type {const} */ (false),
        exitCode: 1,
        error: `Destination changed since dry-run (${file.path}); re-run --promote-proposal and confirm the new plan_id.`,
        plan,
      };
    }
  }

  const manifest = loadManifest(plan.paths);
  const backupRecord = createBackupSnapshot(
    plan.paths.backupsRoot,
    plan.files_to_write.map((f) => f.path),
    [plan.paths.homeDir, plan.paths.geminiConfigDir, path.dirname(plan.paths.geminiCliSettingsPath)]
  );
  if (backupRecord) manifest.backups.push(backupRecord);
  manifest.apply_state = 'in_progress';
  saveManifest(plan.paths.manifestPath, manifest);

  const appliedChanges = [];
  try {
    for (const file of plan.files_to_write) {
      assertSafeDestination(file.path, plan.paths, 'write');
      fs.mkdirSync(path.dirname(file.path), { recursive: true });
      atomicWriteFileSync(file.path, file.content, { mode: 0o600 });
      const fileNorm = normalizePathForCompare(file.path);
      const inCreated = (manifest.created_files || []).some(
        (rec) => rec && typeof rec.path === 'string' && normalizePathForCompare(rec.path) === fileNorm,
      );
      if (file.action === 'create') {
        recordCreatedFile(manifest, file.path, file.new_sha256, undefined, file.category);
      } else if (!inCreated) {
        recordModifiedFile(manifest, file.path, file.new_sha256, 'overwritten', undefined, file.category);
      }
      appliedChanges.push({ type: file.action === 'create' ? 'create_file' : 'update_file', target: file.path });
    }
    manifest.apply_state = 'complete';
    manifest.last_plan_id = plan.plan_id;
    saveManifest(plan.paths.manifestPath, manifest);
  } catch (err) {
    manifest.apply_state = 'partial';
    try { saveManifest(plan.paths.manifestPath, manifest); } catch {}
    return {
      ok: /** @type {const} */ (false),
      exitCode: 1,
      apply_state: 'partial',
      error: `Promote stopped partway: ${err instanceof Error ? err.message : String(err)}`,
      plan,
      backup_dir: (backupRecord && backupRecord.backup_dir) || null,
      applied_changes: appliedChanges,
    };
  }

  return {
    ok: /** @type {const} */ (true),
    exitCode: 0,
    plan,
    backup_dir: (backupRecord && backupRecord.backup_dir) || null,
    applied_changes: appliedChanges,
  };
}
