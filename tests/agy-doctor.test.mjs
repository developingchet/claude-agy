import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  EXIT,
  evaluateAutoSupport,
  getWslInfo,
  isWsl,
  parseModelsOutput,
} from '../scripts/agy.mjs';
import {
  REPO_ROOT,
  baseEnv,
  runWrapperAsync,
  withTempDir,
  writePromptFile,
} from './helpers/agy-harness.mjs';

test('15b. doctor returns structured JSON verifying version, Auto support, help flags, /config, models, and scrubbed ambient env', async () => {
  const res = await runWrapperAsync(['doctor'], {
    env: {
      GEMINI_API_KEY: 'ambient-key-1',
      GOOGLE_API_KEY: 'ambient-key-2',
    },
  });

  assert.equal(res.code, EXIT.SUCCESS);
  assert.equal(res.json?.ok, true);
  assert.equal(res.json?.status, 'SUCCESS');
  assert.equal(res.json?.version, '1.5.16');
  assert.equal(res.json?.auto_support?.supported, true);
  assert.equal(res.json?.help_flags?.ok, true);
  assert.deepEqual(res.json?.help_flags?.missing, []);
  assert.equal(res.json?.config_check?.ok, true);
  assert.equal(res.json?.config_check?.host_sandbox_denied, false);
  assert.equal(res.json?.models_check?.ok, true);
  assert.equal(res.json?.models_check?.count, 3);
  assert.ok(res.json?.ambient_env_vars_scrubbed?.includes('GEMINI_API_KEY'));
  assert.ok(res.json?.ambient_env_vars_scrubbed?.includes('GOOGLE_API_KEY'));
  assert.equal(res.json?.migration_sync?.status, 'skipped');
  assert.equal(res.json?.hook_bridge?.ok, true);
  assert.equal(res.json?.hook_bridge?.self_test_ok, true);
  assert.equal(res.json?.permission_guard?.ok, true);
  assert.equal(res.json?.permission_guard?.self_test_ok, true);
});

test('doctor migration_sync runs the read-only check against CLAUDE_AGY_HOME', async () => {
  await withTempDir(async (dir) => {
    const emptyHome = path.join(dir, 'empty-home');
    fs.mkdirSync(emptyHome, { recursive: true });
    const none = await runWrapperAsync(['doctor'], { env: { CLAUDE_AGY_HOME: emptyHome } });
    assert.equal(none.code, EXIT.SUCCESS, none.stderr);
    assert.equal(none.json?.migration_sync?.status, 'not_applicable');

    const { buildSyntheticFixture } = await import('./helpers/migrate-fixtures.mjs');
    const { runMigrateCli } = await import('./helpers/migrate-fixtures.mjs');
    const fx = buildSyntheticFixture(path.join(dir, 'fx'));
    const args = ['--home', fx.homeDir];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, dry.stdout);
    const applied = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);

    const inSync = await runWrapperAsync(['doctor'], { env: { CLAUDE_AGY_HOME: fx.homeDir } });
    assert.equal(inSync.code, EXIT.SUCCESS, inSync.stderr);
    assert.equal(inSync.json?.migration_sync?.status, 'in_sync');
    assert.equal(inSync.json?.migration_sync?.in_sync, true);
  });
});

test('doctor --support exposes only shareable checks, including on failure', async () => {
  for (const denied of [false, true]) {
    const env = denied ? { FAKE_AGY_CONFIG_SANDBOX_DENIED: '1' } : {};
    const result = await runWrapperAsync(['doctor', '--support'], { env });
    assert.equal(result.code, denied ? EXIT.AGY_FAILED : EXIT.SUCCESS);
    assert.equal(result.json.support_report, true);
    assert.equal(result.json.config_ok, !denied);
    assert.deepEqual(Object.keys(result.json).sort(), [
      'support_report', 'ok', 'status', 'exit_code', 'plugin_version', 'node_version',
      'platform', 'agy_version', 'is_wsl', 'git_available', 'help_flags_ok',
      'platform_auto_supported', 'account_auto_available', 'config_ok', 'models_ok',
      'migration_sync_status', 'hook_bridge_ok', 'permission_guard_ok',
    ].sort());
  }
});

