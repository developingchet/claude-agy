// How an ACP session gets the workspace context server. The `task` command
// sets CLAUDE_AGY_CONTEXT_MCP to a JSON object {name, workspace,
// task_context, task_context_sha256} for the `run` it starts; the ACP
// transport passes sessionMcpServers(...) as `mcpServers` in session/new.
// The value is honoured only when its workspace is the run's own working
// directory, so a stray variable cannot attach a server for another
// directory. Its task context file must be the `task-context.json` that
// `task` wrote into its own temporary directory (claude-agy-task-*, directly
// in the temporary folder, not a link, owner-only where the platform says
// so), must not be a credential or private path, and must still hash to the
// SHA-256 recorded with it; the server checks the hash again on every read.
// Otherwise the variable could turn get_task_context, which the run allows
// without asking, into a reader of any file the caller names.
//
// AGY (1.5.25) exposes a session server's tools as `mcp_<server>_<tool>` and,
// in Auto mode, asks the client before each call through
// session/request_permission. isContextMcpToolCall() recognises calls to the
// server attached for this run: its name carries a per-run suffix, so a
// server of the same base name from AGY's own configuration does not match.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getEnvCaseInsensitive, isDangerousPath, normPath, realPathSafe } from '../util.mjs';
import { isPrivateFilePath } from './workspace-fs.mjs';

export const CONTEXT_MCP_ENV = 'CLAUDE_AGY_CONTEXT_MCP';
export const CONTEXT_MCP_NAME = 'claude-agy-context';
const SERVER_NAME_RE = /^claude-agy-context-[0-9a-f]{8}$/;
const READ_ONLY_TOOLS = new Set(['get_project_rules', 'get_diff', 'read_file', 'search_files', 'get_task_context']);
export const CONTEXT_MCP_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'context-mcp.mjs');
export const TASK_DIR_PREFIX = 'claude-agy-task-';
export const TASK_CONTEXT_NAME = 'task-context.json';
export const MAX_TASK_CONTEXT_FILE_BYTES = 1024 * 1024;
const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * @typedef {{name: string, command: string, args: string[], env: {name: string, value: string}[]}} AcpStdioMcpServer
 */

/**
 * ACP `McpServer` entry (stdio) that starts the context server.
 * @param {{workspace: string, taskContextFile?: string|null, taskContextSha256?: string|null, name?: string, nodePath?: string}} opts
 * @returns {AcpStdioMcpServer}
 */
export function contextMcpServerEntry({ workspace, taskContextFile = null, taskContextSha256 = null, name = CONTEXT_MCP_NAME, nodePath = process.execPath }) {
  const taskArgs = taskContextFile && taskContextSha256 ? ['--task-context', taskContextFile, '--task-context-sha256', taskContextSha256] : [];
  return {
    name,
    command: nodePath,
    args: [CONTEXT_MCP_SCRIPT, '--workspace', workspace, ...taskArgs],
    env: [],
  };
}

/**
 * SHA-256 of a regular file of at most MAX_TASK_CONTEXT_FILE_BYTES that is
 * neither a link nor hard-linked elsewhere, or null.
 * @param {string} file
 * @returns {string|null}
 */
export function hashTaskContextFile(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.nlink !== 1 || st.size > MAX_TASK_CONTEXT_FILE_BYTES) return null;
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Whether `file` is the task context a `task` command wrote: task-context.json
 * in a claude-agy-task-* directory directly in `tmpDir`, neither of them a
 * link, the directory owner-only on POSIX, not a private path, and hashing
 * to `sha256`.
 * @param {unknown} file
 * @param {unknown} sha256
 * @param {string} [tmpDir]
 * @returns {boolean}
 */
export function isTaskContextFile(file, sha256, tmpDir = os.tmpdir()) {
  if (typeof file !== 'string' || !file || isDangerousPath(file)) return false;
  if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) return false;
  const abs = path.resolve(file);
  const dir = path.dirname(abs);
  if (path.basename(abs) !== TASK_CONTEXT_NAME || !path.basename(dir).startsWith(TASK_DIR_PREFIX)) return false;
  try {
    const dirSt = fs.lstatSync(dir);
    if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) return false;
    if (process.platform !== 'win32') {
      const uid = typeof process.getuid === 'function' ? process.getuid() : null;
      if ((uid !== null && dirSt.uid !== uid) || (dirSt.mode & 0o022) !== 0) return false;
    }
    const realDir = realPathSafe(dir);
    if (normPath(path.dirname(realDir)) !== normPath(realPathSafe(tmpDir))) return false;
  } catch {
    return false;
  }
  if (isPrivateFilePath(abs)) return false;
  return hashTaskContextFile(abs) === sha256;
}

