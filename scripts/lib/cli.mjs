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
// The wrapper delegates only to the Antigravity CLI; every subcommand refuses
// --provider rather than ignoring it.
export const PROVIDER_FLAG_ERROR = '--provider is not supported: this plugin delegates only to AGY. Hint: Drop --provider.';
export const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
// Every C0 control but tab, DEL, the C1 controls, and the Unicode line and
// paragraph separators.
const STDERR_CONTROL_RE = /[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029]/g;

/**
 * Text for one stderr line: line breaks, escape sequences and other control
 * characters are written as escapes. A reader of the wrapper's stderr (the
 * run pane) takes any line that starts with `AGY_PROGRESS:` as an event, so
 * an error message that quotes an argument or file must not start a line.
 * @param {unknown} value
 * @returns {string}
 */
export function escapeControlChars(value) {
  return String(value).replace(STDERR_CONTROL_RE, (ch) => {
    if (ch === '\n') return '\\n';
    if (ch === '\r') return '\\r';
    return `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
  });
}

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

/**
 * Refuses `--provider` and `--provider=<id>` in a subcommand's arguments.
 * @param {readonly string[]} args
 */
export function assertNoProviderFlag(args) {
  if (args.some((tok) => tok === '--provider' || tok.startsWith('--provider='))) fail(PROVIDER_FLAG_ERROR);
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
