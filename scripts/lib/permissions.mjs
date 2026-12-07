// Live Claude Code permission sync: reads the effective Claude Code settings
// files and translates their rules for Antigravity's session-only
// `--settings` policy through the parsed-command policy engine.

import os from 'node:os';
import path from 'node:path';

import { translateClaudeRule } from './policy/translate.mjs';
import {
  getEnvCaseInsensitive,
  isTestIsolation,
  normPath,
  readJsonSafe,
} from './util.mjs';

/**
 * @typedef {object} TranslateOptions
 * @property {NodeJS.Platform} [platform] Node platform name; `win32` selects Windows path handling
 * @property {'allow'|'ask'|'deny'} [listKind]
 * @property {string} [cwd] working directory that relative path rules resolve against
 * @property {string} [home] home directory for `~/` rules
 * @property {string} [settingsDir] directory that `/path` rules anchor at
 */

/**
 * @typedef {object} TranslatedRule
 * @property {string|null} translated first Antigravity rule, or null when refused
 * @property {string[]} translatedAll every Antigravity rule the Claude rule needs
 * @property {boolean} [blocked] an allow rule was refused because it could widen
 * @property {boolean} [unenforced] a deny or ask rule could not be expressed,
 *   or was translated to a pattern Antigravity may not match
 * @property {string} [reason]
 */

/**
 * Translate one Claude Code permission rule into Antigravity `permissions`
 * syntax (https://antigravity.google/docs/permissions). Allow rules that could
 * widen what Claude Code allows are refused with `blocked: true`; deny and ask
 * rules compile to forms that match at least what Claude Code matches, and
 * one that cannot be expressed is reported with `unenforced: true`.
 * @param {unknown} rule
 * @param {TranslateOptions} [options]
 * @returns {TranslatedRule}
 */
export function translateClaudePermissionRule(rule, {
  platform = process.platform, listKind = 'deny', cwd, home, settingsDir,
} = {}) {
  const res = translateClaudeRule(rule, listKind, {
    platform: platform === 'win32' ? 'win32' : 'posix',
    cwd,
    home,
    settingsDir,
  });
  if (res.ok && res.unmatched && listKind !== 'allow') {
    const label = typeof rule === 'string' ? rule.trim() : String(rule);
    return { translated: res.rules[0], translatedAll: res.rules, unenforced: true, reason: `${listKind} rule "${label}" may not be enforced: ${res.unmatched}` };
  }
  if (res.ok) return { translated: res.rules[0], translatedAll: res.rules };
  const label = typeof rule === 'string' ? rule.trim() : String(rule);
  if (!res.reportable) return { translated: null, translatedAll: [], reason: `Skipped permission rule "${label}": ${res.reason}` };
  if (listKind === 'allow') {
    return { translated: null, translatedAll: [], blocked: true, reason: `Refused allow rule "${label}": ${res.reason}` };
  }
  return { translated: null, translatedAll: [], unenforced: true, reason: `Could not translate ${listKind} rule "${label}": ${res.reason}` };
}

/**
 * @param {string} filePath
 * @param {string[]} warnings
 * @returns {Record<string, any>|null}
 */
function readJsonSettingsSafe(filePath, warnings) {
  const res = readJsonSafe(filePath, { requireObject: true });
  if (!res.ok) {
    if (res.error === 'PARSE_ERROR') {
      warnings.push(`Malformed JSON in Claude settings file ${filePath}: ${res.message}`);
    } else if (res.error === 'INVALID_TYPE') {
      warnings.push(`Invalid Claude settings file ${filePath}: expected JSON object`);
    } else {
      warnings.push(`Failed to read Claude settings file ${filePath}: ${res.message}`);
    }
    return null;
  }
  return res.exists && !res.empty ? res.data : null;
}

/**
 * Live single-source-of-truth reader for Claude Code `permissions` (`deny`, `ask`,
 * and optionally `allow` when `mode === 'all'` and `!readOnly`). Allow rules
 * come only from user and managed settings; project settings contribute
 * deny/ask rules, and their allow rules are reported as review-only.
 *
 * Relative path rules resolve against `cwd`, `~/` rules against the home
 * directory, and `/path` rules against the settings source: the working
 * directory for project settings, the settings file's directory otherwise.
 *
 * Never reads OAuth credentials or `~/.gemini` files.
 * @param {object} [options]
 * @param {string} [options.cwd]
 * @param {Record<string, string|undefined>} [options.env]
 * @param {string} [options.homeDir]
 * @param {string} [options.mode] off, deny-ask or all
 * @param {boolean} [options.readOnly]
 * @param {boolean} [options.includeProjectSettings]
 * @param {NodeJS.Platform} [options.platform]
 * @returns {{mode: string, allow: string[], ask: string[], deny: string[], sources: string[], warnings: string[]}}
 */
