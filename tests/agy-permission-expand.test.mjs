// Deny and ask file rules written as patterns, which Antigravity cannot match,
// are expanded into literal targets for the files that exist when a run
// starts, and reported once per run instead of once per rule.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { EXIT } from '../scripts/agy.mjs';
import { expandPatternRules } from '../scripts/lib/permission-expand.mjs';
import { loadClaudePermissions } from '../scripts/lib/permissions.mjs';
import { toPosixForm } from '../scripts/lib/policy/paths.mjs';
import { runWrapperAsync, withTempDir, writePromptFile } from './helpers/agy-harness.mjs';

const platform = process.platform === 'win32' ? 'win32' : 'linux';

/**
 * Antigravity target text for a native path, as the translator writes it.
 * @param {string} p
 * @param {'win32'|'posix'} [form]
 * @returns {string}
 */
function target(p, form = process.platform === 'win32' ? 'win32' : 'posix') {
  const posix = toPosixForm(p, form).path;
  return form === 'win32' ? posix.replace(/^\/([a-z])(?=\/)/, (_, d) => `${d.toUpperCase()}:`) : posix;
}

/**
 * A home with Claude settings and a workspace with files the rules name.
 * @param {string} dir
 * @param {object} permissions
 */
function layout(dir, permissions) {
  const home = path.join(dir, 'home');
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'certs'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), 'not read');
  fs.writeFileSync(path.join(ws, '.env'), 'not read');
  fs.writeFileSync(path.join(ws, 'certs', 'a.pem'), 'not read');
  fs.writeFileSync(path.join(ws, 'node_modules', 'pkg', 'b.pem'), 'not read');
  fs.writeFileSync(path.join(ws, 'README.md'), '');
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ permissions }));
  return { home, ws };
}

test('pattern deny and ask rules add literal targets for the files that exist in the workspace', async () => {
  await withTempDir(async (dir) => {
    const { home, ws } = layout(dir, {
      deny: ['Read(//**/.env)', 'Read(//**/*.pem)', 'Read(~/.ssh/id_*)', 'Read(//**/*.absent)'],
      ask: ['Edit(//**/README.md)'],
    });
    const res = loadClaudePermissions({
      cwd: ws, env: { CLAUDE_AGY_HOME: home, CLAUDE_AGY_TEST_ISOLATED: '1' }, homeDir: home, mode: 'deny-ask', platform, expandRoots: [ws],
    });
    for (const file of [path.join(ws, '.env'), path.join(ws, 'certs', 'a.pem'), path.join(ws, 'node_modules', 'pkg', 'b.pem'), path.join(home, '.ssh', 'id_ed25519')]) {
      assert.ok(res.deny.includes(`read_file(${target(file)})`), file);
    }
    assert.ok(res.ask.includes(`write_file(${target(path.join(ws, 'README.md'))})`));
    assert.equal(res.deny.some((r) => r.includes('README')), false);

    // One warning for every pattern rule, not one line per rule.
    assert.equal(res.warnings.length, 1, res.warnings.join('\n'));
    assert.equal(
      res.warnings[0],
      '5 deny/ask file pattern rule(s) apply in AGY only to the 5 existing file(s) they matched; files created during the run are not covered. Use --enforce client to apply them as written (provenance.claude_permissions_synced.unenforced)',
    );
    assert.ok(res.warnings[0].length <= 240, 'the run pane shows a warning of up to 240 characters whole');
    assert.deepEqual(res.unenforced.map((u) => [u.rule, u.list, u.reason, u.expanded_targets]), [
      ['Read(//**/.env)', 'deny', 'pattern', 1],
      ['Read(//**/*.pem)', 'deny', 'pattern', 2],
      ['Read(~/.ssh/id_*)', 'deny', 'pattern', 1],
      ['Read(//**/*.absent)', 'deny', 'pattern', 0],
      ['Edit(//**/README.md)', 'ask', 'pattern', 1],
    ]);
    assert.equal(res.expansion.capped, false);

    const without = loadClaudePermissions({
      cwd: ws, env: { CLAUDE_AGY_HOME: home, CLAUDE_AGY_TEST_ISOLATED: '1' }, homeDir: home, mode: 'deny-ask', platform,
    });
    assert.equal(without.deny.includes(`read_file(${target(path.join(ws, '.env'))})`), false, 'no roots, no workspace targets');
  });
});

test('refused deny and ask rules are named one by one only while there are few of them', async () => {
  await withTempDir(async (dir) => {
    const few = layout(path.join(dir, 'few'), { deny: ['Read(!a)', 'Read(!b)'] });
    const fewRes = loadClaudePermissions({
      cwd: few.ws, env: { CLAUDE_AGY_HOME: few.home, CLAUDE_AGY_TEST_ISOLATED: '1' }, homeDir: few.home, mode: 'deny-ask', platform,
    });
    assert.equal(fewRes.warnings.length, 2);
    assert.ok(fewRes.warnings.every((w) => /^Could not translate deny rule "Read\(![ab]\)": .*carve-out/.test(w)));

    const many = layout(path.join(dir, 'many'), { deny: ['Read(!a)', 'Read(!b)', 'Read(!c)', 'Read(!d)', 'Read(!e)'] });
    const manyRes = loadClaudePermissions({
      cwd: many.ws, env: { CLAUDE_AGY_HOME: many.home, CLAUDE_AGY_TEST_ISOLATED: '1' }, homeDir: many.home, mode: 'deny-ask', platform,
    });
    assert.deepEqual(manyRes.warnings, [
      '5 deny/ask rule(s) could not be translated for AGY, including Read(!a), Read(!b), Read(!c); use --enforce client to apply them (provenance.claude_permissions_synced.unenforced)',
    ]);
    assert.equal(manyRes.unenforced.length, 5);
    assert.match(manyRes.unenforced[0].reason, /carve-out/);
  });
});

