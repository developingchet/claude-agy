/**
 * Dry-run-first, reversible guided activation of reviewed hook proposals.
 * Reads `<targetPluginDir>/hooks.proposed.json` and `hook-bridge.json`, runs
 * static validation (plus optional `--smoke-test` mock fixtures), and merges
 * only the selected hook IDs with `"enabled": true` into `hooks.json` while
 * preserving unrelated definitions.
 */

import fs from 'node:fs';
import path from 'node:path';

import { validateHookDraft } from './assist.mjs';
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

/** @param {string} filePath */
function fileHash(filePath) {
  if (!isRegularFile(filePath)) return null;
  try {
    return sha256Hex(fs.readFileSync(filePath));
  } catch {
    return null;
  }
}

/**
 * @param {string} raw
 * @returns {string[] | 'all'}
 */
function parseHookSelection(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) throw new Error('--enable-hooks requires a hook ID, comma-separated list, or "all"');
  if (trimmed.toLowerCase() === 'all') return 'all';
  const ids = [...new Set(trimmed.split(',').map((s) => s.trim()).filter(Boolean))];
  if (ids.length === 0) throw new Error('--enable-hooks requires at least one hook ID');
  for (const id of ids) {
    if (!/^[A-Za-z0-9._-]+$/.test(id)) {
      throw new Error(`Invalid hook ID "${id}" for --enable-hooks`);
    }
  }
  return ids.sort();
}

/**
 * Build a dry-run plan to activate selected hooks from `hooks.proposed.json`.
 * @param {Record<string, any>} options
 */
