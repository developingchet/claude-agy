/**
 * Builds the `--sync` plan: only what changed in Claude Code since the last
 * applied migration, planned with the flags that migration recorded.
 *
 * The fresh migration plan supplies the conversions, so every guard of a
 * normal migration (denylist, containment, disabled hooks, permission
 * translation and its widening refusals) applies unchanged. Sync then removes
 * whatever would overwrite a user edit or bring back something the user
 * deleted, and adds removals for files whose source is gone.
 */

import path from 'node:path';

import { buildMigrationPlan } from './build-plan.mjs';
import { onlyCategorySet, parseOnlyGroups } from './cli-args.mjs';
import { computePlanId, isRegularFile, normalizePathForCompare } from './fs-utils.mjs';
import { countUnverifiedRecords, loadManifest, manifestIntegrity, manifestTrustProblem } from './manifest.mjs';
import { unsafeDestinationReason } from './destination-guard.mjs';
import { pickMigrationOptions, restoreMigrationOptions } from './migration-options.mjs';
import { resolveRuntimePaths } from './path-guard.mjs';
import {
  classifyFileWrites,
  classifyRemovals,
  destinationState,
  filterEntryOperations,
  relativeSegmentsUnder,
  stateFingerprint,
} from './sync-classify.mjs';
import { indexManifestFiles } from './sync-manifest.mjs';
import { planSyncPruning } from './sync-prune.mjs';
import { ASSET_GROUPS, buildSyncSelectionReport, resolveSyncSelection } from './sync-selection.mjs';

/**
 * Infer a migration category for legacy manifest file records that lack a
 * `category` field, based solely on their location inside migration-owned
 * plugin directories. Unknown locations return null (kept skipped).
 * @param {string} filePath
 * @param {any} paths
 * @returns {string | null}
 */
function inferLegacyRecordCategory(filePath, paths) {
  const segments = paths?.pluginsDir ? relativeSegmentsUnder(paths.pluginsDir, filePath) : null;
  if (segments && segments.length >= 2) {
    const plug = segments[0];
    const sub = segments[1];
    if (plug === 'claude-user') {
      if (sub === 'skills') return 'standalone_skill';
      if (sub === 'commands') return 'standalone_command';
      if (sub === 'agents') return 'custom_agent';
      if (sub === 'rules') {
        const ruleName = segments[2] || '';
        if (/^claude-user-memory\.md$/i.test(ruleName)) return 'user_claude_md';
        if (/^claude-user-memory-/i.test(ruleName)) return 'user_memory';
        return 'user_claude_rule';
      }
      if (sub === 'mcp_config.json') return 'mcp';
      if (sub === 'mcp-hidden.mjs') return 'mcp_launcher';
      if (sub === 'hooks.json') return 'enabled_hooks';
      if (sub === 'hooks.proposed.json') return 'user_hooks';
      if (sub === 'hooks.unmapped.proposed.json') return 'user_hooks_unmapped';
      if (sub === 'hook-bridge.mjs') return 'hook_bridge';
      if (sub === 'hook-bridge.json') return 'hook_bridge_config';
      if (sub === 'permission-guard.mjs') return 'permissions_guard_script';
      if (sub === 'permission-guard.json') return 'permissions_guard_rules';
      if (sub === 'permissions-hooks.proposed.json') return 'permissions_guard_proposal';
      if (sub === 'proposed-permissions.json') return 'permissions_proposed';
      if (sub === 'MIGRATION_NOTES.md') return 'permissions_notes';
      if (sub === 'DESKTOP_PERMISSIONS_GUIDE.md') return 'permissions_guide';
      if (sub === 'plugin.json' || sub === 'assets') return 'claude_user_plugin';
      return null;
    }
    if (plug.startsWith('claude-')) return 'claude_plugin';
  }

  const posix = normalizePathForCompare(filePath).replace(/\\/g, '/');
  const projMatch = /\/\.agents\/plugins\/(claude-[^/]+)\/(.+)$/.exec(posix);
  if (projMatch) {
    const plug = projMatch[1];
    const parts = projMatch[2].split('/').filter(Boolean);
    const sub = parts[0] || '';
    if (plug === 'claude-project') {
      if (sub === 'skills') return 'project_skill';
      if (sub === 'commands') return 'project_command';
      if (sub === 'agents') return 'project_agent';
      if (sub === 'rules') return 'project_claude_rule';
      if (sub === 'hooks.proposed.json') return 'project_hooks';
      if (sub === 'hooks.unmapped.proposed.json') return 'project_hooks_unmapped';
      if (sub === 'hook-bridge.mjs') return 'project_hook_bridge';
      if (sub === 'hook-bridge.json') return 'project_hook_bridge_config';
      if (sub === 'hooks.json') return 'enabled_hooks';
      if (sub === 'plugin.json' || sub === 'assets') return 'claude_project_plugin';
      return null;
    }
    return 'claude_plugin';
  }
  return null;
}

