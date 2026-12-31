// Applying a migration, then uninstalling it or restoring a backup.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { loadManifest, saveManifest } from '../scripts/lib/migrate/manifest.mjs';
import {
  buildSyntheticFixture,
  runMigrateCli,
  walkFiles,
  withTempDir,
  writeJson,
  writeText,
} from './helpers/migrate-fixtures.mjs';

// ---------------------------------------------------------------------------
// 3. Full --apply --plan-id --include-repos, re-run backups, and surgical --uninstall
// ---------------------------------------------------------------------------
test('migrate 3: full --apply, asset transformations, isolated backups on re-run, and surgical --uninstall', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const baseArgs = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--include-repos'];

    // Dry-run to obtain plan_id
    const dry = runMigrateCli(baseArgs);
    assert.equal(dry.code, 0);
    const planId = dry.json.plan_id;

    // Apply with valid plan_id
    const applied = runMigrateCli([...baseArgs, '--apply', '--plan-id', planId]);
    assert.equal(applied.code, 0, `Apply failed: ${applied.stdout} ${applied.stderr}`);
    assert.equal(applied.json?.ok, true);
    assert.equal(applied.json?.mode, 'apply');
    assert.equal(applied.json?.plan_id, planId);

    // --- 3a. Default mode copies skills into documented AGY directories (skills.json is opt-in) ---
    const skillsJson = JSON.parse(fs.readFileSync(path.join(fx.geminiConfigDir, 'skills.json'), 'utf8'));
    assert.deepEqual(
      skillsJson.entries,
      [{ path: '/foreign/custom/skills', exclude: [] }],
      'Default mode must leave the foreign skills.json entry alone and register nothing else',
    );
    const userPlugin = path.join(fx.geminiConfigDir, 'plugins', 'claude-user');
    assert.equal(
      fs.existsSync(path.join(userPlugin, 'skills', 'good-skill', 'SKILL.md')),
      true,
      'Standalone ~/.claude/skills must be copied into claude-user/skills/',
    );
    assert.equal(
      fs.existsSync(path.join(userPlugin, 'skills', 'claude-agy', 'SKILL.md')),
      false,
      'Self-delegation standalone skill must not be copied',
    );
    assert.ok(
      (applied.json?.compatibility_warnings ?? []).some((w) => w.category === 'skill_frontmatter' && /allowed-tools/.test(w.message)),
      'Expected Claude-only frontmatter warning for standalone skill',
    );
    assert.ok(
      (applied.json?.skipped_denied ?? []).some((s) => s.category === 'standalone_skill' && s.name === 'claude-agy'),
      'Expected self-delegation standalone skill to be in skipped_denied',
    );

    // --- 3b. User ~/.claude/CLAUDE.md -> claude-user rule + 24 KB warning (BOM safe) ---
    const userRulePath = path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'rules', 'claude-user-memory.md');
    assert.equal(fs.existsSync(userRulePath), true);
    const userRule = fs.readFileSync(userRulePath, 'utf8');
    assert.match(userRule, /trigger:\s*always_on/);
    assert.match(userRule, /@\[Claude Code user memory\]\(~\/\.claude\/CLAUDE\.md\)/);
    assert.ok(
      (applied.json?.compatibility_warnings ?? []).some((w) => w.category === 'claude_md_size' && /24000-byte/.test(w.message)),
      'Expected >24 KB CLAUDE.md size warning',
    );

    // --- 3c. Project CLAUDE.md & .claude/CLAUDE.md -> AGENTS.md (zero symlinks) + circular guard ---
    const agentsMdPath = path.join(fx.repoNormal, 'AGENTS.md');
    assert.equal(fs.lstatSync(agentsMdPath).isSymbolicLink(), false, 'AGENTS.md must never be a symlink');
    const agentsMd = fs.readFileSync(agentsMdPath, 'utf8');
    assert.ok(agentsMd.includes('Keep this line.'), 'Pre-existing foreign AGENTS.md content must be preserved');
    assert.ok(agentsMd.includes('@[CLAUDE.md](CLAUDE.md)'));
    assert.ok(agentsMd.includes('@[.claude/CLAUDE.md](.claude/CLAUDE.md)'));
    assert.equal(fs.existsSync(path.join(fx.repoCircular, 'AGENTS.md')), false, 'Circular @AGENTS.md repo must be skipped');
    assert.ok(
      (applied.json?.compatibility_warnings ?? []).some((w) => w.category === 'circular_include'),
      'Expected circular_include warning',
    );

    // --- 3d. MCP: stdio + Streamable HTTP -> serverUrl; reject sse & ${CLAUDE_*}; secret warning; preserve existing AGY ---
    const userMcp = JSON.parse(
      fs.readFileSync(path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'mcp_config.json'), 'utf8'),
    );
    assert.deepEqual(Object.keys(userMcp.mcpServers).sort(), ['http-srv', 'stdio-srv']);
    if (process.platform === 'win32') {
      const wrapped = userMcp.mcpServers['stdio-srv'];
      assert.equal(wrapped.command, process.execPath);
      assert.ok(wrapped.args[0].endsWith('mcp-hidden.mjs'));
      assert.equal(wrapped.args[1], 'node');
      assert.equal(wrapped.args[2], 'mcp.js');
      assert.ok(fs.existsSync(path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'mcp-hidden.mjs')));
    } else {
      assert.equal(userMcp.mcpServers['stdio-srv'].command, 'node');
    }
    assert.equal(userMcp.mcpServers['http-srv'].serverUrl, 'https://mcp.example.com/v1');
    assert.equal(userMcp.mcpServers['legacy-sse'], undefined);
    assert.equal(userMcp.mcpServers['claude-var-srv'], undefined);
    assert.equal(userMcp.mcpServers['existing-agy-srv'], undefined);
    // Existing ~/.gemini/config/mcp_config.json must remain untouched
    const agyMcp = JSON.parse(fs.readFileSync(path.join(fx.geminiConfigDir, 'mcp_config.json'), 'utf8'));
    assert.deepEqual(agyMcp.mcpServers['existing-agy-srv'], { command: 'agy-native-tool', args: ['--keep-me'] });
    // Warnings & you_check (never print secret value!)
    assert.ok((applied.json?.compatibility_warnings ?? []).some((w) => /legacy SSE/i.test(w.message)));
    assert.ok((applied.json?.compatibility_warnings ?? []).some((w) => /\$\{CLAUDE_CONFIG_DIR\}/.test(w.message)));
    assert.ok((applied.json?.you_check ?? []).some((y) => y.category === 'mcp_secrets' && /GITHUB_TOKEN/.test(y.message)));
    assert.equal(applied.stdout.includes('ghp_supersecretvalue12345'), false, 'Secret env value must NEVER be printed');
    assert.equal(applied.stdout.includes('NEVER_READ_THIS_TOKEN'), false, 'Credentials file must NEVER be read');

    // --- 3e. Plugins (default): skills copied into plugins/claude-<slug>/skills/, adapters for commands/MCP/hooks ---
    const pluginsDir = path.join(fx.geminiConfigDir, 'plugins');
    const pluginDirs = fs.readdirSync(pluginsDir).sort();
    assert.deepEqual(pluginDirs, ['claude-helper-mkt-a', 'claude-helper-mkt-b', 'claude-user']);

    assert.equal(
      fs.existsSync(path.join(pluginsDir, 'claude-helper-mkt-a', 'skills', 'lint', 'SKILL.md')),
      true,
      'Plugin skills must be copied under plugins/claude-helper-mkt-a/skills/',
    );
    assert.equal(
      fs.existsSync(path.join(pluginsDir, 'claude-helper-mkt-a', 'skills', 'check', 'SKILL.md')),
      true,
      'Plugin commands still emit converted SKILL.md adapter in plugins/claude-helper-mkt-a/',
    );
    assert.equal(
      fs.existsSync(path.join(pluginsDir, 'claude-helper-mkt-b', 'skills', 'format', 'SKILL.md')),
      true,
      'A skills-only plugin must have its skills copied into plugins/claude-helper-mkt-b/',
    );

    // Plugin MCP rewrites ${CLAUDE_PLUGIN_ROOT} -> ${PLUGIN_ROOT}
    const plugAMcp = JSON.parse(
      fs.readFileSync(path.join(pluginsDir, 'claude-helper-mkt-a', 'mcp_config.json'), 'utf8'),
    );
    assert.deepEqual(plugAMcp.mcpServers['helper-a-mcp'].args, ['${PLUGIN_ROOT}/server.js']);
    assert.equal(
      fs.existsSync(path.join(pluginsDir, 'claude-helper-mkt-a', 'server.js')),
      true,
      'The bundled entry point referenced by ${PLUGIN_ROOT} must be copied',
    );

    // Plugin hooks strictly disabled (hooks.proposed.json, never active hooks.json)
    const plugAHooksProposed = path.join(pluginsDir, 'claude-helper-mkt-a', 'hooks.proposed.json');
    assert.equal(fs.existsSync(plugAHooksProposed), true);
    assert.equal(fs.existsSync(path.join(pluginsDir, 'claude-helper-mkt-a', 'hooks.json')), false);
    const plugAHooks = JSON.parse(fs.readFileSync(plugAHooksProposed, 'utf8'));
    const plugAHookDef = plugAHooks['claude-helper-mkt-a'];
    assert.equal(plugAHookDef.enabled, false);
    assert.equal(plugAHookDef.PreToolUse[0].matcher, 'run_command');
    assert.match(plugAHookDef.PreToolUse[0].hooks[0].command, /hook-bridge\.mjs --config \.\/hook-bridge\.json --id hook-1/);
    const plugABridge = JSON.parse(fs.readFileSync(path.join(pluginsDir, 'claude-helper-mkt-a', 'hook-bridge.json'), 'utf8'));
    assert.equal(plugABridge.hooks['hook-1'].event, 'PreToolUse');
    assert.equal(plugABridge.hooks['hook-1'].command, 'echo check');

    assert.ok((applied.json?.stays_behind ?? []).some((s) => s.category === 'disabled_plugin' && s.name === 'disabled-plug@mkt-a'));
    assert.ok((applied.json?.skipped_denied ?? []).some((s) => s.category === 'claude_plugin' && s.name === 'claude-agy@mkt-a'));
    assert.ok((applied.json?.skipped_denied ?? []).some((s) => s.category === 'claude_plugin' && s.name === 'agy-staff@mkt-a'));

    // --- 3f. Merged user settings hooks (disabled) + permissions allow & deny -> MIGRATION_NOTES.md ---
    const userHooksPath = path.join(pluginsDir, 'claude-user', 'hooks.proposed.json');
    assert.equal(fs.existsSync(userHooksPath), true);
    assert.equal(fs.existsSync(path.join(pluginsDir, 'claude-user', 'hooks.json')), false);
    const userHooks = JSON.parse(fs.readFileSync(userHooksPath, 'utf8'));
    assert.equal(userHooks['claude-user'].enabled, false);
    assert.equal(userHooks['claude-user'].PreToolUse[0].matcher, 'run_command');
    assert.match(userHooks['claude-user'].PreInvocation[0].command, /hook-bridge\.mjs/);
    const userBridge = JSON.parse(fs.readFileSync(path.join(pluginsDir, 'claude-user', 'hook-bridge.json'), 'utf8'));
    assert.ok(Object.values(userBridge.hooks).some((entry) => entry.event === 'UserPromptSubmit' && entry.command === 'echo submit'));
    const userUnmappedHooksPath = path.join(pluginsDir, 'claude-user', 'hooks.unmapped.proposed.json');
    assert.equal(fs.existsSync(userUnmappedHooksPath), true);
    const userUnmappedHooks = JSON.parse(fs.readFileSync(userUnmappedHooksPath, 'utf8'));
    assert.equal(userUnmappedHooks['claude-user'].enabled, false);
    assert.equal(userUnmappedHooks['claude-user'].Notification.length, 1);

    const notesPath = path.join(pluginsDir, 'claude-user', 'MIGRATION_NOTES.md');
    assert.equal(fs.existsSync(notesPath), true);
    const notesText = fs.readFileSync(notesPath, 'utf8');
    assert.match(notesText, /agy v1\.5\.8\+/i);
    assert.ok(notesText.includes('Bash(git status:*)'));
    assert.ok(notesText.includes('Write(docs/**)'));
    assert.ok(notesText.includes('Bash(rm -rf:*)'));
    assert.ok(notesText.includes('Read(.env)'));

    // --- 3g. stays_behind counts sessions & detects credentials/private memory/agents without copying memory into repo ---
    const stays = applied.json?.stays_behind ?? [];
    assert.equal(stays.find((s) => s.category === 'session_histories')?.count, 2);
    assert.equal(stays.find((s) => s.category === 'credentials')?.count, 1);
    assert.equal(stays.find((s) => s.category === 'private_auto_memory')?.count, 1);
    assert.equal(stays.find((s) => s.category === 'custom_agents')?.count, 1);
    assert.deepEqual(stays.find((s) => s.category === 'claude_settings')?.keys, ['effortLevel', 'env', 'model']);
    assert.equal(
      fs.existsSync(path.join(fx.repoNormal, '.agents', 'rules')),
      false,
      'Private auto-memory must never be copied into <repo>/.agents/rules/',
    );

    // --- 3h. Re-run creates backups STRICTLY OUTSIDE plugins/ (zero .bak-* inside plugins/) ---
    const settingsPath = path.join(fx.claudeDir, 'settings.json');
    const updatedSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    updatedSettings.permissions.allow.push('Grep(TODO)');
    writeJson(settingsPath, updatedSettings);

    const dry2 = runMigrateCli(baseArgs);
    assert.equal(dry2.code, 0);
    assert.notEqual(dry2.json.plan_id, planId);
    const apply2 = runMigrateCli([...baseArgs, '--apply', '--plan-id', dry2.json.plan_id]);
    assert.equal(apply2.code, 0);
    assert.ok(apply2.json?.backup_dir, 'Re-run updating existing files must create a backup snapshot');

    const backupDirPosix = path.resolve(apply2.json.backup_dir).replace(/\\/g, '/').toLowerCase();
    const pluginsDirPosix = path.resolve(pluginsDir).replace(/\\/g, '/').toLowerCase();
    assert.equal(
      backupDirPosix.startsWith(`${pluginsDirPosix}/`) || backupDirPosix === pluginsDirPosix,
      false,
      `Backup dir (${apply2.json.backup_dir}) must live strictly OUTSIDE plugins/`,
    );
    const allPluginFiles = walkFiles(pluginsDir);
    assert.equal(
      allPluginFiles.some((f) => /\.bak/i.test(path.basename(f))),
      false,
      'Zero .bak-* files may exist inside plugins/',
    );

    // --- 3i. Surgical --uninstall --apply removes migrator-owned entries while preserving foreign entries & user edits ---
    // Simulate a user editing MIGRATION_NOTES.md after migration
    fs.appendFileSync(notesPath, '\n<!-- user manual review note -->\n', 'utf8');

    const uninstallDry = runMigrateCli(['--uninstall', '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir]);
    assert.equal(uninstallDry.code, 0);
    assert.equal(uninstallDry.json?.mode, 'uninstall-dry-run');
    assert.equal(uninstallDry.json?.skipped_modified_files?.length, 1);

    // Wrong plan-id must fail
    const badUninstall = runMigrateCli([
      '--uninstall', '--apply', '--plan-id', '00000000',
      '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir,
    ]);
    assert.equal(badUninstall.code, 1);

    const uninstallApply = runMigrateCli([
      '--uninstall', '--apply', '--plan-id', uninstallDry.json.plan_id,
      '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir,
    ]);
    assert.equal(uninstallApply.code, 0, `Uninstall failed: ${uninstallApply.stdout}`);
    assert.equal(uninstallApply.json?.ok, true);

    // Foreign skills.json entry preserved, migrator entry removed
    const postSkills = JSON.parse(fs.readFileSync(path.join(fx.geminiConfigDir, 'skills.json'), 'utf8'));
    assert.deepEqual(postSkills.entries, [{ path: '/foreign/custom/skills', exclude: [] }]);

    // Foreign AGENTS.md lines preserved, migrator lines removed
    const postAgents = fs.readFileSync(agentsMdPath, 'utf8');
    assert.ok(postAgents.includes('Keep this line.'));
    assert.equal(postAgents.includes('@[CLAUDE.md](CLAUDE.md)'), false);
    assert.equal(postAgents.includes('@[.claude/CLAUDE.md](.claude/CLAUDE.md)'), false);

    // User-edited MIGRATION_NOTES.md preserved; unmodified plugin files & dirs removed
    assert.equal(fs.existsSync(notesPath), true, 'User-edited file must be preserved during uninstall');
    assert.match(fs.readFileSync(notesPath, 'utf8'), /user manual review note/);
    assert.equal(fs.existsSync(userRulePath), false, 'Unmodified migrator file must be removed');
    assert.equal(fs.existsSync(path.join(pluginsDir, 'claude-helper-mkt-a')), false, 'Empty plugin dir must be removed');
    assert.equal(fs.existsSync(path.join(pluginsDir, 'claude-helper-mkt-b')), false, 'Empty plugin dir must be removed');
  });
});

