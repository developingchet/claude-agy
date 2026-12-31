// Compile one Claude Code rule into Antigravity `action(target)` rules.
//
// Antigravity (https://antigravity.google/docs/permissions): `command(...)`
// prefix-matches words on POSIX shells, needs a full-line exact match on
// Windows shells, and `command(regex:...)` is checked against the raw line;
// precedence is Deny > Ask > Allow. A plain literal target would therefore
// widen an exact Claude rule on POSIX shells, so allow rules always compile to
// an anchored full-line regex. Argument wildcards become a positive character
// class without shell metacharacters, quotes for grouping excepted, so no
// compiled allow can carry chaining, substitution, redirection, globbing,
// PowerShell `(...)`/`{...}` or cmd.exe `%VAR%`/`^`. Every allow regex is
// checked against interpreter canaries and spliced chaining probes before it
// is returned. Deny and ask rules compile to forms that match at least what
// Claude Code matches: the literal word prefix and an unanchored regex.
// Antigravity evaluates the inner command of its own transparent wrappers
// (timeout, nohup, nice, env), so environment assignments made through `env`
// reach an allowed inner command there; that behaviour is Antigravity's.

import { AGY_PLUGIN_PREFIX_RE } from '../agy-schema.mjs';
import { INJECTIONS, chainingProbes, interpreterCanaries } from './canaries.mjs';
import { agyPathTarget, isBroadPathGlob, platformOf, resolveRulePath } from './paths.mjs';
import { SAFE_ENV_VARS } from './programs.mjs';
import { parseClaudeRule, ruleTokenSets } from './rules.mjs';
import { unwrapCommand } from './wrappers.mjs';

/**
 * @typedef {{ok: true, agyRule: string, agyRules: string[], notes: string[], unmatched?: string|null} | {ok: false, reason: string}} CompileResult
 * @typedef {object} CompileOptions
 * @property {import('./rules.mjs').RuleList} [list] allow, ask or deny when the rule is given as text
 * @property {boolean} [workspaceRelative] without `cwd`, compile working-directory rules to
 *   targets relative to the Antigravity workspace root instead of refusing them
 * @property {readonly string[]} [guardedMcpMatchers] Claude `PreToolUse` MCP matchers whose
 *   matched servers must refuse `allow` rules so an AGY allow never skips a hook's `ask`
 * @property {Map<string, Iterable<string>> | Record<string, readonly string[]>} [mcpServerAliases]
 *   AGY plugin-prefixed server names emitted alongside each migrated Claude MCP server name
 * @typedef {import('./paths.mjs').PathContext & CompileOptions} CompileContext
 */

/** Characters an argument wildcard may produce. */
export const ARG_CLASS = "[-A-Za-z0-9 _.,:=+@#/\\\\'\"]";
const POSIX_LITERAL_RE = /^[A-Za-z0-9_@+=:,./-]+$/;
const PWSH_LITERAL_RE = /^[A-Za-z0-9_@+=:,./\\-]+$/;
const PLAIN_TARGET_RE = /^[^()\s\u0000-\u001f]+$/;
const MAX_RESTRICT_WILDCARDS = 4;
const GLOB_CHAR_RE = /[*?[]/;
// Stand-in working directory for workspace-relative targets. It is deep
// enough that up to four `..` segments of a deny rule stay below its root.
const WORKSPACE_SEGMENTS = Object.freeze(['.agy-workspace-0', '.agy-workspace-1', '.agy-workspace-2', '.agy-workspace-3', '.agy-workspace-4']);
const WORKSPACE_BASE = `/${WORKSPACE_SEGMENTS.join('/')}`;

const MAX_MCP_MATCHER_CHARS = 4096;
const MCP_MATCHER_TOKEN_RE = /(?<![A-Za-z0-9_])mcp__/;
const PLUGIN_PREFIX_RE = AGY_PLUGIN_PREFIX_RE;

/**
 * Collect Claude `PreToolUse` matcher regexes that explicitly target MCP tools
 * (`mcp__...`). Catch-all `*` and non-MCP matchers are excluded so unrelated
 * hooks do not block every MCP allow rule.
 * @param {unknown} hooksObj
 * @returns {string[]}
 */
export function collectMcpPreToolUseMatchers(hooksObj) {
  if (!hooksObj || typeof hooksObj !== 'object' || Array.isArray(hooksObj)) return [];
  const pre = /** @type {Record<string, any>} */ (hooksObj).PreToolUse;
  if (!Array.isArray(pre)) return [];
  /** @type {Set<string>} */
  const out = new Set();
  for (const entry of pre) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (typeof entry.matcher !== 'string') continue;
    const trimmed = entry.matcher.trim();
    if (!trimmed || trimmed.length > MAX_MCP_MATCHER_CHARS) continue;
    if (!MCP_MATCHER_TOKEN_RE.test(trimmed)) continue;
    try {
      new RegExp(trimmed);
      out.add(trimmed);
    } catch {
      // Ignore invalid regexes here; hook validation reports them separately.
    }
  }
  return [...out];
}

