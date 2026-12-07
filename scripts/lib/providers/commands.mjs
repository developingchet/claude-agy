// `models --provider <id>` and `doctor --provider <id>` for the providers
// other than AGY. Both spend no quota: they run only the CLI's version, help
// and model-listing commands, each from a new empty directory with the
// scrubbed run environment and project configuration switched off.

import { probeContainmentReadiness, probeProviderCapabilities } from '../capabilities.mjs';
import { ANSI_ESCAPE_RE, CliError, EXIT, fail } from '../cli.mjs';
import { resolveCacheDirForIo } from '../host-env.mjs';
import { buildProviderEnv, detectProviderAmbientEnv, dynamicLoaderError, probeProvider, providerCommandEnv, runProviderCommandSync } from './common.mjs';
import { getProvider } from './index.mjs';

/** @typedef {import('./interface.mjs').ProviderAdapter} ProviderAdapter */
/** @typedef {import('./interface.mjs').RunMode} RunMode */

const MODES = /** @type {const} */ (['read-only', 'workspace-write']);

/**
 * Takes `--provider <id>` or `--provider=<id>` out of a subcommand's
 * arguments.
 *
 * @param {string[]} args
 * @returns {{ provider: string | null, rest: string[] }}
 */
export function extractProviderFlag(args) {
  /** @type {string | null} */
  let provider = null;
  /** @type {string[]} */
  const rest = [];
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (tok === '--provider') {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('-')) fail('--provider requires a value');
      provider = String(value).toLowerCase();
      i += 1;
    } else if (tok.startsWith('--provider=')) {
      provider = tok.slice('--provider='.length).toLowerCase();
    } else {
      rest.push(tok);
    }
  }
  if (provider !== null) getProvider(provider);
  return { provider, rest };
}

/**
 * @param {ProviderAdapter} adapter
 * @param {string} text
 */
function classifyListingError(adapter, text) {
  const kind = adapter.classifyError(text);
  if (kind === 'auth') {
    return {
      status: 'AUTH_REQUIRED',
      exit_code: EXIT.AUTH_REQUIRED,
      hint: `Hint: Run "${adapter.loginHint}" in an interactive terminal to sign in.`,
    };
  }
  return { status: 'AGY_FAILED', exit_code: EXIT.AGY_FAILED, hint: '' };
}

/**
 * Lists a provider's models with its own listing command. An adapter whose
 * listing is a catalog rather than the signed-in account's models says so in
 * `catalog` and a warning.
 *
 * @param {string} providerId
 * @returns {Record<string, unknown>}
 */
