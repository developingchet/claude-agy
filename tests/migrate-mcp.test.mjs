// MCP server migration and the hidden stdio launcher (scripts/mcp-hidden.mjs).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  REPO_ROOT,
  buildSyntheticFixture,
  dryRunAndApply,
  fixtureArgs,
  runMigrateCli,
  withTempDir,
  writeJson,
  writeText,
} from './helpers/migrate-fixtures.mjs';

// ---------------------------------------------------------------------------
// 18. Project MCP servers stay workspace-scoped
// ---------------------------------------------------------------------------
test('migrate 18: repo .mcp.json servers are staged in <repo>/.agents/mcp_config.json, not globally', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    writeJson(path.join(fx.repoNormal, '.mcp.json'), {
      mcpServers: { 'repo-only-srv': { command: 'node', args: ['repo-server.js'] } },
    });

    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--include-repos'];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, `Dry failed: ${dry.stdout}`);
    const apply = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(apply.code, 0, `Apply failed: ${apply.stdout}`);

    const workspaceMcpPath = path.join(fx.repoNormal, '.agents', 'mcp_config.json');
    assert.equal(fs.existsSync(workspaceMcpPath), true, 'Workspace MCP config must be written under the repository');
    const workspaceMcp = JSON.parse(fs.readFileSync(workspaceMcpPath, 'utf8'));
    assert.ok(workspaceMcp.mcpServers['repo-only-srv']);
    assert.equal(workspaceMcp.mcpServers['repo-only-srv'].command, 'node');

    const globalMcpPath = path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'mcp_config.json');
    const globalMcp = fs.existsSync(globalMcpPath)
      ? JSON.parse(fs.readFileSync(globalMcpPath, 'utf8'))
      : { mcpServers: {} };
    assert.equal(
      Object.prototype.hasOwnProperty.call(globalMcp.mcpServers, 'repo-only-srv'),
      false,
      'Project-scoped MCP servers must not be promoted to the global claude-user plugin',
    );
  });
});

