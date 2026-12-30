// Incremental re-migration with --sync after an applied migration.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { migrationDestinationRoot, removableNamespaceRoot } from '../scripts/lib/migrate/destination-guard.mjs';
import { classifyFileWrites, filterEntryOperations } from '../scripts/lib/migrate/sync-classify.mjs';
import { normalizePathForCompare, sha256Hex } from '../scripts/lib/migrate/fs-utils.mjs';
import {
  buildSyntheticFixture,
  dryRunAndApply,
  fixtureArgs,
  runMigrateCli,
  walkFiles,
  withTempDir,
  writeJson,
  writeText,
} from './helpers/migrate-fixtures.mjs';

process.env.CLAUDE_AGY_TEST_ISOLATED = '1';

function baseArgs(fx) {
  return ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];
}

function migrate(fx, flags = []) {
  const args = [...baseArgs(fx), ...flags];
  const dry = runMigrateCli(args);
  assert.equal(dry.code, 0, dry.stdout);
  const applied = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
  assert.equal(applied.code, 0, applied.stdout);
  return applied.json;
}

function sync(fx, extra = []) {
  return runMigrateCli([...baseArgs(fx), '--sync', ...extra]);
}

function syncApply(fx, planId, extra = []) {
  return runMigrateCli([...baseArgs(fx), '--sync', ...extra, '--apply', '--plan-id', planId]);
}

function userPlugin(fx, ...parts) {
  return path.join(fx.geminiConfigDir, 'plugins', 'claude-user', ...parts);
}

function readManifest(fx) {
  return JSON.parse(fs.readFileSync(path.join(fx.geminiRoot, '.claude-agy-migrate', 'manifest.json'), 'utf8'));
}

function targets(list) {
  return list.map((item) => path.resolve(item.target));
}

const skillSource = (fx, name = 'good-skill') => path.join(fx.claudeDir, 'skills', name, 'SKILL.md');
const skillDest = (fx, name = 'good-skill') => userPlugin(fx, 'skills', name, 'SKILL.md');
const skillText = (name, description) => `---\nname: ${name}\ndescription: ${description}\n---\n`;

test('sync without an applied migration exits with a usage error that points to a normal migration', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const res = sync(fx);
    assert.equal(res.code, 1);
    assert.equal(res.json.ok, false);
    assert.match(res.json.error, /run a normal migration first/);
    assert.equal(fs.existsSync(path.join(fx.geminiConfigDir, 'plugins')), false);

    assert.equal(runMigrateCli([...baseArgs(fx), '--sync', '--uninstall']).code, 1);
    assert.equal(runMigrateCli([...baseArgs(fx), '--take-source', fx.homeDir]).code, 1);
  });
});

test('sync right after a migration plans nothing and the migration records its flags', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx, ['--include-repos']);
    assert.equal(readManifest(fx).migration_options.include_repos, true);
    const res = sync(fx);
    assert.equal(res.code, 0, res.stdout);
    assert.equal(res.json.mode, 'sync-dry-run');
    assert.match(res.json.plan_id, /^[0-9a-f]{8}$/);
    assert.equal(res.json.flags_source, 'manifest');
    assert.deepEqual(res.json.planned_changes, []);
    assert.equal(res.json.next_command, null);
  });
});

test('Python bytecode caches in a skill are neither migrated nor reported by sync', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const scripts = path.join(fx.claudeDir, 'skills', 'good-skill', 'scripts');
    writeText(path.join(scripts, 'check.py'), 'print("ok")\n');
    writeText(path.join(scripts, '__pycache__', 'check.cpython-314.pyc'), 'bytecode');
    writeText(path.join(scripts, 'legacy.pyo'), 'bytecode');
    migrate(fx);
    assert.ok(fs.existsSync(userPlugin(fx, 'skills', 'good-skill', 'scripts', 'check.py')));
    assert.equal(fs.existsSync(userPlugin(fx, 'skills', 'good-skill', 'scripts', '__pycache__')), false);
    assert.equal(fs.existsSync(userPlugin(fx, 'skills', 'good-skill', 'scripts', 'legacy.pyo')), false);

    // Running the script rewrites its cache; sync still has nothing to do.
    writeText(path.join(scripts, '__pycache__', 'check.cpython-314.pyc'), 'rebuilt bytecode');
    writeText(path.join(scripts, '__pycache__', 'other.cpython-313.pyc'), 'bytecode');
    const res = sync(fx);
    assert.equal(res.code, 0, res.stdout);
    assert.deepEqual(res.json.planned_changes, []);
  });
});

