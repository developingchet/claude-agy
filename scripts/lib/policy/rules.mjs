// Claude Code permission rules parsed into structures: command patterns as
// tokens with `*` wildcards, file paths with their anchor (`//abs`, `~/`,
// settings-relative `/`, or relative to the working directory), WebFetch
// domains and MCP server/tool names. Matching follows the documented rule
// semantics: `*` matches any text including spaces, a trailing ` *` (or the
// legacy `:*`) that is the only wildcard also matches the bare command, and
// a rule without `*` matches one exact command.

import { argvMatchText, canonicalProgram } from './programs.mjs';

/** @typedef {'allow'|'ask'|'deny'} RuleList */
/** @typedef {{lit: string}|{wild: true}} RulePart */
/** @typedef {{parts: RulePart[], quoted: boolean}} RuleToken */

/**
 * @typedef {object} PathPattern
 * @property {boolean} negated gitignore `!` carve-out
 * @property {'absolute'|'home'|'settings'|'cwd'} anchor
 * @property {string} pattern pattern text after the anchor prefix, `/`-separated
 * @property {boolean} explicitDot written as `./path`
 */

/**
 * @typedef {object} ParsedRule
 * @property {string} source rule text as written
 * @property {RuleList} list
 * @property {string} tool tool name as written (`Bash`, `Read`, `mcp__x__y`, ...)
 * @property {'command'|'path'|'domain'|'mcp'|'tool'|'invalid'} kind
 * @property {boolean} bare no specifier, or `(*)` on a shell tool
 * @property {string|null} specifier text inside the parentheses
 * @property {import('./words.mjs').ShellKind|null} shell shell a command rule applies to
 * @property {RuleToken[]} tokens command pattern tokens
 * @property {string[]} literalTokens complete literal tokens before the first wildcard
 * @property {number} wildcardCount
 * @property {boolean} trailingWildcard the pattern ends in a standalone `*` that is its only wildcard
 * @property {boolean} hasOperators the pattern contains unquoted shell operators or expansions
 * @property {'Read'|'Edit'|null} fileTool file tool whose requests a path rule governs
 * @property {PathPattern|null} path
 * @property {string|null} domain
 * @property {{server: string, tool: string|null, glob: Array<string|null>}|null} mcp
 * @property {Array<string|null>|null} toolGlob glob over tool names for `*`-named rules
 * @property {boolean} claudeIgnores Claude Code accepts the rule but never matches with it
 * @property {string[]} errors
 */

const FILE_TOOLS = /** @type {Record<string, 'Read'|'Edit'>} */ ({
  Read: 'Read', Edit: 'Edit', Write: 'Edit', MultiEdit: 'Edit', NotebookEdit: 'Edit',
});
const BASH_PARAM_RE = /^(?:timeout|description|run_in_background|dangerouslyDisableSandbox|command)\s*:/;
const OPERATOR_CHARS = ';&|<>()`$\n';

/**
 * Match text against a pattern of single characters and `null` wildcards.
 * Runs in O(pattern x text) without backtracking blow-up.
 * @param {Array<string|null>} pat
 * @param {string} text
 * @returns {boolean}
 */
export function wildcardMatch(pat, text) {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (p < pat.length && pat[p] !== null && pat[p] === text[t]) {
      p += 1;
      t += 1;
    } else if (p < pat.length && pat[p] === null) {
      star = p;
      p += 1;
      mark = t;
    } else if (star >= 0) {
      p = star + 1;
      mark += 1;
      t = mark;
    } else {
      return false;
    }
  }
  while (p < pat.length && pat[p] === null) p += 1;
  return p === pat.length;
}

/**
 * Glob with `*` as the only wildcard, as a character array.
 * @param {string} text
 * @returns {Array<string|null>}
 */
export function simpleGlob(text) {
  return [...text].map((c) => (c === '*' ? null : c));
}

/**
 * Split a command pattern into tokens. Unquoted `*` is a wildcard; quotes
 * make characters literal, and so does a backslash in a Bash pattern. In a
 * PowerShell pattern a backslash is a path separator and stays literal.
 * @param {string} text
 * @param {import('./words.mjs').ShellKind} shell
 * @returns {{tokens: RuleToken[], hasOperators: boolean, error: string|null}}
 */
