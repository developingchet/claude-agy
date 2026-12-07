// Starts `node agy.mjs <subcommand> ...` as a child process (shell: false)
// and reads the one JSON envelope it prints. The orchestration commands
// compose the existing subcommands this way instead of calling into them, so
// every delegated turn goes through the same preflight, policy and journal
// as a direct `run`.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { killProcessTree } from '../process-tree.mjs';

export const AGY_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'agy.mjs');
const MAX_CAPTURE_BYTES = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 4 * 60 * 60 * 1000;

/**
 * @typedef {object} ChildResult
 * @property {number|null} code
 * @property {any} json parsed envelope, or null
 * @property {string} stdout
 * @property {string} stderr last part of stderr
 * @property {boolean} timedOut
 * @property {string|null} spawnError
 */

/**
 * @param {string} stdout
 * @returns {any}
 */
export function parseEnvelope(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch {}
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    try { return JSON.parse(line); } catch {}
  }
  return null;
}

/**
 * Run one agy.mjs subcommand and parse its JSON envelope.
 * @param {string} subcommand
 * @param {string[]} args
 * @param {{cwd?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number, onStderr?: (chunk: string) => void}} [opts]
 * @returns {Promise<ChildResult>}
 */
export function runAgySubcommand(subcommand, args, { cwd, env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS, onStderr } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [AGY_SCRIPT, subcommand, ...args, '--compact'], {
      cwd: cwd ?? process.cwd(),
      env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    /** @type {Buffer[]} */
    const out = [];
    let outBytes = 0;
    let errTail = '';
    let timedOut = false;
    let settled = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => { timedOut = true; void killProcessTree(child); }, timeoutMs)
      : null;
    timer?.unref?.();
    child.stdout.on('data', (chunk) => {
      if (outBytes < MAX_CAPTURE_BYTES) { out.push(chunk); outBytes += chunk.length; }
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      onStderr?.(text);
      errTail = `${errTail}${text}`.slice(-16384);
    });
    const finish = (/** @type {number|null} */ code, /** @type {string|null} */ spawnError) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      resolve({ code, json: parseEnvelope(stdout), stdout, stderr: errTail, timedOut, spawnError });
    };
    child.on('error', (err) => finish(null, err?.message || String(err)));
    child.on('close', (code) => finish(code, null));
  });
}

/**
 * Keep the fields of a run envelope a caller needs to reason about a turn.
 * @param {ChildResult} res
 * @param {number} [maxResponseChars]
 */
export function summarizeRun(res, maxResponseChars = 4000) {
  const env = res.json && typeof res.json === 'object' ? res.json : null;
  const response = typeof env?.response === 'string' ? env.response : null;
  return {
    ok: Boolean(env?.ok),
    status: env?.status ?? (res.timedOut ? 'TIMEOUT' : 'AGY_FAILED'),
    exit_code: typeof env?.exit_code === 'number' ? env.exit_code : res.code,
    conversation_id: env?.conversation_id ?? null,
    model: env?.model ?? null,
    response: response && response.length > maxResponseChars
      ? `${response.slice(0, maxResponseChars)}\n...[response truncated]...`
      : response,
    structured_output: env?.structured_output ?? null,
    error: env?.error ?? res.spawnError ?? (env ? null : `run printed no JSON envelope${res.stderr ? `: ${res.stderr.trim().slice(-500)}` : ''}`),
    warnings: Array.isArray(env?.warnings) ? env.warnings : [],
    denied_actions: Array.isArray(env?.denied_actions) ? env.denied_actions : [],
    changed_files: env?.changed_files ?? null,
    ...(env?.budget ? { budget: env.budget } : {}),
  };
}
