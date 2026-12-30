// Removed link-mode and JSON registry flags fail closed, while legacy
// manifests recording them remain readable for status and sync.

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import {
  loadManifest,
  saveManifest,
} from '../scripts/lib/migrate/manifest.mjs';
import {
  buildSyntheticFixture,
  runMigrateCli,
  withTempDir,
} from './helpers/migrate-fixtures.mjs';

test('removed --link-mode, --experimental-json-registry, and --agents-mode link are rejected', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const base = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];

    for (const mode of ['junction', 'symlink', 'copy', 'auto']) {
      const res = runMigrateCli([...base, '--link-mode', mode]);
      assert.equal(res.code, 1);
      assert.match(res.json.error, /--link-mode .* was removed/);
    }

    const reg = runMigrateCli([...base, '--experimental-json-registry']);
    assert.equal(reg.code, 1);
    assert.match(reg.json.error, /--experimental-json-registry was removed/);

    const linkAgent = runMigrateCli([...base, '--agents-mode', 'link']);
    assert.equal(linkAgent.code, 1);
    assert.match(linkAgent.json.error, /--agents-mode link was removed/);
  });
});

test('legacy manifests with experimental_json_registry or agents_mode link still load for --status and --sync', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const base = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];
    const dry = runMigrateCli(base);
    assert.equal(dry.code, 0, dry.stdout);
    const applied = runMigrateCli([...base, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);

    const paths = {
      homeDir: fx.homeDir,
      stateDir: path.join(fx.geminiRoot, '.claude-agy-migrate'),
      geminiConfigDir: fx.geminiConfigDir,
      manifestKeyPath: path.join(fx.homeDir, '.local', 'state', 'claude-agy', 'migrate', 'manifest.key'),
      manifestPath: applied.json.manifest_path,
    };
    const manifest = loadManifest(paths);
    manifest.migration_options.experimental_json_registry = true;
    manifest.migration_options.agents_mode = 'link';
    saveManifest(paths.manifestPath, manifest);

    const status = runMigrateCli([...base, '--status']);
    assert.equal(status.code, 0, status.stdout);
    assert.equal(status.json.ok, true);

    const sync = runMigrateCli([...base, '--sync']);
    assert.equal(sync.code, 0, sync.stdout);
    assert.equal(sync.json.ok, true);
  });
});