function tokenizePattern(text, shell) {
  const escapes = shell !== 'powershell';
  /** @type {RuleToken[]} */
  const tokens = [];
  /** @type {RuleToken|null} */
  let cur = null;
  let quote = '';
  let hasOperators = false;
  const lit = (/** @type {string} */ c) => {
    cur ??= { parts: [], quoted: false };
    const last = cur.parts[cur.parts.length - 1];
    if (last && 'lit' in last) last.lit += c;
    else cur.parts.push({ lit: c });
  };
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (escapes && quote === '"' && c === '\\' && '"\\$`'.includes(text[i + 1] ?? '')) lit(text[++i]);
      else lit(c);
    } else if (c === ' ' || c === '\t') {
      if (cur) tokens.push(cur);
      cur = null;
    } else if (c === "'" || c === '"') {
      quote = c;
      cur ??= { parts: [], quoted: false };
      cur.quoted = true;
    } else if (escapes && c === '\\' && i + 1 < text.length) {
      lit(text[++i]);
    } else if (c === '*') {
      cur ??= { parts: [], quoted: false };
      cur.parts.push({ wild: true });
    } else {
      if (OPERATOR_CHARS.includes(c)) hasOperators = true;
      lit(c);
    }
  }
  if (cur) tokens.push(cur);
  return { tokens, hasOperators, error: quote ? 'unterminated quote in rule' : null };
}

/**
 * @param {string} spec
 * @returns {PathPattern}
 */
function parsePathSpec(spec) {
  let p = spec.trim();
  let negated = false;
  if (p.startsWith('!')) {
    negated = true;
    p = p.slice(1);
  }
  const drive = /^([A-Za-z]):[\\/]/.exec(p);
  if (drive) p = `//${drive[1].toLowerCase()}/${p.slice(3).replace(/\\/g, '/')}`;
  if (p.startsWith('//')) return { negated, anchor: 'absolute', pattern: p.slice(2), explicitDot: false };
  if (p === '~' || p.startsWith('~/')) return { negated, anchor: 'home', pattern: p.slice(2), explicitDot: false };
  if (p.startsWith('/')) return { negated, anchor: 'settings', pattern: p.slice(1), explicitDot: false };
  if (p.startsWith('./')) return { negated, anchor: 'cwd', pattern: p.slice(2), explicitDot: true };
  return { negated, anchor: 'cwd', pattern: p, explicitDot: false };
}

/**
 * @param {string} source
 * @param {RuleList} list
 * @returns {ParsedRule}
 */
function emptyRule(source, list) {
  return {
    source, list, tool: '', kind: 'invalid', bare: false, specifier: null, shell: null, tokens: [],
    literalTokens: [], wildcardCount: 0, trailingWildcard: false, hasOperators: false, fileTool: null,
    path: null, domain: null, mcp: null, toolGlob: null, claudeIgnores: false, errors: [],
  };
}

/**
 * @param {ParsedRule} rule
 * @param {string} spec
 */
function fillCommand(rule, spec) {
  let pattern = spec.trim();
  if (pattern.endsWith(':*')) pattern = `${pattern.slice(0, -2)} *`;
  const { tokens, hasOperators, error } = tokenizePattern(pattern, rule.shell ?? 'posix');
  if (error) rule.errors.push(error);
  rule.tokens = tokens;
  rule.hasOperators = hasOperators;
  rule.wildcardCount = tokens.reduce((n, t) => n + t.parts.filter((p) => 'wild' in p).length, 0);
  const last = tokens[tokens.length - 1];
  rule.trailingWildcard = rule.wildcardCount === 1 && tokens.length > 1 && last.parts.length === 1 && 'wild' in last.parts[0];
  for (const t of tokens) {
    if (t.parts.some((p) => 'wild' in p)) break;
    rule.literalTokens.push(t.parts.map((p) => ('lit' in p ? p.lit : '')).join(''));
  }
  rule.bare = tokens.length === 0 || (tokens.length === 1 && rule.wildcardCount === 1 && tokens[0].parts.length === 1);
}

/**
 * Parse one Claude Code permission rule.
 * @param {string} text
 * @param {{list?: RuleList}} [opts]
 * @returns {ParsedRule}
 */
export function parseClaudeRule(text, opts = {}) {
  const list = opts.list ?? 'allow';
  const source = typeof text === 'string' ? text.trim() : '';
  const rule = emptyRule(source, list);
  if (!source) {
    rule.errors.push('empty rule');
    return rule;
  }
  if (/[\u0000-\u001f\u007f]/.test(source)) {
    rule.errors.push('rule contains a control character');
    return rule;
  }
  if (source.startsWith('mcp__')) return fillMcp(rule, source);
  const m = /^([A-Za-z_*][A-Za-z0-9_*-]*)(?:\(([\s\S]*)\))?$/.exec(source);
  if (!m) {
    rule.errors.push(`unsupported rule syntax "${source}"`);
    return rule;
  }
  rule.tool = m[1];
  rule.specifier = m[2] ?? null;
  const spec = (m[2] ?? '').trim();
  if (rule.tool.includes('*')) {
    rule.kind = 'tool';
    rule.toolGlob = simpleGlob(rule.tool);
    rule.claudeIgnores = list === 'allow';
    return rule;
  }
  if (rule.tool === 'Bash' || rule.tool === 'PowerShell') {
    rule.kind = 'command';
    rule.shell = rule.tool === 'PowerShell' ? 'powershell' : 'posix';
    if (BASH_PARAM_RE.test(spec)) {
      rule.kind = 'tool';
      rule.claudeIgnores = list === 'allow' || spec.startsWith('command');
      return rule;
    }
    fillCommand(rule, spec);
    return rule;
  }
  const fileTool = FILE_TOOLS[rule.tool];
  if (fileTool) {
    rule.kind = 'path';
    rule.fileTool = fileTool;
    rule.bare = !spec;
    rule.claudeIgnores = rule.tool !== 'Read' && rule.tool !== 'Edit' && Boolean(spec) && spec !== '*';
    if (spec) rule.path = parsePathSpec(spec);
    return rule;
  }
  if (rule.tool === 'WebFetch') {
    rule.kind = 'domain';
    rule.bare = !spec;
    if (spec && !/^domain\s*:/i.test(spec)) {
      rule.kind = 'tool';
      rule.claudeIgnores = list === 'allow';
      return rule;
    }
    if (spec) rule.domain = spec.replace(/^domain\s*:/i, '').trim().toLowerCase().replace(/\.$/, '');
    return rule;
  }
  rule.kind = 'tool';
  rule.bare = !spec;
  return rule;
}