test('sync adds new skills, commands, rules, agents and MCP servers and updates untouched destinations', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx, ['--include-agents']);
    writeText(skillSource(fx, 'new-skill'), skillText('new-skill', 'Added later'));
    writeText(skillSource(fx), skillText('good-skill', 'Changed description'));
    writeText(path.join(fx.claudeDir, 'commands', 'deploy.md'), '---\ndescription: Deploy\n---\nDeploy $ARGUMENTS.\n');
    writeText(path.join(fx.claudeDir, 'rules', 'style.md'), '# Style\nUse tabs.\n');
    writeText(path.join(fx.claudeDir, 'agents', 'helper.md'), '---\nname: helper\ndescription: Helps\n---\nHelp.\n');
    const claudeJsonPath = path.join(fx.homeDir, '.claude.json');
    const claudeJson = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
    claudeJson.mcpServers['new-srv'] = { type: 'http', url: 'https://new.example.com/mcp' };
    writeJson(claudeJsonPath, claudeJson);

    const res = sync(fx);
    assert.equal(res.code, 0, res.stdout);
    const added = targets(res.json.sync.added);
    assert.ok(added.includes(skillDest(fx, 'new-skill')));
    assert.ok(added.some((t) => /cmd-deploy/.test(t)), 'new command converts to a skill');
    assert.ok(added.some((t) => /claude-rule-style/.test(t)), 'new rule gets a pointer');
    assert.ok(added.some((t) => /helper/.test(t) && /agents/.test(t)), 'new agent converts');
    const updated = targets(res.json.sync.updated);
    assert.ok(updated.includes(skillDest(fx)));
    assert.ok(updated.includes(userPlugin(fx, 'mcp_config.json')));
    assert.deepEqual(res.json.sync.conflicts, []);

    const applied = syncApply(fx, res.json.plan_id);
    assert.equal(applied.code, 0, applied.stdout);
    assert.equal(applied.json.mode, 'sync-apply');
    assert.match(fs.readFileSync(skillDest(fx), 'utf8'), /Changed description/);
    assert.ok(fs.existsSync(skillDest(fx, 'new-skill')));
    const mcp = JSON.parse(fs.readFileSync(userPlugin(fx, 'mcp_config.json'), 'utf8'));
    assert.equal(mcp.mcpServers['new-srv'].serverUrl, 'https://new.example.com/mcp');
    assert.equal(readManifest(fx).last_plan_id, res.json.plan_id);
    assert.deepEqual(sync(fx).json.planned_changes, [], 'a second sync finds nothing left to do');
  });
});

test('sync never overwrites a destination edited after migration unless --take-source names it', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    const userEdit = `${fs.readFileSync(skillDest(fx), 'utf8')}\nLocal AGY note.\n`;
    fs.writeFileSync(skillDest(fx), userEdit);

    // Source unchanged: the edit is kept, where a normal migration would overwrite it.
    const kept = sync(fx);
    assert.deepEqual(targets(kept.json.sync.kept_user_edits), [skillDest(fx)]);
    assert.deepEqual(kept.json.planned_changes, []);

    writeText(skillSource(fx), skillText('good-skill', 'Upstream change'));
    writeText(skillSource(fx, 'other'), skillText('other', 'Another'));
    const res = sync(fx);
    assert.equal(res.code, 0, res.stdout);
    assert.deepEqual(targets(res.json.sync.conflicts), [skillDest(fx)]);
    assert.equal(res.json.sync.conflicts[0].take_source_allowed, true);
    const note = res.json.you_check.find((y) => y.category === 'sync_conflict');
    assert.match(note.message, /--take-source/);
    assert.equal(targets(res.json.planned_changes).includes(skillDest(fx)), false);

    const applied = syncApply(fx, res.json.plan_id);
    assert.equal(applied.code, 0, applied.stdout);
    assert.equal(fs.readFileSync(skillDest(fx), 'utf8'), userEdit, 'the edited destination is untouched');
    assert.ok(fs.existsSync(skillDest(fx, 'other')));

    assert.equal(sync(fx, ['--take-source', path.join(root, 'nowhere.md')]).code, 1);
    const take = sync(fx, ['--take-source', skillDest(fx)]);
    assert.equal(take.code, 0, take.stdout);
    assert.deepEqual(targets(take.json.sync.taken_from_source), [skillDest(fx)]);
    const taken = syncApply(fx, take.json.plan_id, ['--take-source', skillDest(fx)]);
    assert.equal(taken.code, 0, taken.stdout);
    assert.match(fs.readFileSync(skillDest(fx), 'utf8'), /Upstream change/);
    const backups = walkFiles(taken.json.backup_dir).filter((f) => f.endsWith('SKILL.md'));
    assert.ok(backups.some((f) => fs.readFileSync(f, 'utf8') === userEdit), 'the edited file is backed up');
  });
});

