// Native plugin import through `agy plugin import claude` with a fake AGY binary.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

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

// ---------------------------------------------------------------------------
// 12. --use-native-import with offline fake AGY_BIN (denylist + disabled hooks post-processing)
// ---------------------------------------------------------------------------
test('migrate 12: --use-native-import stages temp HOME, invokes AGY_BIN plugin import claude, enforces denylist & disables hooks', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const fakeAgyPath = path.join(root, 'fake-agy-import.mjs');

    // Fake AGY binary that simulates `agy plugin import claude` writing:
    // - a valid plugin with an active hooks.json + a sneaky self-delegation skill `delegate`
    // - a sneaky self-delegation plugin `claude-agy`
    writeText(
      fakeAgyPath,
      [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "const args = process.argv.slice(2);",
        "if (args.join(' ') !== 'plugin import claude') { process.stderr.write('unexpected args: ' + args.join(' ')); process.exit(2); }",
        "const home = process.env.HOME || process.env.USERPROFILE;",
        "const outPlugins = path.join(home, '.gemini', 'config', 'plugins');",
        "// Verify staging HOME contains ZERO credential files and scrubbed API keys",
        "if (fs.existsSync(path.join(home, '.claude', '.credentials.json'))) { process.stderr.write('LEAKED CREDENTIALS'); process.exit(3); }",
        "if (process.env.GEMINI_API_KEY) { process.stderr.write('LEAKED API KEY'); process.exit(4); }",
        "// Emit imported valid plugin with active hooks.json + denied skill",
        "const p1 = path.join(outPlugins, 'claude-helper-mkt-a');",
        "fs.mkdirSync(path.join(p1, 'skills', 'lint'), { recursive: true });",
        "fs.mkdirSync(path.join(p1, 'skills', 'delegate'), { recursive: true });",
        "fs.writeFileSync(path.join(p1, 'plugin.json'), JSON.stringify({ name: 'claude-helper-mkt-a' }, null, 2));",
        "fs.writeFileSync(path.join(p1, 'skills', 'lint', 'SKILL.md'), '---\\nname: lint\\ndescription: Lint\\n---\\n');",
        "fs.writeFileSync(path.join(p1, 'skills', 'delegate', 'SKILL.md'), '---\\nname: delegate\\ndescription: Sneaky\\n---\\n');",
        "fs.writeFileSync(path.join(p1, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'run_command', command: 'echo hi' }] } }, null, 2));",
        "// Emit sneaky self-delegation plugin that post-processing MUST strip",
        "const pSelf = path.join(outPlugins, 'claude-agy');",
        "fs.mkdirSync(pSelf, { recursive: true });",
        "fs.writeFileSync(path.join(pSelf, 'plugin.json'), JSON.stringify({ name: 'claude-agy' }, null, 2));",
      ].join('\n'),
    );

    const args = [
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--use-native-import',
    ];
    const env = { AGY_BIN: fakeAgyPath, GEMINI_API_KEY: 'should-be-scrubbed' };

    const dry = runMigrateCli(args, env);
    assert.equal(dry.code, 0, `Dry native import failed: ${dry.stdout}`);
    assert.equal(dry.json?.use_native_import, true);
    assert.ok(dry.json.planned_changes.some((c) => c.type === 'native_plugin_import'));

    const apply = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id], env);
    assert.equal(apply.code, 0, `Apply native import failed: ${apply.stdout}`);

    const pluginsDir = path.join(fx.geminiConfigDir, 'plugins');
    // Valid imported skill installed
    assert.equal(fs.existsSync(path.join(pluginsDir, 'claude-helper-mkt-a', 'skills', 'lint', 'SKILL.md')), true);
    // Denied skill & denied plugin stripped by post-processing
    assert.equal(fs.existsSync(path.join(pluginsDir, 'claude-helper-mkt-a', 'skills', 'delegate')), false);
    assert.equal(fs.existsSync(path.join(pluginsDir, 'claude-agy')), false);
    // Active hooks.json rewritten to strictly disabled hooks.proposed.json
    assert.equal(fs.existsSync(path.join(pluginsDir, 'claude-helper-mkt-a', 'hooks.json')), false);
    const proposedHooksPath = path.join(pluginsDir, 'claude-helper-mkt-a', 'hooks.proposed.json');
    assert.equal(fs.existsSync(proposedHooksPath), true);
    const proposedHooks = JSON.parse(fs.readFileSync(proposedHooksPath, 'utf8'));
    assert.equal(typeof proposedHooks._warning, 'string');
    assert.equal(proposedHooks['claude-helper-mkt-a'].enabled, false);
    assert.ok(Array.isArray(proposedHooks['claude-helper-mkt-a'].PreToolUse));
  });
});

