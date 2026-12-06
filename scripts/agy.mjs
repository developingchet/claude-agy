#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { validateJsonSchema, validateSchemaSupport } from './lib/schema-validate.mjs';
import {
  computeModelsFingerprint,
  extractAvailableModels,
  getCacheDir,
  loadModelsCache,
  parseModelFamilyAlias,
  reconcileModelAndEffort,
  resolveModelAlias,
  saveModelsCache,
} from './lib/models.mjs';
import {
  acquireConversationLock,
  appendRunEntry,
  atomicWriteFile,
  findLastRun,
  listRuns,
  updateRunEntry,
} from './lib/journal.mjs';
import {
  collectGitDiffContext,
  createIsolatedSnapshot,
  redactSecrets,
  wrapWithNonce,
} from './lib/review.mjs';
import { loadClaudePermissions } from './lib/permissions.mjs';
import {
  AGY_STATE_DIR_RE,
  AUTH_RE,
  AUTH_URL_RE,
  AUTO_UNAVAILABLE_PATTERNS,
  DANGEROUS_POSIX_PATH_RE,
  DANGEROUS_WIN_PATH_RE,
  DOS_DEVICE_RE,
  HOST_SANDBOX_RE,
  MAX_LINE_BYTES,
  MAX_STDERR_HEAD_BYTES,
  MAX_STDERR_TAIL_BYTES,
  MAX_STDOUT_BYTES,
  SCRUB_ENV_KEYS,
  getEnvCaseInsensitive,
  isDangerousPath,
  isTestIsolation,
  normPath,
  readJsonSafe,
  realPathSafe,
} from './lib/util.mjs';

export { AUTO_UNAVAILABLE_PATTERNS };

export const EXIT = Object.freeze({
  SUCCESS: 0, USAGE_ERROR: 1, AGY_FAILED: 2, EMPTY_RESPONSE: 3,
  QUOTA_EXHAUSTED: 10, AUTH_REQUIRED: 11, TIMEOUT: 12, AGY_MISSING: 13,
  MODEL_UNAVAILABLE: 14, PERMISSION_DENIED: 15, CLI_FLAG_ERROR: 16,
  AUTO_UNAVAILABLE: 17, CANCELED: 130,
});

export const READ_ONLY_SETTINGS = JSON.stringify({
  agentMode: '',
  allowNonWorkspaceAccess: false,
  toolPermission: 'request-review',
  permissions: { allow: [], ask: ['write_file(*)', 'command(*)'] },
});

export const READ_ONLY_URL_SETTINGS = JSON.stringify({
  agentMode: '',
  allowNonWorkspaceAccess: false,
  toolPermission: 'request-review',
  permissions: { allow: ['read_url(*)'], ask: ['write_file(*)', 'command(*)'] },
});

const SCRUB_SET = new Set(SCRUB_ENV_KEYS);
const EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const TRANSPORT_LEVELS = new Set(['stream-json', 'acp']);
const SYNC_PERMISSIONS_LEVELS = new Set(['off', 'deny-ask', 'all']);
const DIAGNOSTIC_SUBCOMMANDS = new Set(['doctor', 'models', 'quota', 'runs', 'agents']);

const RUN_STATUSES = new Set([
  'SUCCESS', 'RUNNING', 'QUOTA_EXHAUSTED', 'AUTH_REQUIRED', 'TIMEOUT', 'PERMISSION_DENIED',
  'AUTO_UNAVAILABLE', 'CLI_FLAG_ERROR', 'AGY_FAILED', 'MODEL_UNAVAILABLE', 'EMPTY_RESPONSE',
  'SCHEMA_VALIDATION_FAILED', 'EXTERNAL_KILL_OR_OOM', 'AGY_MISSING', 'CANCELED', 'KILLED',
  'ABORTED', 'ORPHANED',
]);

const DOCTOR_HINT = 'Run /agy-doctor in Claude Code, or node <plugin-root>/scripts/agy.mjs doctor.';
const QUOTA_HINT = 'Run /agy-quota in Claude Code, or node <plugin-root>/scripts/agy.mjs quota.';
const ALL_SUBCOMMANDS = ['run', 'models', 'agents', 'conversations', 'quota', 'runs', 'doctor', 'kill-pid', 'kill-pids'];
const PLUGIN_CONFIG_DEFAULTS = Object.freeze({
  default_model: '',
  default_effort: '',
  default_transport: 'stream-json',
  timeout: '',
  stall_timeout: '900',
  digest_warn_chars: String(12000),
  default_redact: false,
  default_journal: true,
  default_agent: '',
  sync_claude_permissions: 'off',
});
const PLUGIN_CONFIG_ENV_MAP = Object.freeze([
  ['default_model', 'CLAUDE_PLUGIN_OPTION_DEFAULT_MODEL'],
  ['default_effort', 'CLAUDE_PLUGIN_OPTION_DEFAULT_EFFORT'],
  ['default_transport', 'CLAUDE_PLUGIN_OPTION_DEFAULT_TRANSPORT'],
  ['timeout', 'CLAUDE_PLUGIN_OPTION_TIMEOUT'],
  ['stall_timeout', 'CLAUDE_PLUGIN_OPTION_STALL_TIMEOUT'],
  ['digest_warn_chars', 'CLAUDE_PLUGIN_OPTION_DIGEST_WARN_CHARS'],
  ['default_redact', 'CLAUDE_PLUGIN_OPTION_DEFAULT_REDACT'],
  ['default_journal', 'CLAUDE_PLUGIN_OPTION_DEFAULT_JOURNAL'],
  ['default_agent', 'CLAUDE_PLUGIN_OPTION_DEFAULT_AGENT'],
  ['sync_claude_permissions', 'CLAUDE_PLUGIN_OPTION_SYNC_CLAUDE_PERMISSIONS'],
]);
const FORBIDDEN_PLUGIN_CONFIG_KEYS = new Set([
  'skip_permissions',
  'dangerously_skip_permissions',
  'yolo',
  'mode',
  'settings',
]);
// A cloned repository's .claude/settings*.json may not loosen enforcement.
// These options decide which permission rules reach AGY and which transport
// can enforce them, so only user settings and CLAUDE_PLUGIN_OPTION_* set them.
const PROJECT_IGNORED_PLUGIN_CONFIG_KEYS = new Set(['sync_claude_permissions', 'default_transport']);
// Project settings may switch these on (more redaction, a fuller run record)
// but not off.
const PROJECT_ENABLE_ONLY_PLUGIN_CONFIG_KEYS = new Set(['default_redact', 'default_journal']);
const FORBIDDEN_PLUGIN_CONFIG_ENV_KEYS = Object.freeze([
  'CLAUDE_PLUGIN_OPTION_SKIP_PERMISSIONS',
  'CLAUDE_PLUGIN_OPTION_DANGEROUSLY_SKIP_PERMISSIONS',
  'CLAUDE_PLUGIN_OPTION_YOLO',
  'CLAUDE_PLUGIN_OPTION_MODE',
  'CLAUDE_PLUGIN_OPTION_SETTINGS',
]);
const REQUIRED_HELP_FLAGS = [
  '--mode', '--input-format', '--output-format', '--settings',
  '--print-timeout', '--add-dir', '--disable-slash-commands',
];
const MAX_HASH_BYTES = 10 * 1024 * 1024;
const MAX_TIMEOUT_SECONDS = 86400;
const DEFAULT_DIFF_PROMPT = 'Review the attached repository diff for bugs, edge cases, and regressions.';
const DEFAULT_DIGEST_WARN_CHARS = 12000;
const MAX_PROGRESS_BYTES = 8 * 1024;
const DEFAULT_PROGRESS_HEARTBEAT_MS = 30_000;
const DEFAULT_STREAM_PROGRESS_HEARTBEAT_MS = 15_000;
const MAX_STREAM_PREVIEW_CHARS = 160;
const CANCEL_POLL_INTERVAL_MS = 250;
const DIFF_BASE_REF_RE = /^[A-Za-z0-9._/@~^-]+$/;
const LIVE_AUTH_REQUIRED_RE = /Authentication required/i;
const QUOTA_RE = /(?:RESOURCE_EXHAUSTED|\b(?:http\s*429|status["']?[\s:=]+429|code["']?[\s:=]+429|429\s+too\s+many)\b|prepaid balance|spend cap|quota exceeded|(?:weekly|5-hour|daily|hourly)\s+limit\s+(?:reached|exhausted|exceeded)|you(?:'ve| have)\s+(?:hit|reached)\s+your|credits?\s+(?:exhausted|depleted|used up))/i;
// ACP and stream-json can report exhaustion as an ordinary assistant message
// instead of an error event. Only short messages qualify, so a review that
// quotes the phrase is not misclassified.
const QUOTA_RESPONSE_RE = /(?:individual\s+)?quota\s+(?:reached|exceeded|exhausted)|upgrade your subscription|resets?\s+in\s+\d+\s*h/i;
const MODEL_UNAVAILABLE_RE = /(?:model[^\n]*not found|model[^\n]*unavailable|Available models:)/i;
const CLI_FLAG_ERROR_RE = /(?:Usage of agy|flag provided but not defined|unknown flag|invalid value\b[^\n]*\bfor flag)/i;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

const SYS_ROOT = process.env.SystemRoot || 'C:\\Windows';
const TASKKILL_EXE = path.join(SYS_ROOT, 'System32', 'taskkill.exe');
const TASKLIST_EXE = path.join(SYS_ROOT, 'System32', 'tasklist.exe');
const POWERSHELL_EXE = path.join(SYS_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const TOOLHELP_PS_SCRIPT = [
  'Add-Type -TypeDefinition @"',
  'using System;',
  'using System.Runtime.InteropServices;',
  'public static class AgyTh32 {',
  '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
  '  public struct PROCESSENTRY32 {',
  '    public uint dwSize; public uint cntUsage; public uint th32ProcessID; public IntPtr th32DefaultHeapID;',
  '    public uint th32ModuleID; public uint cntThreads; public uint th32ParentProcessID; public int pcPriClassBase;',
  '    public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;',
  '  }',
  '  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr CreateToolhelp32Snapshot(uint f, uint id);',
  '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool Process32First(IntPtr h, ref PROCESSENTRY32 pe);',
  '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool Process32Next(IntPtr h, ref PROCESSENTRY32 pe);',
  '  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);',
  '}',
  '"@',
  '$h = [AgyTh32]::CreateToolhelp32Snapshot(2, 0)',
  'if ($h -eq [IntPtr](-1)) { exit 1 }',
  'try {',
  '  $pe = New-Object AgyTh32+PROCESSENTRY32',
  '  $pe.dwSize = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf($pe)',
  '  if ([AgyTh32]::Process32First($h, [ref]$pe)) {',
  '    do { [Console]::WriteLine("{0},{1},{2}", $pe.th32ProcessID, $pe.th32ParentProcessID, $pe.szExeFile) } while ([AgyTh32]::Process32Next($h, [ref]$pe))',
  '  }',
  '} finally { [void][AgyTh32]::CloseHandle($h) }',
].join('\n');
const TOOLHELP_ENCODED = Buffer.from(TOOLHELP_PS_SCRIPT, 'utf16le').toString('base64');

class CliError extends Error {
  constructor(message, exitCode = EXIT.USAGE_ERROR, status = 'USAGE_ERROR') {
    super(message);
    this.exitCode = exitCode;
    this.status = status;
  }
}

const fail = (msg, code = EXIT.USAGE_ERROR, status = 'USAGE_ERROR') => { throw new CliError(msg, code, status); };
const emitJson = (obj, pretty = false) => {
  process.stdout.write(`${pretty ? JSON.stringify(obj, null, 2) : JSON.stringify(obj)}\n`);
};

let cachedPluginMeta = null;
function getPluginMetadata() {
  if (cachedPluginMeta) return cachedPluginMeta;
  const manifestPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.claude-plugin', 'plugin.json');
  const res = readJsonSafe(manifestPath, { requireObject: true });
  const data = res.ok && res.exists && !res.empty ? res.data : {};
  cachedPluginMeta = {
    name: typeof data.name === 'string' && data.name.trim() ? data.name.trim() : 'agy',
    version: typeof data.version === 'string' && data.version.trim() ? data.version.trim() : '0.0.0',
  };
  return cachedPluginMeta;
}

function isFileSafe(p, statFn = fs.statSync) {
  try { return statFn(p).isFile(); } catch { return false; }
}

function isExecutableFile(p, platform = process.platform, statFn = fs.statSync, accessFn = fs.accessSync) {
  if (!isFileSafe(p, statFn)) return false;
  if (platform !== 'win32') {
    try { accessFn(p, fs.constants.X_OK); } catch { return false; }
  }
  return true;
}

function filterEnv(env, dropPredicate) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (!dropPredicate(k.toUpperCase()) && v !== undefined) out[k] = v;
  }
  return out;
}

export function getWslInfo(opts = {}) {
  const env = opts.env ?? process.env;
  const allowTestOverrides = isTestIsolation(env);
  const platform = opts.platform ?? (allowTestOverrides ? env.AGY_TEST_PLATFORM : undefined) ?? process.platform;
  if (platform !== 'linux') return { isWsl: false, wslVersion: null };
  const release = opts.release ?? (allowTestOverrides ? env.AGY_TEST_OS_RELEASE : undefined) ?? os.release();
  let procVersion = opts.procVersion;
  if (procVersion === undefined && allowTestOverrides && env.AGY_TEST_PROC_VERSION !== undefined) {
    procVersion = env.AGY_TEST_PROC_VERSION;
  }
  if (
    procVersion === undefined
    && opts.release === undefined
    && !(allowTestOverrides && env.AGY_TEST_OS_RELEASE !== undefined)
    && process.platform === 'linux'
  ) {
    try { procVersion = fs.readFileSync('/proc/version', 'utf8'); } catch { procVersion = ''; }
  }
  const relStr = String(release || '');
  const pvStr = String(procVersion || '');
  const hasDistro = Boolean(env?.WSL_DISTRO_NAME);
  const hasInterop = Boolean(env?.WSL_INTEROP);
  const hasMicrosoft = /microsoft/i.test(relStr) || /microsoft/i.test(pvStr);
  const wsl = hasDistro || hasInterop || hasMicrosoft;
  if (!wsl) return { isWsl: false, wslVersion: null };
  const hasWsl2Marker = hasInterop || /WSL2|microsoft-standard/i.test(relStr) || /WSL2|microsoft-standard/i.test(pvStr);
  const isWsl1 = !hasWsl2Marker && hasMicrosoft;
  return { isWsl: true, wslVersion: isWsl1 ? 1 : 2 };
}

export function isWsl(opts = {}) {
  return getWslInfo(opts).isWsl;
}

export function isWslWindowsMount(dirPath) {
  return /^\/mnt\/[a-z](?:\/|$)/i.test(String(dirPath || '').replace(/\\/g, '/'));
}

export function detectAmbientEnvVars(env = process.env) {
  return Object.keys(env).filter((k) => SCRUB_SET.has(k.toUpperCase()) && typeof env[k] === 'string' && env[k] !== '');
}

export function buildCleanEnv(env = process.env) {
  const clean = filterEnv(env, (upper) => SCRUB_SET.has(upper));
  clean.MSYS2_ARG_CONV_EXCL = '*';
  clean.NO_COLOR = '1';
  return clean;
}

export function broadPathKind(p, homeDir = os.homedir(), platform = process.platform) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const abs = pathApi.resolve(p);
  const normAbs = normPath(abs, platform);
  const normRoot = normPath(pathApi.parse(abs).root, platform);
  if (normAbs === normRoot) return 'filesystem root';
  if (homeDir) {
    const normHome = normPath(homeDir, platform);
    if (normAbs === normHome) return 'home directory';
    const sep = platform === 'win32' ? '\\' : '/';
    const prefix = normAbs.endsWith(sep) ? normAbs : `${normAbs}${sep}`;
    if (normHome.startsWith(prefix)) return 'home directory ancestor';
  }
  return null;
}

function assertPathSafe(p, label, platform, errorVerb = 'path') {
  const dangerousRe = platform === 'win32' ? DANGEROUS_WIN_PATH_RE : DANGEROUS_POSIX_PATH_RE;
  if (dangerousRe.test(p)) {
    fail(`Rejected unsafe UNC/device/NT-object ${errorVerb} for ${label}: ${p}`);
  }
  if (platform === 'win32' && DOS_DEVICE_RE.test(p)) {
    fail(`Rejected reserved Windows DOS device name for ${label}: ${p}`);
  }
}

export function validateFilePath(rawPath, label = 'file', opts = {}) {
  const platform = opts.platform ?? process.platform;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    fail(`Invalid ${label} path`);
  }
  assertPathSafe(rawPath, label, platform, 'path');
  const abs = pathApi.resolve(rawPath);
  assertPathSafe(abs, label, platform, 'resolved path');
  return abs;
}

export function validateDirectoryPath(rawPath, label = '--cwd', opts = {}) {
  const platform = opts.platform ?? process.platform;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const homeDir = opts.homeDir ?? os.homedir();
  const statFn = opts.statSync ?? fs.statSync;
  const realpathFn = opts.realpathSync ?? realPathSafe;

  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) fail(`Invalid ${label} path`);
  assertPathSafe(rawPath, label, platform, 'path');
  const abs = pathApi.resolve(rawPath);
  assertPathSafe(abs, label, platform, 'resolved path');
  const broad = broadPathKind(abs, homeDir, platform);
  if (broad) {
    fail(`Rejected broad ${broad} grant for ${label}: ${abs}. Hint: Pass a specific project subdirectory instead of the ${broad}.`);
  }

  let stat;
  try { stat = statFn(abs); } catch { fail(`Directory does not exist for ${label}: ${abs}`); }
  if (!stat.isDirectory()) fail(`Path is not a directory for ${label}: ${abs}`);

  let real;
  try { real = realpathFn(abs); }
  catch (err) { fail(`Failed to resolve real path for ${label}: ${err.message}`); }

  if (isDangerousPath(real, platform, { includeDosDevices: false })) {
    fail(`Rejected symlink/junction to unsafe path for ${label}: ${abs}`);
  }
  if (platform === 'win32' && DOS_DEVICE_RE.test(real)) {
    fail(`Rejected symlink/junction to DOS device for ${label}: ${abs}`);
  }

  let realHome = homeDir;
  if (homeDir) {
    try { realHome = realpathFn(homeDir); } catch { realHome = homeDir; }
  }
  const realBroad = broadPathKind(real, realHome, platform);
  if (realBroad) {
    fail(`Rejected symlink/junction to ${realBroad} for ${label}: ${abs}. Hint: Pass a specific project subdirectory instead of the ${realBroad}.`);
  }
  return abs;
}

export function normalizeTimeout(raw) {
  if (typeof raw !== 'string' || !raw.trim()) fail('Invalid --timeout value');
  const val = raw.trim();
  let seconds;
  let goDuration;
  if (/^\d+$/.test(val)) {
    seconds = Number(val);
    goDuration = `${val}s`;
  } else {
    const m = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/.exec(val);
    if (!m || (!m[1] && !m[2] && !m[3] && !m[4])) fail(`Invalid --timeout duration: ${val}`);
    seconds = Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0) + Number(m[4] || 0) / 1000;
    goDuration = val;
  }
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_TIMEOUT_SECONDS) {
    fail(`Invalid --timeout duration: ${val} (must be > 0 and <= ${MAX_TIMEOUT_SECONDS}s)`);
  }
  const grace = Math.min(120, Math.max(35, seconds / 4));
  return { goDuration, seconds, outerWallMs: Math.ceil((seconds + grace) * 1000) };
}

export function loadAndValidateJsonSchema(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) fail('Invalid --json-schema value');
  let text = raw.trim();
  if (!text.startsWith('{')) {
    const absSchema = validateFilePath(text, '--json-schema');
    try { text = fs.readFileSync(absSchema, 'utf8').replace(/^\uFEFF/, ''); }
    catch (err) { fail(`Failed to read --json-schema file: ${err.message}`); }
    if (text.includes('\0')) fail('--json-schema file contains NUL byte');
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch (err) { fail(`Invalid JSON in --json-schema: ${err.message}`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.type !== 'object') {
    fail('--json-schema root must be a JSON object with "type": "object"');
  }
  const support = validateSchemaSupport(parsed);
  if (!support.valid) {
    fail(`Unsupported --json-schema construct(s): ${support.errors.join('; ')}`);
  }
  return JSON.stringify(parsed);
}

export function parseSemver(text) {
  const m = /(?<![.\d])(\d+)\.(\d+)\.(\d+)(?![.\d])/.exec(String(text || ''));
  return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), raw: m[0] } : null;
}

function parseVersionFromResult(verRes) {
  const fromOut = parseSemver(verRes.stdout || '');
  if (fromOut) return fromOut;
  return parseSemver(verRes.stderr || '');
}

export function compareSemver(a, b) {
  return (a.major - b.major) || (a.minor - b.minor) || (a.patch - b.patch);
}

export function evaluateAutoSupport(versionText, opts = {}) {
  const env = opts.env ?? process.env;
  const allowTestOverrides = isTestIsolation(env);
  const platform = opts.platform ?? (allowTestOverrides ? env.AGY_TEST_PLATFORM : undefined) ?? process.platform;
  const release = opts.release ?? (allowTestOverrides ? env.AGY_TEST_OS_RELEASE : undefined) ?? os.release();
  const wslInfo = getWslInfo({ ...opts, env, platform, release });
  const wsl = wslInfo.isWsl;
  const ver = typeof versionText === 'object' && versionText ? versionText : parseSemver(versionText);
  if (!ver) {
    return {
      supported: false, platform, release, is_wsl: wsl, wsl_version: wslInfo.wslVersion, version: null,
      reason: `Unable to parse agy version from: ${String(versionText || '').trim()}. Hint: ${DOCTOR_HINT}`,
    };
  }
  if (platform === 'win32') {
    const build = Number(String(release).split('.')[2]);
    if (compareSemver(ver, { major: 1, minor: 4, patch: 4 }) < 0) {
      return {
        supported: false, platform, release, build, is_wsl: false, wsl_version: null, version: ver.raw,
        reason: `Auto mode on Windows requires agy >= 1.4.4 (found ${ver.raw}). Hint: Upgrade agy or run with --read-only.`,
      };
    }
    if (!Number.isFinite(build) || build < 26100) {
      return {
        supported: false, platform, release, build, is_wsl: false, wsl_version: null, version: ver.raw,
        reason: `Auto mode on Windows requires OS build >= 26100 (found ${release}). Hint: Upgrade to Windows 11 24H2+ or run with --read-only.`,
      };
    }
    return {
      supported: true, platform, release, build, is_wsl: false, wsl_version: null, version: ver.raw,
      note: 'Windows build >= 26100 verified via os.release(); cannot independently verify the August 2026 UBR patch level.',
    };
  }
  if (platform === 'darwin' || platform === 'linux') {
    if (compareSemver(ver, { major: 1, minor: 3, patch: 5 }) < 0) {
      return {
        supported: false, platform, release, is_wsl: wsl, wsl_version: wslInfo.wslVersion, version: ver.raw,
        reason: `Auto mode on ${platform} requires agy >= 1.3.5 (found ${ver.raw}). Hint: Upgrade agy or run with --read-only.`,
      };
    }
    if (platform === 'linux') {
      if (wslInfo.wslVersion === 1) {
        return {
          supported: false, platform, release, is_wsl: true, wsl_version: 1, version: ver.raw,
          reason: 'Auto mode is not supported on WSL1 because WSL1 lacks unprivileged Linux user namespaces. Hint: Upgrade your distro to WSL2 ("wsl --set-version <distro> 2") or run with --read-only.',
        };
      }
      return {
        supported: true, platform, release, is_wsl: wsl, wsl_version: wslInfo.wslVersion, version: ver.raw,
        note: wsl
          ? 'Linux/WSL Auto mode requires unprivileged user namespaces (WSL2 supports this unless restricted; WSL1 does not). Pre-step stderr kill-switch handles runtime fallback fail-closed.'
          : 'Linux Auto mode requires unprivileged user namespaces; pre-step stderr kill-switch handles runtime fallback fail-closed.',
      };
    }
    return { supported: true, platform, release, is_wsl: false, wsl_version: null, version: ver.raw };
  }
  return {
    supported: false, platform, release, is_wsl: wsl, wsl_version: wslInfo.wslVersion, version: ver.raw,
    reason: `Auto mode is not supported on platform ${platform}. Hint: Run with --read-only on supported platforms.`,
  };
}