// ---------------------------------------------------------------------------
// 6. Invalid JSON during --uninstall preserves manifest.json & skipped entry
// ---------------------------------------------------------------------------
test('migrate 6: invalid JSON in skills.json during --uninstall preserves manifest.json and skipped modified_json_entries', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const baseArgs = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];

    const dry = runMigrateCli(baseArgs);
    assert.equal(dry.code, 0);
    const apply = runMigrateCli([...baseArgs, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(apply.code, 0);

    // Seed a legacy skills.json record and corrupt skills.json before uninstall
    const skillsJsonPath = path.join(fx.geminiConfigDir, 'skills.json');
    const paths = {
      homeDir: fx.homeDir,
      stateDir: path.join(fx.geminiRoot, '.claude-agy-migrate'),
      geminiConfigDir: fx.geminiConfigDir,
      manifestKeyPath: path.join(fx.homeDir, '.local', 'state', 'claude-agy', 'migrate', 'manifest.key'),
      manifestPath: apply.json.manifest_path,
    };
    const seeded = loadManifest(paths);
    seeded.modified_json_entries.push({
      file: skillsJsonPath,
      path_key: 'entries',
      entry: { path: path.join(fx.claudeDir, 'skills').replace(/\\/g, '/'), exclude: [] },
      created_file: false,
    });
    saveManifest(paths.manifestPath, seeded);
    writeText(skillsJsonPath, '{corrupted json');

    const unDry = runMigrateCli(['--uninstall', ...baseArgs]);
    assert.equal(unDry.code, 0);
    assert.equal(unDry.json?.skipped_json_files?.length, 1);
    assert.ok(
      (unDry.json?.compatibility_warnings ?? []).some((w) => w.category === 'uninstall_json'),
      `Expected uninstall_json warning, got: ${JSON.stringify(unDry.json?.compatibility_warnings)}`,
    );

    const unApply = runMigrateCli(['--uninstall', '--apply', '--plan-id', unDry.json.plan_id, ...baseArgs]);
    assert.equal(unApply.code, 0, `Uninstall apply failed: ${unApply.stdout}`);

    // manifest.json must be preserved with the skipped skills.json entries intact
    const manifestPath = unApply.json.manifest_path;
    assert.equal(fs.existsSync(manifestPath), true, 'manifest.json must be preserved when JSON rollback is skipped');
    const savedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.ok(savedManifest.modified_json_entries.length >= 1);
    for (const entry of savedManifest.modified_json_entries) {
      assert.equal(
        path.resolve(entry.file).toLowerCase(),
        path.resolve(skillsJsonPath).toLowerCase(),
      );
    }
  });
});