/** @param {string} error */
function refuse(error) {
  return { ok: /** @type {const} */ (false), exitCode: 1, error };
}

/**
 * The options the sync plans with: the recorded scope flags, or the command
 * line's for a manifest that predates recording them.
 *
 * A recorded permission mode is not replayed. The manifest is writable by
 * anything with access to the AGY profile, so a mode other than off applies
 * only when --apply-permissions is on this command line; otherwise the plan
 * merges no permissions and says so. The flags recorded after the apply stay
 * the ones the manifest already held.
 * @param {Record<string, any>} options
 * @param {Record<string, any>} manifest
 * @param {Record<string, any>} paths
 */
function resolveSyncOptions(options, manifest, paths) {
  const given = Array.isArray(options.scopeFlags) ? options.scopeFlags : [];
  const explicitPermissions = given.includes('--apply-permissions');
  if (!manifest.migration_options) {
    if (!options.originalFlags) {
      return refuse(`The manifest at ${paths.manifestPath} does not record the flags its migration was applied with, so --sync cannot tell which assets it covered. Run --sync again with those flags and --original-flags (only --original-flags if the migration used no flags).`);
    }
    return { ok: /** @type {const} */ (true), options, source: 'command_line', record: pickMigrationOptions(options), notes: [] };
  }
  if (options.originalFlags) {
    return refuse('--original-flags is only for a manifest that does not record its migration flags; this one does, so leave it out.');
  }
  const disallowed = given.filter((flag) => flag !== '--apply-permissions');
  if (disallowed.length > 0) {
    return refuse(`--sync reuses the flags recorded with the last applied migration; remove ${disallowed.join(', ')}. Only --apply-permissions may be given with --sync. To change which assets migrate, run a normal migration dry-run with the new flags.`);
  }
  let restored;
  try {
    restored = restoreMigrationOptions(manifest.migration_options, parseOnlyGroups, paths.homeDir);
  } catch (err) {
    return refuse(`The migration flags recorded in ${paths.manifestPath} are unusable (${err instanceof Error ? err.message : String(err)}). Run a normal migration to record them again.`);
  }
  const notes = [];
  if (!explicitPermissions && restored.applyPermissions !== 'off') {
    notes.push({
      category: 'sync_permissions',
      target: paths.geminiCliSettingsPath,
      message: `The manifest records --apply-permissions ${restored.applyPermissions}, but --sync merges permissions only when the mode is on its own command line, so this plan merges none. Add --apply-permissions ${restored.applyPermissions} to merge new rules.`,
    });
  }
  const applyPermissions = explicitPermissions ? options.applyPermissions : 'off';
  const recordedApplyPermissions = explicitPermissions ? options.applyPermissions : restored.applyPermissions;
  const recordedOptions = { ...restored, applyPermissions: recordedApplyPermissions };
  return {
    ok: /** @type {const} */ (true),
    options: { ...options, ...restored, applyPermissions, notesApplyPermissions: recordedApplyPermissions },
    source: 'manifest',
    record: pickMigrationOptions(recordedOptions),
    notes,
  };
}