test('migrate 27: --only mcp plans the user-scoped mcp_config.json and the claude-user manifest', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const res = runMigrateCli(['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--json', '--only', 'mcp']);
    assert.equal(res.code, 0, res.stdout);
    const files = res.json?.operations?.files_to_write || [];
    const claudeUserDir = path.join(fx.geminiConfigDir, 'plugins', 'claude-user');
    const mcpConfig = files.find((f) => f.category === 'mcp_servers');
    assert.ok(mcpConfig, '--only mcp must plan the claude-user mcp_config.json');
    assert.equal(mcpConfig.path, path.join(claudeUserDir, 'mcp_config.json'));
    assert.ok(
      files.some((f) => f.category === 'claude_user_plugin' && f.path === path.join(claudeUserDir, 'plugin.json')),
      'AGY needs the claude-user plugin.json to load mcp_config.json',
    );
    assert.equal(
      files.some((f) => f.category === 'mcp_launcher'),
      process.platform === 'win32',
      'the hidden launcher is planned on Windows only',
    );
    for (const file of files) {
      assert.ok(
        ['mcp_servers', 'mcp_launcher', 'claude_user_plugin', 'plugin_mcp', 'plugin_mcp_entry', 'plugin_mcp_support', 'claude_plugin']
          .includes(file.category),
        `--only mcp emitted ${file.category}`,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// Hidden stdio launcher (scripts/mcp-hidden.mjs), Windows only
// ---------------------------------------------------------------------------
const LAUNCHER = path.join(REPO_ROOT, 'scripts', 'mcp-hidden.mjs');
const windowsOnly = { skip: process.platform !== 'win32' && 'the launcher is only staged on Windows' };
const HOSTILE_ARGS = Object.freeze([
  'two words',
  'q"uote',
  'a"b c"d',
  'a&b',
  'p|q <r> s',
  '%PATH%',
  'x %PATH% y',
  '100%',
  'x^y',
  '(x)',
  '!PATH!',
  'trail\\',
  'dir with space\\',
  'a\\"b',
  'a\\%PATH%',
  '',
]);

function withLauncherFixture(fn) {
  return withTempDir(async (root) => {
    const dir = path.join(root, 'dir with space');
    fs.mkdirSync(dir);
    writeText(path.join(dir, 'argv.js'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
    writeText(path.join(dir, 'argvshim.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0argv.js" %*\r\n`);
    return fn(dir);
  });
}

function runLauncher(args, env = process.env) {
  return spawnSync(process.execPath, [LAUNCHER, ...args], {
    env,
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 20000,
  });
}

test('mcp-hidden passes arguments byte-identical to an executable whose path has a space', windowsOnly, async () => {
  await withLauncherFixture(async (dir) => {
    const nodeCopy = path.join(dir, 'node.exe');
    try {
      fs.linkSync(process.execPath, nodeCopy);
    } catch {
      fs.copyFileSync(process.execPath, nodeCopy);
    }
    const res = runLauncher([nodeCopy, path.join(dir, 'argv.js'), ...HOSTILE_ARGS]);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), HOSTILE_ARGS);
  });
});

test('mcp-hidden passes arguments byte-identical through a .cmd shim in a directory with a space', windowsOnly, async () => {
  await withLauncherFixture(async (dir) => {
    const byPath = runLauncher([path.join(dir, 'argvshim.cmd'), ...HOSTILE_ARGS]);
    assert.equal(byPath.status, 0, byPath.stderr);
    assert.deepEqual(JSON.parse(byPath.stdout), HOSTILE_ARGS);

    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
    env.PATH = `${dir};${process.env.PATH}`;
    const byName = runLauncher(['argvshim', 'two words', '%PATH%'], env);
    assert.equal(byName.status, 0, byName.stderr);
    assert.deepEqual(JSON.parse(byName.stdout), ['two words', '%PATH%'], 'a bare name resolves to the .cmd through PATHEXT');
  });
});

test('mcp-hidden refuses a line break in an argument to a batch file', windowsOnly, async () => {
  await withLauncherFixture(async (dir) => {
    for (const arg of ['a\nb', 'a\r\nb', 'a\rb']) {
      const res = runLauncher([path.join(dir, 'argvshim.cmd'), arg]);
      assert.equal(res.status, 1);
      assert.equal(res.stdout, '');
      assert.match(res.stderr, /line break/);
    }
  });
});

test('mcp-hidden propagates the exit code and reports a missing command', windowsOnly, () => {
  const exited = runLauncher([process.execPath, '-e', 'process.exit(7)']);
  assert.equal(exited.status, 7);
  const missing = runLauncher(['claude-agy-no-such-command']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /cannot find claude-agy-no-such-command/);
  const empty = runLauncher([]);
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /missing command/);
});

test('project .mcp.json servers follow disabledMcpjsonServers and enableAllProjectMcpServers', async () => {
  await withTempDir(async (root) => {
    const servers = {
      alpha: { command: 'node', args: ['a.js'] },
      beta: { command: 'node', args: ['b.js'] },
      gamma: { command: 'node', args: ['c.js'] },
    };
    const fx = buildSyntheticFixture(path.join(root, 'all'));
    writeJson(path.join(fx.repoNormal, '.mcp.json'), { mcpServers: servers });
    const settingsPath = path.join(fx.claudeDir, 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    settings.disabledMcpjsonServers = ['alpha'];
    settings.enableAllProjectMcpServers = true;
    writeJson(settingsPath, settings);
    const { dry } = dryRunAndApply(fixtureArgs(fx, '--include-repos'));
    const workspace = JSON.parse(fs.readFileSync(path.join(fx.repoNormal, '.agents', 'mcp_config.json'), 'utf8'));
    assert.deepEqual(Object.keys(workspace.mcpServers).sort(), ['beta', 'gamma']);
    const disabled = (dry.stays_behind || []).find((s) => s.category === 'mcp_disabled');
    assert.equal(disabled.name, 'alpha');

    const fx2 = buildSyntheticFixture(path.join(root, 'gated'));
    writeJson(path.join(fx2.repoNormal, '.mcp.json'), { mcpServers: servers });
    const settings2Path = path.join(fx2.claudeDir, 'settings.json');
    const settings2 = JSON.parse(fs.readFileSync(settings2Path, 'utf8'));
    settings2.disabledMcpjsonServers = ['gamma'];
    settings2.enabledMcpjsonServers = ['beta'];
    settings2.enableAllProjectMcpServers = false;
    writeJson(settings2Path, settings2);
    const { dry: dry2 } = dryRunAndApply(fixtureArgs(fx2, '--include-repos'));
    const workspace2 = JSON.parse(fs.readFileSync(path.join(fx2.repoNormal, '.agents', 'mcp_config.json'), 'utf8'));
    assert.deepEqual(Object.keys(workspace2.mcpServers), ['beta']);
    const behind2 = dry2.stays_behind || [];
    assert.equal(behind2.find((s) => s.category === 'mcp_not_approved')?.name, 'alpha');
    assert.equal(behind2.find((s) => s.category === 'mcp_disabled')?.name, 'gamma');
  });
});