export function resolveAgyBinary(opts = {}) {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const release = opts.release ?? os.release();
  const homeDir = opts.homeDir ?? os.homedir();
  const statFn = opts.statSync ?? fs.statSync;
  const accessFn = opts.accessSync ?? fs.accessSync;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const delim = platform === 'win32' ? ';' : ':';

  if (env.AGY_BIN !== undefined && env.AGY_BIN !== '') {
    // Resolve once, absolutely: the binary is validated here but spawned with
    // a different working directory, where a relative path would name another
    // file.
    const agyBin = pathApi.resolve(String(env.AGY_BIN).trim());
    validateFilePath(agyBin, 'AGY_BIN', { platform });
    if (/\.(?:cmd|bat)$/i.test(agyBin)) {
      fail(`AGY_BIN cannot be a .cmd/.bat wrapper (${agyBin}). Hint: Point AGY_BIN directly to the native agy executable.`, EXIT.AGY_MISSING, 'AGY_MISSING');
    }
    if (!isFileSafe(agyBin, statFn)) {
      fail(`AGY_BIN does not exist or is not a file: ${agyBin}. Hint: Set AGY_BIN to a valid agy executable or unset it to search PATH.`, EXIT.AGY_MISSING, 'AGY_MISSING');
    }
    if (/\.(?:m?js|cjs)$/i.test(agyBin)) {
      return { command: process.execPath, prefixArgs: [agyBin], displayPath: agyBin };
    }
    return { command: agyBin, prefixArgs: [], displayPath: agyBin };
  }

  const pathEntry = env.PATH ?? env.Path ?? Object.entries(env).find(([k]) => k.toUpperCase() === 'PATH')?.[1] ?? '';
  const pathDirs = [];
  for (const rawEntry of String(pathEntry).split(delim)) {
    const dir = rawEntry.trim().replace(/^"(.*)"$/, '$1');
    if (!dir || dir === '.' || dir.includes('\0')) continue;
    if (isDangerousPath(dir, platform)) continue;
    if (platform === 'win32') {
      if (!/^[A-Za-z]:[\\/]/.test(dir)) continue;
    } else if (!pathApi.isAbsolute(dir)) {
      continue;
    }
    pathDirs.push(dir);
  }

  if (platform === 'win32') {
    const candidates = [
      env.LOCALAPPDATA && pathApi.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'),
      env.USERPROFILE && pathApi.join(env.USERPROFILE, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
    ].filter((c) => c && !isDangerousPath(c, platform));
    for (const c of candidates) {
      if (isFileSafe(c, statFn)) return { command: c, prefixArgs: [], displayPath: c };
    }
    let foundShim = null;
    for (const dir of pathDirs) {
      const exe = pathApi.join(dir, 'agy.exe');
      if (isFileSafe(exe, statFn)) return { command: exe, prefixArgs: [], displayPath: exe };
      if (!foundShim) {
        for (const ext of ['agy.cmd', 'agy.bat']) {
          const shim = pathApi.join(dir, ext);
          if (isFileSafe(shim, statFn)) { foundShim = shim; break; }
        }
      }
    }
    if (foundShim) {
      fail(`Found only .cmd/.bat shim for agy (${foundShim}); .cmd/.bat shims are refused for security. Hint: Point PATH or AGY_BIN directly to the native agy.exe executable.`, EXIT.AGY_MISSING, 'AGY_MISSING');
    }
  } else {
    const wsl = isWsl({ platform, release, env });
    let wslInteropExe = null;
    const mountedDirs = [];
    for (const dir of pathDirs) {
      if (wsl && isWslWindowsMount(dir)) {
        mountedDirs.push(dir);
        continue;
      }
      const bin = pathApi.join(dir, 'agy');
      if (isExecutableFile(bin, platform, statFn, accessFn)) {
        return { command: bin, prefixArgs: [], displayPath: bin };
      }
    }
    const posixCandidates = [
      pathApi.join(homeDir, '.local', 'bin', 'agy'),
      '/usr/local/bin/agy',
      '/opt/antigravity/bin/agy',
    ];
    for (const c of posixCandidates) {
      if (isExecutableFile(c, platform, statFn, accessFn)) {
        return { command: c, prefixArgs: [], displayPath: c };
      }
    }
    // Windows-mount PATH entries only identify interop binaries; an extensionless
    // agy there is usually a Windows npm/pnpm shim, not a native Linux install.
    for (const dir of mountedDirs) {
      const winExe = pathApi.join(dir, 'agy.exe');
      if (isFileSafe(winExe, statFn)) { wslInteropExe = winExe; break; }
    }
    if (wsl && wslInteropExe) {
      fail(
        `Native Linux agy binary not found in WSL (found Windows interop binary at ${wslInteropExe}). Install native Linux agy inside WSL instead of invoking Windows agy.exe across interop.`,
        EXIT.AGY_MISSING,
        'AGY_MISSING',
      );
    }
  }
  fail(`Antigravity CLI (agy) binary not found. Hint: Install agy and ensure it is on PATH (or set AGY_BIN). ${DOCTOR_HINT}`, EXIT.AGY_MISSING, 'AGY_MISSING');
}

function runQuickSync(resolved, args, env, timeoutMs = 10000) {
  return spawnSync(resolved.command, [...resolved.prefixArgs, ...args], {
    env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8', timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024,
  });
}

function readCapabilityCache(cacheFile, fingerprint, ttlMs = 60 * 60 * 1000) {
  if (!cacheFile) return null;
  const res = readJsonSafe(cacheFile, { requireObject: true });
  if (!res.ok || !res.exists || res.empty) return null;
  const parsed = res.data;
  if (parsed.fingerprint !== fingerprint) return null;
  const savedAt = Number(parsed.savedAt);
  if (!Number.isFinite(savedAt) || Date.now() - savedAt > ttlMs) return null;
  return parsed.data && typeof parsed.data === 'object' ? parsed.data : null;
}

function writeCapabilityCache(cacheFile, fingerprint, data) {
  if (!cacheFile) return;
  try {
    atomicWriteFile(cacheFile, `${JSON.stringify({ fingerprint, savedAt: Date.now(), data }, null, 2)}\n`, { mode: 0o600 });
  } catch {}
}

export function probeCliCapabilities(resolved, cleanEnv, timeoutMs = 10000) {
  const helpRes = runQuickSync(resolved, ['--help'], cleanEnv, timeoutMs);
  const helpText = `${helpRes.stdout || ''}\n${helpRes.stderr || ''}`;
  return {
    help_ok: helpRes.status === 0,
    has_settings: hasHelpFlagToken(helpText, '--settings'),
    missing_required: REQUIRED_HELP_FLAGS.filter((flag) => !hasHelpFlagToken(helpText, flag)),
  };
}

function loadCliCapabilities(resolved, cleanEnv, cacheDir, homeDir) {
  if (process.env.CLAUDE_AGY_SKIP_CAPABILITY_PROBE === '1') return null;
  const fingerprint = computeModelsFingerprint({ agyBinPath: resolved.displayPath, homeDir });
  const cacheFile = cacheDir ? path.join(cacheDir, 'cli-capabilities.json') : null;
  const cached = readCapabilityCache(cacheFile, fingerprint);
  if (cached && cached.help_ok !== false) return cached;
  const probed = probeCliCapabilities(resolved, cleanEnv);
  // A failed --help can be transient (locked binary, startup timeout); retry
  // it next time instead of caching the failure for an hour.
  if (probed.help_ok) writeCapabilityCache(cacheFile, fingerprint, probed);
  return probed;
}

function loadAutoAvailability(resolved, cleanEnv, cacheDir, homeDir) {
  if (process.env.CLAUDE_AGY_SKIP_AUTO_PROBE === '1') return null;
  const fingerprint = computeModelsFingerprint({ agyBinPath: resolved.displayPath, homeDir });
  const cacheFile = cacheDir ? path.join(cacheDir, 'auto-probe.json') : null;
  const cached = readCapabilityCache(cacheFile, fingerprint, 60 * 60 * 1000);
  if (cached) return cached;
  const cfgRes = runQuickSync(resolved, ['-p', '/config', '--output-format', 'json'], cleanEnv, 15000);
  if (cfgRes.error || cfgRes.status !== 0) return null;
  let parsed = null;
  try {
    parsed = cfgRes.stdout?.trim() ? JSON.parse(cfgRes.stdout.trim()) : null;
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const status = extractConfigAutoStatus(parsed);
  const data = {
    auto_available: status.auto_available,
    auto_reason: status.auto_reason,
    agent_mode: status.agent_mode,
  };
  writeCapabilityCache(cacheFile, fingerprint, data);
  return data;
}

export function readAgyVersion(resolved, cleanEnv, timeoutMs = 10000) {
  const verRes = runQuickSync(resolved, ['--version'], cleanEnv, timeoutMs);
  const version = parseVersionFromResult(verRes);
  if (version) return { version, verRes, viaHelp: false };
  const helpRes = runQuickSync(resolved, ['--help'], cleanEnv, timeoutMs);
  const helpVersion = parseSemver(`${helpRes.stdout || ''}\n${helpRes.stderr || ''}`);
  return { version: helpVersion, verRes, viaHelp: Boolean(helpVersion) };
}

function getEffectiveHomeDir(env = process.env) {
  const override = typeof env?.CLAUDE_AGY_HOME === 'string' ? env.CLAUDE_AGY_HOME.trim() : '';
  return override ? validateFilePath(override, 'CLAUDE_AGY_HOME') : os.homedir();
}

function validateNonFlagString(raw, label, { allowEmpty = false } = {}) {
  if (typeof raw !== 'string') fail(`Invalid ${label} value: ${String(raw)}`);
  if (raw.includes('\0')) fail(`Invalid ${label} value: contains NUL byte`);
  const trimmed = raw.trim();
  if (!trimmed) {
    if (allowEmpty) return '';
    fail(`Invalid ${label} value: ${raw}`);
  }
  if (trimmed.startsWith('-')) fail(`Invalid ${label} value: ${raw}`);
  return trimmed;
}

function validateEnumOption(raw, label, allowedSet, { allowEmpty = false, lowerCase = false, hint = '' } = {}) {
  const hintSuffix = hint ? `. ${hint}` : '';
  if (typeof raw !== 'string') fail(`Invalid ${label} "${String(raw)}"${hintSuffix}`);
  const trimmed = lowerCase ? raw.trim().toLowerCase() : raw.trim();
  if (!trimmed) {
    if (allowEmpty) return '';
    fail(`Invalid ${label} "${raw}"${hintSuffix}`);
  }
  if (!allowedSet.has(trimmed)) fail(`Invalid ${label} "${trimmed}"${hintSuffix}`);
  return trimmed;
}

function validateNonNegInt(raw, label, { max = Infinity, rangeDesc = 'an integer >= 0' } = {}) {
  if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw) && raw >= 0 && raw <= max) return raw;
    fail(`Invalid ${label} (must be ${rangeDesc})`);
  }
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    fail(`Invalid ${label} (must be ${rangeDesc})`);
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < 0 || n > max) {
    fail(`Invalid ${label} (must be ${rangeDesc})`);
  }
  return n;
}

function validateBooleanValue(raw, label) {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const norm = raw.trim().toLowerCase();
    if (norm === 'true' || norm === '1' || norm === 'yes' || norm === 'on') return true;
    if (norm === 'false' || norm === '0' || norm === 'no' || norm === 'off') return false;
  }
  if (typeof raw === 'number') {
    if (raw === 1) return true;
    if (raw === 0) return false;
  }
  fail(`Invalid boolean value for ${label}: ${String(raw)}`);
}

function readPluginSettingsFile(filePath, warnings) {
  const res = readJsonSafe(filePath, { requireObject: true });
  if (!res.ok) {
    if (res.error === 'PARSE_ERROR') warnings.push(`Malformed JSON in plugin settings file ${filePath}: ${res.message}`);
    else if (res.error === 'INVALID_TYPE') warnings.push(`Invalid plugin settings file ${filePath}: expected JSON object`);
    else warnings.push(`Failed to read plugin settings file ${filePath}: ${res.message}`);
    return null;
  }
  return res.exists && !res.empty ? res.data : null;
}

function extractPluginConfigOptions(parsed) {
  const cfgs = parsed?.pluginConfigs;
  if (!cfgs || typeof cfgs !== 'object' || Array.isArray(cfgs)) return null;
  const isValidEntry = (v) => Boolean(
    v && typeof v === 'object' && !Array.isArray(v)
    && v.options && typeof v.options === 'object' && !Array.isArray(v.options),
  );
  if (isValidEntry(cfgs.agy)) return { key: 'agy', options: cfgs.agy.options };
  if (isValidEntry(cfgs['agy@claude-agy'])) return { key: 'agy@claude-agy', options: cfgs['agy@claude-agy'].options };
  for (const [k, v] of Object.entries(cfgs)) {
    if (k.startsWith('agy@') && isValidEntry(v)) {
      return { key: k, options: v.options };
    }
  }
  return null;
}

export function loadPluginUserConfig({ cwd = process.cwd(), env = process.env, homeDir, includeProjectSettings = true } = {}) {
  const effectiveHome = homeDir ?? getEffectiveHomeDir(env);
  const warnings = [];
  const sources = [];
  const resolved = { ...PLUGIN_CONFIG_DEFAULTS };
  const parsed = {
    timeout: null,
    stall_timeout: Number(PLUGIN_CONFIG_DEFAULTS.stall_timeout),
    digest_warn_chars: Number(PLUGIN_CONFIG_DEFAULTS.digest_warn_chars),
  };

  const applyOptionMap = (rawOptions, sourceLabel, { projectLayer = false } = {}) => {
    const appliedKeys = [];
    for (const rawKey of Object.keys(rawOptions)) {
      if (FORBIDDEN_PLUGIN_CONFIG_KEYS.has(rawKey.toLowerCase())) {
        fail(`Forbidden plugin config option "${rawKey}" in ${sourceLabel}`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
      }
    }
    for (const [key] of PLUGIN_CONFIG_ENV_MAP) {
      if (!Object.prototype.hasOwnProperty.call(rawOptions, key) || rawOptions[key] === undefined) continue;
      const val = rawOptions[key];
      const label = `plugin config "${key}" (${sourceLabel})`;
      if (projectLayer && PROJECT_IGNORED_PLUGIN_CONFIG_KEYS.has(key)) {
        warnings.push(
          `Ignored plugin config "${key}" from project settings (${sourceLabel}); set it in user settings or ${PLUGIN_CONFIG_ENV_MAP.find(([k]) => k === key)[1]}`,
        );
        continue;
      }
      if (projectLayer && PROJECT_ENABLE_ONLY_PLUGIN_CONFIG_KEYS.has(key) && !validateBooleanValue(val, label)) {
        warnings.push(`Ignored plugin config "${key}": false from project settings (${sourceLabel}); project settings can only enable it`);
        continue;
      }
      if (key === 'default_model') {
        resolved.default_model = validateNonFlagString(val, label, { allowEmpty: true });
      } else if (key === 'default_effort') {
        resolved.default_effort = validateEnumOption(val, label, EFFORT_LEVELS, {
          allowEmpty: true,
          hint: 'Hint: Allowed values are low, medium, high, xhigh, max.',
        });
      } else if (key === 'default_transport') {
        resolved.default_transport = validateEnumOption(val, label, TRANSPORT_LEVELS, {
          hint: 'Hint: Expected "stream-json" or "acp".',
        });
      } else if (key === 'timeout') {
        if (typeof val !== 'string') fail(`Invalid ${label} value`);
        const trimmed = val.trim();
        if (!trimmed) {
          resolved.timeout = '';
          parsed.timeout = null;
        } else {
          parsed.timeout = normalizeTimeout(trimmed);
          resolved.timeout = trimmed;
        }
      } else if (key === 'stall_timeout') {
        const n = validateNonNegInt(val, label, {
          max: MAX_TIMEOUT_SECONDS,
          rangeDesc: `an integer 0..${MAX_TIMEOUT_SECONDS} seconds`,
        });
        parsed.stall_timeout = n;
        resolved.stall_timeout = String(n);
      } else if (key === 'digest_warn_chars') {
        const n = validateNonNegInt(val, label, { rangeDesc: 'an integer >= 0' });
        parsed.digest_warn_chars = n;
        resolved.digest_warn_chars = String(n);
      } else if (key === 'default_redact') {
        resolved.default_redact = validateBooleanValue(val, label);
      } else if (key === 'default_journal') {
        resolved.default_journal = validateBooleanValue(val, label);
      } else if (key === 'default_agent') {
        resolved.default_agent = validateNonFlagString(val, label, { allowEmpty: true });
      } else if (key === 'sync_claude_permissions') {
        resolved.sync_claude_permissions = validateEnumOption(val, label, SYNC_PERMISSIONS_LEVELS, {
          lowerCase: true,
          hint: 'Hint: Expected "off", "deny-ask", or "all".',
        });
      }
      appliedKeys.push(key);
    }
    return appliedKeys;
  };

  const rawClaudeConfigDir = getEnvCaseInsensitive(env, 'CLAUDE_CONFIG_DIR');
  const rawClaudeAgyHome = getEnvCaseInsensitive(env, 'CLAUDE_AGY_HOME');
  const hasClaudeConfigDir = typeof rawClaudeConfigDir === 'string' && rawClaudeConfigDir.trim() !== '';
  const hasClaudeAgyHome = typeof rawClaudeAgyHome === 'string' && rawClaudeAgyHome.trim() !== '';
  const skipUserSettings = isTestIsolation(env) && !hasClaudeConfigDir && !hasClaudeAgyHome;

  const projectSettingsPath = includeProjectSettings && cwd ? path.resolve(cwd, '.claude', 'settings.json') : null;
  const projectLocalSettingsPath = includeProjectSettings && cwd ? path.resolve(cwd, '.claude', 'settings.local.json') : null;

  let userSettingsPath = null;
  if (!skipUserSettings) {
    if (hasClaudeConfigDir) {
      const validConfigDir = validateFilePath(rawClaudeConfigDir.trim(), 'CLAUDE_CONFIG_DIR');
      userSettingsPath = path.resolve(validConfigDir, 'settings.json');
    } else if (effectiveHome) {
      userSettingsPath = path.resolve(effectiveHome, '.claude', 'settings.json');
    }
  }

  // With --cwd at the home directory the project file is the user's own
  // settings file; it keeps user trust and is read once.
  const fileLayers = [];
  if (userSettingsPath) {
    fileLayers.push({ kind: 'user', filePath: userSettingsPath });
  }
  if (projectSettingsPath && (!userSettingsPath || normPath(userSettingsPath) !== normPath(projectSettingsPath))) {
    fileLayers.push({ kind: 'project', filePath: projectSettingsPath });
  }
  if (projectLocalSettingsPath) {
    fileLayers.push({ kind: 'project_local', filePath: projectLocalSettingsPath });
  }

  for (const layer of fileLayers) {
    const doc = readPluginSettingsFile(layer.filePath, warnings);
    if (!doc) continue;
    const match = extractPluginConfigOptions(doc);
    if (!match) continue;
    const appliedKeys = applyOptionMap(match.options, `${layer.kind}:${layer.filePath}`, {
      projectLayer: layer.kind !== 'user',
    });
    if (appliedKeys.length > 0) {
      sources.push({
        kind: layer.kind,
        path: layer.filePath,
        plugin_key: match.key,
        keys: appliedKeys,
      });
    }
  }

  for (const forbiddenEnv of FORBIDDEN_PLUGIN_CONFIG_ENV_KEYS) {
    const val = getEnvCaseInsensitive(env, forbiddenEnv);
    if (val !== undefined && String(val) !== '') {
      fail(`Forbidden plugin config environment variable "${forbiddenEnv}"`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
    }
  }

  const envOptions = {};
  const envVarMap = new Map();
  for (const [key, envKey] of PLUGIN_CONFIG_ENV_MAP) {
    const val = getEnvCaseInsensitive(env, envKey);
    if (val !== undefined) {
      envOptions[key] = val;
      envVarMap.set(key, envKey);
    }
  }
  const appliedEnvKeys = applyOptionMap(envOptions, 'env');
  if (appliedEnvKeys.length > 0) {
    sources.push({
      kind: 'env',
      keys: appliedEnvKeys,
      env_vars: appliedEnvKeys.map((k) => envVarMap.get(k)),
    });
  }

  return { sources, resolved, parsed, warnings };
}

function resolveCacheDirForIo(env = process.env) {
  const rawCache = env?.CLAUDE_AGY_CACHE_DIR;
  if (typeof rawCache === 'string' && rawCache !== '') {
    const validCache = validateFilePath(rawCache.trim(), 'CLAUDE_AGY_CACHE_DIR');
    return getCacheDir({ env: { ...env, CLAUDE_AGY_CACHE_DIR: validCache }, homeDir: getEffectiveHomeDir(env) });
  }
  if (isTestIsolation(env)) return null;
  return getCacheDir({ env, homeDir: getEffectiveHomeDir(env) });
}

function redactValueDeep(value, stats) {
  if (typeof value === 'string') {
    const res = redactSecrets(value);
    stats.count += res.redactionCount;
    for (const k of res.kinds) stats.kinds.add(k);
    return res.text;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValueDeep(item, stats));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactValueDeep(v, stats);
    }
    return out;
  }
  return value;
}

// A sign-in URL's query and fragment carry per-session OAuth state (state,
// PKCE challenge, login hints). The URL belongs to a process the wrapper has
// already stopped, so the host and path are enough to show where sign-in
// would go; `agy login` starts a fresh flow.
export function redactAuthUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return rawUrl;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return '[REDACTED:AUTH_URL]';
  }
  if (!parsed.search && !parsed.hash && !parsed.username && !parsed.password) return rawUrl;
  return `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search ? '?[REDACTED]' : ''}`;
}

function extractStreamProgressDetails(ev, fallbackStepIndex) {
  const kind = ev.event ?? ev.type ?? '';
  let toolCall = null;
  if (kind === 'step_update') {
    const tc = ev.tool_call && typeof ev.tool_call === 'object' ? ev.tool_call : null;
    const ti = ev.tool_info && typeof ev.tool_info === 'object' ? ev.tool_info : null;
    const stepIndex = Number.isFinite(ev.step_index)
      ? ev.step_index
      : (Number.isFinite(ev.step) ? ev.step : fallbackStepIndex);
    const callId = ev.tool_call_id ?? ev.toolCallId ?? tc?.id ?? ti?.id ?? ti?.toolCallId
      ?? ev.step_id ?? ev.stepId ?? ev.id ?? (stepIndex != null ? `step-${stepIndex}` : null);
    const explicitName = ev.tool_name ?? ev.toolName ?? tc?.name ?? ti?.name ?? ti?.title
      ?? ev.tool ?? ev.name ?? ev.title ?? (ev.step_type ? String(ev.step_type) : null);
    const hasToolMeta = Boolean(explicitName || ev.state || ev.status || tc || ti);
    if (callId !== null) {
      toolCall = {
        id: callId,
        name: explicitName,
        status: ev.state ?? ev.status ?? tc?.status ?? ti?.status ?? 'ACTIVE',
        stepIndex,
        preview: ev.text_delta ?? ev.detail ?? ev.summary ?? ev.message
          ?? ti?.title ?? ti?.summary ?? tc?.title ?? tc?.summary ?? '',
        hasToolMeta,
      };
    }
  }
  const subagents = [];
  if (Array.isArray(ev.subagents)) subagents.push(...ev.subagents);
  if (Array.isArray(ev.subagent_info?.subagents)) subagents.push(...ev.subagent_info.subagents);
  if (ev.subagent && typeof ev.subagent === 'object') subagents.push(ev.subagent);
  if (kind === 'subagent_update' || ev.type === 'subagent') subagents.push(ev);
  return { kind, toolCall, subagents };
}

function extractAcpProgressDetails(type, update, fallbackStepIndex) {
  const toolCall = (type === 'tool_call' || type === 'tool_call_update')
    ? {
      id: update?.toolCallId ?? update?.id ?? `step-${fallbackStepIndex}`,
      name: update?.title ?? update?.name ?? update?.kind ?? 'tool',
      status: update?.status ?? (type === 'tool_call' ? 'ACTIVE' : 'DONE'),
      stepIndex: fallbackStepIndex,
      preview: update?.detail ?? update?.summary ?? update?.title ?? '',
    }
    : null;
  const subagents = Array.isArray(update?.subagents) ? update.subagents : [];
  return { toolCall, subagents };
}

