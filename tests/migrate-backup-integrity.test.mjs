// A backup is copied back only when its content matches the SHA-256 the
// signed manifest recorded when the backup was taken. Backups under the AGY
// profile can be edited or planted by anything that writes there.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  buildSyntheticFixture,
  runMigrateCli,
  withTempDir,
  writeJson,
  writeSignedManifest,
  writeText,
} from './helpers/migrate-fixtures.mjs';

process.env.CLAUDE_AGY_TEST_ISOLATED = '1';

const ORIGINAL = '---\nname: good-skill\ndescription: User-owned original\n---\nKeep me.\n';
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

const baseArgs = (fx) => ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];
const cli = (fx, extra) => runMigrateCli([...baseArgs(fx), ...extra]);
const manifestPath = (fx) => path.join(fx.geminiRoot, '.claude-agy-migrate', 'manifest.json');
const readManifest = (fx) => JSON.parse(fs.readFileSync(manifestPath(fx), 'utf8'));
const skillDest = (fx) => path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'skills', 'good-skill', 'SKILL.md');
const sameFile = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

// Migration overwrites a file the user already had, so it is backed up first.
function migrateOverUserFile(root) {
  const fx = buildSyntheticFixture(root);
  writeText(skillDest(fx), ORIGINAL);
  const dry = cli(fx, []);
  assert.equal(dry.code, 0, dry.stdout);
  const applied = cli(fx, ['--apply', '--plan-id', dry.json.plan_id]);
  assert.equal(applied.code, 0, applied.stdout);
  const snapshot = readManifest(fx).backups.find((b) => b.files.some((f) => sameFile(f.original, skillDest(fx))));
  const file = snapshot.files.find((f) => sameFile(f.original, skillDest(fx)));
  return { fx, backupId: path.basename(snapshot.backup_dir), backupFile: file.backup };
}

function restoreChange(res, target) {
  return res.json.planned_changes.find((c) => sameFile(c.target, target));
}

function uninstall(fx) {
  const dry = cli(fx, ['--uninstall']);
  assert.equal(dry.code, 0, dry.stdout);
  const done = cli(fx, ['--uninstall', '--apply', '--plan-id', dry.json.plan_id]);
  assert.equal(done.code, 0, done.stdout);
  return { dry: dry.json, done: done.json };
}

test('a backup whose content matches the hash in the signed manifest is restored', async () => {
  await withTempDir(async (root) => {
    const { fx, backupId } = migrateOverUserFile(root);
    const entry = readManifest(fx).backups.flatMap((b) => b.files).find((f) => sameFile(f.original, skillDest(fx)));
    assert.equal(entry.sha256, sha256(ORIGINAL));

    const dry = cli(fx, ['--restore', backupId]);
    assert.equal(dry.code, 0, dry.stdout);
    assert.equal(restoreChange(dry, skillDest(fx)).type, 'restore_file');
    const applied = cli(fx, ['--restore', backupId, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);
    assert.equal(fs.readFileSync(skillDest(fx), 'utf8'), ORIGINAL);
  });
});

test('a backup changed after it was taken is never restored by --restore or --uninstall', async () => {
  await withTempDir(async (root) => {
    const { fx, backupId, backupFile } = migrateOverUserFile(root);
    const migrated = fs.readFileSync(skillDest(fx), 'utf8');
    fs.writeFileSync(backupFile, 'planted content\n');

    const dry = cli(fx, ['--restore', backupId]);
    assert.equal(dry.code, 0, dry.stdout);
    const change = restoreChange(dry, skillDest(fx));
    assert.equal(change.type, 'skip_restore');
    assert.match(change.detail, /no longer matches the hash recorded when it was taken/);
    assert.ok(dry.json.compatibility_warnings.some((w) => w.category === 'backup_unverified' && sameFile(w.target, skillDest(fx))));
    const applied = cli(fx, ['--restore', backupId, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);
    assert.equal(fs.readFileSync(skillDest(fx), 'utf8'), migrated);

    const { dry: unDry, done } = uninstall(fx);
    assert.equal(unDry.planned_changes.some((c) => c.type === 'restore_file'), false);
    const manual = done.manual_restores.find((m) => sameFile(m.path, skillDest(fx)));
    assert.match(manual.reason, /no longer matches the hash recorded/);
    assert.equal(fs.readFileSync(skillDest(fx), 'utf8'), migrated);
  });
});

test('a backup listed only in its own backup-index.json is not restored', async () => {
  await withTempDir(async (root) => {
    const { fx, backupId } = migrateOverUserFile(root);
    const backupsRoot = path.join(fx.geminiRoot, '.claude-agy-migrate', 'backups');
    const planted = path.join(backupsRoot, 'planted');
    fs.cpSync(path.join(backupsRoot, backupId), planted, { recursive: true });
    const indexPath = path.join(planted, 'backup-index.json');
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    for (const file of index.files) {
      file.backup = path.join(planted, 'files', path.basename(file.backup));
      fs.writeFileSync(file.backup, 'planted content\n');
      file.sha256 = sha256('planted content\n');
    }
    writeJson(indexPath, index);

    const dry = cli(fx, ['--restore', 'planted']);
    assert.equal(dry.code, 0, dry.stdout);
    const change = restoreChange(dry, skillDest(fx));
    assert.equal(change.type, 'skip_restore');
    assert.match(change.detail, /listed only in its own backup-index\.json/);
    assert.equal(dry.json.next_command, null);
  });
});

test('a backup without a hash in the signed manifest is left for a manual restore', async () => {
  await withTempDir(async (root) => {
    const { fx, backupId, backupFile } = migrateOverUserFile(root);
    // A manifest written before backups recorded their hash.
    const manifest = readManifest(fx);
    for (const snapshot of manifest.backups) for (const file of snapshot.files) delete file.sha256;
    writeSignedManifest(manifestPath(fx), fx.homeDir, manifest);

    const dry = cli(fx, ['--restore', backupId]);
    assert.equal(dry.code, 0, dry.stdout);
    const change = restoreChange(dry, skillDest(fx));
    assert.equal(change.type, 'skip_restore');
    assert.match(change.detail, /the backup is unverified/);
    assert.ok(change.detail.includes(fs.realpathSync.native(backupFile)), 'the reason names the backup to copy by hand, at its real location');

    const { done } = uninstall(fx);
    const manual = done.manual_restores.find((m) => sameFile(m.path, skillDest(fx)));
    assert.match(manual.reason, /backup is unverified/);
  });
});

test('backups listed by a manifest whose MAC does not verify are not restored', async () => {
  await withTempDir(async (root) => {
    const { fx, backupId } = migrateOverUserFile(root);
    const manifest = readManifest(fx);
    manifest.last_plan_id = '00000000';
    writeJson(manifestPath(fx), manifest);

    const dry = cli(fx, ['--restore', backupId]);
    assert.equal(dry.code, 0, dry.stdout);
    assert.equal(dry.json.manifest_integrity, 'unverified');
    assert.equal(restoreChange(dry, skillDest(fx)).type, 'skip_restore');
    const { done } = uninstall(fx);
    assert.ok(done.manual_restores.some((m) => sameFile(m.path, skillDest(fx))));
    assert.notEqual(fs.readFileSync(skillDest(fx), 'utf8'), ORIGINAL);
  });
});