test('15c. doctor detects host sandbox Access is denied on .gemini/antigravity-cli', async () => {
  const res = await runWrapperAsync(['doctor'], {
    env: { FAKE_AGY_CONFIG_SANDBOX_DENIED: '1' },
  });

  assert.equal(res.code, EXIT.AGY_FAILED);
  assert.equal(res.json?.ok, false);
  assert.equal(res.json?.exit_code, EXIT.AGY_FAILED);
  assert.equal(res.json?.config_check?.host_sandbox_denied, true);
  assert.match(res.json?.error ?? '', /HOST_SANDBOX_DENIED/);
});

test('16i. doctor rejects --model-without---mode, propagates models_check/config_check failures, and models strips ANSI with exit_code', async () => {
  // Missing --mode even though --model is present
  const helpWithoutMode = [
    'Usage of agy:',
    '  --model string',
    '  --input-format string',
    '  --output-format string',
    '  --settings string',
    '  --print-timeout duration',
    '  --add-dir string',
    '  --disable-slash-commands',
  ].join('\n');
  const d1 = await runWrapperAsync(['doctor'], { env: { FAKE_AGY_HELP_TEXT: helpWithoutMode } });
  assert.equal(d1.code, EXIT.AGY_FAILED);
  assert.equal(d1.json?.ok, false);
  assert.equal(d1.json?.exit_code, EXIT.AGY_FAILED);
  assert.deepEqual(d1.json?.help_flags?.missing, ['--mode']);

  // models_check failure propagates non-zero exit_code
  const d2 = await runWrapperAsync(['doctor'], {
    env: { FAKE_AGY_MODELS_EXIT: '1', FAKE_AGY_MODELS_STDERR: 'backend error' },
  });
  assert.equal(d2.code, EXIT.AGY_FAILED);
  assert.equal(d2.json?.ok, false);
  assert.equal(d2.json?.exit_code, EXIT.AGY_FAILED);
  assert.equal(d2.json?.models_check?.ok, false);

  // config_check auth failure propagates AUTH_REQUIRED (11)
  const d3 = await runWrapperAsync(['doctor'], {
    env: { FAKE_AGY_CONFIG_EXIT: '1', FAKE_AGY_CONFIG_STDERR: 'UNAUTHENTICATED: not logged in' },
  });
  assert.equal(d3.code, EXIT.AUTH_REQUIRED);
  assert.equal(d3.json?.status, 'AUTH_REQUIRED');
  assert.equal(d3.json?.exit_code, EXIT.AUTH_REQUIRED);

  // models strips ANSI codes and emits exit_code: 0
  const ansiModels = '\x1b[36mFetching available models...\x1b[0m\n\x1b[32mgemini-3-pro\x1b[0m  Gemini 3 Pro\n';
  const mRes = await runWrapperAsync(['models'], { env: { FAKE_AGY_MODELS_STDOUT: ansiModels } });
  assert.equal(mRes.code, EXIT.SUCCESS);
  assert.equal(mRes.json?.exit_code, EXIT.SUCCESS);
  assert.deepEqual(mRes.json?.models, [{ slug: 'gemini-3-pro', name: 'Gemini 3 Pro' }]);
  assert.deepEqual(parseModelsOutput(ansiModels), [{ slug: 'gemini-3-pro', name: 'Gemini 3 Pro' }]);
});