test('sync removes an unchanged destination whose source is gone and keeps an edited one', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    writeText(skillSource(fx, 'edited'), skillText('edited', 'Will be edited'));
    migrate(fx);
    fs.appendFileSync(skillDest(fx, 'edited'), '\nKeep me.\n');
    fs.rmSync(path.dirname(skillSource(fx)), { recursive: true });
    fs.rmSync(path.dirname(skillSource(fx, 'edited')), { recursive: true });

    const res = sync(fx);
    assert.equal(res.code, 0, res.stdout);
    assert.deepEqual(targets(res.json.sync.removed), [skillDest(fx)]);
    assert.deepEqual(targets(res.json.sync.source_removed_kept), [skillDest(fx, 'edited')]);

    const applied = syncApply(fx, res.json.plan_id);
    assert.equal(applied.code, 0, applied.stdout);
    assert.equal(fs.existsSync(skillDest(fx)), false);
    assert.equal(fs.existsSync(path.dirname(skillDest(fx))), false, 'the emptied skill directory is removed');
    assert.ok(fs.existsSync(skillDest(fx, 'edited')));
    assert.ok(walkFiles(applied.json.backup_dir).some((f) => f.endsWith('SKILL.md')), 'the removed file is backed up');
    const recorded = readManifest(fx).created_files.map((f) => path.resolve(f.path));
    assert.equal(recorded.includes(skillDest(fx)), false);
  });
});

test('sync leaves a deleted destination alone until its source changes', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    fs.rmSync(skillDest(fx));
    const res = sync(fx);
    assert.deepEqual(targets(res.json.sync.destination_deleted), [skillDest(fx)]);
    assert.deepEqual(res.json.planned_changes, []);

    writeText(skillSource(fx), skillText('good-skill', 'Reworked'));
    const changed = sync(fx);
    assert.deepEqual(targets(changed.json.sync.recreated), [skillDest(fx)]);
    assert.ok(changed.json.you_check.some((y) => y.category === 'sync_recreated'));
    assert.equal(syncApply(fx, changed.json.plan_id).code, 0);
    assert.match(fs.readFileSync(skillDest(fx), 'utf8'), /Reworked/);
  });
});

test('sync apply refuses a missing or mismatched plan_id and anything changed after the plan', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    writeText(skillSource(fx), skillText('good-skill', 'Planned change'));
    const res = sync(fx);
    const before = fs.readFileSync(skillDest(fx), 'utf8');

    assert.equal(runMigrateCli([...baseArgs(fx), '--sync', '--apply']).code, 1);
    const wrong = syncApply(fx, '00000000');
    assert.equal(wrong.code, 1);
    assert.match(wrong.json.error, /Plan ID mismatch/);
    assert.equal(wrong.json.plan_id, res.json.plan_id);
    assert.equal(fs.readFileSync(skillDest(fx), 'utf8'), before);
    assert.equal(runMigrateCli([...baseArgs(fx), '--apply', '--plan-id', res.json.plan_id]).code, 1,
      'a sync plan_id does not apply a normal migration');

    fs.writeFileSync(skillDest(fx), 'edited between plan and apply\n');
    const late = syncApply(fx, res.json.plan_id);
    assert.equal(late.code, 1);
    assert.match(late.json.error, /changed since the --sync dry-run/);
    assert.equal(fs.readFileSync(skillDest(fx), 'utf8'), 'edited between plan and apply\n');
    assert.notEqual(readManifest(fx).last_plan_id, res.json.plan_id);
  });
});