export function buildEnableHooksPlan(options = {}) {
  const paths = resolveRuntimePaths(options);
  const pluginSlug = typeof options.plugin === 'string' && options.plugin.trim()
    ? options.plugin.trim()
    : 'claude-user';
  if (!PLUGIN_SLUG_RE.test(pluginSlug)) {
    return { ok: /** @type {const} */ (false), exitCode: 1, error: `--plugin "${pluginSlug}" is not a valid claude-* plugin slug.` };
  }

  let selection;
  try {
    selection = parseHookSelection(options.enableHooks);
  } catch (err) {
    return { ok: /** @type {const} */ (false), exitCode: 1, error: err instanceof Error ? err.message : String(err) };
  }

  const targetPluginDir = path.resolve(path.join(paths.pluginsDir, pluginSlug));
  const proposedPath = path.join(targetPluginDir, 'hooks.proposed.json');
  const bridgeConfigPath = path.join(targetPluginDir, 'hook-bridge.json');
  const activeHooksPath = path.join(targetPluginDir, 'hooks.json');

  const refusal = unsafeDestinationReason(activeHooksPath, paths);
  if (refusal) {
    return { ok: /** @type {const} */ (false), exitCode: 1, error: `Refusing destination ${activeHooksPath}: ${refusal}.` };
  }
  if (!isRegularFile(proposedPath)) {
    return { ok: /** @type {const} */ (false), exitCode: 1, error: `No hooks.proposed.json found at ${proposedPath}.` };
  }
  if (!isRegularFile(bridgeConfigPath)) {
    return { ok: /** @type {const} */ (false), exitCode: 1, error: `No hook-bridge.json found at ${bridgeConfigPath}.` };
  }

  /** @type {Record<string, any>} */
  let proposedDoc;
  try {
    proposedDoc = JSON.parse(fs.readFileSync(proposedPath, 'utf8'));
  } catch {
    return { ok: /** @type {const} */ (false), exitCode: 1, error: `${proposedPath} is not valid JSON.` };
  }
  if (!proposedDoc || typeof proposedDoc !== 'object' || Array.isArray(proposedDoc)) {
    return { ok: /** @type {const} */ (false), exitCode: 1, error: `${proposedPath} must be an object of named hook definitions.` };
  }

  const availableIds = Object.keys(proposedDoc).filter((k) => k !== '_warning' && proposedDoc[k] && typeof proposedDoc[k] === 'object');
  const hookIds = selection === 'all' ? [...availableIds].sort() : selection;
  if (hookIds.length === 0) {
    return { ok: /** @type {const} */ (false), exitCode: 1, error: `No hook definitions found in ${proposedPath}.` };
  }
  for (const id of hookIds) {
    if (!Object.prototype.hasOwnProperty.call(proposedDoc, id) || !proposedDoc[id] || typeof proposedDoc[id] !== 'object') {
      return { ok: /** @type {const} */ (false), exitCode: 1, error: `Hook definition "${id}" was not found in ${proposedPath}.` };
    }
  }

  // Validate selected hook definitions statically (and with mock fixtures if --smoke-test).
  /** @type {Record<string, any>} */
  const subsetDoc = {};
  for (const id of hookIds) subsetDoc[id] = proposedDoc[id];
  const validationErrors = [];
  const tmpCheckDir = fs.mkdtempSync(path.join(paths.stateDir && fs.existsSync(paths.stateDir) ? paths.stateDir : path.dirname(targetPluginDir), '.enable-hooks-check-'));
  let fixturesRun = 0;
  try {
    const tmpHooks = path.join(tmpCheckDir, 'hooks.proposed.json');
    const tmpBridge = path.join(tmpCheckDir, 'hook-bridge.json');
    fs.writeFileSync(tmpHooks, JSON.stringify(subsetDoc, null, 2), 'utf8');
    fs.copyFileSync(bridgeConfigPath, tmpBridge);
    const result = validateHookDraft(tmpCheckDir, tmpHooks, validationErrors, options.smokeTest === true, null);
    fixturesRun = result.fixtures;
  } finally {
    try { fs.rmSync(tmpCheckDir, { recursive: true, force: true }); } catch {}
  }

  // Confirm referenced bridge script exists on disk.
  const sharedBridge = path.resolve(path.join(paths.pluginsDir, 'claude-user', 'hook-bridge.mjs'));
  const localBridge = path.resolve(path.join(targetPluginDir, 'hook-bridge.mjs'));
  for (const id of hookIds) {
    const body = subsetDoc[id];
    for (const [ev, entries] of Object.entries(body)) {
      if (ev === 'enabled' || ev === '_warning' || !Array.isArray(entries)) continue;
      for (const entry of entries) {
        const list = (ev === 'PreToolUse' || ev === 'PostToolUse') ? entry?.hooks : [entry];
        for (const h of Array.isArray(list) ? list : []) {
          const cmd = typeof h?.command === 'string' ? h.command : '';
          if (cmd.includes('../claude-user/hook-bridge.mjs') && !isRegularFile(sharedBridge)) {
            validationErrors.push(`hook ${id}.${ev} references missing shared bridge at ${sharedBridge}`);
          } else if (cmd.includes('./hook-bridge.mjs') && !isRegularFile(localBridge)) {
            validationErrors.push(`hook ${id}.${ev} references missing bridge at ${localBridge}`);
          }
        }
      }
    }
  }

  if (validationErrors.length > 0) {
    return {
      ok: /** @type {const} */ (false),
      exitCode: 1,
      error: `Refusing to enable hooks in ${pluginSlug}: ${validationErrors.join('; ')}`,
      validation_errors: validationErrors,
      smoke_test_run: options.smokeTest === true,
    };
  }

  /** @type {Record<string, any>} */
  let existingDoc = {};
  const curHash = fileHash(activeHooksPath);
  if (curHash !== null) {
    try {
      const parsed = JSON.parse(fs.readFileSync(activeHooksPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: /** @type {const} */ (false), exitCode: 1, error: `Existing ${activeHooksPath} must be a JSON object.` };
      }
      existingDoc = parsed;
    } catch {
      return { ok: /** @type {const} */ (false), exitCode: 1, error: `Existing ${activeHooksPath} is not valid JSON.` };
    }
  }

  const nextDoc = { ...existingDoc };
  for (const id of hookIds) {
    nextDoc[id] = { ...JSON.parse(JSON.stringify(proposedDoc[id])), enabled: true };
  }
  const nextContent = `${JSON.stringify(nextDoc, null, 2)}\n`;
  const nextHash = sha256Hex(Buffer.from(nextContent, 'utf8'));
  const proposedHash = fileHash(proposedPath);
  const bridgeConfigHash = fileHash(bridgeConfigPath);
  const changed = curHash !== nextHash;
  const action = curHash === null ? 'create' : 'update';

  const plannedChanges = changed
    ? [{
      type: action === 'create' ? 'create_file' : 'update_file',
      target: activeHooksPath,
      hook_ids: hookIds,
      current_sha256: curHash,
      new_sha256: nextHash,
      detail: `Enable hook definition(s) [${hookIds.join(', ')}] in ${pluginSlug}/hooks.json`,
    }]
    : [];

  const planId = computePlanId({
    mode: 'enable-hooks',
    target_plugin: pluginSlug,
    hook_ids: hookIds,
    proposed_sha256: proposedHash,
    bridge_config_sha256: bridgeConfigHash,
    current_sha256: curHash,
    new_sha256: nextHash,
  });

  return {
    ok: /** @type {const} */ (true),
    plan_id: planId,
    target_plugin: pluginSlug,
    target_dir: targetPluginDir,
    active_hooks_path: activeHooksPath,
    hook_ids: hookIds,
    smoke_test_run: options.smokeTest === true,
    fixtures_run: fixturesRun,
    changed,
    action,
    content: nextContent,
    current_sha256: curHash,
    new_sha256: nextHash,
    planned_changes: plannedChanges,
    paths,
  };
}

