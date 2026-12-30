#!/usr/bin/env node
// Runs a Claude Code hook script from an AGY hook invocation: translates the
// AGY stdin payload to the Claude hook contract, runs the original command
// with a scrubbed environment and a timeout, and translates its result back
// to AGY's exit-0 JSON decision. Unmapped tools/parameters and bridge errors
// block (deny) instead of passing anything through.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const BRIDGE_CONFIG_VERSION = 1;
export const CLAUDE_EVENTS = Object.freeze(['SessionStart', 'PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop']);
const AGY_EVENT_FOR_CLAUDE = Object.freeze({
  SessionStart: 'SessionStart',
  PreToolUse: 'PreToolUse',
  PostToolUse: 'PostToolUse',
  UserPromptSubmit: 'PreInvocation',
  Stop: 'Stop',
});
const MAX_STDIN_BYTES = 4 * 1024 * 1024;
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const SCRUB_ENV_KEYS = new Set([
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'GOOGLE_GEMINI_BASE_URL',
  'AGY_ADC_AUTH', 'GOOGLE_GENAI_USE_ENTERPRISE', 'ANTIGRAVITY_PROJECT_ID', 'VERTEX_API_KEY',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
]);
const BRIDGE_LIMIT_REASON = 'hook-bridge: ';

function requireString(value, name) {
  if (typeof value !== 'string') return { ok: false, reason: `unmapped AGY parameter ${name}` };
  return { ok: true, value };
}

/**
 * Map one AGY tool call to the Claude tool name and tool_input fields the
 * Phase 0 probe established. Unknown tools or missing required parameters are
 * refused rather than passed through with raw AGY keys.
 * @param {any} toolCall
 */
export function mapAgyToolCall(toolCall) {
  const name = toolCall && typeof toolCall.name === 'string' ? toolCall.name : '';
  const args = toolCall && toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  if (name === 'run_command') {
    const command = requireString(args.CommandLine, 'run_command.CommandLine');
    if (!command.ok) return command;
    return { ok: true, toolName: 'Bash', toolInput: { command: command.value } };
  }
  if (name === 'read_file') {
    const file = requireString(args.Path, 'read_file.Path');
    if (!file.ok) return file;
    return { ok: true, toolName: 'Read', toolInput: { file_path: file.value } };
  }
  if (name === 'write_file') {
    const file = requireString(args.Path, 'write_file.Path');
    const content = requireString(args.Content, 'write_file.Content');
    if (!file.ok) return file;
    if (!content.ok) return content;
    return { ok: true, toolName: 'Write', toolInput: { file_path: file.value, content: content.value } };
  }
  if (name === 'edit_file') {
    const file = requireString(args.Path, 'edit_file.Path');
    const oldString = requireString(args.Target, 'edit_file.Target');
    const newString = requireString(args.Replacement, 'edit_file.Replacement');
    if (!file.ok) return file;
    if (!oldString.ok) return oldString;
    if (!newString.ok) return newString;
    return {
      ok: true,
      toolName: 'Edit',
      toolInput: { file_path: file.value, old_string: oldString.value, new_string: newString.value },
    };
  }
  return { ok: false, reason: `unmapped AGY tool ${name || '(missing name)'}` };
}

/**
 * Translate one AGY hook payload into the Claude hook stdin payload. Only
 * Claude's fields are produced; raw AGY keys never cross over.
 * @param {any} agyPayload
 * @param {string} claudeEvent
 */
