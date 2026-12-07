import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fail } from './cli.mjs';
import { getCacheDir } from './models.mjs';
import {
  DANGEROUS_POSIX_PATH_RE,
  DANGEROUS_WIN_PATH_RE,
  DOS_DEVICE_RE,
  SCRUB_ENV_KEYS,
  isDangerousPath,
  isTestIsolation,
  normPath,
  realPathSafe,
} from './util.mjs';

const SCRUB_SET = new Set(SCRUB_ENV_KEYS);

export function filterEnv(env, dropPredicate) {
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

export function getEffectiveHomeDir(env = process.env) {
  const override = typeof env?.CLAUDE_AGY_HOME === 'string' ? env.CLAUDE_AGY_HOME.trim() : '';
  return override ? validateFilePath(override, 'CLAUDE_AGY_HOME') : os.homedir();
}

export function resolveCacheDirForIo(env = process.env) {
  const rawCache = env?.CLAUDE_AGY_CACHE_DIR;
  if (typeof rawCache === 'string' && rawCache !== '') {
    const validCache = validateFilePath(rawCache.trim(), 'CLAUDE_AGY_CACHE_DIR');
    return getCacheDir({ env: { ...env, CLAUDE_AGY_CACHE_DIR: validCache }, homeDir: getEffectiveHomeDir(env) });
  }
  if (isTestIsolation(env)) return null;
  return getCacheDir({ env, homeDir: getEffectiveHomeDir(env) });
}