// ---------------------------------------------------------------------------
// 16. Legacy multi-entry brand-new skills.json deleted cleanly on --uninstall --apply
// ---------------------------------------------------------------------------
test('migrate 16: legacy multi-entry brand-new skills.json is cleanly deleted on --uninstall --apply', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const skillsJsonPath = path.join(fx.geminiConfigDir, 'skills.json');
    fs.unlinkSync(skillsJsonPath);

    const baseArgs = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];
    const dry = runMigrateCli(baseArgs);
    assert.equal(dry.code, 0, `Dry failed: ${dry.stdout}`);
    const apply = runMigrateCli([...baseArgs, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(apply.code, 0, `Apply failed: ${apply.stdout}`);

    const entries = [
      { path: '/legacy/a/skills', exclude: [] },
      { path: '/legacy/b/skills', exclude: [] },
      { path: '/legacy/c/skills', exclude: [] },
    ];
    writeJson(skillsJsonPath, { entries });
    const paths = {
      homeDir: fx.homeDir,
      stateDir: path.join(fx.geminiRoot, '.claude-agy-migrate'),
      geminiConfigDir: fx.geminiConfigDir,
      manifestKeyPath: path.join(fx.homeDir, '.local', 'state', 'claude-agy', 'migrate', 'manifest.key'),
      manifestPath: apply.json.manifest_path,
    };
    const seeded = loadManifest(paths);
    for (const entry of entries) {
      seeded.modified_json_entries.push({ file: skillsJsonPath, path_key: 'entries', entry, created_file: true });
    }
    saveManifest(paths.manifestPath, seeded);

    // Surgical --uninstall --apply must delete the now-empty skills.json completely!
    const unDry = runMigrateCli(['--uninstall', ...baseArgs]);
    assert.equal(unDry.code, 0, `Uninstall dry failed: ${unDry.stdout}`);
    const unApply = runMigrateCli(['--uninstall', '--apply', '--plan-id', unDry.json.plan_id, ...baseArgs]);
    assert.equal(unApply.code, 0, `Uninstall apply failed: ${unApply.stdout}`);

    assert.equal(fs.existsSync(skillsJsonPath), false, 'Brand-new multi-entry skills.json must be cleanly deleted on uninstall');
  });
});

