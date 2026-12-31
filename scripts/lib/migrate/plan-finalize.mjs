/**
 * Applies --only, orders the operations, computes the plan_id and shapes the plan.
 */

import path from 'node:path';

import { isLeftOutByOnly, onlyCategorySet } from './cli-args.mjs';
import { unsafeDestinationReason } from './destination-guard.mjs';
import { computePlanId, executeBits, safeRealpath } from './fs-utils.mjs';
import { filterPlanByOnly } from './only-filter.mjs';
import { isInsideRoot } from './path-guard.mjs';

/**
 * Planned destinations the guard of every write refuses. An apply with one of
 * them stops before its first write.
 * @param {string[]} targets
 * @param {any} paths  runtime paths
 */
function refusedDestinations(targets, paths) {
  return [...new Set(targets)]
    .map((target) => ({ path: target, reason: unsafeDestinationReason(target, paths) }))
    .filter((item) => item.reason !== null)
    .sort((a, b) => a.path.localeCompare(b.path));
}

function refusalWarnings(refused) {
  const byReason = new Map();
  for (const { path: target, reason } of refused) byReason.set(reason, [...(byReason.get(reason) || []), target]);
  return [...byReason].map(([reason, targets]) => ({
    category: 'destination_refused',
    target: targets[0],
    message: `An apply refuses this plan and writes nothing: ${reason}. It affects ${targets.length} planned destination(s), ${targets[0]}${targets.length > 1 ? ' and others' : ''}.`,
  }));
}

// Intersect the recorded --only category set with an internal sync selection
// (already expanded to categories); either may be absent.
function combineCategorySets(recordedOnly, syncCategories) {
  if (!recordedOnly) return syncCategories || null;
  if (!syncCategories) return recordedOnly;
  return new Set([...recordedOnly].filter((category) => syncCategories.has(category)));
}

