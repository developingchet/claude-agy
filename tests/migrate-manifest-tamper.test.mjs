// A manifest or backup index edited by something with write access to the AGY
// profile must not steer --sync, --uninstall or --restore outside the
// migration destinations. These guards hold even for a manifest whose MAC
// verifies, so the edits below are signed with the manifest key unless a test
// is about an edit that breaks the MAC.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  buildSyntheticFixture,
  runMigrateCli,
  walkFiles,
  withTempDir,
  writeJson,
  writeSignedManifest,
  writeText,
} from './helpers/migrate-fixtures.mjs';

process.env.CLAUDE_AGY_TEST_ISOLATED = '1';

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const fileHash = (file) => sha256(fs.readFileSync(file));

function baseArgs(fx) {
  return ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];
}

function migrate(fx, flags = []) {
  const dry = runMigrateCli([...baseArgs(fx), ...flags]);
  assert.equal(dry.code, 0, dry.stdout);
  const applied = runMigrateCli([...baseArgs(fx), ...flags, '--apply', '--plan-id', dry.json.plan_id]);
  assert.equal(applied.code, 0, applied.stdout);
}

const manifestPath = (fx) => path.join(fx.geminiRoot, '.claude-agy-migrate', 'manifest.json');
const readManifest = (fx) => JSON.parse(fs.readFileSync(manifestPath(fx), 'utf8'));

function tamper(fx, change) {
  const manifest = readManifest(fx);
  change(manifest);
  writeSignedManifest(manifestPath(fx), fx.homeDir, manifest);
}

// An edit made without the manifest key: the old MAC stays and no longer matches.
function forge(fx, change) {
  const manifest = readManifest(fx);
  change(manifest);
  writeJson(manifestPath(fx), manifest);
}

const skillSource = (fx, name = 'good-skill') => path.join(fx.claudeDir, 'skills', name, 'SKILL.md');
const skillDest = (fx, name = 'good-skill') => path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'skills', name, 'SKILL.md');
const skillText = (name, description) => `---\nname: ${name}\ndescription: ${description}\n---\n`;

function victim(root, name, content = `victim ${name}\n`) {
  const file = path.join(root, 'victim', name);
  writeText(file, content);
  return file;
}

function sync(fx, extra = []) {
  return runMigrateCli([...baseArgs(fx), '--sync', ...extra]);
}

function syncApply(fx, planId, extra = []) {
  return runMigrateCli([...baseArgs(fx), '--sync', ...extra, '--apply', '--plan-id', planId]);
}

function uninstall(fx) {
  const dry = runMigrateCli(['--uninstall', ...baseArgs(fx)]);
  assert.equal(dry.code, 0, dry.stdout);
  const done = runMigrateCli(['--uninstall', ...baseArgs(fx), '--apply', '--plan-id', dry.json.plan_id]);
  assert.equal(done.code, 0, done.stdout);
  return { dry: dry.json, done: done.json };
}

test('sync refuses recorded projects that name the filesystem root or the home directory', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    for (const project of [path.parse(root).root, fx.homeDir]) {
      tamper(fx, (m) => { m.migration_options.projects = [project]; });
      const res = sync(fx);
      assert.equal(res.code, 1, res.stdout);
      assert.match(res.json.error, /filesystem root, the home directory or an ancestor/);
    }
  });
});

test('sync never removes a file the manifest names outside the migration-owned directories', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    const outside = victim(root, 'notes.txt');
    const agyMcp = path.join(fx.geminiConfigDir, 'mcp_config.json');
    const agyMcpBefore = fs.readFileSync(agyMcp, 'utf8');
    tamper(fx, (m) => {
      m.created_files.push({ path: outside, sha256: fileHash(outside) }, { path: agyMcp, sha256: fileHash(agyMcp) });
    });
    writeText(skillSource(fx, 'later'), skillText('later', 'Later'));

    const res = sync(fx);
    assert.equal(res.code, 0, res.stdout);
    assert.deepEqual(res.json.sync.removed, []);
    const kept = res.json.sync.source_removed_kept.map((k) => path.resolve(k.target));
    assert.ok(kept.includes(outside) && kept.includes(agyMcp));
    assert.equal(syncApply(fx, res.json.plan_id).code, 0);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'victim notes.txt\n');
    assert.equal(fs.readFileSync(agyMcp, 'utf8'), agyMcpBefore);
  });
});

