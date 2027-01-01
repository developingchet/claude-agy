// Synced Desktop + CLI permission guard (`scripts/permission-guard.mjs`) and
// structured `permissions_synopsis` tests.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  GUARD_ERROR_PREFIX,
  compileGuardConfig,
  evaluateAgyToolCall,
  handleGuard,
  handleGuardDetailed,
  preflight,
  selfTest,
} from '../scripts/permission-guard.mjs';
import { buildPermissionGuardConfig } from '../scripts/lib/migrate/permission-guard-rules.mjs';
import {
  REPO_ROOT,
  buildSyntheticFixture,
  runMigrateCli,
  withTempDir,
  writeJson,
} from './helpers/migrate-fixtures.mjs';

const GUARD_SCRIPT = path.join(REPO_ROOT, 'scripts', 'permission-guard.mjs');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('permission-guard self-test passes and evaluates paths, UNC/WSL globs, commands, MCP, domains, and precedence', () => {
  const st = selfTest();
  assert.equal(st.ok, true, st.error);

  const built = buildPermissionGuardConfig({
    platform: 'win32',
    serverPrefixMap: { 'claude-user_': '', 'claude-pay-mkt_': 'plugin_pay_' },
    denyRules: [
      'Read(C:/Users/demo/.aws/**)',
      'Read(//wsl*/Ubuntu/home/demo/.ssh/**)',
      'Read(//**/.env)',
      'Read(.secret)',
      'Edit(~/.claude/projects/**/*.jsonl)',
      'Bash(rm -rf *)',
      'PowerShell(Remove-Item -Recurse *)',
      'mcp__billing__*',
      'WebFetch(domain:blocked.example)',
      'WebFetch(domain:*.deny.example)',
    ],
    askRules: [
      'Edit(//**/scope.json)',
      'Bash(git push *)',
      'Read(//**/.env)',
      'mcp__plugin_pay_api__charge',
      'WebFetch(domain:ask.example)',
    ],
    permissionContexts: new Map([
      ['deny\0Edit(~/.claude/projects/**/*.jsonl)', [{ ctx: { home: 'C:\\Users\\demo' }, scope: 'user' }]],
    ]),
  });

  const compiled = compileGuardConfig(built);
  assert.equal(compiled.ok, true, compiled.ok ? '' : compiled.error);
  const cfg = compiled.config;
  const evalCall = (name, args, cwd = 'C:\\work') =>
    evaluateAgyToolCall({ hookEventName: 'PreToolUse', cwd, toolCall: { name, args } }, cfg);

  // Literal Windows path & implicit Read-deny -> Write/Edit/MultiEdit deny.
  assert.equal(evalCall('read_file', { Path: 'C:\\Users\\demo\\.aws\\config' }).output.decision, 'deny');
  assert.equal(evalCall('write_file', { Path: 'C:\\Users\\demo\\.aws\\config', Content: 'x' }).output.decision, 'deny');
  assert.equal(
    evalCall('edit_file', { Path: 'C:\\Users\\demo\\.aws\\config', Edits: [{ Target: 'a', Replacement: 'b' }] }).output.decision,
    'deny'
  );
  assert.equal(evalCall('notebook_edit', { Path: 'C:\\Users\\demo\\.aws\\nb.ipynb' }).output.decision, 'deny');
  assert.equal(evalCall('notebook_edit', { Path: 'C:\\repo\\scope.json' }).output.decision, 'ask');

  // Windows UNC / WSL glob variants.
  for (const p of [
    '\\\\wsl.localhost\\Ubuntu\\home\\demo\\.ssh\\id_rsa',
    '\\\\wsl$\\Ubuntu\\home\\demo\\.ssh\\config',
    '//wsl.localhost/Ubuntu/home/demo/.ssh/known_hosts',
  ]) {
    const r = evalCall('read_file', { Path: p });
    assert.equal(r.ok, true);
    assert.equal(r.output.decision, 'deny', p);
  }

  // Global filename globs and home-anchored globs.
  assert.equal(evalCall('read_file', { Path: 'C:\\repo\\sub\\.env' }).output.decision, 'deny');
  assert.equal(evalCall('edit_file', { Path: 'C:\\repo\\scope.json', Target: 'a', Replacement: 'b' }).output.decision, 'ask');
  assert.equal(
    evalCall('edit_file', { Path: 'C:\\Users\\demo\\.claude\\projects\\proj\\session.jsonl', Target: 'a', Replacement: 'b' }).output.decision,
    'deny'
  );

  // CWD-relative deny rule resolved at runtime.
  assert.equal(evalCall('read_file', { Path: 'C:\\work\\nested\\.secret' }, 'C:\\work').output.decision, 'deny');
  assert.deepEqual(evalCall('read_file', { Path: 'C:\\other\\README.md' }, 'C:\\work').output, {});

  // Commands (POSIX + PowerShell case-insensitive).
  assert.equal(evalCall('run_command', { CommandLine: 'rm -rf ./tmp' }).output.decision, 'deny');
  assert.equal(evalCall('run_command', { CommandLine: 'remove-item -recurse ./tmp' }).output.decision, 'deny');
  assert.equal(evalCall('run_command', { CommandLine: 'git push origin main' }).output.decision, 'ask');
  assert.deepEqual(evalCall('run_command', { CommandLine: 'git status' }).output, {});

  // MCP prefix normalization.
  assert.equal(evalCall('call_mcp_tool', { ServerName: 'claude-user_billing', ToolName: 'charge', Arguments: {} }).output.decision, 'deny');
  assert.equal(evalCall('call_mcp_tool', { ServerName: 'claude-pay-mkt_api', ToolName: 'charge', Arguments: {} }).output.decision, 'ask');
  assert.deepEqual(evalCall('call_mcp_tool', { ServerName: 'claude-user_github', ToolName: 'list_issues', Arguments: {} }).output, {});

  // Domains (exact and wildcard subdomain).
  assert.equal(evalCall('read_url_content', { Url: 'https://blocked.example/path' }).output.decision, 'deny');
  assert.equal(evalCall('read_url_content', { Url: 'https://a.deny.example/path' }).output.decision, 'deny');
  assert.equal(evalCall('read_url_content', { Url: 'https://ask.example/path' }).output.decision, 'ask');
  assert.deepEqual(evalCall('read_url_content', { Url: 'https://allowed.example/path' }).output, {});

  // Precedence: deny wins over ask (Read(//**/.env) is in both).
  assert.equal(evalCall('read_file', { Path: 'C:\\repo\\.env' }).output.decision, 'deny');

  // Unrelated AGY tool passes through untouched with {} (never allow/auto_approve).
  assert.deepEqual(evalCall('update_steps', { steps: [] }).output, {});
});

