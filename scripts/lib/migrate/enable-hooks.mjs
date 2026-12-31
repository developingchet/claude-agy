/**
 * Dry-run-first, reversible guided activation of reviewed hook proposals.
 * Reads `<targetPluginDir>/hooks.proposed.json` and `hook-bridge.json`, runs
 * static validation (plus optional `--smoke-test` mock fixtures), and merges
 * only the selected hook IDs with `"enabled": true` into `hooks.json` while
 * preserving unrelated definitions.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { validateHookDraft } from './assist.mjs';
import { PERMISSION_GUARD_SCRIPT_PATH } from './constants.mjs';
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
const PERMISSION_GUARD_COMMAND_RE = /^node\s+\.\/permission-guard\.mjs\s+--rules\s+\.\/permission-guard\.json$/;
const PERMISSION_GUARD_ERROR_PREFIX = 'permission-guard error: ';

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
 * Validate `permissions-hooks.proposed.json` entries (and optionally run
 * `--self-test` + two mock-stdin `--strict-fixture` checks against
 * `permission-guard.json`).
 * @param {Record<string, any>} subsetDoc
 * @param {string} targetPluginDir
 * @param {string[]} validationErrors
 * @param {boolean} smokeTest
 * @returns {number}
 */
function validatePermissionGuardProposal(subsetDoc, targetPluginDir, validationErrors, smokeTest) {
  const guardScriptPath = path.join(targetPluginDir, 'permission-guard.mjs');
  const guardRulesPath = path.join(targetPluginDir, 'permission-guard.json');
  if (!isRegularFile(guardScriptPath)) {
    validationErrors.push(`permission guard script missing at ${guardScriptPath}`);
  }
  if (!isRegularFile(guardRulesPath)) {
    validationErrors.push(`permission guard rules missing at ${guardRulesPath}`);
  }
  for (const [id, body] of Object.entries(subsetDoc)) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      validationErrors.push(`permission guard hook ${id} must be an object`);
      continue;
    }
    if (body.enabled !== false) {
      validationErrors.push(`permission guard hook ${id} must have "enabled": false`);
    }
    for (const [ev, entries] of Object.entries(body)) {
      if (ev === 'enabled' || ev === '_warning') continue;
      if (ev !== 'PreToolUse') {
        validationErrors.push(`permission guard hook ${id} only supports PreToolUse, got ${ev}`);
        continue;
      }
      if (!Array.isArray(entries) || entries.length === 0) {
        validationErrors.push(`permission guard hook ${id}.PreToolUse must be a non-empty array`);
        continue;
      }
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object' || typeof entry.matcher !== 'string' || !Array.isArray(entry.hooks)) {
          validationErrors.push(`permission guard hook ${id}.PreToolUse entry needs matcher and hooks[]`);
          continue;
        }
        for (const h of entry.hooks) {
          if (!h || typeof h !== 'object' || typeof h.command !== 'string' || !PERMISSION_GUARD_COMMAND_RE.test(h.command.trim())) {
            validationErrors.push(`permission guard hook ${id}.PreToolUse command must call node ./permission-guard.mjs --rules ./permission-guard.json`);
            continue;
          }
          if (h.args !== undefined) {
            validationErrors.push(`permission guard hook ${id}.PreToolUse handler must not set args`);
          }
          if (h.enabled === true) {
            validationErrors.push(`permission guard hook ${id}.PreToolUse handler must not be enabled`);
          }
        }
      }
    }
  }
  if (!isRegularFile(guardRulesPath)) return 0;
  const pre = spawnSync(process.execPath, [PERMISSION_GUARD_SCRIPT_PATH, '--preflight', '--rules', guardRulesPath, '--json'], {
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 15000,
  });
  /** @type {any} */
  let preOut = null;
  try { preOut = JSON.parse(String(pre.stdout || '').trim()); } catch {}
  if (pre.status !== 0 || !preOut || preOut.ok !== true) {
    validationErrors.push(`permission-guard.json failed preflight: ${preOut?.error || `exit ${pre.status}`}`);
    return 0;
  }
  if (!smokeTest) return 0;
  let fixturesRun = 0;
  const self = spawnSync(process.execPath, [PERMISSION_GUARD_SCRIPT_PATH, '--self-test', '--json'], {
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 15000,
  });
  fixturesRun += 1;
  /** @type {any} */
  let selfOut = null;
  try { selfOut = JSON.parse(String(self.stdout || '').trim()); } catch {}
  if (self.status !== 0 || !selfOut || selfOut.ok !== true) {
    validationErrors.push(`permission-guard self-test failed: ${selfOut?.error || `exit ${self.status}`}`);
    return fixturesRun;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-perm-smoke-'));
  try {
    const mocks = [
      {
        label: 'read_file',
        payload: {
          hookEventName: 'PreToolUse',
          cwd: tmpDir,
          toolCall: { id: 'smoke-read', name: 'read_file', args: { Path: path.join(tmpDir, 'sample.txt') } },
        },
      },
      {
        label: 'call_mcp_tool',
        payload: {
          hookEventName: 'PreToolUse',
          cwd: tmpDir,
          toolCall: { id: 'smoke-mcp', name: 'call_mcp_tool', args: { ServerName: 'fixture-srv', ToolName: 'fixture_tool', Arguments: {} } },
        },
      },
    ];
    for (const mock of mocks) {
      const res = spawnSync(process.execPath, [PERMISSION_GUARD_SCRIPT_PATH, '--rules', guardRulesPath, '--strict-fixture'], {
        cwd: tmpDir,
        input: JSON.stringify(mock.payload),
        shell: false,
        windowsHide: true,
        encoding: 'utf8',
        timeout: 15000,
      });
      fixturesRun += 1;
      /** @type {any} */
      let out = null;
      try { out = JSON.parse(String(res.stdout || '').trim()); } catch {}
      if (res.status !== 0 || !out || typeof out !== 'object' || Array.isArray(out)) {
        validationErrors.push(`permission-guard smoke test (${mock.label}) failed: ${out?.reason || `exit ${res.status}`}`);
      } else if (typeof out.reason === 'string' && out.reason.startsWith(PERMISSION_GUARD_ERROR_PREFIX)) {
        validationErrors.push(`permission-guard smoke test (${mock.label}) returned error: ${out.reason}`);
      }
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
  return fixturesRun;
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
  const permissionsProposedPath = path.join(targetPluginDir, 'permissions-hooks.proposed.json');
  const bridgeConfigPath = path.join(targetPluginDir, 'hook-bridge.json');
  const guardRulesPath = path.join(targetPluginDir, 'permission-guard.json');
  const activeHooksPath = path.join(targetPluginDir, 'hooks.json');

  const refusal = unsafeDestinationReason(activeHooksPath, paths);
  if (refusal) {
    return { ok: /** @type {const} */ (false), exitCode: 1, error: `Refusing destination ${activeHooksPath}: ${refusal}.` };
  }
  const hasProposed = isRegularFile(proposedPath);
  const hasPermissionsProposed = isRegularFile(permissionsProposedPath);
  if (!hasProposed && !hasPermissionsProposed) {
    return { ok: /** @type {const} */ (false), exitCode: 1, error: `No hooks.proposed.json or permissions-hooks.proposed.json found in ${targetPluginDir}.` };
  }

  /** @param {string} filePath */
  const readProposalDoc = (filePath) => {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: `${filePath} must be an object of named hook definitions.` };
      }
      return { ok: true, doc: parsed };
    } catch {
      return { ok: false, error: `${filePath} is not valid JSON.` };
    }
  };

  /** @type {Record<string, any>} */
  const proposedDoc = {};
  /** @type {Record<string, any>} */
  const permissionsProposedDoc = {};
  /** @type {Map<string, 'hooks' | 'permissions'>} */
  const idSources = new Map();

  if (hasProposed) {
    const res = readProposalDoc(proposedPath);
    if (!res.ok) return { ok: /** @type {const} */ (false), exitCode: 1, error: res.error };
    for (const [key, val] of Object.entries(res.doc)) {
      if (key === '_warning' || !val || typeof val !== 'object') continue;
      proposedDoc[key] = val;
      idSources.set(key, 'hooks');
    }
  }
  if (hasPermissionsProposed) {
    const res = readProposalDoc(permissionsProposedPath);
    if (!res.ok) return { ok: /** @type {const} */ (false), exitCode: 1, error: res.error };
    for (const [key, val] of Object.entries(res.doc)) {
      if (key === '_warning' || !val || typeof val !== 'object') continue;
      if (idSources.has(key)) {
        return { ok: /** @type {const} */ (false), exitCode: 1, error: `Hook definition "${key}" appears in both hooks.proposed.json and permissions-hooks.proposed.json.` };
      }
      permissionsProposedDoc[key] = val;
      idSources.set(key, 'permissions');
    }
  }

  const allDocs = { ...proposedDoc, ...permissionsProposedDoc };
  const availableIds = [...idSources.keys()];
  const hookIds = selection === 'all' ? [...availableIds].sort() : selection;
  if (hookIds.length === 0) {
    return { ok: /** @type {const} */ (false), exitCode: 1, error: `No hook definitions found in ${targetPluginDir}.` };
  }
  for (const id of hookIds) {
    if (!idSources.has(id)) {
      return { ok: /** @type {const} */ (false), exitCode: 1, error: `Hook definition "${id}" was not found in hooks.proposed.json or permissions-hooks.proposed.json under ${targetPluginDir}.` };
    }
  }

  /** @type {Record<string, any>} */
  const hooksSubsetDoc = {};
  /** @type {Record<string, any>} */
  const permissionsSubsetDoc = {};
  for (const id of hookIds) {
    if (idSources.get(id) === 'permissions') permissionsSubsetDoc[id] = permissionsProposedDoc[id];
    else hooksSubsetDoc[id] = proposedDoc[id];
  }
  const hasSelectedHooks = Object.keys(hooksSubsetDoc).length > 0;
  const hasSelectedPermissions = Object.keys(permissionsSubsetDoc).length > 0;

  if (hasSelectedHooks && !isRegularFile(bridgeConfigPath)) {
    return { ok: /** @type {const} */ (false), exitCode: 1, error: `No hook-bridge.json found at ${bridgeConfigPath}.` };
  }

  // Validate selected hook definitions statically (and with mock fixtures if --smoke-test).
  const validationErrors = [];
  let fixturesRun = 0;

  if (hasSelectedHooks) {
    const tmpCheckDir = fs.mkdtempSync(path.join(paths.stateDir && fs.existsSync(paths.stateDir) ? paths.stateDir : path.dirname(targetPluginDir), '.enable-hooks-check-'));
    try {
      const tmpHooks = path.join(tmpCheckDir, 'hooks.proposed.json');
      const tmpBridge = path.join(tmpCheckDir, 'hook-bridge.json');
      fs.writeFileSync(tmpHooks, JSON.stringify(hooksSubsetDoc, null, 2), 'utf8');
      fs.copyFileSync(bridgeConfigPath, tmpBridge);
      const result = validateHookDraft(tmpCheckDir, tmpHooks, validationErrors, options.smokeTest === true, null);
      fixturesRun += result.fixtures;
    } finally {
      try { fs.rmSync(tmpCheckDir, { recursive: true, force: true }); } catch {}
    }

    // Confirm referenced bridge script exists on disk.
    const sharedBridge = path.resolve(path.join(paths.pluginsDir, 'claude-user', 'hook-bridge.mjs'));
    const localBridge = path.resolve(path.join(targetPluginDir, 'hook-bridge.mjs'));
    for (const [id, body] of Object.entries(hooksSubsetDoc)) {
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
  }

  if (hasSelectedPermissions) {
    fixturesRun += validatePermissionGuardProposal(
      permissionsSubsetDoc,
      targetPluginDir,
      validationErrors,
      options.smokeTest === true
    );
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
    nextDoc[id] = { ...JSON.parse(JSON.stringify(allDocs[id])), enabled: true };
  }
  const nextContent = `${JSON.stringify(nextDoc, null, 2)}\n`;
  const nextHash = sha256Hex(Buffer.from(nextContent, 'utf8'));
  const proposedHash = hasSelectedHooks ? fileHash(proposedPath) : null;
  const bridgeConfigHash = hasSelectedHooks ? fileHash(bridgeConfigPath) : null;
  const permissionsProposedHash = hasSelectedPermissions ? fileHash(permissionsProposedPath) : null;
  const permissionGuardRulesHash = hasSelectedPermissions ? fileHash(guardRulesPath) : null;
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
    ...(hasSelectedHooks ? { proposed_sha256: proposedHash, bridge_config_sha256: bridgeConfigHash } : {}),
    ...(hasSelectedPermissions
      ? { permissions_proposed_sha256: permissionsProposedHash, permission_guard_rules_sha256: permissionGuardRulesHash }
      : {}),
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
