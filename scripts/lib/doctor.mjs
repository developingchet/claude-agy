import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REQUIRED_HELP_FLAGS,
  evaluateAutoSupport,
  extractConfigAutoStatus,
  hasHelpFlagToken,
  readAgyVersion,
  resolveAgyBinary,
  runQuickSync,
} from './binary.mjs';
import {
  CliError,
  EXIT,
  assertNoProviderFlag,
  emitJson,
  fail,
  getPluginMetadata,
  readJsonFileSafe,
  stripFormatFlags,
} from './cli.mjs';
import { parseModelsOutput } from './cmd-models.mjs';
import { runGitSync } from './git-snapshot.mjs';
import {
  buildCleanEnv,
  detectAmbientEnvVars,
  getEffectiveHomeDir,
  getWslInfo,
  isWslWindowsMount,
} from './host-env.mjs';
import { auditPluginConfigConflicts, loadPluginUserConfig } from './plugin-config.mjs';
import { probeAgyCapabilities, probeContainmentReadiness } from './capabilities.mjs';
import { AGY_STATE_DIR_RE, AUTH_RE, HOST_SANDBOX_RE, isTestIsolation } from './util.mjs';

function auditStdioMcpServers(homeDir) {
  const servers = [];
  const inspectFile = (filePath, sourceLabel) => {
    const parsed = readJsonFileSafe(filePath);
    if (!parsed) return;
    const map = (parsed.mcpServers && typeof parsed.mcpServers === 'object') ? parsed.mcpServers : parsed;
    for (const [name, cfg] of Object.entries(map)) {
      if (!cfg || typeof cfg !== 'object') continue;
      if (typeof cfg.command === 'string' && cfg.command.trim()) {
        servers.push({ name, source: sourceLabel, command: cfg.command.trim(), disabled: cfg.disabled === true });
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

/**
 * @typedef {object} DoctorConfigCheck
 * @property {boolean} ok
 * @property {number | null} exit_code
 * @property {boolean} host_sandbox_denied
 * @property {boolean | null} auto_available
 * @property {string | null} auto_reason
 * @property {string | null} agent_mode
 * @property {unknown} parsed
 * @property {string | null} raw
 * @property {string | null} stderr
 * @property {string | null} error
 */

// Read-only migration drift check: runs `migrate.mjs --sync --check --json`
// as a subprocess. It never writes; a missing or incomplete migration is
// reported as not_applicable rather than an error.
function probeMigrationSync(homeDir) {
  if (isTestIsolation(process.env) && !process.env.CLAUDE_AGY_HOME?.trim()) {
    return { status: 'skipped', exit_code: null, in_sync: null, planned_changes: null, next_command: null, error: null };
  }
  const scriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrate.mjs');
  const res = spawnSync(process.execPath, [scriptPath, '--sync', '--check', '--json', '--home', homeDir], {
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 15000,
  });
  if (res.error) {
    return { status: 'error', exit_code: null, in_sync: null, planned_changes: null, next_command: null, error: res.error.message };
  }
  /** @type {any} */
  let parsed = null;
  try {
    parsed = JSON.parse(String(res.stdout || '').trim());
  } catch {}
  if (parsed && parsed.ok === true) {
    return {
      status: parsed.in_sync === true ? 'in_sync' : 'drift',
      exit_code: res.status,
      in_sync: parsed.in_sync === true,
      planned_changes: Array.isArray(parsed.planned_changes) ? parsed.planned_changes.length : 0,
      next_command: typeof parsed.next_command === 'string' ? parsed.next_command : null,
      error: null,
    };
  }
  const message = parsed && typeof parsed.error === 'string'
    ? parsed.error
    : (String(res.stderr || '').trim() || `migrate exited ${res.status}`);
  const notReady = /No migration manifest|could not be read|not complete|never applied|--sync needs a completed/i.test(message)
    || (parsed && parsed.ok === false && res.status === 1 && /manifest/i.test(message));
  return {
    status: notReady ? 'not_applicable' : 'error',
    exit_code: res.status,
    in_sync: null,
    planned_changes: null,
    next_command: null,
    error: message,
  };
}

function canonicalPath(target) {
  const absolute = path.resolve(target);
  try {
    return fs.realpathSync.native(absolute);
  } catch {
    try {
      return fs.realpathSync(absolute);
    } catch {
      return absolute;
    }
  }
}

function gitWorktreeRoot(cwd, homeDir) {
  const home = canonicalPath(homeDir);
  let cursor = canonicalPath(cwd);
  for (;;) {
    if (cursor === home) return null;
    if (fs.existsSync(path.join(cursor, '.git'))) return cursor;
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}

// Health of the migrated-hook bridge: its built-in self-test plus a
// read-only preflight of each installed plugin's bridge command map, and of
// migration-owned plugins in the current repository's .agents/plugins.
function probeHookBridge(homeDir, skipHostGeminiAudits, cwd = process.cwd()) {
  const bridgePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hook-bridge.mjs');
  const failures = [];
  let selfTestOk = false;
  const self = spawnSync(process.execPath, [bridgePath, '--self-test', '--json'], {
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 15000,
  });
  try {
    const parsed = JSON.parse(String(self.stdout || '').trim());
    selfTestOk = self.status === 0 && parsed.ok === true;
    if (!selfTestOk) failures.push(parsed.error || `self-test exited ${self.status}`);
  } catch {
    failures.push(String(self.stderr || '').trim() || `self-test exited ${self.status}`);
  }
  let configsChecked = 0;
  if (!skipHostGeminiAudits) {
    const pluginRoots = [
      { dir: path.join(homeDir, '.gemini', 'config', 'plugins'), claudeOnly: false, label: 'global' },
    ];
    const repoRoot = gitWorktreeRoot(cwd, homeDir);
    if (repoRoot) pluginRoots.push({ dir: path.join(repoRoot, '.agents', 'plugins'), claudeOnly: true, label: 'repo' });
    const pluginDirs = [];
    for (const root of pluginRoots) {
      try {
        for (const entry of fs.readdirSync(root.dir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          if (root.claudeOnly && !entry.name.startsWith('claude-')) continue;
          pluginDirs.push({ dir: path.join(root.dir, entry.name), label: root.label });
        }
      } catch {}
    }
    for (const { dir, label } of pluginDirs) {
      const configPath = path.join(dir, 'hook-bridge.json');
      if (!fs.existsSync(configPath)) continue;
      configsChecked += 1;
      const preflight = spawnSync(process.execPath, [bridgePath, '--preflight', '--config', configPath, '--json'], {
        shell: false,
        windowsHide: true,
        encoding: 'utf8',
        timeout: 15000,
      });
      let ok = false;
      let detail = '';
      try {
        const parsed = JSON.parse(String(preflight.stdout || '').trim());
        ok = preflight.status === 0 && parsed.ok === true;
        detail = parsed.error || '';
      } catch {
        detail = String(preflight.stderr || '').trim() || `preflight exited ${preflight.status}`;
      }
      if (!ok) failures.push(`${label}:${path.basename(dir)}/hook-bridge.json: ${detail || 'preflight failed'}`);
    }
  }
  return {
    ok: selfTestOk && failures.length === 0,
    self_test_ok: selfTestOk,
    configs_checked: configsChecked,
    failures,
  };
}

// Health of the permission guard: its built-in self-test plus a read-only
// preflight of each installed global plugin's permission-guard.json.
function probePermissionGuard(homeDir, skipHostGeminiAudits) {
  const guardPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'permission-guard.mjs');
  const failures = [];
  let selfTestOk = false;
  const self = spawnSync(process.execPath, [guardPath, '--self-test', '--json'], {
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 15000,
  });
  try {
    const parsed = JSON.parse(String(self.stdout || '').trim());
    selfTestOk = self.status === 0 && parsed.ok === true;
    if (!selfTestOk) failures.push(parsed.error || `self-test exited ${self.status}`);
  } catch {
    failures.push(String(self.stderr || '').trim() || `self-test exited ${self.status}`);
  }
  let configsChecked = 0;
  if (!skipHostGeminiAudits) {
    const pluginsDir = path.join(homeDir, '.gemini', 'config', 'plugins');
    let entries = [];
    try { entries = fs.readdirSync(pluginsDir, { withFileTypes: true }); } catch {}
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const rulesPath = path.join(pluginsDir, entry.name, 'permission-guard.json');
      if (!fs.existsSync(rulesPath)) continue;
      configsChecked += 1;
      const preflight = spawnSync(process.execPath, [guardPath, '--preflight', '--rules', rulesPath, '--json'], {
        shell: false,
        windowsHide: true,
        encoding: 'utf8',
        timeout: 15000,
      });
      let ok = false;
      let detail = '';
      try {
        const parsed = JSON.parse(String(preflight.stdout || '').trim());
        ok = preflight.status === 0 && parsed.ok === true;
        detail = parsed.error || '';
      } catch {
        detail = String(preflight.stderr || '').trim() || `preflight exited ${preflight.status}`;
      }
      if (!ok) failures.push(`global:${entry.name}/permission-guard.json: ${detail || 'preflight failed'}`);
    }
  }
  return {
    ok: selfTestOk && failures.length === 0,
    self_test_ok: selfTestOk,
    configs_checked: configsChecked,
    failures,
  };
}

export async function cmdDoctor(rest = []) {
  const { args, pretty } = stripFormatFlags(rest, Boolean(process.stdout.isTTY));
  assertNoProviderFlag(args);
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
  const pluginCfg = loadPluginUserConfig({ cwd: process.cwd(), env: process.env, homeDir, diagnostic: true });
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
    : auditUserSettingsPermissions(homeDir, /** @type {NodeJS.Platform} */ (effPlatform));
  warnings.push(...pluginCfg.warnings, ...adminSettings.warnings, ...permissionsAudit.warnings);

  const disabledStdio = stdioMcpServers.filter((s) => s.disabled).map((s) => `${s.source}:${s.name}`);
  if (disabledStdio.length > 0) {
    warnings.push(
      `agy 1.6.4 starts stdio MCP servers marked disabled; remove an entry to stop its server: ${disabledStdio.join(', ')}`,
    );
  }
  const containment = probeContainmentReadiness();
  const configAudit = auditPluginConfigConflicts(pluginCfg.resolved, pluginCfg.parsed, { platform: effPlatform, containment });
  for (const issue of configAudit.issues) {
    warnings.push(issue.message);
  }

  const report = {
    ok: false,
    status: /** @type {string} */ ('AGY_FAILED'),
    exit_code: /** @type {number} */ (EXIT.AGY_FAILED),
    plugin_version: pluginMeta.version,
    node_version: process.version,
    platform: effPlatform,
    os_release: effRelease,
    binary: /** @type {string | null} */ (null),
    version: /** @type {string | null} */ (null),
    is_wsl: wsl,
    wsl_version: wslInfo.wslVersion,
    git_check: gitCheck,
    auto_support: /** @type {import('./binary.mjs').AutoSupport | null} */ (null),
    help_flags: /** @type {{ ok: boolean, missing: string[], error: string | null } | null} */ (null),
    capabilities: /** @type {import('./capabilities.mjs').CapabilityRecord | null} */ (null),
    config_check: /** @type {DoctorConfigCheck | null} */ (null),
    models_check: /** @type {{ ok: boolean, count: number, error: string | null } | null} */ (null),
    plugin_config: {
      sources: pluginCfg.sources,
      resolved: pluginCfg.resolved,
      review_defaults: {
        concurrency: pluginCfg.parsed.review_concurrency,
        max_diff_chars: pluginCfg.parsed.review_max_diff_chars,
      },
      warnings: pluginCfg.warnings,
    },
    stdio_mcp_servers: stdioMcpServers,
    admin_settings: adminSettings,
    permissions_audit: permissionsAudit,
    containment,
    config_audit: configAudit,
    migration_sync: probeMigrationSync(homeDir),
    hook_bridge: probeHookBridge(homeDir, skipHostGeminiAudits, process.cwd()),
    permission_guard: probePermissionGuard(homeDir, skipHostGeminiAudits),
    ambient_env_vars_scrubbed: detectAmbientEnvVars(),
    warnings,
  };
  function printReport() {
    if (!support) {
      emitJson(report, pretty);
      return;
    }
    // Keep free-form paths, CLI output, configuration and errors local.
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
      migration_sync_status: report.migration_sync?.status ?? null,
      hook_bridge_ok: report.hook_bridge?.ok ?? null,
      permission_guard_ok: report.permission_guard?.ok ?? null,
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
  const capabilities = probeAgyCapabilities({ resolved, version: parsedVer, helpRes });
  report.capabilities = capabilities;
  for (const mode of ['acp', 'client-enforcement']) {
    const missing = capabilities.modes[mode]?.missing ?? [];
    if (missing.length > 0) warnings.push(`This agy build lacks ${missing.join(', ')}, which ${mode} runs depend on`);
  }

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