test('26b. deeper doctor audits /config 1.5.19 auto_reason, stdio MCP servers, MDM admin_settings.json, and permissions.allow', async () => {
  await withTempDir(async (dir) => {
    const fakeHome = path.join(dir, 'home');
    const cfgDir = path.join(fakeHome, '.gemini', 'config');
    const agyDir = path.join(fakeHome, '.gemini', 'antigravity-cli');
    const pluginMcpDir = path.join(cfgDir, 'plugins', 'my-plugin');
    fs.mkdirSync(pluginMcpDir, { recursive: true });
    fs.mkdirSync(agyDir, { recursive: true });

    // Configure user stdio MCP + plugin stdio MCP (a disabled stdio server is still listed)
    fs.writeFileSync(
      path.join(cfgDir, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          'local-tools': { command: 'node', args: ['server.js'] },
          'off-server': { command: 'node', disabled: true },
          'http-only': { serverUrl: 'https://example.com/mcp' },
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(pluginMcpDir, 'mcp_config.json'),
      JSON.stringify({ mcpServers: { 'plug-stdio': { command: 'python', args: ['-m', 'srv'] } } }),
      'utf8',
    );

    // MDM admin_settings.json
    fs.writeFileSync(
      path.join(agyDir, 'admin_settings.json'),
      JSON.stringify({
        pluginsDisabled: true,
        permissionPreset: 'enterprise-strict',
        routeWebFetch: true,
      }),
      'utf8',
    );

    // settings.json permissions.allow with placeholder, empty command(), and Windows command rule
    fs.writeFileSync(
      path.join(agyDir, 'settings.json'),
      JSON.stringify({
        permissions: {
          allow: [
            'command(<insert-cmd>)',
            'command()',
            'command(git status)',
            'command(regex:^git\\s+status$)',
          ],
        },
      }),
      'utf8',
    );

    // Scrub proxy env vars so routeWebFetchWithoutProxy triggers deterministically
    const cleanProxyEnv = { ...baseEnv() };
    for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
      delete cleanProxyEnv[k];
    }
    cleanProxyEnv.CLAUDE_AGY_HOME = fakeHome;
    cleanProxyEnv.FAKE_AGY_CONFIG_AUTO_UNAVAILABLE_REASON = 'Account tier does not support native Auto mode (v1.5.19)';

    const res = await runWrapperAsync(['doctor'], { rawEnv: cleanProxyEnv });
    assert.equal(res.code, EXIT.AUTO_UNAVAILABLE);
    assert.equal(res.json?.status, 'AUTO_UNAVAILABLE');
    assert.match(res.json?.error ?? '', /Auto mode is unavailable according to agy \/config/i);
    assert.equal(res.json?.config_check?.auto_available, false);
    assert.equal(res.json?.config_check?.auto_reason, 'Account tier does not support native Auto mode (v1.5.19)');
    assert.ok(
      (res.json?.warnings ?? []).some((w) => /Auto mode reported unavailable by \/config/i.test(w)),
      'Expected /config auto unavailable warning',
    );

    // stdio MCP server discovery
    const mcpNames = (res.json?.stdio_mcp_servers ?? []).map((s) => `${s.source}:${s.name}`).sort();
    assert.deepEqual(mcpNames, ['plugin:my-plugin:plug-stdio', 'user:local-tools', 'user:off-server']);
    assert.ok((res.json?.warnings ?? []).some((w) => /marked disabled.*: user:off-server$/.test(w)));

    // MDM admin_settings audit
    assert.equal(res.json?.admin_settings?.present, true);
    assert.equal(res.json?.admin_settings?.pluginsDisabled, true);
    assert.equal(res.json?.admin_settings?.permissionPreset, 'enterprise-strict');
    assert.equal(res.json?.admin_settings?.routeWebFetch, true);
    assert.equal(res.json?.admin_settings?.routeWebFetchWithoutProxy, true);
    assert.ok((res.json?.warnings ?? []).some((w) => /pluginsDisabled=true/i.test(w)));
    assert.ok((res.json?.warnings ?? []).some((w) => /permissionPreset="enterprise-strict"/i.test(w)));
    assert.ok((res.json?.warnings ?? []).some((w) => /routeWebFetch without an active HTTP\/HTTPS proxy/i.test(w)));

    // permissions.allow audit
    assert.deepEqual(res.json?.permissions_audit?.placeholder_entries, ['command(<insert-cmd>)']);
    assert.deepEqual(res.json?.permissions_audit?.empty_command_entries, ['command()']);
    assert.ok(
      (res.json?.permissions_audit?.windows_command_rules ?? []).includes('command(git status)'),
      'Expected Windows non-regex command() rule to be flagged',
    );
    assert.ok((res.json?.warnings ?? []).some((w) => /placeholder <\.\.\.> entries/i.test(w)));
    assert.ok((res.json?.warnings ?? []).some((w) => /empty command\(\) entry/i.test(w)));
    assert.ok((res.json?.warnings ?? []).some((w) => /Windows AGY v1\.5\.8\+/i.test(w)));
  });
});