test('the expansion walk is bounded, enters linked directories never and dependency trees last', async () => {
  await withTempDir(async (dir) => {
    const ws = path.join(dir, 'ws');
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(path.join(ws, 'node_modules', 'dep'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'linked.pem'), '');
    fs.writeFileSync(path.join(ws, 'node_modules', 'dep', 'dep.pem'), '');
    fs.writeFileSync(path.join(ws, 'src', 'own.pem'), '');
    fs.symlinkSync(outside, path.join(ws, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    const form = process.platform === 'win32' ? 'win32' : 'posix';
    const rules = [{ rule: 'Read(//**/*.pem)', list: /** @type {const} */ ('deny'), settingsDir: dir, source: 's' }];

    const all = expandPatternRules(rules, { roots: [ws], cwd: ws, platform: form === 'win32' ? 'win32' : 'linux' });
    assert.deepEqual(all.rules[0].targets.sort(), [
      `read_file(${target(path.join(ws, 'node_modules', 'dep', 'dep.pem'), form)})`,
      `read_file(${target(path.join(ws, 'src', 'own.pem'), form)})`,
    ].sort());

    // src/ is walked before node_modules/, so a small bound keeps the workspace's own file.
    const bounded = expandPatternRules(rules, { roots: [ws], cwd: ws, platform: form === 'win32' ? 'win32' : 'linux', limits: { maxEntries: 4 } });
    assert.equal(bounded.capped, true);
    assert.deepEqual(bounded.rules[0].targets, [`read_file(${target(path.join(ws, 'src', 'own.pem'), form)})`]);

    fs.writeFileSync(path.join(ws, 'src', 'copy (1).pem'), '');
    const parens = expandPatternRules(rules, { roots: [ws], cwd: ws, platform: form === 'win32' ? 'win32' : 'linux' });
    assert.equal(parens.rules[0].targets.some((t) => t.includes('copy')), false, 'a target cannot hold parentheses');
    fs.rmSync(path.join(ws, 'src', 'copy (1).pem'));

    const perRule = expandPatternRules(rules, { roots: [ws], cwd: ws, platform: form === 'win32' ? 'win32' : 'linux', limits: { maxTargetsPerRule: 1 } });
    assert.equal(perRule.rules[0].targets.length, 1);
    assert.equal(perRule.rules[0].truncated, true);
  });
});

test('a directory a pattern names is one target for its whole tree', async () => {
  await withTempDir(async (dir) => {
    const ws = path.join(dir, 'ws');
    fs.mkdirSync(path.join(ws, 'a', 'secrets', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'a', 'secrets', 'deep', 'x.txt'), '');
    const form = process.platform === 'win32' ? 'win32' : 'posix';
    const res = expandPatternRules(
      [{ rule: 'Read(//**/secrets/**)', list: 'deny', settingsDir: dir, source: 's' }],
      { roots: [ws], cwd: ws, platform: form === 'win32' ? 'win32' : 'linux' },
    );
    assert.deepEqual(res.rules[0].targets, [`read_file(${target(path.join(ws, 'a', 'secrets'), form)})`]);
  });
});

test('a synced run sends the expanded targets to AGY and records the unenforced rules', async () => {
  await withTempDir(async (dir) => {
    const { home, ws } = layout(dir, { deny: ['Read(//**/.env)', 'Read(!x)'] });
    const promptPath = writePromptFile(dir, 'Run with synced permissions.');
    const rec = path.join(dir, 'rec.json');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', ws, '--no-git-diff', '--read-only', '--sync-claude-permissions', 'deny-ask'],
      { env: { CLAUDE_AGY_HOME: home, FAKE_AGY_RECORD_FILE: rec } },
    );
    assert.equal(res.code, EXIT.SUCCESS, JSON.stringify(res.json));
    const recorded = JSON.parse(fs.readFileSync(rec, 'utf8'));
    const settings = JSON.parse(recorded.argv[recorded.argv.indexOf('--settings') + 1]);
    // The harness translates for Windows on every host (AGY_TEST_PLATFORM=win32).
    assert.ok(settings.permissions.deny.includes(`read_file(${target(path.join(ws, '.env'), 'win32')})`), JSON.stringify(settings.permissions.deny));
    const synced = res.json?.provenance?.claude_permissions_synced;
    assert.deepEqual(synced?.unenforced?.map((/** @type {{rule: string}} */ u) => u.rule), ['Read(//**/.env)', 'Read(!x)']);
    assert.equal(synced?.unenforced?.[0]?.expanded_targets, 1);
    assert.equal(synced?.expansion?.capped, false);
    const warnings = res.json?.warnings ?? [];
    assert.equal(warnings.filter((/** @type {string} */ w) => /file pattern rule\(s\) apply in AGY only/.test(w)).length, 1);
    assert.equal(warnings.some((/** @type {string} */ w) => /may not be enforced/.test(w)), false);
  });
});