/**
 * Whether any Claude `PreToolUse` MCP matcher covers `(server, tool)`.
 * Checks both the raw server name and its stripped form (when AGY prefixes a
 * migrated plugin server as `claude-<slug>_<server>`), and applies
 * `serverPrefixMap` when supplied.
 * @param {string} server
 * @param {string | null} tool
 * @param {readonly string[] | undefined | null} matchers
 * @param {Record<string, string> | null} [serverPrefixMap]
 * @returns {boolean}
 */
export function matchesGuardedMcpHook(server, tool, matchers, serverPrefixMap = null) {
  if (!Array.isArray(matchers) || matchers.length === 0) return false;
  if (typeof server !== 'string' || !server) return false;
  const serverCandidates = new Set([server]);
  if (serverPrefixMap && typeof serverPrefixMap === 'object') {
    for (const [prefix, replacement] of Object.entries(serverPrefixMap)) {
      if (server.startsWith(prefix) && server.length > prefix.length) {
        serverCandidates.add(`${replacement}${server.slice(prefix.length)}`);
      }
    }
  }
  const stripped = PLUGIN_PREFIX_RE.exec(server);
  if (stripped && stripped[1]) serverCandidates.add(stripped[1]);
  const toolCandidates = (tool === null || tool === '*' || tool === '')
    ? ['', 'tool']
    : [tool];
  /** @type {string[]} */
  const names = [];
  for (const s of serverCandidates) {
    for (const t of toolCandidates) {
      names.push(`mcp__${s}__${t}`);
    }
  }
  for (const rawMatcher of matchers) {
    if (typeof rawMatcher !== 'string') continue;
    const trimmed = rawMatcher.trim();
    if (!trimmed || trimmed.length > MAX_MCP_MATCHER_CHARS || !MCP_MATCHER_TOKEN_RE.test(trimmed)) continue;
    let re;
    try {
      re = new RegExp(trimmed);
    } catch {
      continue;
    }
    if (names.some((name) => re.test(name))) return true;
  }
  return false;
}

/**
 * Whether an Antigravity `mcp(<server>/<tool>)` rule targets an MCP server
 * matched by one of the given Claude `PreToolUse` MCP hook matchers.
 * @param {unknown} rule
 * @param {readonly string[] | undefined | null} [matchers]
 * @returns {boolean}
 */
export function isGuardedMcpAgyRule(rule, matchers = []) {
  if (typeof rule !== 'string') return false;
  if (!Array.isArray(matchers) || matchers.length === 0) return false;
  const match = /^mcp\(([^/()]+)\/([^()]*)\)$/i.exec(rule.trim());
  if (!match) return false;
  return matchesGuardedMcpHook(match[1], match[2] === '*' ? null : match[2], matchers);
}

/**
 * @param {string} reason
 * @returns {CompileResult}
 */
function refuse(reason) {
  return { ok: false, reason };
}

/**
 * @param {string[]} rules
 * @param {string[]} [notes]
 * @param {string|null} [unmatched] why Antigravity may not match the rules
 * @returns {CompileResult}
 */
function accept(rules, notes = [], unmatched = null) {
  return { ok: true, agyRule: rules[0], agyRules: rules, notes, unmatched };
}

/**
 * @param {string} s
 * @returns {string}
 */
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Letters as `[Aa]` classes, for case-insensitive matching without flags.
 * @param {string} s
 * @returns {string}
 */
function foldCase(s) {
  return escapeRegExp(s).replace(/[A-Za-z]/g, (c) => `[${c.toUpperCase()}${c.toLowerCase()}]`);
}

/**
 * Compile a Claude Code rule for Antigravity.
 * @param {string|import('./rules.mjs').ParsedRule} rule
 * @param {CompileContext} [ctx] `list` selects allow/ask/deny when `rule` is a string
 * @returns {CompileResult}
 */