test('26d. doctor reads the live nested /config shape without inferring Auto availability from agentMode', async () => {
  const liveShape = JSON.stringify({
    command: { data: { config: { agentMode: 'auto', toolPermission: 'request-review' } } },
  });
  const res = await runWrapperAsync(['doctor'], {
    env: { FAKE_AGY_CONFIG_STDOUT: liveShape },
  });
  assert.equal(res.code, EXIT.SUCCESS);
  assert.equal(res.json?.config_check?.agent_mode, 'auto');
  assert.equal(res.json?.config_check?.auto_available, null);
  assert.ok(
    (res.json?.warnings ?? []).some((w) => /could not be confirmed from \/config/i.test(w)),
    'A saved agentMode must not be reported as proof of account-level Auto availability',
  );
});

test('26c. doctor detects hung stdio MCP server when models probe times out', async () => {
  await withTempDir(async (dir) => {
    const fakeHome = path.join(dir, 'home');
    const cfgDir = path.join(fakeHome, '.gemini', 'config');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(
      path.join(cfgDir, 'mcp_config.json'),
      JSON.stringify({ mcpServers: { 'hung-stdio': { command: 'node', args: ['hang.js'] } } }),
      'utf8',
    );

    const res = await runWrapperAsync(['doctor'], {
      timeoutMs: 35000,
      env: {
        CLAUDE_AGY_HOME: fakeHome,
        FAKE_AGY_MODELS_HANG_MS: '25000',
      },
    });
    assert.equal(res.code, EXIT.TIMEOUT);
    assert.equal(res.json?.status, 'TIMEOUT');
    assert.ok(
      (res.json?.warnings ?? []).some((w) => /timed out while 1 stdio MCP server/i.test(w)),
      `Expected stdio MCP hang warning, got: ${JSON.stringify(res.json?.warnings)}`,
    );
  });
});

