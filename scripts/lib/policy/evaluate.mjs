// Policy evaluation with Claude Code precedence: deny, then ask, then allow,
// and ask when nothing matches. Deny and ask rules match any simple command
// in a line (nested substitutions, launcher-stripped forms and decoded inline
// shell code included). An allow rule allows a command line only when the
// line parses, contains no substitution, and every simple command is allowed
// by a rule that names its whole control prefix: launchers, the program, a
// dispatch subcommand and an interpreter's script, with no inline code.

import { parseCommandLine } from './parse.mjs';
import { SAFE_ENV_VARS, canonicalProgram, sameToken } from './programs.mjs';
import { caseInsensitiveVolume, globMatchesPath, globsMayOverlap, platformOf, resolveRequestPath, resolveRulePath } from './paths.mjs';
import { parseClaudeRule, ruleFoundInText, ruleMatchesArgv, wildcardMatch } from './rules.mjs';
import { readerOfFedCommands } from './stdin.mjs';
import { fileTargets } from './targets.mjs';
import { unwrapCommand } from './wrappers.mjs';

/**
 * @typedef {import('./paths.mjs').PathContext & {shell?: import('./words.mjs').ShellKind, hostPlatform?: NodeJS.Platform}} EvalContext
 *   `hostPlatform` lets deny and ask rules ignore case where the host's volumes do
 * @typedef {{allow?: Array<string|import('./rules.mjs').ParsedRule>, ask?: Array<string|import('./rules.mjs').ParsedRule>, deny?: Array<string|import('./rules.mjs').ParsedRule>}} RuleInput
 * @typedef {{allow: import('./rules.mjs').ParsedRule[], ask: import('./rules.mjs').ParsedRule[], deny: import('./rules.mjs').ParsedRule[]}} RuleSet
 * @typedef {{tool: string, command?: string, path?: string, url?: string, specifier?: string}} ToolRequest
 * @typedef {{decision: 'allow'|'ask'|'deny', matched: string[], reasons: string[]}} Decision
 */

const MAX_CODE_DEPTH = 3;
const LISTS = /** @type {const} */ (['deny', 'ask']);

/**
 * Parse every rule of a rule input once.
 * @param {RuleInput} rules
 * @returns {RuleSet}
 */
export function compileRuleSet(rules) {
  /** @param {'allow'|'ask'|'deny'} list */
  const parse = (list) => (rules?.[list] ?? []).map((r) => (typeof r === 'string' ? parseClaudeRule(r, { list }) : r));
  return { allow: parse('allow'), ask: parse('ask'), deny: parse('deny') };
}

/**
 * Evaluate a command line or a tool request against Claude Code rules.
 * @param {string|ToolRequest} input a command line (shell from ctx.shell) or a tool request
 * @param {RuleInput|RuleSet} rules
 * @param {EvalContext} [ctx]
 * @returns {Decision}
 */
export function evaluate(input, rules, ctx = {}) {
  const set = compileRuleSet(rules);
  if (typeof input === 'string') return evaluateCommand(input, ctx.shell ?? 'posix', set, ctx);
  const tool = input?.tool ?? '';
  if (tool === 'Bash' || tool === 'PowerShell') {
    return evaluateCommand(input.command ?? '', tool === 'PowerShell' ? 'powershell' : (ctx.shell === 'cmd' ? 'cmd' : 'posix'), set, ctx);
  }
  if (['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Grep', 'Glob'].includes(tool)) {
    return evaluatePath(tool === 'Read' || tool === 'Grep' || tool === 'Glob' ? 'Read' : 'Edit', input.path ?? '', set, ctx);
  }
  if (tool === 'WebFetch') return evaluateUrl(input.url ?? '', set);
  return evaluateTool(input, set);
}

/**
 * @param {'allow'|'ask'|'deny'} decision
 * @param {string[]} matched
 * @param {string[]} reasons
 * @returns {Decision}
 */
function decide(decision, matched, reasons) {
  return { decision, matched, reasons };
}

/**
 * @param {import('./words.mjs').ShellKind} shell
 * @returns {'Bash'|'PowerShell'}
 */
function toolForShell(shell) {
  return shell === 'powershell' ? 'PowerShell' : 'Bash';
}

/**
 * First deny or ask command rule that matches anything in the line.
 * @param {string} line
 * @param {import('./words.mjs').ShellKind} shell
 * @param {import('./rules.mjs').ParsedRule[]} rules
 * @param {number} depth
 * @returns {import('./rules.mjs').ParsedRule|null}
 */