/**
 * @param {ParsedRule} rule
 * @param {string} source
 * @returns {ParsedRule}
 */
function fillMcp(rule, source) {
  rule.tool = source;
  if (source.includes('(')) {
    rule.errors.push('MCP rules with parentheses are skipped by Claude Code');
    return rule;
  }
  const body = source.slice('mcp__'.length);
  const sep = body.indexOf('__');
  const server = sep < 0 ? body : body.slice(0, sep);
  const tool = sep < 0 ? null : body.slice(sep + 2);
  if (!server || tool === '') {
    rule.errors.push(`malformed MCP rule "${source}"`);
    return rule;
  }
  rule.kind = 'mcp';
  rule.mcp = { server, tool, glob: simpleGlob(`mcp__${server}__${tool ?? '*'}`) };
  rule.claudeIgnores = rule.list === 'allow' && server.includes('*');
  return rule;
}

/** @type {WeakMap<ParsedRule, {exact: Array<string|null>, bare: Array<string|null>|null, folded: boolean}>} */
const GLOB_CACHE = new WeakMap();

/**
 * @param {ParsedRule} rule
 * @param {boolean} fold
 */
function commandGlobs(rule, fold) {
  let cached = GLOB_CACHE.get(rule);
  if (cached && cached.folded === fold) return cached;
  const render = (/** @type {RuleToken[]} */ tokens) => {
    /** @type {Array<string|null>} */
    const out = [];
    tokens.forEach((t, idx) => {
      if (idx > 0) out.push('\u0001');
      const only = t.parts.length === 1 && 'lit' in t.parts[0] ? t.parts[0].lit : null;
      if (idx === 0 && only !== null && rule.shell === 'powershell' && !/[\\/]/.test(only)) {
        out.push(...canonicalProgram(only, 'powershell'));
        return;
      }
      for (const p of t.parts) {
        if ('wild' in p) out.push(null);
        else out.push(...(fold ? p.lit.toLowerCase() : p.lit));
      }
    });
    return out;
  };
  const exact = render(rule.tokens);
  const bare = rule.trailingWildcard ? render(rule.tokens.slice(0, -1)) : null;
  cached = { exact, bare, folded: fold };
  GLOB_CACHE.set(rule, cached);
  return cached;
}

/**
 * Whether a command rule matches an argv (after quote removal).
 * @param {ParsedRule} rule
 * @param {string[]} argv
 * @param {import('./words.mjs').ShellKind} shell
 * @returns {boolean}
 */
export function ruleMatchesArgv(rule, argv, shell) {
  if (rule.kind !== 'command' || !argv.length) return false;
  if (rule.bare) return true;
  const fold = shell !== 'posix';
  const { exact, bare } = commandGlobs(rule, fold);
  const text = argvMatchText(argv, shell);
  return wildcardMatch(exact, text) || (bare !== null && wildcardMatch(bare, text));
}

/**
 * Loose match of a command rule anywhere in raw command text, used for deny
 * and ask rules on lines the tokenizers cannot split.
 * @param {ParsedRule} rule
 * @param {string} text
 * @returns {boolean}
 */
export function ruleFoundInText(rule, text) {
  if (rule.kind !== 'command') return false;
  if (rule.bare) return true;
  const tokens = rule.trailingWildcard ? rule.tokens.slice(0, -1) : rule.tokens;
  /** @type {Array<string|null>} */
  const pat = [null];
  tokens.forEach((t, idx) => {
    if (idx > 0) pat.push(' ');
    for (const p of t.parts) {
      if ('wild' in p) pat.push(null);
      else pat.push(...p.lit.toLowerCase());
    }
  });
  pat.push(null);
  return wildcardMatch(pat, text.toLowerCase().replace(/\s+/g, ' '));
}
