// Desktop permissions guide and the parity verifier.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  buildSyntheticFixture,
  REPO_ROOT,
  runMigrateCli,
  withTempDir,
  writeJson,
} from './helpers/migrate-fixtures.mjs';
import { buildDesktopPermissionsGuideMarkdown } from '../scripts/lib/migrate/desktop-guide.mjs';
import {
  parseMcpListCheck,
  parseMcpListOutput,
  parsePluginListOutput,
  profileEnv,
  migrationPluginDirs,
  migratedMcpTargets,
  runLiveChecks,
  runOfflineChecks,
  runTurnCheck,
  runVerifyParity,
} from '../scripts/verify-parity.mjs';

process.env.CLAUDE_AGY_TEST_ISOLATED = '1';

test('desktop permissions guide is written beside notes and sync updates it only when Claude rules change', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--json'];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, dry.stdout);
    const applied = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);
    const pluginDir = path.join(fx.geminiConfigDir, 'plugins', 'claude-user');
    const guidePath = path.join(pluginDir, 'DESKTOP_PERMISSIONS_GUIDE.md');
    assert.equal(fs.existsSync(path.join(pluginDir, 'MIGRATION_NOTES.md')), true);
    const guide = fs.readFileSync(guidePath, 'utf8');
    assert.match(guide, /Antigravity desktop app/);
    assert.match(guide, /Settings > Permissions/);
    assert.match(guide, /Automatic Desktop \+ CLI sync/);
    assert.match(guide, /claude-user-permissions/);
    assert.match(guide, /Tool permissions > Terminal commands/);
    assert.match(guide, /never writes Antigravity desktop app storage/i);
    assert.match(guide, /## CLI \/ headless settings\.json \(copy-paste\)/);
    assert.match(guide, /"permissions": \{/);
    assert.match(guide, /## Copy-paste rule lists/);
    assert.match(guide, /## `--sync` diff/);
    assert.match(guide, /\+ command\(regex:/);

    const settingsPath = path.join(fx.homeDir, '.gemini', 'antigravity-cli', 'settings.json');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    writeJson(settingsPath, {
      permissions: { allow: ['command(existing-user-rule)'], ask: [], deny: [] },
    });
    const cleanCheck = runMigrateCli([...args, '--sync', '--check']);
    assert.equal(cleanCheck.code, 0, 'editing AGY settings alone does not make the guide drift');

    const claudeSettingsPath = path.join(fx.claudeDir, 'settings.json');
    const claudeSettings = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
    claudeSettings.permissions.allow.push('Bash(npm run build:*)');
    writeJson(claudeSettingsPath, claudeSettings);

    const syncDry = runMigrateCli([...args, '--sync']);
    assert.equal(syncDry.code, 0, syncDry.stdout);
    const guideChange = syncDry.json.planned_changes.find(
      (change) => change.type === 'update_file' && path.basename(change.target) === 'DESKTOP_PERMISSIONS_GUIDE.md'
    );
    assert.ok(guideChange, JSON.stringify(syncDry.json.planned_changes));
    const syncApplied = runMigrateCli([...args, '--sync', '--apply', '--plan-id', syncDry.json.plan_id]);
    assert.equal(syncApplied.code, 0, syncApplied.stdout);
    const updated = fs.readFileSync(guidePath, 'utf8');
    assert.match(updated, /npm run build/);
    assert.match(updated, /\+ .*npm run build/);
    assert.equal(updated.includes('existing-user-rule'), false, 'guide never embeds live AGY settings');

    writeJson(settingsPath, {
      permissions: { allow: ['command(another-manual-rule)'], ask: [], deny: [] },
    });
    const cleanAfterSettingsEdit = runMigrateCli([...args, '--sync', '--check']);
    assert.equal(cleanAfterSettingsEdit.code, 0, 'further AGY settings edits still do not drift');
  });
});

test('desktop guide keeps project-only allow rules out of the global block and reports refused rules', () => {
  const guide = buildDesktopPermissionsGuideMarkdown({
    target: { allow: ['command(git status)'], ask: ['command(git push)'], deny: ['write_file(.env)'] },
    proposed: {
      allow: ['command(git status)', 'read_file(src)'],
      ask: ['command(git push)'],
      deny: ['write_file(.env)'],
      project_allow_review_only: ['read_file(src)'],
      unconvertible: [{ bucket: 'allow', rule: 'WebFetch(domain:example.com)', reason: 'no exact-domain match' }],
    },
    settingsPath: '/home/u/.gemini/antigravity-cli/settings.json',
  });
  const globalBlock = /\{"permissions"[\s\S]*?\n\}/.exec(guide.slice(guide.indexOf('```json'), guide.indexOf('## Copy-paste rule lists')))?.[0] || '';
  assert.match(guide, /## Project-only allow rules \(not global\)/);
  assert.match(guide, /read_file\(src\)/);
  assert.equal(globalBlock.includes('read_file(src)'), false, 'project-only allow stays out of global JSON');
  assert.match(guide, /WebFetch\(domain:example\.com\)/);
  assert.match(guide, /\+ command\(git status\)/);
  assert.match(guide, /\+ command\(git push\)/);
  assert.equal(guide.includes('own-rule'), false, 'guide does not depend on live settings');
});

test('parity parsers report missing, disabled and enabled servers and plugins', () => {
  const plugins = parsePluginListOutput(JSON.stringify([
    { name: 'claude-user', path: '/tmp/plugins/claude-user', enabled: true, skills: ['good-skill'] },
    { name: 'other', path: '/tmp/plugins/other', enabled: false },
  ]));
  assert.equal(plugins.length, 2);
  assert.equal(plugins[0].enabled, true);
  assert.equal(plugins[1].enabled, false);

  const structured = parseMcpListOutput(JSON.stringify([
    { name: 'alpha', enabled: true },
    { name: 'beta', disabled: true },
  ]));
  assert.equal(structured.structured, true);
  const structuredCheck = parseMcpListCheck([
    { root: null, names: ['alpha', 'beta', 'gamma'], stdout: JSON.stringify([{ name: 'alpha', enabled: true }, { name: 'beta', disabled: true }]) },
  ]);
  assert.equal(structuredCheck.ok, false);
  assert.ok(structuredCheck.failures.some((line) => /beta.*disabled/.test(line)));
  assert.ok(structuredCheck.failures.some((line) => /gamma.*missing/.test(line)));

  const textCheck = parseMcpListCheck([
    { root: '/repo', names: ['alpha', 'beta'], stdout: 'alpha  enabled   stdio\nbeta   disabled  http\n' },
  ]);
  assert.equal(textCheck.ok, false);
  assert.ok(textCheck.failures.some((line) => /beta.*disabled.*\/repo/.test(line)));
});

test('verify-parity offline subset and CI guard work from the CLI', () => {
  const offline = runVerifyParity(['--offline', '--only', 'check-syntax', '--json']);
  assert.equal(offline.exitCode, 0, offline.stdout);
  const report = JSON.parse(offline.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.checks.offline.length, 1);
  assert.equal(report.checks.offline[0].name, 'check-syntax');

  const full = runOfflineChecks({ only: ['nope-check'] });
  assert.equal(full.length, 0);

  const ciBlocked = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'verify-parity.mjs'), '--live', '--json'], {
    env: { ...process.env, CI: 'true' },
    encoding: 'utf8',
    shell: false,
    timeout: 20000,
  });
  assert.equal(ciBlocked.status, 1);
  assert.match(ciBlocked.stdout, /never run in CI/);
});

