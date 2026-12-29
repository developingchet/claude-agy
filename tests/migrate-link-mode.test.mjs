// Link modes: copy stays default, auto uses the documented JSON registry
// pointers, and filesystem junction/symlink links are refused.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  buildSyntheticFixture,
  runMigrateCli,
  withTempDir,
  writeText,
} from './helpers/migrate-fixtures.mjs';

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('--link-mode refuses junction and symlink and reports why', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    for (const mode of ['junction', 'symlink']) {
      const res = runMigrateCli(['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--link-mode', mode]);
      assert.equal(res.code, 1);
      assert.match(res.json.error, /not offered/);
      assert.match(res.json.error, /1\.6\.5/);
    }
  });
});

test('--link-mode auto enables registry pointers while the default copies', async () => {
  await withTempDir(async (root) => {
    const copyFx = buildSyntheticFixture(path.join(root, 'copy'));
    const copyArgs = ['--home', copyFx.homeDir, '--gemini-config', copyFx.geminiConfigDir];
    const copyDry = runMigrateCli(copyArgs);
    assert.equal(copyDry.code, 0, copyDry.stdout);
    const copyApply = runMigrateCli([...copyArgs, '--apply', '--plan-id', copyDry.json.plan_id]);
    assert.equal(copyApply.code, 0, copyApply.stdout);
    assert.deepEqual(readJson(path.join(copyFx.geminiConfigDir, 'skills.json')).entries, [
      { path: '/foreign/custom/skills', exclude: [] },
    ]);

    const autoFx = buildSyntheticFixture(path.join(root, 'auto'));
    writeText(
      path.join(autoFx.claudeDir, 'skills', 'extra-skill', 'SKILL.md'),
      '---\nname: extra-skill\ndescription: Extra skill.\n---\n'
    );
    const autoArgs = ['--home', autoFx.homeDir, '--gemini-config', autoFx.geminiConfigDir, '--link-mode', 'auto'];
    const dry = runMigrateCli(autoArgs);
    assert.equal(dry.code, 0, dry.stdout);
    const applied = runMigrateCli([...autoArgs, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);
    const entries = readJson(path.join(autoFx.geminiConfigDir, 'skills.json')).entries;
    assert.ok(entries.some((e) => e.path.endsWith('/.claude/skills')));
    assert.ok(entries.some((e) => e.path.endsWith('/mkt-a/helper/1.0.0/skills')));
    const manifest = readJson(path.join(autoFx.geminiRoot, '.claude-agy-migrate', 'manifest.json'));
    assert.equal(manifest.migration_options.experimental_json_registry, true);

    const sync = runMigrateCli(['--home', autoFx.homeDir, '--gemini-config', autoFx.geminiConfigDir, '--sync']);
    assert.equal(sync.code, 0, sync.stdout);
    assert.deepEqual(sync.json.planned_changes, []);

    // --sync keeps its recorded scope lock and refuses a new --link-mode.
    const locked = runMigrateCli([
      '--home', autoFx.homeDir, '--gemini-config', autoFx.geminiConfigDir, '--sync', '--link-mode', 'copy',
    ]);
    assert.equal(locked.code, 1);
    assert.match(locked.json.error, /remove --link-mode/);
  });
});