function producedTargets(base) {
  const ops = base.operations;
  return new Set([
    ...ops.files_to_write.map((f) => f.path),
    ...ops.copied_plugin_files.map((f) => f.target),
    ...base.unchanged.map((u) => u.target).filter((t) => typeof t === 'string'),
    ...base.retained_targets,
  ].map((target) => normalizePathForCompare(target)));
}

// Registry, settings and AGENTS.md targets come from the fresh plan and the
// pruning lists; each must still be a fixed migration destination before sync
// writes to it.
/**
 * @param {Record<string, any>} entries
 * @param {any} [pruneOperations]
 */
function entryTargets(entries, pruneOperations = null) {
  return [
    ...entries.jsonMerges.map((m) => m.path),
    ...entries.permissionMerges.map((pm) => pm.path),
    ...entries.agentsMdAppends.map((a) => a.path),
    ...((pruneOperations && pruneOperations.json_entry_removals) || []).map((j) => j.file),
    ...((pruneOperations && pruneOperations.permission_rule_removals) || []).map((p) => p.path),
    ...((pruneOperations && pruneOperations.agents_line_removals) || []).map((a) => a.file),
  ];
}

/**
 * @param {Record<string, any>} entries
 * @param {any} paths
 * @param {any} [pruneOperations]
 */
function unsafeEntryTarget(entries, paths, pruneOperations = null) {
  for (const target of entryTargets(entries, pruneOperations)) {
    const reason = unsafeDestinationReason(target, paths);
    if (reason) return `${target}: ${reason}`;
  }
  return null;
}

/**
 * @param {Map<string, any>} expected
 * @param {Record<string, any>} entries
 * @param {any} [pruneOperations]
 */
function bindEntryTargets(expected, entries, pruneOperations = null) {
  for (const target of entryTargets(entries, pruneOperations)) {
    expected.set(normalizePathForCompare(target), { path: target, sha256: stateFingerprint(destinationState(target)) });
  }
}

function syncHashPayload(recorded, operations, expected, trust, selectedGroups, effectiveApplyPermissions) {
  return {
    mode: 'sync',
    manifest_integrity: trust.status,
    unverified_records: trust.unverifiedRecords,
    migration_options: recorded,
    effective_apply_permissions: effectiveApplyPermissions,
    sync_selection: selectedGroups,
    files_to_write: operations.files_to_write.map((f) => ({
      path: f.path, action: f.action, content: f.content, containment_root: f.containment_root || null,
      workspace_servers: f.workspace_servers || null,
      workspace_server_removals: f.workspace_server_removals || null,
    })),
    copied_plugin_files: operations.copied_plugin_files.map((f) => ({
      source: f.source, target: f.target, sha256: f.sha256, execute_bits: f.execute_bits,
    })),
    json_merges: operations.json_merges.map((m) => ({ path: m.path, path_key: m.path_key, entry: m.entry })),
    json_entry_removals: (operations.json_entry_removals || []).map((j) => ({
      file: j.file, path_key: j.path_key, entries: j.entries,
    })),
    permission_merges: operations.permission_merges.map((pm) => ({
      path: pm.path, mode: pm.mode, allow: pm.allow, ask: pm.ask, deny: pm.deny,
    })),
    permission_rule_removals: (operations.permission_rule_removals || []).map((pr) => ({
      path: pr.path, allow: pr.allow, ask: pr.ask, deny: pr.deny,
    })),
    agents_md_appends: operations.agents_md_appends.map((a) => ({
      path: a.path, lines: a.lines, containment_root: a.containment_root || null,
      line_categories: a.line_categories || null,
    })),
    agents_line_removals: (operations.agents_line_removals || []).map((a) => ({
      file: a.file, lines: a.lines,
    })),
    removals: operations.removals.map((r) => ({ path: r.path, sha256: r.sha256 })),
    forgotten: operations.forgotten.map((f) => f.path),
    reverified: operations.reverified.map((r) => ({ path: r.path, sha256: r.sha256 })),
    expected: [...expected.values()]
      .map((e) => [e.path, e.sha256])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  };
}