test('uninstall never removes, rewrites or restores over files outside the migration destinations', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    const overwritten = victim(root, 'overwritten.txt');
    const hashedTarget = victim(root, 'hashed.txt');
    const removed = victim(root, 'removed.txt');
    const registry = victim(root, 'data.json', `${JSON.stringify({ entries: [{ path: '/x' }] })}\n`);
    const attackerFile = victim(root, 'attacker.txt', 'attacker content\n');
    const backupsRoot = path.join(fx.geminiRoot, '.claude-agy-migrate', 'backups');
    const plantedBackup = path.join(backupsRoot, 'planted', 'files', 'hashed.txt');
    writeText(plantedBackup, 'attacker content\n');
    const inside = path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'user-notes.md');
    writeText(inside, 'user notes\n');
    tamper(fx, (m) => {
      m.created_files.push({ path: removed, sha256: fileHash(removed) });
      m.modified_files.push(
        { path: overwritten, action: 'overwritten' },
        { path: hashedTarget, sha256: fileHash(hashedTarget), action: 'overwritten' },
        { path: inside, sha256: fileHash(inside), action: 'overwritten' },
      );
      m.modified_json_entries.push({ file: registry, path_key: 'entries', entry: { path: '/x' }, created_file: true });
      m.backups.push({
        backup_dir: path.dirname(path.dirname(plantedBackup)),
        files: [
          { original: overwritten, backup: attackerFile },
          { original: hashedTarget, backup: plantedBackup },
          { original: inside, backup: attackerFile },
        ],
      });
    });

    const { dry, done } = uninstall(fx);
    assert.ok(dry.compatibility_warnings.some((w) => w.category === 'uninstall_refused_record'));
    assert.equal(dry.planned_changes.some((c) => c.type === 'restore_file'), false);
    for (const file of [overwritten, hashedTarget, removed]) {
      assert.equal(fs.readFileSync(file, 'utf8'), `victim ${path.basename(file)}\n`);
    }
    assert.ok(fs.existsSync(registry), 'a JSON file outside the AGY configuration is never rewritten or deleted');
    assert.equal(fs.readFileSync(inside, 'utf8'), 'user notes\n', 'a backup outside the backup directory is never copied');
    assert.ok(done.manual_restores.some((r) => path.resolve(r.path) === inside && /backup directory/.test(r.reason)));
  });
});

test('uninstall keeps a file whose manifest record has no hash', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    const edited = `${fs.readFileSync(skillDest(fx), 'utf8')}\nEdited.\n`;
    fs.writeFileSync(skillDest(fx), edited);
    tamper(fx, (m) => {
      for (const rec of m.created_files) if (path.resolve(rec.path) === skillDest(fx)) delete rec.sha256;
    });
    const { dry } = uninstall(fx);
    assert.ok(dry.skipped_modified_files.some((s) => path.resolve(s.path) === skillDest(fx)));
    assert.equal(fs.readFileSync(skillDest(fx), 'utf8'), edited);
  });
});

test('restore skips a planted backup whose original is outside the migration destinations', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    const target = victim(root, 'restore-target.txt');
    const backupDir = path.join(fx.geminiRoot, '.claude-agy-migrate', 'backups', '20990101-000000-beef');
    const backupFile = path.join(backupDir, 'files', '000-restore-target.txt');
    writeText(backupFile, 'attacker content\n');
    writeJson(path.join(backupDir, 'backup-index.json'), {
      created_at: '2099-01-01T00:00:00.000Z',
      roots: [root],
      files: [{ original: target, backup: backupFile, mode: null }],
    });

    const dry = runMigrateCli([...baseArgs(fx), '--restore', '20990101-000000-beef']);
    assert.equal(dry.code, 0, dry.stdout);
    assert.equal(dry.json.planned_changes[0].type, 'skip_restore');
    assert.match(dry.json.planned_changes[0].detail, /not a migration destination/);
    const applied = runMigrateCli([...baseArgs(fx), '--restore', '20990101-000000-beef', '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);
    assert.equal(fs.readFileSync(target, 'utf8'), 'victim restore-target.txt\n');
  });
});

test('sync does not replay a permission mode written into the manifest', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    tamper(fx, (m) => { m.migration_options.apply_permissions = 'all'; });
    const settingsPath = path.join(fx.claudeDir, 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    settings.permissions.allow.push('Bash(npm test:*)');
    writeJson(settingsPath, settings);

    const res = sync(fx);
    assert.equal(res.code, 0, res.stdout);
    assert.equal(res.json.planned_changes.some((c) => c.type === 'permission_merge'), false);
    assert.ok(res.json.you_check.some((y) => y.category === 'sync_permissions'));
    assert.equal(syncApply(fx, res.json.plan_id).code, 0);
    assert.equal(fs.existsSync(path.join(fx.homeDir, '.gemini', 'antigravity-cli', 'settings.json')), false);
  });
});