// ---------------------------------------------------------------------------
// 16b. A pre-existing user file at a migration target is modified, never deleted
// ---------------------------------------------------------------------------
test('migrate 16b: uninstall preserves a user file that migration overwrote', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const userTarget = path.join(
      fx.geminiConfigDir,
      'plugins',
      'claude-user',
      'skills',
      'good-skill',
      'SKILL.md',
    );
    writeText(userTarget, '---\nname: good-skill\ndescription: User-owned original\n---\nKeep me.\n');

    const baseArgs = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];
    const dry = runMigrateCli(baseArgs);
    assert.equal(dry.code, 0, `Dry failed: ${dry.stdout}`);
    const apply = runMigrateCli([...baseArgs, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(apply.code, 0, `Apply failed: ${apply.stdout}`);

    const manifest = JSON.parse(fs.readFileSync(apply.json.manifest_path, 'utf8'));
    assert.ok(
      manifest.modified_files.some(
        (rec) => path.resolve(rec.path).toLowerCase() === path.resolve(userTarget).toLowerCase(),
      ),
      'An overwritten pre-existing target must be recorded as modified, not created',
    );
    assert.equal(
      manifest.created_files.some(
        (rec) => path.resolve(rec.path).toLowerCase() === path.resolve(userTarget).toLowerCase(),
      ),
      false,
    );

    const unDry = runMigrateCli(['--uninstall', ...baseArgs]);
    assert.equal(unDry.code, 0, `Uninstall dry failed: ${unDry.stdout}`);
    assert.ok(
      (unDry.json?.planned_changes || []).some(
        (c) => c.type === 'restore_file'
          && path.resolve(c.target).toLowerCase() === path.resolve(userTarget).toLowerCase(),
      ),
      'Uninstall dry-run must preview restoring overwritten files',
    );
    const unApply = runMigrateCli(['--uninstall', '--apply', '--plan-id', unDry.json.plan_id, ...baseArgs]);
    assert.equal(unApply.code, 0, `Uninstall apply failed: ${unApply.stdout}`);
    assert.equal(fs.existsSync(userTarget), true, 'Uninstall must not delete a file the user already owned');
    assert.match(fs.readFileSync(userTarget, 'utf8'), /Keep me\./, 'Uninstall must restore the original content from the backup');
  });
});

