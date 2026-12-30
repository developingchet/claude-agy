// The manifest carries an HMAC keyed outside the AGY profile. An edit made
// without the key is detected: --status reports it, --uninstall and --restore
// warn, and --sync stops trusting the recorded hashes.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { readManifestKey } from '../scripts/lib/migrate/manifest-key.mjs';
import { isInsideRoot, resolveManifestKeyPath } from '../scripts/lib/migrate/path-guard.mjs';
import {
  buildSyntheticFixture,
  manifestKeyFile,
  manifestMac,
  runMigrateCli,
  walkFiles,
  withTempDir,
  writeJson,
  writeText,
} from './helpers/migrate-fixtures.mjs';

process.env.CLAUDE_AGY_TEST_ISOLATED = '1';

const POSIX_ONLY = process.platform === 'win32'
  ? 'Windows has no POSIX owner or mode bits; the key file inherits the per-user ACL of %LOCALAPPDATA%'
  : false;

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

function baseArgs(fx) {
  return ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];
}

function migrate(fx, flags = []) {
  const dry = runMigrateCli([...baseArgs(fx), ...flags]);
  assert.equal(dry.code, 0, dry.stdout);
  const applied = runMigrateCli([...baseArgs(fx), ...flags, '--apply', '--plan-id', dry.json.plan_id]);
  assert.equal(applied.code, 0, applied.stdout);
  return applied.json;
}

const cli = (fx, extra) => runMigrateCli([...baseArgs(fx), ...extra]);
const manifestPath = (fx) => path.join(fx.geminiRoot, '.claude-agy-migrate', 'manifest.json');
const readManifest = (fx) => JSON.parse(fs.readFileSync(manifestPath(fx), 'utf8'));
const skillSource = (fx, name = 'good-skill') => path.join(fx.claudeDir, 'skills', name, 'SKILL.md');
const skillDest = (fx, name = 'good-skill') => path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'skills', name, 'SKILL.md');
const skillText = (name, description) => `---\nname: ${name}\ndescription: ${description}\n---\n`;
const recordFor = (manifest, file) => manifest.created_files.find((rec) => path.resolve(rec.path) === file);

function forge(fx, change) {
  const manifest = readManifest(fx);
  change(manifest);
  writeJson(manifestPath(fx), manifest);
}

test('apply creates an owner-only key outside the AGY profile and signs the manifest with it', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    const keyFile = manifestKeyFile(fx.homeDir);
    assert.match(fs.readFileSync(keyFile, 'utf8'), /^[0-9a-f]{64}\n$/);
    assert.equal(isInsideRoot(path.join(fx.homeDir, '.gemini'), keyFile), false);
    assert.equal(isInsideRoot(fx.geminiRoot, keyFile), false);
    if (process.platform !== 'win32') assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);

    const manifest = readManifest(fx);
    assert.equal(manifest.integrity.algorithm, 'hmac-sha256');
    assert.equal(manifest.integrity.mac, manifestMac(fx.homeDir, manifest));
    assert.equal(manifest.created_files.some((rec) => 'unverified' in rec), false);

    const status = cli(fx, ['--status']);
    assert.equal(status.code, 0, status.stdout);
    assert.equal(status.json.manifest_integrity, 'verified');
    assert.equal(status.json.manifest_integrity_reason, null);
    assert.equal(status.json.manifest_key_path, keyFile);
    assert.deepEqual(status.json.compatibility_warnings, []);

    const sync = cli(fx, ['--sync']);
    assert.equal(sync.code, 0, sync.stdout);
    assert.equal(sync.json.manifest_integrity, 'verified');
    assert.equal(sync.json.compatibility_warnings.some((w) => w.category === 'manifest_integrity'), false);
  });
});