export function finalizeMigrationPlan(ctx) {
  const { agentDecisions, agentsMdAppends, applyPermissions, copiedPluginFiles, effectiveAgentsMode, excludeList,
    expectedAgentsMdLines, expectedJsonEntries, expectedPermissionRules, filesToWrite, guardedMcpMatchers, jsonMerges,
    nativePluginImports, options, parity, parityMatrix, paths, permissionMerges, permissionsSynopsis, resolvedRepos,
    skippedDenied, staysBehind, unchangedFiles, unchangedItems, unreadableSources, useNativeImport, warnings,
    workspaceMcpProduced, youCheck } = ctx;
  const onlyCategories = combineCategorySets(
    onlyCategorySet(options.only),
    options.syncCategories instanceof Set ? options.syncCategories : null,
  );
  const retainedTargets = filterPlanByOnly({
    onlyCategories,
    filesToWrite,
    copiedPluginFiles,
    jsonMerges,
    permissionMerges,
    nativePluginImports,
    agentsMdAppends,
    unchangedItems,
    unchangedFiles,
    parity,
  });

  // Sort all plan operations deterministically
  filesToWrite.sort((a, b) => a.path.localeCompare(b.path));
  copiedPluginFiles.sort((a, b) => a.target.localeCompare(b.target));
  jsonMerges.sort(
    (a, b) => a.path.localeCompare(b.path) || String(a.entry?.path || '').localeCompare(String(b.entry?.path || ''))
  );
  permissionMerges.sort((a, b) => a.path.localeCompare(b.path));
  nativePluginImports.sort((a, b) => a.fullKey.localeCompare(b.fullKey));
  agentsMdAppends.sort((a, b) => a.path.localeCompare(b.path));

  // Record the repository each project write belongs to so apply can re-check
  // containment against the real path, not just the plan-time string.
  const repoRootsReal = resolvedRepos.map((repo) => safeRealpath(repo));
  for (const op of [...filesToWrite, ...agentsMdAppends]) {
    const absolute = path.resolve(op.path);
    const root = repoRootsReal.find((candidate) => isInsideRoot(candidate, absolute));
    if (root) op.containment_root = root;
  }
  for (const op of copiedPluginFiles) {
    const bits = executeBits(op.source);
    if (bits !== 0) op.execute_bits = bits;
    const absolute = path.resolve(op.target);
    const root = repoRootsReal.find((candidate) => isInsideRoot(candidate, absolute));
    if (root) op.containment_root = root;
  }

  const refused = refusedDestinations([
    ...jsonMerges.map((m) => m.path),
    ...permissionMerges.map((pm) => pm.path),
    ...nativePluginImports.map((ni) => ni.targetPluginDir),
    ...filesToWrite.map((f) => f.path),
    ...copiedPluginFiles.map((f) => f.target),
    ...agentsMdAppends.map((a) => a.path),
  ], paths);
  // --sync reports each of these as a conflict of its own instead.
  if (!options.sync) warnings.push(...refusalWarnings(refused));

  const planHashPayload = {
    mode: 'migrate',
    agents_mode: effectiveAgentsMode,
    apply_permissions: applyPermissions,
    use_native_import: useNativeImport,
    files_to_write: filesToWrite.map((f) => ({
      path: f.path,
      action: f.action,
      content: f.content,
      containment_root: f.containment_root || null,
      workspace_servers: f.workspace_servers || null,
    })),
    copied_plugin_files: copiedPluginFiles.map((f) => ({
      source: f.source,
      target: f.target,
      sha256: f.sha256,
      execute_bits: f.execute_bits,
    })),
    json_merges: jsonMerges.map((m) => ({
      path: m.path,
      path_key: m.path_key,
      entry: m.entry,
    })),
    permission_merges: permissionMerges.map((pm) => ({
      path: pm.path,
      mode: pm.mode,
      allow: pm.allow,
      ask: pm.ask,
      deny: pm.deny,
    })),
    native_plugin_imports: nativePluginImports.map((ni) => ({
      full_key: ni.fullKey,
      install_path: ni.installPath,
      target_plugin_name: ni.targetPluginName,
      target_plugin_dir: ni.targetPluginDir,
      content_sha256: ni.contentSha256,
    })),
    agents_md_appends: agentsMdAppends.map((a) => ({
      path: a.path,
      lines: a.lines,
      create_if_missing: a.create_if_missing,
      containment_root: a.containment_root || null,
    })),
    refused_destinations: refused.length > 0 ? refused : undefined,
  };

  const planId = computePlanId(planHashPayload);

  const plannedChanges = [
    ...jsonMerges.map((m) => ({ type: 'json_merge', target: m.path, detail: m.detail })),
    ...permissionMerges.map((pm) => ({
      type: 'permission_merge',
      target: pm.path,
      mode: pm.mode,
      allow_count: pm.allow.length,
      ask_count: pm.ask.length,
      deny_count: pm.deny.length,
      detail: pm.detail,
    })),
    ...nativePluginImports.map((ni) => ({
      type: 'native_plugin_import',
      target: ni.targetPluginDir,
      source: ni.installPath,
      plugin: ni.fullKey,
      detail: ni.detail,
    })),
    ...filesToWrite.map((f) => ({ type: f.action === 'create' ? 'create_file' : 'update_file', target: f.path, detail: f.detail })),
    ...copiedPluginFiles.map((f) => ({ type: 'copy_file', target: f.target, source: f.source, detail: f.detail })),
    ...agentsMdAppends.map((a) => ({
      type: a.create_if_missing ? 'create_agents_md' : 'append_agents_md',
      target: a.path,
      lines: a.lines,
      detail: a.detail,
    })),
  ];

  return {
    paths,
    agents_mode: effectiveAgentsMode,
    apply_permissions: applyPermissions,
    use_native_import: useNativeImport,
    plan_id: planId,
    plan_hash_payload: planHashPayload,
    operations: {
      files_to_write: filesToWrite,
      copied_plugin_files: copiedPluginFiles,
      json_merges: jsonMerges,
      permission_merges: permissionMerges,
      guarded_mcp_matchers: [...(guardedMcpMatchers || [])].sort(),
      native_plugin_imports: nativePluginImports,
      agents_md_appends: agentsMdAppends,
    },
    planned_changes: plannedChanges,
    refused_destinations: refused,
    unchanged: unchangedItems,
    unchanged_files: unchangedFiles,
    retained_targets: retainedTargets,
    unreadable_sources: unreadableSources,
    compatibility_warnings: warnings,
    you_check: youCheck.filter((item) => !isLeftOutByOnly(item.category, onlyCategories)),
    permissions_synopsis: isLeftOutByOnly('permissions', onlyCategories) ? null : (permissionsSynopsis || null),
    agent_decisions: (agentDecisions || [])
      .filter((item) => !isLeftOutByOnly(item.category, onlyCategories))
      .map(({ category: _category, ...rest }) => rest)
      .sort((a, b) => a.source.localeCompare(b.source)
        || a.kind.localeCompare(b.kind)
        || a.item.localeCompare(b.item)),
    stays_behind: staysBehind,
    skipped_denied: skippedDenied,
    parity_matrix: parityMatrix,
    exclude_list: excludeList,
    resolved_repos: resolvedRepos,
    expected_agents_md_lines: expectedAgentsMdLines
      ? [...expectedAgentsMdLines.entries()].map(([agentsPath, lines]) => ({
        path: agentsPath,
        lines: [...lines].sort(),
      }))
      : [],
    expected_json_entries: expectedJsonEntries || [],
    expected_permission_rules: expectedPermissionRules || null,
    workspace_mcp_produced: workspaceMcpProduced || [],
  };
}