export function compileForAgy(rule, ctx = {}) {
  const parsed = typeof rule === 'string' ? parseClaudeRule(rule, { list: ctx.list ?? 'allow' }) : rule;
  if (parsed.errors.length) return refuse(parsed.errors.join('; '));
  if (parsed.kind === 'command') return parsed.list === 'allow' ? compileCommandAllow(parsed) : compileCommandRestrict(parsed);
  if (parsed.kind === 'path') return compilePath(parsed, ctx);
  if (parsed.kind === 'domain') return compileDomain(parsed);
  if (parsed.kind === 'mcp') return compileMcp(parsed, ctx);
  return refuse(`${parsed.tool || parsed.source} rules have no Antigravity equivalent`);
}

/**
 * @param {import('./rules.mjs').ParsedRule} rule
 * @param {(part: string) => string} lit
 * @param {string} wild
 * @returns {string[]}
 */
function tokenPieces(rule, lit, wild) {
  return rule.tokens.map((t) => t.parts.map((p) => ('wild' in p ? wild : lit(p.lit))).join(''));
}

/**
 * Sample lines the compiled rule matches, and the same lines with an
 * injection spliced in at each wildcard.
 * @param {import('./rules.mjs').ParsedRule} rule
 * @returns {{samples: string[], spliced: string[]}}
 */
function samplesOf(rule) {
  const fill = (/** @type {string} */ w) => tokenPieces(rule, (s) => s, w);
  const join = (/** @type {string[]} */ pieces) => (rule.trailingWildcard && pieces[pieces.length - 1] === '' ? pieces.slice(0, -1) : pieces).join(' ');
  const samples = [join(fill('')), join(fill('x'))];
  const spliced = rule.wildcardCount > 0 ? INJECTIONS.map((inj) => join(fill(inj))) : [];
  return { samples, spliced };
}

/**
 * @param {import('./rules.mjs').ParsedRule} rule
 * @returns {CompileResult}
 */
function compileCommandAllow(rule) {
  if (rule.bare) return refuse(`${rule.source} matches every command`);
  if (rule.hasOperators) return refuse(`${rule.source} contains shell operators or expansions`);
  if (rule.tokens[0].parts.some((p) => 'wild' in p)) return refuse(`${rule.source} has a wildcard in the program name`);
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(rule.literalTokens[0] ?? '')) return refuse(`${rule.source} starts with an environment assignment`);
  // `C:x` (often a Windows path whose backslashes a POSIX rule read as
  // escapes) is relative to a drive's current directory on Windows shells,
  // so the program it runs cannot be known.
  if (/^[A-Za-z]:(?![\\/])/.test(rule.literalTokens[0] ?? '')) return refuse(`${rule.source} names a drive-relative program path`);
  const shell = rule.shell ?? 'posix';
  const literalRe = shell === 'powershell' ? PWSH_LITERAL_RE : POSIX_LITERAL_RE;
  for (const t of rule.tokens) {
    for (const p of t.parts) {
      if ('lit' in p && !literalRe.test(p.lit)) return refuse(`${rule.source}: "${p.lit}" contains characters a shell interprets`);
    }
  }
  const u = unwrapCommand(rule.literalTokens, { shell, partial: rule.wildcardCount > 0 });
  if (u.opaque || u.inlineCode) return refuse(`${rule.source}: ${u.reasons.join('; ')}`);
  if (!u.complete || rule.literalTokens.length <= u.controlEnd) {
    return refuse(`${rule.source}: the wildcard reaches what runs (${u.reasons.join('; ') || 'control prefix'})`);
  }
  const envVar = u.envAssignments.map((a) => a.split('=')[0]).find((n) => !SAFE_ENV_VARS.has(n));
  if (envVar) return refuse(`${rule.source} sets ${envVar}`);
  const pieces = tokenPieces(rule, escapeRegExp, `${ARG_CLASS}*`);
  const body = rule.trailingWildcard
    ? `^${pieces.slice(0, -1).join(' ')}(?: ${ARG_CLASS}*)?$`
    : `^${pieces.join(' ')}$`;
  const failure = verifyAllowRegex(body, rule);
  if (failure) return refuse(`${rule.source}: ${failure}`);
  return accept([`command(regex:${body})`]);
}

/**
 * @param {string} body
 * @param {import('./rules.mjs').ParsedRule} rule
 * @returns {string|null}
 */
