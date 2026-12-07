import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonSafe } from './util.mjs';

export const EXIT = Object.freeze({
  SUCCESS: 0, USAGE_ERROR: 1, AGY_FAILED: 2, EMPTY_RESPONSE: 3,
  QUOTA_EXHAUSTED: 10, AUTH_REQUIRED: 11, TIMEOUT: 12, AGY_MISSING: 13,
  MODEL_UNAVAILABLE: 14, PERMISSION_DENIED: 15, CLI_FLAG_ERROR: 16,
  AUTO_UNAVAILABLE: 17, BUDGET_EXCEEDED: 18, CANCELED: 130,
});

export const DOCTOR_HINT = 'Run /agy-doctor in Claude Code, or node <plugin-root>/scripts/agy.mjs doctor.';
export const QUOTA_HINT = 'Run /agy-quota in Claude Code, or node <plugin-root>/scripts/agy.mjs quota.';
export const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

// `details` holds extra envelope fields (for example the budget of a run
// refused before launch) that the entry point merges into the error envelope.
export class CliError extends Error {
  /**
   * @param {string} message
   * @param {number} [exitCode]
   * @param {string} [status]
   * @param {Record<string, unknown> | null} [details]
   */
  constructor(message, exitCode = EXIT.USAGE_ERROR, status = 'USAGE_ERROR', details = null) {
    super(message);
    this.exitCode = exitCode;
    this.status = status;
    this.details = details && typeof details === 'object' ? details : null;
  }
}

/** @type {(msg: string, code?: number, status?: string) => never} */
export const fail = (msg, code = EXIT.USAGE_ERROR, status = 'USAGE_ERROR') => { throw new CliError(msg, code, status); };
export const emitJson = (obj, pretty = false) => {
  process.stdout.write(`${pretty ? JSON.stringify(obj, null, 2) : JSON.stringify(obj)}\n`);
};

/** @type {{ name: string, version: string } | null} */
let cachedPluginMeta = null;

/** @returns {{ name: string, version: string }} */
export function getPluginMetadata() {
  if (cachedPluginMeta) return cachedPluginMeta;
  const manifestPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.claude-plugin', 'plugin.json');
  const res = readJsonSafe(manifestPath, { requireObject: true });
  const data = res.ok && res.exists && !res.empty ? res.data : {};
  cachedPluginMeta = {
    name: typeof data.name === 'string' && data.name.trim() ? data.name.trim() : 'agy',
    version: typeof data.version === 'string' && data.version.trim() ? data.version.trim() : '0.0.0',
  };
  return cachedPluginMeta;
}

export function stripFormatFlags(rest, defaultPretty = false) {
  let pretty = defaultPretty;
  const args = [];
  for (const tok of rest) {
    if (tok === '--pretty') {
      pretty = true;
    } else if (tok === '--compact') {
      pretty = false;
    } else if (tok.startsWith('--pretty=') || tok.startsWith('--compact=')) {
      fail(`Flag ${tok.split('=')[0]} does not accept a value`);
    } else {
      args.push(tok);
    }
  }
  return { args, pretty };
}

export function readJsonFileSafe(filePath) {
  const res = readJsonSafe(filePath, { requireObject: true });
  return res.ok && res.exists && !res.empty ? res.data : null;
}