test('permission-guard CLI fails closed on invalid inputs, missing rules, and malformed tool args', async () => {
  await withTempDir(async (dir) => {
    const missing = path.join(dir, 'missing.json');
    assert.equal(preflight(missing).ok, false);
    const missingRes = handleGuardDetailed('{}', missing);
    assert.equal(missingRes.output.decision, 'deny');
    assert.ok(missingRes.output.reason.startsWith(GUARD_ERROR_PREFIX));

    const rulesPath = path.join(dir, 'permission-guard.json');
    writeJson(rulesPath, {
      version: 1,
      platform: 'posix',
      server_prefix_map: { 'claude-user_': '' },
      deny: [{ kind: 'path', tool: 'Read', glob: '/**/.env', source: 'Read(//**/.env)' }],
      ask: [],
    });
    assert.equal(preflight(rulesPath).ok, true);

    const badJson = spawnSync(process.execPath, [GUARD_SCRIPT, '--rules', rulesPath, '--strict-fixture'], {
      input: '{not-json',
      encoding: 'utf8',
      shell: false,
      timeout: 15000,
    });
    assert.equal(badJson.status, 1);
    assert.equal(JSON.parse(badJson.stdout).decision, 'deny');

    const badArgs = handleGuard(JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { name: 'read_file', args: {} } }), rulesPath);
    assert.equal(badArgs.decision, 'deny');
    assert.ok(badArgs.reason.startsWith(GUARD_ERROR_PREFIX));

    const normal = spawnSync(process.execPath, [GUARD_SCRIPT, '--rules', rulesPath], {
      input: JSON.stringify({ hookEventName: 'PreToolUse', cwd: '/work', toolCall: { name: 'read_file', args: { Path: '/work/.env' } } }),
      encoding: 'utf8',
      shell: false,
      timeout: 15000,
    });
    assert.equal(normal.status, 0);
    assert.equal(JSON.parse(normal.stdout).decision, 'deny');
  });
});

