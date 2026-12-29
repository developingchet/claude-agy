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
  runLiveChecks,
  runOfflineChecks,
  runTurnCheck,
  runVerifyParity,
} from '../scripts/verify-parity.mjs';

process.env.CLAUDE_AGY_TEST_ISOLATED = '1';

test('desktop permissions guide is written beside notes and sync updates its diff', async () => {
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
    assert.match(guide, /Settings > General > Global Permissions/);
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
    assert.match(updated, /^\s+command\(existing-user-rule\)$/m);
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
    existing: { allow: ['command(git status)', 'command(own-rule)'], ask: [], deny: [] },
    settingsPath: '/home/u/.gemini/antigravity-cli/settings.json',
    existingSettingsPresent: true,
  });
  const globalBlock = /\{"permissions"[\s\S]*?\n\}/.exec(guide.slice(guide.indexOf('```json'), guide.indexOf('## Copy-paste rule lists')))?.[0] || '';
  assert.match(guide, /## Project-only allow rules \(not global\)/);
  assert.match(guide, /read_file\(src\)/);
  assert.equal(globalBlock.includes('read_file(src)'), false, 'project-only allow stays out of global JSON');
  assert.match(guide, /WebFetch\(domain:example\.com\)/);
  assert.match(guide, /= command\(git status\)/);
  assert.match(guide, /^  command\(own-rule\)$/m);
  assert.match(guide, /\+ command\(git push\)/);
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
      calls.push({ command, args: commandArgs });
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
          const decision = basename.includes('allow') ? 'auto_approve' : 'deny';
          return { status: 0, stdout: JSON.stringify({ decision }), stderr: '', duration_ms: 1 };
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

    const turn = runTurnCheck(
      { home: fx.homeDir, geminiConfig: fx.geminiConfigDir, agyBin: 'fake-agy' },
      makeRunner('')
    );
    assert.deepEqual(turn.map((item) => [item.name, item.ok]), [['skill-turn', true], ['hook-contract', true]]);
    assert.equal(turn[0].skill, 'good-skill');
  });
});
