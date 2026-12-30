/**
 * Migration plan context: resolved paths, option-derived modes, the operation
 * lists every planning step appends to, and the staging helpers they share.
 */

import fs from 'node:fs';
import path from 'node:path';

import { VALID_AGENTS_MODES, VALID_APPLY_PERMISSIONS } from './constants.mjs';
import { extractYamlScalar, parseFrontmatter } from './frontmatter.mjs';
import {
  isDirectory,
  isRegularFile,
  normalizePathForCompare,
  readJsonSafe,
  readUtf8Safe,
  safeRealpath,
  sha256Hex,
  toPosixPath,
} from './fs-utils.mjs';
import { buildExcludeList, resolveRuntimePaths, validateCliPath } from './path-guard.mjs';

/**
 * Where Claude Code keeps its managed (organization) settings on a platform,
 * the same locations client enforcement reads.
 * @param {Record<string, string | undefined>} [env]
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
export function managedSettingsPathFor(env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    const entry = Object.entries(env).find(([key]) => key.toLowerCase() === 'programdata');
    const raw = entry ? entry[1] : '';
    const programData = typeof raw === 'string' && raw.trim() ? raw.trim() : 'C:\\ProgramData';
    return path.win32.resolve(programData, 'ClaudeCode', 'managed-settings.json');
  }
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json';
  return '/etc/claude-code/managed-settings.json';
}

// Managed settings are read-only: read for reporting and translation, never
// written. A --home override is an isolated/test profile and skips the host's
// system-wide managed file; an explicit managedSettingsPath option is for
// callers that know the file.
function loadManagedSettings(options, paths, warnings, unreadableSources) {
  /** @type {string | null} */
  let managedPath = null;
  if (typeof options.managedSettingsPath === 'string' && options.managedSettingsPath.trim()) {
    managedPath = validateCliPath(options.managedSettingsPath, 'managed-settings');
  } else if (!paths.homeOverridden) {
    managedPath = managedSettingsPathFor(process.env, process.platform);
  }
  if (!managedPath || !isRegularFile(managedPath)) return null;
  const parsed = readJsonSafe(managedPath);
  if (parsed.ok && parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)) {
    return { path: managedPath, label: 'Claude managed settings', scope: 'managed', data: parsed.data };
  }
  if (!parsed.ok) {
    unreadableSources.push(managedPath);
    warnings.push({
      category: 'settings',
      target: managedPath,
      message: `Failed to parse Claude managed settings: ${parsed.error}`,
    });
  }
  return null;
}

