import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DOCTOR_HINT, EXIT, fail } from './cli.mjs';
import { getWslInfo, isWsl, isWslWindowsMount, resolveCacheDirForIo, validateFilePath } from './host-env.mjs';
import { atomicWriteFile } from './journal.mjs';
import { computeModelsFingerprint } from './models.mjs';
import { isDangerousPath, isTestIsolation, readJsonSafe } from './util.mjs';

export const REQUIRED_HELP_FLAGS = [
  '--mode', '--input-format', '--output-format', '--settings',
  '--print-timeout', '--add-dir', '--disable-slash-commands',
];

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

/**
 * @typedef {{ platform: string, release: string, build?: number, is_wsl: boolean, wsl_version: number | null, version: string | null }} AutoSupportHost
 * @typedef {(AutoSupportHost & { supported: true, note?: string }) | (AutoSupportHost & { supported: false, reason: string })} AutoSupport
 */

/**
 * Whether this host and CLI version can hold Auto mode.
 *
 * @param {string | { major: number, minor: number, patch: number, raw: string } | null | undefined} versionText
 * @param {{ env?: NodeJS.ProcessEnv, platform?: string, release?: string }} [opts]
 * @returns {AutoSupport}
 */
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
    /** @type {string | null} */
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
    /** @type {string | null} */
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

/**
 * Creates a new empty working directory: under the wrapper's cache directory,
 * whose parents are the user's own, or in the system temporary directory when
 * no cache directory is configured or usable. On a shared /tmp another user
 * could plant a `.env` that a CLI would find walking up.
 *
 * @param {Record<string, string | undefined>} [env]
 */
function makeNeutralDir(env = process.env) {
  try {
    const cacheDir = resolveCacheDirForIo(env);
    if (cacheDir) {
      const base = path.join(cacheDir, 'neutral-cwd');
      fs.mkdirSync(base, { recursive: true, mode: 0o700 });
      return fs.mkdtempSync(path.join(base, 'claude-agy-cmd-'));
    }
  } catch {}
  return fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-cmd-'));
}

/**
 * Runs a CLI's version, help, configuration or listing command from a new
 * empty directory that is removed afterwards. These commands load project
 * configuration from their working directory as a run does (workspace MCP
 * servers, a Gemini project `.env`, Codex and Copilot project folders), and
 * the directory the wrapper was started in is usually a repository.
 *
 * @param {{ command: string, prefixArgs: string[] }} resolved
 * @param {string[]} args
 * @param {Record<string, string | undefined>} env
 * @param {number} timeoutMs
 * @returns {import('node:child_process').SpawnSyncReturns<string> & { error?: NodeJS.ErrnoException }}
 */
export function runInNeutralDirSync(resolved, args, env, timeoutMs) {
  const cwd = makeNeutralDir();
  try {
    return spawnSync(resolved.command, [...resolved.prefixArgs, ...args], {
      cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8', timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024,
    });
  } finally {
    try { fs.rmSync(cwd, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Runs one of AGY's non-turn commands (version, help, `/config`, models,
 * quota, agents, conversations) from a new empty directory.
 *
 * @param {{ command: string, prefixArgs: string[] }} resolved
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @param {number} [timeoutMs]
 * @returns {import('node:child_process').SpawnSyncReturns<string> & { error?: NodeJS.ErrnoException }}
 */
export function runQuickSync(resolved, args, env, timeoutMs = 10000) {
  return runInNeutralDirSync(resolved, args, env, timeoutMs);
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
    has_sandbox: hasHelpFlagToken(helpText, '--sandbox'),
    missing_required: REQUIRED_HELP_FLAGS.filter((flag) => !hasHelpFlagToken(helpText, flag)),
  };
}

export function loadCliCapabilities(resolved, cleanEnv, cacheDir, homeDir) {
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

export function loadAutoAvailability(resolved, cleanEnv, cacheDir, homeDir) {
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

export function extractConfigAutoStatus(cfgParsed) {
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

  /** @type {boolean | null} */
  let autoAvailable = null;
  /** @type {string | null} */
  let autoReason = null;
  /** @type {string | null} */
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

export function hasHelpFlagToken(helpText, flag) {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[\\s,(\\[|])${escaped}(?=$|[\\s,=)\\]|])`, 'm').test(helpText);
}
