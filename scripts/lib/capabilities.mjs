// Zero-quota capability detection for every CLI the wrapper drives. Each probe
// runs only `--version` and help commands (`agy --help`, `agy acp --help`, the
// provider adapter's help command) with shell: false and a timeout, and turns
// the output into one normalized record: the version, every long flag the help
// lists, which safety-relevant flags exist, which of the flags the wrapper
// refuses on its own command line exist, and what each run mode still lacks.
// Nothing here signs in, lists models or starts a turn, and no credential or
// environment file is read.
//
// Containment readiness is a property of the host rather than of a CLI: on
// Linux it resolves bubblewrap and starts `true` under the namespace flags a
// contained run uses, exactly as `run --contain bwrap` checks before launch.

import { REQUIRED_HELP_FLAGS, hasHelpFlagToken, readAgyVersion, resolveAgyBinary, runQuickSync } from './binary.mjs';
import { CliError } from './cli.mjs';
import { containmentPlatform } from './containment/index.mjs';
import { probeBwrap, resolveBwrapBinary } from './containment/resolve.mjs';
import { buildCleanEnv, getWslInfo } from './host-env.mjs';
import { DOCKER_CONTAINMENT_REFUSAL } from './plugin-config.mjs';
import { PROBE_TIMEOUT_MS, buildProviderEnv, providerCommandEnv, readProviderVersion, runProviderCommandSync } from './providers/common.mjs';
import { PROVIDER_IDS, getProvider } from './providers/index.mjs';

/** @typedef {import('./providers/interface.mjs').ResolvedBinary} ResolvedBinary */

/**
 * @typedef {object} ModeCapability
 * @property {boolean} supported  Whether the wrapper offers the mode for this CLI at all.
 * @property {string[]} requires  Capability tokens the mode depends on.
 * @property {string[]} missing   Required tokens this build lacks.
 */

/**
 * @typedef {object} SubcommandCapability
 * @property {boolean} available
 * @property {boolean} help_ok
 * @property {string[]} flags
 * @property {string[]} forbidden_flags_present
 */

/**
 * @typedef {object} CapabilityRecord
 * @property {string} id
 * @property {string} display_name
 * @property {boolean} installed
 * @property {string | null} binary
 * @property {string | null} version
 * @property {boolean} help_ok
 * @property {string[]} help_args
 * @property {string[]} flags                  Every long flag the help text lists, sorted.
 * @property {string[]} required_flags         Flags every run of this CLI depends on.
 * @property {string[]} missing_required
 * @property {Record<string, boolean>} capabilities Safety-relevant tokens and whether the build has them.
 * @property {string[]} forbidden_flags_present Flags the wrapper refuses from callers (approval, sandbox and policy bypasses) that the help lists.
 * @property {Record<string, ModeCapability>} modes
 * @property {Record<string, SubcommandCapability>} subcommands
 * @property {string | null} error
 */