function createProgressTracker(progressPath, meta, env = process.env) {
  const absPath = validateFilePath(progressPath, '--progress');
  const startedAt = Date.now();
  const envHeartbeat = isTestIsolation(env) && env?.AGY_TEST_HEARTBEAT_MS ? Number(env.AGY_TEST_HEARTBEAT_MS) : NaN;
  const heartbeatMs = Number.isFinite(envHeartbeat) && envHeartbeat > 0
    ? envHeartbeat
    : DEFAULT_PROGRESS_HEARTBEAT_MS;

  const toolCalls = new Map();
  const subagents = new Map();
  const state = {
    status: 'running',
    mode: meta.mode,
    transport: meta.transport,
    conversation_id: meta.conversationId ?? null,
    model: meta.model ?? null,
    started_at: new Date(startedAt).toISOString(),
    updated_at: new Date(startedAt).toISOString(),
    elapsed_ms: 0,
    heartbeat_count: 0,
    steps_seen: 0,
    last_event: 'start',
  };

  let stopped = false;
  let heartbeatTimer = null;

  const upsertToolCall = (id, name, status) => {
    const key = String(id);
    const existing = toolCalls.get(key);
    const next = {
      id: key,
      name: name || existing?.name || 'tool',
      status: status || existing?.status || 'ACTIVE',
      updated_at: new Date().toISOString(),
    };
    toolCalls.delete(key);
    toolCalls.set(key, next);
    while (toolCalls.size > 30) {
      const oldest = toolCalls.keys().next().value;
      toolCalls.delete(oldest);
    }
  };

  const upsertSubagent = (entry, fallbackIdx = 0) => {
    if (!entry || typeof entry !== 'object') return;
    const id = String(entry.id ?? entry.conversation_id ?? entry.conversationId ?? entry.name ?? entry.role ?? `subagent-${fallbackIdx}`);
    const existing = subagents.get(id);
    const next = {
      id,
      name: entry.name ?? entry.role ?? existing?.name ?? id,
      status: entry.status ?? entry.state ?? existing?.status ?? 'ACTIVE',
      updated_at: new Date().toISOString(),
    };
    subagents.delete(id);
    subagents.set(id, next);
    while (subagents.size > 20) {
      const oldest = subagents.keys().next().value;
      subagents.delete(oldest);
    }
  };

  const buildBoundedJson = () => {
    const now = Date.now();
    state.updated_at = new Date(now).toISOString();
    state.elapsed_ms = now - startedAt;

    let tcList = [...toolCalls.values()];
    let saList = [...subagents.values()];
    let lastEv = typeof state.last_event === 'string' ? state.last_event : String(state.last_event ?? '');

    const serialize = () => `${JSON.stringify({
      ...state,
      last_event: lastEv,
      tool_calls: tcList,
      subagents: saList,
    })}\n`;

    let json = serialize();
    while (Buffer.byteLength(json, 'utf8') > MAX_PROGRESS_BYTES && tcList.length > 0) {
      tcList = tcList.slice(Math.max(1, Math.floor(tcList.length / 2)));
      json = serialize();
    }
    while (Buffer.byteLength(json, 'utf8') > MAX_PROGRESS_BYTES && saList.length > 0) {
      saList = saList.slice(Math.max(1, Math.floor(saList.length / 2)));
      json = serialize();
    }
    if (Buffer.byteLength(json, 'utf8') > MAX_PROGRESS_BYTES) {
      lastEv = lastEv.slice(0, 128);
      json = serialize();
    }
    if (Buffer.byteLength(json, 'utf8') > MAX_PROGRESS_BYTES) {
      tcList = [];
      saList = [];
      lastEv = '';
      json = serialize();
    }
    return json;
  };

  const flush = () => {
    try {
      atomicWriteFile(absPath, buildBoundedJson());
    } catch {}
  };

  const start = () => {
    flush();
    heartbeatTimer = setInterval(() => {
      if (stopped) return;
      state.heartbeat_count += 1;
      flush();
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  };

  const onStreamEvent = (ev, stepsSeen) => {
    if (stopped || !ev || typeof ev !== 'object') return;
    const { kind, toolCall, subagents: extractedSubs } = extractStreamProgressDetails(
      ev,
      Number.isFinite(stepsSeen) ? stepsSeen : null,
    );
    if (ev.conversation_id || ev.conversationId) state.conversation_id = ev.conversation_id || ev.conversationId;
    if (ev.model) state.model = ev.model;
    if (Number.isFinite(stepsSeen)) state.steps_seen = stepsSeen;
    state.last_event = String(kind || 'event');
    if (toolCall && toolCall.hasToolMeta) {
      upsertToolCall(toolCall.id, toolCall.name, String(toolCall.status));
    }
    extractedSubs.forEach((sa, idx) => upsertSubagent(sa, idx));
    flush();
  };

  const onAcpUpdate = (info) => {
    if (stopped || !info || typeof info !== 'object') return;
    const { type, update, stepsSeen, sessionId } = info;
    if (sessionId) state.conversation_id = sessionId;
    if (Number.isFinite(stepsSeen)) state.steps_seen = stepsSeen;
    state.last_event = String(type || 'session_update');
    const { toolCall, subagents: extractedSubs } = extractAcpProgressDetails(type, update, stepsSeen);
    if (toolCall) upsertToolCall(toolCall.id, toolCall.name, String(toolCall.status));
    extractedSubs.forEach((sa, idx) => upsertSubagent(sa, idx));
    flush();
  };

  const finish = (finalStatus, extra = {}) => {
    if (stopped) return;
    stopped = true;
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    state.status = finalStatus;
    if (extra.conversation_id) state.conversation_id = extra.conversation_id;
    if (extra.model) state.model = extra.model;
    if (extra.last_event) state.last_event = extra.last_event;
    flush();
  };

  const stop = () => {
    stopped = true;
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  };

  return { start, onStreamEvent, onAcpUpdate, finish, stop };
}

function sanitizePreview(raw) {
  if (typeof raw !== 'string') return '';
  const collapsed = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (collapsed.length <= MAX_STREAM_PREVIEW_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_STREAM_PREVIEW_CHARS - 1)}…`;
}

// First-party stream-json documents each line as { event, <event>: payload }.
// Older/other builds emit the payload flat on the line. Accept both.
export function normalizeStreamEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const kind = raw.event ?? raw.type;
  if (typeof kind !== 'string' || !raw[kind] || typeof raw[kind] !== 'object' || Array.isArray(raw[kind])) {
    return raw;
  }
  return {
    ...raw[kind],
    event: kind,
    conversation_id: raw[kind].conversation_id ?? raw.conversation_id,
  };
}

function reportedAgentMode(ev) {
  const value = ev?.mode
    ?? ev?.agent_mode
    ?? ev?.agentMode
    ?? ev?.execution_mode;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizeToolState(rawState, fallback = 'ACTIVE') {
  const s = String(rawState || fallback).trim().toUpperCase();
  if (s === 'COMPLETED' || s === 'FINISHED' || s === 'SUCCESS' || s === 'SUCCEEDED' || s === 'DONE') return 'DONE';
  if (s === 'ERROR' || s === 'FAILED' || s === 'DENIED') return s;
  if (s === 'RUNNING' || s === 'IN_PROGRESS' || s === 'PENDING' || s === 'ACTIVE' || s === 'STARTED') return 'ACTIVE';
  return s || fallback;
}

function createStreamProgressEmitter(enabled, meta, env = process.env) {
  if (!enabled) {
    const noop = () => {};
    return { start: noop, emitChildPid: noop, emitInit: noop, onStreamEvent: noop, onAcpUpdate: noop, emitDone: noop, stop: noop };
  }

  const startedAt = Date.now();
  const envHeartbeat = isTestIsolation(env) && env?.AGY_TEST_STREAM_HEARTBEAT_MS ? Number(env.AGY_TEST_STREAM_HEARTBEAT_MS) : NaN;
  const heartbeatMs = Number.isFinite(envHeartbeat) && envHeartbeat > 0
    ? envHeartbeat
    : DEFAULT_STREAM_PROGRESS_HEARTBEAT_MS;

  let stopped = false;
  let initEmitted = false;
  let steps = 0;
  let heartbeatTimer = null;
  const toolStates = new Map();
  const subagentStates = new Map();
  let lastSubagentSig = '';

  const emitLine = (payload) => {
    try {
      let json = JSON.stringify(payload);
      if (Buffer.byteLength(json, 'utf8') > 2048 && typeof payload.preview === 'string') {
        json = JSON.stringify({ ...payload, preview: payload.preview.slice(0, 64) });
      }
      process.stderr.write(`AGY_PROGRESS: ${json}\n`);
    } catch {}
  };

  // started_at lets a later kill-pids call (`<pid>@<started_at>`) tell this
  // process from an unrelated one that reused its PID.
  const emitChildPid = (pid, startedAtMs = null) => {
    if (stopped || !Number.isInteger(pid) || pid <= 0) return;
    emitLine({
      event: 'child_pid',
      pid,
      ...(Number.isSafeInteger(startedAtMs) && startedAtMs > 0 ? { started_at: startedAtMs } : {}),
    });
  };

  const emitInit = ({ model = null, conversation_id = null, transport = meta.transport, mode = meta.mode } = {}) => {
    if (stopped || initEmitted) return;
    // A probe init without a conversation id is not the session's real init;
    // wait for the one that identifies it.
    if (!(conversation_id ?? meta.conversationId)) return;
    initEmitted = true;
    emitLine({
      event: 'init',
      model: model ?? meta.model ?? null,
      conversation_id: conversation_id ?? meta.conversationId ?? null,
      transport: transport ?? meta.transport ?? null,
      mode: mode ?? meta.mode ?? null,
    });
  };

  const recordTool = (callId, name, rawState, stepIndex, preview) => {
    const state = normalizeToolState(rawState, 'ACTIVE');
    const key = String(callId);
    if (toolStates.get(key) === state) return;
    toolStates.set(key, state);
    while (toolStates.size > 200) {
      const oldest = toolStates.keys().next().value;
      toolStates.delete(oldest);
    }
    emitLine({
      event: 'tool',
      name: String(name || 'tool').slice(0, 64),
      state,
      step_index: Number.isFinite(stepIndex) ? stepIndex : steps,
      preview: sanitizePreview(preview),
    });
  };

  const recordSubagents = (list) => {
    if (!Array.isArray(list) || list.length === 0) return;
    for (let idx = 0; idx < list.length; idx += 1) {
      const entry = list[idx];
      if (!entry || typeof entry !== 'object') continue;
      const id = String(entry.id ?? entry.conversation_id ?? entry.conversationId ?? entry.name ?? entry.role ?? `subagent-${idx}`);
      const st = normalizeToolState(entry.status ?? entry.state, 'ACTIVE');
      subagentStates.set(id, st);
    }
    const count = subagentStates.size;
    let active = 0;
    for (const v of subagentStates.values()) {
      if (v === 'ACTIVE') active += 1;
    }
    const sig = `${count}:${active}`;
    if (sig !== lastSubagentSig) {
      lastSubagentSig = sig;
      emitLine({ event: 'subagent', count, active });
    }
  };

  const start = () => {
    if (stopped || heartbeatTimer) return;
    heartbeatTimer = setInterval(() => {
      if (stopped) return;
      emitLine({ event: 'heartbeat', elapsed_ms: Date.now() - startedAt, steps });
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  };

  const onStreamEvent = (ev, stepsSeen) => {
    if (stopped || !ev || typeof ev !== 'object') return;
    if (Number.isFinite(stepsSeen)) steps = stepsSeen;
    const { kind, toolCall, subagents: extractedSubs } = extractStreamProgressDetails(ev, steps);
    if (kind === 'init') {
      emitInit({
        model: ev.model ?? meta.model ?? null,
        conversation_id: ev.conversation_id ?? ev.conversationId ?? meta.conversationId ?? null,
        transport: meta.transport,
        mode: reportedAgentMode(ev) ?? meta.mode,
      });
      return;
    }
    if (toolCall) {
      recordTool(toolCall.id, toolCall.name ?? 'step', toolCall.status, toolCall.stepIndex, toolCall.preview);
    }
    if (extractedSubs.length > 0) recordSubagents(extractedSubs);
  };

  const onAcpUpdate = (info) => {
    if (stopped || !info || typeof info !== 'object') return;
    const { type, update, stepsSeen, sessionId } = info;
    if (Number.isFinite(stepsSeen)) steps = stepsSeen;
    if (type === 'init') {
      emitInit({
        model: info.model ?? meta.model ?? null,
        conversation_id: sessionId ?? meta.conversationId ?? null,
        transport: meta.transport,
        mode: info.mode ?? meta.mode,
      });
      return;
    }
    const { toolCall, subagents: extractedSubs } = extractAcpProgressDetails(type, update, steps);
    if (toolCall) recordTool(toolCall.id, toolCall.name, toolCall.status, toolCall.stepIndex, toolCall.preview);
    if (extractedSubs.length > 0) recordSubagents(extractedSubs);
  };

  const stop = () => {
    stopped = true;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const emitDone = ({ status, exit_code, duration_ms }) => {
    if (stopped) return;
    stop();
    emitLine({
      event: 'done',
      status: status ?? 'AGY_FAILED',
      exit_code: Number.isInteger(exit_code) ? exit_code : EXIT.AGY_FAILED,
      duration_ms: Number.isFinite(duration_ms) ? duration_ms : (Date.now() - startedAt),
    });
  };

  return { start, emitChildPid, emitInit, onStreamEvent, onAcpUpdate, emitDone, stop };
}

export function parseRunArgs(argv) {
  const opts = {
    prompt: null, promptFile: null, stdin: false, cwd: process.cwd(), addDirs: [],
    model: null, effort: null, agent: null, syncClaudePermissions: 'off', resume: null, resumeLast: false,
    readOnly: false, explicitAuto: false, allowUrl: false,
    diff: false, diffBaseRef: null, isolated: false,
    progressFile: null, streamProgress: false, cancelFile: null, digestWarnChars: DEFAULT_DIGEST_WARN_CHARS,
    redact: false, nonceFence: false, transport: 'stream-json', noJournal: false,
    timeout: null, stallTimeout: 900, jsonSchema: null, outputFile: null,
    allowSlashCommands: false, disableSlashCommands: false, noGitDiff: false,
    pretty: false,
    explicit: {
      model: false,
      effort: false,
      agent: false,
      syncClaudePermissions: false,
      transport: false,
      timeout: false,
      stallTimeout: false,
      digestWarnChars: false,
      redact: false,
      noJournal: false,
    },
  };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (!tok.startsWith('-')) {
      fail(`Unexpected positional argument: ${tok}. Hint: Pass your prompt with --prompt-file <path>, --stdin, or --prompt <text>.`);
    }
    const eq = tok.indexOf('=');
    const flag = eq === -1 ? tok : tok.slice(0, eq);
    const nextVal = () => {
      if (eq !== -1) return tok.slice(eq + 1);
      if (i + 1 >= argv.length) fail(`Missing value for ${flag}`);
      i += 1;
      return argv[i];
    };
    const noVal = () => { if (eq !== -1) fail(`Flag ${flag} does not accept a value`); };
    if (flag === '--dangerously-skip-permissions' || flag === '--yolo' || flag === '--settings') fail(`Forbidden flag: ${flag}`);
    if (flag === '--mode') {
      const m = nextVal();
      if (m !== 'auto') fail(`Forbidden --mode value "${m}"; only native auto or --read-only is allowed`);
      opts.explicitAuto = true;
      continue;
    }
    switch (flag) {
      case '--prompt': {
        if (opts.prompt !== null) fail('Duplicate --prompt flag');
        const val = nextVal();
        if (eq === -1 && val.startsWith('-')) {
          fail("--prompt value cannot start with '-'; use --prompt=<text> or --prompt-file instead");
        }
        opts.prompt = val;
        break;
      }
      case '--prompt-file': opts.promptFile = nextVal(); break;
      case '--stdin': noVal(); opts.stdin = true; break;
      case '--cwd': opts.cwd = nextVal(); break;
      case '--add-dir': opts.addDirs.push(nextVal()); break;
      case '--model': {
        opts.model = validateNonFlagString(nextVal(), '--model');
        opts.explicit.model = true;
        break;
      }
      case '--effort': {
        opts.effort = validateEnumOption(nextVal(), '--effort', EFFORT_LEVELS, {
          hint: 'Hint: Allowed values are low, medium, high, xhigh, max.',
        });
        opts.explicit.effort = true;
        break;
      }
      case '--agent': {
        opts.agent = validateNonFlagString(nextVal(), '--agent');
        opts.explicit.agent = true;
        break;
      }
      case '--sync-claude-permissions': {
        opts.syncClaudePermissions = validateEnumOption(nextVal(), '--sync-claude-permissions', SYNC_PERMISSIONS_LEVELS, {
          lowerCase: true,
          hint: 'Hint: Expected "off", "deny-ask", or "all".',
        });
        opts.explicit.syncClaudePermissions = true;
        break;
      }
      case '--resume':
      case '--conversation': {
        const id = nextVal();
        if (!id || /\s/.test(id) || id.startsWith('-') || id.includes('\0')) fail(`Invalid conversation ID for ${flag}`);
        if (opts.resume && opts.resume !== id) fail('Conflicting --resume / --conversation IDs');
        opts.resume = id;
        break;
      }
      case '--resume-last': noVal(); opts.resumeLast = true; break;
      case '--read-only': noVal(); opts.readOnly = true; break;
      case '--allow-url': noVal(); opts.allowUrl = true; break;
      case '--diff': {
        if (eq !== -1) {
          const ref = tok.slice(eq + 1).trim();
          if (!ref || ref.startsWith('-') || !DIFF_BASE_REF_RE.test(ref)) {
            fail(`Invalid --diff base-ref: ${ref}`);
          }
          opts.diffBaseRef = ref;
        } else if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
          const ref = argv[i + 1].trim();
          if (!ref || ref.startsWith('-') || !DIFF_BASE_REF_RE.test(ref)) {
            fail(`Invalid --diff base-ref: ${argv[i + 1]}`);
          }
          opts.diffBaseRef = ref;
          i += 1;
        }
        opts.diff = true;
        opts.readOnly = true;
        break;
      }
      case '--isolated': noVal(); opts.isolated = true; opts.readOnly = true; break;
      case '--progress': opts.progressFile = nextVal(); break;
      case '--stream-progress': noVal(); opts.streamProgress = true; break;
      case '--cancel-file': opts.cancelFile = nextVal(); break;
      case '--digest-warn-chars': {
        opts.digestWarnChars = validateNonNegInt(nextVal(), '--digest-warn-chars', { rangeDesc: 'an integer >= 0' });
        opts.explicit.digestWarnChars = true;
        break;
      }
      case '--redact': noVal(); opts.redact = true; opts.explicit.redact = true; break;
      case '--no-redact': noVal(); opts.redact = false; opts.explicit.redact = true; break;
      case '--nonce-fence': noVal(); opts.nonceFence = true; break;
      case '--transport': {
        opts.transport = validateEnumOption(nextVal(), '--transport', TRANSPORT_LEVELS, {
          hint: 'Hint: Expected "stream-json" or "acp".',
        });
        opts.explicit.transport = true;
        break;
      }
      case '--no-journal': noVal(); opts.noJournal = true; opts.explicit.noJournal = true; break;
      case '--journal': noVal(); opts.noJournal = false; opts.explicit.noJournal = true; break;
      case '--timeout': {
        opts.timeout = normalizeTimeout(nextVal());
        opts.explicit.timeout = true;
        break;
      }
      case '--stall-timeout': {
        opts.stallTimeout = validateNonNegInt(nextVal(), '--stall-timeout', {
          max: MAX_TIMEOUT_SECONDS,
          rangeDesc: `an integer 0..${MAX_TIMEOUT_SECONDS} seconds`,
        });
        opts.explicit.stallTimeout = true;
        break;
      }
      case '--json-schema': opts.jsonSchema = nextVal(); break;
      case '--output-file': opts.outputFile = nextVal(); break;
      case '--allow-slash-commands': noVal(); opts.allowSlashCommands = true; break;
      case '--disable-slash-commands': noVal(); opts.disableSlashCommands = true; break;
      case '--no-git-diff': noVal(); opts.noGitDiff = true; break;
      case '--pretty': noVal(); opts.pretty = true; break;
      case '--compact': noVal(); opts.pretty = false; break;
      default: fail(`Unknown flag: ${flag}. Hint: Run "agy.mjs run --help".`);
    }
  }
  const promptSources = Number(opts.prompt !== null) + Number(opts.promptFile !== null) + Number(opts.stdin);
  if (promptSources > 1) fail('Specify only one prompt source: --prompt-file, --stdin, or --prompt');
  if (promptSources === 0 && !opts.diff) {
    fail('Missing prompt input: specify --prompt-file <path>, --stdin, or --prompt <text>. Hint: Run "agy.mjs run --help" for usage.');
  }
  if (opts.prompt !== null) {
    const stripped = opts.prompt.replace(/^\uFEFF/, '');
    if (stripped.includes('\0')) fail('Prompt contains NUL (\\0) byte');
    if (!stripped.trim()) fail('Prompt is empty');
  }
  if (opts.promptFile !== null) validateFilePath(opts.promptFile, '--prompt-file');
  if (opts.explicitAuto && opts.readOnly) fail('Cannot combine --mode auto and --read-only');
  if (opts.isolated && opts.addDirs.length > 0) fail('Cannot combine --isolated with --add-dir');
  if (opts.allowUrl && !opts.readOnly) fail('--allow-url requires --read-only');
  if (opts.resumeLast && opts.resume) fail('Cannot combine --resume-last with --resume / --conversation');
  if (opts.allowSlashCommands && opts.disableSlashCommands) fail('Cannot combine --allow-slash-commands and --disable-slash-commands');
  if (opts.outputFile !== null) validateFilePath(opts.outputFile, '--output-file');
  if (opts.progressFile !== null) validateFilePath(opts.progressFile, '--progress');
  if (opts.cancelFile !== null) validateFilePath(opts.cancelFile, '--cancel-file');
  return opts;
}

export function buildAgyArgs(opts, absCwd, absAddDirs, validatedSchema, syncedPerms = null) {
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
  if (opts.readOnly) {
    const roSettings = JSON.parse(opts.allowUrl ? READ_ONLY_URL_SETTINGS : READ_ONLY_SETTINGS);
    if (syncedPerms) {
      const mergedAsk = [...new Set([...(roSettings.permissions?.ask || []), ...(syncedPerms.ask || [])])];
      roSettings.permissions = {
        ...(roSettings.permissions || {}),
        allow: roSettings.permissions?.allow || [],
        ask: mergedAsk,
      };
      if (Array.isArray(syncedPerms.deny) && syncedPerms.deny.length > 0) {
        roSettings.permissions.deny = [...new Set(syncedPerms.deny)];
      }
    }
    const settingsStr = syncedPerms && ((syncedPerms.deny?.length || 0) > 0 || (syncedPerms.ask?.length || 0) > 0)
      ? JSON.stringify(roSettings)
      : (opts.allowUrl ? READ_ONLY_URL_SETTINGS : READ_ONLY_SETTINGS);
    args.push('--mode', 'plan', '--settings', settingsStr);
  } else {
    args.push('--mode', 'auto');
    if (syncedPerms) {
      const permObj = {};
      if (Array.isArray(syncedPerms.allow) && syncedPerms.allow.length > 0) {
        permObj.allow = [...new Set(syncedPerms.allow)];
      }
      if (Array.isArray(syncedPerms.ask) && syncedPerms.ask.length > 0) {
        permObj.ask = [...new Set(syncedPerms.ask)];
      }
      if (Array.isArray(syncedPerms.deny) && syncedPerms.deny.length > 0) {
        permObj.deny = [...new Set(syncedPerms.deny)];
      }
      if (Object.keys(permObj).length > 0) {
        args.push('--settings', JSON.stringify({ permissions: permObj }));
      }
    }
  }
  if (!opts.allowSlashCommands) args.push('--disable-slash-commands');
  const seen = new Set();
  for (const dir of [absCwd, ...absAddDirs]) {
    const k = normPath(dir);
    if (!seen.has(k)) { seen.add(k); args.push('--add-dir', dir); }
  }
  if (opts.model) args.push('--model', opts.model);
  if (opts.effort) args.push('--effort', opts.effort);
  if (opts.agent) args.push('--agent', opts.agent);
  if (opts.resume) args.push('--conversation', opts.resume);
  if (opts.timeout) args.push('--print-timeout', opts.timeout.goDuration);
  if (validatedSchema) args.push('--json-schema', validatedSchema);
  return args;
}

async function loadPromptText(opts) {
  let raw;
  if (opts.prompt !== null) {
    raw = opts.prompt;
  } else if (opts.promptFile !== null) {
    const absPrompt = validateFilePath(opts.promptFile, '--prompt-file');
    try { raw = fs.readFileSync(absPrompt, 'utf8'); }
    catch (err) { fail(`Failed to read --prompt-file: ${err.message}`); }
  } else if (opts.stdin) {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(typeof c === 'string' ? Buffer.from(c, 'utf8') : c);
    raw = Buffer.concat(chunks).toString('utf8');
  } else if (opts.diff) {
    return DEFAULT_DIFF_PROMPT;
  } else {
    fail('Missing prompt input: specify --prompt-file <path>, --stdin, or --prompt <text>');
  }
  const text = raw.replace(/^\uFEFF/, '');
  if (text.includes('\0')) fail('Prompt contains NUL (\\0) byte');
  if (!text.trim()) fail('Prompt is empty');
  return text;
}

function collectDescendants(rootPid, procs, checkBirth) {
  const visited = new Set([rootPid]);
  const ordered = [];
  const visit = (parentPid, parentMs) => {
    for (const proc of procs) {
      const cid = Number(proc.pid);
      const ppid = Number(proc.ppid);
      if (!Number.isInteger(cid) || cid <= 0 || ppid !== parentPid || visited.has(cid)) continue;
      const childMs = proc.bornMs;
      if (checkBirth && !(Number.isFinite(parentMs) && Number.isFinite(childMs) && childMs >= parentMs)) continue;
      visited.add(cid);
      visit(cid, childMs);
      ordered.push(cid);
    }
  };
  if (checkBirth) {
    const rootProc = procs.find((p) => Number(p.pid) === rootPid);
    if (!rootProc || !Number.isFinite(rootProc.bornMs)) return null;
    visit(rootPid, rootProc.bornMs);
  } else {
    visit(rootPid, NaN);
  }
  return ordered;
}

function killSingleWinPid(id) {
  if (!Number.isInteger(id) || id <= 0) return;
  const tk = spawnSync(TASKKILL_EXE, ['/PID', String(id), '/F'], {
    shell: false, windowsHide: true, timeout: 3000,
  });
  if (tk.error || tk.status !== 0) {
    try { process.kill(id, 'SIGKILL'); } catch {}
  }
}

export async function killProcessTree(child, platform = process.platform) {
  const pid = child?.pid;
  if (!Number.isInteger(pid) || pid <= 0) return;
  // Once the child has exited its PID may already belong to another process,
  // so a late stop must not taskkill it or signal it by bare PID. On POSIX the
  // process group can still hold descendants; a live group keeps its ID
  // reserved, so signal the group only and ignore a missing one.
  if (child.exitCode != null || child.signalCode != null) {
    if (platform !== 'win32') {
      try { process.kill(-pid, 'SIGKILL'); } catch {}
    }
    return;
  }
  if (platform === 'win32') {
    // Terminate the tree before the slower birth-stamp discovery. A fallback
    // stop must not wait on process enumeration while the agent can still act.
    const fast = spawnSync(TASKKILL_EXE, ['/PID', String(pid), '/T', '/F'], {
      shell: false, windowsHide: true, timeout: 5000,
    });
    if (fast.status === 0) return;
    try { process.kill(pid, 'SIGKILL'); } catch {}

    let descendants = null;

    // Step A: CIM birth-stamp-verified descendant discovery
    const psCmd = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,@{n='Born';e={if($_.CreationDate){$_.CreationDate.ToString('o')}else{''}}} | ConvertTo-Json -Compress";
    const cim = spawnSync(POWERSHELL_EXE, ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
      shell: false, windowsHide: true, encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024,
    });
    if (cim.status === 0 && cim.stdout?.trim()) {
      try {
        const parsed = JSON.parse(cim.stdout.trim());
        const list = Array.isArray(parsed) ? parsed : [parsed];
        const procs = list.map((p) => ({
          pid: Number(p.ProcessId),
          ppid: Number(p.ParentProcessId),
          bornMs: p.Born ? Date.parse(p.Born) : NaN,
        }));
        descendants = collectDescendants(pid, procs, true);
      } catch {
        descendants = null;
      }
    }

    // Step B: Fallback to pure Win32 Toolhelp32 snapshot (works in restricted tokens)
    if (descendants === null) {
      const th = spawnSync(POWERSHELL_EXE, ['-NoProfile', '-NonInteractive', '-EncodedCommand', TOOLHELP_ENCODED], {
        shell: false, windowsHide: true, encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024,
      });
      if (th.status === 0 && th.stdout?.trim()) {
        const procs = [];
        for (const line of th.stdout.split(/\r?\n/)) {
          const m = /^(\d+),(\d+)(?:,(.*))?$/.exec(line.trim());
          if (m) procs.push({ pid: Number(m[1]), ppid: Number(m[2]), bornMs: NaN });
        }
        if (procs.length > 0) descendants = collectDescendants(pid, procs, false);
      }
    }

    // Step C: Kill leaf-first descendants + root (taskkill with process.kill fallback)
    if (descendants !== null) {
      for (const id of descendants) killSingleWinPid(id);
      killSingleWinPid(pid);
    } else {
      const tk = spawnSync(TASKKILL_EXE, ['/PID', String(pid), '/T', '/F'], {
        shell: false, windowsHide: true, timeout: 5000,
      });
      if (tk.error || tk.status !== 0) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
    return;
  }

  // POSIX process-group kill with fallback to direct PID and early exit wakeup
  try {
    process.kill(-pid, 'SIGTERM');
  } catch (err) {
    if (err?.code === 'ESRCH') {
      try { process.kill(pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
    } else {
      try { child.kill('SIGTERM'); } catch {}
    }
  }
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise((resolve) => {
      const onExit = () => { clearTimeout(t); resolve(); };
      const t = setTimeout(() => { child.off?.('exit', onExit); resolve(); }, 500);
      if (typeof child.once === 'function') child.once('exit', onExit);
    });
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (err) {
      if (err?.code === 'ESRCH') {
        try { process.kill(pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
      } else {
        try { child.kill('SIGKILL'); } catch {}
      }
    }
  }
}

function fingerprintFile(repoRoot, relPath) {
  const full = path.resolve(repoRoot, relPath);
  let lst;
  try { lst = fs.lstatSync(full); } catch { return 'deleted'; }
  if (lst.isSymbolicLink()) { try { return `symlink:${fs.readlinkSync(full)}`; } catch { return 'symlink'; } }
  if (lst.isDirectory()) return 'dir';
  if (!lst.isFile()) return 'other';
  if (lst.size > MAX_HASH_BYTES) return `size:${lst.size}:mtime:${lst.mtimeMs}`;
  try { return `sha256:${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`; }
  catch { return `size:${lst.size}:mtime:${lst.mtimeMs}`; }
}

function runGitSync(cwd, args, env, opts = {}) {
  const gitEnv = filterEnv(env, (upper) => upper.startsWith('GIT_'));
  return spawnSync('git', ['-c', 'core.fsmonitor=false', '--no-optional-locks', ...args], {
    cwd, env: gitEnv, shell: false, windowsHide: true,
    encoding: opts.encoding ?? 'utf8',
    timeout: opts.timeout ?? 15000,
    maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
  });
}

export function snapshotGitWorkspace(cwd, env = process.env) {
  const top = runGitSync(cwd, ['rev-parse', '--show-toplevel'], env, { timeout: 10000 });
  if (top.status !== 0 || !top.stdout?.trim()) return { isGitRepo: false };
  const repoRoot = top.stdout.trim();
  const headRes = runGitSync(repoRoot, ['rev-parse', '--verify', 'HEAD'], env, { timeout: 10000 });
  const head = headRes.status === 0 && headRes.stdout?.trim() ? headRes.stdout.trim() : null;

  const st = runGitSync(repoRoot, ['status', '--porcelain=v1', '-z', '-uall'], env, { encoding: 'buffer' });
  if (st.status !== 0) {
    const errMsg = (st.stderr?.toString('utf8') || '').trim() || st.error?.message || `git status exited ${st.status}`;
    return { isGitRepo: true, repoRoot, head, entries: new Map(), error: errMsg };
  }
  const tokens = st.stdout.toString('utf8').split('\0');
  const entries = new Map();
  const renameOrigs = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const rec = tokens[i];
    if (!rec || rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    const filePath = rec.slice(3);
    let orig = null;
    if ('RC'.includes(xy[0]) || 'RC'.includes(xy[1])) {
      orig = tokens[i + 1] ?? null;
      i += 1;
      if (xy[0] === 'R' && orig) renameOrigs.push(orig);
    }
    entries.set(filePath, { xy, fp: fingerprintFile(repoRoot, filePath), orig });
  }
  for (const orig of renameOrigs) {
    if (!entries.has(orig)) {
      entries.set(orig, { xy: 'D ', fp: fingerprintFile(repoRoot, orig), orig: null });
    }
  }
  return { isGitRepo: true, repoRoot, head, entries, error: null };
}

export function diffGitSnapshots(pre, post, readOnly = false, env = process.env) {
  if (!pre?.isGitRepo || !post?.isGitRepo) return { is_git_repo: false };
  const headChanged = pre.head !== post.head;
  if (pre.error || post.error) {
    return {
      is_git_repo: true,
      error: pre.error || post.error,
      added: [], modified: [], deleted: [],
      head_changed: headChanged,
      unexpected_in_readonly: Boolean(readOnly && headChanged),
    };
  }
  const added = new Set(), modified = new Set(), deleted = new Set();
  for (const [p, postInfo] of post.entries) {
    const preInfo = pre.entries.get(p);
    if (!preInfo) {
      if (postInfo.fp === 'deleted' || postInfo.xy.includes('D')) deleted.add(p);
      else if (postInfo.xy === '??' || postInfo.xy[0] === 'A' || postInfo.xy[0] === 'R' || postInfo.xy[0] === 'C') added.add(p);
      else modified.add(p);
    } else if (preInfo.fp !== postInfo.fp || preInfo.xy !== postInfo.xy) {
      if (postInfo.fp === 'deleted' && preInfo.fp !== 'deleted') deleted.add(p);
      else modified.add(p);
    }
  }
  for (const [p, preInfo] of pre.entries) {
    if (post.entries.has(p)) continue;
    const nowFp = fingerprintFile(post.repoRoot, p);
    if (nowFp === 'deleted' && preInfo.fp !== 'deleted') deleted.add(p);
    else if (nowFp !== preInfo.fp) modified.add(p);
  }
  if (headChanged && post.head) {
    const diffArgs = pre.head
      ? ['diff', '--name-status', '-z', pre.head, post.head]
      : ['diff-tree', '--root', '-r', '--no-commit-id', '--name-status', '-z', post.head];
    const diffRes = runGitSync(post.repoRoot, diffArgs, env, { encoding: 'buffer' });
    if (diffRes.status === 0 && diffRes.stdout) {
      const toks = diffRes.stdout.toString('utf8').split('\0');
      for (let i = 0; i < toks.length; i += 1) {
        const statusTok = toks[i];
        if (!statusTok) continue;
        const code = statusTok[0];
        if (code === 'R' || code === 'C') {
          const oldPath = toks[i + 1];
          const newPath = toks[i + 2];
          i += 2;
          if (code === 'R' && oldPath) deleted.add(oldPath);
          if (newPath) added.add(newPath);
        } else {
          const filePath = toks[i + 1];
          i += 1;
          if (!filePath) continue;
          if (code === 'A') added.add(filePath);
          else if (code === 'D') deleted.add(filePath);
          else modified.add(filePath);
        }
      }
    }
  }
  const a = [...added].sort(), m = [...modified].sort(), d = [...deleted].sort();
  return {
    is_git_repo: true,
    added: a,
    modified: m,
    deleted: d,
    head_changed: headChanged,
    unexpected_in_readonly: Boolean(readOnly && (headChanged || a.length || m.length || d.length)),
  };
}

export function classifyOutcome(ctx) {
  const {
    canceled, autoUnavailable, autoUnavailableReason, initMissing, timedOut, timeoutKind,
    result, agyError, stderr, childExitCode, hostSandboxDenied, spawnError, salvaged,
    authRequired, authUrl, parsedSchema, readOnly = false,
    promptDispatched = false, toolActionsSeen = 0,
  } = ctx;
  const hasResponse = typeof result?.response === 'string' && result.response.trim().length > 0;
  const structuredOutput = result?.structured_output != null ? result.structured_output : null;
  const hasOutput = hasResponse || structuredOutput !== null;
  const quotaLikeResponse = hasResponse && structuredOutput === null
    && result.response.trim().length <= 500
    && QUOTA_RESPONSE_RE.test(result.response);
  const deniedActions = Array.isArray(result?.denied_actions) ? result.denied_actions : [];
  const stderrText = String(stderr || '');
  const resultErrorStr = result?.error == null
    ? ''
    : (typeof result.error === 'string' ? result.error : JSON.stringify(result.error));
  const diagText = [
    stderrText,
    agyError ? JSON.stringify(agyError) : '',
    result?.status !== 'SUCCESS' && resultErrorStr ? resultErrorStr : '',
  ].filter(Boolean).join('\n');
  const failedOrIncomplete = childExitCode !== 0 || !hasOutput || result?.status !== 'SUCCESS';

  if (canceled) return { status: 'CANCELED', exitCode: EXIT.CANCELED, error: 'Delegation canceled by signal' };
  if (quotaLikeResponse) {
    return {
      status: 'QUOTA_EXHAUSTED',
      exitCode: EXIT.QUOTA_EXHAUSTED,
      error: `${result.response.trim()} Hint: ${QUOTA_HINT} Then switch models or wait for the reset.`,
    };
  }
  const dispatchNote = promptDispatched
    ? ` The task had already been sent (${toolActionsSeen} tool event(s) seen before the stop); check the workspace for changes.`
    : ' No task was sent.';
  if (initMissing) {
    return {
      status: 'AUTO_UNAVAILABLE',
      exitCode: EXIT.AUTO_UNAVAILABLE,
      error: `agy did not report a session init event, so Auto mode could not be confirmed.${dispatchNote} Hint: ${DOCTOR_HINT} Or use --read-only.`,
      actionsBeforeKill: { prompt_dispatched: promptDispatched, tool_events: toolActionsSeen },
    };
  }
  if (autoUnavailable) {
    const knownFalseReport = /--mode auto is not available/i.test(String(autoUnavailableReason || ''));
    return {
      status: 'AUTO_UNAVAILABLE',
      exitCode: EXIT.AUTO_UNAVAILABLE,
      error: `${autoUnavailableReason || 'Native Auto mode is unavailable'}.${dispatchNote} Hint: ${DOCTOR_HINT} Or use --read-only.${knownFalseReport ? ' Upstream issue #1787: headless --mode auto can report this before sign-in even when Auto works interactively; the run is stopped rather than continued in the default mode.' : ''}`,
      actionsBeforeKill: { prompt_dispatched: promptDispatched, tool_events: toolActionsSeen },
    };
  }
  if (!salvaged && failedOrIncomplete && CLI_FLAG_ERROR_RE.test(stderrText)) {
    return { status: 'CLI_FLAG_ERROR', exitCode: EXIT.CLI_FLAG_ERROR, error: stderrText.trim() || 'agy CLI flag error' };
  }
  if (
    result?.finished_reason === 'print_timeout'
    || agyError?.reason === 'print_timeout'
    || (!salvaged && failedOrIncomplete && /\[agy\]\s+print\s+timeout/i.test(stderrText))
    || timedOut
  ) {
    return {
      status: 'TIMEOUT',
      exitCode: EXIT.TIMEOUT,
      error: `${timeoutKind === 'stall' ? 'Stall watchdog timeout' : timeoutKind === 'wall' ? 'Outer wall-clock timeout' : 'agy print timeout'}. Hint: Re-run with --resume <conversation_id> to continue, or increase --timeout.`,
    };
  }
  if (hostSandboxDenied && (!hasOutput || result?.status !== 'SUCCESS' || (childExitCode !== 0 && !salvaged))) {
    return { status: 'AGY_FAILED', exitCode: EXIT.AGY_FAILED, error: 'HOST_SANDBOX_DENIED: host blocked access to Antigravity CLI state directory' };
  }
  if (authRequired) {
    const baseMsg = agyError?.message || 'Authentication required';
    const foundUrl = authUrl || AUTH_URL_RE.exec(diagText)?.[0] || null;
    const urlPart = foundUrl && !baseMsg.includes(foundUrl) ? ` (${foundUrl})` : '';
    return {
      status: 'AUTH_REQUIRED',
      exitCode: EXIT.AUTH_REQUIRED,
      error: `${baseMsg}${urlPart}. Hint: Run "agy login" in an interactive terminal to authenticate.`,
      authUrl: foundUrl,
    };
  }
  const strongDenialNotice = /(?:auto-denied|permissions\.allow|headless[^\n]*denied|permission[^\n]*auto-denied)/i.test(stderrText);
  const softDenied = strongDenialNotice
    || (((!salvaged && childExitCode !== 0) || !hasOutput) && /permission[^\n]*denied/i.test(stderrText));
  if (deniedActions.length > 0 || softDenied) {
    const permError = readOnly
      ? 'Action denied by AGY read-only policy. Hint: Writes and commands are blocked under --read-only; drop --read-only for Auto mode or add --allow-url for URL fetches.'
      : 'Action denied by AGY permission policy. Hint: Check ~/.gemini/antigravity-cli/settings.json, admin_settings.json, or --sync-claude-permissions rules for blocking deny/ask entries.';
    return { status: 'PERMISSION_DENIED', exitCode: EXIT.PERMISSION_DENIED, error: permError };
  }
  // antigravity-cli#848 salvage: valid structured_output present on ERROR result without quota/auth/model/denial failure
  if (
    result?.status === 'ERROR'
    && structuredOutput !== null
    && typeof structuredOutput === 'object'
    && !QUOTA_RE.test(diagText)
    && !AUTH_RE.test(diagText)
    && !MODEL_UNAVAILABLE_RE.test(diagText)
  ) {
    if (parsedSchema) {
      const check = validateJsonSchema(structuredOutput, parsedSchema);
      if (check.valid) {
        return {
          status: 'SUCCESS',
          exitCode: EXIT.SUCCESS,
          error: null,
          warning: 'Salvaged valid structured_output from ERROR result (antigravity-cli#848 workaround)',
        };
      }
      return {
        status: 'SCHEMA_VALIDATION_FAILED',
        exitCode: EXIT.AGY_FAILED,
        error: `Structured output failed local --json-schema validation: ${check.errors.join('; ')}`,
        schemaErrors: check.errors,
      };
    }
    return {
      status: 'SUCCESS',
      exitCode: EXIT.SUCCESS,
      error: null,
      warning: 'Salvaged valid structured_output from ERROR result (antigravity-cli#848 workaround)',
    };
  }
  if (result?.status !== 'SUCCESS' || agyError != null || !hasOutput) {
    if (QUOTA_RE.test(diagText)) {
      return {
        status: 'QUOTA_EXHAUSTED',
        exitCode: EXIT.QUOTA_EXHAUSTED,
        error: `${agyError?.message || 'Quota or spend cap exhausted'}. Hint: ${QUOTA_HINT} Then switch models or wait for the reset.`,
      };
    }
    if (AUTH_RE.test(diagText)) {
      const baseMsg = agyError?.message || 'Authentication required';
      const foundUrl = authUrl || AUTH_URL_RE.exec(diagText)?.[0] || null;
      const urlPart = foundUrl && !baseMsg.includes(foundUrl) ? ` (${foundUrl})` : '';
      return {
        status: 'AUTH_REQUIRED',
        exitCode: EXIT.AUTH_REQUIRED,
        error: `${baseMsg}${urlPart}. Hint: Run "agy login" in an interactive terminal to authenticate.`,
        authUrl: foundUrl,
      };
    }
    if (MODEL_UNAVAILABLE_RE.test(diagText)) {
      return { status: 'MODEL_UNAVAILABLE', exitCode: EXIT.MODEL_UNAVAILABLE, error: agyError?.message || 'Requested model unavailable' };
    }
  }
  if (childExitCode === 0 && !hasOutput && result?.status !== 'ERROR') {
    return { status: 'EMPTY_RESPONSE', exitCode: EXIT.EMPTY_RESPONSE, error: 'agy exited 0 without response or structured output. Hint: Retry, narrow the prompt, or run /agy-doctor.' };
  }
  if (result?.status === 'SUCCESS' && hasOutput && (childExitCode === 0 || salvaged)) {
    if (parsedSchema) {
      const check = validateJsonSchema(structuredOutput, parsedSchema);
      if (!check.valid) {
        return {
          status: 'SCHEMA_VALIDATION_FAILED',
          exitCode: EXIT.AGY_FAILED,
          error: `Structured output failed local --json-schema validation: ${check.errors.join('; ')}`,
          schemaErrors: check.errors,
        };
      }
    }
    return { status: 'SUCCESS', exitCode: EXIT.SUCCESS, error: null };
  }
  if (spawnError?.code === 'ENOENT') return { status: 'AGY_MISSING', exitCode: EXIT.AGY_MISSING, error: spawnError.message };
  if (hostSandboxDenied) {
    return { status: 'AGY_FAILED', exitCode: EXIT.AGY_FAILED, error: 'HOST_SANDBOX_DENIED: host blocked access to Antigravity CLI state directory' };
  }
  if (childExitCode === 137 && !timeoutKind && !timedOut && !canceled && !autoUnavailable && !salvaged) {
    return {
      status: 'EXTERNAL_KILL_OR_OOM',
      exitCode: EXIT.AGY_FAILED,
      error: 'agy process terminated with exit code 137 (SIGKILL — external kill or out-of-memory killer)',
    };
  }
  if (parsedSchema && structuredOutput !== null) {
    const check = validateJsonSchema(structuredOutput, parsedSchema);
    if (!check.valid) {
      return {
        status: 'SCHEMA_VALIDATION_FAILED',
        exitCode: EXIT.AGY_FAILED,
        error: `Structured output failed local --json-schema validation: ${check.errors.join('; ')}`,
        schemaErrors: check.errors,
      };
    }
  }
  return {
    status: 'AGY_FAILED',
    exitCode: EXIT.AGY_FAILED,
    error: agyError?.message || resultErrorStr || spawnError?.message || stderrText.trim() || `agy exited with code ${childExitCode}. Hint: ${DOCTOR_HINT}`,
  };
}

export async function runAgyTurn(resolved, agyArgs, promptText, opts, absCwd, cleanEnv, hooks = {}) {
  return new Promise((resolve) => {
    const warnings = [];
    const st = {
      conversationId: null, model: null, agyVersion: null, stepsSeen: 0, result: null, agyError: null,
      hostSandboxDenied: false, autoUnavailable: false, autoUnavailableReason: null,
      initSeen: false, initMode: null, initMissing: false, promptDispatched: false, toolActionsSeen: 0,
      authRequired: false, authUrl: null, dispatched: false,
      canceled: false, timedOut: false, timeoutKind: null, salvaged: false,
      childExitCode: null, childSignal: null, spawnError: null, stderr: '', warnings,
    };
    let finished = false, killPromise = null, stdoutBytes = 0, stdoutCapped = false;
    let outBuf = '', outLineBytes = 0, dropLine = false, errBuf = '';
    let stderrHead = '', stderrTail = '', stderrTruncated = false;
    let initNotified = false;
    const outDec = new StringDecoder('utf8'), errDec = new StringDecoder('utf8');
    let stallTimer = null, wallTimer = null, drainTimer = null, salvageTimer = null, cancelPollTimer = null;
    let promptGateTimer = null, initTimer = null;

    const envSalvage = isTestIsolation(cleanEnv) && cleanEnv.AGY_TEST_SALVAGE_MS ? Number(cleanEnv.AGY_TEST_SALVAGE_MS) : NaN;
    const salvageMs = Number.isFinite(opts.salvageTimeoutMs)
      ? opts.salvageTimeoutMs
      : (Number.isFinite(envSalvage) && envSalvage > 0 ? envSalvage : 5000);

    const appendStderr = (str) => {
      if (!str) return;
      if (!stderrTruncated) {
        if (stderrHead.length + str.length <= MAX_STDERR_HEAD_BYTES) {
          stderrHead += str;
          return;
        }
        const take = MAX_STDERR_HEAD_BYTES - stderrHead.length;
        stderrHead += str.slice(0, take);
        stderrTruncated = true;
        const rest = str.slice(take);
        stderrTail = rest.length > MAX_STDERR_TAIL_BYTES ? rest.slice(-MAX_STDERR_TAIL_BYTES) : rest;
      } else {
        stderrTail += str;
        if (stderrTail.length > MAX_STDERR_TAIL_BYTES) {
          stderrTail = stderrTail.slice(-MAX_STDERR_TAIL_BYTES);
        }
      }
    };

    const child = spawn(resolved.command, [...resolved.prefixArgs, ...agyArgs], {
      cwd: absCwd, env: cleanEnv, shell: false, windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32',
    });

    if (typeof child.pid === 'number' && child.pid > 0 && typeof hooks.onChildPid === 'function') {
      try { hooks.onChildPid(child.pid, Date.now()); } catch {}
    }

    const armDrainTimer = () => {
      if (!finished && !drainTimer) {
        drainTimer = setTimeout(finalize, 500);
        drainTimer.unref?.();
      }
    };

    const triggerKill = () => {
      if (!killPromise) {
        if (promptGateTimer) { clearTimeout(promptGateTimer); promptGateTimer = null; }
        killPromise = killProcessTree(child).finally(() => armDrainTimer());
      }
      return killPromise;
    };

    // Auto runs are gated on the stream's init event. AGY reports an
    // unavailable Auto mode on stderr and then an init event; the task is not
    // sent until init proves the session started in Auto, so a fallback cannot
    // complete a tool action first. A brief settle window catches a fallback
    // warning written just before init on a separate file descriptor.
    const envGate = isTestIsolation(cleanEnv) ? Number(cleanEnv.AGY_TEST_PROMPT_GATE_MS ?? 0) : NaN;
    const promptGateMs = Number.isFinite(envGate) && envGate >= 0 ? envGate : 300;
    const initTimeoutMs = isTestIsolation(cleanEnv) && cleanEnv.AGY_TEST_INIT_TIMEOUT_MS
      ? Number(cleanEnv.AGY_TEST_INIT_TIMEOUT_MS) : 30000;

    // Once any stop has begun (init timeout, Auto fallback, cancel, stall or
    // wall timeout, auth prompt, stdout cap) the task must never be sent, even
    // if a late init event arrives while the kill is still running.
    const stopRequested = () => Boolean(
      killPromise || finished || st.autoUnavailable || st.canceled || st.initMissing || st.timedOut || st.authRequired,
    );

    const sendPrompt = () => {
      if (st.promptDispatched || stopRequested()) return;
      st.promptDispatched = true;
      child.stdin.write(`${JSON.stringify({ event: 'user', message: { content: promptText } })}\n`);
      child.stdin.end();
    };

    const gatePromptAfterInit = () => {
      if (opts.readOnly || st.promptDispatched || promptGateTimer || stopRequested()) return;
      promptGateTimer = setTimeout(() => {
        promptGateTimer = null;
        sendPrompt();
      }, promptGateMs);
      promptGateTimer.unref?.();
    };

    if (!opts.readOnly) {
      initTimer = setTimeout(() => {
        initTimer = null;
        if (!st.initSeen && !finished && !st.autoUnavailable) {
          st.initMissing = true;
          void triggerKill();
        }
      }, initTimeoutMs);
      initTimer.unref?.();
    }

    const checkLiveAuthRequired = (text) => {
      if (!text || st.result?.status === 'SUCCESS') return;
      if (st.authRequired) {
        if (!st.authUrl) {
          const urlMatch = AUTH_URL_RE.exec(text);
          if (urlMatch) st.authUrl = urlMatch[0];
        }
        return;
      }
      if (LIVE_AUTH_REQUIRED_RE.test(text)) {
        st.authRequired = true;
        const urlMatch = AUTH_URL_RE.exec(text) || AUTH_URL_RE.exec(stderrTail || stderrHead);
        if (urlMatch) st.authUrl = urlMatch[0];
        void triggerKill();
      }
    };

    const resetStall = () => {
      if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
      if (opts.stallTimeout > 0 && !finished && !salvageTimer) {
        stallTimer = setTimeout(() => { st.timedOut = true; st.timeoutKind = 'stall'; void triggerKill(); }, opts.stallTimeout * 1000);
        stallTimer.unref?.();
      }
    };

    const handleStdoutLine = (line) => {
      const trimmed = line.replace(/\r$/, '').trim();
      if (!trimmed) return;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        checkLiveAuthRequired(trimmed);
        return;
      }
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return;
      ev = normalizeStreamEvent(ev);
      const kind = ev.event ?? ev.type;
      if (ev.conversation_id || ev.conversationId) st.conversationId = ev.conversation_id || ev.conversationId;
      if (ev.model) st.model = ev.model;
      if (typeof ev.agy_version === 'string' || typeof ev.version === 'string') {
        const parsed = parseSemver(ev.agy_version || ev.version);
        if (parsed) st.agyVersion = parsed.raw;
      }
      if (kind === 'init' && st.conversationId && !initNotified) {
        initNotified = true;
        if (typeof hooks.onInit === 'function') {
          try { hooks.onInit(st.conversationId, ev); } catch {}
        }
      }
      const mode = reportedAgentMode(ev);
      if (kind === 'init') {
        // The documented stream-json init payload carries no mode field, so a
        // mode-less init is accepted; a reported mode other than auto is not.
        // The first reported value is kept for provenance.
        if (!st.initSeen || (st.initMode === null && mode)) st.initMode = mode;
        st.initSeen = true;
        if (initTimer) { clearTimeout(initTimer); initTimer = null; }
      }
      if (!opts.readOnly && kind === 'init' && mode && mode.toLowerCase() !== 'auto') {
        st.autoUnavailable = true;
        st.autoUnavailableReason = `agy init reported mode "${mode}" instead of "auto"`;
        if (promptGateTimer) { clearTimeout(promptGateTimer); promptGateTimer = null; }
        void triggerKill();
        return;
      }
      if (!opts.readOnly && kind === 'init') gatePromptAfterInit();
      if (kind === 'step_update') {
        st.stepsSeen += 1;
        const stepType = String(ev.step_type ?? ev.step_update?.step_type ?? '').toLowerCase();
        if (stepType === 'tool' || ev.tool_name || ev.step_update?.tool_name) st.toolActionsSeen += 1;
      }
      if (typeof hooks.onEvent === 'function') {
        try { hooks.onEvent(ev, st.stepsSeen); } catch {}
      }
      if (kind === 'result') {
        st.result = ev;
        const hasOut = (typeof ev.response === 'string' && ev.response.trim().length > 0) || ev.structured_output != null;
        const denied = Array.isArray(ev.denied_actions) && ev.denied_actions.length > 0;
        if (ev.status === 'SUCCESS' && hasOut && !denied && !salvageTimer && !finished) {
          if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
          if (wallTimer) { clearTimeout(wallTimer); wallTimer = null; }
          salvageTimer = setTimeout(() => {
            if (!finished) {
              st.salvaged = true;
              warnings.push('Salvaged SUCCESS result after post-result process exit hang');
              void triggerKill();
            }
          }, salvageMs);
          salvageTimer.unref?.();
        } else if (ev.status !== 'SUCCESS') {
          const evText = [
            typeof ev.error === 'string' ? ev.error : '',
            typeof ev.message === 'string' ? ev.message : '',
          ].filter(Boolean).join('\n');
          if (evText) checkLiveAuthRequired(evText);
        }
      } else if (ev.status !== 'SUCCESS') {
        const evText = [
          typeof ev.error === 'string' ? ev.error : '',
          typeof ev.message === 'string' ? ev.message : '',
        ].filter(Boolean).join('\n');
        if (evText) checkLiveAuthRequired(evText);
      }
    };

    const inspectStderr = (line) => {
      const m = /AGY_ERROR:\s*(\{.*\})/.exec(line);
      if (m) { try { st.agyError = JSON.parse(m[1]); } catch {} }
      if (HOST_SANDBOX_RE.test(line) && AGY_STATE_DIR_RE.test(line)) st.hostSandboxDenied = true;
      // Before any step, any fallback wording is fatal. After work has started,
      // only an explicit warning line is trusted; a tool's own output may
      // mention the same words without meaning the session changed mode.
      const explicitWarning = /^\s*warning:\s*(?:--mode[\s=]+auto\s+is\s+not\s+available|.*(?:continues?|continuing|falls?\s+back|falling\s+back)\s+.*default\s+mode)/i.test(line);
      const fallback = AUTO_UNAVAILABLE_PATTERNS.some((re) => re.test(line));
      if (!opts.readOnly && !st.autoUnavailable && (st.stepsSeen === 0 ? fallback : explicitWarning)) {
        st.autoUnavailable = true;
        st.autoUnavailableReason = line.trim();
        if (promptGateTimer) { clearTimeout(promptGateTimer); promptGateTimer = null; }
        void triggerKill();
      }
      checkLiveAuthRequired(line);
    };

    const finalize = () => {
      if (finished) return;
      finished = true;
      for (const t of [stallTimer, wallTimer, drainTimer, salvageTimer, promptGateTimer, initTimer]) if (t) clearTimeout(t);
      if (cancelPollTimer) { clearInterval(cancelPollTimer); cancelPollTimer = null; }
      stallTimer = wallTimer = drainTimer = salvageTimer = null;
      promptGateTimer = initTimer = null;
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);

      // Flush stderr BEFORE stdout so trailing stderr diagnostics are inspected before final stdout events
      const tailErr = errDec.end();
      if (tailErr) {
        appendStderr(tailErr);
        errBuf += tailErr;
      }
      if (errBuf) {
        for (const line of errBuf.split('\n')) if (line) inspectStderr(line);
        errBuf = '';
      }
      st.stderr = stderrTruncated ? `${stderrHead}\n...[stderr truncated]...\n${stderrTail}` : stderrHead;

      const tailOut = outDec.end();
      if (tailOut && !stdoutCapped && !dropLine) outBuf += tailOut;
      if (outBuf && !stdoutCapped && !dropLine) handleStdoutLine(outBuf);
      outBuf = '';

      if (st.authRequired && !st.authUrl) {
        const urlMatch = AUTH_URL_RE.exec(st.stderr);
        if (urlMatch) st.authUrl = urlMatch[0];
      }

      try { child.stdin?.destroy(); } catch {}
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      resolve(st);
    };

    const onSignal = () => {
      if (cancelPollTimer) { clearInterval(cancelPollTimer); cancelPollTimer = null; }
      st.canceled = true;
      void triggerKill();
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    const cancelFile = hooks.cancelFile || null;
    if (cancelFile) {
      const checkCancelFile = () => {
        if (finished || st.canceled) return;
        try {
          if (fs.existsSync(cancelFile)) onSignal();
        } catch {}
      };
      checkCancelFile();
      cancelPollTimer = setInterval(checkCancelFile, CANCEL_POLL_INTERVAL_MS);
      cancelPollTimer.unref?.();
    }

    resetStall();
    if (opts.timeout?.outerWallMs > 0) {
      wallTimer = setTimeout(() => { st.timedOut = true; st.timeoutKind = 'wall'; void triggerKill(); }, opts.timeout.outerWallMs);
      wallTimer.unref?.();
    }

    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        if (!stdoutCapped) {
          stdoutCapped = true;
          outBuf = '';
          dropLine = true;
          st.agyError = {
            code: 'STDOUT_CAPPED',
            message: `agy stdout exceeded the ${MAX_STDOUT_BYTES}-byte cap; run aborted`,
          };
          warnings.push(`stdout exceeded ${MAX_STDOUT_BYTES} bytes; further output ignored and the run was terminated`);
          // The completion line is gone; letting the child keep spending
          // quota cannot produce a result.
          void triggerKill();
        }
        return;
      }
      resetStall();
      const str = outDec.write(chunk);
      if (st.authRequired && !st.authUrl) {
        const urlMatch = AUTH_URL_RE.exec(str);
        if (urlMatch) st.authUrl = urlMatch[0];
      }
      let start = 0;
      for (let idx = str.indexOf('\n'); idx !== -1; idx = str.indexOf('\n', start)) {
        const piece = str.slice(start, idx);
        if (!dropLine) {
          outLineBytes += Buffer.byteLength(piece, 'utf8');
          if (outLineBytes > MAX_LINE_BYTES) warnings.push('Skipped NDJSON line exceeding 8 MiB limit');
          else handleStdoutLine(outBuf + piece);
          outBuf = '';
        }
        outLineBytes = 0; dropLine = false; start = idx + 1;
      }
      const rem = str.slice(start);
      if (rem && !dropLine) {
        outLineBytes += Buffer.byteLength(rem, 'utf8');
        if (outLineBytes > MAX_LINE_BYTES) { dropLine = true; outBuf = ''; warnings.push('Skipped NDJSON line exceeding 8 MiB limit'); }
        else outBuf += rem;
      }
      if (outBuf && !dropLine && LIVE_AUTH_REQUIRED_RE.test(outBuf)) {
        checkLiveAuthRequired(outBuf);
      }
    });

    child.stderr.on('data', (chunk) => {
      resetStall();
      const str = errDec.write(chunk);
      appendStderr(str);
      if (st.authRequired && !st.authUrl) {
        const urlMatch = AUTH_URL_RE.exec(str);
        if (urlMatch) st.authUrl = urlMatch[0];
      }
      errBuf += str;
      const lines = errBuf.split('\n');
      errBuf = lines.pop() ?? '';
      if (errBuf.length > MAX_STDERR_TAIL_BYTES) errBuf = errBuf.slice(-4096);
      for (const line of lines) inspectStderr(line);
      if (errBuf) {
        if (!opts.readOnly && st.stepsSeen === 0 && !st.autoUnavailable) inspectStderr(errBuf);
        else checkLiveAuthRequired(errBuf);
      }
    });

    child.on('spawn', () => { st.dispatched = true; });
    child.on('error', (err) => { st.spawnError = err; finalize(); });
    child.on('exit', (code, signal) => {
      st.childExitCode = code; st.childSignal = signal;
      armDrainTimer();
    });
    child.on('close', (code, signal) => {
      if (st.childExitCode === null) st.childExitCode = code;
      if (st.childSignal === null) st.childSignal = signal;
      finalize();
    });

    child.stdin.on('error', () => {});
    if (typeof child.pid === 'number' && child.pid > 0) {
      st.dispatched = true;
    }
    if (opts.readOnly) sendPrompt();
  });
}

export function parseModelsOutput(rawText) {
  const cleaned = String(rawText || '').replace(ANSI_ESCAPE_RE, '');
  const models = [];
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^Fetching available models/i.test(line) || /^Available models:?$/i.test(line) || /^[-=]+$/.test(line)) continue;
    const pair = /^([A-Za-z0-9][A-Za-z0-9._:/-]*)(?:\t+|\s{2,})(.+)$/.exec(line);
    if (pair) models.push({ slug: pair[1], name: pair[2].trim() });
    else if (!/\s/.test(line) && /[-_/.]/.test(line)) models.push({ slug: line, name: line });
    else models.push({ slug: null, name: line });
  }
  return models;
}

function makeEnvelope(fields) {
  return {
    ok: false, status: 'AGY_FAILED', exit_code: EXIT.AGY_FAILED, mode: null,
    conversation_id: null, model: null, response: null, structured_output: null,
    denied_actions: [], finished_reason: null, usage: null, duration_ms: 0,
    dispatched: false, changed_files: null, error: null, agy_error: null, warnings: [], ...fields,
  };
}

function tryParseJsonFromResponse(text) {
  if (typeof text !== 'string') return { ok: false, value: null };
  let trimmed = text.trim();
  if (!trimmed) return { ok: false, value: null };
  const fence = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  if (fence) {
    trimmed = fence[1].trim();
  }
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false, value: null };
  }
}

export async function cmdRun(argv) {
  const startedAt = Date.now();
  const opts = parseRunArgs(argv);
  const absCwd = validateDirectoryPath(opts.cwd, '--cwd');
  if (opts.isolated && opts.diff) {
    fail(
      '--diff cannot be combined with --isolated: the diff is built from the original repository and can include instruction files the isolated snapshot strips.',
      EXIT.USAGE_ERROR,
      'USAGE_ERROR',
    );
  }
  const absAddDirs = opts.addDirs.map((d) => validateDirectoryPath(d, '--add-dir'));
  const validatedSchema = opts.jsonSchema !== null ? loadAndValidateJsonSchema(opts.jsonSchema) : null;
  const parsedSchema = validatedSchema !== null ? JSON.parse(validatedSchema) : null;

  const preWarnings = [];
  const homeDir = getEffectiveHomeDir();
  const pluginCfg = loadPluginUserConfig({
    cwd: absCwd,
    env: process.env,
    homeDir,
    includeProjectSettings: !opts.isolated,
  });
  if (pluginCfg.warnings.length > 0) {
    preWarnings.push(...pluginCfg.warnings);
  }

  if (!opts.explicit.model && pluginCfg.resolved.default_model) {
    opts.model = pluginCfg.resolved.default_model;
  }
  if (!opts.explicit.effort && pluginCfg.resolved.default_effort) {
    // An explicit model may already name its effort. The configured default
    // applies only when the model leaves effort open; a model that encodes a
    // different level wins over the default, while an explicit --effort still
    // conflicts.
    const defaultRec = opts.model
      ? reconcileModelAndEffort(opts.model, pluginCfg.resolved.default_effort)
      : { conflict: false };
    if (defaultRec.conflict) {
      preWarnings.push(
        `Ignored default_effort "${pluginCfg.resolved.default_effort}" because model "${opts.model}" encodes a different effort`,
      );
    } else {
      opts.effort = pluginCfg.resolved.default_effort;
    }
  }
  if (!opts.explicit.transport) {
    opts.transport = pluginCfg.resolved.default_transport;
  }
  if (!opts.explicit.timeout && pluginCfg.parsed.timeout) {
    opts.timeout = pluginCfg.parsed.timeout;
  }
  if (!opts.explicit.stallTimeout) {
    opts.stallTimeout = pluginCfg.parsed.stall_timeout;
  }
  if (!opts.explicit.digestWarnChars) {
    opts.digestWarnChars = pluginCfg.parsed.digest_warn_chars;
  }
  if (!opts.explicit.redact) {
    opts.redact = pluginCfg.resolved.default_redact;
  }
  if (!opts.explicit.noJournal) {
    opts.noJournal = !pluginCfg.resolved.default_journal;
  }
  if (!opts.explicit.agent && pluginCfg.resolved.default_agent) {
    opts.agent = pluginCfg.resolved.default_agent;
  }
  if (!opts.explicit.syncClaudePermissions) {
    opts.syncClaudePermissions = pluginCfg.resolved.sync_claude_permissions;
  }

  // Checked after config merges so --transport acp from userConfig/settings
  // cannot carry read-only, isolated, diff, or permission-sync into a transport
  // that cannot apply AGY's --settings policy.
  if (opts.transport === 'acp' && (opts.readOnly || opts.syncClaudePermissions !== 'off')) {
    const acpSource = opts.explicit.transport
      ? 'explicit --transport acp flag'
      : 'userConfig / CLAUDE_PLUGIN_OPTION_DEFAULT_TRANSPORT';
    fail(
      `ACP transport cannot enforce the --settings-based read-only or permission-sync policy (transport set via ${acpSource}). Hint: Pass --transport stream-json for --read-only, --isolated, --diff, or --sync-claude-permissions.`,
      EXIT.USAGE_ERROR,
      'USAGE_ERROR',
    );
  }

  let syncedPerms = null;
  if (opts.syncClaudePermissions !== 'off') {
    const effPlatform = (isTestIsolation(process.env) && process.env.AGY_TEST_PLATFORM)
      ? process.env.AGY_TEST_PLATFORM
      : process.platform;
    syncedPerms = loadClaudePermissions({
      cwd: absCwd,
      env: process.env,
      homeDir,
      mode: opts.syncClaudePermissions,
      readOnly: opts.readOnly,
      includeProjectSettings: !opts.isolated,
      platform: effPlatform,
    });
    if (syncedPerms.warnings.length > 0) {
      preWarnings.push(...syncedPerms.warnings);
    }
  }

  if (opts.model) {
    const rec = reconcileModelAndEffort(opts.model, opts.effort);
    if (rec.conflict) fail(rec.error, EXIT.USAGE_ERROR, 'USAGE_ERROR');
    opts.model = rec.model;
    opts.effort = rec.effort;
    if (rec.note) preWarnings.push(rec.note);
  }

  const promptText = await loadPromptText(opts);
  const cacheDir = resolveCacheDirForIo();
  const journalCacheDir = !opts.noJournal ? cacheDir : null;

  let resumedFrom = null;
  if (opts.resumeLast) {
    const lastEntry = cacheDir ? findLastRun(cacheDir, absCwd) : null;
    const lastId = lastEntry?.conversation_id ?? lastEntry?.conversationId ?? null;
    if (!lastId) {
      fail(
        `No previous conversation found for --resume-last in ${absCwd}. Hint: Run a task in this directory with journaling enabled first, or pass --resume <conversation_id>.`,
        EXIT.USAGE_ERROR,
        'USAGE_ERROR',
      );
    }
    opts.resume = lastId;
    resumedFrom = 'resume-last';
    const currentMode = opts.readOnly ? 'read-only' : 'auto';
    if (lastEntry?.mode && lastEntry.mode !== currentMode) {
      preWarnings.push(
        `--resume-last is resuming conversation "${lastId}" in "${currentMode}" mode, whereas the prior run used "${lastEntry.mode}" mode`,
      );
    }
  }

  let convLock = null;
  const lockDir = cacheDir || journalCacheDir;
  if (opts.resume && lockDir) {
    convLock = acquireConversationLock(lockDir, opts.resume);
    if (!convLock.acquired) {
      fail(
        `Conversation "${opts.resume}" is already active (PID ${convLock.ownerPid ?? 'unknown'}, started ${convLock.startedAt ?? 'unknown'})`,
        EXIT.USAGE_ERROR,
        'USAGE_ERROR',
      );
    }
  }

  const runId = crypto.randomUUID();
  let journalRecorded = false;
  const recordJournalInit = (cid) => {
    if (!journalCacheDir || journalRecorded || !cid) return;
    journalRecorded = true;
    try {
      appendRunEntry(journalCacheDir, {
        run_id: runId,
        conversation_id: cid,
        cwd: absCwd,
        mode: opts.readOnly ? 'read-only' : 'auto',
        transport: opts.transport,
        model: opts.model,
        status: 'RUNNING',
      });
    } catch {}
  };

  let isolatedSnap = null;
  let progressTracker = null;
  let streamProgress = null;

  try {
    const resolved = resolveAgyBinary();
    const cleanEnv = buildCleanEnv();
    const absCancelFile = opts.cancelFile !== null ? validateFilePath(opts.cancelFile, '--cancel-file') : null;

    if (opts.model) {
      const familyRequest = parseModelFamilyAlias(opts.model);
      const catalog = getModelCatalog(resolved, cleanEnv, cacheDir, homeDir, {
        cacheOnly: !familyRequest,
      });
      if (catalog && !catalog.ok) fail(catalog.error, catalog.exit_code, catalog.status);
      if (catalog) {
        const aliasRes = resolveModelAlias(opts.model, catalog.models, { effort: opts.effort });
        if (familyRequest && !aliasRes.matched) {
          fail(`AGY model family "${opts.model}" was not found in the model catalog. Run /agy-models --refresh to see available models.`, EXIT.MODEL_UNAVAILABLE, 'MODEL_UNAVAILABLE');
        }
        if (aliasRes.matched) {
          const resolvedName = aliasRes.id || aliasRes.name;
          if (resolvedName && resolvedName !== opts.model) {
            preWarnings.push(`Resolved model "${opts.model}" -> "${resolvedName}" (${aliasRes.matchType})`);
            opts.model = resolvedName;
            if (opts.effort) {
              const rec2 = reconcileModelAndEffort(opts.model, opts.effort);
              if (rec2.conflict) fail(rec2.error, EXIT.USAGE_ERROR, 'USAGE_ERROR');
              opts.model = rec2.model;
              opts.effort = rec2.effort;
              if (rec2.note) preWarnings.push(rec2.note);
            }
          }
        }
      }
    }

    let agyVersion = null;
    if (!opts.readOnly) {
      const { version, verRes, viaHelp } = readAgyVersion(resolved, cleanEnv, 10000);
      if (verRes.error?.code === 'ENOENT') fail(verRes.error.message, EXIT.AGY_MISSING, 'AGY_MISSING');
      if (!version) {
        const detail = (verRes.stderr || verRes.stdout || '').trim() || verRes.error?.message || verRes.status;
        fail(`agy --version failed: ${detail}. Hint: ${DOCTOR_HINT}`, EXIT.AUTO_UNAVAILABLE, 'AUTO_UNAVAILABLE');
      }
      if (viaHelp) preWarnings.push('agy --version was rejected; version read from agy --help');
      agyVersion = version.raw;
      const support = evaluateAutoSupport(version);
      if (!support.supported) fail(support.reason, EXIT.AUTO_UNAVAILABLE, 'AUTO_UNAVAILABLE');
      const autoProbe = loadAutoAvailability(resolved, cleanEnv, cacheDir, homeDir);
      if (autoProbe && autoProbe.auto_available === false) {
        const reason = autoProbe.auto_reason || 'Auto mode reported unavailable by agy /config';
        fail(`${reason}. Hint: ${DOCTOR_HINT} Or use --read-only.`, EXIT.AUTO_UNAVAILABLE, 'AUTO_UNAVAILABLE');
      }
    }

    if (opts.readOnly || opts.syncClaudePermissions !== 'off') {
      const capabilities = loadCliCapabilities(resolved, cleanEnv, cacheDir, homeDir);
      if (capabilities && !capabilities.help_ok) {
        fail(
          'Could not read `agy --help`, so --settings support cannot be confirmed for read-only or permission-sync mode. Fix the CLI installation, or set CLAUDE_AGY_SKIP_CAPABILITY_PROBE=1 if this build is known to support --settings.',
          EXIT.CLI_FLAG_ERROR,
          'CLI_FLAG_ERROR',
        );
      }
      if (capabilities && !capabilities.has_settings) {
        fail(
          'This agy build does not expose --settings; read-only and permission-sync modes require it to set write/command gating. Upgrade agy or run without those modes.',
          EXIT.CLI_FLAG_ERROR,
          'CLI_FLAG_ERROR',
        );
      }
    }

    let effectivePrompt = promptText;
    let diffSummary = null;
    if (opts.diff) {
      let diffCtx;
      try {
        diffCtx = collectGitDiffContext({ cwd: absCwd, baseRef: opts.diffBaseRef, gitEnv: cleanEnv });
      } catch (err) {
        fail(err?.message || String(err), EXIT.USAGE_ERROR, 'USAGE_ERROR');
      }
      if (diffCtx.git_missing) {
        fail('git is not installed or not found on PATH (--diff requires git)', EXIT.USAGE_ERROR, 'USAGE_ERROR');
      }
      if (!diffCtx.is_git_repo) {
        fail(`--diff requires --cwd to be inside a git repository: ${absCwd}`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
      }
      diffSummary = {
        included_untracked_count: diffCtx.included_untracked.length,
        skipped_count: diffCtx.skipped_files.length,
        truncated: Boolean(diffCtx.truncated),
        bytes: diffCtx.bytes,
      };
      if (!diffCtx.diff_text) {
        preWarnings.push('No git diff changes detected');
      }
      if (diffCtx.truncated) {
        preWarnings.push('Repository diff context was truncated to fit byte budget');
      }
      if (diffCtx.skipped_files.length > 0) {
        preWarnings.push(`Skipped ${diffCtx.skipped_files.length} untracked file(s) while building --diff context`);
      }
      const diffTag = diffCtx.base_ref ? `<diff base="${diffCtx.base_ref}">` : '<diff>';
      const diffBlock = [
        '<repository_context>',
        diffTag,
        diffCtx.diff_text || '(no changes detected)',
        '</diff>',
        '</repository_context>',
      ].join('\n');
      effectivePrompt = `${diffBlock}\n\n${promptText}`;
    }

    let execCwd = absCwd;
    let preGit = null;
    if (opts.isolated) {
      isolatedSnap = createIsolatedSnapshot({ cwd: absCwd, gitEnv: cleanEnv });
      execCwd = isolatedSnap.snapshotDir;
    } else if (!opts.noGitDiff) {
      preGit = snapshotGitWorkspace(absCwd);
    }

    if (opts.progressFile !== null) {
      progressTracker = createProgressTracker(opts.progressFile, {
        mode: opts.readOnly ? 'read-only' : 'auto',
        transport: opts.transport,
        conversationId: opts.resume,
        model: opts.model,
      });
      progressTracker.start();
    }

    streamProgress = createStreamProgressEmitter(opts.streamProgress, {
      mode: opts.readOnly ? 'read-only' : 'auto',
      transport: opts.transport,
      conversationId: opts.resume,
      model: opts.model,
    }, process.env);
    streamProgress.start();

    let run;
    if (opts.transport === 'acp') {
      const acpSettings = readJsonFileSafe(path.join(getEffectiveHomeDir(), '.gemini', 'antigravity-cli', 'settings.json'));
      const acpDenyAsk = (Array.isArray(acpSettings?.permissions?.deny) ? acpSettings.permissions.deny.length : 0)
        + (Array.isArray(acpSettings?.permissions?.ask) ? acpSettings.permissions.ask.length : 0);
      if (acpDenyAsk > 0) {
        preWarnings.push(`ACP did not apply ${acpDenyAsk} permissions.deny/ask rule(s) from settings.json in testing; use stream-json when those rules must block commands.`);
      }
      if (parsedSchema) {
        preWarnings.push('--json-schema is validated locally after ACP response');
      }
      if (absAddDirs.length > 0) {
        preWarnings.push('ACP transport passes --add-dir at launch; the session itself is created in --cwd');
      }
      const { runAgyAcpTurn } = await import('./lib/acp.mjs');
      run = await runAgyAcpTurn({
        agyInvocation: resolved,
        cwd: execCwd,
        promptText: effectivePrompt,
        model: opts.model,
        effort: opts.effort,
        resumeId: opts.resume,
        timeoutMs: opts.timeout ? opts.timeout.outerWallMs : 0,
        stallTimeoutMs: opts.stallTimeout * 1000,
        env: cleanEnv,
        onChildPid: (pid, startedAtMs) => streamProgress?.emitChildPid(pid, startedAtMs),
        cancelFile: absCancelFile,
        addDirs: absAddDirs,
        agent: opts.agent,
        onProgress: (info) => {
          if (info?.sessionId) recordJournalInit(info.sessionId);
          progressTracker?.onAcpUpdate(info);
          streamProgress?.onAcpUpdate(info);
        },
        killProcessTree,
      });
      if (
        parsedSchema
        && run.result
        && run.result.structured_output == null
        && typeof run.result.response === 'string'
        && run.result.response.trim().length > 0
      ) {
        const extracted = tryParseJsonFromResponse(run.result.response);
        if (extracted.ok) {
          run.result.structured_output = extracted.value;
        }
      }
    } else {
      const agyArgs = buildAgyArgs(opts, execCwd, absAddDirs, validatedSchema, syncedPerms);
      run = await runAgyTurn(resolved, agyArgs, effectivePrompt, opts, execCwd, cleanEnv, {
        cancelFile: absCancelFile,
        onChildPid: (pid, startedAtMs) => streamProgress?.emitChildPid(pid, startedAtMs),
        onInit: (cid) => recordJournalInit(cid),
        onEvent: (ev, stepsSeen) => {
          progressTracker?.onStreamEvent(ev, stepsSeen);
          streamProgress?.onStreamEvent(ev, stepsSeen);
        },
      });
    }

    let changedFiles = null;
    if (!opts.noGitDiff) {
      if (isolatedSnap) {
        const isoDiff = isolatedSnap.diffAfter();
        changedFiles = {
          is_git_repo: false,
          isolated: true,
          added: isoDiff.added,
          modified: isoDiff.modified,
          deleted: isoDiff.deleted,
          head_changed: false,
          unexpected_in_readonly: Boolean(isoDiff.added.length || isoDiff.modified.length || isoDiff.deleted.length),
          stripped_paths: isolatedSnap.strippedPaths,
        };
      } else {
        const postGit = snapshotGitWorkspace(absCwd);
        changedFiles = diffGitSnapshots(preGit, postGit, opts.readOnly);
      }
    }

    const outcome = classifyOutcome({ ...run, parsedSchema, readOnly: opts.readOnly });
    let warnings = [...preWarnings, ...(run.warnings || [])];
    if (outcome.warning) warnings.push(outcome.warning);

    let responseText = typeof run.result?.response === 'string' && run.result.response.trim().length > 0
      ? run.result.response
      : null;
    let structuredOutput = run.result?.structured_output != null ? run.result.structured_output : null;
    let errorText = outcome.error;
    let agyErrorValue = run.agyError;
    let schemaErrorsValue = outcome.schemaErrors ?? null;
    let deniedActions = Array.isArray(run.result?.denied_actions) ? run.result.denied_actions : [];
    let authUrl = outcome.authUrl ?? null;

    if (opts.redact) {
      const stats = { count: 0, kinds: new Set() };
      if (authUrl) {
        const masked = redactAuthUrl(authUrl);
        if (masked !== authUrl) {
          stats.count += 1;
          stats.kinds.add('AUTH_URL_QUERY');
          if (errorText !== null) errorText = errorText.split(authUrl).join(masked);
          authUrl = masked;
        }
      }
      deniedActions = redactValueDeep(deniedActions, stats);
      warnings = redactValueDeep(warnings, stats);
      if (responseText !== null) {
        const r = redactSecrets(responseText);
        responseText = r.text;
        stats.count += r.redactionCount;
        for (const k of r.kinds) stats.kinds.add(k);
      }
      if (errorText !== null) {
        const r = redactSecrets(errorText);
        errorText = r.text;
        stats.count += r.redactionCount;
        for (const k of r.kinds) stats.kinds.add(k);
      }
      if (structuredOutput !== null) {
        structuredOutput = redactValueDeep(structuredOutput, stats);
      }
      if (agyErrorValue != null) {
        agyErrorValue = redactValueDeep(agyErrorValue, stats);
      }
      if (schemaErrorsValue != null) {
        schemaErrorsValue = redactValueDeep(schemaErrorsValue, stats);
      }
      if (stats.count > 0) {
        warnings.push(`Redacted ${stats.count} potential secret(s) (${[...stats.kinds].sort().join(', ')}) from output`);
      }
    }

    if (opts.digestWarnChars > 0 && responseText !== null && responseText.length > opts.digestWarnChars) {
      warnings.push(
        `Response length (${responseText.length} chars) exceeds --digest-warn-chars threshold (${opts.digestWarnChars}); consider summarizing or writing output to a file`,
      );
    }

    let responseNonce = null;
    if (opts.nonceFence && responseText !== null) {
      const fenced = wrapWithNonce(responseText);
      responseText = fenced.wrapped;
      responseNonce = { nonce: fenced.nonce, begin: fenced.beginMarker, end: fenced.endMarker };
    }

    const durationMs = Date.now() - startedAt;
    const finalConvId = run.result?.conversation_id ?? run.conversationId ?? null;
    const finalModel = run.result?.model ?? run.model ?? opts.model ?? null;
    const modeLabel = opts.readOnly ? 'read-only' : 'auto';

    const envelope = makeEnvelope({
      ok: outcome.exitCode === EXIT.SUCCESS,
      status: outcome.status,
      exit_code: outcome.exitCode,
      mode: modeLabel,
      conversation_id: finalConvId,
      model: finalModel,
      response: responseText,
      structured_output: structuredOutput,
      denied_actions: deniedActions,
      finished_reason: run.result?.finished_reason ?? null,
      usage: run.result?.usage ?? null,
      duration_ms: durationMs,
      dispatched: Boolean(run.dispatched),
      prompt_dispatched: Boolean(run.promptDispatched),
      ...(outcome.actionsBeforeKill ? { actions_before_kill: outcome.actionsBeforeKill } : {}),
      changed_files: changedFiles,
      error: errorText,
      agy_error: agyErrorValue,
      warnings,
      provenance: {
        agy_version: agyVersion ?? run.agyVersion ?? null,
        platform: process.platform,
        is_wsl: isWsl(),
        transport: opts.transport,
        mode: modeLabel,
        model: finalModel,
        ...(opts.agent ? { agent: opts.agent } : {}),
        ...(opts.transport !== 'acp' && !opts.readOnly ? { init_mode: run.initMode ?? null } : {}),
        ...(resumedFrom ? { resumed_from: resumedFrom } : {}),
        ...(diffSummary ? { diff_summary: diffSummary } : {}),
        ...(syncedPerms
          ? {
            claude_permissions_synced: {
              mode: syncedPerms.mode,
              allow_count: syncedPerms.allow.length,
              ask_count: syncedPerms.ask.length,
              deny_count: syncedPerms.deny.length,
              sources: syncedPerms.sources,
            },
          }
          : {}),
        cwd: absCwd,
        duration_ms: durationMs,
      },
    });

    if (schemaErrorsValue) {
      envelope.schema_errors = schemaErrorsValue;
    }
    if (authUrl) {
      envelope.auth_url = authUrl;
    }
    if (outcome.exitCode === EXIT.MODEL_UNAVAILABLE) {
      const availText = [run.stderr || '', outcome.error || '', run.agyError?.message || ''].join('\n');
      envelope.available_models = extractAvailableModels(availText);
    }
    if (opts.nonceFence) {
      envelope.response_nonce = responseNonce;
    }

    if (isWsl() && isWslWindowsMount(absCwd)) {
      envelope.warnings.push('Workspace is on a WSL /mnt/* Windows mount (9p bridge); expect slow I/O and permission caveats. Prefer a Linux-native path such as ~/...');
    }
    if (changedFiles?.error) {
      envelope.warnings.push(`Git workspace verification failed: ${changedFiles.error}`);
    }
    if (changedFiles?.unexpected_in_readonly) {
      envelope.warnings.push('Unexpected workspace file changes detected during --read-only run');
    }

    if (journalCacheDir) {
      const journalError = typeof envelope.error === 'string' && envelope.error.trim()
        ? (envelope.error.length > 240 ? `${envelope.error.slice(0, 237)}...` : envelope.error)
        : null;
      try {
        if (journalRecorded) {
          updateRunEntry(journalCacheDir, runId, {
            conversation_id: finalConvId,
            model: finalModel,
            status: envelope.status,
            exit_code: envelope.exit_code,
            duration_ms: durationMs,
            ...(journalError !== null ? { error: journalError } : {}),
          });
        } else if (finalConvId || run.dispatched) {
          appendRunEntry(journalCacheDir, {
            run_id: runId,
            conversation_id: finalConvId,
            cwd: absCwd,
            mode: modeLabel,
            transport: opts.transport,
            model: finalModel,
            status: envelope.status,
            exit_code: envelope.exit_code,
            duration_ms: durationMs,
            ...(journalError !== null ? { error: journalError } : {}),
          });
        }
      } catch {}
    }

    progressTracker?.finish(envelope.ok ? 'completed' : 'failed', {
      conversation_id: finalConvId,
      model: finalModel,
      last_event: envelope.status,
    });

    if (opts.outputFile !== null && (envelope.ok || envelope.response !== null || envelope.structured_output !== null)) {
      const outPath = path.resolve(opts.outputFile);
      try {
        atomicWriteFile(outPath, `${JSON.stringify(envelope, null, 2)}\n`);
      } catch (err) {
        envelope.warnings.push(`Failed to write --output-file (${outPath}): ${err.message}`);
      }
    }

    streamProgress?.emitDone({
      status: envelope.status,
      exit_code: envelope.exit_code,
      duration_ms: durationMs,
    });

    emitJson(envelope, opts.pretty);
    return outcome.exitCode;
  } finally {
    streamProgress?.stop();
    progressTracker?.stop();
    isolatedSnap?.cleanup();
    convLock?.release();
  }
}

function stripFormatFlags(rest, defaultPretty = false) {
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

export async function cmdModels(rest = []) {
  const { args, pretty } = stripFormatFlags(rest, Boolean(process.stdout.isTTY));
  let refresh = false;
  for (const tok of args) {
    if (tok === '--refresh') refresh = true;
    else fail(`Unexpected arguments for models: ${args.join(' ')}`);
  }
  const resolved = resolveAgyBinary();
  const catalog = getModelCatalog(resolved, buildCleanEnv(), resolveCacheDirForIo(), getEffectiveHomeDir(), { refresh });
  emitJson(catalog, pretty);
  return catalog.exit_code;
}

function getModelCatalog(resolved, cleanEnv, cacheDir, homeDir, { refresh = false, cacheOnly = false } = {}) {
  const cacheFile = cacheDir ? path.join(cacheDir, 'models-cache.json') : null;
  const fingerprint = cacheDir ? computeModelsFingerprint({ agyBinPath: resolved.displayPath, homeDir }) : null;

  if (cacheFile && !refresh) {
    const cached = loadModelsCache(cacheFile, fingerprint);
    if (cached) {
      return { ok: true, status: 'SUCCESS', exit_code: EXIT.SUCCESS, models: cached, cached: true, raw: null };
    }
  }

  if (cacheOnly) return null;
  const res = runQuickSync(resolved, ['models'], cleanEnv, 30000);
  if (res.error?.code === 'ENOENT') fail(res.error.message, EXIT.AGY_MISSING, 'AGY_MISSING');
  const raw = `${res.stdout || ''}`;
  const errText = `${res.stderr || ''}`.trim();
  if (res.error?.code === 'ETIMEDOUT') {
    return { ok: false, status: 'TIMEOUT', exit_code: EXIT.TIMEOUT, models: [], raw, error: 'agy models timed out' };
  }
  if (res.status !== 0) {
    const combined = `${raw}\n${errText}`;
    const sandboxDenied = HOST_SANDBOX_RE.test(errText) && AGY_STATE_DIR_RE.test(errText);
    const auth = !sandboxDenied && AUTH_RE.test(combined);
    const exitCode = auth ? EXIT.AUTH_REQUIRED : EXIT.AGY_FAILED;
    const status = auth ? 'AUTH_REQUIRED' : 'AGY_FAILED';
    const baseErr = sandboxDenied
      ? 'HOST_SANDBOX_DENIED: host blocked access to Antigravity CLI state directory'
      : (errText || res.error?.message || `agy models exited ${res.status}`);
    const error = auth ? `${baseErr}. Hint: Run "agy login" in an interactive terminal to authenticate.` : baseErr;
    return { ok: false, status, exit_code: exitCode, models: [], raw, error };
  }
  const parsedModels = parseModelsOutput(raw);
  if (cacheFile && fingerprint && parsedModels.length > 0) {
    try { saveModelsCache(cacheFile, fingerprint, parsedModels); } catch {}
  }
  return { ok: true, status: 'SUCCESS', exit_code: EXIT.SUCCESS, models: parsedModels, cached: false, raw };
}

export async function cmdRuns(rest = []) {
  const { args, pretty } = stripFormatFlags(rest, Boolean(process.stdout.isTTY));
  let cwdFilter = null;
  let statusFilter = null;
  let limit = 20;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (!tok.startsWith('-')) fail(`Unexpected argument for runs: ${tok}`);
    const eq = tok.indexOf('=');
    const flag = eq === -1 ? tok : tok.slice(0, eq);
    const nextVal = () => {
      if (eq !== -1) return tok.slice(eq + 1);
      if (i + 1 >= args.length) fail(`Missing value for ${flag}`);
      i += 1;
      return args[i];
    };
    if (flag === '--cwd') {
      cwdFilter = validateDirectoryPath(nextVal(), '--cwd');
    } else if (flag === '--limit') {
      limit = validateNonNegInt(nextVal(), '--limit', { rangeDesc: 'an integer >= 0' });
    } else if (flag === '--status') {
      const rawStatus = nextVal();
      const normalized = typeof rawStatus === 'string' ? rawStatus.trim().toUpperCase() : '';
      if (!normalized || rawStatus.includes('\0') || !RUN_STATUSES.has(normalized)) {
        fail(`Invalid --status value "${String(rawStatus)}". Expected one of: ${[...RUN_STATUSES].join(', ')}`);
      }
      statusFilter = normalized;
    } else {
      fail(`Unknown flag for runs: ${flag}. Hint: Run "agy.mjs runs --help".`);
    }
  }
  const cacheDir = resolveCacheDirForIo();
  const runs = cacheDir ? listRuns(cacheDir, { cwd: cwdFilter, limit, status: statusFilter }) : [];
  emitJson({ ok: true, status: 'SUCCESS', exit_code: EXIT.SUCCESS, runs }, pretty);
  return EXIT.SUCCESS;
}

function probeZeroQuotaSlash(resolved, slashCmd, cleanEnv) {
  const res = runQuickSync(resolved, ['-p', slashCmd, '--output-format', 'json'], cleanEnv, 15000);
  if (res.error?.code === 'ENOENT') fail(res.error.message, EXIT.AGY_MISSING, 'AGY_MISSING');
  const rawOut = `${res.stdout || ''}`.trim();
  const rawErr = `${res.stderr || ''}`.trim();
  const sandboxDenied = HOST_SANDBOX_RE.test(rawErr) && AGY_STATE_DIR_RE.test(rawErr);
  const timedOut = res.error?.code === 'ETIMEDOUT';
  const auth = !sandboxDenied && AUTH_RE.test(`${rawOut}\n${rawErr}`);
  let parsed = null;
  if (rawOut) {
    try { parsed = JSON.parse(rawOut); } catch {}
  }
  const ok = res.status === 0 && !sandboxDenied && !res.error && !auth;
  return {
    ok,
    exit_code: res.status,
    parsed,
    raw: rawOut || null,
    error: ok ? null : (res.error?.message || rawErr || `exit ${res.status}`),
    _sandboxDenied: sandboxDenied,
    _timedOut: timedOut,
    _auth: auth,
  };
}

// `/usage` reports limits as buckets with a remaining fraction; a probe can exit 0
// while every window is used up, so success alone does not mean quota remains.
// A window that is used up for one model group (for example Claude/GPT while the
// Gemini windows still have capacity) says nothing about the account as a whole,
// so exhaustion requires every reported figure to be zero. Fractions describe the
// model windows and take precedence; credits only decide when no window is listed.
function collectQuotaRemaining(probe) {
  const fractions = [];
  const credits = [];
  if (!probe || probe.ok !== true) return { fractions, credits };
  const seen = new Set();
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 8 || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const value of node) walk(value, depth + 1);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (typeof value !== 'number') {
        walk(value, depth + 1);
        continue;
      }
      if (/^(?:remaining_?(?:fraction|pct|percent))$/i.test(key)) {
        fractions.push(value);
      } else if (/^(?:remaining_credits|remainingCredits|balance_usd|balanceUsd)$/i.test(key)) {
        credits.push(value);
      }
      walk(value, depth + 1);
    }
  };
  walk(probe.parsed, 0);
  return { fractions, credits };
}

function quotaProbesExhausted(probes) {
  const fractions = [];
  const credits = [];
  for (const [, probe] of probes) {
    const found = collectQuotaRemaining(probe);
    fractions.push(...found.fractions);
    credits.push(...found.credits);
  }
  if (fractions.length > 0) return fractions.every((value) => value <= 0);
  if (credits.length > 0) return credits.every((value) => value <= 0);
  return probes.some(([, probe]) => QUOTA_RE.test(probe.raw || '') || QUOTA_RE.test(probe.error || ''));
}

export async function cmdQuota(rest = []) {
  const { args, pretty } = stripFormatFlags(rest, Boolean(process.stdout.isTTY));
  if (args.length > 0) fail(`Unexpected arguments for quota: ${args.join(' ')}`);
  const resolved = resolveAgyBinary();
  const cleanEnv = buildCleanEnv();
  const warnings = [];

  const usageProbe = probeZeroQuotaSlash(resolved, '/usage', cleanEnv);
  const creditsProbe = probeZeroQuotaSlash(resolved, '/credits', cleanEnv);
  const quotaProbe = probeZeroQuotaSlash(resolved, '/quota', cleanEnv);

  const probes = [
    ['/usage', usageProbe],
    ['/credits', creditsProbe],
    ['/quota', quotaProbe],
  ];
  const stripMeta = ({ _sandboxDenied, _timedOut, _auth, ...pub }) => pub;
  const usage = stripMeta(usageProbe);
  const credits = stripMeta(creditsProbe);
  const quota = stripMeta(quotaProbe);

  if (probes.some(([, p]) => p._sandboxDenied)) {
    emitJson({
      ok: false,
      status: 'AGY_FAILED',
      exit_code: EXIT.AGY_FAILED,
      usage,
      credits,
      quota,
      warnings,
      error: 'HOST_SANDBOX_DENIED: host blocked access to Antigravity CLI state directory',
    }, pretty);
    return EXIT.AGY_FAILED;
  }
  if (probes.some(([, p]) => p._auth)) {
    emitJson({
      ok: false,
      status: 'AUTH_REQUIRED',
      exit_code: EXIT.AUTH_REQUIRED,
      usage,
      credits,
      quota,
      warnings,
      error: 'Authentication required for agy CLI. Hint: Run "agy login" in an interactive terminal to authenticate.',
    }, pretty);
    return EXIT.AUTH_REQUIRED;
  }

  for (const [name, p] of probes) {
    if (!p.ok) {
      warnings.push(`${name} probe failed: ${p.error || 'unknown error'}`);
    }
  }

  const anyOk = probes.some(([, p]) => p.ok);
  const anyTimeout = probes.some(([, p]) => p._timedOut);
  if (quotaProbesExhausted(probes)) {
    emitJson({
      ok: false,
      status: 'QUOTA_EXHAUSTED',
      exit_code: EXIT.QUOTA_EXHAUSTED,
      usage,
      credits,
      quota,
      warnings,
      error: 'QUOTA_EXHAUSTED: /usage, /credits, /quota report no remaining quota or credits. Hint: Wait for quota reset or switch to a model with available capacity.',
    }, pretty);
    return EXIT.QUOTA_EXHAUSTED;
  }

  if (!anyOk) {
    const exitCode = anyTimeout ? EXIT.TIMEOUT : EXIT.AGY_FAILED;
    const status = anyTimeout ? 'TIMEOUT' : 'AGY_FAILED';
    emitJson({
      ok: false,
      status,
      exit_code: exitCode,
      usage,
      credits,
      quota,
      warnings,
      error: anyTimeout ? 'All agy quota probes timed out' : 'All agy quota probes failed',
    }, pretty);
    return exitCode;
  }

  emitJson({
    ok: true,
    status: 'SUCCESS',
    exit_code: EXIT.SUCCESS,
    usage,
    credits,
    quota,
    warnings,
  }, pretty);
  return EXIT.SUCCESS;
}

function extractConfigAutoStatus(cfgParsed) {
  if (!cfgParsed || typeof cfgParsed !== 'object') {
    return { auto_available: null, auto_reason: null, agent_mode: null };
  }
  const candidates = [cfgParsed];
  const push = (value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) candidates.push(value);
  };
  push(cfgParsed.config);
  push(cfgParsed.settings);
  push(cfgParsed.command?.data?.config);
  push(cfgParsed.command?.data);
  push(cfgParsed.data?.config);
  push(cfgParsed.data);
  if (typeof cfgParsed.response === 'string' && cfgParsed.response.trim().startsWith('{')) {
    try {
      const inner = JSON.parse(cfgParsed.response.trim());
      push(inner);
      push(inner?.command?.data?.config);
      push(inner?.command?.data);
    } catch {}
  }

  let autoAvailable = null;
  let autoReason = null;
  let agentMode = null;

  for (const obj of candidates) {
    if (autoAvailable === null) {
      if (typeof obj.auto_available === 'boolean') autoAvailable = obj.auto_available;
      else if (typeof obj.autoAvailable === 'boolean') autoAvailable = obj.autoAvailable;
      else if (typeof obj.auto_mode_available === 'boolean') autoAvailable = obj.auto_mode_available;
      else if (typeof obj.autoModeAvailable === 'boolean') autoAvailable = obj.autoModeAvailable;
      else if (obj.auto && typeof obj.auto === 'object' && typeof obj.auto.available === 'boolean') {
        autoAvailable = obj.auto.available;
      } else if (Array.isArray(obj.available_modes)) {
        autoAvailable = obj.available_modes.some((m) => String(m).toLowerCase() === 'auto');
      }
      // A saved agentMode of "auto" is a preference, not proof the account can run it.
    }
    if (autoReason === null) {
      const r = obj.auto_unavailable_reason
        ?? obj.autoUnavailableReason
        ?? obj.auto_reason
        ?? obj.autoReason
        ?? obj.auto?.reason
        ?? obj.auto?.unavailable_reason
        ?? null;
      if (typeof r === 'string' && r.trim()) autoReason = r.trim();
    }
    if (agentMode === null) {
      const mode = obj.agentMode ?? obj.agent_mode ?? obj.mode;
      if (typeof mode === 'string' && mode.trim()) agentMode = mode.trim();
    }
  }
  return { auto_available: autoAvailable, auto_reason: autoReason, agent_mode: agentMode };
}

function readJsonFileSafe(filePath) {
  const res = readJsonSafe(filePath, { requireObject: true });
  return res.ok && res.exists && !res.empty ? res.data : null;
}

function auditStdioMcpServers(homeDir) {
  const servers = [];
  const inspectFile = (filePath, sourceLabel) => {
    const parsed = readJsonFileSafe(filePath);
    if (!parsed) return;
    const map = (parsed.mcpServers && typeof parsed.mcpServers === 'object') ? parsed.mcpServers : parsed;
    for (const [name, cfg] of Object.entries(map)) {
      if (!cfg || typeof cfg !== 'object' || cfg.disabled === true) continue;
      if (typeof cfg.command === 'string' && cfg.command.trim()) {
        servers.push({ name, source: sourceLabel, command: cfg.command.trim() });
      }
    }
  };

  inspectFile(path.join(homeDir, '.gemini', 'config', 'mcp_config.json'), 'user');

  const pluginsDir = path.join(homeDir, '.gemini', 'config', 'plugins');
  try {
    const entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      inspectFile(path.join(pluginsDir, ent.name, 'mcp_config.json'), `plugin:${ent.name}`);
    }
  } catch {}
  return servers;
}

function auditAdminSettings(homeDir, env = process.env) {
  const adminPath = path.join(homeDir, '.gemini', 'antigravity-cli', 'admin_settings.json');
  const parsed = readJsonFileSafe(adminPath);
  if (!parsed) {
    return {
      present: false,
      pluginsDisabled: false,
      permissionPreset: null,
      routeWebFetch: false,
      routeWebFetchWithoutProxy: false,
      warnings: [],
    };
  }
  const pluginsDisabled = Boolean(parsed.pluginsDisabled);
  const permissionPreset = typeof parsed.permissionPreset === 'string' ? parsed.permissionPreset : null;
  const routeWebFetch = Boolean(parsed.routeWebFetch);
  const hasProxy = Boolean(
    env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy
    || parsed.webFetchProxy || parsed.proxyUrl,
  );
  const routeWebFetchWithoutProxy = routeWebFetch && !hasProxy;
  const adminWarnings = [];
  if (pluginsDisabled) {
    adminWarnings.push('admin_settings.json sets pluginsDisabled=true; AGY plugins are disabled by policy');
  }
  if (permissionPreset) {
    adminWarnings.push(`admin_settings.json enforces permissionPreset="${permissionPreset}"`);
  }
  if (routeWebFetchWithoutProxy) {
    adminWarnings.push('admin_settings.json enables routeWebFetch without an active HTTP/HTTPS proxy configured');
  }
  return {
    present: true,
    pluginsDisabled,
    permissionPreset,
    routeWebFetch,
    routeWebFetchWithoutProxy,
    warnings: adminWarnings,
  };
}

function auditUserSettingsPermissions(homeDir, platform = process.platform) {
  const settingsPath = path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');
  const parsed = readJsonFileSafe(settingsPath);
  if (!parsed) {
    return {
      present: false,
      placeholder_entries: [],
      empty_command_entries: [],
      windows_command_rules: [],
      warnings: [],
    };
  }
  const allowList = Array.isArray(parsed.permissions?.allow) ? parsed.permissions.allow : [];
  const placeholderEntries = [];
  const emptyCommandEntries = [];
  const windowsCommandRules = [];
  const permWarnings = [];

  for (const rawRule of allowList) {
    if (typeof rawRule !== 'string') continue;
    const rule = rawRule.trim();
    if (/<[^>]+>/.test(rule)) placeholderEntries.push(rule);
    if (/^command\(\s*\)$/i.test(rule)) emptyCommandEntries.push(rule);
    if (platform === 'win32' && /^command\((?!\s*regex:).+\)$/i.test(rule)) {
      windowsCommandRules.push(rule);
    }
  }

  if (placeholderEntries.length > 0) {
    permWarnings.push(`settings.json permissions.allow contains placeholder <...> entries: ${placeholderEntries.join(', ')}`);
  }
  if (emptyCommandEntries.length > 0) {
    permWarnings.push('settings.json permissions.allow contains empty command() entry');
  }
  if (windowsCommandRules.length > 0) {
    permWarnings.push(
      `Windows AGY v1.5.8+ uses exact full-line matching for PowerShell/cmd.exe command() rules (no prefix matching); review ${windowsCommandRules.length} command() allow rule(s) or use regex:`,
    );
  }
  return {
    present: true,
    placeholder_entries: placeholderEntries,
    empty_command_entries: emptyCommandEntries,
    windows_command_rules: windowsCommandRules,
    warnings: permWarnings,
  };
}

function hasHelpFlagToken(helpText, flag) {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[\\s,(\\[|])${escaped}(?=$|[\\s,=)\\]|])`, 'm').test(helpText);
}

function checkGitAvailability(cwd = process.cwd(), env = process.env) {
  const res = runGitSync(cwd, ['--version'], env, { timeout: 5000 });
  if (res.error || res.status !== 0) {
    const errMsg = res.error?.code === 'ENOENT'
      ? 'git is not installed or not found on PATH'
      : (res.error?.message || (res.stderr || '').trim() || `git --version exited ${res.status}`);
    return { ok: false, version: null, error: errMsg };
  }
  const out = String(res.stdout || '').trim();
  const verMatch = /(\d+\.\d+(?:\.\d+)*(?:[^\s]*)?)/.exec(out);
  return { ok: true, version: verMatch ? verMatch[1] : (out || 'unknown'), error: null };
}

export async function cmdDoctor(rest = []) {
  const { args, pretty } = stripFormatFlags(rest, Boolean(process.stdout.isTTY));
  const support = args.length === 1 && args[0] === '--support';
  if (args.length > 0 && !support) fail(`Unexpected arguments for doctor: ${args.join(' ')}`);
  const cleanEnv = buildCleanEnv();
  const homeDir = getEffectiveHomeDir();
  const allowTestOverrides = isTestIsolation(process.env);
  const effPlatform = (allowTestOverrides && process.env.AGY_TEST_PLATFORM)
    ? process.env.AGY_TEST_PLATFORM
    : process.platform;
  const effRelease = (allowTestOverrides && process.env.AGY_TEST_OS_RELEASE)
    ? process.env.AGY_TEST_OS_RELEASE
    : os.release();
  const wslInfo = getWslInfo({ platform: effPlatform, release: effRelease, env: process.env });
  const wsl = wslInfo.isWsl;
  const pluginMeta = getPluginMetadata();
  const gitCheck = checkGitAvailability(process.cwd(), process.env);
  const warnings = [];
  if (wsl && isWslWindowsMount(process.cwd())) {
    warnings.push('Running on WSL under a /mnt/* Windows mount (9p bridge); expect slow filesystem I/O and permission caveats. Prefer a Linux-native path such as ~/...');
  }
  if (!gitCheck.ok) {
    warnings.push(`git check failed (${gitCheck.error}); --diff and workspace change tracking require git`);
  }

  const skipHostGeminiAudits = isTestIsolation(process.env) && !process.env.CLAUDE_AGY_HOME?.trim();
  const pluginCfg = loadPluginUserConfig({ cwd: process.cwd(), env: process.env, homeDir });
  const stdioMcpServers = skipHostGeminiAudits ? [] : auditStdioMcpServers(homeDir);
  const adminSettings = skipHostGeminiAudits
    ? {
      present: false,
      pluginsDisabled: false,
      permissionPreset: null,
      routeWebFetch: false,
      routeWebFetchWithoutProxy: false,
      warnings: [],
    }
    : auditAdminSettings(homeDir, process.env);
  const permissionsAudit = skipHostGeminiAudits
    ? {
      present: false,
      placeholder_entries: [],
      empty_command_entries: [],
      windows_command_rules: [],
      warnings: [],
    }
    : auditUserSettingsPermissions(homeDir, effPlatform);
  warnings.push(...pluginCfg.warnings, ...adminSettings.warnings, ...permissionsAudit.warnings);

  const report = {
    ok: false, status: 'AGY_FAILED', exit_code: EXIT.AGY_FAILED,
    plugin_version: pluginMeta.version,
    node_version: process.version,
    platform: effPlatform,
    os_release: effRelease,
    binary: null, version: null, is_wsl: wsl, wsl_version: wslInfo.wslVersion,
    git_check: gitCheck,
    auto_support: null, help_flags: null, config_check: null, models_check: null,
    plugin_config: {
      sources: pluginCfg.sources,
      resolved: pluginCfg.resolved,
      warnings: pluginCfg.warnings,
    },
    stdio_mcp_servers: stdioMcpServers,
    admin_settings: adminSettings,
    permissions_audit: permissionsAudit,
    ambient_env_vars_scrubbed: detectAmbientEnvVars(),
    warnings,
  };
  function printReport() {
    if (!support) {
      emitJson(report, pretty);
      return;
    }
    // Keep free-form paths, provider output, configuration and errors local.
    emitJson({
      support_report: true,
      ok: report.ok, status: report.status, exit_code: report.exit_code,
      plugin_version: report.plugin_version, node_version: report.node_version,
      platform: report.platform, agy_version: report.version, is_wsl: report.is_wsl,
      git_available: report.git_check?.ok ?? null,
      help_flags_ok: report.help_flags?.ok ?? null,
      platform_auto_supported: report.auto_support?.supported ?? null,
      account_auto_available: report.config_check?.auto_available ?? null,
      config_ok: report.config_check?.ok ?? null,
      models_ok: report.models_check?.ok ?? null,
    }, pretty);
  }

  let resolved;
  try {
    resolved = resolveAgyBinary();
    report.binary = resolved.displayPath;
  } catch (err) {
    const code = err instanceof CliError ? err.exitCode : EXIT.AGY_MISSING;
    const status = err instanceof CliError ? err.status : 'AGY_MISSING';
    report.status = status;
    report.exit_code = code;
    report.error = err.message;
    printReport();
    return code;
  }

  const { version: parsedVer, verRes, viaHelp } = readAgyVersion(resolved, cleanEnv, 10000);
  if (verRes.error?.code === 'ENOENT') {
    report.status = 'AGY_MISSING'; report.exit_code = EXIT.AGY_MISSING; report.error = verRes.error.message;
    printReport(); return EXIT.AGY_MISSING;
  }
  if (verRes.error?.code === 'ETIMEDOUT') {
    report.status = 'TIMEOUT'; report.exit_code = EXIT.TIMEOUT; report.error = 'agy --version timed out';
    printReport(); return EXIT.TIMEOUT;
  }
  const verOut = `${verRes.stdout || ''}\n${verRes.stderr || ''}`.trim();
  if (!parsedVer) {
    const detail = verRes.status === null ? (verRes.error?.message || 'failed to execute') : (verOut || verRes.error?.message || String(verRes.status));
    report.error = `agy --version failed: ${detail}`;
    printReport(); return EXIT.AGY_FAILED;
  }
  if (viaHelp) warnings.push('agy --version was rejected; version read from agy --help');
  report.version = parsedVer.raw;
  report.auto_support = evaluateAutoSupport(parsedVer);

  const helpRes = runQuickSync(resolved, ['--help'], cleanEnv, 10000);
  const helpOut = `${helpRes.stdout || ''}\n${helpRes.stderr || ''}`;
  const missingFlags = REQUIRED_HELP_FLAGS.filter((f) => !hasHelpFlagToken(helpOut, f));
  report.help_flags = {
    ok: helpRes.status === 0 && missingFlags.length === 0,
    missing: missingFlags,
    error: helpRes.status === 0 ? null : (helpRes.error?.message || `${helpRes.stderr || ''}`.trim() || `exit ${helpRes.status}`),
  };

  const cfgRes = runQuickSync(resolved, ['-p', '/config', '--output-format', 'json'], cleanEnv, 15000);
  const cfgErr = `${cfgRes.stderr || ''}`.trim();
  const cfgSandboxDenied = HOST_SANDBOX_RE.test(cfgErr) && AGY_STATE_DIR_RE.test(cfgErr);
  const cfgTimedOut = cfgRes.error?.code === 'ETIMEDOUT';
  const cfgAuth = !cfgSandboxDenied && AUTH_RE.test(`${cfgRes.stdout || ''}\n${cfgErr}`);
  let cfgParsed = null;
  try { if (cfgRes.stdout?.trim()) cfgParsed = JSON.parse(cfgRes.stdout.trim()); } catch {}
  const cfgAuto = extractConfigAutoStatus(cfgParsed);
  if (cfgAuto.auto_available === false) {
    warnings.push(`Auto mode reported unavailable by /config: ${cfgAuto.auto_reason || 'no reason provided'}`);
  } else if (cfgAuto.auto_available === null) {
    warnings.push('Auto availability could not be confirmed from /config; the cli reports it at run time.');
  }
  report.config_check = {
    ok: cfgRes.status === 0 && !cfgSandboxDenied && !cfgRes.error,
    exit_code: cfgRes.status,
    host_sandbox_denied: cfgSandboxDenied,
    auto_available: cfgAuto.auto_available,
    auto_reason: cfgAuto.auto_reason,
    agent_mode: cfgAuto.agent_mode,
    parsed: cfgParsed,
    raw: (cfgRes.stdout || '').trim() || null,
    stderr: cfgErr || null,
    error: cfgRes.status === 0 && !cfgSandboxDenied ? null : (cfgRes.error?.message || cfgErr || `exit ${cfgRes.status}`),
  };

  const modRes = runQuickSync(resolved, ['models'], cleanEnv, 20000);
  const modErr = `${modRes.stderr || ''}`.trim();
  const modSandboxDenied = HOST_SANDBOX_RE.test(modErr) && AGY_STATE_DIR_RE.test(modErr);
  const modTimedOut = modRes.error?.code === 'ETIMEDOUT';
  const modAuth = !modSandboxDenied && AUTH_RE.test(`${modRes.stdout || ''}\n${modErr}`);
  const parsedModels = modRes.status === 0 ? parseModelsOutput(modRes.stdout) : [];
  if (modTimedOut && stdioMcpServers.length > 0) {
    warnings.push(
      `agy models timed out while ${stdioMcpServers.length} stdio MCP server(s) are configured; a slow or hung stdio MCP server may be blocking CLI startup`,
    );
  }
  report.models_check = {
    ok: modRes.status === 0 && !modSandboxDenied && !modRes.error,
    count: parsedModels.length,
    error: modRes.status === 0 && !modSandboxDenied ? null : (modRes.error?.message || modErr || `exit ${modRes.status}`),
  };

  if (!report.auto_support.supported) {
    report.status = 'AUTO_UNAVAILABLE'; report.exit_code = EXIT.AUTO_UNAVAILABLE; report.error = report.auto_support.reason;
    printReport(); return EXIT.AUTO_UNAVAILABLE;
  }
  if (cfgSandboxDenied || modSandboxDenied) {
    report.status = 'AGY_FAILED'; report.exit_code = EXIT.AGY_FAILED;
    report.error = 'HOST_SANDBOX_DENIED: host blocked access to Antigravity CLI state directory';
    printReport(); return EXIT.AGY_FAILED;
  }
  if (helpRes.error?.code === 'ETIMEDOUT' || cfgTimedOut || modTimedOut) {
    report.status = 'TIMEOUT'; report.exit_code = EXIT.TIMEOUT;
    report.error = 'One or more agy doctor probes timed out';
    printReport(); return EXIT.TIMEOUT;
  }
  if (cfgAuth || modAuth) {
    report.status = 'AUTH_REQUIRED'; report.exit_code = EXIT.AUTH_REQUIRED;
    report.error = 'Authentication required for agy CLI. Hint: Run "agy login" in an interactive terminal to authenticate.';
    printReport(); return EXIT.AUTH_REQUIRED;
  }
  if (!report.help_flags.ok) {
    report.status = 'AGY_FAILED'; report.exit_code = EXIT.AGY_FAILED;
    report.error = missingFlags.length > 0
      ? `Missing required agy flags: ${missingFlags.join(', ')}`
      : `agy --help failed: ${report.help_flags.error}`;
    printReport(); return EXIT.AGY_FAILED;
  }
  if (!report.config_check.ok) {
    report.status = 'AGY_FAILED'; report.exit_code = EXIT.AGY_FAILED;
    report.error = `agy /config failed: ${report.config_check.error}`;
    printReport(); return EXIT.AGY_FAILED;
  }
  if (cfgAuto.auto_available === false) {
    report.status = 'AUTO_UNAVAILABLE'; report.exit_code = EXIT.AUTO_UNAVAILABLE;
    report.error = `Auto mode is unavailable according to agy /config: ${cfgAuto.auto_reason || 'no reason provided'}. Hint: Run with --read-only, or fix the platform/account limitation agy reports before delegating.`;
    printReport(); return EXIT.AUTO_UNAVAILABLE;
  }
  if (!report.models_check.ok) {
    report.status = 'AGY_FAILED'; report.exit_code = EXIT.AGY_FAILED;
    report.error = `agy models failed: ${report.models_check.error}`;
    printReport(); return EXIT.AGY_FAILED;
  }
  report.ok = true;
  report.status = 'SUCCESS';
  report.exit_code = EXIT.SUCCESS;
  printReport();
  return EXIT.SUCCESS;
}

export function parseAgentsOutput(rawText) {
  const cleaned = String(rawText || '').replace(ANSI_ESCAPE_RE, '');
  const agents = [];
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (
      !line
      || /^Available agents:?$/i.test(line)
      || /^Agents:?$/i.test(line)
      || /^NAME\s+DESCRIPTION/i.test(line)
      || /^[-=]+$/.test(line)
    ) {
      continue;
    }
    const cleanedLine = line.replace(/^[-*•]\s+/, '').trim();
    if (!cleanedLine) continue;
    const pair = /^([A-Za-z0-9][A-Za-z0-9._:/-]*)(?:\t+|\s{2,}|\s+[-—:]\s+)(.+)$/.exec(cleanedLine);
    if (pair) {
      agents.push({ name: pair[1].trim(), description: pair[2].trim() });
    } else if (!/\s/.test(cleanedLine)) {
      agents.push({ name: cleanedLine, description: '' });
    } else {
      const firstSpace = cleanedLine.indexOf(' ');
      agents.push({
        name: cleanedLine.slice(0, firstSpace).trim(),
        description: cleanedLine.slice(firstSpace + 1).trim(),
      });
    }
  }
  return agents;
}

