// Literal Antigravity targets for Claude Code deny and ask file rules written
// as patterns. Antigravity file rules take a literal path, a directory or a
// bare `*` (https://antigravity.google/docs/permissions), so a rule such as
// `Read(//**/*.pem)` is matched against the files that exist when the run
// starts: those inside the workspace and its added directories, and, for a
// pattern whose wildcards are all in its last segment, those in the one
// directory it names. Only names are read, never file contents. Files created
// during the run are not covered.

import fs from 'node:fs';
import path from 'node:path';

import { agyPathTarget, globMatchesPath, resolveRulePath, toPosixForm } from './policy/paths.mjs';
import { parseClaudeRule } from './policy/rules.mjs';

/** Bounds of one expansion. */
export const EXPANSION_LIMITS = Object.freeze({
  /** Directory entries examined across every root. */
  maxEntries: 20000,
  /** Literal targets one rule may add. */
  maxTargetsPerRule: 200,
  /** Literal targets all rules together may add. */
  maxTargets: 2000,
});

/** Directories walked after everything else, so they cannot use up the bound first. */
const LATE_DIRS = new Set(['.git', 'node_modules']);
const GLOB_CHAR_RE = /[*?[]/;
const UNSAFE_TARGET_RE = /[()\u0000-\u001f]/;

/**
 * @typedef {object} PatternRule
 * @property {string} rule rule text as written
 * @property {'deny'|'ask'} list
 * @property {string|undefined} settingsDir directory settings-relative rules anchor at
 * @property {string} source settings file the rule came from
 */

/**
 * @typedef {object} ExpandedRule
 * @property {string} rule
 * @property {'deny'|'ask'} list
 * @property {string} source
 * @property {string[]} targets literal Antigravity rules added for it
 * @property {boolean} truncated more files matched than the rule may add
 */

/**
 * @typedef {object} ExpansionResult
 * @property {ExpandedRule[]} rules
 * @property {number} entriesScanned
 * @property {boolean} capped the walk stopped at maxEntries
 */

/**
 * @typedef {object} ExpansionContext
 * @property {string[]} roots workspace and added directories (absolute)
 * @property {string} [cwd]
 * @property {string} [home]
 * @property {NodeJS.Platform} platform platform the rules are translated for
 * @property {NodeJS.Platform} [hostPlatform] platform the files live on
 * @property {Partial<typeof EXPANSION_LIMITS>} [limits]
 */

/**
 * @typedef {{native: string, posix: string, dir: boolean}} Entry
 */

/**
 * Expand pattern rules into literal targets for the files that exist now.
 * @param {PatternRule[]} rules
 * @param {ExpansionContext} ctx
 * @returns {ExpansionResult}
 */
export function expandPatternRules(rules, ctx) {
  const limits = { ...EXPANSION_LIMITS, ...(ctx.limits ?? {}) };
  const platform = ctx.platform === 'win32' ? 'win32' : 'posix';
  const fold = foldsCase(ctx, platform);
  if (!rules.length) return { rules: [], entriesScanned: 0, capped: false };
  const walk = walkRoots(ctx.roots, platform, limits.maxEntries);
  let budget = limits.maxTargets;
  /** @type {ExpandedRule[]} */
  const out = [];
  for (const r of rules) {
    const parsed = parseClaudeRule(r.rule, { list: r.list });
    const expanded = { rule: r.rule, list: r.list, source: r.source, targets: /** @type {string[]} */ ([]), truncated: false };
    out.push(expanded);
    if (parsed.kind !== 'path' || !parsed.path || parsed.path.negated) continue;
    const resolved = resolveRulePath(parsed.path, r.list, { cwd: ctx.cwd, home: ctx.home, settingsDir: r.settingsDir, platform });
    if (resolved.error) continue;
    const action = parsed.fileTool === 'Read' ? 'read_file' : 'write_file';
    const matches = (/** @type {string} */ p) => globMatchesPath(resolved.glob, p, platform)
      || (fold && globMatchesPath(resolved.glob.toLowerCase(), p.toLowerCase(), platform));
    const entries = [...walk.entries, ...listFixedDirectory(resolved.glob, platform, walk.seen)];
    /** @type {string[]} */
    const covered = [];
    for (const entry of entries) {
      if (covered.some((d) => entry.posix.startsWith(`${d}/`))) continue;
      // A target cannot hold parentheses or control characters, so such a
      // file stays uncovered like a file created during the run.
      if (UNSAFE_TARGET_RE.test(entry.posix) || !matches(entry.posix)) continue;
      if (expanded.targets.length >= limits.maxTargetsPerRule || budget <= 0) {
        expanded.truncated = true;
        break;
      }
      if (entry.dir) covered.push(entry.posix);
      expanded.targets.push(`${action}(${agyPathTarget(entry.posix, platform)})`);
      budget -= 1;
    }
  }
  return { rules: out, entriesScanned: walk.entries.length, capped: walk.capped };
}

/**
 * Whether path names are compared without case: Windows rules, macOS
 * volumes and Windows drives mounted in WSL.
 * @param {ExpansionContext} ctx
 * @param {'win32'|'posix'} platform
 * @returns {boolean}
 */
function foldsCase(ctx, platform) {
  if (platform === 'win32') return false;
  const host = ctx.hostPlatform ?? process.platform;
  return host === 'darwin' || ctx.roots.some((r) => /^\/mnt\/[a-z](?:\/|$)/i.test(r.replace(/\\/g, '/')));
}

/**
 * Breadth-first walk of the roots. Linked directories are listed but not
 * entered; `.git` and `node_modules` are entered last.
 * @param {string[]} roots
 * @param {'win32'|'posix'} platform
 * @param {number} maxEntries
 * @returns {{entries: Entry[], seen: Set<string>, capped: boolean}}
 */
function walkRoots(roots, platform, maxEntries) {
  /** @type {Entry[]} */
  const entries = [];
  const seen = new Set();
  const queue = [...new Set(roots)];
  /** @type {string[]} */
  const late = [];
  let capped = false;
  while ((queue.length || late.length) && !capped) {
    const dir = /** @type {string} */ (queue.length ? queue.shift() : late.shift());
    let dirents;
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirents) {
      if (entries.length >= maxEntries) {
        capped = true;
        break;
      }
      const native = path.join(dir, d.name);
      const posix = toPosixForm(native, platform);
      if (posix.error || posix.network) continue;
      const isDir = d.isDirectory();
      entries.push({ native, posix: posix.path, dir: isDir });
      seen.add(posix.path);
      if (isDir) (LATE_DIRS.has(d.name) ? late : queue).push(native);
    }
  }
  return { entries, seen, capped };
}