function createParityCounters() {
  return {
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
}

function resolveAgentsMode(options, useJsonRegistry, paths, warnings) {
  const requestedAgentsMode = VALID_AGENTS_MODES.includes(options.agentsMode)
    ? options.agentsMode
    : 'convert';
  if (requestedAgentsMode === 'link' && !useJsonRegistry) {
    warnings.push({
      category: 'agents_mode',
      target: paths.agentsJsonPath,
      message: '--agents-mode link needs --experimental-json-registry because agents.json pointers are opt-in; the default copies agents as AGY-native .md files.',
    });
    return 'convert';
  }
  return requestedAgentsMode;
}

// Stage a text file write, recording identical existing content as unchanged.
function createTextFileStager({ filesToWrite, unchangedItems, unchangedFiles }) {
  return (targetPath, content, category, detail) => {
    const resolved = path.resolve(targetPath);
    if (isRegularFile(resolved)) {
      const existing = fs.readFileSync(resolved, 'utf8');
      if (existing === content) {
        unchangedItems.push({ category, target: resolved, detail: `${detail} (already up to date)` });
        unchangedFiles.push({ target: resolved, category, sha256: sha256Hex(Buffer.from(content, 'utf8')) });
        return 'unchanged';
      }
      filesToWrite.push({ path: resolved, content, action: 'update', category, detail });
      return 'update';
    }
    filesToWrite.push({ path: resolved, content, action: 'create', category, detail });
    return 'create';
  };
}

// Read and cache the entries of an existing skills.json or agents.json. A
// malformed file is cached as unusable so it is never overwritten.
function loadRegistryEntries(jsonRegistryCache, resolvedJson, jsonKey, warnings, warnCategory) {
  if (jsonRegistryCache.has(jsonKey)) return jsonRegistryCache.get(jsonKey);
  if (!isRegularFile(resolvedJson)) {
    jsonRegistryCache.set(jsonKey, { ok: true, entries: [], warnedMalformed: false });
    return jsonRegistryCache.get(jsonKey);
  }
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
  return jsonRegistryCache.get(jsonKey);
}

function findRegisteredEntry(entries, targetNorm) {
  return entries.find((existing) => {
    const existingPath = typeof existing === 'string' ? existing : existing && existing.path;
    return typeof existingPath === 'string' && normalizePathForCompare(existingPath) === targetNorm;
  });
}

// Stage a live pointer entry in skills.json or agents.json, deduplicating
// existing and already staged entries.
function createJsonPointerStager({ excludeList, warnings, unchangedItems, jsonMerges, expectedJsonEntries }) {
  const jsonRegistryCache = new Map(); // normFile -> { ok, entries, warnedMalformed }
  const stagedPointerPaths = new Map(); // normFile -> Set<normDir>

  return (targetJsonPath, dirToRegister, category, detail, warnCategory, extraExcludes = []) => {
    const resolvedJson = path.resolve(targetJsonPath);
    const jsonKey = normalizePathForCompare(resolvedJson);
    const posixDir = toPosixPath(dirToRegister);
    const targetNorm = normalizePathForCompare(dirToRegister);
    const mergedExcludes = [...excludeList];
    const seenExcludeLower = new Set(mergedExcludes.map((e) => String(e).toLowerCase()));
    for (const extra of Array.isArray(extraExcludes) ? extraExcludes : []) {
      const trimmed = String(extra || '').trim();
      if (!trimmed || seenExcludeLower.has(trimmed.toLowerCase())) continue;
      seenExcludeLower.add(trimmed.toLowerCase());
      mergedExcludes.push(trimmed);
    }
    if (!expectedJsonEntries.some((item) => normalizePathForCompare(item.file) === jsonKey
      && item.path_key === 'entries' && normalizePathForCompare(item.entry.path) === targetNorm)) {
      expectedJsonEntries.push({
        file: resolvedJson,
        path_key: 'entries',
        entry: { path: posixDir, exclude: [...mergedExcludes] },
        category,
      });
    }

    const cached = loadRegistryEntries(jsonRegistryCache, resolvedJson, jsonKey, warnings, warnCategory);
    if (!cached.ok) {
      unchangedItems.push({
        category,
        target: resolvedJson,
        detail: `Skipped live ${path.basename(resolvedJson)} entry for ${posixDir} (existing JSON malformed)`,
      });
      return 'unchanged';
    }

    const existing = findRegisteredEntry(cached.entries, targetNorm);
    if (existing !== undefined) {
      const existingExcludes = new Set(
        Array.isArray(existing && existing.exclude)
          ? existing.exclude.map((e) => String(e).toLowerCase())
          : []
      );
      const missingDeny = mergedExcludes.filter((d) => !existingExcludes.has(d.toLowerCase()));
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
        exclude: [...mergedExcludes],
      },
      category,
      detail,
    });
    return 'planned';
  };
}

/**
 * Scan one skills directory and record every subdirectory holding a SKILL.md
 * by both directory name and parsed frontmatter `name:` (lowercased).
 * @param {string} skillsDir
 * @param {string} label
 * @param {Map<string, string>} out
 */
function recordSkillsDir(skillsDir, label, out) {
  if (!isDirectory(skillsDir)) return;
  let entries = [];
  try {
    entries = fs.readdirSync(skillsDir).sort();
  } catch {
    return;
  }
  for (const name of entries) {
    const dir = path.join(skillsDir, name);
    const skillMd = path.join(dir, 'SKILL.md');
    if (!isDirectory(dir) || !isRegularFile(skillMd)) continue;
    const key = name.toLowerCase();
    if (!out.has(key)) out.set(key, label);
    try {
      const parsed = parseFrontmatter(readUtf8Safe(skillMd));
      const fmName = extractYamlScalar(parsed, 'name');
      if (fmName) {
        const fmKey = fmName.trim().toLowerCase();
        if (fmKey && !out.has(fmKey)) out.set(fmKey, label);
      }
    } catch {
      // Directory name already recorded.
    }
  }
}

