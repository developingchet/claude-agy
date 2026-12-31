/**
 * Narrows a built plan to the categories selected with --only and recounts parity.
 */

import path from 'node:path';

import { isInsideRoot } from './path-guard.mjs';
import { agentsMdDetail } from './plan-projects.mjs';

const PARITY_KEYS_BY_CATEGORY = Object.freeze({
  standalone_skill: ['skills'],
  skill_frontmatter: ['skills'],
  skill_missing_manifest: ['skills'],
  skill_symlink: ['skills'],
  standalone_skills: ['skills'],
  plugin_skill: ['skills', 'plugins'],
  plugin_skills_link: ['skills', 'plugins'],
  plugin_skill_frontmatter: ['skills', 'plugins'],
  project_skill: ['skills'],
  project_skill_frontmatter: ['skills'],
  project_skill_missing_manifest: ['skills'],
  project_nested_claude_md: ['claude_md'],
  project_local_claude_md: ['claude_md'],
  plugin_agent: ['agents', 'plugins'],
  standalone_command: ['commands'],
  standalone_command_frontmatter: ['commands'],
  standalone_command_syntax: ['commands'],
  standalone_command_collision: ['commands'],
  project_command: ['commands'],
  project_command_frontmatter: ['commands'],
  project_command_syntax: ['commands'],
  project_command_collision: ['commands'],
  plugin_command: ['commands', 'plugins'],
  plugin_command_frontmatter: ['commands', 'plugins'],
  plugin_command_syntax: ['commands', 'plugins'],
  plugin_command_collision: ['commands', 'plugins'],
  user_claude_rule: ['rules'],
  project_claude_rule: ['rules'],
  user_claude_md: ['claude_md'],
  project_claude_md: ['claude_md'],
  custom_agent: ['agents'],
  custom_agents: ['agents'],
  project_agent: ['agents'],
  agent_link_frontmatter: ['agents'],
  custom_agents_link: ['agents'],
  mcp: ['mcp_servers'],
  mcp_servers: ['mcp_servers'],
  workspace_mcp: ['mcp_servers'],
  agy_mcp_config: ['mcp_servers'],
  plugin_mcp: ['mcp_servers', 'plugins'],
  plugin_mcp_entry: ['mcp_servers', 'plugins'],
  plugin_mcp_support: ['mcp_servers', 'plugins'],
  plugins: ['plugins'],
  claude_plugin: ['plugins'],
  native_plugin_import: ['plugins'],
  hooks: ['hooks'],
  user_hooks: ['hooks'],
  user_hooks_unmapped: ['hooks'],
  hooks_unmapped: ['hooks'],
  plugin_hooks: ['hooks', 'plugins'],
  plugin_hooks_unmapped: ['hooks', 'plugins'],
  hook_bridge: ['hooks'],
  hook_bridge_config: ['hooks'],
  project_hook_bridge: ['hooks'],
  project_hook_bridge_config: ['hooks'],
  plugin_hook_bridge: ['hooks', 'plugins'],
  plugin_hook_bridge_config: ['hooks', 'plugins'],
  project_hooks: ['hooks'],
  project_hooks_unmapped: ['hooks'],
  permissions: ['permissions'],
  permissions_proposed: ['permissions'],
  permissions_notes: ['permissions'],
  permissions_guide: ['permissions'],
  permissions_guard_script: ['permissions'],
  permissions_guard_rules: ['permissions'],
  permissions_guard_proposal: ['permissions'],
  permissions_merge: ['permissions'],
  permissions_widening: ['permissions'],
  user_memory: ['user_memory'],
  user_memory_chunked: ['user_memory'],
  private_auto_memory: ['user_memory'],
  settings: ['settings'],
  claude_settings: ['settings'],
  claude_json: ['settings'],
  agy_settings: ['settings'],
});

const MARKER_CATEGORIES = new Set(['claude_user_plugin', 'claude_project_plugin', 'claude_plugin']);

// One AGENTS.md update can hold CLAUDE.md and rule references, which belong
// to different groups.
function keepSelectedLines(agentsMdAppends, onlyCategories) {
  for (let i = agentsMdAppends.length - 1; i >= 0; i -= 1) {
    const append = agentsMdAppends[i];
    const kept = append.line_categories
      .map((category, index) => ({ category, line: append.lines[index] }))
      .filter((item) => onlyCategories.has(item.category));
    if (kept.length === 0) {
      agentsMdAppends.splice(i, 1);
      continue;
    }
    const lines = kept.map((item) => item.line);
    agentsMdAppends[i] = {
      ...append,
      lines,
      line_categories: kept.map((item) => item.category),
      category: kept[0].category,
      detail: agentsMdDetail(lines, !append.create_if_missing),
    };
  }
}

/**
 * Narrow the plan's operation lists in place.
 * @returns {string[]} existing plugin manifests that differ from the planned
 *   one and whose plugin still holds a selected artifact: --only leaves them
 *   as they are, and --sync must not take them for files whose source is gone
 */
export function filterPlanByOnly({
  onlyCategories,
  filesToWrite,
  copiedPluginFiles,
  jsonMerges,
  permissionMerges,
  nativePluginImports,
  agentsMdAppends,
  unchangedItems,
  unchangedFiles = [],
  parity,
}) {
  if (!onlyCategories) return [];
  // A scoped migration still needs the AGY discovery marker for each plugin
  // holding selected files, whether those files are planned or unchanged.
  const selectedArtifacts = [...filesToWrite, ...copiedPluginFiles, ...unchangedItems]
    .filter((item) => onlyCategories.has(item.category) && !MARKER_CATEGORIES.has(item.category))
    .map((item) => item.target || item.path)
    .filter(Boolean);
  const markerDir = (item) => item.plugin_dir || path.dirname(item.path || item.target);
  const markers = [...filesToWrite, ...copiedPluginFiles, ...unchangedItems, ...unchangedFiles]
    .filter((item) => MARKER_CATEGORIES.has(item.category)
      && selectedArtifacts.some((file) => isInsideRoot(markerDir(item), file)));
  const requiredMarkers = new Set(markers.filter((item) => item.action !== 'update'));
  const differingMarkers = markers
    .filter((item) => item.action === 'update' && !onlyCategories.has(item.category))
    .map((item) => item.path);
  const filterInPlace = (arr) => {
    for (let i = arr.length - 1; i >= 0; i -= 1) {
      if (!onlyCategories.has(arr[i].category) && !requiredMarkers.has(arr[i])) arr.splice(i, 1);
    }
  };
  filterInPlace(jsonMerges);
  filterInPlace(permissionMerges);
  filterInPlace(nativePluginImports);
  filterInPlace(filesToWrite);
  filterInPlace(copiedPluginFiles);
  keepSelectedLines(agentsMdAppends, onlyCategories);
  filterInPlace(unchangedItems);
  filterInPlace(unchangedFiles);

  for (const row of Object.values(parity)) {
    if (row && typeof row === 'object' && 'planned' in row) {
      row.planned = 0;
      row.unchanged = 0;
    }
  }
  const count = (category, field, amount = 1) => {
    for (const key of PARITY_KEYS_BY_CATEGORY[category] || []) {
      if (parity[key]) parity[key][field] += amount;
    }
  };
  const operations = [
    ...jsonMerges,
    ...permissionMerges,
    ...nativePluginImports,
    ...filesToWrite,
    ...copiedPluginFiles,
  ];
  for (const op of operations) count(op.category, 'planned');
  for (const append of agentsMdAppends) for (const category of append.line_categories) count(category, 'planned');
  for (const item of unchangedItems) count(item.category, 'unchanged');
  return differingMarkers;
}
