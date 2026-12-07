import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hasHelpFlagToken, parseSemver, runInNeutralDirSync } from '../binary.mjs';
import { DOCTOR_HINT, EXIT, fail } from '../cli.mjs';
import { filterEnv, isWsl, isWslWindowsMount, validateFilePath } from '../host-env.mjs';
import { atomicWriteFile } from '../journal.mjs';
import { SCRUB_ENV_KEYS, isDangerousPath, isInsideRoot, readJsonSafe, realPathSafe } from '../util.mjs';

const SCRIPT_EXT_RE = /\.(?:m?js|cjs)$/i;
const SHIM_EXT_RE = /\.(?:cmd|bat|ps1)$/i;
const CAPABILITY_TTL_MS = 60 * 60 * 1000;
export const PROBE_TIMEOUT_MS = 20000;

/**
 * @param {string} p
 * @param {(p: string) => fs.Stats} statFn
 */
function isFile(p, statFn) {
  try { return statFn(p).isFile(); } catch { return false; }
}

/**
 * @param {string} p
 * @param {string} platform
 * @param {(p: string) => fs.Stats} statFn
 * @param {(p: string, mode?: number) => void} accessFn
 */
function isExecutable(p, platform, statFn, accessFn) {
  if (!isFile(p, statFn)) return false;
  if (platform === 'win32') return true;
  try { accessFn(p, fs.constants.X_OK); return true; } catch { return false; }
}

/**
 * A script entry runs under the current Node.js rather than through a shell
 * shim or an `env` shebang lookup.
 *
 * @param {string} file
 * @returns {import('./interface.mjs').ResolvedBinary}
 */
function invocationFor(file) {
  return SCRIPT_EXT_RE.test(file)
    ? { command: process.execPath, prefixArgs: [file], displayPath: file }
    : { command: file, prefixArgs: [], displayPath: file };
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {string} platform
 * @returns {string[]}
 */
export function safePathDirs(env, platform) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const delim = platform === 'win32' ? ';' : ':';
  const pathEntry = env.PATH ?? env.Path ?? Object.entries(env).find(([k]) => k.toUpperCase() === 'PATH')?.[1] ?? '';
  const dirs = [];
  for (const rawEntry of String(pathEntry).split(delim)) {
    const dir = rawEntry.trim().replace(/^"(.*)"$/, '$1');
    if (!dir || dir === '.' || dir.includes('\0')) continue;
    if (isDangerousPath(dir, /** @type {NodeJS.Platform} */ (platform))) continue;
    if (platform === 'win32' ? !/^[A-Za-z]:[\\/]/.test(dir) : !pathApi.isAbsolute(dir)) continue;
    dirs.push(dir);
  }
  return dirs;
}

/**
 * Resolves the script or executable an npm `.cmd` shim would start, from the
 * package's own manifest, so the CLI runs without cmd.exe. The entry must stay
 * inside the package directory.
 *
 * @param {string} shimDir
 * @param {string} packageName
 * @param {string} binName
 * @param {string} platform
 * @param {(p: string) => fs.Stats} statFn
 * @returns {import('./interface.mjs').ResolvedBinary | null}
 */
export function resolveNpmPackageBin(shimDir, packageName, binName, platform, statFn = fs.statSync) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const pkgDir = pathApi.join(shimDir, 'node_modules', ...packageName.split('/'));
  const manifest = readJsonSafe(pathApi.join(pkgDir, 'package.json'), { requireObject: true });
  if (!manifest.ok || !manifest.exists || manifest.empty) return null;
  const data = /** @type {Record<string, any>} */ (manifest.data);
  if (data.name !== packageName) return null;
  const rel = typeof data.bin === 'string' ? data.bin : data.bin?.[binName];
  if (typeof rel !== 'string' || !rel.trim() || pathApi.isAbsolute(rel)) return null;
  const entry = pathApi.resolve(pkgDir, rel);
  if (!isFile(entry, statFn) || SHIM_EXT_RE.test(entry)) return null;
  let realEntry = entry;
  let realPkg = pkgDir;
  try {
    realEntry = realPathSafe(entry);
    realPkg = realPathSafe(pkgDir);
  } catch {
    return null;
  }
  if (!isInsideRoot(realEntry, realPkg, /** @type {NodeJS.Platform} */ (platform))) return null;
  return invocationFor(realEntry);
}