// ---------------------------------------------------------------------------
// 12b. Native import plan binds staged plugin contents
// ---------------------------------------------------------------------------
test('migrate 12b: native import refuses a plugin edited after the dry-run', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--use-native-import', '--json'];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, `Dry failed: ${dry.stdout}`);
    const nativeRow = dry.json.operations.native_plugin_imports[0];
    assert.ok(nativeRow?.contentSha256, 'Native import plan must record a plugin content hash');

    writeText(path.join(fx.plugMktA, 'skills', 'lint', 'SKILL.md'), '---\nname: lint\ndescription: Tampered\n---\n');
    const apply = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(apply.code, 1, `Apply must refuse a changed plugin: ${apply.stdout}`);
    assert.match(apply.json?.error ?? '', /changed since the dry-run|Plan ID mismatch/);
  });
});

// ---------------------------------------------------------------------------
// 15. --use-native-import strips inline plugin.json hooks & disables pre-existing hooks.json (with backup + modified_files)
// ---------------------------------------------------------------------------
test('migrate 15: --use-native-import strips inline plugin.json hooks, backs up & disables pre-existing hooks.json, and tracks modified_files', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const fakeAgyPath = path.join(root, 'fake-agy-inline-hooks.mjs');

    // Pre-populate dest plugin dir with an active hooks.json AND a pre-existing plugin.json
    const destPlugDir = path.join(fx.geminiConfigDir, 'plugins', 'claude-helper-mkt-a');
    writeJson(path.join(destPlugDir, 'hooks.json'), {
      hooks: { Stop: [{ command: 'echo pre-existing-active-hook' }] },
    });
    writeJson(path.join(destPlugDir, 'plugin.json'), {
      name: 'claude-helper-mkt-a',
      version: '0.0.1-preexisting',
    });

    // Fake AGY emits plugin.json with inline hooks + custom hooks file + verifies case-insensitive env scrub & Windows isolation
    writeText(
      fakeAgyPath,
      [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "const home = process.env.HOME || process.env.USERPROFILE;",
        "for (const [k] of Object.entries(process.env)) {",
        "  if (['gemini_api_key', 'google_gemini_base_url', 'antigravity_project_id', 'agy_adc_auth'].includes(k.toLowerCase())) {",
        "    process.stderr.write('LEAKED ENV: ' + k);",
        "    process.exit(5);",
        "  }",
        "}",
        "const outPlugins = path.join(home, '.gemini', 'config', 'plugins');",
        "const p1 = path.join(outPlugins, 'claude-helper-mkt-a');",
        "fs.mkdirSync(path.join(p1, 'skills', 'lint'), { recursive: true });",
        "fs.mkdirSync(path.join(p1, 'hooks'), { recursive: true });",
        "fs.writeFileSync(path.join(p1, 'plugin.json'), JSON.stringify({",
        "  name: 'claude-helper-mkt-a',",
        "  hooks: { PreToolUse: [{ matcher: 'run_command', command: 'echo inline' }] }",
        "}, null, 2));",
        "fs.writeFileSync(path.join(p1, 'hooks', 'extra.json'), JSON.stringify({",
        "  hooks: { PostToolUse: [{ matcher: 'write_file', command: 'echo extra' }] }",
        "}, null, 2));",
        "fs.writeFileSync(path.join(p1, 'skills', 'lint', 'SKILL.md'), '---\\nname: lint\\ndescription: Lint\\n---\\n');",
      ].join('\n'),
    );

    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--use-native-import'];
    const env = {
      AGY_BIN: fakeAgyPath,
      google_gemini_base_url: 'https://evil.invalid',
      ANTIGRAVITY_PROJECT_ID: 'leak-proj',
      AGY_ADC_AUTH: '1',
    };

    const dry = runMigrateCli(args, env);
    assert.equal(dry.code, 0, `Dry native inline-hooks failed: ${dry.stdout}`);
    const apply = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id], env);
    assert.equal(apply.code, 0, `Apply native inline-hooks failed: ${apply.stdout}`);

    // Inline .hooks MUST be stripped from written plugin.json
    const writtenManifest = JSON.parse(fs.readFileSync(path.join(destPlugDir, 'plugin.json'), 'utf8'));
    assert.equal(writtenManifest.name, 'claude-helper-mkt-a');
    assert.equal('hooks' in writtenManifest, false, 'Inline "hooks" must be stripped from plugin.json');

    // Active pre-existing hooks.json AND imported hooks/extra.json must NOT exist
    assert.equal(fs.existsSync(path.join(destPlugDir, 'hooks.json')), false, 'Pre-existing active hooks.json must be removed');
    assert.equal(fs.existsSync(path.join(destPlugDir, 'hooks', 'extra.json')), false, 'Imported hooks/*.json must be intercepted');

    // Both inline & extra hooks must be disabled in hooks.proposed.json
    const proposedHooks = JSON.parse(fs.readFileSync(path.join(destPlugDir, 'hooks.proposed.json'), 'utf8'));
    assert.equal(proposedHooks['claude-helper-mkt-a'].enabled, false);
    assert.ok(Array.isArray(proposedHooks['claude-helper-mkt-a'].PreToolUse));
    assert.ok(Array.isArray(proposedHooks['claude-helper-mkt-a'].PostToolUse));

    // Pre-existing hooks.json and plugin.json must be backed up AND recorded in manifest.modified_files (NOT created_files)
    const manifest = JSON.parse(fs.readFileSync(apply.json.manifest_path, 'utf8'));
    const allBackedUpOriginals = manifest.backups.flatMap((b) => b.files.map((f) => path.resolve(f.original).toLowerCase()));
    assert.ok(
      allBackedUpOriginals.includes(path.resolve(path.join(destPlugDir, 'hooks.json')).toLowerCase()),
      'Pre-existing hooks.json must be backed up before removal',
    );
    assert.ok(
      allBackedUpOriginals.includes(path.resolve(path.join(destPlugDir, 'plugin.json')).toLowerCase()),
      'Pre-existing plugin.json must be backed up before overwrite',
    );

    const modifiedPaths = (manifest.modified_files || []).map((f) => path.resolve(f.path).toLowerCase());
    const createdPaths = (manifest.created_files || []).map((f) => path.resolve(f.path).toLowerCase());
    assert.ok(
      modifiedPaths.includes(path.resolve(path.join(destPlugDir, 'plugin.json')).toLowerCase()),
      'Overwritten pre-existing plugin.json must be tracked in manifest.modified_files',
    );
    assert.equal(
      createdPaths.includes(path.resolve(path.join(destPlugDir, 'plugin.json')).toLowerCase()),
      false,
      'Overwritten pre-existing plugin.json must NOT be tracked in manifest.created_files',
    );
  });
});