export async function cmdAgents(rest = []) {
  const { args, pretty } = stripFormatFlags(rest, Boolean(process.stdout.isTTY));
  if (args.length > 0) fail(`Unexpected arguments for agents: ${args.join(' ')}`);
  const resolved = resolveAgyBinary();
  const res = runQuickSync(resolved, ['agents'], buildCleanEnv(), 15000);
  if (res.error?.code === 'ENOENT') fail(res.error.message, EXIT.AGY_MISSING, 'AGY_MISSING');
  const raw = `${res.stdout || ''}`;
  const errText = `${res.stderr || ''}`.trim();
  if (res.error?.code === 'ETIMEDOUT') {
    emitJson({ ok: false, status: 'TIMEOUT', exit_code: EXIT.TIMEOUT, agents: [], raw, error: 'agy agents timed out' }, pretty);
    return EXIT.TIMEOUT;
  }
  if (res.status !== 0) {
    const combined = `${raw}\n${errText}`;
    const sandboxDenied = HOST_SANDBOX_RE.test(errText) && AGY_STATE_DIR_RE.test(errText);
    const auth = !sandboxDenied && AUTH_RE.test(combined);
    const exitCode = auth ? EXIT.AUTH_REQUIRED : EXIT.AGY_FAILED;
    const status = auth ? 'AUTH_REQUIRED' : 'AGY_FAILED';
    const baseErr = sandboxDenied
      ? 'HOST_SANDBOX_DENIED: host blocked access to Antigravity CLI state directory'
      : (errText || res.error?.message || `agy agents exited ${res.status}`);
    const error = auth ? `${baseErr}. Hint: Run "agy login" in an interactive terminal to authenticate.` : baseErr;
    emitJson({ ok: false, status, exit_code: exitCode, agents: [], raw, error }, pretty);
    return exitCode;
  }
  const agents = parseAgentsOutput(raw);
  emitJson({ ok: true, status: 'SUCCESS', exit_code: EXIT.SUCCESS, agents, raw }, pretty);
  return EXIT.SUCCESS;
}