/**
 * Finds a provider CLI without ever running a `.cmd`/`.bat`/`.ps1` shim: an
 * explicit `<ID>_BIN`, a native executable on PATH, or the script behind an
 * npm shim.
 *
 * @param {{ id: string, displayName: string, binEnvVar: string, binName: string, packageName: string }} spec
 * @param {Record<string, any>} [opts]
 * @returns {import('./interface.mjs').ResolvedBinary}
 */
export function resolveProviderBinary(spec, opts = {}) {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const statFn = opts.statSync ?? fs.statSync;
  const accessFn = opts.accessSync ?? fs.accessSync;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const missing = (/** @type {string} */ detail) => fail(
    `${spec.displayName} CLI (${spec.binName}) ${detail}. Hint: Install it, or set ${spec.binEnvVar} to its executable or script. ${DOCTOR_HINT}`,
    EXIT.AGY_MISSING,
    'AGY_MISSING',
  );

  const override = env[spec.binEnvVar];
  if (override !== undefined && override !== '') {
    const abs = pathApi.resolve(String(override).trim());
    validateFilePath(abs, spec.binEnvVar, { platform });
    if (SHIM_EXT_RE.test(abs)) {
      fail(`${spec.binEnvVar} cannot be a .cmd/.bat/.ps1 wrapper (${abs}). Hint: Point it at the CLI's executable or its JavaScript entry.`, EXIT.AGY_MISSING, 'AGY_MISSING');
    }
    if (!isFile(abs, statFn)) missing(`was not found at ${spec.binEnvVar}=${abs}`);
    return invocationFor(abs);
  }

  const dirs = safePathDirs(env, platform);
  if (platform === 'win32') {
    /** @type {string | null} */
    let shimOnly = null;
    for (const dir of dirs) {
      const exe = pathApi.join(dir, `${spec.binName}.exe`);
      if (isFile(exe, statFn)) return invocationFor(exe);
      const shim = ['cmd', 'bat', 'ps1'].map((ext) => pathApi.join(dir, `${spec.binName}.${ext}`)).find((p) => isFile(p, statFn));
      if (!shim) continue;
      const fromPackage = resolveNpmPackageBin(dir, spec.packageName, spec.binName, platform, statFn);
      if (fromPackage) return fromPackage;
      shimOnly ??= shim;
    }
    if (shimOnly) {
      fail(
        `Found only a shell shim for ${spec.binName} (${shimOnly}) and could not resolve the ${spec.packageName} entry behind it; shims are never run. Hint: Set ${spec.binEnvVar} to the CLI's executable or JavaScript entry.`,
        EXIT.AGY_MISSING,
        'AGY_MISSING',
      );
    }
    return missing('was not found on PATH');
  }

  const wsl = isWsl({ platform, env });
  for (const dir of dirs) {
    if (wsl && isWslWindowsMount(dir)) continue;
    const bin = pathApi.join(dir, spec.binName);
    if (!isExecutable(bin, platform, statFn, accessFn)) continue;
    let real = bin;
    try { real = realPathSafe(bin); } catch {}
    return invocationFor(real);
  }
  return missing('was not found on PATH');
}

// Variables that change what a provider CLI's own child processes load or
// where they look, whichever provider it is: the dynamic loader (LD_PRELOAD,
// DYLD_INSERT_LIBRARIES), git (GIT_DIR, GIT_CONFIG_*, GIT_SSH_COMMAND), the
// ripgrep configuration file the search tools read, shell start-up files
// (BASH_ENV, ENV) and the sandbox switches the Gemini CLI reads (SANDBOX marks
// the process as already sandboxed, SANDBOX_FLAGS and SANDBOX_MOUNTS widen
// the container, SEATBELT_PROFILE picks the macOS profile). The wrapper sets
// none of them for a provider run.
export const PROVIDER_PROCESS_ENV_KEYS = Object.freeze([
  'LD_*', 'DYLD_*', 'RIPGREP_*', 'GIT_*', 'BASH_ENV', 'ENV', 'SANDBOX*', 'SEATBELT_*',
]);

/**
 * @param {readonly string[]} extraKeys
 * @returns {(upper: string) => boolean}
 */
function scrubPredicate(extraKeys) {
  const all = [...SCRUB_ENV_KEYS, ...PROVIDER_PROCESS_ENV_KEYS, ...extraKeys].map((k) => k.toUpperCase());
  const exact = new Set(all.filter((k) => !k.endsWith('*')));
  const prefixes = all.filter((k) => k.endsWith('*')).map((k) => k.slice(0, -1));
  return (upper) => exact.has(upper) || prefixes.some((p) => upper.startsWith(p));
}

