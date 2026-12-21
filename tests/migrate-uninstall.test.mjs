// What --uninstall removes, keeps and leaves restorable after one or more migrations.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { renderMigrationOutput } from '../scripts/lib/migrate/output.mjs';
import {
  buildSyntheticFixture,
  dryRunAndApply,
  fixtureArgs,
  runMigrateCli,
  withTempDir,
  writeJson,
  writeSignedManifest,
  writeText,
} from './helpers/migrate-fixtures.mjs';

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const workspaceConfig = (fx) => path.join(fx.repoNormal, '.agents', 'mcp_config.json');
const server = (script) => ({ command: 'node', args: [script] });

function shareServers(fx, servers) {
  writeJson(path.join(fx.repoNormal, '.mcp.json'), { mcpServers: servers });
}

function migrateRepos(fx) {
  return dryRunAndApply(fixtureArgs(fx, '--include-repos'));
}

function uninstall(fx) {
  return dryRunAndApply(fixtureArgs(fx, '--uninstall'));
}

test('uninstall removes the MCP servers migration wrote and keeps those added by hand between migrations', async () => {
  for (const existing of [null, { mcpServers: { mine: server('mine.js') }, note: 'kept' }]) {
    await withTempDir(async (root) => {
      const fx = buildSyntheticFixture(root);
      const config = workspaceConfig(fx);
      if (existing) writeJson(config, existing);
      shareServers(fx, { one: server('one.js') });
      migrateRepos(fx);

      const edited = readJson(config);
      edited.mcpServers.byHand = server('by-hand.js');
      writeJson(config, edited);
      shareServers(fx, { one: server('one.js'), two: server('two.js') });
      migrateRepos(fx);
      assert.deepEqual(Object.keys(readJson(config).mcpServers).sort(), [...(existing ? ['mine'] : []), 'byHand', 'one', 'two'].sort());

      const { dry, applied } = uninstall(fx);
      const [change] = dry.planned_changes.filter((item) => item.type === 'remove_workspace_mcp_servers');
      assert.equal(path.relative(root, config), path.relative(fs.realpathSync(root), fs.realpathSync(change.target)));
      assert.deepEqual(change.servers, ['one', 'two']);
      assert.deepEqual(readJson(config), {
        ...existing,
        mcpServers: { ...existing?.mcpServers, byHand: server('by-hand.js') },
      });
      assert.ok(applied.backup_dir, 'the file is backed up before servers are removed from it');
    });
  }
});

test('uninstall brings back the original bytes of an mcp_config.json nobody changed since', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const original = '{"mcpServers": {"mine":{"command":"node"}}}';
    writeText(workspaceConfig(fx), original);
    shareServers(fx, { one: server('one.js') });
    migrateRepos(fx);
    uninstall(fx);
    assert.equal(fs.readFileSync(workspaceConfig(fx), 'utf8'), original);
  });
});

test('uninstall keeps and reports a migrated MCP server that was edited afterwards', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    shareServers(fx, { one: server('one.js'), two: server('two.js') });
    migrateRepos(fx);
    const edited = readJson(workspaceConfig(fx));
    edited.mcpServers.one.args.push('--verbose');
    writeJson(workspaceConfig(fx), edited);

    const { applied } = uninstall(fx);
    assert.deepEqual(readJson(workspaceConfig(fx)), { mcpServers: { one: { command: 'node', args: ['one.js', '--verbose'] } } });
    assert.equal(applied.skipped_modified_files.length, 1);
    assert.match(applied.skipped_modified_files[0].reason, /one were edited after migration/);
  });
});

// A manifest of a release that recorded files but not their MCP servers.
function forgetServerRecords(fx) {
  const file = path.join(fx.geminiRoot, '.claude-agy-migrate', 'manifest.json');
  const { workspace_mcp_servers: servers, ...manifest } = readJson(file);
  assert.ok(servers.length > 0);
  writeSignedManifest(file, fx.homeDir, manifest);
}

function addServerByHand(fx) {
  const config = readJson(workspaceConfig(fx));
  config.mcpServers.byHand = server('by-hand.js');
  writeJson(workspaceConfig(fx), config);
}

const unrecordedServers = (result) => result.compatibility_warnings
  .filter((item) => item.category === 'uninstall_unrecorded_server').map((item) => item.message).join('\n');

test('a migration takes over the servers of an mcp_config.json created before servers were recorded', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    shareServers(fx, { one: server('one.js') });
    migrateRepos(fx);
    forgetServerRecords(fx);
    shareServers(fx, { one: server('one.js'), two: server('two.js') });
    migrateRepos(fx);
    const { dry } = uninstall(fx);
    assert.equal(unrecordedServers(dry), '');
    assert.equal(fs.existsSync(workspaceConfig(fx)), false);
  });
});