test('migrate 22: --status and --restore round-trip a backup', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];
    const agentsMd = path.join(fx.repoNormal, 'AGENTS.md');
    const originalAgentsMd = fs.readFileSync(agentsMd, 'utf8');
    if (process.platform !== 'win32') fs.chmodSync(agentsMd, 0o600);

    const dry = runMigrateCli([...args, '--include-repos', '--project', fx.repoNormal]);
    assert.equal(dry.code, 0, dry.stdout);
    const applied = runMigrateCli([...args, '--include-repos', '--project', fx.repoNormal, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);
    if (process.platform !== 'win32') fs.chmodSync(agentsMd, 0o644);

    const status = runMigrateCli([...args, '--status']);
    assert.equal(status.code, 0, status.stdout);
    assert.equal(status.json?.mode, 'status');
    assert.equal(status.json?.manifest?.apply_state, 'complete');
    assert.ok((status.json?.backups || []).length >= 1);
    const backupId = status.json.backups[0].id;

    const restoreDry = runMigrateCli([...args, '--restore', backupId]);
    assert.equal(restoreDry.code, 0, restoreDry.stdout);
    assert.equal(restoreDry.json?.mode, 'restore-dry-run');
    const restorePlanId = restoreDry.json.plan_id;
    assert.ok((restoreDry.json?.planned_changes || []).some((c) => path.basename(c.target) === 'AGENTS.md'));

    // A target edited between the dry run and the apply must abort the restore.
    const editedAfterPlan = `${fs.readFileSync(agentsMd, 'utf8')}\nEdited after the restore plan.\n`;
    fs.writeFileSync(agentsMd, editedAfterPlan, 'utf8');
    const staleRestore = runMigrateCli([...args, '--restore', backupId, '--apply', '--plan-id', restorePlanId]);
    assert.equal(staleRestore.code, 1, staleRestore.stdout);
    assert.match(staleRestore.json?.error ?? '', /Plan ID mismatch|target changed since the plan was built/);
    assert.equal(fs.readFileSync(agentsMd, 'utf8'), editedAfterPlan);

    // Re-plan against the edited file and confirm the round trip.
    const replanned = runMigrateCli([...args, '--restore', backupId]);
    assert.equal(replanned.code, 0, replanned.stdout);
    const restoreApplied = runMigrateCli([...args, '--restore', backupId, '--apply', '--plan-id', replanned.json.plan_id]);
    assert.equal(restoreApplied.code, 0, restoreApplied.stdout);
    assert.equal(restoreApplied.json?.mode, 'restore-apply');
    assert.equal(fs.readFileSync(agentsMd, 'utf8'), originalAgentsMd);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(agentsMd).mode & 0o777, 0o600, 'restore must keep the file owner-only');
    }

    const missing = runMigrateCli([...args, '--restore', 'no-such-backup']);
    assert.equal(missing.code, 1);
    assert.match(missing.json?.error ?? '', /was not found/);
  });
});