test('status, uninstall and restore report a manifest edited after apply as unverified', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    // A repository's AGENTS.md is backed up before migration appends to it.
    migrate(fx, ['--include-repos', '--project', fx.repoNormal]);
    const backups = cli(fx, ['--status']).json.backups;
    assert.ok(backups.length >= 1);
    forge(fx, (m) => { m.last_plan_id = '00000000'; });

    const status = cli(fx, ['--status']);
    assert.equal(status.code, 0, status.stdout);
    assert.equal(status.json.manifest_integrity, 'unverified');
    assert.equal(status.json.manifest_integrity_reason, 'mac_mismatch');
    assert.match(status.json.summary, /Manifest integrity: unverified \(mac_mismatch\)/);
    assert.ok(status.json.compatibility_warnings.some((w) => w.category === 'manifest_integrity'));

    const uninstall = cli(fx, ['--uninstall']);
    assert.equal(uninstall.code, 0, uninstall.stdout);
    assert.equal(uninstall.json.manifest_integrity, 'unverified');
    assert.ok(uninstall.json.compatibility_warnings.some((w) => w.category === 'manifest_integrity' && /does not match its MAC/.test(w.message)));

    const restore = cli(fx, ['--restore', backups[0].id]);
    assert.equal(restore.code, 0, restore.stdout);
    assert.equal(restore.json.manifest_integrity, 'unverified');
    assert.ok(restore.json.compatibility_warnings.some((w) => w.category === 'manifest_integrity'));
  });
});

test('a manifest without a MAC is unverified, so sync needs --take-source for every differing destination', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    writeText(skillSource(fx, 'extra'), skillText('extra', 'Extra'));
    migrate(fx);
    // A manifest written before manifests were signed.
    forge(fx, (m) => { delete m.integrity; });
    const edited = `${fs.readFileSync(skillDest(fx), 'utf8')}\nUser edit.\n`;
    fs.writeFileSync(skillDest(fx), edited);
    fs.rmSync(path.dirname(skillSource(fx, 'extra')), { recursive: true });

    const status = cli(fx, ['--status']);
    assert.equal(status.code, 0, status.stdout);
    assert.equal(status.json.manifest_integrity, 'unverified');
    assert.equal(status.json.manifest_integrity_reason, 'missing_mac');

    const res = cli(fx, ['--sync']);
    assert.equal(res.code, 0, res.stdout);
    assert.equal(res.json.manifest_integrity, 'unverified');
    assert.match(res.json.summary, /manifest integrity unverified/);
    assert.ok(res.json.you_check.some((y) => y.category === 'manifest_integrity' && /carries no MAC/.test(y.message)));
    // With a trusted record this edit would be kept silently as a user edit.
    const conflict = res.json.sync.conflicts.find((c) => path.resolve(c.target) === skillDest(fx));
    assert.equal(conflict.take_source_allowed, true);
    assert.deepEqual(res.json.sync.removed, []);
    const kept = res.json.sync.source_removed_kept.find((k) => path.resolve(k.target) === skillDest(fx, 'extra'));
    assert.match(kept.reason, /could not be verified/);
    // A destination that already holds the new conversion is recorded again.
    const reverified = res.json.sync.reverified.map((r) => path.resolve(r.target));
    assert.ok(reverified.length > 0);
    assert.equal(reverified.includes(skillDest(fx)), false);
    assert.ok(res.json.planned_changes.some((c) => c.type === 'reverify_record'));

    const take = cli(fx, ['--sync', '--take-source', skillDest(fx)]);
    assert.equal(take.code, 0, take.stdout);
    const applied = cli(fx, ['--sync', '--take-source', skillDest(fx), '--apply', '--plan-id', take.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);
    assert.equal(fs.readFileSync(skillDest(fx), 'utf8'), fs.readFileSync(skillSource(fx), 'utf8'));
    assert.ok(walkFiles(applied.json.backup_dir).some((f) => fs.readFileSync(f, 'utf8') === edited));
    assert.equal(fs.existsSync(skillDest(fx, 'extra')), true);

    // The apply signed the manifest again; the record it rewrote is trusted,
    // the ones it carried over keep their mark under the new MAC.
    const signed = readManifest(fx);
    assert.equal(signed.integrity.mac, manifestMac(fx.homeDir, signed));
    assert.equal('unverified' in recordFor(signed, skillDest(fx)), false);
    assert.equal(recordFor(signed, skillDest(fx, 'extra')).unverified, true);
    for (const target of reverified) {
      const rec = [...signed.created_files, ...signed.modified_files].find((r) => path.resolve(r.path) === target);
      assert.equal('unverified' in rec, false, target);
      assert.equal(rec.sha256, sha256(fs.readFileSync(target)));
    }
    const after = cli(fx, ['--sync']);
    assert.equal(after.json.manifest_integrity, 'verified');
    assert.ok(after.json.unverified_records > 0);
    assert.ok(after.json.compatibility_warnings.some((w) => /come from a manifest that could not be verified/.test(w.message)));
    assert.deepEqual(after.json.sync.removed, []);
  });
});

