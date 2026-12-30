// Live Claude Code permission sync: reads the effective Claude Code settings
// files and translates their rules for Antigravity's session-only
// `--settings` policy through the parsed-command policy engine.

import os from 'node:os';
import path from 'node:path';

import { expandPatternRules } from './permission-expand.mjs';
import { collectMcpPreToolUseMatchers } from './policy/compile-agy.mjs';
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
 * @property {readonly string[]} [guardedMcpMatchers] Claude `PreToolUse` MCP matchers blocking allow rules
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
  platform = process.platform, listKind = 'deny', cwd, home, settingsDir, guardedMcpMatchers,
} = {}) {
  const res = translateClaudeRule(rule, listKind, {
    platform: platform === 'win32' ? 'win32' : 'posix',
    cwd,
    home,
    settingsDir,
    guardedMcpMatchers,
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
 * The deny and ask rules a run synced, as written in the Claude settings, to
 * name the one behind a refusal.
 * @typedef {object} SyncedRules
 * @property {import('./client-rules.mjs').ClientRules} rules
 * @property {import('./client-rules.mjs').PolicyContext} ctx
 *
 * @typedef {object} SyncedPermissions
 * @property {string} mode
 * @property {string[]} allow
 * @property {string[]} ask
 * @property {string[]} deny
 * @property {string[]} sources
 * @property {string[]} warnings
 * @property {string[]} errors user and managed settings files that exist but cannot be read
 * @property {UnenforcedRule[]} unenforced deny and ask rules Antigravity cannot apply as written
 * @property {{roots: number, entries_scanned: number, capped: boolean}} expansion
 * @property {SyncedRules} [synced] absent when sync is off
 */

/**
 * @param {string} filePath
 * @param {string[]} problems receives why an existing file could not be read
 * @returns {Record<string, any>|null}
 */
function readJsonSettingsSafe(filePath, problems) {
  const res = readJsonSafe(filePath, { requireObject: true });
  if (!res.ok) {
    if (res.error === 'PARSE_ERROR') {
      problems.push(`Malformed JSON in Claude settings file ${filePath}: ${res.message}`);
    } else if (res.error === 'INVALID_TYPE') {
      problems.push(`Invalid Claude settings file ${filePath}: expected JSON object`);
    } else {
      problems.push(`Failed to read Claude settings file ${filePath}: ${res.message}`);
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
 * @param {string[]} [options.expandRoots] directories whose existing files deny and ask patterns are expanded against
 * @param {NodeJS.Platform} [options.hostPlatform] platform the files live on, for case folding
 * @returns {SyncedPermissions}
 */
export function loadClaudePermissions({
  cwd = process.cwd(),
  env = process.env,
  homeDir,
  mode = 'deny-ask',
  readOnly = false,
  includeProjectSettings = true,
  platform = process.platform,
  expandRoots = [],
  hostPlatform = process.platform,
} = {}) {
  const normMode = String(mode ?? 'off').trim().toLowerCase();
  if (normMode === 'off') {
    return {
      mode: 'off', allow: [], ask: [], deny: [], sources: [], warnings: [], errors: [], unenforced: [],
      expansion: { roots: 0, entries_scanned: 0, capped: false },
    };
  }
  if (normMode !== 'deny-ask' && normMode !== 'all') {
    throw new Error(`Invalid sync-claude-permissions mode "${mode}" (expected "off", "deny-ask", or "all")`);
  }

  /** @type {string[]} */
  const warnings = [];
  /** @type {string[]} */
  const errors = [];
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
  /** @type {Array<{rule: string, list: 'deny'|'ask', source: string, reason: string, settingsDir: string|undefined}>} */
  const patternRules = [];
  /** @type {Array<{rule: string, list: 'deny'|'ask', source: string, reason: string}>} */
  const refusedRules = [];
  /** @type {import('./client-rules.mjs').RuleGroup[]} */
  const groups = [];

  /** @type {Array<{kind: 'user'|'project'|'managed', filePath: string, doc: Record<string, any>}>} */
  const loadedDocs = [];
  /** @type {Set<string>} */
  const guardedMatcherSet = new Set();
  for (const { kind, filePath } of candidates) {
    const key = normPath(filePath, platform);
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);

    const doc = readJsonSettingsSafe(filePath, kind === 'project' ? warnings : errors);
    if (!doc) continue;
    for (const matcher of collectMcpPreToolUseMatchers(doc.hooks)) guardedMatcherSet.add(matcher);
    loadedDocs.push({ kind, filePath, doc });
  }
  const guardedMcpMatchers = [...guardedMatcherSet].sort();

  for (const { kind, filePath, doc } of loadedDocs) {
    const perms = doc.permissions;
    if (!perms || typeof perms !== 'object' || Array.isArray(perms)) continue;

    let fileContributed = false;
    const settingsDir = kind === 'project' ? absCwd : path.dirname(filePath);
    /** @type {import('./client-rules.mjs').RuleGroup} */
    const group = { source: filePath, kind, settingsDir: settingsDir ?? '', allow: [], ask: [], deny: [] };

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
          platform, listKind, cwd: absCwd, home: effectiveHome, settingsDir, guardedMcpMatchers,
        });
        for (const translated of res.translatedAll) targetSet.add(translated);
        if (listKind !== 'allow' && res.translatedAll.length) group[listKind].push(String(rawRule).trim());
        if (res.blocked) warnings.push(`${res.reason} (from ${filePath})`);
        if (!res.unenforced || listKind === 'allow') continue;
        const rule = typeof rawRule === 'string' ? rawRule.trim() : String(rawRule);
        const entry = { rule, list: listKind, source: filePath, reason: res.reason ?? '' };
        if (res.translatedAll.length) patternRules.push({ ...entry, settingsDir });
        else refusedRules.push(entry);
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
      groups.push(group);
    }
  }

  if (skippedReadOnlyAllowCount > 0) {
    warnings.push(
      `Read-only mode applies deny/ask rules only; ignored ${skippedReadOnlyAllowCount} Claude permissions.allow rule(s) by design`,
    );
  }

  const expansion = expandPatternRules(
    patternRules.map((r) => ({ rule: r.rule, list: r.list, settingsDir: r.settingsDir, source: r.source })),
    { roots: expandRoots.map((r) => path.resolve(r)), cwd: absCwd, home: effectiveHome, platform, hostPlatform },
  );
  for (const r of expansion.rules) {
    for (const t of r.targets) (r.list === 'deny' ? denySet : askSet).add(t);
  }
  /** @type {UnenforcedRule[]} */
  const unenforced = [
    ...patternRules.map((r, i) => ({
      rule: r.rule,
      list: r.list,
      source: r.source,
      reason: 'pattern',
      expanded_targets: expansion.rules[i]?.targets.length ?? 0,
      ...(expansion.rules[i]?.truncated ? { truncated: true } : {}),
    })),
    ...refusedRules.map((r) => ({ rule: r.rule, list: r.list, source: r.source, reason: r.reason.replace(/^Could not translate \w+ rule "[^"]*": /, '') })),
  ];
  warnings.push(...unenforcedWarnings(patternRules.length, refusedRules, expansion));

  return {
    mode: normMode,
    allow: [...allowSet],
    ask: [...askSet],
    deny: [...denySet],
    sources,
    warnings,
    errors,
    unenforced,
    expansion: { roots: expandRoots.length, entries_scanned: expansion.entriesScanned, capped: expansion.capped },
    synced: {
      rules: { groups, sources, warnings: [], errors: [], counts: { allow: 0, ask: askSet.size, deny: denySet.size } },
      ctx: { cwd: absCwd ?? '', home: effectiveHome, platform: platform === 'win32' ? 'win32' : 'posix' },
    },
  };
}

/**
 * @typedef {object} UnenforcedRule
 * @property {string} rule
 * @property {'deny'|'ask'} list
 * @property {string} source settings file
 * @property {string} reason `pattern` for a file pattern Antigravity cannot match, else why it was not translated
 * @property {number} [expanded_targets] literal targets added for the files that exist now
 * @property {boolean} [truncated] more files matched than were added
 */

/** Refused rules named one by one before the warning lists only a count. */
const LISTED_REFUSALS = 3;

/**
 * One warning for the pattern rules and one for the refused rules, instead
 * of a line per rule.
 * @param {number} patternCount
 * @param {Array<{rule: string, list: string, source: string, reason: string}>} refused
 * @param {import('./permission-expand.mjs').ExpansionResult} expansion
 * @returns {string[]}
 */
function unenforcedWarnings(patternCount, refused, expansion) {
  /** @type {string[]} */
  const out = [];
  if (patternCount > 0) {
    const targets = expansion.rules.reduce((n, r) => n + r.targets.length, 0);
    const capped = expansion.capped ? ` (scan stopped after ${expansion.entriesScanned} entries)` : '';
    out.push(
      `${patternCount} deny/ask file pattern rule(s) covered ${targets} file(s)${capped}; `
      + 'AGY cannot match patterns, so new files are not covered. '
      + 'Use --enforce client to apply them as written, or review new files after the run '
      + '(provenance.claude_permissions_synced.unenforced)',
    );
  }
  if (refused.length > 0 && refused.length <= LISTED_REFUSALS) {
    for (const r of refused) out.push(`${r.reason} (from ${r.source})`);
  } else if (refused.length > 0) {
    const names = refused.slice(0, LISTED_REFUSALS).map((r) => r.rule).join(', ');
    out.push(`${refused.length} deny/ask rule(s) could not be translated for AGY, including ${names}; use --enforce client to apply them (provenance.claude_permissions_synced.unenforced)`);
  }
  return out;
}
