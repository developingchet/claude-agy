import fs from 'node:fs';
import path from 'node:path';

export const MAX_LINE_BYTES = 8 * 1024 * 1024;
export const MAX_STDOUT_BYTES = 64 * 1024 * 1024;
export const MAX_STDERR_HEAD_BYTES = 512 * 1024;
export const MAX_STDERR_TAIL_BYTES = 512 * 1024;

export const AUTO_UNAVAILABLE_PATTERNS = [
  /--mode[\s=]+auto\s+is\s+not\s+available/i,
  /auto\s+mode\s+is\s+not\s+available/i,
  /(?:continues?|continuing|falls?\s+back|falling\s+back|runs?)\s+(?:the\s+CLI\s+)?(?:in|to)\s+(?:the\s+)?default\s+mode/i,
  /agentMode[\s"'=:]+auto[\s\S]{0,80}(?:unavailable|not\s+available|unsupported)/i,
];

export const HOST_SANDBOX_RE = /(?:Access is denied|EACCES|EPERM|EROFS|permission denied|operation not permitted)/i;
export const AGY_STATE_DIR_RE = /(?:\.gemini[\\/]+antigravity-cli|antigravity-cli[\\/])/i;
export const AUTH_RE = /(?:UNAUTHENTICATED|\b(?:http\s*401|status["']?[\s:=]+401|code["']?[\s:=]+401|401\s+unauthorized)\b|Authentication required|not logged in|TOS_BLOCKED|auth(?:entication)?\s+required)/i;
export const AUTH_URL_RE = /https:\/\/[^\s"'<>)\]]+/i;

export const DANGEROUS_WIN_PATH_RE = /^(?:[\\/]{2}|[\\/]\?\?[\\/])/;
export const DANGEROUS_POSIX_PATH_RE = /^(?:\\\\|\\[?]{2}[\\/])/;
export const DOS_DEVICE_RE = /(?:^|[\\/])(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|[\\/]|$|:)/i;

// Delegated runs use the signed-in AGY account. These variables would switch
// AGY to an ambient API key, Application Default Credentials, or Vertex AI
// routing instead. GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION are kept:
// they hold no credential, select nothing without the Vertex or ADC switches
// removed here, and an organization's signed-in account can need the project.
export const SCRUB_ENV_KEYS = Object.freeze([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GOOGLE_GEMINI_BASE_URL',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'AGY_ADC_AUTH',
  'GOOGLE_GENAI_USE_ENTERPRISE',
  'ANTIGRAVITY_PROJECT_ID',
  'VERTEX_API_KEY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
]);

/**
 * Normalize a path for cross-platform key comparison (case-folded on win32).
 */
export function normPath(p, platform = process.platform) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const abs = pathApi.resolve(p);
  const root = pathApi.parse(abs).root;
  const trimmed = abs === root ? root : abs.replace(/[\\/]+$/, '');
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

/**
 * Look up an environment variable regardless of key casing (Windows env behavior).
 */
export function getEnvCaseInsensitive(env, name) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
  const upper = String(name).toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper) return v;
  }
  return undefined;
}

/**
 * Test suites set this to keep the wrapper from reading the host's Claude and
 * Antigravity configuration. AGY_BIN alone must not change runtime behaviour:
 * it is a supported way to point at a custom binary.
 */
export function isTestIsolation(env) {
  const raw = getEnvCaseInsensitive(env, 'CLAUDE_AGY_TEST_ISOLATED');
  return typeof raw === 'string' && raw.trim() === '1';
}

/**
 * Resolve real filesystem path using native realpath when available.
 */
export function realPathSafe(p) {
  return typeof fs.realpathSync.native === 'function'
    ? fs.realpathSync.native(p)
    : fs.realpathSync(p);
}

/**
 * Verify a realpath target stays inside a realpath root directory.
 */
export function isInsideRoot(targetReal, rootReal, platform = process.platform) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const normTarget = normPath(targetReal, platform);
  const normRoot = normPath(rootReal, platform);
  if (normTarget === normRoot) return true;
  const sep = pathApi.sep;
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normTarget.startsWith(prefix);
}

/**
 * Safely read and parse a JSON file, handling BOM and 0-byte/whitespace files.
 * Distinguishes ENOENT (exists: false), empty files (empty: true), I/O errors,
 * JSON parse errors, and non-object JSON (when requireObject is true).
 */
export function readJsonSafe(filePath, { requireObject = false } = {}) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { ok: true, exists: false, empty: false, data: null };
    }
    return {
      ok: false,
      exists: true,
      error: err?.code || 'IO_ERROR',
      message: err?.message || String(err),
    };
  }
  const stripped = raw.replace(/^\uFEFF/, '');
  if (!stripped.trim()) {
    return { ok: true, exists: true, empty: true, data: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(stripped);
  } catch (err) {
    return {
      ok: false,
      exists: true,
      error: 'PARSE_ERROR',
      message: err?.message || String(err),
    };
  }
  if (requireObject && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) {
    return {
      ok: false,
      exists: true,
      error: 'INVALID_TYPE',
      message: 'expected JSON object',
    };
  }
  return { ok: true, exists: true, empty: false, data: parsed };
}

/**
 * Detect UNC/NT-device prefixes and (on win32) reserved DOS device names.
 */
export function isDangerousPath(rawPath, platform = process.platform, { includeDosDevices = true } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) return true;
  if (platform === 'win32') {
    if (DANGEROUS_WIN_PATH_RE.test(rawPath)) return true;
    if (includeDosDevices && DOS_DEVICE_RE.test(rawPath)) return true;
    return false;
  }
  return DANGEROUS_POSIX_PATH_RE.test(rawPath);
}

/**
 * Stack-based parser detecting nested quantifiers (catastrophic ReDoS risk)
 * while ignoring escaped characters, character classes, and group prefix `?`.
 */
export function hasNestedQuantifier(pattern) {
  const stack = [];
  let inClass = false;
  const classifyQuantifierAt = (from) => {
    let i = from;
    while (i < pattern.length && /\s/.test(pattern[i])) i += 1;
    const ch = pattern[i];
    if (ch === '*' || ch === '+') return 'repeating';
    if (ch === '?') return 'optional';
    if (ch === '{' && /^\{\d+(?:,\d*)?\}/.test(pattern.slice(i))) return 'repeating';
    return null;
  };
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\') { i += 1; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === '(') {
      stack.push({ hasQuantifier: false });
      // Skip group prefix `?` in (?:...), (?=...), (?!...), (?<=...), (?<!...), (?<name>...)
      if (pattern[i + 1] === '?') {
        i += 1;
      }
      continue;
    }
    if (ch === ')') {
      const group = stack.pop();
      if (!group) continue;
      const quantKind = classifyQuantifierAt(i + 1);
      if (group.hasQuantifier && quantKind === 'repeating') return true;
      if (stack.length > 0 && (group.hasQuantifier || quantKind !== null)) {
        stack[stack.length - 1].hasQuantifier = true;
      }
      continue;
    }
    if (stack.length > 0) {
      if (ch === '*' || ch === '+' || ch === '?') {
        stack[stack.length - 1].hasQuantifier = true;
      } else if (ch === '{' && /^\{\d+(?:,\d*)?\}/.test(pattern.slice(i))) {
        stack[stack.length - 1].hasQuantifier = true;
      }
    }
  }
  return false;
}