function shortHash(value) {
  return value ? String(value).slice(0, 12) : 'none';
}

function digestNote(op) {
  return `current ${shortHash(op.current_sha256)}, recorded ${shortHash(op.recorded_sha256)}, new ${shortHash(op.new_sha256)}`;
}

function plannedChanges(operations) {
  return [
    ...operations.json_merges.map((m) => ({ type: 'json_merge', target: m.path, sync_status: 'added', detail: m.detail })),
    ...(operations.json_entry_removals || []).map((j) => ({
      type: 'remove_json_entry',
      target: j.file,
      sync_status: 'removed',
      entries: j.entries.map((entry) => entry.path),
      detail: j.detail,
    })),
    ...(operations.permission_rule_removals || []).map((pr) => ({
      type: 'remove_permission_rules',
      target: pr.path,
      sync_status: 'removed',
      allow_count: pr.allow.length,
      ask_count: pr.ask.length,
      deny_count: pr.deny.length,
      detail: pr.detail,
    })),
    ...(operations.agents_line_removals || []).map((a) => ({
      type: 'remove_agents_lines',
      target: a.file,
      sync_status: 'removed',
      lines: a.lines,
      detail: a.detail,
    })),
    ...operations.permission_merges.map((pm) => ({
      type: 'permission_merge',
      target: pm.path,
      sync_status: 'added',
      mode: pm.mode,
      allow_count: pm.allow.length,
      ask_count: pm.ask.length,
      deny_count: pm.deny.length,
      detail: pm.detail,
    })),
    ...operations.files_to_write.map((f) => ({
      type: f.action === 'create' ? 'create_file' : 'update_file',
      target: f.path,
      sync_status: f.sync_status,
      current_sha256: f.current_sha256,
      recorded_sha256: f.recorded_sha256,
      new_sha256: f.new_sha256,
      detail: `${f.detail} (${digestNote(f)})`,
    })),
    ...operations.copied_plugin_files.map((f) => ({
      type: 'copy_file',
      target: f.target,
      source: f.source,
      sync_status: f.sync_status,
      current_sha256: f.current_sha256,
      recorded_sha256: f.recorded_sha256,
      new_sha256: f.new_sha256,
      detail: `${f.detail} (${digestNote(f)})`,
    })),
    ...operations.agents_md_appends.map((a) => ({
      type: a.create_if_missing ? 'create_agents_md' : 'append_agents_md', target: a.path, sync_status: 'added', lines: a.lines, detail: a.detail,
    })),
    ...operations.removals.map((r) => ({
      type: 'remove_file', target: r.path, sync_status: 'removed', current_sha256: r.sha256, detail: `${r.detail || 'Remove unmodified file whose Claude Code source is gone'} (backed up first; current ${shortHash(r.sha256)})`,
    })),
    ...operations.forgotten.map((f) => ({
      type: 'drop_manifest_record', target: f.path, sync_status: 'forgotten', detail: 'Drop the manifest record of a file that is gone along with its source',
    })),
    ...operations.reverified.map((r) => ({
      type: 'reverify_record', target: r.path, sync_status: 'reverified', new_sha256: r.sha256, detail: `Record the hash again: the destination already holds the new conversion (${shortHash(r.sha256)}), so its record no longer depends on the unverified manifest`,
    })),
  ];
}

/**
 * The warning a dry-run shows when the manifest's recorded hashes are not all
 * vouched for by the manifest key.
 * @param {Record<string, any>} manifest
 * @param {Record<string, any>} paths
 */