const CONVERSATIONS_ACTIONS = new Set(['list', 'compact', 'clean']);
const ALLOWED_CONVERSATION_FLAGS = Object.freeze({
  list: new Set(['--limit', '--sort', '--help']),
  compact: new Set(['--delete-backups', '--dry-run', '--undo', '--yes', '--help']),
  clean: new Set(['--dry-run', '--keep-recent', '--min-size', '--older-than', '--yes', '--help']),
});
const FORBIDDEN_CONVERSATION_FLAGS = new Set([
  '--dangerously-skip-permissions',
  '--yolo',
  '--settings',
  '--mode',
]);

export async function cmdConversations(rest = []) {
  const { args, pretty } = stripFormatFlags(rest, false);
  if (args.length < 1) {
    fail('Usage: node agy.mjs conversations <list|compact|clean> [args...]');
  }
  const [action, ...extraArgs] = args;
  if (!CONVERSATIONS_ACTIONS.has(action)) {
    fail(`Invalid conversations action "${action}" (expected "list", "compact", or "clean")`);
  }
  for (const arg of extraArgs) {
    if (typeof arg !== 'string' || arg.includes('\0')) {
      fail('Invalid argument for conversations: contains NUL byte');
    }
    if (arg.startsWith('-')) {
      const eq = arg.indexOf('=');
      const rawFlag = eq === -1 ? arg : arg.slice(0, eq);
      if (rawFlag === '-h') continue;
      let normFlag = rawFlag.replace(/^-+/, '--').toLowerCase();
      if (normFlag === '--y') normFlag = '--yes';
      if (FORBIDDEN_CONVERSATION_FLAGS.has(normFlag)) {
        fail(`Forbidden flag for conversations: ${rawFlag}`);
      }
      if (!ALLOWED_CONVERSATION_FLAGS[action].has(normFlag)) {
        fail(`Unsupported flag for conversations ${action}: ${rawFlag}`);
      }
    }
  }
  const resolved = resolveAgyBinary();
  const res = runQuickSync(resolved, ['conversations', action, ...extraArgs], buildCleanEnv(), 30000);
  if (res.error?.code === 'ENOENT') fail(res.error.message, EXIT.AGY_MISSING, 'AGY_MISSING');
  const stdout = `${res.stdout || ''}`;
  const stderr = `${res.stderr || ''}`;
  if (res.error?.code === 'ETIMEDOUT') {
    emitJson({
      ok: false,
      status: 'TIMEOUT',
      exit_code: EXIT.TIMEOUT,
      action,
      stdout,
      stderr,
      error: `agy conversations ${action} timed out`,
    }, pretty);
    return EXIT.TIMEOUT;
  }
  if (res.status !== 0) {
    const errText = stderr.trim();
    const combined = `${stdout}\n${errText}`;
    const sandboxDenied = HOST_SANDBOX_RE.test(errText) && AGY_STATE_DIR_RE.test(errText);
    const auth = !sandboxDenied && AUTH_RE.test(combined);
    const cliFlagErr = !sandboxDenied && !auth && CLI_FLAG_ERROR_RE.test(errText);
    const exitCode = auth ? EXIT.AUTH_REQUIRED : (cliFlagErr ? EXIT.CLI_FLAG_ERROR : EXIT.AGY_FAILED);
    const status = auth ? 'AUTH_REQUIRED' : (cliFlagErr ? 'CLI_FLAG_ERROR' : 'AGY_FAILED');
    const baseErr = sandboxDenied
      ? 'HOST_SANDBOX_DENIED: host blocked access to Antigravity CLI state directory'
      : (errText || res.error?.message || `agy conversations ${action} exited ${res.status}`);
    const error = auth ? `${baseErr}. Hint: Run "agy login" in an interactive terminal to authenticate.` : baseErr;
    emitJson({ ok: false, status, exit_code: exitCode, action, stdout, stderr, error }, pretty);
    return exitCode;
  }
  emitJson({ ok: true, status: 'SUCCESS', exit_code: EXIT.SUCCESS, action, stdout, stderr }, pretty);
  return EXIT.SUCCESS;
}