function looseMatch(line, shell, rules, depth) {
  const parsed = parseCommandLine(line, shell);
  const own = rules.filter((r) => r.kind === 'command' && r.tool === toolForShell(shell));
  for (const cmd of parsed.commands) {
    if (!cmd.argv.length) continue;
    const u = unwrapCommand(cmd.argv, { shell });
    const starts = new Set([0, ...u.layers.map((l) => l.inner)]);
    for (const start of starts) {
      const hit = own.find((r) => ruleMatchesArgv(r, cmd.argv.slice(start), shell));
      if (hit) return hit;
    }
    if (depth < MAX_CODE_DEPTH) {
      for (const code of u.innerCode) {
        const hit = looseMatch(code.text, code.shell, rules, depth + 1);
        if (hit) return hit;
      }
    }
  }
  if (parsed.unparseable) return own.find((r) => ruleFoundInText(r, line)) ?? null;
  // A rule with an unclosed quote names a quote character Claude Code finds
  // in the command text, which the shell removes from the arguments.
  return own.find((r) => r.quoteTokens && ruleFoundInText(r, line)) ?? null;
}

/**
 * The first argument whose expansion can become an option, or null. A glob
 * or brace list below a literal directory only names files there, once an
 * earlier argument has taken the place of a script or subcommand.
 * @param {import('./words.mjs').Word[]} words
 * @returns {string|null}
 */
