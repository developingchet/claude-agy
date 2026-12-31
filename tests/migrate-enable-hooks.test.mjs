// Guided hook activation (`--enable-hooks`) with static checks, optional
// mock-stdin smoke tests, backup creation, and plan_id confirmation.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  buildSyntheticFixture,
  runMigrateCli,
  withTempDir,
  writeJson,
} from './helpers/migrate-fixtures.mjs';

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('--enable-hooks previews safely, enables selected IDs with backup, and preserves existing hooks', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    writeJson(path.join(fx.claudeDir, 'settings.json'), {
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"` }] },
        ],
      },
    });
    const base = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];
    const dry = runMigrateCli(base);
    assert.equal(dry.code, 0, dry.stdout);
    const applied = runMigrateCli([...base, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);

    const userDir = path.join(fx.geminiConfigDir, 'plugins', 'claude-user');
    const activeHooksPath = path.join(userDir, 'hooks.json');
    writeJson(activeHooksPath, {
      'existing-custom': { enabled: true, Stop: [{ type: 'command', command: 'echo keep-me' }] },
    });

    const enableArgs = [...base, '--enable-hooks', 'claude-user', '--smoke-test'];
    const planRes = runMigrateCli(enableArgs);
    assert.equal(planRes.code, 0, planRes.stdout);
    assert.equal(planRes.json.fixtures_run, 2);
    assert.equal('claude-user' in readJson(activeHooksPath), false, 'dry-run must not write hooks.json');

    const badApply = runMigrateCli([...enableArgs, '--apply', '--plan-id', 'deadbeef']);
    assert.equal(badApply.code, 1);
    assert.match(badApply.json.error, /plan_id mismatch/);

    const okApply = runMigrateCli([...enableArgs, '--apply', '--plan-id', planRes.json.plan_id]);
    assert.equal(okApply.code, 0, okApply.stdout);
    assert.ok(okApply.json.backup_dir, 'updating existing hooks.json must create a backup');

    const updated = readJson(activeHooksPath);
    assert.equal(updated['existing-custom'].enabled, true, 'unrelated hook definitions must be preserved');
    assert.equal(updated['claude-user'].enabled, true);
  });
});

test('--enable-hooks refuses unbridged proposals and failing smoke tests', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const base = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];
    const dry = runMigrateCli(base);
    assert.equal(dry.code, 0, dry.stdout);
    assert.equal(runMigrateCli([...base, '--apply', '--plan-id', dry.json.plan_id]).code, 0);

    const userDir = path.join(fx.geminiConfigDir, 'plugins', 'claude-user');
    const activeHooksPath = path.join(userDir, 'hooks.json');

    writeJson(path.join(userDir, 'hooks.proposed.json'), {
      'bad-hook': {
        enabled: false,
        PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: 'echo raw' }] }],
      },
    });
    writeJson(path.join(userDir, 'hook-bridge.json'), { version: 1, hooks: {} });
    const refused = runMigrateCli([...base, '--enable-hooks', 'bad-hook']);
    assert.equal(refused.code, 1);
    assert.equal(fs.existsSync(activeHooksPath), false);

    writeJson(path.join(userDir, 'hooks.proposed.json'), {
      'failing-hook': {
        enabled: false,
        PreToolUse: [{ matcher: 'read_file', hooks: [{ type: 'command', command: 'node ./hook-bridge.mjs --config ./hook-bridge.json --id h1' }] }],
      },
    });
    writeJson(path.join(userDir, 'hook-bridge.json'), {
      version: 1,
      hooks: {
        h1: { event: 'PreToolUse', command: `${JSON.stringify(process.execPath)} -e "process.exit(1)"` },
      },
    });
    const smokeFail = runMigrateCli([...base, '--enable-hooks', 'failing-hook', '--smoke-test']);
    assert.equal(smokeFail.code, 1);
    assert.equal(fs.existsSync(activeHooksPath), false);
  });
});

test('--sync --check stays in sync after --enable-hooks --apply creates hooks.json', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    writeJson(path.join(fx.claudeDir, 'settings.json'), {
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"` }] },
        ],
      },
    });
    const base = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];
    const dry = runMigrateCli(base);
    assert.equal(dry.code, 0, dry.stdout);
    assert.equal(runMigrateCli([...base, '--apply', '--plan-id', dry.json.plan_id]).code, 0);

    const enableArgs = [...base, '--enable-hooks', 'claude-user'];
    const planRes = runMigrateCli(enableArgs);
    assert.equal(planRes.code, 0, planRes.stdout);
    const applyRes = runMigrateCli([...enableArgs, '--apply', '--plan-id', planRes.json.plan_id]);
    assert.equal(applyRes.code, 0, applyRes.stdout);

    const checkRes = runMigrateCli([...base, '--sync', '--check']);
    assert.equal(checkRes.code, 0, checkRes.stdout);
    assert.equal(checkRes.json.in_sync, true);

    const userDir = path.join(fx.geminiConfigDir, 'plugins', 'claude-user');
    const proposedPath = path.join(userDir, 'hooks.proposed.json');
    const proposed = readJson(proposedPath);
    proposed['claude-user'].PreToolUse[0].hooks[0].timeout = 20;
    writeJson(proposedPath, proposed);
    const secondPlan = runMigrateCli(enableArgs);
    assert.equal(secondPlan.code, 0, secondPlan.stdout);
    const secondApply = runMigrateCli([...enableArgs, '--apply', '--plan-id', secondPlan.json.plan_id]);
    assert.equal(secondApply.code, 0, secondApply.stdout);
    const secondCheck = runMigrateCli([...base, '--sync', '--check']);
    assert.equal(secondCheck.code, 0, secondCheck.stdout);
    assert.equal(secondCheck.json.in_sync, true);
  });
});