function verifyAllowRegex(body, rule) {
  let re;
  try {
    re = new RegExp(body);
  } catch (err) {
    return `compiled pattern is invalid (${/** @type {Error} */ (err).message})`;
  }
  for (const canary of interpreterCanaries()) {
    if (re.test(canary)) return `compiled pattern matches interpreter form ${JSON.stringify(canary)}`;
  }
  const { samples, spliced } = samplesOf(rule);
  for (const probe of chainingProbes(samples, spliced)) {
    if (re.test(probe)) return `compiled pattern matches ${JSON.stringify(probe)}`;
  }
  return null;
}

/**
 * @param {import('./rules.mjs').ParsedRule} rule
 * @returns {CompileResult}
 */
function compileCommandRestrict(rule) {
  if (rule.bare) return accept(['command(*)']);
  const fold = rule.shell === 'powershell' ? foldCase : escapeRegExp;
  /** @type {string[]} */
  const out = [];
  const words = rule.literalTokens;
  if (words.length && words.every((w) => PLAIN_TARGET_RE.test(w))) out.push(`command(${words.join(' ')})`);
  if (rule.wildcardCount <= MAX_RESTRICT_WILDCARDS) {
    for (const all of ruleTokenSets(rule)) {
      const trailing = all.length > 1 && all[all.length - 1].parts.length === 1 && 'wild' in all[all.length - 1].parts[0]
        && all.reduce((n, t) => n + t.parts.filter((p) => 'wild' in p).length, 0) === 1;
      const tokens = trailing ? all.slice(0, -1) : all;
      const core = tokens.map((t) => t.parts.map((p) => ('wild' in p ? '[\\s\\S]*' : fold(p.lit))).join('')).join('[ \\t]+');
      const endsInWildcard = !trailing && 'wild' in (tokens[tokens.length - 1].parts.at(-1) ?? { lit: '' });
      const tail = endsInWildcard ? '[\\s\\S]*' : '(?:[^A-Za-z0-9_.-][\\s\\S]*)?';
      out.push(`command(regex:^(?:[\\s\\S]*[^A-Za-z0-9_.-])?${core}${tail}$)`);
    }
  }
  if (!out.length) return refuse(`${rule.source} cannot be represented; keep it out of the merged settings and review it`);
  return accept(out, ['deny and ask rules compile to forms that match at least what Claude Code matches']);
}

/**
 * @param {import('./rules.mjs').ParsedRule} rule
 * @param {CompileContext} ctx
 * @returns {CompileResult}
 */
function compilePath(rule, ctx) {
  const action = rule.fileTool === 'Read' ? 'read_file' : 'write_file';
  const allow = rule.list === 'allow';
  if (rule.bare || !rule.path) return allow ? refuse(`${rule.source} covers every file`) : accept([`${action}(*)`]);
  if (allow && rule.claudeIgnores) return refuse(`Claude Code does not match ${rule.tool}(path) rules; write Edit(path)`);
  if (rule.path.negated) return refuse(`${rule.source} is a carve-out that Antigravity cannot express; the rules it narrows stay broader`);
  const relative = rule.path.anchor === 'cwd' && !ctx.cwd && ctx.workspaceRelative === true;
  const pathCtx = relative ? { ...ctx, cwd: WORKSPACE_BASE } : ctx;
  const resolved = resolveRulePath(rule.path, rule.list, pathCtx);
  if (resolved.error) return refuse(`${rule.source}: ${resolved.error}`);
  const platform = platformOf(ctx);
  if (allow) {
    if (resolved.escaped) return refuse(`${rule.source} climbs above its base directory with '..'`);
    if (isBroadPathGlob(resolved, rule.path.pattern, pathCtx)) return refuse(`${rule.source} covers too much of the filesystem`);
    if (/[()\u0000-\u001f]/.test(resolved.glob)) return refuse(`${rule.source} contains characters Antigravity targets cannot hold`);
  }
  const globs = [resolved.glob];
  if (!allow && resolved.anyDepth) globs.push(resolved.glob.replace('/**/', '/'));
  /** @type {string[]} */
  const targets = [];
  for (const glob of globs) {
    const target = agyPathTarget(glob, platform);
    if (!relative) {
      targets.push(target);
      if (!allow && platform === 'win32' && isServerRooted(glob)) targets.push(`/${target}`);
      continue;
    }
    const rel = workspaceTarget(target);
    if (rel === null) return refuse(`${rule.source} climbs too far above the workspace root to express`);
    targets.push(rel);
  }
  const notes = allow && action === 'write_file' ? ['Antigravity write_file also grants read_file on the same path'] : [];
  if (relative) notes.push('the working directory is the Antigravity workspace root');
  // Antigravity documents no wildcard in file targets other than a bare `*`,
  // and agy 1.5.25 matched none (`C:/**/*.pem`, `dir/*.pem`, `**/*.pem`), so a
  // deny or ask rule whose every target is a pattern may never apply.
  const unmatched = !allow && targets.every((t) => GLOB_CHAR_RE.test(t))
    ? 'Antigravity matches file rules by literal path or directory, not by wildcard pattern, so it may not apply this rule; use --enforce client or a rule naming the file or directory'
    : null;
  return accept([...new Set(targets)].map((t) => `${action}(${t})`), notes, unmatched);
}