export function translateAgyToClaude(agyPayload, claudeEvent) {
  if (!CLAUDE_EVENTS.includes(claudeEvent)) {
    return { ok: false, reason: `unsupported Claude event ${claudeEvent}` };
  }
  const payload = agyPayload && typeof agyPayload === 'object' && !Array.isArray(agyPayload) ? agyPayload : {};
  const expectedAgyEvent = AGY_EVENT_FOR_CLAUDE[claudeEvent];
  if (payload.hookEventName && payload.hookEventName !== expectedAgyEvent) {
    return { ok: false, reason: `event mismatch: configured ${claudeEvent} expects ${expectedAgyEvent}, got ${String(payload.hookEventName)}` };
  }
  const claude = {
    session_id: typeof payload.conversationId === 'string' ? payload.conversationId : '',
    transcript_path: typeof payload.transcriptPath === 'string' ? payload.transcriptPath : '',
    cwd: typeof payload.cwd === 'string' ? payload.cwd : '',
    hook_event_name: claudeEvent,
  };
  if (claudeEvent === 'PreToolUse' || claudeEvent === 'PostToolUse') {
    const mapped = mapAgyToolCall(payload.toolCall);
    if (!mapped.ok) return mapped;
    claude.tool_name = mapped.toolName;
    claude.tool_input = mapped.toolInput;
    claude.tool_use_id = typeof payload.toolCall?.id === 'string' ? payload.toolCall.id : '';
    if (claudeEvent === 'PostToolUse') {
      claude.tool_response = typeof payload.result === 'string' ? payload.result : '';
      if (typeof payload.error === 'string' && payload.error) claude.error = payload.error;
    }
  } else if (claudeEvent === 'UserPromptSubmit') {
    claude.prompt = typeof payload.lastUserInput === 'string' ? payload.lastUserInput : '';
  } else if (claudeEvent === 'Stop') {
    claude.stop_hook_active = payload.continuationActive === true;
  } else if (claudeEvent === 'SessionStart') {
    claude.source = 'startup';
  }
  return { ok: true, payload: claude };
}

function bridgeDeny(reason) {
  return { decision: 'deny', reason: `${BRIDGE_LIMIT_REASON}${reason}` };
}

function blockPreInvocation(reason, isBridgeError = false) {
  return {
    terminationBehavior: 'terminate',
    injectSteps: [{ errorMessage: { userMessage: `${isBridgeError ? BRIDGE_LIMIT_REASON : ''}${reason}` } }],
  };
}

function errorOutput(claudeEvent, reason) {
  if (claudeEvent === 'PreToolUse') return bridgeDeny(reason);
  if (claudeEvent === 'UserPromptSubmit') return blockPreInvocation(reason, true);
  if (claudeEvent === 'Stop') return { decision: 'continue', reason: `${BRIDGE_LIMIT_REASON}${reason}` };
  return {};
}

export function bridgeFailureMessage(output) {
  if (!output || typeof output !== 'object') return null;
  if (typeof output.reason === 'string' && output.reason.startsWith(BRIDGE_LIMIT_REASON)) {
    return output.reason;
  }
  const steps = Array.isArray(output.injectSteps) ? output.injectSteps : [];
  for (const step of steps) {
    const message = step && step.errorMessage && typeof step.errorMessage.userMessage === 'string'
      ? step.errorMessage.userMessage
      : '';
    if (message.startsWith(BRIDGE_LIMIT_REASON)) return message;
  }
  return null;
}

function outputFromClaudeJson(claudeEvent, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return errorOutput(claudeEvent, 'hook returned non-object JSON');
  }
  const specific = value.hookSpecificOutput && typeof value.hookSpecificOutput === 'object' ? value.hookSpecificOutput : {};
  const reason = typeof specific.permissionDecisionReason === 'string'
    ? specific.permissionDecisionReason
    : (typeof value.reason === 'string' ? value.reason : '');
  if (claudeEvent === 'PreToolUse') {
    if (typeof specific.permissionDecision === 'string') {
      const decision = specific.permissionDecision.toLowerCase();
      if (decision === 'allow') return { ...(reason ? { reason } : {}), decision: 'auto_approve' };
      if (decision === 'deny') return { ...(reason ? { reason } : {}), decision: 'deny' };
      if (decision === 'ask') return { ...(reason ? { reason } : {}), decision: 'ask' };
      return bridgeDeny(`unsupported permissionDecision ${specific.permissionDecision}`);
    }
    if (typeof value.decision === 'string') {
      const legacy = value.decision.toLowerCase();
      if (legacy === 'approve') return { ...(reason ? { reason } : {}), decision: 'auto_approve' };
      if (legacy === 'block') return { ...(reason ? { reason } : {}), decision: 'deny' };
    }
    if (typeof specific.additionalContext === 'string' && specific.additionalContext) {
      return { decision: 'allow', reason: specific.additionalContext };
    }
    return {};
  }
  if (claudeEvent === 'UserPromptSubmit') {
    if (value.decision === 'block' || specific.decision === 'block') {
      return blockPreInvocation(reason || 'prompt blocked by Claude hook');
    }
    const context = typeof specific.additionalContext === 'string' && specific.additionalContext
      ? specific.additionalContext
      : (typeof value.additionalContext === 'string' ? value.additionalContext : '');
    return context ? { injectSteps: [{ systemMessage: { systemMessage: context } }] } : {};
  }
  if (claudeEvent === 'Stop') {
    if (value.decision === 'block' || specific.decision === 'block') {
      return { decision: 'continue', ...(reason ? { reason } : {}) };
    }
    return {};
  }
  if (claudeEvent === 'SessionStart') {
    const context = typeof specific.additionalContext === 'string' && specific.additionalContext
      ? specific.additionalContext
      : (typeof value.additionalContext === 'string' ? value.additionalContext : '');
    return context ? { injectSteps: [{ systemMessage: { systemMessage: context } }] } : {};
  }
  return {};
}

