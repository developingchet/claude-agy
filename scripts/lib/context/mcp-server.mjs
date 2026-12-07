// A read-only Model Context Protocol server for one workspace. It answers
// both protocol eras of https://modelcontextprotocol.io/specification:
// modern requests (2026-07-28) carry the protocol version and client
// capabilities in params._meta and are served statelessly; legacy clients
// (2025-11-25 and earlier) open with `initialize` and are served under the
// version agreed there. Messages are JSON-RPC 2.0, one per line on stdio.
//
// Tools: get_project_rules, get_diff, read_file, search_files and
// get_task_context. None of them writes, runs a program other than git, or
// reads outside the workspace, apart from the task context file named at
// start and bound to its SHA-256; credential files are refused.
//
// search_files matches a literal string. The server answers one request at
// a time, so a regular expression with catastrophic backtracking would stall
// every later call; there is no regular expression mode.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { collectGitDiffContext, redactSecrets } from '../review.mjs';
import { captureRepoGuard, git, guardChanges, isSafeRef } from '../orchestrate/git-ops.mjs';
import { MAX_TASK_CONTEXT_FILE_BYTES } from './mcp-launch.mjs';
import { readProjectRules } from './project-rules.mjs';
import {
  WorkspacePathError,
  isPrivatePath,
  readBoundedBytes,
  readWorkspaceText,
  resolveWorkspacePath,
} from './workspace-fs.mjs';