test('sync merges permissions only with an explicit mode and keeps repository allow rules review-only', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const agySettings = path.join(fx.homeDir, '.gemini', 'antigravity-cli', 'settings.json');
    migrate(fx, ['--apply-permissions', 'deny-ask', '--project', fx.repoNormal]);
    const migrated = JSON.parse(fs.readFileSync(agySettings, 'utf8'));
    assert.equal(migrated.permissions.allow, undefined);
    const droppedRule = migrated.permissions.deny[0];
    writeJson(agySettings, { permissions: { deny: migrated.permissions.deny.slice(1) } });

    const settingsPath = path.join(fx.claudeDir, 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    settings.permissions.allow.push('Bash(npm test:*)', 'Bash(*)');
    settings.permissions.deny.push('Bash(curl:*)');
    writeJson(settingsPath, settings);
    writeJson(path.join(fx.repoNormal, '.claude', 'settings.json'), { permissions: { allow: ['Bash(pnpm build:*)'] } });

    const implicit = sync(fx);
    assert.equal(implicit.code, 0, implicit.stdout);
    assert.equal(implicit.json.planned_changes.some((c) => c.type === 'permission_merge'), false);
    assert.ok(implicit.json.you_check.some((y) => y.category === 'sync_permissions' && /--apply-permissions deny-ask/.test(y.message)));

    const res = sync(fx, ['--apply-permissions', 'deny-ask']);
    assert.equal(res.code, 0, res.stdout);
    assert.match(res.json.next_command, /--apply-permissions deny-ask/);
    const merges = res.json.planned_changes.filter((c) => c.type === 'permission_merge');
    assert.equal(merges.length, 1);
    assert.equal(merges[0].allow_count, 0);
    assert.ok(merges[0].deny_count > 0);

    assert.equal(syncApply(fx, res.json.plan_id, ['--apply-permissions', 'deny-ask']).code, 0);
    const after = JSON.parse(fs.readFileSync(agySettings, 'utf8'));
    assert.equal(after.permissions.allow, undefined, 'no allow rule reaches AGY settings');
    assert.ok(after.permissions.deny.some((r) => /curl/.test(r)));
    assert.ok(after.permissions.deny.includes(droppedRule), 'a missing deny rule is merged again');
    assert.equal(readManifest(fx).migration_options.apply_permissions, 'deny-ask');
    const proposed = JSON.parse(fs.readFileSync(userPlugin(fx, 'proposed-permissions.json'), 'utf8'));
    assert.ok(JSON.stringify(proposed.project_allow_review_only).includes('pnpm build'));
  });
});

test('sync records applied permission mode, keeps MIGRATION_NOTES consistent, and reports in_sync without replaying merges', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const agySettings = path.join(fx.homeDir, '.gemini', 'antigravity-cli', 'settings.json');
    const notesPath = userPlugin(fx, 'MIGRATION_NOTES.md');
    migrate(fx, ['--gemini-settings', agySettings]);
    assert.equal(readManifest(fx).migration_options.apply_permissions, 'off');

    // off -> --sync --apply-permissions deny-ask
    const daDry = sync(fx, ['--gemini-settings', agySettings, '--apply-permissions', 'deny-ask']);
    assert.equal(daDry.code, 0, daDry.stdout);
    assert.equal(syncApply(fx, daDry.json.plan_id, ['--gemini-settings', agySettings, '--apply-permissions', 'deny-ask']).code, 0);
    assert.equal(readManifest(fx).migration_options.apply_permissions, 'deny-ask');
    assert.equal(readManifest(fx).migration_options_mixed, false);
    assert.match(fs.readFileSync(notesPath, 'utf8'), /--apply-permissions deny-ask/);

    // Immediate --sync --check without --apply-permissions must report in_sync.
    const checkAfterDa = sync(fx, ['--gemini-settings', agySettings, '--check', '--json']);
    assert.equal(checkAfterDa.code, 0, checkAfterDa.stdout);
    assert.equal(checkAfterDa.json.in_sync, true);
    assert.deepEqual(checkAfterDa.json.planned_changes, []);

    // New Claude rule without --apply-permissions keeps notes in deny-ask mode
    // while still merging zero rules into settings.json.
    const claudeSettingsPath = path.join(fx.claudeDir, 'settings.json');
    const claudeSettings = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
    claudeSettings.permissions.deny.push('Bash(reboot:*)');
    writeJson(claudeSettingsPath, claudeSettings);
    const plainDry = sync(fx, ['--gemini-settings', agySettings, '--json']);
    assert.equal(plainDry.code, 0, plainDry.stdout);
    assert.equal(plainDry.json.planned_changes.some((c) => c.type === 'permission_merge'), false);
    assert.equal(syncApply(fx, plainDry.json.plan_id, ['--gemini-settings', agySettings]).code, 0);
    assert.match(fs.readFileSync(notesPath, 'utf8'), /--apply-permissions deny-ask/);
    assert.equal(
      JSON.parse(fs.readFileSync(agySettings, 'utf8')).permissions.deny.some((r) => /reboot/.test(r)),
      false,
      'plain --sync must never replay manifest apply_permissions'
    );

    // Transition to --apply-permissions all updates manifest and notes cleanly.
    const allDry = sync(fx, ['--gemini-settings', agySettings, '--apply-permissions', 'all']);
    assert.equal(allDry.code, 0, allDry.stdout);
    assert.equal(syncApply(fx, allDry.json.plan_id, ['--gemini-settings', agySettings, '--apply-permissions', 'all']).code, 0);
    assert.equal(readManifest(fx).migration_options.apply_permissions, 'all');
    assert.equal(readManifest(fx).migration_options_mixed, false);
    assert.match(fs.readFileSync(notesPath, 'utf8'), /--apply-permissions all/);
    const checkAfterAll = sync(fx, ['--gemini-settings', agySettings, '--check', '--json']);
    assert.equal(checkAfterAll.code, 0, checkAfterAll.stdout);
    assert.equal(checkAfterAll.json.in_sync, true);
    assert.deepEqual(checkAfterAll.json.planned_changes, []);
  });
});

