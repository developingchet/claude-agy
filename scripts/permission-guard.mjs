#!/usr/bin/env node
// Enforces synced Claude Code deny and ask permission rules (including wildcard
// file globs and Windows UNC/WSL paths) as an Antigravity PreToolUse hook across
// both Antigravity Desktop and Antigravity CLI. Standalone (zero relative
// imports) so migration can copy it outside the repository; returns only
// deny, ask, or {} (never allow or auto_approve), and fails closed on errors.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const GUARD_CONFIG_VERSION = 1;
export const DEFAULT_SERVER_PREFIX_MAP = Object.freeze({ 'claude-user_': '' });
export const GUARD_AGY_TOOLS = Object.freeze([
  'run_command',
  'read_file',
  'write_file',
  'edit_file',
  'notebook_edit',
  'grep_search',
  'find_by_name',
  'list_dir',
  'read_url_content',
  'search_web',
  'invoke_subagent',
  'call_mcp_tool',
]);
export const GUARD_ERROR_PREFIX = 'permission-guard error: ';

const MAX_STDIN_BYTES = 4 * 1024 * 1024;
const MAX_RULES_BYTES = 4 * 1024 * 1024;
const MAX_RULES_PER_LIST = 5000;
const MAX_REGEX_CHARS = 4096;
const MAX_SERVER_PREFIXES = 128;
const MAX_SERVER_PREFIX_CHARS = 128;
const SERVER_PREFIX_KEY_RE = /^[A-Za-z0-9_-]+_$/;
const MCP_SERVER_NAME_RE = /^[A-Za-z0-9_-]+$/;
const MCP_TOOL_NAME_RE = /^[A-Za-z0-9_.-]+$/;
const GLOB_CHAR_RE = /[*?[]/;

/**
 * @param {string} text
 * @returns {Array<string | null>}
 */
function simpleGlob(text) {
  return [...text].map((ch) => (ch === '*' ? null : ch));
}

/**
 * Linear-time glob matcher (O(pattern * text)) supporting `*` wildcards.
 * @param {Array<string | null>} pat
 * @param {string} text
 * @returns {boolean}
 */
function wildcardMatch(pat, text) {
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
 * @param {string} c
 * @returns {string}
 */
function escapeRegExp(c) {
  return c.replace(/[-.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * @param {string} seg
 * @param {number} open
 * @returns {{ source: string, close: number } | null}
 */
function classRegExp(seg, open) {
  let k = open + 1;
  const negated = seg[k] === '!' || seg[k] === '^';
  if (negated) k += 1;
  const first = k;
  /** @type {string[]} */
  const members = [];
  const member = () => {
    if (seg[k] === '\\' && k + 1 < seg.length) k += 1;
    return seg[k];
  };
  while (k < seg.length && (seg[k] !== ']' || k === first)) {
    const lo = member();
    if (seg[k + 1] === '-' && k + 2 < seg.length && seg[k + 2] !== ']') {
      k += 2;
      const hi = member();
      if (lo <= hi) members.push(`${escapeRegExp(lo)}-${escapeRegExp(hi)}`);
    } else {
      members.push(escapeRegExp(lo));
    }
    k += 1;
  }
  if (k >= seg.length) return null;
  if (negated) return { source: `[^/${members.join('')}]`, close: k };
  return { source: members.length > 0 ? `[${members.join('')}]` : '(?!)', close: k };
}

/**
 * @param {string} seg
 * @returns {string}
 */
function segmentRegExp(seg) {
  let out = '';
  for (let k = 0; k < seg.length; k += 1) {
    const c = seg[k];
    if (c === '\\' && k + 1 < seg.length) {
      out += escapeRegExp(seg[k + 1]);
      k += 1;
    } else if (c === '*') {
      while (seg[k + 1] === '*') k += 1;
      out += '[^/]*';
    } else if (c === '?') {
      out += '[^/]';
    } else if (c === '[') {
      const cls = classRegExp(seg, k);
      if (cls) {
        out += cls.source;
        k = cls.close;
      } else {
        out += '\\[';
      }
    } else {
      out += escapeRegExp(c);
    }
  }
  return out;
}

/**
 * Compile an absolute POSIX-form gitignore glob to a RegExp. Matches files
 * inside a directory named by the glob too.
 * @param {string} glob
 * @param {'win32' | 'posix'} platform
 * @returns {RegExp}
 */
export function pathGlobRegExp(glob, platform) {
  const segs = glob.split('/').slice(1).filter((s, i, all) => !(s === '**' && all[i - 1] === '**'));
  let re = '^';
  segs.forEach((seg, index) => {
    if (seg === '**') re += index === segs.length - 1 ? '(?:/.*)?' : '(?:/[^/]+)*';
    else re += `/${segmentRegExp(seg)}`;
  });
  if (segs[segs.length - 1] !== '**') re += '(?:/.*)?';
  if (!segs.length) re += '/.*';
  return new RegExp(`${re}$`, platform === 'win32' ? 'i' : '');
}

/**
 * @param {string[]} segments
 * @param {number} baseLength
 * @param {boolean} isGlob
 * @returns {{ segments: string[], error: string | null }}
 */
function collapseSegments(segments, baseLength, isGlob) {
  /** @type {string[]} */
  const out = [];
  for (const seg of segments) {
    if (seg === '' || seg === '.') continue;
    if (seg !== '..') {
      out.push(seg);
      continue;
    }
    if (isGlob && out.some((s) => GLOB_CHAR_RE.test(s))) {
      return { segments: out, error: "'..' after a wildcard" };
    }
    if (out.length > baseLength) out.pop();
    else if (baseLength === 0 && out.length > 0) out.pop();
  }
  return { segments: out, error: null };
}

/**
 * @param {string} p
 * @param {'win32' | 'posix'} platform
 * @returns {{ path: string, network: boolean, error: string | null }}
 */
function toPosixForm(p, platform) {
  let s = String(p ?? '');
  if (!s) return { path: '', network: false, error: 'empty path' };
  if (/[\u0000-\u001f]/.test(s)) return { path: s, network: false, error: 'path contains a control character' };
  if (platform === 'win32') {
    s = s.replace(/\\/g, '/');
    if (/^\/\/[^/]/.test(s)) return { path: s, network: true, error: null };
    if (/^[A-Za-z]:(?!\/|$)/.test(s)) return { path: s, network: false, error: 'drive-relative path' };
    const drive = /^([A-Za-z]):/.exec(s);
    if (drive) s = `/${drive[1].toLowerCase()}${s.slice(2)}`;
    return { path: s, network: false, error: null };
  }
  return { path: s, network: /^\/net\//.test(s), error: null };
}

/**
 * @param {string} dir
 * @param {'win32' | 'posix'} platform
 * @returns {string[] | null}
 */
function baseSegments(dir, platform) {
  const conv = toPosixForm(dir, platform);
  if (conv.error || conv.network || !conv.path.startsWith('/')) return null;
  return collapseSegments(conv.path.split('/'), 0, false).segments;
}

/**
 * Resolve a requested path into normalized POSIX-form candidates.
 * On win32, UNC/WSL paths (`\\wsl.localhost\Ubuntu\...`, `\\wsl$\Ubuntu\...`,
 * `//wsl.localhost/Ubuntu/...`) yield both `//server/share/...` and
 * `/server/share/...` so rules compiled from `//wsl*` globs match cleanly.
 * @param {string} rawPath
 * @param {string} cwd
 * @param {'win32' | 'posix'} platform
 * @returns {{ candidates: string[], error: string | null }}
 */
export function resolveRequestCandidates(rawPath, cwd, platform) {
  const conv = toPosixForm(rawPath, platform);
  if (conv.error) return { candidates: [], error: conv.error };
  if (conv.network) {
    if (platform === 'win32') {
      const rest = collapseSegments(conv.path.slice(2).split('/'), 0, false);
      if (rest.error) return { candidates: [], error: rest.error };
      const joined = rest.segments.join('/');
      if (!joined) return { candidates: [], error: 'empty network path' };
      return { candidates: [`//${joined}`, `/${joined}`], error: null };
    }
    return { candidates: [conv.path], error: null };
  }
  /** @type {string[]} */
  let segs;
  if (conv.path.startsWith('/')) {
    segs = conv.path.split('/');
  } else {
    const base = cwd ? baseSegments(cwd, platform) : null;
    if (!base) return { candidates: [], error: 'relative path without a working directory' };
    segs = [...base, ...conv.path.split('/')];
  }
  const collapsed = collapseSegments(segs, 0, false);
  if (collapsed.error) return { candidates: [], error: collapsed.error };
  return { candidates: [`/${collapsed.segments.join('/')}`], error: null };
}

/**
 * Resolve an `anchor: "cwd"` path rule against a runtime working directory.
 * @param {{ pattern: string, explicitDot?: boolean }} rule
 * @param {string} cwd
 * @param {'win32' | 'posix'} platform
 * @returns {string | null}
 */
function resolveCwdRuleGlob(rule, cwd, platform) {
  if (!cwd) return null;
  const base = baseSegments(cwd, platform);
  if (!base) return null;
  let rel = rule.pattern.replace(/\/+$/, '');
  if (!rule.explicitDot) {
    const single = /^[^/]+$/.test(rel);
    const oneDirTree = /^[^/*?[]+\/\*\*$/.test(rel);
    if (rel && (single || oneDirTree) && rel !== '**') {
      rel = `**/${rel}`;
    }
  }
  const collapsed = collapseSegments([...base, ...rel.split('/')], base.length, true);
  if (collapsed.error) return null;
  return `/${collapsed.segments.join('/')}`;
}

/**
 * @param {unknown} prefixMap
 * @returns {{ ok: true, map: Record<string, string> } | { ok: false, error: string }}
 */
function validateServerPrefixMap(prefixMap) {
  if (prefixMap === undefined) return { ok: true, map: { ...DEFAULT_SERVER_PREFIX_MAP } };
  if (!prefixMap || typeof prefixMap !== 'object' || Array.isArray(prefixMap)) {
    return { ok: false, error: 'server_prefix_map must be an object' };
  }
  const entries = Object.entries(prefixMap);
  if (entries.length > MAX_SERVER_PREFIXES) {
    return { ok: false, error: 'server_prefix_map has too many entries' };
  }
  /** @type {Record<string, string>} */
  const map = {};
  for (const [prefix, replacement] of entries) {
    if (prefix.length > MAX_SERVER_PREFIX_CHARS || !SERVER_PREFIX_KEY_RE.test(prefix) || prefix.includes('__')) {
      return { ok: false, error: `server_prefix_map key ${prefix} must end with "_" and contain no "__"` };
    }
    if (typeof replacement !== 'string' || replacement.length > MAX_SERVER_PREFIX_CHARS) {
      return { ok: false, error: `server_prefix_map value for ${prefix} must be a string` };
    }
    if (replacement !== '' && (!SERVER_PREFIX_KEY_RE.test(replacement) || replacement.includes('__'))) {
      return { ok: false, error: `server_prefix_map value for ${prefix} must be empty or end with "_" and contain no "__"` };
    }
    map[prefix] = replacement;
  }
  return { ok: true, map };
}

/**
 * @param {string} rawServer
 * @param {Record<string, string>} prefixMap
 * @returns {{ ok: true, server: string } | { ok: false, error: string }}
 */
function normalizeMcpServerName(rawServer, prefixMap) {
  const prefixes = Object.keys(prefixMap).sort((a, b) => b.length - a.length);
  for (const prefix of prefixes) {
    if (rawServer === prefix) {
      return { ok: false, error: `unmapped AGY MCP name ${rawServer}` };
    }
    if (rawServer.startsWith(prefix)) {
      const mapped = `${prefixMap[prefix]}${rawServer.slice(prefix.length)}`;
      if (!MCP_SERVER_NAME_RE.test(mapped) || mapped.includes('__')) {
        return { ok: false, error: `unmapped AGY MCP name ${rawServer}` };
      }
      return { ok: true, server: mapped };
    }
  }
  return { ok: true, server: rawServer };
}

/**
 * @typedef {{ kind: 'path', tool: 'Read' | 'Edit', source: string, bare: boolean, regex: RegExp | null, anchor: 'cwd' | null, pattern: string | null, explicitDot: boolean }} CompiledPathRule
 * @typedef {{ kind: 'command', source: string, bare: boolean, regexes: RegExp[], wild: Array<string | null> | null, caseInsensitive: boolean }} CompiledCommandRule
 * @typedef {{ kind: 'mcp', source: string, glob: Array<string | null> }} CompiledMcpRule
 * @typedef {{ kind: 'domain', source: string, bare: boolean, domain: string | null, regex: RegExp | null }} CompiledDomainRule
 * @typedef {{ kind: 'tool', source: string, bare: boolean, tool: string, glob: Array<string | null> | null }} CompiledToolRule
 * @typedef {CompiledPathRule | CompiledCommandRule | CompiledMcpRule | CompiledDomainRule | CompiledToolRule} CompiledRule
 * @typedef {{ version: number, platform: 'win32' | 'posix', serverPrefixMap: Record<string, string>, deny: CompiledRule[], ask: CompiledRule[] }} CompiledGuardConfig
 */

/**
 * @param {string} pattern
 * @returns {RegExp}
 */
function compileDomainRegex(pattern) {
  const escaped = pattern
    .split('*')
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^.]*');
  return new RegExp(`^${escaped}$`);
}

/**
 * @param {unknown} raw
 * @param {'win32' | 'posix'} platform
 * @param {string} label
 * @returns {{ ok: true, rule: CompiledRule } | { ok: false, error: string }}
 */
function compileRule(raw, platform, label) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: `${label} must be an object` };
  }
  const entry = /** @type {Record<string, any>} */ (raw);
  if (typeof entry.source !== 'string' || !entry.source.trim()) {
    return { ok: false, error: `${label}.source must be a non-empty string` };
  }
  const source = entry.source;
  if (entry.kind === 'path') {
    if (entry.tool !== 'Read' && entry.tool !== 'Edit') {
      return { ok: false, error: `${label}.tool must be "Read" or "Edit"` };
    }
    if (entry.bare === true) {
      return { ok: true, rule: { kind: 'path', tool: entry.tool, source, bare: true, regex: null, anchor: null, pattern: null, explicitDot: false } };
    }
    if (typeof entry.glob === 'string' && entry.glob.startsWith('/')) {
      try {
        return {
          ok: true,
          rule: { kind: 'path', tool: entry.tool, source, bare: false, regex: pathGlobRegExp(entry.glob, platform), anchor: null, pattern: null, explicitDot: false },
        };
      } catch (err) {
        return { ok: false, error: `${label}.glob is invalid: ${err instanceof Error ? err.message : String(err)}` };
      }
    }
    if (entry.anchor === 'cwd' && typeof entry.pattern === 'string') {
      return {
        ok: true,
        rule: { kind: 'path', tool: entry.tool, source, bare: false, regex: null, anchor: 'cwd', pattern: entry.pattern, explicitDot: entry.explicitDot === true },
      };
    }
    return { ok: false, error: `${label} must set bare: true, glob, or anchor: "cwd"` };
  }
  if (entry.kind === 'command') {
    if (entry.bare === true) {
      return { ok: true, rule: { kind: 'command', source, bare: true, regexes: [], wild: null, caseInsensitive: false } };
    }
    if (Array.isArray(entry.regexes) && entry.regexes.length > 0) {
      /** @type {RegExp[]} */
      const regexes = [];
      for (const pat of entry.regexes) {
        if (typeof pat !== 'string' || !pat || pat.length > MAX_REGEX_CHARS) {
          return { ok: false, error: `${label}.regexes entries must be non-empty strings <= ${MAX_REGEX_CHARS} chars` };
        }
        try {
          regexes.push(new RegExp(pat));
        } catch (err) {
          return { ok: false, error: `${label}.regexes contains invalid regex: ${err instanceof Error ? err.message : String(err)}` };
        }
      }
      return { ok: true, rule: { kind: 'command', source, bare: false, regexes, wild: null, caseInsensitive: false } };
    }
    if (typeof entry.wild === 'string') {
      const ci = entry.caseInsensitive === true;
      const wildText = ci ? entry.wild.toLowerCase() : entry.wild;
      const wrapped = wildText.endsWith(':*') ? `${wildText.slice(0, -2)}*` : wildText;
      return { ok: true, rule: { kind: 'command', source, bare: false, regexes: [], wild: simpleGlob(wrapped), caseInsensitive: ci } };
    }
    return { ok: false, error: `${label} must set bare: true, regexes, or wild` };
  }
  if (entry.kind === 'mcp') {
    if (typeof entry.pattern !== 'string' || !entry.pattern.startsWith('mcp__')) {
      return { ok: false, error: `${label}.pattern must be a string starting with "mcp__"` };
    }
    return { ok: true, rule: { kind: 'mcp', source, glob: simpleGlob(entry.pattern) } };
  }
  if (entry.kind === 'domain') {
    if (entry.bare === true) {
      return { ok: true, rule: { kind: 'domain', source, bare: true, domain: null, regex: null } };
    }
    if (typeof entry.domain !== 'string' || !entry.domain.trim()) {
      return { ok: false, error: `${label}.domain must be a non-empty string` };
    }
    const domain = entry.domain.trim().toLowerCase().replace(/\.$/, '');
    const regex = domain === '*' || domain.startsWith('*.') ? null : compileDomainRegex(domain);
    return { ok: true, rule: { kind: 'domain', source, bare: false, domain, regex } };
  }
  if (entry.kind === 'tool') {
    if (typeof entry.tool !== 'string' || !entry.tool.trim()) {
      return { ok: false, error: `${label}.tool must be a non-empty string` };
    }
    const tool = entry.tool.trim();
    return {
      ok: true,
      rule: { kind: 'tool', source, bare: entry.bare === true, tool, glob: tool.includes('*') ? simpleGlob(tool) : null },
    };
  }
  return { ok: false, error: `${label}.kind "${String(entry.kind)}" is unsupported` };
}

/**
 * Compile an in-memory guard rules document.
 * @param {unknown} rawDoc
 * @returns {{ ok: true, config: CompiledGuardConfig } | { ok: false, error: string }}
 */
export function compileGuardConfig(rawDoc) {
  if (!rawDoc || typeof rawDoc !== 'object' || Array.isArray(rawDoc)) {
    return { ok: false, error: 'permission-guard rules must be a JSON object' };
  }
  const doc = /** @type {Record<string, any>} */ (rawDoc);
  if (doc.version !== GUARD_CONFIG_VERSION) {
    return { ok: false, error: `unsupported permission-guard version ${String(doc.version)}` };
  }
  if (doc.platform !== 'win32' && doc.platform !== 'posix') {
    return { ok: false, error: `permission-guard platform must be "win32" or "posix"` };
  }
  const prefixRes = validateServerPrefixMap(doc.server_prefix_map);
  if (!prefixRes.ok) return prefixRes;
  /** @type {'win32' | 'posix'} */
  const platform = doc.platform;
  /** @type {Record<'deny' | 'ask', CompiledRule[]>} */
  const compiled = { deny: [], ask: [] };
  for (const list of /** @type {const} */ (['deny', 'ask'])) {
    const items = doc[list];
    if (!Array.isArray(items)) return { ok: false, error: `${list} must be an array` };
    if (items.length > MAX_RULES_PER_LIST) return { ok: false, error: `${list} exceeds ${MAX_RULES_PER_LIST} rules` };
    for (let i = 0; i < items.length; i += 1) {
      const res = compileRule(items[i], platform, `${list}[${i}]`);
      if (!res.ok) return res;
      compiled[list].push(res.rule);
    }
  }
  return {
    ok: true,
    config: {
      version: GUARD_CONFIG_VERSION,
      platform,
      serverPrefixMap: prefixRes.map,
      deny: compiled.deny,
      ask: compiled.ask,
    },
  };
}

/**
 * Load and compile a `permission-guard.json` file from disk.
 * @param {string} rulesPath
 * @returns {{ ok: true, config: CompiledGuardConfig } | { ok: false, error: string }}
 */
export function loadGuardRules(rulesPath) {
  let stat;
  try {
    stat = fs.statSync(rulesPath);
  } catch (err) {
    return { ok: false, error: `cannot read rules file: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!stat.isFile()) return { ok: false, error: 'rules path is not a regular file' };
  if (stat.size > MAX_RULES_BYTES) return { ok: false, error: 'rules file exceeds size bound' };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(rulesPath, 'utf8'));
  } catch {
    return { ok: false, error: 'rules file is not valid JSON' };
  }
  return compileGuardConfig(parsed);
}

/**
 * @param {any} toolCall
 * @param {string} cwd
 * @param {Record<string, string>} serverPrefixMap
 * @returns {{ ok: true, req: any } | { ok: false, error: string }}
 */
function mapToolCall(toolCall, cwd, serverPrefixMap) {
  const name = toolCall && typeof toolCall.name === 'string' ? toolCall.name : '';
  const args = toolCall && toolCall.args && typeof toolCall.args === 'object' && !Array.isArray(toolCall.args)
    ? toolCall.args
    : {};
  if (name === 'run_command') {
    if (typeof args.CommandLine !== 'string') {
      return { ok: false, error: 'missing run_command.CommandLine' };
    }
    return { ok: true, req: { kind: 'command', tool: 'Bash', command: args.CommandLine } };
  }
  if (name === 'read_file') {
    if (typeof args.Path !== 'string') return { ok: false, error: 'missing read_file.Path' };
    return { ok: true, req: { kind: 'path', fileTool: 'Read', tool: 'Read', path: args.Path } };
  }
  if (name === 'write_file') {
    if (typeof args.Path !== 'string') return { ok: false, error: 'missing write_file.Path' };
    return { ok: true, req: { kind: 'path', fileTool: 'Edit', tool: 'Write', path: args.Path } };
  }
  if (name === 'edit_file') {
    if (typeof args.Path !== 'string') return { ok: false, error: 'missing edit_file.Path' };
    return {
      ok: true,
      req: { kind: 'path', fileTool: 'Edit', tool: args.Edits !== undefined ? 'MultiEdit' : 'Edit', path: args.Path },
    };
  }
  if (name === 'notebook_edit') {
    const p = typeof args.Path === 'string' ? args.Path
      : (typeof args.NotebookPath === 'string' ? args.NotebookPath
        : (typeof args.notebook_path === 'string' ? args.notebook_path
          : (typeof args.file_path === 'string' ? args.file_path : '')));
    if (!p) return { ok: false, error: 'missing notebook_edit.Path' };
    return { ok: true, req: { kind: 'path', fileTool: 'Edit', tool: 'NotebookEdit', path: p } };
  }
  if (name === 'grep_search') {
    const p = typeof args.SearchPath === 'string' ? args.SearchPath
      : (typeof args.Path === 'string' ? args.Path : (typeof args.path === 'string' ? args.path : cwd));
    if (p) return { ok: true, req: { kind: 'path', fileTool: 'Read', tool: 'Grep', path: p } };
    return { ok: true, req: { kind: 'tool', tool: 'Grep' } };
  }
  if (name === 'find_by_name') {
    const p = typeof args.SearchDirectory === 'string' ? args.SearchDirectory
      : (typeof args.Path === 'string' ? args.Path : (typeof args.path === 'string' ? args.path : cwd));
    if (p) return { ok: true, req: { kind: 'path', fileTool: 'Read', tool: 'Glob', path: p } };
    return { ok: true, req: { kind: 'tool', tool: 'Glob' } };
  }
  if (name === 'list_dir') {
    const p = typeof args.DirectoryPath === 'string' ? args.DirectoryPath
      : (typeof args.Path === 'string' ? args.Path : (typeof args.path === 'string' ? args.path : ''));
    if (!p) return { ok: false, error: 'missing list_dir.DirectoryPath' };
    return { ok: true, req: { kind: 'path', fileTool: 'Read', tool: 'LS', path: p } };
  }
  if (name === 'read_url_content') {
    const u = typeof args.Url === 'string' ? args.Url
      : (typeof args.url === 'string' ? args.url : (typeof args.URL === 'string' ? args.URL : ''));
    if (!u) return { ok: false, error: 'missing read_url_content.Url' };
    return { ok: true, req: { kind: 'domain', tool: 'WebFetch', url: u } };
  }
  if (name === 'search_web') {
    return { ok: true, req: { kind: 'tool', tool: 'WebSearch' } };
  }
  if (name === 'invoke_subagent') {
    return { ok: true, req: { kind: 'tool', tool: 'Agent' } };
  }
  if (name === 'call_mcp_tool') {
    const server = typeof args.ServerName === 'string' ? args.ServerName : '';
    const tool = typeof args.ToolName === 'string' ? args.ToolName : '';
    if (!MCP_SERVER_NAME_RE.test(server) || server.includes('__') || !MCP_TOOL_NAME_RE.test(tool)) {
      return { ok: false, error: `unmapped AGY MCP name ${server || '(missing server)'}/${tool || '(missing tool)'}` };
    }
    const normalized = normalizeMcpServerName(server, serverPrefixMap);
    if (!normalized.ok) return normalized;
    return { ok: true, req: { kind: 'mcp', tool: `mcp__${normalized.server}__${tool}` } };
  }
  return { ok: true, req: { kind: 'other', tool: name } };
}

/**
 * @param {CompiledRule} rule
 * @param {any} req
 * @param {'deny' | 'ask'} list
 * @param {string} cwd
 * @param {'win32' | 'posix'} platform
 * @param {string[] | null} pathCandidates
 * @returns {boolean}
 */
function ruleMatchesRequest(rule, req, list, cwd, platform, pathCandidates) {
  if (rule.kind === 'path' && req.kind === 'path') {
    const restricts = rule.tool === req.fileTool || (list === 'deny' && req.fileTool === 'Edit' && rule.tool === 'Read');
    if (!restricts) return false;
    if (rule.bare) return true;
    if (!pathCandidates || pathCandidates.length === 0) return false;
    let re = rule.regex;
    if (!re && rule.anchor === 'cwd' && rule.pattern !== null) {
      const glob = resolveCwdRuleGlob({ pattern: rule.pattern, explicitDot: rule.explicitDot }, cwd, platform);
      if (!glob) return false;
      re = pathGlobRegExp(glob, platform);
    }
    if (!re) return false;
    return pathCandidates.some((candidate) => re.test(candidate));
  }
  if (rule.kind === 'command' && req.kind === 'command') {
    if (rule.bare) return true;
    if (rule.regexes.length > 0) {
      return rule.regexes.some((re) => re.test(req.command));
    }
    if (rule.wild) {
      const text = rule.caseInsensitive ? req.command.toLowerCase() : req.command;
      return wildcardMatch(rule.wild, text);
    }
    return false;
  }
  if (rule.kind === 'mcp' && req.kind === 'mcp') {
    return wildcardMatch(rule.glob, req.tool);
  }
  if (rule.kind === 'domain' && req.kind === 'domain') {
    if (rule.bare) return true;
    let host = '';
    try {
      host = new URL(req.url).hostname.toLowerCase().replace(/\.$/, '');
    } catch {
      return false;
    }
    if (!host || !rule.domain) return false;
    if (rule.domain === '*') return true;
    if (rule.domain.startsWith('*.')) {
      return host.endsWith(rule.domain.slice(1)) && host.length > rule.domain.length - 1;
    }
    return rule.regex ? rule.regex.test(host) : false;
  }
  if (rule.kind === 'tool' && (req.kind === 'tool' || req.kind === 'path' || req.kind === 'command' || req.kind === 'domain')) {
    if (rule.glob) return wildcardMatch(rule.glob, req.tool);
    return rule.tool === req.tool;
  }
  return false;
}

/**
 * Evaluate one AGY PreToolUse payload against compiled Claude deny/ask rules.
 * Never returns `allow` or `auto_approve`.
 * @param {unknown} agyPayload
 * @param {CompiledGuardConfig} config
 * @returns {{ ok: true, output: Record<string, any> } | { ok: false, error: string }}
 */
export function evaluateAgyToolCall(agyPayload, config) {
  if (!agyPayload || typeof agyPayload !== 'object' || Array.isArray(agyPayload)) {
    return { ok: false, error: 'AGY payload must be a JSON object' };
  }
  const payload = /** @type {Record<string, any>} */ (agyPayload);
  if (payload.hookEventName && payload.hookEventName !== 'PreToolUse') {
    return { ok: false, error: `event mismatch: expected PreToolUse, got ${String(payload.hookEventName)}` };
  }
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : '';
  const mapped = mapToolCall(payload.toolCall, cwd, config.serverPrefixMap);
  if (!mapped.ok) return mapped;
  const req = mapped.req;
  if (req.kind === 'other') return { ok: true, output: {} };

  /** @type {string[] | null} */
  let pathCandidates = null;
  if (req.kind === 'path') {
    const resolved = resolveRequestCandidates(req.path, cwd, config.platform);
    if (resolved.error) return { ok: false, error: `invalid path: ${resolved.error}` };
    pathCandidates = resolved.candidates;
  }

  for (const rule of config.deny) {
    if (ruleMatchesRequest(rule, req, 'deny', cwd, config.platform, pathCandidates)) {
      return { ok: true, output: { decision: 'deny', reason: `Claude permission rule denied: ${rule.source}` } };
    }
  }
  for (const rule of config.ask) {
    if (ruleMatchesRequest(rule, req, 'ask', cwd, config.platform, pathCandidates)) {
      return { ok: true, output: { decision: 'ask', reason: `Claude permission rule requires confirmation: ${rule.source}` } };
    }
  }
  return { ok: true, output: {} };
}

/**
 * Handle one AGY PreToolUse stdin invocation. Always returns stdout JSON
 * intended for exit code 0; errors fail closed with `deny`.
 * @param {string} stdinText
 * @param {string} rulesPath
 * @returns {{ output: Record<string, any>, error: string | null }}
 */
export function handleGuardDetailed(stdinText, rulesPath) {
  if (Buffer.byteLength(stdinText, 'utf8') > MAX_STDIN_BYTES) {
    const error = 'AGY stdin exceeds bound';
    return { output: { decision: 'deny', reason: `${GUARD_ERROR_PREFIX}${error}` }, error };
  }
  const loaded = loadGuardRules(rulesPath);
  if (!loaded.ok) {
    return { output: { decision: 'deny', reason: `${GUARD_ERROR_PREFIX}${loaded.error}` }, error: loaded.error };
  }
  let payload;
  try {
    payload = JSON.parse(stdinText);
  } catch {
    const error = 'AGY stdin is not valid JSON';
    return { output: { decision: 'deny', reason: `${GUARD_ERROR_PREFIX}${error}` }, error };
  }
  const res = evaluateAgyToolCall(payload, loaded.config);
  if (!res.ok) {
    return { output: { decision: 'deny', reason: `${GUARD_ERROR_PREFIX}${res.error}` }, error: res.error };
  }
  return { output: res.output, error: null };
}

/**
 * @param {string} stdinText
 * @param {string} rulesPath
 * @returns {Record<string, any>}
 */
export function handleGuard(stdinText, rulesPath) {
  return handleGuardDetailed(stdinText, rulesPath).output;
}

/**
 * Validate a `permission-guard.json` file without evaluating any tool call.
 * @param {string} rulesPath
 * @returns {{ ok: boolean, deny: number, ask: number, platform?: string, error?: string }}
 */
export function preflight(rulesPath) {
  const loaded = loadGuardRules(rulesPath);
  if (!loaded.ok) return { ok: false, deny: 0, ask: 0, error: loaded.error };
  return {
    ok: true,
    deny: loaded.config.deny.length,
    ask: loaded.config.ask.length,
    platform: loaded.config.platform,
  };
}

/** @returns {{ ok: boolean, checks: number, error?: string }} */
export function selfTest() {
  const sample = compileGuardConfig({
    version: 1,
    platform: 'win32',
    server_prefix_map: { 'claude-user_': '' },
    deny: [
      { kind: 'path', tool: 'Read', glob: '/c/Users/demo/.ssh/**', source: 'Read(C:/Users/demo/.ssh/**)' },
      { kind: 'path', tool: 'Read', glob: '/wsl*/Ubuntu/home/demo/.ssh/**', source: 'Read(//wsl*/Ubuntu/home/demo/.ssh/**)' },
      { kind: 'path', tool: 'Read', glob: '/**/.env', source: 'Read(//**/.env)' },
      { kind: 'command', regexes: ['^(?:[\\s\\S]*[^A-Za-z0-9_.-])?rm[ \\t]+-rf(?:[^A-Za-z0-9_.-][\\s\\S]*)?$'], source: 'Bash(rm -rf *)' },
      { kind: 'mcp', pattern: 'mcp__billing__*', source: 'mcp__billing__*' },
      { kind: 'domain', bare: false, domain: 'blocked.example', source: 'WebFetch(domain:blocked.example)' },
    ],
    ask: [
      { kind: 'path', tool: 'Edit', glob: '/**/scope.json', source: 'Edit(//**/scope.json)' },
      { kind: 'command', regexes: ['^(?:[\\s\\S]*[^A-Za-z0-9_.-])?git[ \\t]+push(?:[^A-Za-z0-9_.-][\\s\\S]*)?$'], source: 'Bash(git push *)' },
      { kind: 'path', tool: 'Read', glob: '/**/.env', source: 'Read(//**/.env)' },
    ],
  });
  if (!sample.ok) return { ok: false, checks: 0, error: sample.error };
  const cfg = sample.config;
  const ev = (name, args, cwd = 'C:\\work') => evaluateAgyToolCall({ hookEventName: 'PreToolUse', cwd, toolCall: { name, args } }, cfg);
  const checks = [
    () => { const r = ev('read_file', { Path: 'C:\\Users\\demo\\.ssh\\id_rsa' }); return r.ok && r.output.decision === 'deny'; },
    () => { const r = ev('read_file', { Path: '\\\\wsl.localhost\\Ubuntu\\home\\demo\\.ssh\\id_rsa' }); return r.ok && r.output.decision === 'deny'; },
    () => { const r = ev('read_file', { Path: '\\\\wsl$\\Ubuntu\\home\\demo\\.ssh\\config' }); return r.ok && r.output.decision === 'deny'; },
    () => { const r = ev('read_file', { Path: 'C:\\repo\\nested\\.env' }); return r.ok && r.output.decision === 'deny'; },
    () => { const r = ev('write_file', { Path: 'C:\\repo\\.env', Content: 'x' }); return r.ok && r.output.decision === 'deny'; },
    () => { const r = ev('edit_file', { Path: 'C:\\repo\\.env', Edits: [{ Target: 'a', Replacement: 'b' }] }); return r.ok && r.output.decision === 'deny'; },
    () => { const r = ev('edit_file', { Path: 'C:\\repo\\scope.json', Target: 'a', Replacement: 'b' }); return r.ok && r.output.decision === 'ask'; },
    () => { const r = ev('run_command', { CommandLine: 'rm -rf ./dist' }); return r.ok && r.output.decision === 'deny'; },
    () => { const r = ev('run_command', { CommandLine: 'git push origin main' }); return r.ok && r.output.decision === 'ask'; },
    () => { const r = ev('call_mcp_tool', { ServerName: 'claude-user_billing', ToolName: 'charge', Arguments: {} }); return r.ok && r.output.decision === 'deny'; },
    () => { const r = ev('read_url_content', { Url: 'https://blocked.example/path' }); return r.ok && r.output.decision === 'deny'; },
    () => { const r = ev('read_file', { Path: 'C:\\repo\\README.md' }); return r.ok && Object.keys(r.output).length === 0; },
    () => {
      const tmp = path.join(os.tmpdir(), `claude-agy-guard-missing-${process.pid}.json`);
      const r = handleGuardDetailed('{}', tmp);
      return r.output.decision === 'deny' && String(r.output.reason).startsWith(GUARD_ERROR_PREFIX);
    },
    () => { const r = compileGuardConfig({ version: 99, platform: 'win32', deny: [], ask: [] }); return r.ok === false; },
  ];
  try {
    for (let i = 0; i < checks.length; i += 1) {
      if (!checks[i]()) return { ok: false, checks: checks.length, error: `self-test check ${i + 1} failed` };
    }
    return { ok: true, checks: checks.length };
  } catch (err) {
    return { ok: false, checks: checks.length, error: err instanceof Error ? err.message : String(err) };
  }
}

function readStdinBounded() {
  try {
    const chunks = [];
    let total = 0;
    const buf = Buffer.alloc(65536);
    for (;;) {
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(0, buf, 0, buf.length, null);
      } catch (err) {
        if (err && /** @type {any} */ (err).code === 'EAGAIN') continue;
        break;
      }
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_STDIN_BYTES + 1) break;
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch {
    return '';
  }
}

function parseArgs(argv) {
  const opts = { mode: 'run', rules: null, json: false, strictFixture: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--self-test') opts.mode = 'self-test';
    else if (arg === '--preflight') opts.mode = 'preflight';
    else if (arg === '--strict-fixture') opts.strictFixture = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--rules' && i + 1 < argv.length) { opts.rules = argv[++i]; }
    else opts.error = `unknown argument ${arg}`;
  }
  return opts;
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    const invoked = fs.realpathSync(path.resolve(process.argv[1]));
    return process.platform === 'win32' ? self.toLowerCase() === invoked.toLowerCase() : self === invoked;
  } catch {
    return false;
  }
}

if (isMain()) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.error) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: opts.error })}\n`);
    process.exitCode = 2;
  } else if (opts.mode === 'self-test') {
    const result = selfTest();
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.ok ? 0 : 1;
  } else if (opts.mode === 'preflight') {
    const result = opts.rules ? preflight(opts.rules) : { ok: false, deny: 0, ask: 0, error: 'missing --rules' };
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.ok ? 0 : 1;
  } else {
    const stdin = readStdinBounded();
    if (!opts.rules) {
      process.stdout.write(`${JSON.stringify({ decision: 'deny', reason: `${GUARD_ERROR_PREFIX}missing --rules` })}\n`);
      process.exitCode = opts.strictFixture ? 1 : 0;
    } else {
      const result = handleGuardDetailed(stdin, opts.rules);
      process.stdout.write(`${JSON.stringify(result.output)}\n`);
      process.exitCode = opts.strictFixture && result.error ? 1 : 0;
    }
  }
}