test('migrate 22b: restore refuses a destination whose recorded root was replaced by a symlink', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];

    const dry = runMigrateCli([...args, '--include-repos', '--project', fx.repoNormal]);
    assert.equal(dry.code, 0, dry.stdout);
    const applied = runMigrateCli([...args, '--include-repos', '--project', fx.repoNormal, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);

    const status = runMigrateCli([...args, '--status']);
    const backupId = status.json.backups[0].id;

    const outside = path.join(root, 'outside');
    const sentinel = path.join(outside, 'AGENTS.md');
    writeText(sentinel, 'outside sentinel\n');
    const movedRepo = `${fx.repoNormal}-moved`;
    fs.renameSync(fx.repoNormal, movedRepo);
    fs.symlinkSync(outside, fx.repoNormal, process.platform === 'win32' ? 'junction' : 'dir');

    const restoreDry = runMigrateCli([...args, '--restore', backupId]);
    assert.equal(restoreDry.code, 0, restoreDry.stdout);
    const planned = (restoreDry.json?.planned_changes || []).find((c) => path.basename(c.target) === 'AGENTS.md');
    assert.equal(planned?.type, 'skip_restore', 'a swapped recorded root must not produce a restorable file');

    const restoreApplied = runMigrateCli([...args, '--restore', backupId, '--apply', '--plan-id', restoreDry.json.plan_id]);
    assert.equal(restoreApplied.code, 0, restoreApplied.stdout);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'outside sentinel\n', 'restore must not write through a swapped parent');
  });
});