const AGY_TIMEOUT_MS = 10000;
const LONG_FLAG_RE = /(?:^|[\s,(\[|])(--[A-Za-z0-9][A-Za-z0-9_-]*)/gm;

// Flags of `agy` the wrapper's safety depends on beyond the core stream-json
// set: --sandbox for the terminal sandbox, --json-schema for structured output.
const AGY_SAFETY_FLAGS = Object.freeze([...REQUIRED_HELP_FLAGS, '--sandbox', '--json-schema']);
const AGY_ACP_FLAGS = Object.freeze(['--sandbox', '--add-dir', '--agent']);

/**
 * Long flags listed in a help text, sorted and without duplicates.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function extractLongFlags(text) {
  const found = new Set();
  for (const match of String(text || '').matchAll(LONG_FLAG_RE)) found.add(match[1]);
  return [...found].sort();
}

/**
 * The long forbidden flags of a provider that a help text lists.
 *
 * @param {string} providerId
 * @param {string} text
 * @returns {string[]}
 */
function forbiddenFlagsIn(providerId, text) {
  return getProvider(providerId).forbiddenFlags
    .filter((flag) => flag.startsWith('--') && hasHelpFlagToken(text, flag))
    .sort();
}

/**
 * @param {import('node:child_process').SpawnSyncReturns<string>} res
 */
function outputOf(res) {
  return `${res.stdout || ''}\n${res.stderr || ''}`;
}

/**
 * @param {import('node:child_process').SpawnSyncReturns<string>} res
 * @param {string} text
 * @param {string[]} args
 */
function probeError(res, text, args) {
  if (res.error) return res.error.message;
  if (res.status === 0) return null;
  return text.trim().slice(0, 400) || `${args.join(' ')} exited ${res.status}`;
}

/**
 * @param {Record<string, boolean>} capabilities
 * @param {readonly string[]} tokens
 */
function missingOf(capabilities, tokens) {
  return tokens.filter((token) => capabilities[token] !== true);
}

/**
 * @param {string} id
 * @param {string} displayName
 * @param {string[]} helpArgs
 * @param {string} error
 * @returns {CapabilityRecord}
 */
function notInstalled(id, displayName, helpArgs, error) {
  return {
    id,
    display_name: displayName,
    installed: false,
    binary: null,
    version: null,
    help_ok: false,
    help_args: helpArgs,
    flags: [],
    required_flags: [],
    missing_required: [],
    capabilities: {},
    forbidden_flags_present: [],
    modes: {},
    subcommands: {},
    error,
  };
}

/**
 * Resolves a binary with the CLI's own resolver; a CliError (not installed,
 * shim only, bad override) becomes a message instead of ending the process.
 *
 * @param {() => ResolvedBinary} resolve
 * @returns {{ resolved: ResolvedBinary | null, error: string | null }}
 */
function tryResolve(resolve) {
  try {
    return { resolved: resolve(), error: null };
  } catch (err) {
    if (err instanceof CliError) return { resolved: null, error: err.message };
    throw err;
  }
}

/**
 * Whether `agy acp --help` described the ACP server. A build without the
 * subcommand prints its general usage or an error instead.
 *
 * @param {import('node:child_process').SpawnSyncReturns<string>} res
 * @param {string} text
 */
function looksLikeAcpHelp(res, text) {
  return res.status === 0 && (/Usage:[^\n]*\bacp\b/i.test(text) || /Agent Client Protocol/i.test(text));
}

/**
 * Probes the Antigravity CLI: `agy --version`, `agy --help` and
 * `agy acp --help`. A caller that already ran the version or help command
 * (doctor) passes its results instead of running them again.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   resolved?: ResolvedBinary,
 *   timeoutMs?: number,
 *   version?: { raw: string } | null,
 *   helpRes?: import('node:child_process').SpawnSyncReturns<string>,
 * }} [opts]
 * @returns {CapabilityRecord}
 */
export function probeAgyCapabilities(opts = {}) {
  const env = opts.env ?? process.env;
  const timeoutMs = opts.timeoutMs ?? AGY_TIMEOUT_MS;
  const helpArgs = ['--help'];
  const { resolved, error } = opts.resolved
    ? { resolved: opts.resolved, error: null }
    : tryResolve(() => /** @type {ResolvedBinary} */ (resolveAgyBinary({ env })));
  if (!resolved) return notInstalled('agy', 'Antigravity', helpArgs, error ?? 'agy was not found');

  const cleanEnv = buildCleanEnv(env);
  const version = opts.version !== undefined ? opts.version : readAgyVersion(resolved, cleanEnv, timeoutMs).version;
  const helpRes = opts.helpRes ?? runQuickSync(resolved, helpArgs, cleanEnv, timeoutMs);
  const helpText = outputOf(helpRes);
  const helpOk = helpRes.status === 0;
  const acpArgs = ['acp', '--help'];
  const acpRes = runQuickSync(resolved, acpArgs, cleanEnv, timeoutMs);
  const acpText = outputOf(acpRes);
  const acpAvailable = looksLikeAcpHelp(acpRes, acpText);

  /** @type {Record<string, boolean>} */
  const capabilities = {};
  for (const flag of AGY_SAFETY_FLAGS) capabilities[flag] = helpOk && hasHelpFlagToken(helpText, flag);
  capabilities.acp = acpAvailable;
  for (const flag of AGY_ACP_FLAGS) capabilities[`acp ${flag}`] = acpAvailable && hasHelpFlagToken(acpText, flag);

  /** @type {Record<string, string[]>} */
  const requires = {
    'read-only': ['--mode', '--settings'],
    'workspace-write': ['--mode'],
    acp: ['acp'],
    'client-enforcement': ['acp', 'acp --sandbox'],
  };
  /** @type {Record<string, ModeCapability>} */
  const modes = {};
  for (const [mode, tokens] of Object.entries(requires)) {
    modes[mode] = { supported: true, requires: tokens, missing: missingOf(capabilities, tokens) };
  }

  return {
    id: 'agy',
    display_name: 'Antigravity',
    installed: true,
    binary: resolved.displayPath,
    version: version?.raw ?? null,
    help_ok: helpOk,
    help_args: helpArgs,
    flags: helpOk ? extractLongFlags(helpText) : [],
    required_flags: [...REQUIRED_HELP_FLAGS],
    missing_required: missingOf(capabilities, REQUIRED_HELP_FLAGS),
    capabilities,
    forbidden_flags_present: helpOk ? forbiddenFlagsIn('agy', helpText) : [],
    modes,
    subcommands: {
      acp: {
        available: acpAvailable,
        help_ok: acpRes.status === 0,
        flags: acpAvailable ? extractLongFlags(acpText) : [],
        forbidden_flags_present: acpAvailable ? forbiddenFlagsIn('agy', acpText) : [],
      },
    },
    error: probeError(helpRes, helpText, helpArgs),
  };
}

/**
 * Probes a provider CLI other than AGY with its version and its adapter's
 * help command, and checks every flag the adapter requires in any mode.
 *
 * @param {string} providerId
 * @param {{ env?: Record<string, string | undefined>, resolved?: ResolvedBinary, timeoutMs?: number }} [opts]
 * @returns {CapabilityRecord}
 */
export function probeProviderCapabilities(providerId, opts = {}) {
  if (providerId === 'agy') return probeAgyCapabilities(opts);
  const adapter = getProvider(providerId);
  const env = opts.env ?? process.env;
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  const helpArgs = [...adapter.helpArgs];
  const { resolved, error } = opts.resolved
    ? { resolved: opts.resolved, error: null }
    : tryResolve(() => adapter.resolveBinary({ env }));
  if (!resolved) return notInstalled(adapter.id, adapter.displayName, helpArgs, error ?? `${adapter.id} was not found`);

  const cleanEnv = providerCommandEnv(adapter, buildProviderEnv(adapter.scrubEnvKeys, env));
  const { version } = readProviderVersion(resolved, cleanEnv, timeoutMs);
  const helpRes = runProviderCommandSync(resolved, helpArgs, cleanEnv, timeoutMs);
  const helpText = outputOf(helpRes);
  const helpOk = helpRes.status === 0;
  const byMode = adapter.requiredHelpFlagsByMode ?? {};
  const checked = [...new Set([...adapter.requiredHelpFlags, ...Object.values(byMode).flat()])].sort();

  /** @type {Record<string, boolean>} */
  const capabilities = {};
  for (const flag of checked) capabilities[flag] = helpOk && hasHelpFlagToken(helpText, flag);

  /** @type {Record<string, ModeCapability>} */
  const modes = {};
  for (const mode of /** @type {const} */ (['read-only', 'workspace-write'])) {
    const supported = adapter.modes[mode].supported;
    const tokens = supported ? [...adapter.requiredHelpFlags, ...(byMode[mode] ?? [])] : [];
    modes[mode] = { supported, requires: tokens, missing: missingOf(capabilities, tokens) };
  }

  return {
    id: adapter.id,
    display_name: adapter.displayName,
    installed: true,
    binary: resolved.displayPath,
    version,
    help_ok: helpOk,
    help_args: helpArgs,
    flags: helpOk ? extractLongFlags(helpText) : [],
    required_flags: [...adapter.requiredHelpFlags],
    missing_required: missingOf(capabilities, adapter.requiredHelpFlags),
    capabilities,
    forbidden_flags_present: helpOk ? forbiddenFlagsIn(adapter.id, helpText) : [],
    modes,
    subcommands: {},
    error: probeError(helpRes, helpText, helpArgs),
  };
}

/**
 * Probes every CLI the wrapper knows, or the listed ones.
 *
 * @param {{ env?: Record<string, string | undefined>, only?: readonly string[] | null }} [opts]
 * @returns {Record<string, CapabilityRecord>}
 */
export function probeAllCapabilities(opts = {}) {
  const ids = opts.only && opts.only.length > 0 ? opts.only : PROVIDER_IDS;
  /** @type {Record<string, CapabilityRecord>} */
  const records = {};
  for (const id of ids) records[id] = probeProviderCapabilities(id, { env: opts.env });
  return records;
}

/**
 * @typedef {object} ContainmentReadiness
 * @property {string} platform
 * @property {{ available: boolean, binary: string | null, version: string | null, reason: string | null }} bwrap
 * @property {{ available: false, reason: string }} docker
 */

/**
 * Whether `run --contain bwrap` could start on this host. Hosts other than
 * Linux and WSL2 are reported unavailable without running anything; Docker
 * containment is never offered.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   wsl?: { isWsl: boolean, wslVersion: number | null },
 *   resolveBinary?: typeof resolveBwrapBinary,
 *   probe?: typeof probeBwrap,
 * }} [opts]
 * @returns {ContainmentReadiness}
 */
export function probeContainmentReadiness(opts = {}) {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? containmentPlatform(env);
  const docker = /** @type {const} */ ({ available: false, reason: DOCKER_CONTAINMENT_REFUSAL });
  /** @param {string} reason @param {string | null} [binary] @param {string | null} [version] */
  const unavailable = (reason, binary = null, version = null) => ({
    platform, bwrap: { available: false, binary, version, reason }, docker,
  });
  if (platform !== 'linux') return unavailable(`bubblewrap containment needs a Linux or WSL2 host; this host is ${platform}.`);
  const wsl = opts.wsl ?? getWslInfo({ env, platform });
  if (wsl.isWsl && wsl.wslVersion === 1) return unavailable('bubblewrap containment needs WSL2; WSL1 has no Linux namespaces.');
  let binary;
  try {
    binary = (opts.resolveBinary ?? resolveBwrapBinary)({ env });
  } catch (err) {
    // The resolver's message ends with advice for a refused run; keep the finding.
    if (err instanceof CliError) return unavailable(err.message.replace(/ The run was refused[\s\S]*$/, ''));
    throw err;
  }
  const probe = (opts.probe ?? probeBwrap)(binary, { env });
  if (!probe.ok) return unavailable(probe.reason ?? 'bubblewrap could not start', binary, probe.version);
  return { platform, bwrap: { available: true, binary, version: probe.version, reason: null }, docker };
}