test('dropping the unverified mark from a carried-over record breaks the MAC', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    forge(fx, (m) => { delete m.integrity; });
    // An edited destination stays a conflict, so its record keeps the mark.
    fs.appendFileSync(skillDest(fx), '\nUser edit.\n');
    writeText(skillSource(fx, 'later'), skillText('later', 'Later'));
    const res = cli(fx, ['--sync']);
    assert.equal(cli(fx, ['--sync', '--apply', '--plan-id', res.json.plan_id]).code, 0);
    assert.equal(recordFor(readManifest(fx), skillDest(fx)).unverified, true);

    forge(fx, (m) => { for (const rec of m.created_files) delete rec.unverified; });
    const status = cli(fx, ['--status']);
    assert.equal(status.json.manifest_integrity, 'unverified');
    assert.equal(status.json.manifest_integrity_reason, 'mac_mismatch');
  });
});

test('the sync plan_id binds the manifest integrity, so an apply against a changed trust state is refused', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    writeText(skillSource(fx, 'later'), skillText('later', 'Later'));
    const dry = cli(fx, ['--sync']);
    assert.equal(dry.code, 0, dry.stdout);
    assert.equal(dry.json.manifest_integrity, 'verified');

    forge(fx, (m) => { delete m.integrity; });
    const refused = cli(fx, ['--sync', '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(refused.code, 1, refused.stdout);
    assert.match(refused.json.error, /Plan ID mismatch/);
    assert.equal(fs.existsSync(skillDest(fx, 'later')), false);
  });
});

test('a manifest key that other accounts can read is refused', { skip: POSIX_ONLY }, async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    fs.chmodSync(manifestKeyFile(fx.homeDir), 0o640);
    for (const extra of [['--status'], ['--sync'], ['--uninstall']]) {
      const res = cli(fx, extra);
      assert.equal(res.code, 1, res.stdout);
      assert.match(res.json.error, /Refusing the manifest key .*other accounts have access to it \(mode 0640\)/);
    }
  });
});

test('a manifest key that is a symbolic link is refused', async (t) => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    const keyFile = manifestKeyFile(fx.homeDir);
    const elsewhere = path.join(root, 'elsewhere.key');
    fs.renameSync(keyFile, elsewhere);
    try {
      fs.symlinkSync(elsewhere, keyFile, 'file');
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'EPERM') {
        t.skip('creating a file symlink needs Developer Mode or an elevated account on this host');
        return;
      }
      throw err;
    }
    const before = fs.readFileSync(manifestPath(fx), 'utf8');
    const res = cli(fx, ['--status']);
    assert.equal(res.code, 1, res.stdout);
    assert.match(res.json.error, /Refusing the manifest key .*symbolic link/);

    writeText(skillSource(fx, 'later'), skillText('later', 'Later'));
    const dry = cli(fx, []);
    const applied = cli(fx, ['--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 1, applied.stdout);
    assert.equal(fs.existsSync(skillDest(fx, 'later')), false);
    assert.equal(fs.readFileSync(manifestPath(fx), 'utf8'), before);
  });
});

test('a manifest key path that is not a file or holds no key is refused before any write', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const keyFile = manifestKeyFile(fx.homeDir);
    fs.mkdirSync(keyFile, { recursive: true });
    const dry = cli(fx, []);
    assert.equal(dry.code, 0, dry.stdout);
    const applied = cli(fx, ['--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 1, applied.stdout);
    assert.match(applied.json.error, /Refusing the manifest key .*not a regular file/);
    assert.equal(fs.existsSync(manifestPath(fx)), false);
    assert.equal(fs.existsSync(path.join(fx.geminiConfigDir, 'plugins')), false);

    fs.rmSync(keyFile, { recursive: true });
    fs.writeFileSync(keyFile, 'not a key\n', { mode: 0o600 });
    const status = cli(fx, ['--status']);
    assert.equal(status.code, 1, status.stdout);
    assert.match(status.json.error, /does not hold a 32-byte hex key/);
  });
});