test('sync under --apply-permissions all merges no broad or repository-only allow rule', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const agySettings = path.join(fx.homeDir, '.gemini', 'antigravity-cli', 'settings.json');
    migrate(fx, ['--apply-permissions', 'all', '--project', fx.repoNormal]);
    const allowBefore = JSON.parse(fs.readFileSync(agySettings, 'utf8')).permissions.allow;

    const settingsPath = path.join(fx.claudeDir, 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    settings.permissions.allow.push('Bash(*)', 'Edit(*)');
    writeJson(settingsPath, settings);
    writeJson(path.join(fx.repoNormal, '.claude', 'settings.json'), { permissions: { allow: ['Bash(pnpm build:*)'] } });

    const res = sync(fx, ['--apply-permissions', 'all']);
    assert.equal(res.code, 0, res.stdout);
    const merges = res.json.planned_changes.filter((c) => c.type === 'permission_merge');
    assert.ok(merges.every((m) => m.allow_count === 0));
    assert.ok(res.json.compatibility_warnings.some((w) => w.category === 'permissions_broad_wildcard'));
    assert.equal(syncApply(fx, res.json.plan_id, ['--apply-permissions', 'all']).code, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(agySettings, 'utf8')).permissions.allow, allowBefore);
  });
});

test('sync with permissions off writes no AGY settings and keeps hooks disabled', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    const settingsPath = path.join(fx.claudeDir, 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    settings.permissions.allow.push('Bash(npm test:*)');
    settings.hooks.PostToolUse = [{ matcher: 'Write', hooks: [{ type: 'command', command: 'echo post' }] }];
    writeJson(settingsPath, settings);

    const res = sync(fx);
    assert.equal(res.code, 0, res.stdout);
    assert.equal(res.json.planned_changes.some((c) => c.type === 'permission_merge'), false);
    assert.ok(targets(res.json.sync.updated).includes(userPlugin(fx, 'hooks.proposed.json')));
    assert.equal(syncApply(fx, res.json.plan_id).code, 0);

    assert.equal(fs.existsSync(path.join(fx.homeDir, '.gemini', 'antigravity-cli', 'settings.json')), false);
    const files = walkFiles(fx.geminiConfigDir);
    assert.equal(files.some((f) => path.basename(f) === 'hooks.json'), false);
    const proposed = fs.readFileSync(userPlugin(fx, 'hooks.proposed.json'), 'utf8');
    assert.match(proposed, /PostToolUse/);
    assert.equal(JSON.parse(proposed)['claude-user'].enabled, false);
    assert.equal(/"enabled":\s*true/.test(proposed), false);
  });
});

test('sync reuses the recorded flags, refuses new scope flags and applies the denylist', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx, ['--include-repos']);
    const refused = sync(fx, ['--include-agents']);
    assert.equal(refused.code, 1);
    assert.match(refused.json.error, /reuses the flags recorded/);
    assert.equal(sync(fx, ['--original-flags']).code, 1);

    writeText(path.join(fx.repoNormal, '.claude', 'commands', 'ship.md'), '---\ndescription: Ship\n---\nShip it.\n');
    writeText(skillSource(fx, 'agy'), skillText('agy', 'self'));
    const res = sync(fx);
    assert.equal(res.code, 0, res.stdout);
    // Destinations are planned at their real location.
    const repoReal = fs.realpathSync.native(fx.repoNormal);
    assert.ok(targets(res.json.sync.added).some((t) => t.startsWith(repoReal) && /cmd-ship/.test(t)), JSON.stringify(targets(res.json.sync.added)));
    assert.equal(targets(res.json.planned_changes).some((t) => /[\\/]skills[\\/]agy[\\/]/.test(t)), false);
    assert.ok(res.json.skipped_denied.some((s) => s.name === 'agy'));
  });
});