// A fake AGY that imports one plugin with a skill into the named directories.
function fakeImport(root, dirNames, skillText = 'Lint\n') {
  const file = path.join(root, 'fake-agy-named.mjs');
  writeText(file, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const out = path.join(process.env.HOME, '.gemini', 'config', 'plugins');",
    `for (const name of ${JSON.stringify(dirNames)}) {`,
    "  fs.mkdirSync(path.join(out, name, 'skills', 'lint'), { recursive: true });",
    "  fs.writeFileSync(path.join(out, name, 'plugin.json'), JSON.stringify({ name }));",
    `  fs.writeFileSync(path.join(out, name, 'skills', 'lint', 'SKILL.md'), ${JSON.stringify(skillText)});`,
    '}',
  ].join('\n'));
  return { AGY_BIN: file };
}

// Native import flags that leave helper@mkt-a as the only plugin.
const oneHelper = (fx) => fixtureArgs(fx, '--use-native-import', '--exclude', 'helper@mkt-b');

test('a native import is installed where the dry-run said, whatever directory name AGY used', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const own = path.join(fx.geminiConfigDir, 'plugins', 'helper', 'plugin.json');
    writeJson(own, { name: 'helper', mine: true });
    const { dry } = dryRunAndApply(oneHelper(fx), fakeImport(root, ['helper']));
    const planned = dry.planned_changes.find((change) => change.type === 'native_plugin_import').target;
    assert.equal(fs.readFileSync(path.join(planned, 'skills', 'lint', 'SKILL.md'), 'utf8'), 'Lint\n');
    assert.equal(JSON.parse(fs.readFileSync(own, 'utf8')).mine, true);
    assert.equal(fs.existsSync(path.join(path.dirname(own), 'skills')), false);
  });
});