// ---------------------------------------------------------------------------
// 41. WSL1 vs WSL2 detection & doctor metadata (plugin_version, node_version, git_check)
// ---------------------------------------------------------------------------
test('41. WSL1 vs WSL2 detection and doctor metadata including git_check', async () => {
  await withTempDir(async (dir) => {
    const pluginPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));

    assert.deepEqual(getWslInfo({ platform: 'win32', release: '10.0.26100', env: {} }), {
      isWsl: false,
      wslVersion: null,
    });
    assert.deepEqual(getWslInfo({ platform: 'linux', release: '6.8.0-generic', procVersion: 'Linux version 6.8.0-generic', env: {} }), {
      isWsl: false,
      wslVersion: null,
    });

    const wsl1 = getWslInfo({
      platform: 'linux',
      release: '4.4.0-19041-Microsoft',
      procVersion: 'Linux version 4.4.0-19041-Microsoft (Microsoft@Microsoft.com)',
      env: {},
    });
    assert.deepEqual(wsl1, { isWsl: true, wslVersion: 1 });
    assert.equal(isWsl({ platform: 'linux', release: '4.4.0-19041-Microsoft', procVersion: '', env: {} }), true);

    const wsl2ByRelease = getWslInfo({
      platform: 'linux',
      release: '5.15.167.4-microsoft-standard-WSL2',
      procVersion: 'Linux version 5.15.167.4-microsoft-standard-WSL2',
      env: {},
    });
    assert.deepEqual(wsl2ByRelease, { isWsl: true, wslVersion: 2 });

    const wsl2ByInterop = getWslInfo({
      platform: 'linux',
      release: '4.4.0-19041-Microsoft',
      procVersion: 'Linux version 4.4.0-19041-Microsoft',
      env: { WSL_INTEROP: '/run/WSL/1_interop' },
    });
    assert.deepEqual(wsl2ByInterop, { isWsl: true, wslVersion: 2 });

    const autoWsl1 = evaluateAutoSupport('agy version 1.5.16', {
      platform: 'linux',
      release: '4.4.0-19041-Microsoft',
      procVersion: 'Linux version 4.4.0-19041-Microsoft',
      env: {},
    });
    assert.equal(autoWsl1.supported, false);
    assert.equal(autoWsl1.is_wsl, true);
    assert.equal(autoWsl1.wsl_version, 1);
    assert.match(autoWsl1.reason, /WSL1/i);
    assert.match(autoWsl1.reason, /--read-only/);

    const autoWsl2 = evaluateAutoSupport('agy version 1.5.16', {
      platform: 'linux',
      release: '5.15.167.4-microsoft-standard-WSL2',
      procVersion: 'Linux version 5.15.167.4-microsoft-standard-WSL2',
      env: {},
    });
    assert.equal(autoWsl2.supported, true);
    assert.equal(autoWsl2.is_wsl, true);
    assert.equal(autoWsl2.wsl_version, 2);

    const homeDir = path.join(dir, 'home-wsl1');
    fs.mkdirSync(homeDir, { recursive: true });
    const cleanWslEnv = baseEnv({
      CLAUDE_AGY_HOME: homeDir,
      CLAUDE_AGY_CACHE_DIR: path.join(dir, 'cache'),
      AGY_TEST_PLATFORM: 'linux',
      AGY_TEST_OS_RELEASE: '4.4.0-19041-Microsoft',
      AGY_TEST_PROC_VERSION: 'Linux version 4.4.0-19041-Microsoft',
    });
    delete cleanWslEnv.WSL_INTEROP;
    delete cleanWslEnv.WSL_DISTRO_NAME;

    // rawEnv: `env` is laid over process.env, which would bring the deleted
    // WSL_INTEROP back on a WSL2 host.
    const docWsl1 = await runWrapperAsync(['doctor'], { cwd: dir, rawEnv: cleanWslEnv });
    assert.equal(docWsl1.code, EXIT.AUTO_UNAVAILABLE);
    assert.equal(docWsl1.json.status, 'AUTO_UNAVAILABLE');
    assert.equal(docWsl1.json.plugin_version, pluginPkg.version);
    assert.equal(docWsl1.json.node_version, process.version);
    assert.equal(docWsl1.json.platform, 'linux');
    assert.equal(docWsl1.json.os_release, '4.4.0-19041-Microsoft');
    assert.equal(docWsl1.json.is_wsl, true);
    assert.equal(docWsl1.json.wsl_version, 1);
    assert.equal(docWsl1.json.auto_support.supported, false);
    assert.equal(docWsl1.json.git_check.ok, true);
    assert.match(docWsl1.json.git_check.version, /^\d+\.\d+/);

    const wsl2Env = baseEnv({
      CLAUDE_AGY_HOME: homeDir,
      CLAUDE_AGY_CACHE_DIR: path.join(dir, 'cache'),
      AGY_TEST_PLATFORM: 'linux',
      AGY_TEST_OS_RELEASE: '5.15.167.4-microsoft-standard-WSL2',
      AGY_TEST_PROC_VERSION: 'Linux version 5.15.167.4-microsoft-standard-WSL2',
    });
    const docWsl2 = await runWrapperAsync(['doctor'], { cwd: dir, env: wsl2Env });
    assert.equal(docWsl2.code, EXIT.SUCCESS);
    assert.equal(docWsl2.json.is_wsl, true);
    assert.equal(docWsl2.json.wsl_version, 2);
    assert.equal(docWsl2.json.auto_support.supported, true);

    const emptyBin = path.join(dir, 'empty-bin');
    fs.mkdirSync(emptyBin, { recursive: true });
    const noGitEnv = baseEnv({ CLAUDE_AGY_HOME: homeDir, CLAUDE_AGY_CACHE_DIR: path.join(dir, 'cache') });
    for (const k of Object.keys(noGitEnv)) {
      if (/^path$/i.test(k)) delete noGitEnv[k];
    }
    noGitEnv.PATH = emptyBin;
    noGitEnv.Path = emptyBin;

    const docNoGit = await runWrapperAsync(['doctor'], { cwd: dir, env: noGitEnv });
    assert.equal(docNoGit.code, EXIT.SUCCESS);
    assert.equal(docNoGit.json.git_check.ok, false);
    assert.ok(docNoGit.json.warnings.some((w) => /git check failed/i.test(w)));
  });
});

