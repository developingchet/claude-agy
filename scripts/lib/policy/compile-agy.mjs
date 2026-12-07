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

import { INJECTIONS, chainingProbes, interpreterCanaries } from './canaries.mjs';
import { agyPathTarget, isBroadPathGlob, platformOf, resolveRulePath } from './paths.mjs';
import { SAFE_ENV_VARS } from './programs.mjs';
import { parseClaudeRule } from './rules.mjs';
import { unwrapCommand } from './wrappers.mjs';

/**
 * @typedef {{ok: true, agyRule: string, agyRules: string[], notes: string[]} | {ok: false, reason: string}} CompileResult
 * @typedef {import('./paths.mjs').PathContext & {list?: import('./rules.mjs').RuleList}} CompileContext
 */

/** Characters an argument wildcard may produce. */
export const ARG_CLASS = "[-A-Za-z0-9 _.,:=+@#/\\\\'\"]";
const POSIX_LITERAL_RE = /^[A-Za-z0-9_@+=:,./-]+$/;
const PWSH_LITERAL_RE = /^[A-Za-z0-9_@+=:,./\\-]+$/;
const PLAIN_TARGET_RE = /^[^()\s\u0000-\u001f]+$/;
const MAX_RESTRICT_WILDCARDS = 4;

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
 * @returns {CompileResult}
 */
function accept(rules, notes = []) {
  return { ok: true, agyRule: rules[0], agyRules: rules, notes };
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
  if (parsed.kind === 'mcp') return compileMcp(parsed);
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
    const tokens = rule.trailingWildcard ? rule.tokens.slice(0, -1) : rule.tokens;
    const core = tokens.map((t) => t.parts.map((p) => ('wild' in p ? '[\\s\\S]*' : fold(p.lit))).join('')).join('[ \\t]+');
    const endsInWildcard = !rule.trailingWildcard && 'wild' in (tokens[tokens.length - 1].parts.at(-1) ?? { lit: '' });
    const tail = endsInWildcard ? '[\\s\\S]*' : '(?:[^A-Za-z0-9_.-][\\s\\S]*)?';
    out.push(`command(regex:^(?:[\\s\\S]*[^A-Za-z0-9_.-])?${core}${tail}$)`);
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
  const resolved = resolveRulePath(rule.path, rule.list, ctx);
  if (resolved.error) return refuse(`${rule.source}: ${resolved.error}`);
  const platform = platformOf(ctx);
  if (allow) {
    if (resolved.escaped) return refuse(`${rule.source} climbs above its base directory with '..'`);
    if (isBroadPathGlob(resolved, rule.path.pattern, ctx)) return refuse(`${rule.source} covers too much of the filesystem`);
    if (/[()\u0000-\u001f]/.test(resolved.glob)) return refuse(`${rule.source} contains characters Antigravity targets cannot hold`);
  }
  const targets = [agyPathTarget(resolved.glob, platform)];
  if (!allow && resolved.anyDepth) targets.push(agyPathTarget(resolved.glob.replace('/**/', '/'), platform));
  const notes = allow && action === 'write_file' ? ['Antigravity write_file also grants read_file on the same path'] : [];
  return accept([...new Set(targets)].map((t) => `${action}(${t})`), notes);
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
 * @param {import('./rules.mjs').ParsedRule} rule
 * @returns {CompileResult}
 */
function compileMcp(rule) {
  const mcp = rule.mcp;
  if (!mcp) return refuse(`${rule.source} is not an MCP rule`);
  const allow = rule.list === 'allow';
  if (mcp.server.includes('*')) return allow ? refuse(`${rule.source} has no fixed server`) : accept(['mcp(*)']);
  if (!/^[A-Za-z0-9_.-]+$/.test(mcp.server)) return refuse(`${rule.source} has an unsupported server name`);
  if (mcp.tool === null || mcp.tool === '*') return accept([`mcp(${mcp.server}/*)`]);
  if (mcp.tool.includes('*')) return allow ? refuse(`Antigravity only supports server/* wildcards (${rule.source})`) : accept([`mcp(${mcp.server}/*)`]);
  return accept([`mcp(${mcp.server}/${mcp.tool})`]);
}