test('sync turns an update into a conflict when a recorded hash was forged without the manifest key', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    const edited = `${fs.readFileSync(skillDest(fx), 'utf8')}\nUser edit.\n`;
    fs.writeFileSync(skillDest(fx), edited);
    forge(fx, (m) => {
      for (const rec of m.created_files) if (path.resolve(rec.path) === skillDest(fx)) rec.sha256 = sha256(edited);
    });
    writeText(skillSource(fx), skillText('good-skill', 'Upstream'));

    const res = sync(fx);
    assert.equal(res.code, 0, res.stdout);
    assert.equal(res.json.manifest_integrity, 'unverified');
    assert.ok(res.json.compatibility_warnings.some((w) => w.category === 'manifest_integrity' && /does not match its MAC/.test(w.message)));
    assert.equal(res.json.planned_changes.some((c) => path.resolve(c.target) === skillDest(fx)), false);
    const conflict = res.json.sync.conflicts.find((c) => path.resolve(c.target) === skillDest(fx));
    assert.match(conflict.reason, /could not be verified/);
    assert.equal(conflict.take_source_allowed, true);
    assert.deepEqual(res.json.sync.updated, []);

    const applied = syncApply(fx, res.json.plan_id);
    assert.equal(applied.code, 0, applied.stdout);
    assert.equal(fs.readFileSync(skillDest(fx), 'utf8'), edited);
  });
});

test('sync shows current, recorded and new hashes for an overwrite a signed manifest calls safe', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    const edited = `${fs.readFileSync(skillDest(fx), 'utf8')}\nUser edit.\n`;
    fs.writeFileSync(skillDest(fx), edited);
    tamper(fx, (m) => {
      for (const rec of m.created_files) if (path.resolve(rec.path) === skillDest(fx)) rec.sha256 = sha256(edited);
    });
    writeText(skillSource(fx), skillText('good-skill', 'Upstream'));

    const res = sync(fx);
    const change = res.json.planned_changes.find((c) => path.resolve(c.target) === skillDest(fx));
    assert.equal(change.current_sha256, sha256(edited));
    assert.equal(change.recorded_sha256, sha256(edited));
    assert.equal(change.new_sha256, fileHash(skillSource(fx)));
    assert.match(change.detail, /current [0-9a-f]{12}, recorded [0-9a-f]{12}, new [0-9a-f]{12}/);
    const applied = syncApply(fx, res.json.plan_id);
    assert.equal(applied.code, 0, applied.stdout);
    const backups = walkFiles(applied.json.backup_dir).filter((f) => f.endsWith('SKILL.md'));
    assert.ok(backups.some((f) => fs.readFileSync(f, 'utf8') === edited), 'the overwritten content is backed up');
  });
});

test('sync merges identical duplicate records and refuses conflicting ones', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    const record = readManifest(fx).created_files.find((rec) => path.resolve(rec.path) === skillDest(fx));
    tamper(fx, (m) => { m.created_files.push({ ...record }); });
    fs.rmSync(path.dirname(skillSource(fx)), { recursive: true });

    const res = sync(fx);
    assert.equal(res.code, 0, res.stdout);
    assert.equal(res.json.sync.removed.length, 1);
    assert.equal(syncApply(fx, res.json.plan_id).code, 0);
    assert.equal(readManifest(fx).apply_state, 'complete');

    tamper(fx, (m) => { m.created_files.push({ ...m.created_files[0] }, { ...m.created_files[0], sha256: '0'.repeat(64) }); });
    const invalid = sync(fx);
    assert.equal(invalid.code, 1);
    assert.match(invalid.json.error, /manifest at .* is invalid/);
  });
});

test('sync and migrate never write through a junction inside a destination', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.rmSync(path.dirname(skillDest(fx)), { recursive: true });
    fs.symlinkSync(outside, path.dirname(skillDest(fx)), 'junction');
    writeText(skillSource(fx), skillText('good-skill', 'Through a junction'));
    writeText(skillSource(fx, 'other'), skillText('other', 'Other'));

    const res = sync(fx);
    assert.equal(res.code, 0, res.stdout);
    const conflict = res.json.sync.conflicts.find((c) => path.resolve(c.target) === skillDest(fx));
    assert.match(conflict.reason, /symlink or junction/);
    assert.equal(conflict.take_source_allowed, false);
    assert.equal(syncApply(fx, res.json.plan_id).code, 0);
    assert.deepEqual(fs.readdirSync(outside), []);

    const dry = runMigrateCli(baseArgs(fx));
    const applied = runMigrateCli([...baseArgs(fx), '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 1);
    assert.match(applied.json.error, /symlink or junction/);
    assert.deepEqual(fs.readdirSync(outside), []);
  });
});