/**
 * Translate one spawned Claude hook result and track whether the bridge itself
 * failed (as distinct from a valid Claude hook decision to block).
 * @param {string} claudeEvent
 * @param {{ status: number | null, stdout?: string, stderr?: string, error?: any }} result
 */
function translateClaudeResultDetailed(claudeEvent, result) {
  if (!result || result.error || result.status === null || result.status === undefined) {
    const detail = result && result.error ? String(result.error.message || result.error.code || result.error) : 'hook did not run';
    return { output: errorOutput(claudeEvent, detail), error: detail };
  }
  if (result.status === 2) {
    const reason = String(result.stderr || result.stdout || 'Claude hook blocked the action').trim().slice(0, 2000);
    if (claudeEvent === 'PreToolUse') return { output: { decision: 'deny', reason }, error: null };
    if (claudeEvent === 'UserPromptSubmit') return { output: blockPreInvocation(reason), error: null };
    if (claudeEvent === 'Stop') return { output: { decision: 'continue', reason }, error: null };
    return { output: {}, error: null };
  }
  if (result.status !== 0) {
    const reason = `hook exited ${result.status}`;
    return { output: errorOutput(claudeEvent, reason), error: reason };
  }
  const text = String(result.stdout || '').trim();
  if (!text) return { output: {}, error: null };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    if (claudeEvent === 'SessionStart' || claudeEvent === 'UserPromptSubmit') {
      return { output: { injectSteps: [{ systemMessage: { systemMessage: text } }] }, error: null };
    }
    const reason = 'hook produced invalid JSON';
    return { output: errorOutput(claudeEvent, reason), error: reason };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    if (claudeEvent === 'SessionStart' || claudeEvent === 'UserPromptSubmit') {
      return { output: { injectSteps: [{ systemMessage: { systemMessage: text } }] }, error: null };
    }
    const reason = 'hook produced invalid JSON';
    return { output: errorOutput(claudeEvent, reason), error: reason };
  }
  const output = outputFromClaudeJson(claudeEvent, parsed);
  const failure = bridgeFailureMessage(output);
  return { output, error: failure ? failure.slice(BRIDGE_LIMIT_REASON.length) || failure : null };
}

/**
 * Translate a spawned Claude hook's result into the AGY hook stdout JSON.
 * @param {string} claudeEvent
 * @param {{ status: number | null, stdout?: string, stderr?: string, error?: any }} result
 */
export function translateClaudeResult(claudeEvent, result) {
  return translateClaudeResultDetailed(claudeEvent, result).output;
}
function scrubbedEnv(cwd) {
  /** @type {Record<string, string | undefined>} */
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (SCRUB_ENV_KEYS.has(key.toUpperCase())) continue;
    env[key] = value;
  }
  if (cwd) env.CLAUDE_PROJECT_DIR = cwd;
  if (typeof process.env.PLUGIN_ROOT === 'string' && process.env.PLUGIN_ROOT && !env.CLAUDE_PLUGIN_ROOT) {
    env.CLAUDE_PLUGIN_ROOT = process.env.PLUGIN_ROOT;
  }
  return env;
}