/**
 * Apply a previously previewed `--enable-hooks` plan after confirming `plan_id`.
 * @param {Record<string, any>} options
 */
export function applyEnableHooksPlan(options = {}) {
  const plan = buildEnableHooksPlan(options);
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
      error: `plan_id mismatch: provided "${options.planId}", expected "${plan.plan_id}". Re-run dry-run and review updated changes.`,
      expected_plan_id: plan.plan_id,
      provided_plan_id: options.planId,
      plan,
    };
  }
  if (!plan.changed) {
    return {
      ok: /** @type {const} */ (true),
      plan,
      applied_changes: [],
      backup_dir: null,
    };
  }

  assertSafeDestination(plan.active_hooks_path, plan.paths, 'enable hook');
  if (fileHash(plan.active_hooks_path) !== plan.current_sha256) {
    return {
      ok: /** @type {const} */ (false),
      exitCode: 1,
      error: `${plan.active_hooks_path} changed since the dry-run; run --enable-hooks again.`,
      plan,
    };
  }

  const manifest = loadManifest(plan.paths);
  /** @type {string | null} */
  let backupDir = null;
  if (plan.action === 'update') {
    const snap = createBackupSnapshot(
      plan.paths.backupsRoot,
      [plan.active_hooks_path],
      [plan.paths.homeDir, plan.paths.geminiConfigDir, path.dirname(plan.paths.geminiCliSettingsPath)]
    );
    if (snap) {
      manifest.backups.push(snap);
      backupDir = snap.backup_dir;
    }
  }

  atomicWriteFileSync(plan.active_hooks_path, plan.content, { mode: 0o600 });
  const targetNorm = normalizePathForCompare(plan.active_hooks_path);
  const inCreated = (manifest.created_files || []).some(
    (rec) => rec && typeof rec.path === 'string' && normalizePathForCompare(rec.path) === targetNorm,
  );
  if (plan.action === 'create' || inCreated) {
    recordCreatedFile(manifest, plan.active_hooks_path, plan.new_sha256, null, 'enabled_hooks');
  } else {
    recordModifiedFile(manifest, plan.active_hooks_path, plan.new_sha256, 'overwritten', null, 'enabled_hooks');
  }
  manifest.last_plan_id = plan.plan_id;
  saveManifest(plan.paths.manifestPath, manifest);

  return {
    ok: /** @type {const} */ (true),
    plan,
    applied_changes: [{
      type: plan.action === 'create' ? 'create_file' : 'update_file',
      target: plan.active_hooks_path,
      hook_ids: plan.hook_ids,
      sha256: plan.new_sha256,
    }],
    backup_dir: backupDir,
  };
}
