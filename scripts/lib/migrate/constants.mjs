/**
 * Shared constants: the self-delegation denylist, path-safety patterns, Claude-to-AGY
 * field maps, accepted option values and the locations of the sibling scripts.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const MIGRATE_SCRIPT_PATH = path.join(SCRIPTS_DIR, 'migrate.mjs');
export const MCP_LAUNCHER_SOURCE_PATH = path.join(SCRIPTS_DIR, 'mcp-hidden.mjs');
export const HOOK_BRIDGE_SCRIPT_PATH = path.join(SCRIPTS_DIR, 'hook-bridge.mjs');

export const SELF_DELEGATION_DENYLIST = Object.freeze([
  'claude-agy',
  'agy',
  'antigravity',
  'agy-staff',
  'cc-antigravity',
  'cc-antigravity-plugin',
  'ask-antigravity',
  'delegate-agy',
  'agy-companion',
  'antigravity-plugins',
  'agy-antigravity-skill',
  'agy-delegate',
  'agy-migrate',
  'claude-antigravity',
  'antigravity-delegate',
  'delegate',
  'migrate',
]);

export const DANGEROUS_WIN_PATH_RE = /^(?:[\\/]{2}|[\\/]\?\?[\\/])/;
export const DANGEROUS_POSIX_PATH_RE = /^(?:\\\\|\\[?]{2}[\\/])/;
export const DOS_DEVICE_RE = /(?:^|[\\/])(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|[\\/:]|$)/i;

export const CLAUDE_ONLY_FRONTMATTER_KEYS = Object.freeze([
  'allowed-tools',
  'model',
  'disable-model-invocation',
  'context',
  'argument-hint',
]);

export const AGENT_TOOL_MAP = Object.freeze({
  Read: 'read_file',
  Write: 'write_file',
  Edit: 'edit_file',
  MultiEdit: 'edit_file',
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

export const AGENT_MODEL_MAP = Object.freeze({
  haiku: 'flash',
  opus: 'pro',
  sonnet: 'inherit',
  inherit: 'inherit',
});

export const AGENT_DROPPED_FIELDS = Object.freeze([
  'disallowedTools',
  'permissionMode',
  'hooks',
  'mcpServers',
  'maxTurns',
  'isolation',
  'omitClaudeMd',
  'memory',
]);

export const AGY_RULE_MAX_BYTES = 24000;
export const SECRET_KEY_PATTERN = /KEY|TOKEN|SECRET|PASS|AUTH/i;
export const CLAUDE_PLUGIN_ROOT_TOKEN = '${CLAUDE_PLUGIN_ROOT}';
export const AGY_PLUGIN_ROOT_TOKEN = '${PLUGIN_ROOT}';
export const PLAN_ID_PATTERN = /^[0-9a-f]{8}$/i;

export const HOOK_EVENT_MAP = Object.freeze({
  SessionStart: 'SessionStart',
  PreToolUse: 'PreToolUse',
  PostToolUse: 'PostToolUse',
  Stop: 'Stop',
  UserPromptSubmit: 'PreInvocation',
});

export const VALID_AGENTS_MODES = Object.freeze(['convert', 'link']);
// Filesystem links were probed on AGY 1.6.5: a junctioned skill folder in a
// plugin was counted by `plugin validate` but omitted from `plugin list` and
// not loaded. Only copy and JSON-pointer registry modes are offered.
export const VALID_LINK_MODES = Object.freeze(['copy', 'auto']);
export const VALID_APPLY_PERMISSIONS = Object.freeze(['off', 'deny-ask', 'all']);
export const SCRUB_ENV_KEYS = Object.freeze([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GOOGLE_GEMINI_BASE_URL',
  'AGY_ADC_AUTH',
  'GOOGLE_GENAI_USE_ENTERPRISE',
  'ANTIGRAVITY_PROJECT_ID',
  'VERTEX_API_KEY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
]);