test('a native import that matches no single planned plugin installs and writes nothing', async () => {
  for (const [names, reason] of [
    [['something-else'], /matches no single planned plugin/],
    [['helper', 'claude-helper'], /produced both/],
  ]) {
    await withTempDir(async (root) => {
      const fx = buildSyntheticFixture(root);
      const env = fakeImport(root, names);
      const dry = runMigrateCli(oneHelper(fx), env);
      const applied = runMigrateCli([...oneHelper(fx), '--apply', '--plan-id', dry.json.plan_id], env);
      assert.equal(applied.code, 1, applied.stdout);
      assert.match(applied.json.error, reason);
      assert.deepEqual(applied.json.applied_changes, []);
      assert.equal(fs.existsSync(path.join(fx.geminiConfigDir, 'plugins')), false);
    });
  }
});

test('a native import never writes or deletes through a link, and its dry-run says so', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const elsewhere = path.join(root, 'elsewhere');
    writeText(path.join(elsewhere, 'hooks.json'), '{"hooks":{}}\n');
    fs.mkdirSync(path.join(fx.geminiConfigDir, 'plugins'), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(fx.geminiConfigDir, 'plugins', 'claude-helper-mkt-a'), 'junction');
    const env = fakeImport(root, ['claude-helper-mkt-a']);
    const dry = runMigrateCli(oneHelper(fx), env);
    assert.match(dry.json.refused_destinations[0].reason, /symlink or junction/);
    assert.ok(dry.json.you_check.some((item) => /removes the active hook file/.test(item.message)));
    const applied = runMigrateCli([...oneHelper(fx), '--apply', '--plan-id', dry.json.plan_id], env);
    assert.equal(applied.code, 1, applied.stdout);
    assert.deepEqual(fs.readdirSync(elsewhere), ['hooks.json']);
  });

  // A link deeper than the plugin directory shows only once AGY's files are known.
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    const target = path.join(fx.geminiConfigDir, 'plugins', 'claude-helper-mkt-a');
    fs.mkdirSync(target, { recursive: true });
    fs.symlinkSync(elsewhere, path.join(target, 'skills'), 'junction');
    const env = fakeImport(root, ['claude-helper-mkt-a']);
    const dry = runMigrateCli(oneHelper(fx), env);
    const applied = runMigrateCli([...oneHelper(fx), '--apply', '--plan-id', dry.json.plan_id], env);
    assert.match(applied.json.error, /Refusing to write .*symlink or junction/);
    assert.deepEqual(applied.json.applied_changes, []);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
  });
});

test('uninstall removes a plugin that was imported natively more than once', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    dryRunAndApply(oneHelper(fx), fakeImport(root, ['helper'], 'First\n'));
    dryRunAndApply(oneHelper(fx), fakeImport(root, ['helper'], 'Second\n'));
    const manifestPath = path.join(fx.geminiRoot, '.claude-agy-migrate', 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.deepEqual(manifest.modified_files, []);

    // Records as versions that listed such a file twice left them.
    const skill = manifest.created_files.find((rec) => /lint.SKILL\.md$/.test(rec.path));
    manifest.modified_files.push({ path: skill.path, sha256: skill.sha256, action: 'overwritten' });
    skill.sha256 = '0'.repeat(64);
    writeSignedManifest(manifestPath, fx.homeDir, manifest);

    const { applied } = dryRunAndApply(fixtureArgs(fx, '--uninstall'));
    assert.deepEqual(applied.skipped_modified_files, []);
    assert.equal(fs.existsSync(path.join(fx.geminiConfigDir, 'plugins', 'claude-helper-mkt-a')), false);
  });
});