/**
 * The entries of the one directory a pattern names when all its wildcards are
 * in the last segment (`~/.ssh/id_*`). Network locations are not listed.
 * @param {string} glob absolute POSIX-form glob
 * @param {'win32'|'posix'} platform
 * @param {Set<string>} seen entries the walk already holds
 * @returns {Entry[]}
 */
function listFixedDirectory(glob, platform, seen) {
  const segs = glob.split('/').slice(1);
  const last = segs[segs.length - 1] ?? '';
  if (segs.length < 2 || !GLOB_CHAR_RE.test(last) || last.includes('**')) return [];
  if (segs.slice(0, -1).some((s) => GLOB_CHAR_RE.test(s))) return [];
  const dirPosix = `/${segs.slice(0, -1).join('/')}`;
  const native = nativeDirectory(dirPosix, platform);
  if (!native) return [];
  let dirents;
  try {
    dirents = fs.readdirSync(native, { withFileTypes: true });
  } catch {
    return [];
  }
  return dirents
    .map((d) => ({ native: path.join(native, d.name), posix: `${dirPosix}/${d.name}`, dir: d.isDirectory() }))
    .filter((e) => !seen.has(e.posix));
}

/**
 * Native form of an absolute POSIX-form directory, or null for a location
 * that should not be listed (another host on the network).
 * @param {string} dirPosix
 * @param {'win32'|'posix'} platform
 * @returns {string|null}
 */
function nativeDirectory(dirPosix, platform) {
  if (platform !== 'win32') return /^\/net\//.test(dirPosix) ? null : dirPosix;
  const drive = /^\/([a-z])(\/.*)?$/i.exec(dirPosix);
  if (drive) return `${drive[1].toUpperCase()}:${drive[2] ?? '/'}`;
  // `/server/share/...` is a UNC path once the drive letter is gone.
  return process.platform === 'win32' ? null : dirPosix;
}