test('live and turn checks exercise manifest parity with injected runners', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--json'];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, dry.stdout);
    const applied = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);
    const manifest = JSON.parse(fs.readFileSync(path.join(fx.geminiRoot, '.claude-agy-migrate', 'manifest.json'), 'utf8'));
    const pluginDirs = [...new Set([...manifest.created_files, ...manifest.modified_files]
      .map((rec) => path.resolve(rec.path))
      .filter((file) => file.startsWith(path.resolve(fx.geminiConfigDir, 'plugins') + path.sep))
      .map((file) => {
        const rest = path.relative(path.join(fx.geminiConfigDir, 'plugins'), file);
        return path.join(fx.geminiConfigDir, 'plugins', rest.split(path.sep)[0]);
      }))];

    const mcpNames = [...new Set([...manifest.created_files, ...manifest.modified_files]
      .map((rec) => path.resolve(rec.path))
      .filter((file) => path.basename(file) === 'mcp_config.json' && file.startsWith(path.resolve(fx.geminiConfigDir, 'plugins') + path.sep))
      .flatMap((file) => Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers || {})))];
    const calls = [];
    const makeRunner = (mcpLine) => (command, commandArgs, options = {}) => {
      calls.push({ command, args: commandArgs, env: options.env, cwd: options.cwd });
      if (command === 'fake-agy') {
        if (commandArgs[0] === 'plugin' && commandArgs[1] === 'list') {
          return { status: 0, stdout: JSON.stringify(pluginDirs.map((dir) => ({ name: path.basename(dir), path: dir, enabled: true, skills: [] }))), stderr: '', duration_ms: 1 };
        }
        if (commandArgs[0] === 'plugin' && commandArgs[1] === 'validate') {
          return { status: 0, stdout: '{"ok":true}', stderr: '', duration_ms: 1 };
        }
        if (commandArgs[0] === 'mcp' && commandArgs[1] === 'list') {
          return { status: 0, stdout: mcpLine, stderr: '', duration_ms: 1 };
        }
      }
      if (command === process.execPath) {
        if (commandArgs[0].endsWith('migrate.mjs')) {
          const res = runMigrateCli(['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--sync', '--check', '--json']);
          return { status: res.code, stdout: res.stdout, stderr: res.stderr, duration_ms: 1 };
        }
        if (commandArgs[0].endsWith('agy.mjs')) {
          return { status: 0, stdout: JSON.stringify({ ok: true, result: 'SKILL_FOUND good-skill: helpful standalone skill.' }), stderr: '', duration_ms: 1 };
        }
        if (commandArgs[0].endsWith('hook-bridge.mjs')) {
          if (commandArgs.includes('--self-test') || commandArgs.includes('--preflight')) {
            return { status: 0, stdout: '{"ok":true}', stderr: '', duration_ms: 1 };
          }
          const config = commandArgs[commandArgs.indexOf('--config') + 1];
          const basename = path.basename(config);
          assert.equal(typeof options.input, 'string');
          const body = basename.includes('allow') ? {} : { decision: 'deny' };
          return { status: 0, stdout: JSON.stringify(body), stderr: '', duration_ms: 1 };
        }
      }
      throw new Error(`unexpected command: ${command} ${commandArgs.join(' ')}`);
    };

    const live = runLiveChecks(
      { home: fx.homeDir, geminiConfig: fx.geminiConfigDir, agyBin: 'fake-agy' },
      makeRunner(mcpNames.map((name) => `${name} enabled`).join('\n') + '\n')
    );
    assert.deepEqual(live.map((item) => [item.name, item.ok]), [
      ['manifest', true],
      ['sync-check', true],
      ['plugin-parity', true],
      ['mcp-parity', true],
    ]);
    assert.ok(calls.some((call) => call.command === 'fake-agy' && call.args[0] === 'plugin' && call.args[1] === 'validate'));

    const disabledMcp = runLiveChecks(
      { home: fx.homeDir, geminiConfig: fx.geminiConfigDir, agyBin: 'fake-agy' },
      makeRunner(mcpNames.map((name) => `${name} disabled`).join('\n') + '\n')
    );
    assert.equal(disabledMcp.find((item) => item.name === 'mcp-parity').ok, false);

    const liveCall = calls.find((call) => call.command === 'fake-agy' && call.args[0] === 'plugin' && call.args[1] === 'list');
    assert.equal(liveCall.env.HOME, fx.homeDir);
    assert.equal(liveCall.env.USERPROFILE, fx.homeDir);
    const priorGoogleKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = 'must-not-leak';
    try {
      const liveScrub = runLiveChecks(
        { home: fx.homeDir, geminiConfig: fx.geminiConfigDir, agyBin: 'fake-agy' },
        makeRunner(mcpNames.map((name) => `${name} enabled`).join('\n') + '\n')
      );
      assert.equal(liveScrub.every((item) => item.ok), true, JSON.stringify(liveScrub));
      const scrubbedCall = calls[calls.length - 1];
      assert.equal(Object.prototype.hasOwnProperty.call(scrubbedCall.env, 'GOOGLE_GENERATIVE_AI_API_KEY'), false);

      const turn = runTurnCheck(
        { home: fx.homeDir, geminiConfig: fx.geminiConfigDir, agyBin: 'fake-agy' },
        makeRunner('')
      );
      assert.deepEqual(turn.map((item) => [item.name, item.ok]), [['skill-turn', true], ['hook-contract', true]]);
      assert.equal(turn[0].skill, 'good-skill');
      const wrapperCall = calls.find((call) => call.command === process.execPath && call.args[0].endsWith('agy.mjs'));
      assert.equal(wrapperCall.env.AGY_BIN, 'fake-agy');
      assert.equal(wrapperCall.env.HOME, fx.homeDir);
      assert.equal(Object.prototype.hasOwnProperty.call(wrapperCall.env, 'GOOGLE_GENERATIVE_AI_API_KEY'), false);
    } finally {
      if (priorGoogleKey === undefined) delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
      else process.env.GOOGLE_GENERATIVE_AI_API_KEY = priorGoogleKey;
    }
  });
});