function shellFor() {
  if (process.platform === 'win32') {
    return { executable: process.env.ComSpec || 'cmd.exe', prefix: ['/d', '/s', '/c'] };
  }
  return { executable: '/bin/sh', prefix: ['-c'] };
}

function clampTimeoutSeconds(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 30;
  return Math.min(Math.max(Math.floor(n), 1), 600);
}

function runCommandWithInput(command, stdinText, { cwd, timeoutMs }) {
  const shell = shellFor();
  const win = process.platform === 'win32';
  // cmd.exe receives the command as one verbatim argument wrapped in quotes;
  // Node's default argument quoting escapes inner quotes for a C runtime,
  // which cmd.exe does not parse.
  const args = win ? [...shell.prefix, `"${command}"`] : [...shell.prefix, command];
  return spawnSync(shell.executable, args, {
    cwd: cwd && fs.existsSync(cwd) ? cwd : process.cwd(),
    env: scrubbedEnv(cwd),
    input: stdinText,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: MAX_STDOUT_BYTES,
    shell: false,
    windowsHide: true,
    windowsVerbatimArguments: win,
  });
}

function validateConfigDoc(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'config must be a JSON object';
  if (value.version !== BRIDGE_CONFIG_VERSION) return `config version must be ${BRIDGE_CONFIG_VERSION}`;
  if (!value.hooks || typeof value.hooks !== 'object' || Array.isArray(value.hooks)) return 'config.hooks must be an object';
  for (const [id, entry] of Object.entries(value.hooks)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return `hook ${id} must be an object`;
    if (!CLAUDE_EVENTS.includes(entry.event)) return `hook ${id} has unsupported event ${String(entry.event)}`;
    if (typeof entry.command !== 'string' || !entry.command.trim()) return `hook ${id} has no command`;
    if (/[\r\n]/.test(entry.command)) return `hook ${id} command must not contain line breaks`;
    if (entry.timeout !== undefined && !Number.isFinite(Number(entry.timeout))) return `hook ${id} has an invalid timeout`;
  }
  return null;
}