function undecidedArgument(words) {
  let operandSeen = false;
  for (const w of words) {
    if (w.expansion) {
      const inHome = !w.quoted && /^~\/[^$*?[{]*$/.test(w.raw);
      const inDirectory = !w.quoted && /^(?!-)[^$*?[{]*\/[^$]*$/.test(w.raw);
      if (!inHome && !(operandSeen && inDirectory)) return w.raw;
    }
    operandSeen ||= !w.value.startsWith('-');
  }
  return null;
}

/**
 * Why a command's arguments leave open what runs, or null. `start` is where
 * the part a rule matches begins, after the launchers stripped from it.
 * @param {import('./words.mjs').SimpleCommand} cmd
 * @param {number} start
 * @param {import('./wrappers.mjs').Unwrapped} full
 * @param {import('./words.mjs').ShellKind} shell
 * @param {boolean} exact the rule names the whole command
 * @returns {string|null}
 */
function openEnded(cmd, start, full, shell, exact) {
  const inLauncher = cmd.words.slice(0, start).find((w) => w.expansion);
  if (inLauncher) return `${inLauncher.raw} before the program depends on an expansion`;
  const undecided = full.guarded ? undecidedArgument(cmd.words.slice(full.programIndex + 1)) : null;
  if (undecided) return `${undecided} can become an option that makes ${full.program} run a command`;
  const xargs = full.layers.find((l) => l.name === 'xargs');
  if (!xargs || (exact && start <= xargs.start)) return null;
  // The arguments xargs adds are as open as the ones a wildcard stands for.
  return unwrapCommand(cmd.argv.slice(xargs.inner), { shell, partial: true }).complete
    ? null : `xargs adds arguments to ${full.program} that can make it run a command`;
}

/**
 * Whether one simple command is allowed, and by which rule.
 * @param {import('./words.mjs').SimpleCommand} cmd
 * @param {import('./rules.mjs').ParsedRule[]} rules
 * @param {import('./words.mjs').ShellKind} shell
 * @returns {{rule: import('./rules.mjs').ParsedRule|null, reason: string}}
 */
function allowingRule(cmd, rules, shell) {
  const program = cmd.argv[0] ?? '';
  if (!cmd.argv.length) return { rule: null, reason: 'assignment without a command' };
  if (cmd.dynamicProgram) return { rule: null, reason: `program name "${program}" depends on an expansion` };
  const unsafe = cmd.assignments.find((a) => !SAFE_ENV_VARS.has(a.name));
  if (unsafe) return { rule: null, reason: `assignment to ${unsafe.name} before ${program}` };
  const full = unwrapCommand(cmd.argv, { shell });
  if (full.opaque || full.inlineCode || !full.complete) return { rule: null, reason: full.reasons.join('; ') || `${program} is not modelled` };
  const envVar = full.envAssignments.map((a) => a.split('=')[0]).find((n) => !SAFE_ENV_VARS.has(n));
  if (envVar) return { rule: null, reason: `${program} sets ${envVar}` };
  let open = '';
  const starts = [0];
  for (const layer of full.layers) {
    if (!layer.strip) break;
    starts.push(layer.inner);
  }
  for (const rule of rules) {
    if (rule.bare || rule.hasOperators || rule.claudeIgnores || rule.errors.length) continue;
    for (const start of starts) {
      const argv = cmd.argv.slice(start);
      if (!ruleMatchesArgv(rule, argv, shell)) continue;
      const u = start === 0 ? full : unwrapCommand(argv, { shell });
      if (u.opaque || u.inlineCode || !u.complete || rule.literalTokens.length <= u.controlEnd) continue;
      if (!rule.literalTokens.slice(0, u.controlEnd + 1).every((t, k) => sameToken(t, argv[k], shell, k === 0))) continue;
      const reason = openEnded(cmd, start, full, shell, rule.wildcardCount === 0);
      if (!reason) return { rule, reason: '' };
      open = reason;
    }
  }
  return { rule: null, reason: open || `no allow rule names ${canonicalProgram(program, shell)} and what it runs` };
}

/**
 * @param {string} line
 * @param {import('./words.mjs').ShellKind} shell
 * @param {RuleSet} set
 * @param {EvalContext} ctx
 * @returns {Decision}
 */
function evaluateCommand(line, shell, set, ctx) {
  const parsed = parseCommandLine(line, shell);
  const targets = fileTargets(parsed, shell, ctx);
  for (const list of LISTS) {
    const hit = looseMatch(line, shell, set[list], 0);
    if (hit) return decide(list, [hit.source], [`${list} rule ${hit.source} matches`]);
    for (const t of targets) {
      for (const p of t.paths) {
        const r = pathDecision(t.tool, p, set, ctx);
        // pathDecision also answers ask when no rule covers the path; only a
        // matching deny or ask rule decides here.
        if (r.decision === list && r.matched.length) return decide(list, r.matched, [`${t.tool === 'Edit' ? 'write' : 'read'} target ${t.text}: ${r.reasons.join('; ')}`]);
      }
    }
  }
  for (const t of targets) {
    const open = t.operand && t.dynamic;
    if (!open && !t.patterns.length) continue;
    const rule = LISTS.flatMap((list) => set[list]).find((r) => r.kind === 'path' && restricts(r, t.tool)
      && (open || t.patterns.some((p) => pathRuleMayMatch(r, p, ctx))));
    if (rule) return decide('ask', [rule.source], [`${t.text} may name a file ${rule.list} rule ${rule.source} covers`]);
  }
  /** @param {string} reason */
  const ask = (reason) => decide('ask', [], [reason]);
  if (parsed.unparseable) return ask(`command is not fully parseable: ${parsed.reasons.join('; ')}`);
  if (parsed.hasSubstitution) return ask('command contains a substitution');
  if (!parsed.commands.length) return ask('empty command');
  const rules = set.allow.filter((r) => r.kind === 'command' && r.tool === toolForShell(shell));
  /** @type {string[]} */
  const matched = [];
  for (const [index, cmd] of parsed.commands.entries()) {
    const { rule, reason } = allowingRule(cmd, rules, shell);
    if (!rule) return ask(reason);
    const reader = readerOfFedCommands(parsed, index);
    if (reader) return ask(`${reader} runs the commands it reads from its standard input`);
    if (!matched.includes(rule.source)) matched.push(rule.source);
  }
  for (const t of targets) {
    if (t.operand) continue;
    if (t.dynamic) return ask(`file target ${t.text} depends on an expansion or an unknown directory`);
    for (const p of t.paths) {
      const r = pathDecision(t.tool, p, set, ctx);
      const insideCwd = t.tool === 'Read' && isInsideCwd(p, ctx);
      if (r.decision !== 'allow' && !insideCwd) return ask(`${t.tool === 'Edit' ? 'write' : 'read'} target ${t.text} is not allowed`);
    }
  }
  return decide('allow', matched, []);
}

/**
 * @param {string} p
 * @param {EvalContext} ctx
 * @returns {boolean}
 */
function isInsideCwd(p, ctx) {
  if (!ctx.cwd) return false;
  const req = resolveRequestPath(p, ctx);
  const base = resolveRequestPath(ctx.cwd, ctx);
  if (req.error || base.error || req.network) return false;
  const fold = platformOf(ctx) === 'win32' ? (/** @type {string} */ s) => s.toLowerCase() : (/** @type {string} */ s) => s;
  return fold(req.path) === fold(base.path) || fold(req.path).startsWith(`${fold(base.path)}/`);
}

/**
 * @param {import('./rules.mjs').ParsedRule} rule
 * @param {string} requestPath
 * @param {EvalContext} ctx
 * @returns {boolean}
 */
function pathRuleMatches(rule, requestPath, ctx) {
  if (rule.bare || !rule.path) return true;
  if (rule.path.negated) return false;
  const resolved = resolveRulePath(rule.path, rule.list, ctx);
  if (resolved.error) return false;
  if (resolved.escaped && rule.list === 'allow') return false;
  const folded = rule.list !== 'allow' && ignoresCase(requestPath, ctx);
  return globMatchesPath(resolved.glob, requestPath, folded ? 'win32' : platformOf(ctx));
}

/**
 * @param {string} requestPath
 * @param {EvalContext} ctx
 * @returns {boolean}
 */
function ignoresCase(requestPath, ctx) {
  return platformOf(ctx) === 'win32' || (ctx.hostPlatform !== undefined && caseInsensitiveVolume(requestPath, ctx.hostPlatform));
}

/**
 * Whether a file named by a wildcard may be one a deny or ask rule covers.
 * @param {import('./rules.mjs').ParsedRule} rule
 * @param {string} pattern
 * @param {EvalContext} ctx
 * @returns {boolean}
 */
function pathRuleMayMatch(rule, pattern, ctx) {
  if (rule.bare || !rule.path) return true;
  if (rule.path.negated) return false;
  const resolved = resolveRulePath(rule.path, rule.list, ctx);
  const named = resolveRequestPath(pattern, ctx, true);
  if (resolved.error || named.error || named.network) return true;
  return globsMayOverlap(resolved.glob, named.path, ignoresCase(named.path, ctx));
}

/**
 * Whether a deny or ask path rule applies to a tool. A Read deny rule also
 * keeps the file from being written.
 * @param {import('./rules.mjs').ParsedRule} rule
 * @param {'Read'|'Edit'} tool
 * @returns {boolean}
 */
function restricts(rule, tool) {
  return rule.fileTool === tool || (rule.list === 'deny' && tool === 'Edit' && rule.fileTool === 'Read');
}

/**
 * @param {'Read'|'Edit'} tool
 * @param {string} path
 * @param {RuleSet} set
 * @param {EvalContext} ctx
 * @returns {Decision}
 */
function pathDecision(tool, path, set, ctx) {
  const req = resolveRequestPath(path, ctx);
  for (const list of LISTS) {
    const hit = set[list].find((r) => r.kind === 'path'
      && restricts(r, tool)
      && (req.error ? r.bare : pathRuleMatches(r, req.path, ctx)));
    if (hit) return decide(list, [hit.source], [`${list} rule ${hit.source} matches ${req.path || path}`]);
  }
  if (req.error) return decide('ask', [], [req.error]);
  if (req.network) return decide('ask', [], ['network paths are never pre-approved']);
  const allow = set.allow.find((r) => r.kind === 'path' && r.fileTool === tool && !r.claudeIgnores && pathRuleMatches(r, req.path, ctx));
  if (allow) return decide('allow', [allow.source], []);
  return decide('ask', [], [`no allow rule covers ${req.path}`]);
}

/**
 * @param {'Read'|'Edit'} tool
 * @param {string} path
 * @param {RuleSet} set
 * @param {EvalContext} ctx
 * @returns {Decision}
 */
function evaluatePath(tool, path, set, ctx) {
  return pathDecision(tool, path, set, ctx);
}

/**
 * @param {string} pattern
 * @param {string} host
 * @returns {boolean}
 */
function domainMatches(pattern, host) {
  if (pattern === '*') return true;
  if (pattern.startsWith('*.')) return host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1;
  const re = new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^.]*')}$`);
  return re.test(host);
}

/**
 * @param {string} url
 * @param {RuleSet} set
 * @returns {Decision}
 */
function evaluateUrl(url, set) {
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    host = '';
  }
  for (const list of /** @type {const} */ (['deny', 'ask', 'allow'])) {
    const hit = set[list].find((r) => r.kind === 'domain' && (r.bare || (host !== '' && r.domain !== null && domainMatches(r.domain, host))));
    if (hit) return decide(list, [hit.source], []);
  }
  return decide('ask', [], [host ? `no rule covers ${host}` : 'URL has no host']);
}

/**
 * @param {ToolRequest} input
 * @param {RuleSet} set
 * @returns {Decision}
 */
function evaluateTool(input, set) {
  const name = input.tool ?? '';
  for (const list of /** @type {const} */ (['deny', 'ask', 'allow'])) {
    const hit = set[list].find((r) => {
      if (r.claudeIgnores || r.errors.length) return false;
      if (r.kind === 'mcp' && r.mcp) return wildcardMatch(r.mcp.glob, name);
      if (r.kind === 'tool' && r.toolGlob) return wildcardMatch(r.toolGlob, name);
      if (r.kind === 'tool' && r.tool === name) return r.bare || r.specifier === input.specifier;
      return false;
    });
    if (hit) return decide(list, [hit.source], []);
  }
  return decide('ask', [], [`no rule covers ${name}`]);
}