/**
 * Server name with a per-run suffix.
 * @returns {string}
 */
export function newContextServerName() {
  return `${CONTEXT_MCP_NAME}-${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * Value for CONTEXT_MCP_ENV. The task context file is hashed now, once it is
 * written, so a later change to it is refused.
 * @param {{workspace: string, taskContextFile?: string|null, name?: string}} opts
 * @returns {string}
 */
export function encodeContextMcpEnv({ workspace, taskContextFile = null, name = newContextServerName() }) {
  const sha256 = taskContextFile ? hashTaskContextFile(taskContextFile) : null;
  return JSON.stringify({ name, workspace, task_context: taskContextFile, task_context_sha256: sha256 });
}

/**
 * @param {string} p
 * @returns {string|null}
 */
function realKey(p) {
  try { return normPath(realPathSafe(p)); } catch { return null; }
}

/**
 * The `mcpServers` array for an ACP session/new request in `cwd`: the
 * context server when CONTEXT_MCP_ENV names this workspace, otherwise empty.
 * @param {{cwd: string, env?: NodeJS.ProcessEnv}} opts
 * @returns {AcpStdioMcpServer[]}
 */
export function sessionMcpServers({ cwd, env = process.env }) {
  const raw = getEnvCaseInsensitive(env, CONTEXT_MCP_ENV);
  if (typeof raw !== 'string' || !raw.trim()) return [];
  let spec;
  try { spec = JSON.parse(raw); } catch { return []; }
  if (!spec || typeof spec !== 'object' || typeof spec.workspace !== 'string') return [];
  if (isDangerousPath(spec.workspace) || isDangerousPath(cwd)) return [];
  const want = realKey(spec.workspace);
  if (!want || want !== realKey(cwd)) return [];
  /** @type {string|null} */
  let taskContextFile = null;
  /** @type {string|null} */
  let taskContextSha256 = null;
  if (spec.task_context !== undefined && spec.task_context !== null) {
    if (!isTaskContextFile(spec.task_context, spec.task_context_sha256)) return [];
    taskContextFile = path.resolve(/** @type {string} */ (spec.task_context));
    taskContextSha256 = /** @type {string} */ (spec.task_context_sha256);
  }
  const name = typeof spec.name === 'string' && SERVER_NAME_RE.test(spec.name) ? spec.name : newContextServerName();
  return [contextMcpServerEntry({ workspace: path.resolve(spec.workspace), taskContextFile, taskContextSha256, name })];
}

/**
 * Whether an ACP tool call (from session/request_permission or a
 * session/update) is a call to one of the read-only tools of a context
 * server this session attached.
 * @param {unknown} toolCall
 * @param {AcpStdioMcpServer[]} attached the array passed as mcpServers
 * @returns {boolean}
 */
export function isContextMcpToolCall(toolCall, attached) {
  return contextMcpToolName(toolCall, attached) !== null;
}

/**
 * The context-server tool an ACP tool call names (`read_file`, ...), or null
 * when it is not a call to a context server this session attached.
 * @param {unknown} toolCall
 * @param {AcpStdioMcpServer[]} attached the array passed as mcpServers
 * @returns {string|null}
 */
export function contextMcpToolName(toolCall, attached) {
  if (!toolCall || typeof toolCall !== 'object' || !Array.isArray(attached) || attached.length === 0) return null;
  const tc = /** @type {{name?: unknown, title?: unknown}} */ (toolCall);
  const name = typeof tc.name === 'string' ? tc.name : '';
  if (!name.startsWith('mcp_')) return null;
  for (const server of attached) {
    if (!server || !SERVER_NAME_RE.test(server.name)) continue;
    const prefix = `mcp_${server.name}_`;
    const tool = name.startsWith(prefix) ? name.slice(prefix.length) : '';
    if (READ_ONLY_TOOLS.has(tool)) return tool;
  }
  return null;
}
