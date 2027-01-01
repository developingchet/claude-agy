// Shared Antigravity (AGY) tool names, event names, permission actions, and
// plugin MCP naming helpers used across policy translation, ACP client
// enforcement, and migration.
//
// `scripts/hook-bridge.mjs` remains standalone (zero relative imports) so it
// can be copied outside the repository; `tests/agy-schema-sync.test.mjs`
// asserts that its inline maps stay identical to this module.

export const AGY_MCP_TOOL_NAME = 'call_mcp_tool';
export const AGY_DEFAULT_SERVER_PREFIX_MAP = Object.freeze({ 'claude-user_': '' });
export const AGY_PLUGIN_PREFIX_RE = /^claude-[a-z0-9-]+_(.+)$/i;
export const AGY_MCP_SERVER_NAME_RE = /^[A-Za-z0-9_-]+$/;
export const AGY_MCP_TOOL_NAME_RE = /^[A-Za-z0-9_.-]+$/;

/** Antigravity permission actions (https://antigravity.google/docs/permissions). */
export const AGY_PERMISSION_ACTIONS = Object.freeze(new Set([
  'read_file',
  'write_file',
  'read_url',
  'execute_url',
  'download_url',
  'command',
  'mcp',
  'unsandboxed',
]));

/** Claude Code hook events mapped to AGY hook event names. */
export const AGY_EVENT_FOR_CLAUDE = Object.freeze({
  SessionStart: 'SessionStart',
  PreToolUse: 'PreToolUse',
  PostToolUse: 'PostToolUse',
  UserPromptSubmit: 'PreInvocation',
  Stop: 'Stop',
});

/** Claude Code tool names mapped to canonical AGY tool names. */
export const CLAUDE_TO_AGY_TOOL_MAP = Object.freeze({
  Read: 'read_file',
  Write: 'write_file',
  Edit: 'edit_file',
  MultiEdit: 'edit_file',
  NotebookEdit: 'notebook_edit',
  Bash: 'run_command',
  PowerShell: 'run_command',
  Grep: 'grep_search',
  Glob: 'find_by_name',
  LS: 'list_dir',
  WebFetch: 'read_url_content',
  WebSearch: 'search_web',
  Agent: 'invoke_subagent',
  Task: 'invoke_subagent',
});

/** AGY built-in tools mapped to their Claude Code tool equivalents. */
export const AGY_TO_CLAUDE_TOOL_MAP = Object.freeze({
  run_command: 'Bash',
  read_file: 'Read',
  write_file: 'Write',
  edit_file: 'Edit',
  search_web: 'WebSearch',
  invoke_subagent: 'Agent',
  grep_search: 'Grep',
  find_by_name: 'Glob',
  list_dir: 'LS',
  read_url_content: 'WebFetch',
  notebook_edit: 'NotebookEdit',
  call_mcp_tool: 'mcp',
});

/** Every AGY built-in tool name handled by `scripts/hook-bridge.mjs`. */
export const AGY_BUILTIN_TOOLS = Object.freeze(Object.keys(AGY_TO_CLAUDE_TOOL_MAP));

/** Canonical tool-kind matchers for ACP client enforcement (`acp-policy.mjs`). */
export const AGY_WRITE_TOOL_RE = /^(?:write_file|write_to_file|create_file|edit_file|replace_file_content|multi_replace_file_content|replace_in_file|delete_file|move_file|rename_file|apply_patch|multi_edit|multiedit|notebook_edit|edit_notebook|str_replace|str_replace_editor|insert_edit_into_file|create_directory|delete_directory)$/i;
export const AGY_READ_TOOL_RE = /^(?:view_file|read_file|view_file_outline|list_dir|grep_search|find_by_name)$/i;
export const AGY_COMMAND_TOOL_RE = /^(?:run_command|run_shell_command|execute_command)$/i;
export const AGY_FETCH_TOOL_RE = /^(?:read_url_content|read_url|fetch_url|web_fetch)$/i;

/**
 * Format a plugin-scoped MCP server name the way AGY exposes it in
 * `call_mcp_tool.args.ServerName` and permission rules.
 * @param {string} pluginName
 * @param {string} serverName
 * @returns {string}
 */
export function formatPluginMcpServer(pluginName, serverName) {
  return `${pluginName}_${serverName}`;
}

/**
 * Strip or rewrite an AGY plugin-prefixed MCP server name back to its Claude
 * server name using `prefixMap` (longest prefix first).
 * @param {string} rawServer
 * @param {Record<string, string> | null | undefined} [prefixMap]
 * @returns {{ ok: true, server: string } | { ok: false, reason: string }}
 */
export function normalizePluginPrefix(rawServer, prefixMap = AGY_DEFAULT_SERVER_PREFIX_MAP) {
  const map = prefixMap && typeof prefixMap === 'object' && !Array.isArray(prefixMap)
    ? prefixMap
    : AGY_DEFAULT_SERVER_PREFIX_MAP;
  const prefixes = Object.keys(map).sort((a, b) => b.length - a.length);
  for (const prefix of prefixes) {
    if (rawServer === prefix) {
      return { ok: false, reason: `unmapped AGY MCP name ${rawServer}` };
    }
    if (rawServer.startsWith(prefix)) {
      const replacement = typeof map[prefix] === 'string' ? map[prefix] : '';
      const mapped = `${replacement}${rawServer.slice(prefix.length)}`;
      if (!AGY_MCP_SERVER_NAME_RE.test(mapped) || mapped.includes('__')) {
        return { ok: false, reason: `unmapped AGY MCP name ${rawServer}` };
      }
      return { ok: true, server: mapped };
    }
  }
  return { ok: true, server: rawServer };
}
