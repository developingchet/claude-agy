/**
 * Applies --only, orders the operations, computes the plan_id and shapes the plan.
 */

import path from 'node:path';

import { onlyCategorySet } from './cli-args.mjs';
import { computePlanId, safeRealpath } from './fs-utils.mjs';
import { filterPlanByOnly } from './only-filter.mjs';
import { isInsideRoot } from './path-guard.mjs';

export function finalizeMigrationPlan(ctx) {
  const { agentsMdAppends, applyPermissions, copiedPluginFiles, effectiveAgentsMode, excludeList,
    filesToWrite, jsonMerges, nativePluginImports, options, parity, parityMatrix, paths,
    permissionMerges, resolvedRepos, skippedDenied, staysBehind, unchangedItems, useNativeImport,
    warnings, youCheck } = ctx;
  filterPlanByOnly({
    onlyCategories: onlyCategorySet(options.only),
    filesToWrite,
    copiedPluginFiles,
    jsonMerges,
    permissionMerges,
    nativePluginImports,
    agentsMdAppends,
    unchangedItems,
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
    })),
    copied_plugin_files: copiedPluginFiles.map((f) => ({
      source: f.source,
      target: f.target,
      sha256: f.sha256,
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
      native_plugin_imports: nativePluginImports,
      agents_md_appends: agentsMdAppends,
    },
    planned_changes: plannedChanges,
    unchanged: unchangedItems,
    compatibility_warnings: warnings,
    you_check: youCheck,
    stays_behind: staysBehind,
    skipped_denied: skippedDenied,
    parity_matrix: parityMatrix,
    exclude_list: excludeList,
    resolved_repos: resolvedRepos,
  };
}
