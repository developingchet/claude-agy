/**
 * Plans what a --sync prunes because its Claude Code source is gone: workspace
 * MCP servers, registry pointer entries, merged permission rules and AGENTS.md
 * reference lines. Pruning needs a manifest whose MAC verified and, for each
 * server or rule, an unmodified hash or exact recorded value; an edited value
 * is kept and reported.
 *
 * A sync selection narrows pruning to the selected asset groups; excluded
 * groups are left alone.
 */

import fs from 'node:fs';
import path from 'node:path';

import { ONLY_GROUPS } from './cli-args.mjs';
import { unsafeDestinationReason } from './destination-guard.mjs';
import {
  deepEqual,
  isRegularFile,
  normalizePathForCompare,
  readJsonSafe,
  safeRealpath,
  sha256Hex,
} from './fs-utils.mjs';
import { manifestIntegrity } from './manifest.mjs';
import { isDangerousRecordPath, isInsideRoot } from './path-guard.mjs';
import { isServerRecord, isWorkspaceMcpConfig, workspaceServerHash } from './workspace-mcp.mjs';

// Category to asset groups, rebuilt once for selection checks.
const GROUP_LIST = Object.freeze(Object.keys(ONLY_GROUPS));

function selectedRecordCategoryOk(category, selectedCategories, allSelected) {
  if (allSelected) return true;
  if (typeof category !== 'string') return false;
  return selectedCategories.has(category);
}

function repoRootFor(filePath, plan) {
  const abs = path.resolve(filePath);
  for (const repo of plan.resolved_repos || []) {
    const real = safeRealpath(repo);
    if (isInsideRoot(real, abs)) return real;
  }
  return undefined;
}

function workspaceMcpPrune({
  manifest, paths, selectedPlan, selectedCategories, allSelected, youCheck, verified,
}) {
  /** @type {{ pruned: Array<{ file: string, servers: string[] }>, kept: Array<{ file: string, name: string }> }} */
  const result = { pruned: [], kept: [] };
  if (!verified) return result;
  if (!selectedCategories.has('workspace_mcp')) return result;
  const produced = new Map((selectedPlan.workspace_mcp_produced || []).map((item) => [
    normalizePathForCompare(item.path),
    new Set(item.servers || []),
  ]));
  /** @type {Map<string, { file: string, records: any[] }>} */
  const groups = new Map();
  for (const rec of manifest.workspace_mcp_servers || []) {
    if (!isServerRecord(rec) || rec.unverified === true) continue;
    if (isDangerousRecordPath(rec.file) || !isWorkspaceMcpConfig(rec.file)) continue;
    const file = path.resolve(rec.file);
    if (unsafeDestinationReason(file, paths)) continue;
    const key = normalizePathForCompare(file);
    let group = groups.get(key);
    if (!group) {
      group = { file, records: [] };
      groups.set(key, group);
    }
    group.records.push(rec);
  }
  const ops = selectedPlan.operations;
  for (const { file, records } of groups.values()) {
    if (!isRegularFile(file)) continue;
    const parsed = readJsonSafe(file);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) continue;
    const servers = parsed.data.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) continue;
    const freshNames = produced.get(normalizePathForCompare(file)) || new Set();
    const stale = [];
    for (const rec of records) {
      if (freshNames.has(rec.name)) continue;
      if (!Object.prototype.hasOwnProperty.call(servers, rec.name)) continue;
      if (workspaceServerHash(servers[rec.name]) !== rec.sha256) {
        result.kept.push({ file, name: rec.name });
        youCheck.push({
          category: 'sync_prune_kept',
          target: file,
          message: `Workspace MCP server "${rec.name}" in ${file} was edited after migration, so --sync keeps it even though its Claude Code source is gone. Remove it by hand if it is no longer wanted.`,
        });
        continue;
      }
      stale.push(rec.name);
    }
    if (stale.length === 0) continue;
    const names = new Set(stale);
    const remaining = Object.fromEntries(Object.entries(servers).filter(([name]) => !names.has(name)));
    const content = `${JSON.stringify({ ...parsed.data, mcpServers: remaining }, null, 2)}\n`;
    const existing = (ops.files_to_write || []).find((op) => normalizePathForCompare(op.path) === normalizePathForCompare(file));
    if (existing) {
      const existingDoc = JSON.parse(existing.content);
      if (existingDoc && existingDoc.mcpServers && typeof existingDoc.mcpServers === 'object') {
        existingDoc.mcpServers = Object.fromEntries(
          Object.entries(existingDoc.mcpServers).filter(([name]) => !names.has(name))
        );
        existing.content = `${JSON.stringify(existingDoc, null, 2)}\n`;
      }
      existing.workspace_server_removals = [...new Set([...(existing.workspace_server_removals || []), ...stale])].sort();
      existing.detail = `${existing.detail || 'Update workspace MCP config'}; remove stale server(s) ${stale.join(', ')}`;
      existing.merges_existing = true;
    } else {
      const repoRoot = repoRootFor(file, selectedPlan);
      ops.files_to_write.push({
        path: file,
        content,
        action: 'update',
        category: 'workspace_mcp_prune',
        detail: `Remove stale workspace MCP server(s) ${stale.join(', ')} whose Claude Code source is gone`,
        merges_existing: true,
        workspace_server_removals: [...stale].sort(),
        ...(repoRoot ? { containment_root: repoRoot } : {}),
      });
    }
    result.pruned.push({ file, servers: [...stale].sort() });
  }
  return result;
}