const KILL_PID_ALLOWED_NAME_RE = /^(?:agy(?:\.exe)?|node(?:\.exe)?|nodejs)$/i;

function getProcessImageName(pid, platform = process.platform) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  return getProcessImageNamesBatch([pid], platform).get(pid) ?? null;
}

// A cold PowerShell start can take more than a second on a busy host; with too
// short a limit the snapshot comes back empty and every PID is unverified. The
// limit stays well inside the Mod's 5 s cancel budget for one run.
const WIN_PROCESS_SNAPSHOT_TIMEOUT_MS = 3000;
// Allowed gap between a recorded start time and the one the OS reports: the
// wrapper records the time right after spawn(), and some sources round to the
// second. A process that reused the PID started after the original exited.
const PROCESS_START_TOLERANCE_MS = 3000;

function queryWinProcessSnapshot(pids) {
  const out = new Map();
  const ids = pids.filter((pid) => Number.isSafeInteger(pid) && pid > 1);
  if (!ids.length) return out;
  const query = `Get-Process -Id ${ids.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { $s = ''; try { $s = $_.StartTime.ToUniversalTime().ToString('o') } catch {}; [Console]::WriteLine(('{0},{1},{2}' -f $_.Id,$_.ProcessName,$s)) }`;
  const result = spawnSync(POWERSHELL_EXE, ['-NoProfile', '-NonInteractive', '-Command', query], {
    shell: false, windowsHide: true, encoding: 'utf8', timeout: WIN_PROCESS_SNAPSHOT_TIMEOUT_MS,
  });
  if (!result.error && result.stdout) {
    for (const line of result.stdout.split(/\r?\n/)) {
      const match = /^(\d+),([^,]+),(.*)$/.exec(line.trim());
      if (match) {
        const startMs = match[3] ? Date.parse(match[3]) : NaN;
        out.set(Number(match[1]), { name: match[2], startMs });
      }
    }
  }
  return out;
}