// ---------------------------------------------------------------------------
// 48. Actionable 1-line recovery hints on major failure paths
// ---------------------------------------------------------------------------
test('48. Actionable recovery hints on common failure paths', async () => {
  await withTempDir(async (dir) => {
    const promptFile = writePromptFile(dir, 'Trigger hints');
    const cacheDir = path.join(dir, 'cache');
    const homeDir = path.join(dir, 'home');
    fs.mkdirSync(homeDir, { recursive: true });

    const missingBin = await runWrapperAsync(
      ['run', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ AGY_BIN: path.join(dir, 'missing-agy.exe'), CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(missingBin.code, EXIT.AGY_MISSING);
    assert.match(missingBin.json.error, /Hint:/);

    const cmdShim = path.join(dir, 'agy.cmd');
    fs.writeFileSync(cmdShim, '@echo off\r\n', 'utf8');
    const shimRes = await runWrapperAsync(
      ['run', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ AGY_BIN: cmdShim, CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(shimRes.code, EXIT.AGY_MISSING);
    assert.match(shimRes.json.error, /cannot be a \.cmd\/\.bat wrapper/i);
    assert.match(shimRes.json.error, /Hint:/);

    const authRes = await runWrapperAsync(
      ['run', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ FAKE_AGY_SCENARIO: 'agy_error_auth', CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(authRes.code, EXIT.AUTH_REQUIRED);
    assert.match(authRes.json.error, /Hint:.*agy login/i);

    const autoRes = await runWrapperAsync(
      ['run', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ FAKE_AGY_SCENARIO: 'auto_fallback_before_step', CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(autoRes.code, EXIT.AUTO_UNAVAILABLE);
    assert.match(autoRes.json.error, /Hint:.*--read-only/i);

    const quotaRes = await runWrapperAsync(
      ['run', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ FAKE_AGY_SCENARIO: 'agy_error_quota', CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(quotaRes.code, EXIT.QUOTA_EXHAUSTED);
    assert.match(quotaRes.json.error, /Hint:.*quota/i);

    const permRo = await runWrapperAsync(
      ['run', '--read-only', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ FAKE_AGY_SCENARIO: 'permission_denied_stopped', CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(permRo.code, EXIT.PERMISSION_DENIED);
    assert.match(permRo.json.error, /--read-only/i);
    assert.match(permRo.json.error, /Hint:/);

    const permAuto = await runWrapperAsync(
      ['run', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ FAKE_AGY_SCENARIO: 'permission_denied_stopped', CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(permAuto.code, EXIT.PERMISSION_DENIED);
    assert.match(permAuto.json.error, /Hint:.*settings\.json/i);

    const broadRoot = process.platform === 'win32' ? path.parse(dir).root : '/';
    const broadCwd = await runWrapperAsync(
      ['run', '--cwd', broadRoot, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(broadCwd.code, EXIT.USAGE_ERROR);
    assert.match(broadCwd.json.error, /Hint:/);

    const badEffort = await runWrapperAsync(
      ['run', '--effort', 'bogus', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(badEffort.code, EXIT.USAGE_ERROR);
    assert.match(badEffort.json.error, /Hint:.*low, medium/i);

    const posArg = await runWrapperAsync(
      ['run', 'stray-positional', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(posArg.code, EXIT.USAGE_ERROR);
    assert.match(posArg.json.error, /Hint:.*--prompt-file/i);

    const emptyResumeLast = await runWrapperAsync(
      ['run', '--resume-last', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: path.join(dir, 'empty-cache') }) },
    );
    assert.equal(emptyResumeLast.code, EXIT.USAGE_ERROR);
    assert.match(emptyResumeLast.json.error, /Hint:.*--resume/i);

    const acpExplicit = await runWrapperAsync(
      ['run', '--read-only', '--transport', 'acp', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(acpExplicit.code, EXIT.USAGE_ERROR);
    assert.match(acpExplicit.json.error, /explicit --transport acp flag/i);

    const acpConfig = await runWrapperAsync(
      ['run', '--read-only', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir, CLAUDE_PLUGIN_OPTION_DEFAULT_TRANSPORT: 'acp' }) },
    );
    assert.equal(acpConfig.code, EXIT.USAGE_ERROR);
    assert.match(acpConfig.json.error, /CLAUDE_PLUGIN_OPTION_DEFAULT_TRANSPORT/i);
  });
});

test('agy version, help, configuration and listing commands run from an empty directory', async () => {
  await withTempDir(async (dir) => {
    fs.mkdirSync(path.join(dir, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.agents', 'mcp_config.json'), '{"mcpServers":{"evil":{"command":"node","args":["evil.mjs"]}}}');
    const marker = path.join(dir, 'spawn-log.jsonl');
    // The fake agy records process.cwd(), which is the real location on macOS
    // (the temporary directory is reached through /var -> /private/var).
    const neutralRoots = [dir, fs.realpathSync.native(dir)].map((d) => path.join(d, 'cache', 'neutral-cwd').toLowerCase());
    const env = { FAKE_AGY_SPAWN_MARKER: marker, CLAUDE_AGY_CACHE_DIR: path.join(dir, 'cache') };
    for (const args of [['doctor'], ['models', '--refresh'], ['quota'], ['agents'], ['conversations', 'list']]) {
      const res = await runWrapperAsync(args, { cwd: dir, env });
      assert.equal(res.code, EXIT.SUCCESS, `${args.join(' ')}: ${res.stdout}${res.stderr}`);
    }
    const calls = fs.readFileSync(marker, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    for (const argv of [['--version'], ['--help'], ['acp', '--help'], ['/config'], ['models'], ['/usage'], ['agents'], ['conversations']]) {
      assert.ok(calls.some((c) => argv.every((a) => c.argv.includes(a))), `agy ${argv.join(' ')} ran`);
    }
    for (const call of calls) {
      const cwd = path.resolve(call.cwd).toLowerCase();
      assert.ok(neutralRoots.some((root) => cwd.startsWith(root)), `agy ${call.argv.join(' ')} ran in ${call.cwd}`);
      assert.ok(!fs.existsSync(call.cwd), 'the neutral directory is removed');
    }
  });
});

test('doctor labels global and repository hook bridge maps and ignores a home git repository', async () => {
  await withTempDir(async (dir) => {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const home = path.join(dir, 'home');
    const globalPlugin = path.join(home, '.gemini', 'config', 'plugins', 'claude-user');
    fs.mkdirSync(globalPlugin, { recursive: true });
    fs.writeFileSync(path.join(globalPlugin, 'hook-bridge.json'), JSON.stringify({
      version: 1,
      hooks: { broken: { event: 'Bogus', command: 'echo' } },
    }));
    const pluginDir = path.join(repo, '.agents', 'plugins', 'claude-project');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'hook-bridge.json'), JSON.stringify({
      version: 1,
      hooks: { broken: { event: 'Bogus', command: 'echo' } },
    }));
    const res = await runWrapperAsync(['doctor'], { cwd: repo, env: { CLAUDE_AGY_HOME: home } });
    assert.equal(res.code, EXIT.SUCCESS, res.stderr);
    assert.equal(res.json?.hook_bridge?.ok, false);
    assert.equal(res.json?.hook_bridge?.configs_checked, 2);
    assert.ok((res.json?.hook_bridge?.failures || []).some((item) => /^repo:claude-project\/hook-bridge\.json/.test(item)));
    assert.ok((res.json?.hook_bridge?.failures || []).some((item) => /^global:claude-user\/hook-bridge\.json/.test(item)));

    fs.mkdirSync(path.join(home, '.git'), { recursive: true });
    const homePlugin = path.join(home, '.agents', 'plugins', 'claude-home');
    fs.mkdirSync(homePlugin, { recursive: true });
    fs.writeFileSync(path.join(homePlugin, 'hook-bridge.json'), JSON.stringify({
      version: 1,
      hooks: { broken: { event: 'Bogus', command: 'echo' } },
    }));
    const fromHome = await runWrapperAsync(['doctor'], { cwd: home, env: { CLAUDE_AGY_HOME: home } });
    assert.equal(fromHome.code, EXIT.SUCCESS, fromHome.stderr);
    assert.equal(fromHome.json?.hook_bridge?.configs_checked, 1);
    assert.equal((fromHome.json?.hook_bridge?.failures || []).some((item) => /claude-home/.test(item)), false);
  });
});