/**
 * The scrubbed child environment for a provider: the variables every
 * delegation removes, the process-loading variables above, and the
 * provider's own credential and bypass switches.
 *
 * @param {readonly string[]} extraKeys
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<string, string>}
 */
export function buildProviderEnv(extraKeys, env = process.env) {
  const drop = scrubPredicate(extraKeys);
  const clean = /** @type {Record<string, string>} */ (filterEnv(env, drop));
  clean.MSYS2_ARG_CONV_EXCL = '*';
  clean.NO_COLOR = '1';
  return clean;
}

/**
 * Names of ambient variables that would be scrubbed for this provider.
 *
 * @param {readonly string[]} extraKeys
 * @param {Record<string, string | undefined>} [env]
 */
export function detectProviderAmbientEnv(extraKeys, env = process.env) {
  const drop = scrubPredicate(extraKeys);
  return Object.keys(env).filter((k) => drop(k.toUpperCase()) && typeof env[k] === 'string' && env[k] !== '');
}

/**
 * @param {import('./interface.mjs').ResolvedBinary} resolved
 */
function binaryFingerprint(resolved) {
  const file = resolved.prefixArgs[0] ?? resolved.command;
  try {
    const st = fs.statSync(file);
    return `${file}|${st.size}|${Math.trunc(st.mtimeMs)}|${os.hostname()}`;
  } catch {
    return null;
  }
}

/**
 * The environment for a provider's version, help and model-listing commands:
 * the scrubbed run environment plus the adapter's `commandEnv`, which turns
 * project configuration off the way a run does.
 *
 * @param {import('./interface.mjs').ProviderAdapter} adapter
 * @param {Record<string, string>} cleanEnv
 * @returns {Record<string, string>}
 */
export function providerCommandEnv(adapter, cleanEnv) {
  return { ...cleanEnv, ...(adapter.commandEnv ?? {}) };
}

/**
 * Runs a provider's version, help or model-listing command from a new empty
 * directory that is removed afterwards (opencode project files, a Gemini
 * project `.env`, Codex and Copilot project folders load from the working
 * directory as in a run).
 *
 * @param {import('./interface.mjs').ResolvedBinary} resolved
 * @param {string[]} args
 * @param {Record<string, string>} env
 * @param {number} [timeoutMs]
 * @returns {import('node:child_process').SpawnSyncReturns<string>}
 */
export function runProviderCommandSync(resolved, args, env, timeoutMs = PROBE_TIMEOUT_MS) {
  return runInNeutralDirSync(resolved, args, env, timeoutMs);
}

// What the dynamic loader prints when a program cannot load a shared library
// it links against: glibc's and musl's ld.so on Linux, dyld on macOS.
export const DYNAMIC_LOADER_ERROR_RE = /(?:error while loading shared libraries|cannot open shared object file|Error loading shared library|\bdyld(?:\[\d+\])?:[^\n]*(?:Library not loaded|image not found|Symbol not found)|Library not loaded: )/i;

/**
 * The message for a CLI that did not start because the dynamic loader could
 * not find its libraries, or null when `text` shows no loader error. The
 * variables named here are dropped on purpose and there is no option to pass
 * them through, so the hint points at the installation.
 *
 * @param {string} displayName
 * @param {string} text   The CLI's stderr and stdout.
 * @param {string} [dropped]  Which launches drop the loader variables.
 * @returns {string | null}
 */
export function dynamicLoaderError(displayName, text, dropped = `Provider runs and their version, help and model-listing commands drop ${PROVIDER_PROCESS_ENV_KEYS.join(', ')} from the CLI's environment`) {
  const source = String(text || '');
  if (!DYNAMIC_LOADER_ERROR_RE.test(source)) return null;
  const line = source.split(/\r?\n/).find((l) => DYNAMIC_LOADER_ERROR_RE.test(l))?.trim() ?? '';
  const shown = line.length > 300 ? `${line.slice(0, 297)}...` : line;
  return `${displayName} could not start because the dynamic loader did not find one of its shared libraries (${shown}). ${dropped}, so the CLI must start without LD_LIBRARY_PATH, DYLD_LIBRARY_PATH or LD_PRELOAD. Hint: Fix the CLI's installation so it finds its libraries on its own (an rpath, the system library directories or ldconfig), then check it with doctor.`;
}