test('migrate 23: auto-declares AGY plugin MCP variables for template placeholders without touching workspace servers or built-ins', async () => {
  await withTempDir(async (root) => {
    const homeDir = path.join(root, 'home');
    const claudeDir = path.join(homeDir, '.claude');
    const geminiConfigDir = path.join(root, 'gemini-config');
    const repoDir = path.join(root, 'repo-vars');
    const pluginDir = path.join(claudeDir, 'plugins', 'cache', 'mkt-v', 'varplug', '1.0.0');

    fs.mkdirSync(geminiConfigDir, { recursive: true });
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, '.claude'), { recursive: true });

    writeJson(path.join(claudeDir, 'settings.json'), {
      enabledPlugins: { 'varplug@mkt-v': true },
    });
    writeJson(path.join(claudeDir, 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: {
        'varplug@mkt-v': [
          { scope: 'user', installPath: pluginDir, version: '1.0.0' },
        ],
      },
    });
    writeJson(path.join(pluginDir, '.claude-plugin', 'plugin.json'), { name: 'varplug' });
    writeText(path.join(pluginDir, 'server.mjs'), '// stub server\n');
    writeJson(path.join(pluginDir, '.mcp.json'), {
      mcpServers: {
        'plug-srv': {
          command: 'node',
          args: ['${CLAUDE_PLUGIN_ROOT}/server.mjs'],
          env: { API_KEY: '${PLUGIN_API_KEY}' },
        },
      },
    });

    writeJson(path.join(repoDir, '.claude', 'settings.json'), { enableAllProjectMcpServers: true });
    writeJson(path.join(repoDir, '.mcp.json'), {
      mcpServers: {
        'repo-srv': {
          type: 'http',
          url: 'https://repo.example.com/mcp',
          headers: { Authorization: 'Bearer ${REPO_TOKEN}' },
        },
      },
    });

    writeJson(path.join(homeDir, '.claude.json'), {
      mcpServers: {
        'http-var': {
          type: 'http',
          url: 'https://api.example.com/mcp',
          headers: { Authorization: 'Bearer ${DEMO_API_TOKEN}' },
        },
        'stdio-var': {
          command: 'node',
          args: ['--endpoint', '${DEMO_ENDPOINT}', '${PLUGIN_ROOT}/cfg', '${PLUGIN_DATA}/db'],
        },
      },
      projects: {
        [repoDir]: { hasTrustDialogAccepted: true },
      },
    });

    const args = ['--home', homeDir, '--gemini-config', geminiConfigDir, '--include-repos', '--project', repoDir];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, dry.stdout);
    const applied = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);

    // 1. User-scoped plugin MCP servers declare template placeholders, never PLUGIN_ROOT/PLUGIN_DATA
    const userMcp = JSON.parse(
      fs.readFileSync(path.join(geminiConfigDir, 'plugins', 'claude-user', 'mcp_config.json'), 'utf8'),
    );
    assert.deepEqual(
      userMcp.mcpServers['http-var'].variables,
      [
        {
          name: 'DEMO_API_TOKEN',
          title: 'DEMO_API_TOKEN',
          description: 'Value for ${DEMO_API_TOKEN} used by migrated MCP server "http-var".',
        },
      ],
    );
    assert.deepEqual(
      userMcp.mcpServers['stdio-var'].variables,
      [
        {
          name: 'DEMO_ENDPOINT',
          title: 'DEMO_ENDPOINT',
          description: 'Value for ${DEMO_ENDPOINT} used by migrated MCP server "stdio-var".',
        },
      ],
    );
    const varNotices = (applied.json?.you_check ?? []).filter((y) => y.category === 'mcp_variables');
    assert.ok(varNotices.some((y) => y.message.includes('DEMO_API_TOKEN') && y.target.includes('http-var')));
    assert.ok(varNotices.some((y) => y.message.includes('DEMO_ENDPOINT') && y.target.includes('stdio-var')));
    assert.ok(varNotices.every((y) => !y.message.includes('PLUGIN_ROOT') && !y.message.includes('PLUGIN_DATA')));

    // 2. Plugin-scoped MCP server declares only PLUGIN_API_KEY, not rewritten PLUGIN_ROOT
    const plugMcp = JSON.parse(
      fs.readFileSync(path.join(geminiConfigDir, 'plugins', 'claude-varplug-mkt-v', 'mcp_config.json'), 'utf8'),
    );
    assert.deepEqual(
      plugMcp.mcpServers['plug-srv'].variables,
      [
        {
          name: 'PLUGIN_API_KEY',
          title: 'PLUGIN_API_KEY',
          description: 'Value for ${PLUGIN_API_KEY} used by migrated MCP server "plug-srv".',
        },
      ],
    );
    assert.ok(varNotices.some((y) => y.message.includes('PLUGIN_API_KEY') && y.target.includes('plug-srv')));

    // 3. Workspace-scoped MCP server does not emit plugin variables
    const wsMcp = JSON.parse(
      fs.readFileSync(path.join(repoDir, '.agents', 'mcp_config.json'), 'utf8'),
    );
    assert.equal(wsMcp.mcpServers['repo-srv'].variables, undefined);
  });
});