/**
 * Native global skill locations AGY discovers without migration.
 * Never scans migrated `claude-*` plugins so re-runs and --sync stay idempotent.
 * @param {Record<string, any>} paths
 * @returns {Map<string, string>}
 */
function readExistingAgySkillNames(paths) {
  /** @type {Map<string, string>} */
  const out = new Map();
  recordSkillsDir(path.join(paths.homeDir, '.agents', 'skills'), '~/.agents/skills', out);
  recordSkillsDir(path.join(paths.geminiConfigDir, 'skills'), '~/.gemini/config/skills', out);
  recordSkillsDir(path.join(paths.homeDir, '.gemini', 'antigravity', 'skills'), '~/.gemini/antigravity/skills', out);
  if (isDirectory(paths.pluginsDir)) {
    let pluginEntries = [];
    try {
      pluginEntries = fs.readdirSync(paths.pluginsDir).sort();
    } catch {
      pluginEntries = [];
    }
    for (const pluginName of pluginEntries) {
      if (pluginName.toLowerCase().startsWith('claude-')) continue;
      const pluginSkillsDir = path.join(paths.pluginsDir, pluginName, 'skills');
      recordSkillsDir(pluginSkillsDir, `plugin:${pluginName}`, out);
    }
  }
  return out;
}

/**
 * Native global agent locations AGY discovers without migration.
 * @param {Record<string, any>} paths
 * @returns {Map<string, string>}
 */
function readExistingAgyAgentNames(paths) {
  /** @type {Map<string, string>} */
  const out = new Map();
  const roots = [
    [path.join(paths.homeDir, '.agents', 'agents'), '~/.agents/agents'],
    [path.join(paths.geminiConfigDir, 'agents'), '~/.gemini/config/agents'],
    [path.join(paths.homeDir, '.gemini', 'antigravity', 'agents'), '~/.gemini/antigravity/agents'],
  ];
  for (const [dir, label] of roots) {
    if (!isDirectory(dir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dir).sort();
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.toLowerCase().endsWith('.md')) continue;
      const full = path.join(dir, entry);
      if (!isRegularFile(full)) continue;
      const key = entry.slice(0, -3).toLowerCase();
      if (key && !out.has(key)) out.set(key, label);
    }
  }
  return out;
}

function readClaudeJson(paths, warnings, unreadableSources) {
  if (!isRegularFile(paths.claudeJsonPath)) return null;
  const parsed = readJsonSafe(paths.claudeJsonPath);
  if (parsed.ok && parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)) {
    return parsed.data;
  }
  unreadableSources.push(paths.claudeJsonPath);
  if (!parsed.ok) {
    warnings.push({
      category: 'claude_json',
      target: paths.claudeJsonPath,
      message: `Failed to parse ~/.claude.json: ${parsed.error}`,
    });
  }
  return null;
}

// Read ~/.claude/settings.json and ~/.claude/settings.local.json, in that order.
function loadUserSettings(paths, warnings, unreadableSources) {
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
        unreadableSources.push(sf.path);
        warnings.push({
          category: 'settings',
          target: sf.path,
          message: `Failed to parse ${sf.label}: ${parsed.error}`,
        });
      }
    }
  }
  return loadedSettings;
}

// settings.local.json overrides settings.json.
function mergeEnabledPlugins(loadedSettings) {
  const enabledPluginsMap = {};
  for (const sf of loadedSettings) {
    if (sf.data.enabledPlugins && typeof sf.data.enabledPlugins === 'object' && !Array.isArray(sf.data.enabledPlugins)) {
      Object.assign(enabledPluginsMap, sf.data.enabledPlugins);
    }
  }
  return enabledPluginsMap;
}