function integrityNotes(manifest, paths) {
  const problem = manifestTrustProblem(manifest, paths.manifestPath);
  if (!problem) return [];
  return [{
    category: 'manifest_integrity',
    target: paths.manifestPath,
    message: `${problem}, so --sync does not trust those recorded hashes: each such destination that differs from the new conversion is a conflict that needs --take-source, and none is removed when its source is gone. An apply signs the manifest again; each file it writes, and each destination that already holds the new conversion (reverify_record), is trusted from then on.`,
  }];
}

const ASSET_BY_GROUP = Object.freeze({
  skills: 'skills',
  commands: 'commands',
  rules: 'rules',
  claude_md: 'claude_md',
  agents: 'agents',
  mcp: 'mcp_servers',
  plugins: 'plugins',
  hooks: 'hooks',
  permissions: 'permissions',
  memory: 'user_memory',
  settings: null,
});

// Per-group counts for the sync selection summary: discovered from the full
// plan, planned from the selected plan plus the pruning operations.
function selectionRows(fullPlan, selectedPlan, prune) {
  const fullRows = new Map((fullPlan.parity_matrix || []).map((row) => [row.asset, row]));
  const selRows = new Map((selectedPlan.parity_matrix || []).map((row) => [row.asset, row]));
  const extra = new Map();
  const add = (group, amount) => {
    if (amount) extra.set(group, (extra.get(group) || 0) + amount);
  };
  add('mcp', (prune.workspace_mcp_servers || []).length);
  for (const entry of prune.registry_entries || []) {
    const registryFile = path.basename(entry.file || '').toLowerCase();
    add(registryFile === 'agents.json' ? 'agents' : 'skills', 1);
  }
  for (const item of prune.agents_lines || []) {
    if (Array.isArray(item.line_categories)) {
      for (const category of item.line_categories) {
        add(category === 'project_claude_rule' ? 'rules' : 'claude_md', 1);
      }
    } else {
      add('claude_md', (item.lines || []).length);
    }
  }
  const permissionRemoved = prune.permission_rules || { allow: [], ask: [], deny: [] };
  add('permissions', permissionRemoved.allow.length + permissionRemoved.ask.length + permissionRemoved.deny.length);
  return ASSET_GROUPS.map((group) => {
    const asset = ASSET_BY_GROUP[group];
    const discovered = asset ? (fullRows.get(asset)?.discovered ?? 0)
      : ((fullPlan.stays_behind || []).some((item) => item.category === 'claude_settings') ? 1 : 0);
    const planned = (asset ? (selRows.get(asset)?.planned ?? 0) : 0) + (extra.get(group) || 0);
    return { group, discovered, planned };
  });
}

/**
 * @param {Record<string, any>} options  parsed CLI options with sync: true
 */
