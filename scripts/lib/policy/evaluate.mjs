// Policy evaluation with Claude Code precedence: deny, then ask, then allow,
// and ask when nothing matches. Deny and ask rules match any simple command
// in a line (nested substitutions, launcher-stripped forms and decoded inline
// shell code included). An allow rule allows a command line only when the
// line parses, contains no substitution, and every simple command is allowed
// by a rule that names its whole control prefix: launchers, the program, a
// dispatch subcommand and an interpreter's script, with no inline code.

import { parseCommandLine } from './parse.mjs';
import { SAFE_ENV_VARS, canonicalProgram, sameToken } from './programs.mjs';
import { globMatchesPath, platformOf, resolveRequestPath, resolveRulePath } from './paths.mjs';
import { parseClaudeRule, ruleFoundInText, ruleMatchesArgv, wildcardMatch } from './rules.mjs';
import { unwrapCommand } from './wrappers.mjs';

/**
 * @typedef {import('./paths.mjs').PathContext & {shell?: import('./words.mjs').ShellKind}} EvalContext
 * @typedef {{allow?: Array<string|import('./rules.mjs').ParsedRule>, ask?: Array<string|import('./rules.mjs').ParsedRule>, deny?: Array<string|import('./rules.mjs').ParsedRule>}} RuleInput
 * @typedef {{allow: import('./rules.mjs').ParsedRule[], ask: import('./rules.mjs').ParsedRule[], deny: import('./rules.mjs').ParsedRule[]}} RuleSet
 * @typedef {{tool: string, command?: string, path?: string, url?: string, specifier?: string}} ToolRequest
 * @typedef {{decision: 'allow'|'ask'|'deny', matched: string[], reasons: string[]}} Decision
 */

const MAX_CODE_DEPTH = 3;
const NULL_DEVICES = new Set(['/dev/null', 'nul', '$null']);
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
 * Redirection and tee targets of every command, as path requests.
 * @param {import('./words.mjs').ParsedLine} parsed
 * @param {import('./words.mjs').ShellKind} shell
 * @returns {Array<{tool: 'Read'|'Edit', path: string, dynamic: boolean}>}
 */
function fileTargets(parsed, shell) {
  /** @type {Array<{tool: 'Read'|'Edit', path: string, dynamic: boolean}>} */
  const out = [];
  for (const cmd of parsed.commands) {
    for (const r of cmd.redirections) {
      if (r.kind !== 'file' || !r.target) continue;
      if (NULL_DEVICES.has(r.target.value.toLowerCase())) continue;
      out.push({ tool: r.output ? 'Edit' : 'Read', path: r.target.value, dynamic: r.target.expansion || r.target.substitution });
    }
    const u = cmd.argv.length ? unwrapCommand(cmd.argv, { shell }) : null;
    if (u && u.program === 'tee') {
      for (const [k, a] of cmd.argv.entries()) {
        if (k <= u.programIndex || a.startsWith('-')) continue;
        out.push({ tool: 'Edit', path: a, dynamic: cmd.words[k]?.expansion || cmd.words[k]?.substitution || false });
      }
    }
  }
  return out;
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
      if (rule.literalTokens.slice(0, u.controlEnd + 1).every((t, k) => sameToken(t, argv[k], shell, k === 0))) {
        return { rule, reason: '' };
      }
    }
  }
  return { rule: null, reason: `no allow rule names ${canonicalProgram(program, shell)} and what it runs` };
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
  const targets = fileTargets(parsed, shell);
  for (const list of LISTS) {
    const hit = looseMatch(line, shell, set[list], 0);
    if (hit) return decide(list, [hit.source], [`${list} rule ${hit.source} matches`]);
    for (const t of targets) {
      const r = pathDecision(t.tool, t.path, set, ctx);
      // pathDecision also answers ask when no rule covers the path; only a
      // matching deny or ask rule decides here.
      if (r.decision === list && r.matched.length) return decide(list, r.matched, [`${t.tool === 'Edit' ? 'write' : 'read'} target ${t.path}: ${r.reasons.join('; ')}`]);
    }
  }
  /** @param {string} reason */
  const ask = (reason) => decide('ask', [], [reason]);
  if (parsed.unparseable) return ask(`command is not fully parseable: ${parsed.reasons.join('; ')}`);
  if (parsed.hasSubstitution) return ask('command contains a substitution');
  if (!parsed.commands.length) return ask('empty command');
  const rules = set.allow.filter((r) => r.kind === 'command' && r.tool === toolForShell(shell));
  /** @type {string[]} */
  const matched = [];
  for (const cmd of parsed.commands) {
    const { rule, reason } = allowingRule(cmd, rules, shell);
    if (!rule) return ask(reason);
    if (!matched.includes(rule.source)) matched.push(rule.source);
  }
  for (const t of targets) {
    if (t.dynamic) return ask(`file target ${t.path} depends on an expansion`);
    const r = pathDecision(t.tool, t.path, set, ctx);
    const insideCwd = t.tool === 'Read' && isInsideCwd(t.path, ctx);
    if (r.decision !== 'allow' && !insideCwd) return ask(`${t.tool === 'Edit' ? 'write' : 'read'} target ${t.path} is not allowed`);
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
  return globMatchesPath(resolved.glob, requestPath, platformOf(ctx));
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
      && (r.fileTool === tool || (list === 'deny' && tool === 'Edit' && r.fileTool === 'Read'))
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