/**
 * Whether a POSIX-form Windows glob starts at a root other than a drive
 * letter. Antigravity turns backslashes into slashes, so a UNC path reaches
 * it as `//server/share/...`; deny and ask rules cover that form as well.
 * @param {string} glob
 * @returns {boolean}
 */
function isServerRooted(glob) {
  const first = glob.split('/')[1] ?? '';
  return first.length > 1 && !GLOB_CHAR_RE.test(first);
}

/**
 * Express a target resolved against the stand-in working directory relative
 * to the workspace root, or null when its `..` segments leave the stand-in.
 * @param {string} target
 * @returns {string|null}
 */
function workspaceTarget(target) {
  const segs = target.split('/').slice(1);
  let shared = 0;
  while (shared < WORKSPACE_SEGMENTS.length && segs[shared] === WORKSPACE_SEGMENTS[shared]) shared += 1;
  if (shared === 0) return null;
  const up = '../'.repeat(WORKSPACE_SEGMENTS.length - shared);
  return `${up}${segs.slice(shared).join('/')}`.replace(/\/$/, '') || '.';
}

/**
 * @param {import('./rules.mjs').ParsedRule} rule
 * @returns {CompileResult}
 */
function compileDomain(rule) {
  if (rule.list === 'allow') return refuse('Antigravity read_url also matches subdomains, so a WebFetch allow would widen');
  if (rule.bare || rule.domain === '*') return accept(['read_url(*)']);
  const domain = rule.domain ?? '';
  const apex = domain.startsWith('*.') ? domain.slice(2) : domain;
  if (!apex || apex.includes('*') || !/^[a-z0-9.-]+(?::\d+)?$/.test(apex)) return refuse(`${rule.source} has a wildcard Antigravity cannot express`);
  return accept([`read_url(${apex})`]);
}

/**
 * @param {string} server
 * @param {CompileContext['mcpServerAliases']} aliases
 * @returns {string[]}
 */
function resolveMcpServerTargets(server, aliases) {
  /** @type {string[]} */
  const out = [server];
  if (!aliases) return out;
  const raw = aliases instanceof Map
    ? aliases.get(server)
    : (Object.prototype.hasOwnProperty.call(aliases, server) ? aliases[server] : undefined);
  if (!raw) return out;
  const extras = [...raw]
    .filter((name) => typeof name === 'string' && name !== server && /^[A-Za-z0-9_.-]+$/.test(name))
    .sort();
  return [...new Set([...out, ...extras])];
}

/**
 * @param {import('./rules.mjs').ParsedRule} rule
 * @param {CompileContext} ctx
 * @returns {CompileResult}
 */
function compileMcp(rule, ctx) {
  const mcp = rule.mcp;
  if (!mcp) return refuse(`${rule.source} is not an MCP rule`);
  const allow = rule.list === 'allow';
  if (mcp.server.includes('*')) return allow ? refuse(`${rule.source} has no fixed server`) : accept(['mcp(*)']);
  if (!/^[A-Za-z0-9_.-]+$/.test(mcp.server)) return refuse(`${rule.source} has an unsupported server name`);
  const targets = resolveMcpServerTargets(mcp.server, ctx.mcpServerAliases);
  // An AGY allow rule overrides a PreToolUse hook's ask, so refuse allow rules
  // for any MCP server (or migrated plugin alias) covered by a PreToolUse MCP matcher.
  if (allow && targets.some((candidate) => matchesGuardedMcpHook(candidate, mcp.tool, ctx.guardedMcpMatchers))) {
    return refuse(`${rule.source} would let AGY skip a PreToolUse hook's ask on ${mcp.server}`);
  }
  if (mcp.tool === null || mcp.tool === '*') return accept(targets.map((s) => `mcp(${s}/*)`));
  if (mcp.tool.includes('*')) return allow ? refuse(`Antigravity only supports server/* wildcards (${rule.source})`) : accept(targets.map((s) => `mcp(${s}/*)`));
  return accept(targets.map((s) => `mcp(${s}/${mcp.tool})`));
}