test('clean apply leaves zero unverified records and sync clears all unverified records when files match', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    const freshCheck = cli(fx, ['--sync', '--check', '--json']);
    assert.equal(freshCheck.code, 0, freshCheck.stdout);
    assert.equal(freshCheck.json.in_sync, true);
    assert.equal(freshCheck.json.manifest_integrity, 'verified');
    assert.equal(freshCheck.json.unverified_records, 0);
    const freshManifest = readManifest(fx);
    assert.equal(freshManifest.created_files.some((r) => r.unverified === true), false);
    assert.equal(freshManifest.modified_files.some((r) => r.unverified === true), false);
    assert.equal(freshManifest.workspace_mcp_servers.some((r) => r.unverified === true), false);
    assert.equal(freshManifest.backups.some((r) => r.unverified === true), false);

    // Strip the MAC to simulate a manifest written before signing. Every file
    // already matches disk (both text files and copied skills), so one sync
    // apply must reverify every record and leave zero unverified records.
    forge(fx, (m) => { delete m.integrity; });
    const dry = cli(fx, ['--sync', '--json']);
    assert.equal(dry.code, 0, dry.stdout);
    assert.equal(dry.json.manifest_integrity, 'unverified');
    const reverifiedTargets = dry.json.sync.reverified.map((r) => path.resolve(r.target));
    assert.ok(reverifiedTargets.includes(skillDest(fx)), 'copied unchanged skill must be reverified');
    assert.ok(
      reverifiedTargets.some((t) => path.basename(t) === 'plugin.json'),
      'unchanged plugin.json must be reverified'
    );
    const applied = cli(fx, ['--sync', '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);

    const after = cli(fx, ['--sync', '--check', '--json']);
    assert.equal(after.code, 0, after.stdout);
    assert.equal(after.json.in_sync, true);
    assert.equal(after.json.manifest_integrity, 'verified');
    assert.equal(after.json.unverified_records, 0);
  });
});

test('the manifest key path follows the platform state directory and must lie outside the AGY profile', async () => {
  const linux = (home, env) => resolveManifestKeyPath(home, { platform: 'linux', env });
  assert.equal(linux({ homeDir: '/h', homeOverridden: false }, { XDG_STATE_HOME: '/s' }), '/s/claude-agy/migrate/manifest.key');
  assert.equal(linux({ homeDir: '/h', homeOverridden: false }, { XDG_STATE_HOME: 'rel' }), '/h/.local/state/claude-agy/migrate/manifest.key');
  assert.equal(linux({ homeDir: '/h', homeOverridden: true }, { XDG_STATE_HOME: '/s' }), '/h/.local/state/claude-agy/migrate/manifest.key');
  assert.equal(
    resolveManifestKeyPath({ homeDir: 'C:\\Users\\u', homeOverridden: false }, { platform: 'win32', env: { LOCALAPPDATA: 'D:\\Local' } }),
    'D:\\Local\\claude-agy\\migrate\\manifest.key',
  );
  assert.equal(
    resolveManifestKeyPath({ homeDir: 'C:\\Users\\u', homeOverridden: true }, { platform: 'win32', env: { LOCALAPPDATA: 'D:\\Local' } }),
    'C:\\Users\\u\\AppData\\Local\\claude-agy\\migrate\\manifest.key',
  );

  await withTempDir(async (root) => {
    const homeDir = path.join(root, 'home');
    const geminiConfigDir = path.join(homeDir, '.gemini', 'config');
    const inside = path.join(homeDir, '.gemini', 'state', 'manifest.key');
    writeText(inside, `${sha256('k')}\n`);
    assert.throws(
      () => readManifestKey({ manifestKeyPath: inside, homeDir, geminiConfigDir, stateDir: path.join(homeDir, '.gemini', '.claude-agy-migrate') }),
      /lies inside the AGY profile/,
    );
  });
});
