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

import { buildMigrationPlan } from './build-plan.mjs';
import { parseOnlyGroups } from './cli-args.mjs';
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
  stateFingerprint,
} from './sync-classify.mjs';
import { indexManifestFiles } from './sync-manifest.mjs';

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
  return {
    ok: /** @type {const} */ (true),
    options: { ...options, ...restored, applyPermissions },
    source: 'manifest',
    record: pickMigrationOptions(restored),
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

// Registry, settings and AGENTS.md targets come from the fresh plan; each must
// still be a fixed migration destination before sync writes to it.
function unsafeEntryTarget(entries, paths) {
  for (const target of [
    ...entries.jsonMerges.map((m) => m.path),
    ...entries.permissionMerges.map((pm) => pm.path),
    ...entries.agentsMdAppends.map((a) => a.path),
  ]) {
    const reason = unsafeDestinationReason(target, paths);
    if (reason) return `${target}: ${reason}`;
  }
  return null;
}

function bindEntryTargets(expected, entries) {
  for (const target of [
    ...entries.jsonMerges.map((m) => m.path),
    ...entries.permissionMerges.map((pm) => pm.path),
    ...entries.agentsMdAppends.map((a) => a.path),
  ]) {
    expected.set(normalizePathForCompare(target), { path: target, sha256: stateFingerprint(destinationState(target)) });
  }
}

function syncHashPayload(recorded, operations, expected, trust) {
  return {
    mode: 'sync',
    manifest_integrity: trust.status,
    unverified_records: trust.unverifiedRecords,
    migration_options: recorded,
    files_to_write: operations.files_to_write.map((f) => ({
      path: f.path, action: f.action, content: f.content, containment_root: f.containment_root || null,
      workspace_servers: f.workspace_servers || null,
    })),
    copied_plugin_files: operations.copied_plugin_files.map((f) => ({
      source: f.source, target: f.target, sha256: f.sha256, execute_bits: f.execute_bits,
    })),
    json_merges: operations.json_merges.map((m) => ({ path: m.path, path_key: m.path_key, entry: m.entry })),
    permission_merges: operations.permission_merges.map((pm) => ({
      path: pm.path, mode: pm.mode, allow: pm.allow, ask: pm.ask, deny: pm.deny,
    })),
    agents_md_appends: operations.agents_md_appends.map((a) => ({
      path: a.path, lines: a.lines, containment_root: a.containment_root || null,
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
      type: 'remove_file', target: r.path, sync_status: 'removed', current_sha256: r.sha256, detail: `Remove unmodified file whose Claude Code source is gone (backed up first; current ${shortHash(r.sha256)})`,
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
  const syncOptions = resolved.options;
  if (syncOptions.useNativeImport) {
    return refuse('--sync does not cover migrations applied with --use-native-import, whose plugin files AGY writes itself; run a normal migration instead.');
  }

  const base = buildMigrationPlan(syncOptions);
  const takeSource = new Set((options.takeSource || []).map((p) => normalizePathForCompare(p)));
  const files = classifyFileWrites(base.operations, index.tracked, takeSource, base.paths);
  const unusedTake = (options.takeSource || []).filter((p) => !files.takenSources.has(normalizePathForCompare(p)));
  if (unusedTake.length > 0) {
    return refuse(`--take-source names no destination that --sync reports as an edited or foreign file: ${unusedTake.join(', ')}`);
  }
  const entries = filterEntryOperations(base.operations, manifest);
  const unsafeEntry = unsafeEntryTarget(entries, base.paths);
  if (unsafeEntry) return refuse(`--sync would write outside the migration destinations: ${unsafeEntry}`);
  const removed = classifyRemovals({
    created: index.created,
    modified: index.modified,
    produced: producedTargets(base),
    paths: base.paths,
    planRepos: base.resolved_repos || [],
    mixed: manifest.migration_options_mixed === true,
    unreadableSources: base.unreadable_sources,
  });

  const expected = files.expected;
  bindEntryTargets(expected, entries);
  for (const removal of removed.removals) {
    expected.set(normalizePathForCompare(removal.path), { path: removal.path, sha256: removal.sha256 });
  }

  const operations = {
    files_to_write: files.filesToWrite,
    copied_plugin_files: files.copiedFiles,
    json_merges: entries.jsonMerges,
    permission_merges: entries.permissionMerges,
    native_plugin_imports: [],
    agents_md_appends: entries.agentsMdAppends,
    removals: removed.removals,
    forgotten: removed.forgotten,
    reverified: files.reverified,
  };
  const recorded = pickMigrationOptions(syncOptions);
  const planId = computePlanId(syncHashPayload(recorded, operations, expected, trust));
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
  };

  return {
    ok: /** @type {const} */ (true),
    paths: base.paths,
    plan_id: planId,
    manifest_integrity: trust.status,
    unverified_records: trust.unverifiedRecords,
    options: syncOptions,
    flags_source: resolved.source,
    migration_flags: recorded,
    record_options: resolved.record,
    plan_repos: base.resolved_repos || [],
    operations,
    expected_hashes: expected,
    planned_changes: plannedChanges(operations),
    sync: report,
    compatibility_warnings: [...trustNotes, ...resolved.notes, ...base.compatibility_warnings],
    you_check: [...trustNotes, ...resolved.notes, ...files.youCheck, ...removed.youCheck, ...base.you_check],
    stays_behind: base.stays_behind,
    skipped_denied: base.skipped_denied,
  };
}
