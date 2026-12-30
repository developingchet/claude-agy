// Manifest repair (`--repair-manifest`) reverifies legacy unverified records,
// reports stale unverified files, prunes them only with `--prune-stale`, and
// leaves user-edited files for manual review.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { sha256Hex } from '../scripts/lib/migrate/fs-utils.mjs';
import { loadManifest, saveManifest } from '../scripts/lib/migrate/manifest.mjs';
import { resolveRuntimePaths } from '../scripts/lib/migrate/path-guard.mjs';
import {
  buildSyntheticFixture,
  runMigrateCli,
  withTempDir,
  writeText,
} from './helpers/migrate-fixtures.mjs';

test('--repair-manifest reverifies unchanged records and prunes stale unverified files only with --prune-stale', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const base = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];
    const dry = runMigrateCli(base);
    assert.equal(dry.code, 0, dry.stdout);
    const applied = runMigrateCli([...base, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);

    const userSkillsDir = path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'skills');
    const staleSkillFile = path.join(userSkillsDir, 'legacy-dup', 'SKILL.md');
    writeText(staleSkillFile, '---\nname: legacy-dup\ndescription: Old copy.\n---\n');
    const editedSkillFile = path.join(userSkillsDir, 'good-skill', 'SKILL.md');
    writeText(editedSkillFile, `${fs.readFileSync(editedSkillFile, 'utf8')}\n# User edit\n`);

    const paths = resolveRuntimePaths({ home: fx.homeDir, geminiConfig: fx.geminiConfigDir });
    const manifest = loadManifest(paths);
    for (const rec of manifest.created_files) rec.unverified = true;
    manifest.created_files.push({
      path: staleSkillFile,
      sha256: sha256Hex(fs.readFileSync(staleSkillFile)),
      unverified: true,
    });
    saveManifest(paths.manifestPath, manifest);

    // Without --prune-stale: stale file is reported, never removed.
    const reportOnly = runMigrateCli([...base, '--repair-manifest']);
    assert.equal(reportOnly.code, 0, reportOnly.stdout);
    assert.ok(reportOnly.json.reverified.length > 0);
    assert.equal(reportOnly.json.stale_unverified.length, 1);
    assert.ok(reportOnly.json.manual_review.some((m) => path.resolve(m.path) === path.resolve(editedSkillFile)));
    assert.equal(fs.existsSync(staleSkillFile), true);

    // With --prune-stale: backs up and removes the stale file and clears unverified flags.
    const pruneDry = runMigrateCli([...base, '--repair-manifest', '--prune-stale']);
    assert.equal(pruneDry.code, 0, pruneDry.stdout);
    assert.equal(pruneDry.json.removals.length, 1);

    const pruneApply = runMigrateCli([...base, '--repair-manifest', '--prune-stale', '--apply', '--plan-id', pruneDry.json.plan_id]);
    assert.equal(pruneApply.code, 0, pruneApply.stdout);
    assert.ok(pruneApply.json.backup_dir);
    assert.equal(fs.existsSync(staleSkillFile), false);
    assert.equal(fs.existsSync(editedSkillFile), true, 'user-edited file must stay intact');

    const afterManifest = loadManifest(paths);
    assert.equal(afterManifest.created_files.some((r) => path.resolve(r.path) === path.resolve(staleSkillFile)), false);
    assert.equal(afterManifest.created_files.some((r) => r.unverified && path.resolve(r.path) !== path.resolve(editedSkillFile)), false);
  });
});
