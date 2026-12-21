// Claude Code permission rules as the client-side policy for `--enforce
// client`: the same settings files that permission sync reads (user,
// project and managed), kept as Claude rule text and evaluated with the
// policy engine. Project allow rules stay review-only; project deny and ask
// rules apply.

import os from 'node:os';
import path from 'node:path';
import { evaluate } from './policy/index.mjs';
import { getEnvCaseInsensitive, isTestIsolation, normPath, readJsonSafe } from './util.mjs';
import { resolveRealPath } from './workspace-guard.mjs';

/**
 * @typedef {object} RuleGroup
 * @property {string} source settings file the rules came from
 * @property {'user'|'project'|'managed'} kind
 * @property {string} settingsDir anchor of settings-relative `/path` rules
 * @property {string[]} allow
 * @property {string[]} ask
 * @property {string[]} deny
 *
 * @typedef {object} ClientRules
 * @property {RuleGroup[]} groups
 * @property {string[]} sources
 * @property {string[]} warnings
 * @property {string[]} errors settings files that exist but could not be read; their rules are unknown
 * @property {{allow: number, ask: number, deny: number}} counts
 *
 * @typedef {object} PolicyContext
 * @property {string} cwd
 * @property {string} home
 * @property {'win32'|'posix'} platform
 * @property {NodeJS.Platform} [hostPlatform] operating system, for case folding; defaults to this host
 *
 * @typedef {object} PolicyDecision
 * @property {'allow'|'ask'|'deny'} decision
 * @property {boolean} ruleMatched a deny, ask or allow rule decided it, rather than the default
 * @property {string|null} rule the deciding rule as written
 * @property {string} reason
 */

const LISTS = /** @type {const} */ (['allow', 'ask', 'deny']);

/**
 * @param {Record<string, string|undefined>} env
 * @param {NodeJS.Platform} platform
 * @returns {string}
 */
function managedSettingsPath(env, platform) {
  if (platform === 'win32') {
    const programData = getEnvCaseInsensitive(env, 'ProgramData') || 'C:\\ProgramData';
    return path.resolve(programData, 'ClaudeCode', 'managed-settings.json');
  }
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json';
  return '/etc/claude-code/managed-settings.json';
}

/**
 * @param {unknown} list
 * @returns {string[]}
 */
function ruleStrings(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((r) => typeof r === 'string' && r.trim() !== '').map((r) => r.trim());
}

/**
 * Load the Claude Code permission rules that client-side enforcement applies.
 * @param {{cwd: string, env?: Record<string, string|undefined>, homeDir?: string|null, includeProjectSettings?: boolean, platform?: NodeJS.Platform}} opts
 * @returns {ClientRules}
 */