test('sync on a manifest without recorded flags needs --original-flags and records them on apply', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    const manifestPath = path.join(fx.geminiRoot, '.claude-agy-migrate', 'manifest.json');
    const manifest = readManifest(fx);
    delete manifest.migration_options;
    writeJson(manifestPath, manifest);

    const refused = sync(fx);
    assert.equal(refused.code, 1);
    assert.match(refused.json.error, /--original-flags/);

    writeText(skillSource(fx, 'later'), skillText('later', 'Later'));
    const res = sync(fx, ['--original-flags']);
    assert.equal(res.code, 0, res.stdout);
    assert.equal(res.json.flags_source, 'command_line');
    assert.match(res.json.next_command, /--original-flags/);
    assert.equal(syncApply(fx, res.json.plan_id, ['--original-flags']).code, 0);
    assert.equal(readManifest(fx).migration_options.apply_permissions, 'off');
    assert.equal(sync(fx).code, 0);
  });
});

test('sync keeps files when the manifest holds migrations applied with different flags', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    const claudeJsonPath = path.join(fx.homeDir, '.claude.json');
    const claudeJson = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
    claudeJson.mcpServers['second-srv'] = { type: 'http', url: 'https://second.example.com/mcp' };
    writeJson(claudeJsonPath, claudeJson);
    migrate(fx, ['--only', 'mcp']);
    assert.equal(readManifest(fx).migration_options_mixed, true);

    const res = sync(fx);
    assert.equal(res.code, 0, res.stdout);
    assert.deepEqual(res.json.sync.removed, []);
    assert.ok(targets(res.json.sync.source_removed_kept).includes(skillDest(fx)));
  });
});

test('migrate, edit a source, sync, apply and uninstall restores a clean profile', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const agyMcpBefore = fs.readFileSync(path.join(fx.geminiConfigDir, 'mcp_config.json'), 'utf8');
    const agentsBefore = fs.readFileSync(path.join(fx.repoNormal, 'AGENTS.md'), 'utf8');
    migrate(fx, ['--include-repos']);
    writeText(skillSource(fx), skillText('good-skill', 'Edited source'));
    writeText(skillSource(fx, 'fresh'), skillText('fresh', 'Fresh'));
    writeText(path.join(fx.repoCircular, '.claude', 'rules', 'scoped.md'), '---\npaths: src/**\n---\nScoped.\n');

    const res = sync(fx);
    assert.equal(res.code, 0, res.stdout);
    assert.ok(res.json.planned_changes.length >= 2);
    assert.equal(syncApply(fx, res.json.plan_id).code, 0);

    const dry = runMigrateCli(['--uninstall', ...baseArgs(fx)]);
    assert.equal(dry.code, 0, dry.stdout);
    assert.deepEqual(dry.json.skipped_modified_files, []);
    const done = runMigrateCli(['--uninstall', ...baseArgs(fx), '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(done.code, 0, done.stdout);

    assert.equal(fs.existsSync(path.join(fx.geminiConfigDir, 'plugins', 'claude-user')), false);
    const left = readManifest(fx);
    assert.equal(left.apply_state, 'uninstalled');
    assert.deepEqual([...left.created_files, ...left.modified_files, ...left.appended_lines], []);
    assert.equal(fs.readFileSync(path.join(fx.geminiConfigDir, 'mcp_config.json'), 'utf8'), agyMcpBefore);
    assert.equal(fs.readFileSync(path.join(fx.repoNormal, 'AGENTS.md'), 'utf8'), agentsBefore);
    assert.equal(fs.existsSync(path.join(fx.repoCircular, '.agents')), false);
    assert.equal(sync(fx).code, 1, 'with the migration rolled back, sync points to a normal migration again');
  });
});

function destinationPaths(dir) {
  const homeDir = path.join(dir, 'home');
  const geminiConfigDir = path.join(homeDir, '.gemini', 'config');
  return {
    homeDir,
    geminiConfigDir,
    geminiCliSettingsPath: path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json'),
    pluginsDir: path.join(geminiConfigDir, 'plugins'),
  };
}