test('migrationPluginDirs finds global and repository-scoped claude-* plugins', async () => {
  await withTempDir(async (dir) => {
    const paths = {
      pluginsDir: path.join(dir, 'home', '.gemini', 'config', 'plugins'),
    };
    const globalDir = path.join(paths.pluginsDir, 'claude-user');
    const repo = path.join(dir, 'repo');
    const repoDir = path.join(repo, '.agents', 'plugins', 'claude-proj-mkt');
    fs.mkdirSync(globalDir, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    const manifest = {
      created_files: [
        { path: path.join(globalDir, 'plugin.json') },
        { path: path.join(repoDir, 'skills', 'x', 'SKILL.md') },
        { path: path.join(repo, '.agents', 'plugins', 'other', 'plugin.json') },
      ],
      modified_files: [],
      created_dirs: [],
    };
    const found = migrationPluginDirs(manifest, paths);
    assert.deepEqual(found.map((item) => ({ dir: item.dir, root: item.root })), [
      { dir: globalDir, root: null },
      { dir: repoDir, root: repo },
    ]);
  });
});

test('migratedMcpTargets groups global, workspace and repository plugin servers by working directory', async () => {
  await withTempDir(async (dir) => {
    const pluginsDir = path.join(dir, 'home', '.gemini', 'config', 'plugins');
    const globalMcp = path.join(pluginsDir, 'claude-user', 'mcp_config.json');
    const repo = path.join(dir, 'repo');
    const repoPluginMcp = path.join(repo, '.agents', 'plugins', 'claude-proj-mkt', 'mcp_config.json');
    const workspaceMcp = path.join(repo, '.agents', 'mcp_config.json');
    for (const [file, names] of [
      [globalMcp, ['global-a']],
      [repoPluginMcp, ['repo-plugin-b']],
      [workspaceMcp, ['workspace-c']],
    ]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeJson(file, { mcpServers: Object.fromEntries(names.map((name) => [name, { command: 'node' }])) });
    }
    const targets = migratedMcpTargets({
      created_files: [{ path: globalMcp }, { path: repoPluginMcp }, { path: workspaceMcp }],
      modified_files: [],
      workspace_mcp_servers: [{ file: workspaceMcp, name: 'workspace-c', sha256: 'x' }],
    }, { pluginsDir });
    assert.deepEqual(targets, [
      { root: null, names: ['global-a'] },
      { root: repo, names: ['repo-plugin-b', 'workspace-c'] },
    ]);
  });
});

test('profileEnv resolves relative home and removes inherited wrapper overrides and API keys', () => {
  const saved = {
    CLAUDE_AGY_HOME: process.env.CLAUDE_AGY_HOME,
    GOOGLE_GENERATIVE_AI_API_KEY: process.env.GOOGLE_GENERATIVE_AI_API_KEY,
  };
  process.env.CLAUDE_AGY_HOME = '/inherited/hijack';
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = 'secret';
  try {
    const env = profileEnv({ home: './relative-profile-home' });
    assert.equal(env.HOME, path.resolve('./relative-profile-home'));
    assert.equal(env.USERPROFILE, path.resolve('./relative-profile-home'));
    assert.equal('CLAUDE_AGY_HOME' in env, false);
    assert.equal('GOOGLE_GENERATIVE_AI_API_KEY' in env, false);
  } finally {
    if (saved.CLAUDE_AGY_HOME === undefined) delete process.env.CLAUDE_AGY_HOME;
    else process.env.CLAUDE_AGY_HOME = saved.CLAUDE_AGY_HOME;
    if (saved.GOOGLE_GENERATIVE_AI_API_KEY === undefined) delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    else process.env.GOOGLE_GENERATIVE_AI_API_KEY = saved.GOOGLE_GENERATIVE_AI_API_KEY;
  }
});

test('runTurnCheck hook-contract probe succeeds against the real hook-bridge subprocess', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--json'];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, dry.stdout);
    const applied = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);

    const turn = runTurnCheck(
      { home: fx.homeDir, geminiConfig: fx.geminiConfigDir, agyBin: 'fake-agy' },
      (command, commandArgs, options = {}) => {
        if (command === process.execPath && commandArgs[0].endsWith('agy.mjs')) {
          return { status: 0, stdout: JSON.stringify({ ok: true, result: 'SKILL_FOUND good-skill: helpful standalone skill.' }), stderr: '', duration_ms: 1 };
        }
        const res = spawnSync(command, commandArgs, {
          cwd: options.cwd || REPO_ROOT,
          env: options.env || process.env,
          encoding: 'utf8',
          timeout: options.timeout ?? 30000,
          shell: false,
          windowsHide: true,
          ...(options.input !== undefined ? { input: options.input } : {}),
        });
        return {
          status: res.status,
          stdout: res.stdout || '',
          stderr: res.stderr || '',
          error: res.error ? res.error.message : null,
          duration_ms: 1,
        };
      }
    );
    const hookContract = turn.find((item) => item.name === 'hook-contract');
    assert.ok(hookContract);
    assert.equal(hookContract.ok, true, JSON.stringify(hookContract.failures));
  });
});

test('runTurnCheck refuses to read skill or hook paths from an unverified manifest', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--json'];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, dry.stdout);
    const applied = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);
    const manifestPath = path.join(fx.geminiRoot, '.claude-agy-migrate', 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.created_files.push({ path: path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'skills', 'injected', 'SKILL.md'), sha256: '0'.repeat(64) });
    writeJson(manifestPath, manifest);
    let called = false;
    const turn = runTurnCheck(
      { home: fx.homeDir, geminiConfig: fx.geminiConfigDir, agyBin: 'fake-agy' },
      () => { called = true; throw new Error('runner must not be called for an unverified manifest'); }
    );
    assert.equal(called, false);
    assert.deepEqual(turn.map((item) => [item.name, item.ok]), [['skill-turn', false], ['hook-contract', false]]);
    assert.match(turn[0].error, /manifest integrity is unverified/);
    assert.match(turn[1].failures[0], /manifest integrity is unverified/);
  });
});