export function loadClientRules({ cwd, env = process.env, homeDir = null, includeProjectSettings = true, platform = process.platform }) {
  /** @type {string[]} */
  const warnings = [];
  /** @type {string[]} */
  const errors = [];
  const rawConfigDir = getEnvCaseInsensitive(env, 'CLAUDE_CONFIG_DIR');
  const rawAgyHome = getEnvCaseInsensitive(env, 'CLAUDE_AGY_HOME');
  const hasConfigDir = typeof rawConfigDir === 'string' && rawConfigDir.trim() !== '';
  const hasAgyHome = typeof rawAgyHome === 'string' && rawAgyHome.trim() !== '';
  const skipUser = isTestIsolation(env) && !hasConfigDir && !hasAgyHome;
  const home = homeDir ?? (hasAgyHome ? String(rawAgyHome).trim() : os.homedir());

  /** @type {Array<{kind: 'user'|'project'|'managed', filePath: string}>} */
  const candidates = [];
  if (!skipUser) {
    const userDir = hasConfigDir ? path.resolve(String(rawConfigDir).trim()) : path.resolve(home, '.claude');
    candidates.push({ kind: 'user', filePath: path.join(userDir, 'settings.json') });
    candidates.push({ kind: 'user', filePath: path.join(userDir, 'settings.local.json') });
  }
  if (includeProjectSettings && cwd) {
    candidates.push({ kind: 'project', filePath: path.resolve(cwd, '.claude', 'settings.json') });
    candidates.push({ kind: 'project', filePath: path.resolve(cwd, '.claude', 'settings.local.json') });
  }
  if (!skipUser) candidates.push({ kind: 'managed', filePath: managedSettingsPath(env, platform) });

  /** @type {RuleGroup[]} */
  const groups = [];
  const seen = new Set();
  for (const { kind, filePath } of candidates) {
    const key = normPath(filePath, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    const res = readJsonSafe(filePath, { requireObject: true });
    if (!res.ok) {
      errors.push(`Could not read Claude settings file ${filePath}: ${res.message}`);
      continue;
    }
    const perms = res.data?.permissions;
    if (!perms || typeof perms !== 'object' || Array.isArray(perms)) continue;
    const group = {
      source: filePath,
      kind,
      settingsDir: kind === 'project' ? path.resolve(cwd) : path.dirname(filePath),
      allow: ruleStrings(perms.allow),
      ask: ruleStrings(perms.ask),
      deny: ruleStrings(perms.deny),
    };
    if (kind === 'project' && group.allow.length > 0) {
      warnings.push(`Ignored ${group.allow.length} permissions.allow rule(s) from project settings ${filePath}: repository allow rules are review-only under client enforcement`);
      group.allow = [];
    }
    if (group.allow.length + group.ask.length + group.deny.length > 0) groups.push(group);
  }
  const counts = { allow: 0, ask: 0, deny: 0 };
  for (const g of groups) for (const list of LISTS) counts[list] += g[list].length;
  return { groups, sources: groups.map((g) => g.source), warnings, errors, counts };
}

/**
 * Bash rules restated as PowerShell rules, keyed back to the rule as written.
 * @param {string[]} rules
 * @param {Map<string, string>} written
 * @returns {string[]}
 */
function asPowerShellRules(rules, written) {
  return rules.map((r) => {
    const ps = r.replace(/^Bash\(/, 'PowerShell(');
    if (!written.has(ps)) written.set(ps, r);
    return ps;
  });
}

/**
 * @param {Array<{decision: 'allow'|'ask'|'deny', matched: string[], reasons: string[]}>} results
 * @param {(index: number) => boolean} countsForAllow
 * @param {Map<string, string>} [written] rule text as evaluated -> as written
 * @returns {PolicyDecision}
 */
function combine(results, countsForAllow, written = new Map()) {
  const asWritten = (/** @type {string|undefined} */ r) => (r === undefined ? null : (written.get(r) ?? r));
  for (const list of /** @type {const} */ (['deny', 'ask'])) {
    const hit = results.find((r) => r.decision === list && r.matched.length > 0);
    if (hit) {
      const rule = asWritten(hit.matched[0]);
      const reason = written.has(hit.matched[0]) || !hit.reasons[0] ? `${list} rule ${rule} matches` : hit.reasons[0];
      return { decision: list, ruleMatched: true, rule, reason };
    }
  }
  const allowed = results.find((r, i) => r.decision === 'allow' && countsForAllow(i));
  if (allowed) {
    const rule = asWritten(allowed.matched[0]);
    return { decision: 'allow', ruleMatched: true, rule, reason: `allow rule ${rule ?? ''} matches`.trim() };
  }
  const firstReason = results.find((r) => r.reasons.length > 0)?.reasons[0] ?? 'no rule covers the request';
  return { decision: 'ask', ruleMatched: false, rule: null, reason: firstReason };
}

/**
 * Decide a shell command line. On Windows AGY runs commands through
 * PowerShell, so the line is parsed as PowerShell against both PowerShell and
 * Bash rules; deny and ask rules are also matched against a POSIX parse.
 * @param {string} line
 * @param {ClientRules} rules
 * @param {PolicyContext} ctx
 * @returns {PolicyDecision}
 */
export function decideCommand(line, rules, ctx) {
  if (typeof line !== 'string' || !line.trim()) {
    return { decision: 'ask', ruleMatched: false, rule: null, reason: 'the request names no command' };
  }
  const results = [];
  /** @type {boolean[]} */
  const primary = [];
  /** @type {Map<string, string>} */
  const written = new Map();
  for (const g of rules.groups) {
    const base = { cwd: ctx.cwd, home: ctx.home, platform: ctx.platform, settingsDir: g.settingsDir };
    if (ctx.platform === 'win32') {
      const psRules = {
        allow: asPowerShellRules(g.allow, written),
        ask: asPowerShellRules(g.ask, written),
        deny: asPowerShellRules(g.deny, written),
      };
      results.push(evaluate({ tool: 'PowerShell', command: line }, psRules, base));
      primary.push(true);
      results.push(evaluate({ tool: 'Bash', command: line }, { ask: g.ask, deny: g.deny }, base));
      primary.push(false);
    } else {
      results.push(evaluate({ tool: 'Bash', command: line }, g, base));
      primary.push(true);
    }
  }
  return combine(results, (i) => primary[i], written);
}

/**
 * Decide a file request (`Read`, `Write` or `Edit`).
 * @param {'Read'|'Write'|'Edit'} tool
 * @param {string} filePath
 * @param {ClientRules} rules
 * @param {PolicyContext} ctx
 * @returns {PolicyDecision}
 */
export function decidePath(tool, filePath, rules, ctx) {
  /** @type {Array<{decision: 'allow'|'ask'|'deny', matched: string[], reasons: string[]}>} */
  const results = [];
  /** @type {boolean[]} */
  const primary = [];
  // macOS volumes and Windows drives under WSL ignore case, so `SECRET.TXT` is
  // the file a `secret.txt` deny rule names. Deny and ask rules are also
  // matched with the path and the rule patterns folded to lower case.
  const folded = ctx.platform !== 'win32' && caseInsensitiveVolume(filePath, ctx.hostPlatform ?? process.platform);
  const fold = (/** @type {string} */ v) => v.toLowerCase();
  for (const anchors of anchorSets(ctx, rules.groups)) {
    rules.groups.forEach((g, i) => {
      results.push(evaluate(
        { tool, path: filePath },
        g,
        { cwd: anchors.cwd, home: anchors.home, platform: ctx.platform, settingsDir: anchors.settingsDirs[i] },
      ));
      primary.push(true);
    });
    if (!folded) continue;
    rules.groups.forEach((g, i) => {
      results.push(evaluate(
        { tool, path: fold(filePath) },
        { ask: g.ask.map(foldRulePattern), deny: g.deny.map(foldRulePattern) },
        { cwd: fold(anchors.cwd), home: fold(anchors.home), platform: ctx.platform, settingsDir: fold(anchors.settingsDirs[i]) },
      ));
      primary.push(false);
    });
  }
  return combine(results, (i) => primary[i]);
}

/**
 * The directories path rules are anchored at (working directory, home and
 * each group's settings directory) as given and, when any of them differs,
 * at their real locations. A request's paths are judged both as reported and
 * at their real location, and a real location matches only rules anchored at
 * real directories. They differ when a directory is reached through a link or
 * an alias: macOS's temporary directory under `/var` is `/private/var`, and a
 * Windows path may carry 8.3 short names (`C:\PROGRA~1`).
 * Without access to the context's file system (another platform's paths) the
 * anchors are used as given.
 * @param {PolicyContext} ctx
 * @param {RuleGroup[]} groups
 * @returns {Array<{cwd: string, home: string, settingsDirs: string[]}>}
 */
function anchorSets(ctx, groups) {
  const given = { cwd: ctx.cwd, home: ctx.home, settingsDirs: groups.map((g) => g.settingsDir) };
  const host = ctx.hostPlatform ?? process.platform;
  if (host !== process.platform || (ctx.platform === 'win32') !== (host === 'win32')) return [given];
  const real = (/** @type {string} */ p) => (typeof p === 'string' && p ? resolveRealPath(p) : p);
  const resolved = { cwd: real(given.cwd), home: real(given.home), settingsDirs: given.settingsDirs.map(real) };
  const same = resolved.cwd === given.cwd
    && resolved.home === given.home
    && resolved.settingsDirs.every((d, i) => d === given.settingsDirs[i]);
  return same ? [given] : [given, resolved];
}

/**
 * @param {string} filePath
 * @param {NodeJS.Platform} hostPlatform
 * @returns {boolean}
 */
function caseInsensitiveVolume(filePath, hostPlatform) {
  return hostPlatform === 'darwin' || /^\/mnt\/[a-z](?:\/|$)/i.test(filePath.replace(/\\/g, '/'));
}

/**
 * Lower-case the pattern of a rule such as `Edit(~/Secret.TXT)`, keeping the tool name.
 * @param {string} rule
 * @returns {string}
 */
function foldRulePattern(rule) {
  const open = rule.indexOf('(');
  return open < 0 ? rule : `${rule.slice(0, open)}${rule.slice(open).toLowerCase()}`;
}

/**
 * Decide a URL fetch.
 * @param {string} url
 * @param {ClientRules} rules
 * @returns {PolicyDecision}
 */
export function decideUrl(url, rules) {
  return combine(rules.groups.map((g) => evaluate({ tool: 'WebFetch', url }, g)), () => true);
}
