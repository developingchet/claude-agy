/**
 * Narrows a built plan to the categories selected with --only and recounts parity.
 */

import path from 'node:path';

import { isInsideRoot } from './path-guard.mjs';

const PARITY_KEYS_BY_CATEGORY = Object.freeze({
  standalone_skill: ['skills'],
  skill_frontmatter: ['skills'],
  skill_missing_manifest: ['skills'],
  skill_symlink: ['skills'],
  plugin_skill: ['skills', 'plugins'],
  plugin_skill_frontmatter: ['skills', 'plugins'],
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
  mcp: ['mcp_servers'],
  agy_mcp_config: ['mcp_servers'],
  plugin_mcp: ['mcp_servers', 'plugins'],
  plugin_mcp_entry: ['mcp_servers', 'plugins'],
  plugin_mcp_support: ['mcp_servers', 'plugins'],
  plugins: ['plugins'],
  claude_plugin: ['plugins'],
  native_plugin_import: ['plugins'],
  hooks: ['hooks'],
  hooks_unmapped: ['hooks'],
  plugin_hooks: ['hooks', 'plugins'],
  permissions: ['permissions'],
  permissions_merge: ['permissions'],
  permissions_widening: ['permissions'],
  user_memory_chunked: ['user_memory'],
  private_auto_memory: ['user_memory'],
  settings: ['settings'],
  claude_settings: ['settings'],
  claude_json: ['settings'],
  agy_settings: ['settings'],
});

export function filterPlanByOnly({
  onlyCategories,
  filesToWrite,
  copiedPluginFiles,
  jsonMerges,
  permissionMerges,
  nativePluginImports,
  agentsMdAppends,
  unchangedItems,
  parity,
}) {
  if (!onlyCategories) return;
  // A scoped migration still needs the AGY discovery marker for each plugin
  // receiving selected files. Include unchanged components so rerunning a
  // pre-fix migration repairs a missing marker without recopying the skill.
  const markerCategories = new Set(['claude_user_plugin', 'claude_project_plugin', 'claude_plugin']);
  const selectedArtifacts = [...filesToWrite, ...copiedPluginFiles, ...unchangedItems]
    .filter((item) => onlyCategories.has(item.category) && !markerCategories.has(item.category))
    .map((item) => item.target || item.path)
    .filter(Boolean);
  const requiredMarkers = new Set(filesToWrite.filter((item) =>
    item.action === 'create' && markerCategories.has(item.category)
    && selectedArtifacts.some((file) => isInsideRoot(path.dirname(item.path), file))
  ));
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
  filterInPlace(agentsMdAppends);
  filterInPlace(unchangedItems);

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
    ...agentsMdAppends,
  ];
  for (const op of operations) count(op.category, 'planned');
  for (const item of unchangedItems) count(item.category, 'unchanged');
}