// Codex refuses a model that the signed-in account's plan does not include
// with this code, even when the model is in the catalog `codex debug models`
// prints.
export const ACCOUNT_MODEL_RE = /(?:model_not_in_accessible_catalog|not in (?:your|the) accessible (?:model )?catalog)/i;

/**
 * Runs `<cli> --version` and parses the first semantic version it prints.
 *
 * @param {import('./interface.mjs').ResolvedBinary} resolved
 * @param {Record<string, string>} cleanEnv
 * @param {number} [timeoutMs]
 * @returns {{ version: string | null, verRes: import('node:child_process').SpawnSyncReturns<string> }}
 */
export function readProviderVersion(resolved, cleanEnv, timeoutMs = PROBE_TIMEOUT_MS) {
  const verRes = runProviderCommandSync(resolved, ['--version'], cleanEnv, timeoutMs);
  // A sentence-final period ("GitHub Copilot CLI 1.0.91.") is not part of the version.
  const verText = `${verRes.stdout || ''}\n${verRes.stderr || ''}`.replace(/(\d)\.(?=\s|$)/g, '$1');
  return { version: parseSemver(verText)?.raw ?? null, verRes };
}

/**
 * Reads the CLI version and checks its help text for every flag the adapter
 * relies on. A passing probe is cached per binary for an hour.
 *
 * @param {import('./interface.mjs').ProviderAdapter} adapter
 * @param {import('./interface.mjs').ResolvedBinary} resolved
 * @param {Record<string, string>} cleanEnv
 * @param {string | null} cacheDir
 * @param {import('./interface.mjs').RunMode | null} [mode]
 * @returns {{ version: string | null, help_ok: boolean, missing_flags: string[], error: string | null, loader_error?: boolean, cached: boolean }}
 */
export function probeProvider(adapter, resolved, cleanEnv, cacheDir, mode = null) {
  const fingerprint = binaryFingerprint(resolved);
  const required = [...adapter.requiredHelpFlags, ...((mode && adapter.requiredHelpFlagsByMode?.[mode]) || [])];
  const cacheFile = cacheDir ? path.join(cacheDir, `provider-${adapter.id}-${mode ?? 'any'}-capabilities.json`) : null;
  if (cacheFile && fingerprint) {
    const cached = readJsonSafe(cacheFile, { requireObject: true });
    const data = cached.ok && cached.exists && !cached.empty ? /** @type {Record<string, any>} */ (cached.data) : null;
    // A cached probe counts only for the flags it checked; an adapter that
    // now needs another flag probes again.
    const sameFlags = Array.isArray(data?.required) && data.required.join(' ') === required.join(' ');
    if (data && sameFlags && data.fingerprint === fingerprint && Date.now() - Number(data.savedAt) < CAPABILITY_TTL_MS && data.probe?.help_ok) {
      return { ...data.probe, cached: true };
    }
  }
  const commandEnv = providerCommandEnv(adapter, cleanEnv);
  const { version, verRes } = readProviderVersion(resolved, commandEnv);
  if (verRes.error && /** @type {NodeJS.ErrnoException} */ (verRes.error).code === 'ENOENT') {
    fail(verRes.error.message, EXIT.AGY_MISSING, 'AGY_MISSING');
  }
  const helpRes = runProviderCommandSync(resolved, [...adapter.helpArgs], commandEnv, PROBE_TIMEOUT_MS);
  const helpText = `${helpRes.stdout || ''}\n${helpRes.stderr || ''}`;
  const helpOk = helpRes.status === 0;
  const missing = required.filter((flag) => !hasHelpFlagToken(helpText, flag));
  const loaderError = helpOk ? null : dynamicLoaderError(adapter.displayName, `${verRes.stderr || ''}\n${helpText}`);
  const probe = {
    version,
    help_ok: helpOk,
    missing_flags: missing,
    error: helpOk ? null : (loaderError || helpRes.error?.message || helpText.trim().slice(0, 400) || `exit ${helpRes.status}`),
    loader_error: Boolean(loaderError),
  };
  if (cacheFile && fingerprint && helpOk && missing.length === 0) {
    try {
      atomicWriteFile(cacheFile, `${JSON.stringify({ fingerprint, required, savedAt: Date.now(), probe }, null, 2)}\n`, { mode: 0o600 });
    } catch {}
  }
  return { ...probe, cached: false };
}