test('uninstall names the MCP servers that no record covers and leaves them', async () => {
  for (const existing of [null, { mcpServers: { mine: server('mine.js') } }]) {
    await withTempDir(async (root) => {
      const fx = buildSyntheticFixture(root);
      if (existing) writeJson(workspaceConfig(fx), existing);
      shareServers(fx, { one: server('one.js') });
      migrateRepos(fx);
      forgetServerRecords(fx);
      addServerByHand(fx);
      shareServers(fx, { one: server('one.js'), two: server('two.js') });
      migrateRepos(fx);
      const { dry } = uninstall(fx);
      assert.match(unrecordedServers(dry), /MCP server\(s\) byHand, one in /);
      assert.deepEqual(Object.keys(readJson(workspaceConfig(fx)).mcpServers).sort(), ['byHand', ...(existing ? ['mine'] : []), 'one']);
    });
  }
});

test('uninstall leaves an mcp_config.json that several migrations wrote without recording their servers', async () => {
  for (const existing of [null, { mcpServers: { mine: server('mine.js') } }]) {
    await withTempDir(async (root) => {
      const fx = buildSyntheticFixture(root);
      if (existing) writeJson(workspaceConfig(fx), existing);
      shareServers(fx, { one: server('one.js') });
      migrateRepos(fx);
      addServerByHand(fx);
      shareServers(fx, { one: server('one.js'), two: server('two.js') });
      migrateRepos(fx);
      forgetServerRecords(fx);
      const before = fs.readFileSync(workspaceConfig(fx), 'utf8');
      const { applied } = uninstall(fx);
      assert.equal(fs.readFileSync(workspaceConfig(fx), 'utf8'), before);
      assert.match(JSON.stringify(applied), /more than one migration wrote to it/);
    });
  }
});

test('every backup is restorable after an uninstall that left nothing behind', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const skill = path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'skills', 'good-skill', 'SKILL.md');
    migrateRepos(fx);
    const migrated = fs.readFileSync(skill, 'utf8');
    const agentsMd = fs.readFileSync(path.join(fx.repoNormal, 'AGENTS.md'), 'utf8');
    const { applied } = uninstall(fx);
    assert.equal(fs.existsSync(skill), false);

    const again = runMigrateCli(fixtureArgs(fx, '--uninstall'));
    assert.equal(again.json.has_manifest, false);
    assert.match(again.json.summary, /Nothing to uninstall: .* records only backups/);

    const { dry } = dryRunAndApply(fixtureArgs(fx, '--restore', path.basename(applied.backup_dir)));
    assert.deepEqual(dry.planned_changes.filter((change) => change.type !== 'restore_file'), []);
    assert.equal(fs.readFileSync(skill, 'utf8'), migrated);
    assert.equal(fs.readFileSync(path.join(fx.repoNormal, 'AGENTS.md'), 'utf8'), agentsMd);
  });
});

test('uninstall restores what the last migration overwrote, not a copy from before an earlier uninstall', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const target = path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'skills', 'good-skill', 'SKILL.md');
    for (const own of ['first version\n', 'second version\n']) {
      writeText(target, own);
      dryRunAndApply(fixtureArgs(fx));
      assert.notEqual(fs.readFileSync(target, 'utf8'), own);
      uninstall(fx);
      assert.equal(fs.readFileSync(target, 'utf8'), own);
    }
  });
});

test('uninstall deletes an AGENTS.md migration created, also when a later migration added a line', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const agentsMd = path.join(fx.repoNormal, 'AGENTS.md');
    fs.rmSync(agentsMd);
    migrateRepos(fx);
    writeText(path.join(fx.repoNormal, '.claude', 'rules', 'style.md'), 'Use tabs.\n');
    migrateRepos(fx);
    assert.match(fs.readFileSync(agentsMd, 'utf8'), /rules\/style\.md/);
    uninstall(fx);
    assert.equal(fs.existsSync(agentsMd), false);
  });
});

test('human output names the files to restore by hand and counts the items it leaves out', () => {
  const text = renderMigrationOutput({
    ok: true,
    summary: 'Uninstall APPLIED.',
    manual_restores: [{ path: '/repo/.agents/x.md', reason: 'edited after migration; restore manually' }],
    compatibility_warnings: Array.from({ length: 23 }, (_, i) => ({ category: 'mcp', message: `warning ${i}` })),
    you_check: Array.from({ length: 20 }, (_, i) => ({ message: `item ${i}` })),
  }, { human: true });
  assert.match(text, /Restore by hand \(1\):\n- \/repo\/\.agents\/x\.md: edited after migration/);
  assert.match(text, /- \.\.\. and 3 more; --json lists all of them/);
  assert.equal(text.match(/and \d+ more/g).length, 1);
});