export function readBridgeConfig(configPath) {
  let text;
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    return { ok: false, error: `cannot read config: ${err instanceof Error ? err.message : String(err)}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: 'config is not valid JSON' };
  }
  const problem = validateConfigDoc(parsed);
  if (problem) return { ok: false, error: problem };
  return { ok: true, config: parsed };
}

function readStdinBounded() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Handle one AGY hook invocation. Always resolves to stdout JSON intended for
 * exit code 0; errors block instead of passing through.
 */
function handleHookDetailed(stdinText, configPath, id) {
  const read = readBridgeConfig(configPath);
  if (!read.ok) return { output: bridgeDeny(read.error), error: read.error };
  const entry = read.config.hooks[id];
  if (!entry) {
    const reason = `unknown hook id ${String(id)}`;
    return { output: bridgeDeny(reason), error: reason };
  }
  let agyPayload;
  try {
    agyPayload = JSON.parse(stdinText);
  } catch {
    const reason = 'AGY stdin is not valid JSON';
    return { output: errorOutput(entry.event, reason), error: reason };
  }
  if (Buffer.byteLength(stdinText, 'utf8') > MAX_STDIN_BYTES) {
    const reason = 'AGY stdin exceeds bound';
    return { output: errorOutput(entry.event, reason), error: reason };
  }
  const translated = translateAgyToClaude(agyPayload, entry.event);
  if (!translated.ok) return { output: errorOutput(entry.event, translated.reason), error: translated.reason };
  const timeoutSeconds = clampTimeoutSeconds(entry.timeout);
  const cwd = translated.payload.cwd || process.cwd();
  const res = runCommandWithInput(entry.command, JSON.stringify(translated.payload), {
    cwd,
    timeoutMs: timeoutSeconds * 1000,
  });
  if (res.error && /** @type {any} */ (res.error).code === 'ETIMEDOUT') {
    const reason = 'Claude hook timed out';
    return { output: errorOutput(entry.event, reason), error: reason };
  }
  return translateClaudeResultDetailed(entry.event, {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    error: res.error || null,
  });
}

/**
 * Handle one AGY hook invocation. Always resolves to stdout JSON intended for
 * exit code 0; errors block instead of passing through.
 */
export function handleHook(stdinText, configPath, id) {
  return handleHookDetailed(stdinText, configPath, id).output;
}

/** @returns {{ ok: boolean, checks: number, error?: string }} */
export function selfTest() {
  const checks = [
    () => {
      const mapped = mapAgyToolCall({ name: 'run_command', args: { CommandLine: 'echo hi' } });
      return mapped.ok && mapped.toolName === 'Bash' && mapped.toolInput.command === 'echo hi';
    },
    () => {
      const mapped = mapAgyToolCall({ name: 'edit_file', args: { Path: 'a', Target: 'b', Replacement: 'c' } });
      return mapped.ok && mapped.toolName === 'Edit' && mapped.toolInput.old_string === 'b';
    },
    () => mapAgyToolCall({ name: 'unknown_tool', args: {} }).ok === false,
    () => {
      const t = translateAgyToClaude({ hookEventName: 'PreToolUse', conversationId: 'c', cwd: '/w', toolCall: { id: 't1', name: 'read_file', args: { Path: 'x' } } }, 'PreToolUse');
      return t.ok && t.payload.tool_name === 'Read' && t.payload.tool_input.file_path === 'x' && !('workspacePaths' in t.payload);
    },
    () => {
      const out = translateClaudeResult('PreToolUse', { status: 0, stdout: JSON.stringify({ hookSpecificOutput: { permissionDecision: 'allow' } }) });
      return out.decision === 'auto_approve';
    },
    () => translateClaudeResult('PreToolUse', { status: 2, stderr: 'no' }).decision === 'deny',
    () => translateClaudeResult('PreToolUse', { status: 0, stdout: '{bad' }).decision === 'deny',
    () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-bridge-selftest-'));
      try {
        const script = path.join(dir, 'hook.mjs');
        fs.writeFileSync(script, "process.stdout.write(JSON.stringify({decision:'approve'}));\n");
        const res = runCommandWithInput(`"${process.execPath}" "${script}"`, '', {
          cwd: dir,
          timeoutMs: 10000,
        });
        const out = translateClaudeResult('PreToolUse', { status: res.status, stdout: res.stdout, stderr: res.stderr, error: res.error || null });
        return out.decision === 'auto_approve';
      } finally {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      }
    },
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

export function preflight(configPath) {
  const read = readBridgeConfig(configPath);
  if (!read.ok) return { ok: false, hooks: 0, error: read.error };
  const shell = shellFor();
  if (!shell.executable || !fs.existsSync(shell.executable)) {
    return { ok: false, hooks: 0, error: 'hook shell is unavailable' };
  }
  const hooks = Object.values(read.config.hooks).length;
  return {
    ok: true,
    hooks,
    entries: Object.keys(read.config.hooks).sort(),
    spawn: { shell: shell.executable, args: shell.prefix, shell_false: true },
  };
}

function parseArgs(argv) {
  const opts = { mode: 'run', config: null, id: null, json: false, strictFixture: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--self-test') opts.mode = 'self-test';
    else if (arg === '--preflight') opts.mode = 'preflight';
    else if (arg === '--strict-fixture') opts.strictFixture = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--config' && i + 1 < argv.length) { opts.config = argv[++i]; }
    else if (arg === '--id' && i + 1 < argv.length) { opts.id = argv[++i]; }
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
    const result = opts.config ? preflight(opts.config) : { ok: false, hooks: 0, error: 'missing --config' };
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.ok ? 0 : 1;
  } else {
    const stdin = readStdinBounded();
    if (!opts.config || !opts.id) {
      process.stdout.write(`${JSON.stringify(bridgeDeny('missing --config or --id'))}\n`);
      process.exitCode = opts.strictFixture ? 1 : 0;
    } else {
      const result = handleHookDetailed(stdin, opts.config, opts.id);
      process.stdout.write(`${JSON.stringify(result.output)}\n`);
      process.exitCode = opts.strictFixture && result.error ? 1 : 0;
    }
  }
}