/**
 * Refuses a run whose CLI build lacks a flag the adapter needs to enforce the
 * requested mode.
 *
 * A missing flag that only the requested mode needs (a write sandbox) means
 * the mode cannot be enforced, so it is refused as AUTO_UNAVAILABLE; any other
 * missing flag is a CLI_FLAG_ERROR.
 *
 * @param {import('./interface.mjs').ProviderAdapter} adapter
 * @param {ReturnType<typeof probeProvider>} probe
 * @param {import('./interface.mjs').RunMode | null} [mode]
 */
export function assertProbeUsable(adapter, probe, mode = null) {
  if (probe.loader_error) fail(String(probe.error), EXIT.AGY_MISSING, 'AGY_MISSING');
  const modeFlags = (mode && adapter.requiredHelpFlagsByMode?.[mode]) || [];
  const missingModeFlags = probe.missing_flags.filter((flag) => modeFlags.includes(flag));
  if (probe.help_ok && missingModeFlags.length > 0) {
    fail(
      `This ${adapter.displayName} CLI build (${probe.version ?? 'unknown version'}) does not expose ${missingModeFlags.join(', ')}, so a ${mode} run cannot be enforced and is refused. Hint: ${mode === 'read-only' ? 'Upgrade the CLI.' : 'Upgrade the CLI or use --read-only.'}`,
      EXIT.AUTO_UNAVAILABLE,
      'AUTO_UNAVAILABLE',
    );
  }
  if (!probe.help_ok) {
    fail(
      `Could not read \`${adapter.helpArgs.join(' ')}\` from the ${adapter.displayName} CLI, so the flags this run depends on cannot be confirmed: ${probe.error}. Hint: ${DOCTOR_HINT}`,
      EXIT.CLI_FLAG_ERROR,
      'CLI_FLAG_ERROR',
    );
  }
  if (probe.missing_flags.length > 0) {
    fail(
      `This ${adapter.displayName} CLI build (${probe.version ?? 'unknown version'}) does not expose ${probe.missing_flags.join(', ')}, which the wrapper needs to enforce the run mode. Hint: Upgrade the CLI.`,
      EXIT.CLI_FLAG_ERROR,
      'CLI_FLAG_ERROR',
    );
  }
}

/**
 * Refuses a resume id that a CLI could read as a flag. Adapters also pass the
 * id after `--` or as `--flag=value`; this check keeps an id from the journal
 * or a caller from reaching argv at all when it looks like an option.
 *
 * @param {string} displayName
 * @param {string} id
 */
export function assertResumeId(displayName, id) {
  if (typeof id !== 'string' || id === '' || id.startsWith('-') || /[\s\0]/.test(id)) {
    fail(`Invalid conversation ID for ${displayName}: it is empty, starts with "-" or contains whitespace.`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
  }
}

/**
 * Text of a stream value, for previews and error messages.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function textOf(value) {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join('\n');
  if (typeof value === 'object') {
    const obj = /** @type {Record<string, unknown>} */ (value);
    if (typeof obj.text === 'string') return obj.text;
    if (typeof obj.message === 'string') return obj.message;
    try { return JSON.stringify(value); } catch { return ''; }
  }
  return String(value);
}

/**
 * @param {unknown} value
 * @returns {Record<string, any> | null}
 */
export function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? /** @type {Record<string, any>} */ (value) : null;
}

export const COMMON_AUTH_RE = /(?:\b401\b|unauthori[sz]ed|not (?:logged|signed) in|log ?in required|authentication (?:required|failed)|please (?:log ?in|sign in|authenticate)|invalid api key|no (?:auth|credentials) (?:method )?(?:configured|found))/i;
export const COMMON_QUOTA_RE = /(?:\b429\b|RESOURCE_EXHAUSTED|rate[ _-]?limit|quota (?:exceeded|exhausted|reached)|usage limit|insufficient[_ ]quota|too many requests|premium requests?|out of credits)/i;
export const COMMON_MODEL_RE = /(?:model[^\n]{0,80}(?:not found|not available|unavailable|unknown|not supported|does not exist|invalid)|unknown model|invalid model|ModelNotFound|model_not_found)/i;
export const COMMON_USAGE_RE = /(?:unexpected argument|unknown (?:option|argument|flag)|unrecognized (?:option|argument)|invalid value\b[^\n]*\bfor\b|error: [^\n]*--[a-z])/i;
