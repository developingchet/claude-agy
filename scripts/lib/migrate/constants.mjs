/**
 * Shared constants: the self-delegation denylist, path-safety patterns, Claude-to-AGY
 * field maps, accepted option values and the locations of the sibling scripts.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AGY_EVENT_FOR_CLAUDE, CLAUDE_TO_AGY_TOOL_MAP } from '../agy-schema.mjs';

const SCRIPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const MIGRATE_SCRIPT_PATH = path.join(SCRIPTS_DIR, 'migrate.mjs');
export const MCP_LAUNCHER_SOURCE_PATH = path.join(SCRIPTS_DIR, 'mcp-hidden.mjs');
export const HOOK_BRIDGE_SCRIPT_PATH = path.join(SCRIPTS_DIR, 'hook-bridge.mjs');
export const PERMISSION_GUARD_SCRIPT_PATH = path.join(SCRIPTS_DIR, 'permission-guard.mjs');
export const PERMISSION_GUARD_HOOK_ID = 'claude-user-permissions';
export const PLUGIN_ICON_SOURCE_PATH = path.resolve(SCRIPTS_DIR, '..', '.claude-plugin', 'icon.png');

export const CLAUDE_USER_PLUGIN_DISPLAY_NAME = 'AGY Claude Sync';
export const CLAUDE_USER_PLUGIN_DESCRIPTION = 'User rules, skills, agents, MCP servers, and proposed hooks synced from Claude Code by claude-agy.';
export const CLAUDE_PROJECT_PLUGIN_DISPLAY_NAME = 'AGY Claude Sync (Project)';
export const CLAUDE_PROJECT_PLUGIN_DESCRIPTION = 'Project rules, skills, agents, and proposed hooks synced from Claude Code by claude-agy.';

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

export const AGENT_TOOL_MAP = CLAUDE_TO_AGY_TOOL_MAP;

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

export const AGENT_FIELD_DROP_REASONS = Object.freeze({
  disallowedTools: 'AGY subagent frontmatter supports an allowlist (tools) only, not a disallowedTools denylist.',
  permissionMode: 'AGY subagent frontmatter does not expose Claude permissionMode overrides.',
  hooks: 'AGY does not support per-agent frontmatter hooks; configure hooks in hooks.json instead.',
  mcpServers: 'AGY subagent frontmatter does not support per-agent mcpServers definitions.',
  maxTurns: 'AGY subagent frontmatter does not support a maxTurns limit.',
  isolation: 'AGY subagent frontmatter does not support Claude worktree isolation settings.',
  omitClaudeMd: 'AGY subagent frontmatter has no equivalent for omitting parent CLAUDE.md instructions.',
  memory: 'AGY subagent frontmatter has no equivalent for Claude per-agent memory scopes.',
});

export const AGENT_TOOL_DROP_REASONS = Object.freeze({
  TaskCreate: 'Claude task-list tool has no AGY subagent tool equivalent.',
  TaskGet: 'Claude task-list tool has no AGY subagent tool equivalent.',
  TaskList: 'Claude task-list tool has no AGY subagent tool equivalent.',
  TaskUpdate: 'Claude task-list tool has no AGY subagent tool equivalent.',
  TaskOutput: 'Claude background-task output tool has no AGY subagent tool equivalent.',
  TaskStop: 'Claude background-task stop tool has no AGY subagent tool equivalent.',
  AskUserQuestion: 'Claude interactive question tool has no AGY subagent tool equivalent.',
  Workflow: 'Claude workflow runner tool has no AGY subagent tool equivalent.',
  NotebookEdit: 'Claude notebook editing tool has no AGY subagent tool equivalent.',
  Monitor: 'Claude background monitor tool has no AGY subagent tool equivalent.',
  EnterWorktree: 'Claude git worktree tool has no AGY subagent tool equivalent.',
  ExitWorktree: 'Claude git worktree tool has no AGY subagent tool equivalent.',
  Skill: 'Claude Skill invocation tool has no AGY subagent tool equivalent.',
  ToolSearch: 'Claude deferred-tool search tool has no AGY subagent tool equivalent.',
  TodoWrite: 'Claude todo-list tool has no AGY subagent tool equivalent.',
  TodoRead: 'Claude todo-list tool has no AGY subagent tool equivalent.',
});

export const AGY_RULE_MAX_BYTES = 24000;
export const SECRET_KEY_PATTERN = /KEY|TOKEN|SECRET|PASS|AUTH/i;
export const CLAUDE_PLUGIN_ROOT_TOKEN = '${CLAUDE_PLUGIN_ROOT}';
export const AGY_PLUGIN_ROOT_TOKEN = '${PLUGIN_ROOT}';
export const PLAN_ID_PATTERN = /^[0-9a-f]{8}$/i;

export const HOOK_EVENT_MAP = AGY_EVENT_FOR_CLAUDE;

export const VALID_AGENTS_MODES = Object.freeze(['convert']);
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