export function loadClaudePermissions({
  cwd = process.cwd(),
  env = process.env,
  homeDir,
  mode = 'deny-ask',
  readOnly = false,
  includeProjectSettings = true,
  platform = process.platform,
} = {}) {
  const normMode = String(mode ?? 'off').trim().toLowerCase();
  if (normMode === 'off') {
    return { mode: 'off', allow: [], ask: [], deny: [], sources: [], warnings: [] };
  }
  if (normMode !== 'deny-ask' && normMode !== 'all') {
    throw new Error(`Invalid sync-claude-permissions mode "${mode}" (expected "off", "deny-ask", or "all")`);
  }

  /** @type {string[]} */
  const warnings = [];
  /** @type {string[]} */
  const sources = [];
  /** @type {Set<string>} */
  const allowSet = new Set();
  /** @type {Set<string>} */
  const askSet = new Set();
  /** @type {Set<string>} */
  const denySet = new Set();

  const rawClaudeConfigDir = getEnvCaseInsensitive(env, 'CLAUDE_CONFIG_DIR');
  const rawClaudeAgyHome = getEnvCaseInsensitive(env, 'CLAUDE_AGY_HOME');
  const hasClaudeConfigDir = typeof rawClaudeConfigDir === 'string' && rawClaudeConfigDir.trim() !== '';
  const hasClaudeAgyHome = typeof rawClaudeAgyHome === 'string' && rawClaudeAgyHome.trim() !== '';
  const skipUserSettings = isTestIsolation(env) && !hasClaudeConfigDir && !hasClaudeAgyHome;

  const effectiveHome = homeDir
    ?? (hasClaudeAgyHome ? String(rawClaudeAgyHome).trim() : os.homedir());
  const absCwd = cwd ? path.resolve(cwd) : undefined;

  /** @type {Array<{kind: 'user'|'project'|'managed', filePath: string}>} */
  const candidates = [];
  if (!skipUserSettings) {
    const userClaudeDir = hasClaudeConfigDir
      ? path.resolve(String(rawClaudeConfigDir).trim())
      : (effectiveHome ? path.resolve(effectiveHome, '.claude') : null);
    if (userClaudeDir) {
      candidates.push({ kind: 'user', filePath: path.resolve(userClaudeDir, 'settings.json') });
      candidates.push({ kind: 'user', filePath: path.resolve(userClaudeDir, 'settings.local.json') });
    }
  }
  if (includeProjectSettings && cwd) {
    candidates.push({ kind: 'project', filePath: path.resolve(cwd, '.claude', 'settings.json') });
    candidates.push({ kind: 'project', filePath: path.resolve(cwd, '.claude', 'settings.local.json') });
  }

  // Managed policy is part of Claude Code's effective permissions and is not
  // shadowed by user or project files.
  if (platform === 'win32') {
    const programData = getEnvCaseInsensitive(env, 'ProgramData') || 'C:\\ProgramData';
    candidates.push({ kind: 'managed', filePath: path.resolve(programData, 'ClaudeCode', 'managed-settings.json') });
  } else if (platform === 'darwin') {
    candidates.push({ kind: 'managed', filePath: '/Library/Application Support/ClaudeCode/managed-settings.json' });
  } else {
    candidates.push({ kind: 'managed', filePath: '/etc/claude-code/managed-settings.json' });
  }

  const seenPaths = new Set();
  let skippedReadOnlyAllowCount = 0;

  for (const { kind, filePath } of candidates) {
    const key = normPath(filePath, platform);
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);

    const doc = readJsonSettingsSafe(filePath, warnings);
    if (!doc) continue;
    const perms = doc.permissions;
    if (!perms || typeof perms !== 'object' || Array.isArray(perms)) continue;

    let fileContributed = false;
    const settingsDir = kind === 'project' ? absCwd : path.dirname(filePath);

    /**
     * @param {unknown} rawList
     * @param {'allow'|'ask'|'deny'} listKind
     * @param {Set<string>} targetSet
     */
    const processList = (rawList, listKind, targetSet) => {
      if (!Array.isArray(rawList) || rawList.length === 0) return;
      fileContributed = true;
      for (const rawRule of rawList) {
        const res = translateClaudePermissionRule(rawRule, {
          platform, listKind, cwd: absCwd, home: effectiveHome, settingsDir,
        });
        for (const translated of res.translatedAll) targetSet.add(translated);
        if (res.blocked || res.unenforced) warnings.push(`${res.reason} (from ${filePath})`);
      }
    };

    processList(perms.deny, 'deny', denySet);
    processList(perms.ask, 'ask', askSet);

    if (normMode === 'all' && Array.isArray(perms.allow) && perms.allow.length > 0) {
      if (readOnly) {
        skippedReadOnlyAllowCount += perms.allow.length;
      } else if (kind === 'project') {
        // A cloned repository's settings may tighten (deny/ask) but never widen.
        warnings.push(
          `Ignored ${perms.allow.length} permissions.allow rule(s) from project settings ${filePath}: repository allow rules are review-only; copy them to user settings to apply them`,
        );
      } else {
        processList(perms.allow, 'allow', allowSet);
      }
    }

    if (fileContributed) {
      sources.push(filePath);
    }
  }

  if (skippedReadOnlyAllowCount > 0) {
    warnings.push(
      `Ignored ${skippedReadOnlyAllowCount} Claude permissions.allow rule(s) because --read-only is active (only deny/ask rules were merged)`,
    );
  }

  return {
    mode: normMode,
    allow: [...allowSet],
    ask: [...askSet],
    deny: [...denySet],
    sources,
    warnings,
  };
}