test('migration stages permission guard, --enable-hooks activates it cleanly, --sync updates rules, and synopsis reports gaps', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const claudeSettingsPath = path.join(fx.claudeDir, 'settings.json');
    const claudeSettings = readJson(claudeSettingsPath);
    claudeSettings.permissions.deny = claudeSettings.permissions.deny || [];
    claudeSettings.permissions.ask = claudeSettings.permissions.ask || [];
    claudeSettings.permissions.deny.push('Read(//**/.secret-token)');
    claudeSettings.permissions.ask.push('Edit(//**/scope.json)');
    claudeSettings.hooks = {
      PreToolUse: [
        { matcher: 'Bash', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"` }] },
      ],
    };
    writeJson(claudeSettingsPath, claudeSettings);

    const base = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];
    const dry = runMigrateCli(base);
    assert.equal(dry.code, 0, dry.stdout);
    assert.ok(dry.json.permissions_synopsis, 'dry-run must emit permissions_synopsis');
    assert.equal(dry.json.permissions_synopsis.desktop_sync.guard_staged, true);
    assert.equal(dry.json.permissions_synopsis.desktop_sync.guard_active, false);
    assert.ok(
      dry.json.permissions_synopsis.critical_gaps.some((g) => g.category === 'desktop_sync' && g.severity === 'high'),
      JSON.stringify(dry.json.permissions_synopsis.critical_gaps)
    );
    assert.ok(
      dry.json.permissions_synopsis.critical_gaps.some((g) => g.category === 'unenforced_wildcards' && g.severity === 'high'),
      JSON.stringify(dry.json.permissions_synopsis.critical_gaps)
    );

    const humanDry = runMigrateCli([...base, '--human']);
    assert.equal(humanDry.code, 0, humanDry.stdout);
    assert.match(humanDry.stdout, /Permissions synopsis \(most important gaps\) \(\d+\):/);

    const applied = runMigrateCli([...base, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);

    const userDir = path.join(fx.geminiConfigDir, 'plugins', 'claude-user');
    assert.equal(fs.existsSync(path.join(userDir, 'permission-guard.mjs')), true);
    assert.equal(fs.existsSync(path.join(userDir, 'permission-guard.json')), true);
    const proposal = readJson(path.join(userDir, 'permissions-hooks.proposed.json'));
    assert.equal(proposal['claude-user-permissions'].enabled, false);

    // Enable claude-user-permissions alongside existing custom hook.
    const activeHooksPath = path.join(userDir, 'hooks.json');
    writeJson(activeHooksPath, {
      'existing-hook': { enabled: true, Stop: [{ type: 'command', command: 'echo keep' }] },
    });
    const enableArgs = [...base, '--enable-hooks', 'claude-user-permissions', '--smoke-test'];
    const enablePlan = runMigrateCli(enableArgs);
    assert.equal(enablePlan.code, 0, enablePlan.stdout);
    assert.equal(enablePlan.json.fixtures_run, 3);
    const enableApply = runMigrateCli([...enableArgs, '--apply', '--plan-id', enablePlan.json.plan_id]);
    assert.equal(enableApply.code, 0, enableApply.stdout);
    const hooksAfter = readJson(activeHooksPath);
    assert.equal(hooksAfter['existing-hook'].enabled, true);
    assert.equal(hooksAfter['claude-user-permissions'].enabled, true);

    // Enabling the guard keeps --sync --check in sync and flips synopsis guard_active to true.
    const checkAfterEnable = runMigrateCli([...base, '--sync', '--check']);
    assert.equal(checkAfterEnable.code, 0, checkAfterEnable.stdout);
    assert.equal(checkAfterEnable.json.in_sync, true);
    assert.equal(checkAfterEnable.json.permissions_synopsis.desktop_sync.guard_active, true);
    assert.ok(
      checkAfterEnable.json.permissions_synopsis.critical_gaps.some((g) => g.category === 'desktop_sync' && g.severity === 'low')
    );

    // Adding a new Claude deny rule updates permission-guard.json automatically on --sync
    // (even when hooks are excluded from --sync!).
    const updatedSettings = readJson(claudeSettingsPath);
    updatedSettings.permissions.deny.push('Read(//**/.brand-new-secret)');
    writeJson(claudeSettingsPath, updatedSettings);

    const syncDry = runMigrateCli([...base, '--sync', '--sync-exclude', 'hooks']);
    assert.equal(syncDry.code, 0, syncDry.stdout);
    assert.ok(
      syncDry.json.planned_changes.some((c) => path.basename(c.target) === 'permission-guard.json'),
      JSON.stringify(syncDry.json.planned_changes)
    );
    const syncApply = runMigrateCli([...base, '--sync', '--sync-exclude', 'hooks', '--apply', '--plan-id', syncDry.json.plan_id]);
    assert.equal(syncApply.code, 0, syncApply.stdout);

    // The active guard immediately enforces the newly synced rule.
    const guardOut = handleGuard(
      JSON.stringify({
        hookEventName: 'PreToolUse',
        cwd: root,
        toolCall: { name: 'read_file', args: { Path: path.join(root, 'dir', '.brand-new-secret') } },
      }),
      path.join(userDir, 'permission-guard.json')
    );
    assert.equal(guardOut.decision, 'deny');

    // Excluding permissions leaves permission-guard.json out of sync planning.
    const exclSettings = readJson(claudeSettingsPath);
    exclSettings.permissions.deny.push('Read(//**/.ignored-when-excluded)');
    writeJson(claudeSettingsPath, exclSettings);
    const exclSync = runMigrateCli([...base, '--sync', '--sync-exclude', 'permissions']);
    assert.equal(exclSync.code, 0, exclSync.stdout);
    assert.equal(
      exclSync.json.planned_changes.some((c) => path.basename(c.target) === 'permission-guard.json'),
      false
    );

    // Uninstall removes staged guard files cleanly.
    const uninstallDry = runMigrateCli([...base, '--uninstall']);
    assert.equal(uninstallDry.code, 0, uninstallDry.stdout);
    const uninstallApply = runMigrateCli([...base, '--uninstall', '--apply', '--plan-id', uninstallDry.json.plan_id]);
    assert.equal(uninstallApply.code, 0, uninstallApply.stdout);
    assert.equal(fs.existsSync(path.join(userDir, 'permission-guard.mjs')), false);
    assert.equal(fs.existsSync(path.join(userDir, 'permission-guard.json')), false);
    assert.equal(fs.existsSync(path.join(userDir, 'permissions-hooks.proposed.json')), false);
  });
});
