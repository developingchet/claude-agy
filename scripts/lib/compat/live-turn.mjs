// The canary's optional live check: one read-only AGY turn on the cheapest
// model, in a throwaway directory, through the wrapper itself. It spends
// quota, so the canary runs it only with --turns.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT } from '../cli.mjs';

export const CANARY_TURN_MODEL = 'gemini-4-hydrogen-low';
const WRAPPER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'agy.mjs');
const PROMPT = 'Reply with exactly: OK\n';
const FIXTURE = 'canary fixture\n';
const TURN_TIMEOUT_S = 90;

/**
 * @typedef {object} TurnResult
 * @property {boolean} ok
 * @property {string} model
 * @property {number} exit_code
 * @property {string | null} status       Wrapper envelope status.
 * @property {boolean} response_matches   The reply was exactly OK.
 * @property {boolean} workspace_unchanged
 * @property {number} duration_ms
 * @property {string | null} error
 */

/**
 * Runs `agy.mjs run --read-only` with a fixed prompt and checks the reply and
 * that the temporary workspace was left alone.
 *
 * @param {{ env?: Record<string, string | undefined>, model?: string }} [opts]
 * @returns {TurnResult}
 */
export function runCanaryTurn(opts = {}) {
  const model = opts.model ?? CANARY_TURN_MODEL;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-canary-'));
  const started = Date.now();
  try {
    const promptFile = path.join(dir, 'prompt.md');
    const fixture = path.join(dir, 'fixture.txt');
    fs.writeFileSync(promptFile, PROMPT, 'utf8');
    fs.writeFileSync(fixture, FIXTURE, 'utf8');
    const res = spawnSync(process.execPath, [
      WRAPPER, 'run', '--read-only', '--model', model, '--no-journal', '--no-git-diff',
      '--cwd', dir, '--prompt-file', promptFile, '--timeout', String(TURN_TIMEOUT_S), '--compact',
    ], {
      env: opts.env ?? process.env,
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
      timeout: (TURN_TIMEOUT_S + 60) * 1000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    /** @type {Record<string, any> | null} */
    let envelope = null;
    try { envelope = JSON.parse(String(res.stdout || '').trim()); } catch {}
    const responseMatches = typeof envelope?.response === 'string' && envelope.response.trim() === 'OK';
    const unchanged = fs.readdirSync(dir).sort().join(',') === 'fixture.txt,prompt.md'
      && fs.readFileSync(fixture, 'utf8') === FIXTURE;
    const exitCode = typeof res.status === 'number' ? res.status : EXIT.TIMEOUT;
    const ok = exitCode === 0 && envelope?.ok === true && responseMatches && unchanged;
    /** @type {string | null} */
    let error = null;
    if (res.error) error = res.error.message;
    else if (!ok) error = envelope?.error ?? (responseMatches ? (unchanged ? 'run failed' : 'the workspace changed') : 'the reply was not exactly OK');
    return {
      ok,
      model,
      exit_code: exitCode,
      status: typeof envelope?.status === 'string' ? envelope.status : null,
      response_matches: responseMatches,
      workspace_unchanged: unchanged,
      duration_ms: Date.now() - started,
      error,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