export function providerModelCatalog(providerId) {
  const adapter = getProvider(providerId);
  const { modelsArgs, parseModels } = adapter;
  if (!modelsArgs || !parseModels) {
    return fail(`${adapter.displayName} has no command that lists its models. Hint: Pass a model name the CLI documents with --model.`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
  }
  const resolved = adapter.resolveBinary();
  const commandEnv = providerCommandEnv(adapter, buildProviderEnv(adapter.scrubEnvKeys));
  const res = runProviderCommandSync(resolved, [...modelsArgs], commandEnv, 60000);
  if (res.error && /** @type {NodeJS.ErrnoException} */ (res.error).code === 'ENOENT') {
    fail(res.error.message, EXIT.AGY_MISSING, 'AGY_MISSING');
  }
  const raw = String(res.stdout || '').replace(ANSI_ESCAPE_RE, '');
  const errText = String(res.stderr || '').replace(ANSI_ESCAPE_RE, '').trim();
  if (res.error && /** @type {NodeJS.ErrnoException} */ (res.error).code === 'ETIMEDOUT') {
    return { ok: false, status: 'TIMEOUT', exit_code: EXIT.TIMEOUT, provider: adapter.id, models: [], error: `${adapter.displayName} model listing timed out` };
  }
  const loaderError = res.status !== 0 ? dynamicLoaderError(adapter.displayName, `${errText}\n${raw}`) : null;
  if (loaderError) {
    return { ok: false, status: 'AGY_MISSING', exit_code: EXIT.AGY_MISSING, provider: adapter.id, models: [], error: loaderError };
  }
  if (res.status !== 0) {
    const { status, exit_code: exitCode, hint } = classifyListingError(adapter, `${raw}\n${errText}`);
    const base = errText || res.error?.message || `${modelsArgs.join(' ')} exited ${res.status}`;
    return { ok: false, status, exit_code: exitCode, provider: adapter.id, models: [], error: hint ? `${base}. ${hint}` : base };
  }
  const models = parseModels(raw).map((slug) => ({ slug, name: slug }));
  const catalog = {
    source: [adapter.id, ...modelsArgs].join(' '),
    account_checked: adapter.modelsCatalog?.accountChecked ?? null,
  };
  const warnings = adapter.modelsCatalog?.note ? [adapter.modelsCatalog.note] : [];
  return { ok: true, status: 'SUCCESS', exit_code: EXIT.SUCCESS, provider: adapter.id, models, cached: false, catalog, warnings };
}

/**
 * Checks a provider's installation without spending quota: binary, version,
 * the help flags each mode depends on, and the ambient variables that runs
 * scrub.
 *
 * @param {string} providerId
 * @param {{ pluginVersion?: string | null }} [meta]
 * @returns {Record<string, any>}
 */
export function providerDoctorReport(providerId, meta = {}) {
  const adapter = getProvider(providerId);
  /** @type {string[]} */
  const warnings = [];
  /** @type {Record<string, any>} */
  const report = {
    ok: false,
    status: 'AGY_FAILED',
    exit_code: EXIT.AGY_FAILED,
    provider: adapter.id,
    display_name: adapter.displayName,
    plugin_version: meta.pluginVersion ?? null,
    node_version: process.version,
    platform: process.platform,
    binary: null,
    version: null,
    capabilities: null,
    containment: probeContainmentReadiness(),
    transports: [...adapter.transports],
    modes: {},
    features: { ...adapter.features },
    forbidden_flags: [...adapter.forbiddenFlags],
    ambient_env_vars_scrubbed: detectProviderAmbientEnv(adapter.scrubEnvKeys),
    login_hint: adapter.loginHint,
    docs: [...adapter.docs],
    warnings,
  };
  let resolved;
  try {
    resolved = adapter.resolveBinary();
  } catch (err) {
    if (!(err instanceof CliError)) throw err;
    report.status = err.status;
    report.exit_code = err.exitCode;
    report.error = err.message;
    return report;
  }
  report.binary = resolved.displayPath;
  const cleanEnv = buildProviderEnv(adapter.scrubEnvKeys);
  const cacheDir = resolveCacheDirForIo();
  let anyUsable = false;
  /** @type {string | null} */
  let loaderError = null;
  for (const mode of MODES) {
    const support = adapter.modes[mode];
    if (!support.supported) {
      report.modes[mode] = { supported: false, usable: false, enforcement: support.enforcement, missing_flags: [] };
      continue;
    }
    const probe = probeProvider(adapter, resolved, cleanEnv, cacheDir, mode);
    report.version = report.version ?? probe.version;
    const usable = probe.help_ok && probe.missing_flags.length === 0;
    anyUsable = anyUsable || usable;
    report.modes[mode] = { supported: true, usable, enforcement: support.enforcement, missing_flags: probe.missing_flags };
    if (probe.loader_error) loaderError ??= probe.error;
    if (!probe.help_ok) warnings.push(`${adapter.helpArgs.join(' ')} failed: ${probe.error}`);
    else if (!usable) warnings.push(`${mode} runs are refused: this build does not expose ${probe.missing_flags.join(', ')}`);
  }
  report.capabilities = probeProviderCapabilities(adapter.id, { resolved });
  if (report.ambient_env_vars_scrubbed.length > 0) {
    warnings.push(`Runs remove ${report.ambient_env_vars_scrubbed.join(', ')} from the environment and use the signed-in account.`);
  }
  if (anyUsable) {
    report.ok = true;
    report.status = 'SUCCESS';
    report.exit_code = EXIT.SUCCESS;
  } else if (loaderError) {
    report.status = 'AGY_MISSING';
    report.exit_code = EXIT.AGY_MISSING;
    report.error = loaderError;
  } else {
    report.status = 'CLI_FLAG_ERROR';
    report.exit_code = EXIT.CLI_FLAG_ERROR;
    report.error = `No run mode of this ${adapter.displayName} build can be enforced.`;
  }
  return report;
}