// Server names already in AGY's mcp_config.json are never overwritten.
function readExistingAgyServerNames(paths, warnings) {
  const existingAgyServerNames = new Set();
  if (!isRegularFile(paths.agyMcpConfigPath)) return existingAgyServerNames;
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
  return existingAgyServerNames;
}

export function createPlanContext(options) {
  const paths = resolveRuntimePaths(options);
  const { list: excludeList, lowerSet: denySetLower } = buildExcludeList(options.excludes || []);

  // Copying is the default for portability; live JSON-registry pointers are opt-in.
  const useJsonRegistry = options.experimentalJsonRegistry === true;
  const applyPermissions = VALID_APPLY_PERMISSIONS.includes(options.applyPermissions)
    ? options.applyPermissions
    : 'off';

  const warnings = [];
  const unchangedItems = [];
  const unchangedFiles = [];
  const agentDecisions = [];
  const filesToWrite = []; // { path, content, action: 'create'|'update', category, detail }
  const jsonMerges = []; // { path, path_key: 'entries', entry, category, detail }
  const expectedJsonEntries = []; // every pointer the sources ask for, present or not
  const effectiveAgentsMode = resolveAgentsMode(options, useJsonRegistry, paths, warnings);
  const unreadableSources = []; // Claude Code files that name other sources and could not be parsed
  const claudeJson = readClaudeJson(paths, warnings, unreadableSources);
  const loadedSettings = loadUserSettings(paths, warnings, unreadableSources);
  const managedSettings = loadManagedSettings(options, paths, warnings, unreadableSources);

  return {
    options,
    paths,
    excludeList,
    denySetLower,
    useJsonRegistry,
    applyPermissions,
    notesApplyPermissions: VALID_APPLY_PERMISSIONS.includes(options.notesApplyPermissions)
      ? options.notesApplyPermissions
      : applyPermissions,
    useNativeImport: Boolean(options.useNativeImport),
    warnings,
    unreadableSources,
    youCheck: [],
    staysBehind: [],
    skippedDenied: [],
    filesToWrite,
    copiedPluginFiles: [], // { source, target, sha256, category, detail }
    jsonMerges,
    permissionMerges: [], // { path, mode, allow, ask, deny, create_if_missing, category, detail }
    nativePluginImports: [], // { fullKey, pluginName, marketplace, installPath, targetPluginName, targetPluginDir, category, detail }
    agentsMdAppends: [], // { path, lines, create_if_missing, category, detail }
    unchangedItems,
    unchangedFiles,
    agentDecisions,
    effectiveAgentsMode,
    claudeUserPluginDir: path.join(paths.pluginsDir, 'claude-user'),
    flags: { needsClaudeUserPlugin: false },
    claudeDirReal: isDirectory(paths.claudeDir) ? safeRealpath(paths.claudeDir) : null,
    usedUserCmdSlugs: new Set(),
    usedUserRuleSlugs: new Set(['claude-user-memory']),
    usedUserAgentSlugs: new Set(),
    deferredRepoStayAgents: [],
    parity: createParityCounters(),
    expectedAgentsMdLines: new Map(),
    expectedJsonEntries,
    expectedPermissionRules: null,
    workspaceMcpProduced: [],
    stageTextFile: createTextFileStager({ filesToWrite, unchangedItems, unchangedFiles }),
    stageJsonArrayPointer: createJsonPointerStager({
      excludeList, warnings, unchangedItems, jsonMerges, expectedJsonEntries,
    }),
    claudeJson,
    loadedSettings,
    managedSettings,
    enabledPluginsMap: mergeEnabledPlugins(loadedSettings),
    existingAgyServerNames: readExistingAgyServerNames(paths, warnings),
    existingAgySkillNames: readExistingAgySkillNames(paths),
    existingAgyAgentNames: readExistingAgyAgentNames(paths),
    migratedMcpPrefixMap: { 'claude-user_': '' },
    migratedMcpServerAliases: new Map(),
    guardedMcpMatchers: new Set(),
    knownSkillNames: new Set(),
    skillReferences: [],
  };
}