export function buildSyncPlan(options = {}) {
  const paths = resolveRuntimePaths(options);
  if (!isRegularFile(paths.manifestPath)) {
    return refuse(`No migration manifest at ${paths.manifestPath}. --sync updates a migration that was already applied; run a normal migration first (a dry-run, then --apply --plan-id <id>).`);
  }
  const manifest = loadManifest(paths);
  if (manifest.apply_state !== 'complete') {
    const state = manifest.apply_state || 'never applied';
    return refuse(`The last migration recorded in ${paths.manifestPath} is "${state}", not complete. --sync needs a completed migration; inspect it with --status and run a normal migration or --restore first.`);
  }
  const index = indexManifestFiles(manifest, paths.manifestPath);
  if (!index.ok) return refuse(index.error);
  const trust = { status: manifestIntegrity(manifest).status, unverifiedRecords: countUnverifiedRecords(manifest) };
  const trustNotes = integrityNotes(manifest, paths);
  const resolved = resolveSyncOptions(options, manifest, paths);
  if (!resolved.ok) return resolved;
  /** @type {any} */
  const syncOptions = resolved.options;
  if (syncOptions.useNativeImport) {
    return refuse('--sync does not cover migrations applied with --use-native-import, whose plugin files AGY writes itself; run a normal migration instead.');
  }

  const selection = resolveSyncSelection({
    preset: options.syncPreset || null,
    only: options.syncOnly || null,
    exclude: options.syncExclude || null,
    recorded: manifest.sync_selection || null,
  });
  if (selection.selectedGroups.length === 0) {
    return refuse('The --sync selection keeps no asset groups; name at least one group or use --sync-preset all.');
  }
  const selectedCategories = onlyCategorySet(new Set(selection.selectedGroups)) || new Set();
  if (!selection.selectedGroups.includes('plugins')) {
    // Plugin-bundled assets belong to the plugin bundle: leaving plugins out
    // excludes them even when their skill, command or agent kind is selected.
    for (const category of [...selectedCategories]) {
      if (category.startsWith('plugin_') || category === 'claude_plugin' || category === 'native_plugin_import') {
        selectedCategories.delete(category);
      }
    }
  }
  if (!selection.selectedGroups.includes('hooks')) {
    // Hook assets include plugin hooks and the bridge files they point at;
    // excluding hooks leaves every hook category and bridge untouched.
    for (const category of [...selectedCategories]) {
      if (category === 'hooks' || category.includes('hook')) {
        selectedCategories.delete(category);
      }
    }
  }
  const allSelected = selection.selectedGroups.length === ASSET_GROUPS.length;

  const fullBase = buildMigrationPlan(syncOptions);
  const base = allSelected ? fullBase : buildMigrationPlan({ ...syncOptions, syncCategories: selectedCategories });

  const pruneYouCheck = [];
  const pruneWarnings = [];
  const prune = planSyncPruning({
    manifest,
    paths,
    selectedPlan: base,
    options: syncOptions,
    selectedCategories,
    allSelected,
    youCheck: pruneYouCheck,
    warnings: pruneWarnings,
  });

  const takeSource = new Set((options.takeSource || []).map((p) => normalizePathForCompare(p)));
  const files = classifyFileWrites(base.operations, index.tracked, takeSource, base.paths, base.unchanged_files || []);
  const unusedTake = (options.takeSource || []).filter((p) => !files.takenSources.has(normalizePathForCompare(p)));
  if (unusedTake.length > 0) {
    return refuse(`--take-source names no destination that --sync reports as an edited or foreign file: ${unusedTake.join(', ')}`);
  }
  const entries = filterEntryOperations(base.operations, manifest);
  const pruneOps = {
    json_entry_removals: prune.json_entry_removals,
    permission_rule_removals: prune.permission_rule_removals,
    agents_line_removals: prune.agents_line_removals,
  };
  const unsafeEntry = unsafeEntryTarget(entries, base.paths, pruneOps);
  if (unsafeEntry) return refuse(`--sync would write outside the migration destinations: ${unsafeEntry}`);

  const produced = producedTargets(base);
  const skippedBySelection = [];
  const resolveRecordCategory = (rec) => (
    typeof rec.category === 'string'
      ? rec.category
      : inferLegacyRecordCategory(rec.path, base.paths)
  );
  const allowedRecord = (rec, category) => {
    if (allSelected) return true;
    if (category === 'claude_user_plugin' || category === 'claude_project_plugin') {
      return produced.has(normalizePathForCompare(rec.path));
    }
    if (category === 'enabled_hooks') {
      if (!selection.selectedGroups.includes('hooks')) return false;
      const inferred = inferLegacyRecordCategory(rec.path, base.paths);
      if (inferred === 'claude_plugin') return selection.selectedGroups.includes('plugins');
      return true;
    }
    if (typeof category === 'string') return selectedCategories.has(category);
    return false;
  };
  const createdForRemoval = [];
  for (const rec of index.created) {
    const category = resolveRecordCategory(rec);
    if (allowedRecord(rec, category)) {
      createdForRemoval.push(typeof rec.category === 'string' ? rec : { ...rec, category });
    } else {
      skippedBySelection.push({ target: rec.path, reason: 'asset group is excluded from this --sync selection' });
    }
  }
  const modifiedForRemoval = [];
  for (const rec of index.modified) {
    const category = resolveRecordCategory(rec);
    if (allowedRecord(rec, category)) {
      modifiedForRemoval.push(typeof rec.category === 'string' ? rec : { ...rec, category });
    }
  }
  const removed = classifyRemovals({
    created: createdForRemoval,
    modified: modifiedForRemoval,
    produced,
    paths: base.paths,
    planRepos: base.resolved_repos || [],
    mixed: manifest.migration_options_mixed === true,
    unreadableSources: base.unreadable_sources,
  });

  const expected = files.expected;
  bindEntryTargets(expected, entries, pruneOps);
  for (const removal of removed.removals) {
    expected.set(normalizePathForCompare(removal.path), { path: removal.path, sha256: removal.sha256 });
  }

  const operations = {
    files_to_write: files.filesToWrite,
    copied_plugin_files: files.copiedFiles,
    json_merges: entries.jsonMerges,
    json_entry_removals: prune.json_entry_removals,
    permission_merges: entries.permissionMerges,
    permission_rule_removals: prune.permission_rule_removals,
    guarded_mcp_matchers: base.operations?.guarded_mcp_matchers || [],
    native_plugin_imports: [],
    agents_md_appends: entries.agentsMdAppends,
    agents_line_removals: prune.agents_line_removals,
    removals: removed.removals,
    forgotten: removed.forgotten,
    reverified: files.reverified,
  };
  const recorded = pickMigrationOptions(syncOptions);
  const planId = computePlanId(syncHashPayload(resolved.record, operations, expected, trust, selection.selectedGroups, syncOptions.applyPermissions));
  const report = {
    ...files.report,
    added: [
      ...files.report.added,
      ...entries.jsonMerges.map((m) => ({ target: m.path, category: m.category, detail: m.detail })),
      ...entries.permissionMerges.map((pm) => ({ target: pm.path, category: pm.category, detail: pm.detail })),
      ...entries.agentsMdAppends.map((a) => ({ target: a.path, category: a.category, detail: a.detail })),
    ],
    removed: removed.report.removed,
    source_removed_kept: removed.report.source_removed_kept,
    forgotten: removed.report.forgotten,
    user_removed_entries: entries.userRemoved,
    skipped_by_selection: skippedBySelection,
    pruned: {
      workspace_mcp_servers: prune.workspace_mcp_servers,
      registry_entries: prune.registry_entries,
      permission_rules: prune.permission_rules,
      agents_lines: prune.agents_lines,
    },
    permission_stale: prune.permission_stale,
  };
  const selectionReport = buildSyncSelectionReport(selection, selectionRows(fullBase, base, prune));

  return {
    ok: /** @type {const} */ (true),
    paths: base.paths,
    plan_id: planId,
    manifest_integrity: trust.status,
    unverified_records: trust.unverifiedRecords,
    options: syncOptions,
    selection,
    sync_selection: selectionReport,
    flags_source: resolved.source,
    migration_flags: resolved.record,
    record_options: resolved.record,
    permissions_synopsis: base.permissions_synopsis || null,
    agent_decisions: base.agent_decisions || [],
    plan_repos: base.resolved_repos || [],
    operations,
    expected_hashes: expected,
    planned_changes: plannedChanges(operations),
    sync: report,
    compatibility_warnings: [...trustNotes, ...resolved.notes, ...pruneWarnings, ...base.compatibility_warnings],
    you_check: [...trustNotes, ...resolved.notes, ...pruneYouCheck, ...files.youCheck, ...removed.youCheck, ...base.you_check],
    stays_behind: base.stays_behind,
    skipped_denied: base.skipped_denied,
  };
}