export const MODERN_VERSIONS = Object.freeze(['2026-07-28']);
export const LEGACY_VERSIONS = Object.freeze(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
export const SUPPORTED_VERSIONS = Object.freeze([...MODERN_VERSIONS, ...LEGACY_VERSIONS]);
export const SERVER_NAME = 'claude-agy-context';

const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CAPS = 'io.modelcontextprotocol/clientCapabilities';
const META_SERVER = 'io.modelcontextprotocol/serverInfo';

export const MCP_LIMITS = Object.freeze({
  maxReadBytes: 64 * 1024,
  maxDiffBytes: 96 * 1024,
  maxRulesChars: 48 * 1024,
  maxTaskContextBytes: 64 * 1024,
  maxSearchResults: 50,
  maxSearchFiles: 5000,
  maxSearchFileBytes: 512 * 1024,
  maxPatternChars: 200,
  maxLineChars: 240,
});

const ERR = Object.freeze({
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  UNSUPPORTED_VERSION: -32022,
});

const INSTRUCTIONS = 'Read-only access to one workspace: its instruction files (get_project_rules), its current git diff (get_diff), '
  + 'bounded file reads (read_file), text search (search_files) and the context prepared for the current task (get_task_context). '
  + 'Paths are relative to the workspace root; paths outside it and credential files are refused.';

/** @type {{name: string, title: string, description: string, inputSchema: object}[]} */
export const TOOLS = [
  {
    name: 'get_project_rules',
    title: 'Project rules',
    description: 'Return the workspace instruction files (AGENTS.md, CLAUDE.md, .claude/CLAUDE.md, .claude/rules/*.md).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_diff',
    title: 'Current diff',
    description: 'Return the current git diff of the workspace (working tree and staged changes against HEAD, plus untracked files), or against base...HEAD when base is given. Bounded and redacted.',
    inputSchema: {
      type: 'object',
      properties: { base: { type: 'string', description: 'Optional base ref, for example main.' } },
      additionalProperties: false,
    },
  },
  {
    name: 'read_file',
    title: 'Read file',
    description: `Read a text file inside the workspace (at most ${MCP_LIMITS.maxReadBytes} bytes; binary files and credential files are refused).`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the workspace root.' },
        max_bytes: { type: 'integer', minimum: 1, maximum: MCP_LIMITS.maxReadBytes },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_files',
    title: 'Search files',
    description: `Search workspace text files for a literal string. Returns at most ${MCP_LIMITS.maxSearchResults} matching lines.`,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text to find, matched literally.' },
        case_sensitive: { type: 'boolean' },
        path: { type: 'string', description: 'Limit the search to this workspace subdirectory.' },
        max_results: { type: 'integer', minimum: 1, maximum: MCP_LIMITS.maxSearchResults },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_task_context',
    title: 'Task context',
    description: 'Return the context prepared for the current task: bundle metadata and the conversation summary the caller supplied.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

class ToolError extends Error {}

/**
 * @typedef {import('./workspace-fs.mjs').Workspace} Workspace
 * @typedef {{jsonrpc?: unknown, id?: unknown, method?: unknown, params?: any, result?: unknown, error?: unknown}} RpcMessage
 */

/**
 * @param {unknown} id
 * @param {number} code
 * @param {string} message
 * @param {unknown} [data]
 */
function rpcError(id, code, message, data) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

/**
 * @param {unknown} id
 * @param {object} result
 */
function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

/**
 * @param {string} text
 * @param {number} limit
 */
function clipText(text, limit) {
  return text.length > limit ? `${text.slice(0, limit)}\n...[truncated at ${limit} characters]...` : text;
}

/**
 * Text files of the workspace, as git lists them (tracked and untracked,
 * not ignored) or by a directory walk outside git.
 * @param {Workspace} ws
 * @param {string} subRel
 * @returns {{files: string[], complete: boolean}}
 */
function listSearchFiles(ws, subRel) {
  const limit = MCP_LIMITS.maxSearchFiles;
  const ls = git(ws.root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', subRel === '.' ? '.' : subRel], { timeout: 30000 });
  if (ls.status === 0) {
    const all = ls.stdout.split('\0').filter(Boolean);
    return { files: all.slice(0, limit), complete: all.length <= limit };
  }
  /** @type {string[]} */
  const files = [];
  let complete = true;
  const walk = (/** @type {string} */ rel) => {
    if (!complete) return;
    let entries;
    try { entries = fs.readdirSync(path.join(ws.root, rel), { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const child = rel === '.' ? ent.name : `${rel}/${ent.name}`;
      if (ent.isSymbolicLink() || ent.name === 'node_modules' || isPrivatePath(child)) continue;
      if (ent.isDirectory()) walk(child);
      else if (ent.isFile()) {
        if (files.length >= limit) { complete = false; return; }
        files.push(child);
      }
    }
  };
  walk(subRel);
  return { files, complete };
}

/**
 * Create a server bound to one workspace. A task context file is served only
 * while its content still hashes to `taskContextSha256`.
 * @param {{workspace: Workspace, taskContextFile?: string|null, taskContextSha256?: string|null, version?: string, env?: NodeJS.ProcessEnv}} opts
 */
export function createContextServer({ workspace, taskContextFile = null, taskContextSha256 = null, version = '0.0.0', env = process.env }) {
  const serverInfo = { name: SERVER_NAME, title: 'claude-agy workspace context', version };
  /** @type {string|null} */
  let legacyVersion = null;
  /** @type {import('../orchestrate/git-ops.mjs').RepoGuard|null} */
  let repoGuard = null;
  try { repoGuard = captureRepoGuard(workspace.root); } catch {}

  /** @type {Record<string, (args: any) => {text: string, structured?: object}>} */
  const tools = {
    get_project_rules() {
      const rules = readProjectRules(workspace);
      if (rules.files.length === 0) return { text: 'No project instruction files were found in the workspace.', structured: { files: [] } };
      const body = rules.files.map((f) => `## ${f.path}${f.truncated ? ' (truncated)' : ''}\n${f.text}`).join('\n\n');
      return {
        text: clipText(body, MCP_LIMITS.maxRulesChars),
        structured: { files: rules.files.map((f) => f.path), skipped: rules.skipped },
      };
    },
    get_diff(args) {
      const base = args?.base;
      if (base !== undefined && base !== null && base !== '' && !isSafeRef(base)) throw new ToolError(`invalid base ref: ${String(base)}`);
      // A diff of the work tree can run clean filters from the repository
      // configuration, which the agent may have changed since the server
      // started; refuse unless it is as it was then.
      if (!repoGuard) throw new ToolError('the workspace was not a git repository when this server started');
      const changed = guardChanges(repoGuard);
      if (changed.length > 0) throw new ToolError(`git configuration or attributes changed since this server started (${changed.join(', ')}); get_diff is unavailable`);
      const diff = collectGitDiffContext(/** @type {any} */ ({
        cwd: workspace.root,
        baseRef: base || null,
        gitEnv: env,
        maxTotalBytes: MCP_LIMITS.maxDiffBytes,
      }));
      if (!diff.is_git_repo) throw new ToolError('the workspace is not a git repository');
      const red = redactSecrets(diff.diff_text);
      return {
        text: red.text || 'No changes.',
        structured: { truncated: diff.truncated, bytes: diff.bytes, redactions: red.redactionCount, skipped: diff.skipped_files },
      };
    },
    read_file(args) {
      const maxBytes = Number.isInteger(args?.max_bytes)
        ? Math.min(MCP_LIMITS.maxReadBytes, Math.max(1, args.max_bytes))
        : MCP_LIMITS.maxReadBytes;
      const file = readWorkspaceText(workspace, args?.path, { maxBytes });
      const note = file.truncated ? `\n...[truncated: showing ${maxBytes} of ${file.bytes} bytes]...` : '';
      return {
        text: `${file.text}${note}`,
        structured: { path: file.path, bytes: file.bytes, truncated: file.truncated, redactions: file.redactions },
      };
    },
    search_files(args) {
      const query = args?.query;
      if (typeof query !== 'string' || !query || query.length > MCP_LIMITS.maxPatternChars) {
        throw new ToolError(`query must be 1 to ${MCP_LIMITS.maxPatternChars} characters`);
      }
      if (args?.regex !== undefined && args?.regex !== false) {
        throw new ToolError('regular expression search is not supported; query is matched as literal text');
      }
      const caseSensitive = Boolean(args?.case_sensitive);
      const needle = caseSensitive ? query : query.toLowerCase();
      const matchesLine = (/** @type {string} */ line) => (caseSensitive ? line : line.toLowerCase()).includes(needle);
      const sub = args?.path ? resolveWorkspacePath(workspace, args.path) : null;
      const subRel = sub ? sub.rel : '.';
      const max = Number.isInteger(args?.max_results)
        ? Math.min(MCP_LIMITS.maxSearchResults, Math.max(1, args.max_results))
        : MCP_LIMITS.maxSearchResults;
      const listing = listSearchFiles(workspace, subRel);
      /** @type {{path: string, line: number, text: string}[]} */
      const matches = [];
      let filesSearched = 0;
      for (const rel of listing.files) {
        if (matches.length >= max) break;
        if (isPrivatePath(rel)) continue;
        let resolved;
        try { resolved = resolveWorkspacePath(workspace, rel); } catch { continue; }
        if (!resolved.exists) continue;
        let bytes;
        try {
          if (!fs.statSync(resolved.real).isFile()) continue;
          bytes = readBoundedBytes(resolved.real, MCP_LIMITS.maxSearchFileBytes);
        } catch { continue; }
        if (bytes.binary) continue;
        filesSearched += 1;
        const lines = bytes.buf.toString('utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length && matches.length < max; i += 1) {
          if (!matchesLine(lines[i])) continue;
          const line = lines[i].length > MCP_LIMITS.maxLineChars ? `${lines[i].slice(0, MCP_LIMITS.maxLineChars)}...` : lines[i];
          matches.push({ path: resolved.rel, line: i + 1, text: redactSecrets(line).text });
        }
      }
      const capped = matches.length >= max || !listing.complete;
      const text = matches.length === 0
        ? 'No matches.'
        : `${matches.map((m) => `${m.path}:${m.line}: ${m.text}`).join('\n')}${capped ? '\n...[results limited]...' : ''}`;
      return { text, structured: { matches, files_searched: filesSearched, limited: capped } };
    },
    get_task_context() {
      if (!taskContextFile) return { text: 'No task context was supplied for this session.', structured: {} };
      let res;
      try { res = readBoundedBytes(taskContextFile, MAX_TASK_CONTEXT_FILE_BYTES); } catch {
        throw new ToolError('the task context file cannot be read');
      }
      const sha256 = crypto.createHash('sha256').update(res.buf).digest('hex');
      if (res.truncated || !taskContextSha256 || sha256 !== taskContextSha256) {
        throw new ToolError('the task context file changed since the task wrote it, so it is not served');
      }
      const text = res.buf.toString('utf8');
      const red = redactSecrets(text.length > MCP_LIMITS.maxTaskContextBytes ? text.slice(0, MCP_LIMITS.maxTaskContextBytes) : text);
      return { text: `${red.text}${text.length > MCP_LIMITS.maxTaskContextBytes ? '\n...[task context truncated]...' : ''}` };
    },
  };

  /**
   * @param {string} name
   * @param {unknown} args
   */
  const callTool = (name, args) => {
    const fn = Object.prototype.hasOwnProperty.call(tools, name) ? tools[name] : null;
    if (!fn) return null;
    try {
      const out = fn(args && typeof args === 'object' ? args : {});
      return {
        content: [{ type: 'text', text: out.text }],
        ...(out.structured ? { structuredContent: out.structured } : {}),
        isError: false,
      };
    } catch (err) {
      const message = err instanceof ToolError || err instanceof WorkspacePathError || err?.status === 'USAGE_ERROR'
        ? err.message
        : `tool failed: ${err?.message || String(err)}`;
      return { content: [{ type: 'text', text: message }], isError: true };
    }
  };

  /**
   * Handle one parsed message. Returns the response to send, or null for
   * notifications and responses.
   * @param {unknown} raw
   * @returns {object|null}
   */
  const handle = (raw) => {
    if (Array.isArray(raw)) return rpcError(null, ERR.INVALID_REQUEST, 'batch requests are not supported');
    if (!raw || typeof raw !== 'object') return rpcError(null, ERR.INVALID_REQUEST, 'invalid request');
    const msg = /** @type {RpcMessage} */ (raw);
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== null;
    if (msg.jsonrpc !== '2.0' || (msg.method !== undefined && typeof msg.method !== 'string')) {
      return hasId || msg.method === undefined ? rpcError(hasId ? msg.id : null, ERR.INVALID_REQUEST, 'invalid request') : null;
    }
    if (typeof msg.method !== 'string') return null;
    if (!hasId) return null;
    if (typeof msg.id !== 'string' && typeof msg.id !== 'number') return rpcError(null, ERR.INVALID_REQUEST, 'request id must be a string or number');
    const { id, method } = msg;
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

    if (method === 'initialize') {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      legacyVersion = LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0];
      return rpcResult(id, {
        protocolVersion: legacyVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo,
        instructions: INSTRUCTIONS,
      });
    }

    const meta = params._meta && typeof params._meta === 'object' ? params._meta : null;
    const modernVersion = meta && typeof meta[META_VERSION] === 'string' ? meta[META_VERSION] : null;
    let modern = false;
    if (modernVersion !== null) {
      if (!SUPPORTED_VERSIONS.includes(modernVersion)) {
        return rpcError(id, ERR.UNSUPPORTED_VERSION, 'Unsupported protocol version', {
          supported: [...SUPPORTED_VERSIONS],
          requested: modernVersion,
        });
      }
      if (MODERN_VERSIONS.includes(modernVersion)) {
        if (!meta || typeof meta[META_CAPS] !== 'object' || meta[META_CAPS] === null) {
          return rpcError(id, ERR.INVALID_PARAMS, `missing _meta["${META_CAPS}"]`);
        }
        modern = true;
      }
    } else if (method !== 'ping' && legacyVersion === null) {
      return rpcError(id, ERR.INVALID_PARAMS, `missing _meta["${META_VERSION}"]; send it on every request or open with initialize`);
    }

    const complete = (/** @type {object} */ body) => (modern
      ? { resultType: 'complete', ...body, _meta: { [META_SERVER]: serverInfo } }
      : body);

    if (method === 'ping') return rpcResult(id, complete({}));
    if (method === 'server/discover') {
      return rpcResult(id, {
        resultType: 'complete',
        supportedVersions: [...SUPPORTED_VERSIONS],
        capabilities: { tools: {} },
        instructions: INSTRUCTIONS,
        _meta: { [META_SERVER]: serverInfo },
      });
    }
    if (method === 'tools/list') return rpcResult(id, complete({ tools: TOOLS }));
    if (method === 'tools/call') {
      if (typeof params.name !== 'string') return rpcError(id, ERR.INVALID_PARAMS, 'tools/call needs a tool name');
      const result = callTool(params.name, params.arguments);
      if (!result) return rpcError(id, ERR.INVALID_PARAMS, `Unknown tool: ${params.name}`);
      return rpcResult(id, complete(result));
    }
    return rpcError(id, ERR.METHOD_NOT_FOUND, `Method not found: ${method}`);
  };

  /**
   * Handle one line of the stdio stream.
   * @param {string} line
   * @returns {object|null}
   */
  const handleLine = (line) => {
    const trimmed = line.replace(/\r$/, '').trim();
    if (!trimmed) return null;
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { return rpcError(null, ERR.PARSE, 'Parse error'); }
    try {
      return handle(parsed);
    } catch (err) {
      const id = parsed && typeof parsed === 'object' && 'id' in parsed ? parsed.id : null;
      return rpcError(id, ERR.INTERNAL, `internal error: ${err?.message || String(err)}`);
    }
  };

  return { handle, handleLine, tools: TOOLS };
}