// `ps -o etime` is portable across Linux and macOS: [[dd-]hh:]mm:ss.
function parseElapsedTime(raw) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(String(raw || '').trim());
  if (!m) return NaN;
  const [, d = '0', h = '0', min, s] = m;
  return (((Number(d) * 24 + Number(h)) * 60 + Number(min)) * 60 + Number(s)) * 1000;
}

function getProcessStartTimes(pids, platform = process.platform) {
  const out = new Map();
  const ids = pids.filter((pid) => Number.isSafeInteger(pid) && pid > 1);
  if (!ids.length) return out;
  if (platform === 'win32') {
    for (const [pid, info] of queryWinProcessSnapshot(ids)) {
      if (Number.isFinite(info.startMs)) out.set(pid, info.startMs);
    }
    return out;
  }
  const now = Date.now();
  const psRes = spawnSync('ps', ['-p', ids.join(','), '-o', 'pid=,etime='], {
    shell: false, encoding: 'utf8', timeout: 3000, maxBuffer: 512 * 1024,
  });
  if (psRes.status === 0 && psRes.stdout) {
    for (const line of psRes.stdout.split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(\S+)\s*$/.exec(line);
      if (!match) continue;
      const elapsed = parseElapsedTime(match[2]);
      if (Number.isFinite(elapsed)) out.set(Number(match[1]), now - elapsed);
    }
  }
  return out;
}