function registryEntryPrune({
  manifest, paths, selectedPlan, selectedCategories, allSelected, youCheck, verified,
}) {
  /** @type {{ ops: any[], pruned: Array<{ file: string, path: any }> }} */
  const result = { ops: [], pruned: [] };
  if (!verified) return result;
  const registryFiles = new Set([
    normalizePathForCompare(paths.skillsJsonPath),
    normalizePathForCompare(paths.agentsJsonPath),
  ]);
  const desired = new Map(); // fileNorm -> Set(pathNorm)
  for (const expected of selectedPlan.expected_json_entries || []) {
    if (!selectedRecordCategoryOk(expected.category, selectedCategories, allSelected)) continue;
    const fileNorm = normalizePathForCompare(expected.file);
    if (!desired.has(fileNorm)) desired.set(fileNorm, new Set());
    if (expected.entry && typeof expected.entry.path === 'string') {
      desired.get(fileNorm).add(normalizePathForCompare(expected.entry.path));
    }
  }
  /** @type {Map<string, { file: string, path_key: string, entries: any[] }>} */
  const groups = new Map();
  for (const rec of manifest.modified_json_entries || []) {
    if (!rec || typeof rec.file !== 'string' || !rec.entry || typeof rec.entry.path !== 'string') continue;
    const fileNorm = normalizePathForCompare(rec.file);
    if (!registryFiles.has(fileNorm)) continue;
    if (!selectedRecordCategoryOk(rec.category, selectedCategories, allSelected)) continue;
    const key = rec.path_key || 'entries';
    if (desired.get(fileNorm)?.has(normalizePathForCompare(rec.entry.path))) continue;
    const file = path.resolve(rec.file);
    if (unsafeDestinationReason(file, paths)) continue;
    const groupKey = `${fileNorm}\0${key}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = { file, path_key: key, entries: [] };
      groups.set(groupKey, group);
    }
    group.entries.push(rec.entry);
  }
  for (const group of groups.values()) {
    if (!isRegularFile(group.file)) continue;
    const parsed = readJsonSafe(group.file, { allowEmptyObject: true });
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) continue;
    const arr = Array.isArray(parsed.data[group.path_key]) ? parsed.data[group.path_key] : [];
    const matched = [];
    for (const entry of group.entries) {
      const exact = arr.some((candidate) => deepEqual(candidate, entry));
      if (exact) {
        matched.push(entry);
        continue;
      }
      const edited = arr.some((candidate) => candidate && typeof candidate === 'object'
        && typeof candidate.path === 'string' && typeof entry.path === 'string'
        && normalizePathForCompare(candidate.path) === normalizePathForCompare(entry.path));
      if (edited) {
        youCheck.push({
          category: 'sync_prune_kept',
          target: group.file,
          message: `Registry entry "${entry.path}" in ${group.file} was edited after migration, so --sync keeps it even though its Claude Code source is gone.`,
        });
      }
    }
    if (matched.length === 0) continue;
    result.ops.push({
      file: group.file,
      path_key: group.path_key,
      entries: matched,
      detail: `Remove ${matched.length} stale registry entr${matched.length === 1 ? 'y' : 'ies'} from ${path.basename(group.file)} whose Claude Code source is gone`,
    });
    for (const entry of matched) result.pruned.push({ file: group.file, path: entry.path });
  }
  return result;
}

function permissionPrune({
  manifest, paths, selectedPlan, selectedCategories, allSelected, options, youCheck, warnings, verified,
}) {
  /** @type {{ op: any, stale: { allow: string[], ask: string[], deny: string[] }, removed: { allow: string[], ask: string[], deny: string[] } }} */
  const result = { op: null, stale: { allow: [], ask: [], deny: [] }, removed: { allow: [], ask: [], deny: [] } };
  if (!verified) return result;
  if (!selectedCategories.has('permissions_merge')) return result;
  const settingsPath = path.resolve(paths.geminiCliSettingsPath);
  const records = (manifest.modified_permission_rules || []).filter(
    (rec) => rec && typeof rec.file === 'string' && normalizePathForCompare(rec.file) === normalizePathForCompare(settingsPath)
  );
  if (records.length === 0) return result;
  const expected = selectedPlan.expected_permission_rules || { allow: [], ask: [], deny: [] };
  const desired = {
    allow: new Set(expected.allow || []),
    ask: new Set(expected.ask || []),
    deny: new Set(expected.deny || []),
  };
  for (const bucket of ['allow', 'ask', 'deny']) {
    const seen = new Set();
    for (const rec of records) {
      for (const rule of Array.isArray(rec[bucket]) ? rec[bucket] : []) {
        if (typeof rule !== 'string' || seen.has(rule)) continue;
        seen.add(rule);
        if (!desired[bucket].has(rule)) result.stale[bucket].push(rule);
      }
    }
  }
  const staleCount = result.stale.allow.length + result.stale.ask.length + result.stale.deny.length;
  if (staleCount === 0) return result;
  if (!isRegularFile(settingsPath)) return result;
  const parsed = readJsonSafe(settingsPath, { allowEmptyObject: true });
  if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)
    || !parsed.data.permissions || typeof parsed.data.permissions !== 'object') return result;

  const pruneAll = options.pruneAllPermissions === true;
  const pruneAllow = options.pruneAllowPermissions === true || pruneAll;
  const removable = { allow: [], ask: [], deny: [] };
  for (const bucket of ['allow', 'ask', 'deny']) {
    const list = Array.isArray(parsed.data.permissions[bucket]) ? parsed.data.permissions[bucket] : [];
    const ruleSet = new Set(list);
    for (const rule of result.stale[bucket]) {
      const wants = bucket === 'allow' ? pruneAllow : pruneAll;
      if (wants && ruleSet.has(rule)) removable[bucket].push(rule);
    }
  }
  const removedCount = removable.allow.length + removable.ask.length + removable.deny.length;
  const remainingStale = staleCount - removedCount;
  if (remainingStale > 0) {
    youCheck.push({
      category: 'sync_permission_stale',
      target: settingsPath,
      message: `${remainingStale} stale merged permission rule(s) whose Claude Code source is gone remain in ${settingsPath} (${result.stale.allow.length - removable.allow.length} allow, ${result.stale.ask.length - removable.ask.length} ask, ${result.stale.deny.length - removable.deny.length} deny). Remove stale allow rules with --prune-allow-permissions; remove stale deny and ask rules too (which widens access) with --prune-all-permissions and a confirmed --plan-id.`,
    });
  }
  if (removable.ask.length + removable.deny.length > 0) {
    warnings.push({
      category: 'permissions_pruning_widening',
      target: settingsPath,
      message: `WIDENING WARNING (--prune-all-permissions): removing ${removable.ask.length} stale ask and ${removable.deny.length} stale deny rule(s) from ${settingsPath} widens what AGY allows. Review and confirm with --plan-id before applying.`,
    });
  }
  if (removedCount > 0) {
    result.removed = removable;
    result.op = {
      path: settingsPath,
      allow: removable.allow,
      ask: removable.ask,
      deny: removable.deny,
      detail: `Remove ${removable.allow.length} stale allow, ${removable.ask.length} stale ask and ${removable.deny.length} stale deny rule(s) whose Claude Code source is gone`,
    };
  }
  return result;
}

function agentsLinesPrune({
  manifest, paths, selectedPlan, selectedCategories, allSelected, youCheck, verified,
}) {
  /** @type {{ ops: any[], pruned: Array<{ file: string, lines: string[], line_categories: Array<string | null> }> }} */
  const result = { ops: [], pruned: [] };
  if (!verified) return result;
  const expected = new Map();
  for (const item of selectedPlan.expected_agents_md_lines || []) {
    expected.set(normalizePathForCompare(item.path), new Set((item.lines || []).map((line) => String(line).trim())));
  }
  /** @type {Map<string, { file: string, lines: string[], line_categories: Array<string | null>, containment_root?: string }>} */
  const groups = new Map();
  for (const rec of manifest.appended_lines || []) {
    if (!rec || typeof rec.file !== 'string' || typeof rec.line !== 'string') continue;
    if (!selectedRecordCategoryOk(rec.category, selectedCategories, allSelected)) continue;
    const file = path.resolve(rec.file);
    if (path.basename(file) !== 'AGENTS.md' || unsafeDestinationReason(file, paths)) continue;
    const fileNorm = normalizePathForCompare(file);
    const expectedLines = expected.get(fileNorm) || new Set();
    if (expectedLines.has(rec.line.trim())) continue;
    if (!isRegularFile(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    const present = text.split(/\r?\n/).some((line) => line.trim() === rec.line.trim());
    if (!present) continue;
    let group = groups.get(fileNorm);
    if (!group) {
      const repoRoot = repoRootFor(file, selectedPlan);
      group = { file, lines: [], line_categories: [], ...(repoRoot ? { containment_root: repoRoot } : {}) };
      groups.set(fileNorm, group);
    }
    if (!group.lines.includes(rec.line)) {
      group.lines.push(rec.line);
      group.line_categories.push(typeof rec.category === 'string' ? rec.category : null);
    }
  }
  for (const group of groups.values()) {
    result.ops.push({
      file: group.file,
      lines: group.lines,
      detail: `Remove ${group.lines.length} AGENTS.md reference line(s) whose Claude Code source is gone`,
      ...(group.containment_root ? { containment_root: group.containment_root } : {}),
    });
    result.pruned.push({ file: group.file, lines: group.lines, line_categories: group.line_categories });
  }
  return result;
}

/**
 * @param {{
 *   manifest: Record<string, any>,
 *   paths: Record<string, any>,
 *   selectedPlan: Record<string, any>,
 *   options: Record<string, any>,
 *   selectedCategories: Set<string>,
 *   allSelected: boolean,
 *   youCheck: object[],
 *   warnings: object[],
 * }} input
 */
export function planSyncPruning({
  manifest, paths, selectedPlan, options, selectedCategories, allSelected, youCheck, warnings,
}) {
  const unreadable = Array.isArray(selectedPlan.unreadable_sources) ? selectedPlan.unreadable_sources : [];
  if (unreadable.length > 0) {
    youCheck.push({
      category: 'sync_prune_unreadable_sources',
      target: unreadable[0],
      message: `Skipped all source-gone pruning because ${unreadable.length} Claude Code source file(s) could not be read: ${unreadable.slice(0, 10).join(', ')}${unreadable.length > 10 ? ', ...' : ''}. A missing source may still exist until those files are repaired; run --sync again after fixing them.`,
    });
    return {
      workspace_mcp_servers: [],
      registry_entries: [],
      permission_rules: { allow: [], ask: [], deny: [] },
      agents_lines: [],
      json_entry_removals: [],
      permission_rule_removals: [],
      agents_line_removals: [],
      permission_stale: { allow: [], ask: [], deny: [] },
    };
  }
  const verified = manifestIntegrity(manifest).status === 'verified';
  const workspace = workspaceMcpPrune({
    manifest, paths, selectedPlan, selectedCategories, allSelected, youCheck, verified,
  });
  const registry = registryEntryPrune({
    manifest, paths, selectedPlan, selectedCategories, allSelected, youCheck, verified,
  });
  const permissions = permissionPrune({
    manifest, paths, selectedPlan, selectedCategories, allSelected, options, youCheck, warnings, verified,
  });
  const agentsLines = agentsLinesPrune({
    manifest, paths, selectedPlan, selectedCategories, allSelected, youCheck, verified,
  });
  return {
    workspace_mcp_servers: workspace.pruned,
    registry_entries: registry.pruned,
    permission_rules: permissions.op ? permissions.removed : { allow: [], ask: [], deny: [] },
    agents_lines: agentsLines.pruned,
    json_entry_removals: registry.ops,
    permission_rule_removals: permissions.op ? [permissions.op] : [],
    agents_line_removals: agentsLines.ops,
    permission_stale: permissions.stale,
  };
}

export { GROUP_LIST };