test('repository destinations are its .agents directory and AGENTS.md, and sync removes only from migration namespaces', async () => {
  await withTempDir(async (dir) => {
    const paths = destinationPaths(dir);
    const repo = path.join(dir, 'work', 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    assert.equal(migrationDestinationRoot(path.join(repo, '.agents', 'mcp_config.json'), paths), repo);
    assert.equal(migrationDestinationRoot(path.join(repo, 'AGENTS.md'), paths), repo);
    assert.equal(migrationDestinationRoot(path.join(repo, 'README.md'), paths), null, 'no other file of a repository is a destination');

    const repoReal = fs.realpathSync.native(repo);
    const project = path.join(repoReal, '.agents', 'plugins', 'claude-project');
    assert.equal(removableNamespaceRoot(path.join(project, 'skills', 'x', 'SKILL.md'), paths, [repo]), project);
    assert.equal(removableNamespaceRoot(path.join(repoReal, '.agents', 'plugins', 'other', 'x.md'), paths, [repo]), null);
    const repoPlugin = path.join(repoReal, '.agents', 'plugins', 'claude-proj-mkt');
    assert.equal(removableNamespaceRoot(path.join(repoPlugin, 'skills', 'x', 'SKILL.md'), paths, [repo]), repoPlugin);
    assert.equal(removableNamespaceRoot(repoPlugin, paths, [repo]), null);
    const plugin = path.join(paths.pluginsDir, 'claude-tools');
    assert.equal(removableNamespaceRoot(path.join(plugin, 'skills', 'a.md'), paths, []), plugin);
    assert.equal(removableNamespaceRoot(path.join(paths.pluginsDir, 'other', 'a.md'), paths, []), null);
    assert.equal(removableNamespaceRoot(plugin, paths, []), null, 'the namespace directory itself is not a file to remove');
  });
});

test('sync reports a destination that is no regular file, a file edited on both sides and a new file', async () => {
  await withTempDir(async (dir) => {
    const paths = destinationPaths(dir);
    const rules = path.join(paths.geminiConfigDir, 'rules');
    const blocked = path.join(rules, 'blocked.md');
    const edited = path.join(rules, 'edited.md');
    const fresh = path.join(rules, 'fresh.md');
    fs.mkdirSync(blocked, { recursive: true });
    fs.writeFileSync(edited, 'user edit');
    const op = (file, content) => ({ path: file, content, category: 'rules', detail: file });
    const tracked = new Map([
      [normalizePathForCompare(blocked), { path: blocked, sha256: sha256Hex(Buffer.from('old')), kind: 'created', trusted: true }],
      [normalizePathForCompare(edited), { path: edited, sha256: sha256Hex(Buffer.from('old')), kind: 'created', trusted: true }],
    ]);
    const res = classifyFileWrites(
      { files_to_write: [op(blocked, 'new'), op(edited, 'new'), op(fresh, 'new')], copied_plugin_files: [] },
      tracked,
      new Set(),
      paths,
    );
    assert.deepEqual(res.report.conflicts.map((c) => [c.target, c.reason, c.take_source_allowed]), [
      [blocked, 'the destination is not a regular file', false],
      [edited, 'edited after migration and its source changed too', true],
    ]);
    assert.deepEqual(res.filesToWrite.map((f) => [f.path, f.action, f.sync_status]), [[fresh, 'create', 'added']]);
  });
});

test('sync does not trust a recorded hash the manifest key does not vouch for', async () => {
  await withTempDir(async (dir) => {
    const paths = destinationPaths(dir);
    const rules = path.join(paths.geminiConfigDir, 'rules');
    const edited = path.join(rules, 'edited.md');
    const same = path.join(rules, 'same.md');
    fs.mkdirSync(rules, { recursive: true });
    fs.writeFileSync(edited, 'user edit');
    fs.writeFileSync(same, 'new');
    const op = (file, content) => ({ path: file, content, category: 'rules', detail: file });
    // The recorded hash claims the user's edit is what migration wrote.
    const tracked = new Map([
      [normalizePathForCompare(edited), { path: edited, sha256: sha256Hex(Buffer.from('user edit')), kind: 'created', trusted: false }],
      [normalizePathForCompare(same), { path: same, sha256: sha256Hex(Buffer.from('forged')), kind: 'created', trusted: false }],
    ]);
    const operations = { files_to_write: [op(edited, 'new'), op(same, 'new')], copied_plugin_files: [] };
    const res = classifyFileWrites(operations, tracked, new Set(), paths);
    assert.deepEqual(res.report.conflicts.map((c) => [c.target, c.take_source_allowed]), [[edited, true]]);
    assert.match(res.report.conflicts[0].reason, /could not be verified/);
    assert.deepEqual(res.filesToWrite, []);
    assert.deepEqual(res.report.updated, []);

    const taken = classifyFileWrites(operations, tracked, new Set([normalizePathForCompare(edited)]), paths);
    assert.deepEqual(taken.filesToWrite.map((f) => [f.path, f.sync_status]), [[edited, 'taken_from_source']]);
  });
});

test('sync drops registry entries and AGENTS.md lines the user removed after the last apply', () => {
  const registry = path.resolve('/w/.agents/skills.json');
  const agentsMd = path.resolve('/w/AGENTS.md');
  const merge = (entry) => ({ path: registry, path_key: 'skills', entry: { path: entry } });
  const res = filterEntryOperations(
    { json_merges: [merge('a'), merge('b')], permission_merges: [], agents_md_appends: [{ path: agentsMd, lines: ['- old', '- new'] }] },
    {
      modified_json_entries: [{ file: registry, path_key: 'skills', entry: { path: 'a' } }],
      modified_permission_rules: [],
      appended_lines: [{ file: agentsMd, line: '- old ' }],
    },
  );
  assert.deepEqual(res.jsonMerges, [merge('b')]);
  assert.deepEqual(res.agentsMdAppends, [{ path: agentsMd, lines: ['- new'] }]);
  assert.deepEqual(res.userRemoved, [
    { type: 'json_entry', target: registry, value: 'a' },
    { type: 'agents_md_line', target: agentsMd, value: '- old' },
  ]);
});

test('migration skips skills already discovered natively by AGY and sync removes previously duplicated copies', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    // Simulate good-skill already living in ~/.agents/skills/ and a project skill in <repo>/.agents/skills/.
    writeText(path.join(fx.homeDir, '.agents', 'skills', 'good-skill', 'SKILL.md'), '---\nname: good-skill\ndescription: Native AGY copy\n---\n');
    writeText(path.join(fx.claudeDir, 'skills', 'unique-skill', 'SKILL.md'), '---\nname: unique-skill\ndescription: Only in Claude\n---\n');
    writeText(path.join(fx.claudeDir, 'agents', 'uses-good.md'), '---\nname: uses-good\ndescription: Uses good-skill\nskills: [good-skill]\n---\nBody.\n');
    writeText(path.join(fx.repoNormal, '.claude', 'skills', 'proj-dup', 'SKILL.md'), '---\nname: proj-dup\ndescription: Dup\n---\n');
    writeText(path.join(fx.repoNormal, '.agents', 'skills', 'proj-dup', 'SKILL.md'), '---\nname: proj-dup\ndescription: Native\n---\n');

    const { dry } = dryRunAndApply(fixtureArgs(fx, '--include-repos', '--include-agents'));
    assert.equal(fs.existsSync(skillDest(fx, 'good-skill')), false, 'overlapping standalone skill must not be copied');
    assert.equal(fs.existsSync(skillDest(fx, 'unique-skill')), true, 'non-overlapping skill still migrates');
    assert.ok(dry.stays_behind.some((s) => s.category === 'skill_already_in_agy' && s.name === 'good-skill'));
    assert.equal(dry.compatibility_warnings.some((w) => w.category === 'agent_skill_unresolved' && /good-skill/.test(w.message)), false);
    assert.equal(fs.existsSync(path.join(fx.repoNormal, '.agents', 'plugins', 'claude-project', 'skills', 'proj-dup', 'SKILL.md')), false);
    assert.ok(dry.stays_behind.some((s) => s.category === 'project_skill_already_in_agy' && s.name === 'proj-dup'));

    // --experimental-json-registry excludes overlapping skills from skills.json.
    const regDry = runMigrateCli(fixtureArgs(fx, '--experimental-json-registry'));
    assert.equal(regDry.code, 0, regDry.stdout);
    const skillsMerge = regDry.json.operations.json_merges.find((m) => m.category === 'standalone_skills');
    assert.ok(skillsMerge && skillsMerge.entry.exclude.includes('good-skill'));
    assert.equal(skillsMerge.entry.exclude.includes('unique-skill'), false);

    // When a previously migrated skill later appears in ~/.agents/skills/, --sync removes the duplicate copy.
    writeText(path.join(fx.homeDir, '.agents', 'skills', 'unique-skill', 'SKILL.md'), '---\nname: unique-skill\ndescription: Now native\n---\n');
    const syncRes = sync(fx);
    assert.equal(syncRes.code, 0, syncRes.stdout);
    assert.ok(syncRes.json.sync.removed.some((r) => path.resolve(r.target) === skillDest(fx, 'unique-skill')));
    const applied = syncApply(fx, syncRes.json.plan_id);
    assert.equal(applied.code, 0, applied.stdout);
    assert.equal(fs.existsSync(skillDest(fx, 'unique-skill')), false);
    const check = runMigrateCli([...baseArgs(fx), '--sync', '--check']);
    assert.equal(check.code, 0, check.stdout);
    assert.equal(check.json.in_sync, true);
  });
});