// Returns null when the start time matches, otherwise the skip reason.
function checkRecordedStart(pid, recordedMs, startTimes) {
  if (!Number.isFinite(recordedMs)) return null;
  const actual = startTimes.get(pid);
  if (!Number.isFinite(actual)) return 'start-time-unverified';
  return Math.abs(actual - recordedMs) <= PROCESS_START_TOLERANCE_MS ? null : 'pid-reused';
}

// Accepts epoch milliseconds or an ISO-8601 timestamp.
function parseStartedAt(raw, label) {
  const text = String(raw ?? '').trim();
  const ms = /^\d+$/.test(text) ? Number(text) : Date.parse(text);
  if (!text || !Number.isSafeInteger(ms) || ms <= 0) fail(`Invalid ${label}: ${raw}`);
  return ms;
}

// One snapshot for the whole batch: spawning PowerShell per PID cannot finish
// inside the Mod's session.end budget.
function getProcessImageNamesBatch(pids, platform = process.platform, { snapshotOnly = false, startTimes = null } = {}) {
  const names = new Map();
  if (pids.length === 0) return names;
  if (platform !== 'win32') {
    const validPids = pids.filter((p) => Number.isSafeInteger(p) && p > 1);
    if (validPids.length === 0) return names;
    // Node sets its /proc comm name to "MainThread", so read the executable
    // link where the platform provides it and fall back to ps elsewhere.
    for (const pid of validPids) {
      try {
        const exe = fs.readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, '');
        const base = path.posix.basename(exe);
        if (base) names.set(pid, base);
      } catch {}
    }
    const remaining = validPids.filter((pid) => !names.has(pid));
    if (remaining.length === 0) return names;
    const psRes = spawnSync('ps', ['-p', remaining.join(','), '-o', 'pid=,comm='], {
      shell: false, encoding: 'utf8', timeout: 3000, maxBuffer: 512 * 1024,
    });
    if (psRes.status === 0 && psRes.stdout?.trim()) {
      for (const line of psRes.stdout.split(/\r?\n/)) {
        const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
        if (match) {
          const pid = Number(match[1]);
          const comm = match[2].trim();
          if (comm) names.set(pid, path.posix.basename(comm));
        }
      }
    }
    return names;
  }
  // tasklist enumerates the whole host and can exceed the session-end budget.
  // Query just the recorded IDs in one built-in PowerShell invocation.
  if (snapshotOnly) {
    for (const [pid, info] of queryWinProcessSnapshot(pids)) {
      names.set(pid, info.name);
      if (startTimes && Number.isFinite(info.startMs)) startTimes.set(pid, info.startMs);
    }
    return names;
  }
  // tasklist is a single fast snapshot; PowerShell CIM stays as a fallback for
  // interactive callers. A successful snapshot is complete: PIDs it omits have
  // exited, so there is nothing to wait for.
  const list = spawnSync(TASKLIST_EXE, ['/FO', 'CSV', '/NH'], {
    shell: false, windowsHide: true, encoding: 'utf8', timeout: 600, maxBuffer: 4 * 1024 * 1024,
  });
  if (list.status === 0 && list.stdout?.trim()) {
    const wanted = new Set(pids);
    for (const line of list.stdout.split(/\r?\n/)) {
      const match = /^"([^"]*)","(\d+)"/.exec(line.trim());
      if (match && wanted.has(Number(match[2]))) names.set(Number(match[2]), match[1]);
    }
    return names;
  }

  const filter = pids.map((pid) => `ProcessId=${pid}`).join(' or ');
  const psCmd = `Get-CimInstance Win32_Process -Filter "${filter}" -ErrorAction SilentlyContinue | ForEach-Object { [Console]::WriteLine("$($_.ProcessId),$($_.Name)") }`;
  const cim = spawnSync(POWERSHELL_EXE, ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
    shell: false, windowsHide: true, encoding: 'utf8', timeout: 4000, maxBuffer: 1024 * 1024,
  });
  if (cim.status === 0 && cim.stdout?.trim()) {
    for (const line of cim.stdout.split(/\r?\n/)) {
      const match = /^(\d+),(.*)$/.exec(line.trim());
      if (match) names.set(Number(match[1]), match[2].trim() || null);
    }
  }
  if (pids.every((pid) => names.get(pid))) return names;

  const th = spawnSync(POWERSHELL_EXE, ['-NoProfile', '-NonInteractive', '-EncodedCommand', TOOLHELP_ENCODED], {
    shell: false, windowsHide: true, encoding: 'utf8', timeout: 4000, maxBuffer: 8 * 1024 * 1024,
  });
  if (th.status === 0 && th.stdout?.trim()) {
    for (const line of th.stdout.split(/\r?\n/)) {
      const match = /^(\d+),(\d+),(.*)$/.exec(line.trim());
      if (match) {
        const pid = Number(match[1]);
        if (pids.includes(pid) && !names.get(pid)) names.set(pid, match[3].trim() || null);
      }
    }
  }
  return names;
}

export async function cmdKillPid(rest = []) {
  const { args: rawArgs, pretty } = stripFormatFlags(rest, false);
  const args = [];
  let startedAt = null;
  for (let i = 0; i < rawArgs.length; i += 1) {
    if (rawArgs[i] === '--started-at') {
      if (i + 1 >= rawArgs.length) fail('Usage: node agy.mjs kill-pid <pid> [--started-at <epoch-ms>]');
      startedAt = parseStartedAt(rawArgs[i + 1], '--started-at');
      i += 1;
    } else {
      args.push(rawArgs[i]);
    }
  }
  if (args.length !== 1) fail('Usage: node agy.mjs kill-pid <pid> [--started-at <epoch-ms>]');
  const raw = String(args[0] ?? '').trim();
  if (!/^\d+$/.test(raw)) fail(`Invalid PID for kill-pid: ${args[0]}`);
  const pid = Number(raw);
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) {
    fail(`Invalid or unsafe PID for kill-pid: ${args[0]}`);
  }
  if (startedAt !== null) {
    const startReason = checkRecordedStart(pid, startedAt, getProcessStartTimes([pid]));
    if (startReason !== null) {
      fail(
        `Refused kill-pid for PID ${pid}: ${startReason === 'pid-reused' ? 'its start time does not match the recorded process, so the PID was reused' : 'could not verify its start time'}`,
        EXIT.PERMISSION_DENIED,
        'PERMISSION_DENIED',
      );
    }
  }
  const imageName = getProcessImageName(pid);
  if (imageName === null && process.env.CLAUDE_AGY_ALLOW_UNKNOWN_PID !== '1') {
    fail(`Refused kill-pid for PID ${pid}: could not verify process identity`, EXIT.PERMISSION_DENIED, 'PERMISSION_DENIED');
  }
  if (imageName !== null) {
    const baseName = imageName.replace(/^.*[\\/]/, '');
    if (!KILL_PID_ALLOWED_NAME_RE.test(baseName)) {
      fail(`Refused kill-pid for PID ${pid}: process "${baseName}" is not agy or node`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
    }
  }
  await killProcessTree({ pid, exitCode: null, signalCode: null, kill() {} });
  emitJson({ ok: true, status: 'KILLED', exit_code: EXIT.SUCCESS, pid }, pretty);
  return EXIT.SUCCESS;
}

export async function cmdKillPids(rest = []) {
  const { args: cleanArgs, pretty } = stripFormatFlags(rest, false);
  const usage = 'Usage: node agy.mjs kill-pids [--trusted] <pid[@started-at-ms]...>';
  if (cleanArgs.length === 0) fail(usage);
  const pids = [];
  const recordedStarts = new Map();
  let trusted = false;
  for (const raw of cleanArgs) {
    const value = String(raw ?? '').trim();
    if (value === '--trusted') {
      trusted = true;
      continue;
    }
    const match = /^(\d+)(?:@(.+))?$/.exec(value);
    if (!match) fail(`Invalid PID for kill-pids: ${raw}`);
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) {
      fail(`Invalid or unsafe PID for kill-pids: ${raw}`);
    }
    if (match[2] !== undefined) recordedStarts.set(pid, parseStartedAt(match[2], `start time for PID ${pid}`));
    pids.push(pid);
  }
  if (pids.length === 0) fail(usage);
  const killed = [];
  const skipped = [];
  // A stored PID alone cannot identify a live process after PID reuse; a
  // recorded start time, when the caller has one, is compared as well.
  const startTimes = new Map();
  const imageNames = getProcessImageNamesBatch(pids, process.platform, { snapshotOnly: trusted, startTimes });
  const needStart = [...recordedStarts.keys()].filter((pid) => !startTimes.has(pid) && imageNames.has(pid));
  if (needStart.length > 0) {
    for (const [pid, ms] of getProcessStartTimes(needStart)) startTimes.set(pid, ms);
  }
  const approved = [];
  for (const pid of pids) {
    if (trusted && !imageNames.has(pid)) {
      let reason = 'identity-unverified';
      try { process.kill(pid, 0); } catch (err) {
        if (err?.code === 'ESRCH') reason = 'not-running';
      }
      skipped.push({ pid, reason });
      continue;
    }
    const imageName = imageNames.get(pid) ?? null;
    if (imageName === null && process.env.CLAUDE_AGY_ALLOW_UNKNOWN_PID !== '1') {
      skipped.push({ pid, reason: 'identity-unverified' });
      continue;
    }
    if (imageName !== null) {
      const baseName = imageName.replace(/^.*[\\/]/, '');
      if (!KILL_PID_ALLOWED_NAME_RE.test(baseName)) {
        skipped.push({ pid, reason: `not-agy-or-node:${baseName}` });
        continue;
      }
    }
    const startReason = checkRecordedStart(pid, recordedStarts.get(pid), startTimes);
    if (startReason !== null) {
      skipped.push({ pid, reason: startReason });
      continue;
    }
    approved.push(pid);
  }

  // One taskkill invocation for the whole batch keeps the call inside the Mod's
  // session.end budget; per-PID tree kills would not finish. The timeout stays
  // below that budget so this process always prints its JSON.
  if (process.platform === 'win32' && approved.length > 0) {
    const args = ['/F', '/T'];
    for (const pid of approved) args.push('/PID', String(pid));
    const res = spawnSync(TASKKILL_EXE, args, {
      shell: false, windowsHide: true, encoding: 'utf8', timeout: 900,
    });
    if (res.status === 0) {
      killed.push(...approved);
    } else if (trusted) {
      // taskkill exits non-zero when any PID is already gone, though it still
      // kills the rest. Report only what is verifiably gone; the caller keeps
      // the rest as orphans instead of waiting on slow per-PID kills.
      // Never send a second termination signal to a PID from the old snapshot.
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      } catch {}
      for (const pid of approved) {
        let alive = false;
        try {
          process.kill(pid, 0);
          alive = true;
        } catch (err) {
          alive = err?.code === 'EPERM';
        }
        if (alive) skipped.push({ pid, reason: 'still-running' });
        else killed.push(pid);
      }
    } else {
      for (const pid of approved) {
        await killProcessTree({ pid, exitCode: null, signalCode: null, kill() {} });
        killed.push(pid);
      }
    }
  } else {
    await Promise.all(approved.map(async (pid) => {
      await killProcessTree({ pid, exitCode: null, signalCode: null, kill() {} });
      killed.push(pid);
    }));
  }
  emitJson({ ok: true, status: 'KILLED', exit_code: EXIT.SUCCESS, killed, skipped }, pretty);
  return EXIT.SUCCESS;
}

export function usageText() {
  return [
    'Usage: node agy.mjs <run|models|agents|conversations|quota|runs|doctor|kill-pid|kill-pids> [options]',
    '  Global flags: --help (-h), --version (-v), --json (with --help/--version), --pretty, --compact',
    '  run --prompt-file <path> | --stdin | --prompt <text> | --diff [base-ref] [options]',
    '    (--prompt-file is preferred for long or untrusted text; --prompt is for short direct terminal invocations)',
    '    Options: --cwd <dir> --add-dir <dir> --read-only --allow-url --diff [base-ref] --isolated',
    '             --model <name> --effort <level> --agent <name> --resume <id> --resume-last',
    '             --sync-claude-permissions <off|deny-ask|all>',
    '             --json-schema <json-or-file> --output-file <path> --progress <path>',
    '             --stream-progress --cancel-file <path>',
    '             --digest-warn-chars <N> --redact --no-redact --nonce-fence --transport <stream-json|acp>',
    '             --timeout <duration> --stall-timeout <sec> --no-git-diff --journal --no-journal',
    '             --allow-slash-commands --disable-slash-commands --pretty --compact',
    '  models [--refresh]                         List available agy models (24h local cache)',
    '  agents                                     List native agy agents',
    '  conversations <list|compact|clean> [args]  Manage agy conversations',
    '  quota                                      Run zero-quota /usage, /credits, and /quota checks',
    '  runs [--cwd <dir>] [--status <S>] [--limit N]  List recent delegation journal entries',
    '  doctor [--support]                         Run diagnostics or emit shareable support JSON',
    '  kill-pid <pid> [--started-at <ms>]         Internal process-tree cleanup for a spawned agy PID',
    '  kill-pids [--trusted] <pid[@ms]...>        Batch process-tree cleanup for aborted runs',
  ].join('\n');
}

const SUBCOMMAND_USAGE = Object.freeze({
  run: [
    'Usage: node agy.mjs run (--prompt-file <path> | --stdin | --prompt <text> | --diff [base-ref]) [options]',
    '  --cwd <dir>                          Workspace root directory (default: cwd)',
    '  --add-dir <dir>                      Additional directory grant (repeatable)',
    '  --read-only                          Plan mode + request-review write/command gating',
    '  --allow-url                          Allow URL fetch in --read-only mode',
    '  --diff [base-ref]                    Auto-enable --read-only and attach repo diff context',
    '  --isolated                           Run in clean temp snapshot stripping instructions & .git',
    '  --model <name> --effort <level>      Target model slug/alias & reasoning effort (low|medium|high|xhigh|max)',
    '  --agent <name>                       Native agy agent name',
    '  --resume <id> | --resume-last        Resume explicit conversation or last journaled run in cwd',
    '  --sync-claude-permissions <mode>     off | deny-ask | all',
    '  --json-schema <json-or-file>         Validate structured output against bounded JSON schema',
    '  --output-file <path>                 Write envelope JSON atomically to file on output',
    '  --progress <path> --stream-progress  Write atomic progress snapshot / emit AGY_PROGRESS stderr lines',
    '  --cancel-file <path>                 Poll cancel flag file for cooperative abort',
    '  --digest-warn-chars <N>              Warn if response exceeds N chars (0 disables)',
    '  --redact | --no-redact               Redact detected secrets from output/errors',
    '  --nonce-fence                        Wrap response with UUID begin/end markers',
    '  --transport <stream-json|acp>        Select agy transport (stream-json default)',
    '  --timeout <dur> --stall-timeout <s>  Hard wall-clock / stall watchdog limits',
    '  --no-git-diff --journal --no-journal --allow-slash-commands --disable-slash-commands',
    '  --pretty | --compact                 Pretty-print or compact JSON output',
  ].join('\n'),
  models: 'Usage: node agy.mjs models [--refresh] [--pretty | --compact]\n  List available agy models (24h fingerprinted local cache).',
  agents: 'Usage: node agy.mjs agents [--pretty | --compact]\n  List native agy agents.',
  conversations: 'Usage: node agy.mjs conversations <list|compact|clean> [args...] [--pretty | --compact]\n  Manage agy conversations.',
  quota: 'Usage: node agy.mjs quota [--pretty | --compact]\n  Run zero-quota /usage, /credits, and /quota checks.',
  runs: 'Usage: node agy.mjs runs [--cwd <dir>] [--status <STATUS>] [--limit <N>] [--pretty | --compact]\n  List recent delegation journal entries.',
  doctor: 'Usage: node agy.mjs doctor [--support] [--pretty | --compact]\n  Run zero-quota diagnostics & configuration audits.',
  'kill-pid': 'Usage: node agy.mjs kill-pid <pid> [--started-at <epoch-ms>] [--pretty | --compact]\n  Terminate a verified agy or node process tree. With --started-at, refuse a PID whose process start time differs from the recorded one (PID reuse).',
  'kill-pids': 'Usage: node agy.mjs kill-pids [--trusted] <pid[@started-at-ms]...> [--pretty | --compact]\n  Batch process-tree cleanup for aborted runs. A PID given as <pid>@<epoch-ms> is skipped as "pid-reused" when its process start time differs from the recorded one.',
});

const HELP_VALUE_FLAGS = new Set([
  '--prompt', '--prompt-file', '--cwd', '--add-dir', '--model', '--effort', '--agent',
  '--sync-claude-permissions', '--resume', '--conversation', '--progress', '--cancel-file',
  '--digest-warn-chars', '--transport', '--timeout', '--stall-timeout', '--json-schema',
  '--output-file', '--limit', '--status', '--mode', '--settings',
]);

function extractSubcommandHelpFlags(rest) {
  let help = false;
  let json = false;
  let pretty = false;
  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i];
    if (tok === '--help' || tok === '-h') help = true;
    else if (tok === '--json') json = true;
    else if (tok === '--pretty') pretty = true;
    else if (tok === '--compact') pretty = false;
    else if (!tok.includes('=') && HELP_VALUE_FLAGS.has(tok) && i + 1 < rest.length) i += 1;
  }
  return { help, json, pretty };
}

export async function main(argv = process.argv.slice(2)) {
  let explicitPretty = null;
  let sub = null;
  try {
    let idx = 0;
    let wantHelp = false;
    let wantVersion = false;
    let wantJson = false;
    while (idx < argv.length && argv[idx].startsWith('-')) {
      const tok = argv[idx];
      const eq = tok.indexOf('=');
      const flag = eq === -1 ? tok : tok.slice(0, eq);
      const noVal = () => { if (eq !== -1) fail(`Flag ${flag} does not accept a value`); };
      if (flag === '--help' || flag === '-h') { noVal(); wantHelp = true; idx += 1; }
      else if (flag === '--version' || flag === '-v') { noVal(); wantVersion = true; idx += 1; }
      else if (flag === '--json') { noVal(); wantJson = true; idx += 1; }
      else if (flag === '--pretty') { noVal(); explicitPretty = true; idx += 1; }
      else if (flag === '--compact') { noVal(); explicitPretty = false; idx += 1; }
      else break;
    }

    const remaining = argv.slice(idx);
    if (wantVersion && remaining.length === 0) {
      const meta = getPluginMetadata();
      if (wantJson) {
        emitJson({ ok: true, status: 'SUCCESS', exit_code: EXIT.SUCCESS, name: meta.name, version: meta.version }, Boolean(explicitPretty));
      } else {
        process.stdout.write(`${meta.version}\n`);
      }
      return EXIT.SUCCESS;
    }

    if (remaining.length === 0 || (wantHelp && !ALL_SUBCOMMANDS.includes(remaining[0]))) {
      if (wantJson) {
        emitJson({
          ok: true,
          status: 'SUCCESS',
          exit_code: EXIT.SUCCESS,
          usage: usageText(),
          subcommands: ALL_SUBCOMMANDS,
        }, Boolean(explicitPretty));
      } else {
        process.stdout.write(`${usageText()}\n`);
      }
      return EXIT.SUCCESS;
    }

    const [firstSub, ...rawRest] = remaining;
    sub = firstSub;
    const rest = explicitPretty === null
      ? rawRest
      : [...rawRest, explicitPretty ? '--pretty' : '--compact'];

    if (!ALL_SUBCOMMANDS.includes(sub)) {
      if (sub.startsWith('-')) {
        fail(`Unknown global flag: ${sub}. Hint: Run "agy.mjs --help" to list available flags and subcommands.`);
      }
      fail(`Unknown subcommand: ${sub}. Hint: Run "agy.mjs --help" to list available subcommands.`);
    }

    const subHelp = extractSubcommandHelpFlags(rest);
    if (wantHelp || subHelp.help) {
      const subUsage = SUBCOMMAND_USAGE[sub] || usageText();
      if (wantJson || subHelp.json) {
        const helpPretty = explicitPretty !== null ? explicitPretty : subHelp.pretty;
        emitJson({
          ok: true,
          status: 'SUCCESS',
          exit_code: EXIT.SUCCESS,
          subcommand: sub,
          usage: subUsage,
        }, helpPretty);
      } else {
        process.stdout.write(`${subUsage}\n`);
      }
      return EXIT.SUCCESS;
    }

    if (sub === 'run') return await cmdRun(rest);
    if (sub === 'models') return await cmdModels(rest);
    if (sub === 'agents') return await cmdAgents(rest);
    if (sub === 'conversations') return await cmdConversations(rest);
    if (sub === 'quota') return await cmdQuota(rest);
    if (sub === 'runs') return await cmdRuns(rest);
    if (sub === 'doctor') return await cmdDoctor(rest);
    if (sub === 'kill-pid') return await cmdKillPid(rest);
    if (sub === 'kill-pids') return await cmdKillPids(rest);
    fail(`Unknown subcommand: ${sub}`);
  } catch (err) {
    const exitCode = err instanceof CliError ? err.exitCode : EXIT.AGY_FAILED;
    const status = err instanceof CliError ? err.status : 'AGY_FAILED';
    if (sub === 'run' && !argv.includes('--json') && explicitPretty === null && Boolean(process.stdout.isTTY)) {
      process.stderr.write(`agy.mjs run: ${err?.message || String(err)}\n`);
      return exitCode;
    }
    let errPretty = explicitPretty !== null
      ? explicitPretty
      : ((DIAGNOSTIC_SUBCOMMANDS.has(sub) || sub === 'run') && Boolean(process.stdout.isTTY));
    for (const tok of argv) {
      if (tok === '--pretty') errPretty = true;
      else if (tok === '--compact') errPretty = false;
    }
    if (sub === 'doctor' && argv.includes('--support')) {
      emitJson({ support_report: true, ok: false, status, exit_code: exitCode }, errPretty);
    } else {
      emitJson(makeEnvelope({ status, exit_code: exitCode, error: err?.message || String(err) }), errPretty);
    }
    return exitCode;
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const resolveReal = (p) => { try { return realPathSafe(p); } catch { return path.resolve(p); } };
  const a = resolveReal(fileURLToPath(import.meta.url));
  const b = resolveReal(process.argv[1]);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isMainModule()) {
  main().then((code) => {
    process.exitCode = code;
  });
}
