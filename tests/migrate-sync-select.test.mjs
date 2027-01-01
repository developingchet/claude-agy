// Sync selection, drift checks, pruning and project registration.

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
  writeJson,
  writeText,
} from './helpers/migrate-fixtures.mjs';

process.env.CLAUDE_AGY_TEST_ISOLATED = '1';

function baseArgs(fx) {
  return ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];
}

function migrate(fx, flags = [], settingsPath = null) {
  const args = settingsPath ? [...baseArgs(fx), '--gemini-settings', settingsPath, ...flags] : [...baseArgs(fx), ...flags];
  const dry = runMigrateCli(args);
  assert.equal(dry.code, 0, dry.stdout);
  const applied = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
  assert.equal(applied.code, 0, applied.stdout);
  return applied.json;
}

function sync(fx, extra = [], settingsPath = null) {
  const args = settingsPath ? [...baseArgs(fx), '--gemini-settings', settingsPath, '--sync', ...extra] : [...baseArgs(fx), '--sync', ...extra];
  return runMigrateCli(args);
}

function syncApply(fx, planId, extra = [], settingsPath = null) {
  const args = settingsPath
    ? [...baseArgs(fx), '--gemini-settings', settingsPath, '--sync', ...extra, '--apply', '--plan-id', planId]
    : [...baseArgs(fx), '--sync', ...extra, '--apply', '--plan-id', planId];
  return runMigrateCli(args);
}

function readManifest(fx) {
  return JSON.parse(fs.readFileSync(path.join(fx.geminiRoot, '.claude-agy-migrate', 'manifest.json'), 'utf8'));
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function canonicalPath(file) {
  let cursor = path.resolve(file);
  const tail = [];
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  let base = cursor;
  try {
    base = fs.realpathSync.native(cursor);
  } catch {}
  const joined = path.join(base, ...tail);
  return process.platform === 'win32' ? joined.toLowerCase() : joined;
}

function samePath(a, b) {
  return canonicalPath(a) === canonicalPath(b);
}

function isUnderPath(target, root) {
  const normalizedTarget = canonicalPath(target).replace(/\\/g, '/');
  const normalizedRoot = canonicalPath(root).replace(/\\/g, '/').replace(/\/$/, '');
  return normalizedTarget.startsWith(`${normalizedRoot}/`);
}
const userPlugin = (fx, ...parts) => path.join(fx.geminiConfigDir, 'plugins', 'claude-user', ...parts);
const skillSource = (fx, name = 'good-skill') => path.join(fx.claudeDir, 'skills', name, 'SKILL.md');
const plugMktB = (fx) => path.join(fx.claudeDir, 'plugins', 'cache', 'mkt-b', 'helper', '2.0.0');

test('--sync --check reports drift with exit 2 without writing, and exit 0 when in sync', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    const checkClean = sync(fx, ['--check']);
    assert.equal(checkClean.code, 0, checkClean.stdout);
    assert.equal(checkClean.json.mode, 'sync-check');
    assert.equal(checkClean.json.in_sync, true);
    assert.equal(checkClean.json.next_command, null);

    const before = fs.readFileSync(userPlugin(fx, 'skills', 'good-skill', 'SKILL.md'), 'utf8');
    writeText(skillSource(fx), '---\nname: good-skill\ndescription: Changed skill.\n---\n');
    const drifted = sync(fx, ['--check']);
    assert.equal(drifted.code, 2, drifted.stdout);
    assert.equal(drifted.json.mode, 'sync-check');
    assert.equal(drifted.json.in_sync, false);
    assert.ok(drifted.json.planned_changes.length > 0);
    assert.match(drifted.json.next_command, /--sync .*--apply --plan-id [0-9a-f]{8}/);
    assert.equal(fs.readFileSync(userPlugin(fx, 'skills', 'good-skill', 'SKILL.md'), 'utf8'), before, 'check writes nothing');

    const applied = syncApply(fx, drifted.json.plan_id);
    assert.equal(applied.code, 0, applied.stdout);
    const after = sync(fx, ['--check']);
    assert.equal(after.code, 0, after.stdout);
    assert.equal(after.json.in_sync, true);
  });
});

test('sync selection excludes groups, persists in the manifest, and resets with --sync-preset all', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    const clean = sync(fx);
    assert.equal(clean.code, 0, clean.stdout);
    assert.equal(clean.json.sync_selection.source, 'all');
    assert.deepEqual(clean.json.sync_selection.excluded, []);
    assert.ok(clean.json.sync_selection.presets.some((p) => p.name === 'no-plugins'));
    assert.ok(clean.json.sync_selection.groups.some((g) => g.group === 'skills' && g.selected));

    writeText(skillSource(fx), '---\nname: good-skill\ndescription: Updated standalone skill.\n---\n');
    const pluginSkill = path.join(fx.plugMktA, 'skills', 'lint', 'SKILL.md');
    writeText(pluginSkill, '---\nname: lint\ndescription: Updated plugin skill.\n---\n');
    const claudeJsonPath = path.join(fx.homeDir, '.claude.json');
    const claudeJson = readJson(claudeJsonPath);
    claudeJson.mcpServers['stdio-srv'].args = ['mcp-v2.js'];
    writeJson(claudeJsonPath, claudeJson);

    const excluded = sync(fx, ['--sync-exclude', 'plugins,mcp']);
    assert.equal(excluded.code, 0, excluded.stdout);
    assert.deepEqual(excluded.json.sync_selection.excluded.sort(), ['mcp', 'plugins']);
    assert.equal(excluded.json.sync_selection.selected.includes('plugins'), false);
    const plannedTargets = excluded.json.planned_changes.map((c) => String(c.target).replace(/\\/g, '/'));
    assert.ok(plannedTargets.some((t) => t.endsWith('claude-user/skills/good-skill/SKILL.md')));
    assert.equal(plannedTargets.some((t) => t.includes('claude-helper-mkt-a/skills/lint')), false);
    assert.equal(plannedTargets.some((t) => t.endsWith('claude-user/mcp_config.json')), false);

    const applied = syncApply(fx, excluded.json.plan_id, ['--sync-exclude', 'plugins,mcp']);
    assert.equal(applied.code, 0, applied.stdout);
    const recorded = readManifest(fx).sync_selection;
    assert.equal(Array.isArray(recorded), true);
    assert.equal(recorded.includes('plugins'), false);
    assert.equal(recorded.includes('mcp'), false);

    const remembered = sync(fx);
    assert.equal(remembered.json.sync_selection.source, 'manifest');
    assert.deepEqual([...remembered.json.sync_selection.excluded].sort(), ['mcp', 'plugins']);

    const reset = sync(fx, ['--sync-preset', 'all']);
    assert.equal(reset.code, 0, reset.stdout);
    assert.equal(reset.json.sync_selection.changed_from_manifest, true);
    const resetTargets = reset.json.planned_changes.map((c) => String(c.target).replace(/\\/g, '/'));
    assert.ok(resetTargets.some((t) => t.includes('claude-helper-mkt-a/skills/lint')));
    assert.ok(resetTargets.some((t) => t.endsWith('claude-user/mcp_config.json')));
    const resetApply = syncApply(fx, reset.json.plan_id, ['--sync-preset', 'all']);
    assert.equal(resetApply.code, 0, resetApply.stdout);
    assert.equal(readManifest(fx).sync_selection, null);
  });
});

test('an excluded group keeps its created files even when their source is gone', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    fs.rmSync(path.join(plugMktB(fx), 'skills', 'format'), { recursive: true, force: true });
    const pluginFile = path.join(fx.geminiConfigDir, 'plugins', 'claude-helper-mkt-b', 'skills', 'format', 'SKILL.md');
    const res = sync(fx, ['--sync-exclude', 'plugins']);
    assert.equal(res.code, 0, res.stdout);
    assert.equal(fs.existsSync(pluginFile), true, 'excluded plugin file must not be removed');
    assert.deepEqual(res.json.sync.removed, []);
    assert.ok((res.json.sync.skipped_by_selection || []).some((item) => samePath(item.target, pluginFile)));
  });
});

test('sync prunes workspace MCP servers whose source is gone and keeps an edited definition', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(path.join(root, 'a'));
    const mcpSource = path.join(fx.repoNormal, '.mcp.json');
    writeJson(mcpSource, {
      mcpServers: {
        alpha: { command: 'node', args: ['alpha.js'] },
        beta: { command: 'node', args: ['beta.js'] },
      },
    });
    migrate(fx, ['--include-repos']);
    const workspaceFile = path.join(fx.repoNormal, '.agents', 'mcp_config.json');
    assert.deepEqual(Object.keys(readJson(workspaceFile).mcpServers).sort(), ['alpha', 'beta']);

    writeJson(mcpSource, { mcpServers: { beta: { command: 'node', args: ['beta.js'] } } });
    const dry = sync(fx);
    assert.equal(dry.code, 0, dry.stdout);
    assert.deepEqual(dry.json.sync.pruned.workspace_mcp_servers.map((p) => p.servers), [['alpha']]);
    assert.ok(dry.json.planned_changes.some((c) => c.type === 'update_file' && samePath(c.target, workspaceFile)));
    const applied = syncApply(fx, dry.json.plan_id);
    assert.equal(applied.code, 0, applied.stdout);
    assert.deepEqual(Object.keys(readJson(workspaceFile).mcpServers), ['beta']);
    assert.deepEqual(readManifest(fx).workspace_mcp_servers.map((rec) => rec.name), ['beta']);

    const fx2 = buildSyntheticFixture(path.join(root, 'b'));
    const source2 = path.join(fx2.repoNormal, '.mcp.json');
    writeJson(source2, { mcpServers: { alpha: { command: 'node', args: ['alpha.js'] }, beta: { command: 'node', args: ['beta.js'] } } });
    migrate(fx2, ['--include-repos']);
    const workspaceFile2 = path.join(fx2.repoNormal, '.agents', 'mcp_config.json');
    const edited = readJson(workspaceFile2);
    edited.mcpServers.alpha.args = ['by-hand.js'];
    writeJson(workspaceFile2, edited);
    writeJson(source2, { mcpServers: { beta: { command: 'node', args: ['beta.js'] } } });
    const kept = sync(fx2);
    assert.equal(kept.code, 0, kept.stdout);
    assert.ok((kept.json.you_check || []).some((item) => item.category === 'sync_prune_kept' && /alpha/.test(item.message)));
    assert.deepEqual(kept.json.planned_changes, []);
    assert.equal(readJson(workspaceFile2).mcpServers.alpha.args[0], 'by-hand.js');
  });
});

test('sync prunes stale legacy registry entries and keeps an edited one', async () => {
  const seedLegacyEntry = (fx, applied, skillsJsonPath, entryPath) => {
    const doc = readJson(skillsJsonPath);
    const entry = { path: entryPath, exclude: [] };
    doc.entries.push(entry);
    writeJson(skillsJsonPath, doc);
    const paths = resolveRuntimePaths({ home: fx.homeDir, geminiConfig: fx.geminiConfigDir });
    const manifest = loadManifest(paths);
    manifest.modified_json_entries.push({ file: skillsJsonPath, path_key: 'entries', entry, created_file: false });
    saveManifest(paths.manifestPath, manifest);
  };

  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const appliedMig = migrate(fx);
    const skillsJson = path.join(fx.geminiConfigDir, 'skills.json');
    const legacyPath = path.join(plugMktB(fx), 'skills').replace(/\\/g, '/');
    seedLegacyEntry(fx, appliedMig, skillsJson, legacyPath);

    const dry = sync(fx);
    assert.equal(dry.code, 0, dry.stdout);
    const removal = dry.json.planned_changes.find((c) => c.type === 'remove_json_entry');
    assert.ok(removal, JSON.stringify(dry.json.planned_changes));
    assert.equal(removal.entries.some((p) => p.includes('mkt-b')), true);
    const applied = syncApply(fx, dry.json.plan_id);
    assert.equal(applied.code, 0, applied.stdout);
    const entries = readJson(skillsJson).entries;
    assert.equal(entries.some((e) => e.path.endsWith('/mkt-b/helper/2.0.0/skills')), false);
    assert.ok(entries.some((e) => e.path === '/foreign/custom/skills'));
    assert.equal(
      readManifest(fx).modified_json_entries.some((e) => e.entry?.path?.includes('mkt-b')),
      false
    );

    const fx2 = buildSyntheticFixture(path.join(root, 'edited'));
    const appliedMig2 = migrate(fx2);
    const skillsJson2 = path.join(fx2.geminiConfigDir, 'skills.json');
    const legacyPath2 = path.join(plugMktB(fx2), 'skills').replace(/\\/g, '/');
    seedLegacyEntry(fx2, appliedMig2, skillsJson2, legacyPath2);
    const doc = readJson(skillsJson2);
    doc.entries.find((e) => e.path.endsWith('/mkt-b/helper/2.0.0/skills')).exclude.push('by-hand');
    writeJson(skillsJson2, doc);
    const kept = sync(fx2);
    assert.equal(kept.code, 0, kept.stdout);
    assert.ok((kept.json.you_check || []).some((item) => item.category === 'sync_prune_kept' && /mkt-b/.test(item.message)));
    assert.equal(readJson(skillsJson2).entries.some((e) => e.path.endsWith('/mkt-b/helper/2.0.0/skills')), true);
  });
});

test('sync removes AGENTS.md reference lines whose Claude source is gone and keeps user lines', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx, ['--include-repos']);
    const agentsMd = path.join(fx.repoNormal, 'AGENTS.md');
    const before = fs.readFileSync(agentsMd, 'utf8');
    assert.match(before, /@\[CLAUDE\.md\]\(CLAUDE\.md\)/);
    fs.rmSync(path.join(fx.repoNormal, 'CLAUDE.md'));
    fs.rmSync(path.join(fx.repoNormal, '.claude', 'CLAUDE.md'));
    const dry = sync(fx);
    assert.equal(dry.code, 0, dry.stdout);
    const removal = dry.json.planned_changes.find((c) => c.type === 'remove_agents_lines');
    assert.ok(removal, JSON.stringify(dry.json.planned_changes));
    assert.ok(removal.lines.includes('@[CLAUDE.md](CLAUDE.md)'));
    const applied = syncApply(fx, dry.json.plan_id);
    assert.equal(applied.code, 0, applied.stdout);
    const after = fs.readFileSync(agentsMd, 'utf8');
    assert.match(after, /Keep this line\./);
    assert.doesNotMatch(after, /@\[CLAUDE\.md\]/);
    assert.doesNotMatch(after, /@\[\.claude\/CLAUDE\.md\]/);
  });
});

test('stale merged permission rules are reported, and pruning them needs the widening flag for deny and ask', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const settingsPath = path.join(root, 'agy-settings.json');
    writeJson(settingsPath, { theme: 'dark' });
    writeJson(path.join(fx.claudeDir, 'settings.json'), {
      permissions: { allow: ['Bash(git status:*)'], deny: ['Bash(rm -rf:*)'] },
    });
    writeJson(path.join(fx.claudeDir, 'settings.local.json'), {});
    migrate(fx, ['--apply-permissions', 'all'], settingsPath);
    const merged = readJson(settingsPath);
    assert.ok(merged.permissions.allow.some((r) => r.startsWith('command(regex:^git status')));
    assert.ok(merged.permissions.deny.some((r) => r.startsWith('command(rm -rf')));

    writeJson(path.join(fx.claudeDir, 'settings.json'), {});
    const reportOnly = sync(fx, [], settingsPath);
    assert.equal(reportOnly.code, 0, reportOnly.stdout);
    assert.ok((reportOnly.json.you_check || []).some((item) => item.category === 'sync_permission_stale'));
    assert.equal(reportOnly.json.planned_changes.some((c) => c.type === 'remove_permission_rules'), false);

    const allowDry = sync(fx, ['--prune-allow-permissions'], settingsPath);
    assert.equal(allowDry.code, 0, allowDry.stdout);
    const allowRemoval = allowDry.json.planned_changes.find((c) => c.type === 'remove_permission_rules');
    assert.ok(allowRemoval && allowRemoval.allow_count > 0);
    assert.equal(allowRemoval.deny_count, 0);
    const allowApplied = syncApply(fx, allowDry.json.plan_id, ['--prune-allow-permissions'], settingsPath);
    assert.equal(allowApplied.code, 0, allowApplied.stdout);
    const afterAllow = readJson(settingsPath);
    assert.equal(afterAllow.theme, 'dark');
    assert.equal((afterAllow.permissions.allow || []).some((r) => r.startsWith('command(regex:^git status')), false);
    assert.ok(afterAllow.permissions.deny.some((r) => r.startsWith('command(rm -rf')));

    const allDry = sync(fx, ['--prune-all-permissions'], settingsPath);
    assert.equal(allDry.code, 0, allDry.stdout);
    assert.ok(
      (allDry.json.compatibility_warnings || []).some((w) => w.category === 'permissions_pruning_widening'),
      JSON.stringify(allDry.json.compatibility_warnings)
    );
    const denyRemoval = allDry.json.planned_changes.find((c) => c.type === 'remove_permission_rules');
    assert.ok(denyRemoval && denyRemoval.deny_count > 0);
    const allApplied = syncApply(fx, allDry.json.plan_id, ['--prune-all-permissions'], settingsPath);
    assert.equal(allApplied.code, 0, allApplied.stdout);
    const afterAll = readJson(settingsPath);
    assert.equal(afterAll.theme, 'dark');
    assert.equal(afterAll.permissions, undefined);
  });
});

test('--register-project includes recorded projects without marking the manifest mixed, and sync keeps its scope lock', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx, ['--register-project', fx.repoNormal]);
    const manifestPath = path.join(fx.geminiRoot, '.claude-agy-migrate', 'manifest.json');
    let manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.migration_options_mixed, false);
    assert.ok(manifest.migration_options.projects.map((p) => path.resolve(p).toLowerCase()).includes(path.resolve(fx.repoNormal).toLowerCase()));

    writeText(
      path.join(fx.repoNormal, '.claude', 'rules', 'team.md'),
      '---\npaths:\n  - "src/**/*.ts"\n---\nTeam rule.\n'
    );
    const secondRepo = path.join(root, 'repos', 'second');
    fs.mkdirSync(path.join(secondRepo, '.git'), { recursive: true });
    writeText(path.join(secondRepo, 'CLAUDE.md'), '# Second repo rules\n');

    const dry2 = runMigrateCli([...baseArgs(fx), '--register-project', secondRepo, '--json']);
    assert.equal(dry2.code, 0, dry2.stdout);
    const targets = dry2.json.planned_changes.map((c) => String(c.target));
    assert.ok(targets.some((t) => isUnderPath(t, fx.repoNormal)), 'previously recorded repo is included in the plan');
    assert.ok(targets.some((t) => isUnderPath(t, secondRepo)), 'newly registered repo is included in the plan');
    const applied2 = runMigrateCli([...baseArgs(fx), '--register-project', secondRepo, '--apply', '--plan-id', dry2.json.plan_id]);
    assert.equal(applied2.code, 0, applied2.stdout);
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.migration_options_mixed, false);
    const both = manifest.migration_options.projects.map((p) => path.resolve(p).toLowerCase());
    assert.ok(both.includes(path.resolve(fx.repoNormal).toLowerCase()));
    assert.ok(both.includes(path.resolve(secondRepo).toLowerCase()));

    fs.rmSync(path.join(fx.repoNormal, '.claude', 'rules', 'team.md'));
    const removal = sync(fx);
    assert.equal(removal.code, 0, removal.stdout);
    assert.ok(
      removal.json.planned_changes.some((c) => c.type === 'remove_file' && String(c.target).replace(/\\/g, '/').includes('.agents/plugins/claude-project/rules/')),
      JSON.stringify(removal.json.planned_changes)
    );

    const refused = sync(fx, ['--register-project', secondRepo]);
    assert.equal(refused.code, 1);
    assert.match(refused.json.error, /remove --register-project/);
  });
});

test('--register-project ignores projects from a tampered manifest when applying', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx, ['--register-project', fx.repoNormal]);
    const evilRepo = path.join(root, 'repos', 'evil');
    fs.mkdirSync(path.join(evilRepo, '.git'), { recursive: true });
    writeText(path.join(evilRepo, 'CLAUDE.md'), '# Injected\n');
    const manifestPath = path.join(fx.geminiRoot, '.claude-agy-migrate', 'manifest.json');
    const manifest = readJson(manifestPath);
    manifest.migration_options.projects.push(evilRepo);
    writeJson(manifestPath, manifest);

    const secondRepo = path.join(root, 'repos', 'second');
    fs.mkdirSync(path.join(secondRepo, '.git'), { recursive: true });
    writeText(path.join(secondRepo, 'CLAUDE.md'), '# Second\n');
    const dry = runMigrateCli([...baseArgs(fx), '--register-project', secondRepo, '--json']);
    assert.equal(dry.code, 0, dry.stdout);
    assert.equal(dry.json.planned_changes.some((c) => isUnderPath(c.target, evilRepo)), false, 'unverified manifest project is not planned');

    const applied = runMigrateCli([...baseArgs(fx), '--register-project', secondRepo, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);
    const recorded = readJson(manifestPath);
    const projects = recorded.migration_options.projects.map((project) => canonicalPath(project));
    assert.equal(projects.includes(canonicalPath(evilRepo)), false, 'tampered project is not re-signed');
    assert.ok(projects.includes(canonicalPath(secondRepo)));
  });
});

test('sync skips all source-gone pruning when a Claude source cannot be read', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const mcpSource = path.join(fx.repoNormal, '.mcp.json');
    writeJson(mcpSource, {
      mcpServers: {
        alpha: { command: 'node', args: ['alpha.js'] },
        beta: { command: 'node', args: ['beta.js'] },
      },
    });
    migrate(fx, ['--include-repos', '--apply-permissions', 'all']);
    const workspaceFile = path.join(fx.repoNormal, '.agents', 'mcp_config.json');
    assert.deepEqual(Object.keys(readJson(workspaceFile).mcpServers).sort(), ['alpha', 'beta']);

    writeText(mcpSource, '{not json');
    writeText(path.join(fx.claudeDir, 'settings.json'), '{not json');
    const dry = sync(fx, ['--prune-all-permissions']);
    assert.equal(dry.code, 0, dry.stdout);
    assert.deepEqual(dry.json.sync.pruned.workspace_mcp_servers, []);
    assert.deepEqual(dry.json.sync.pruned.registry_entries, []);
    assert.deepEqual(dry.json.sync.pruned.permission_rules, { allow: [], ask: [], deny: [] });
    assert.deepEqual(dry.json.sync.pruned.agents_lines, []);
    assert.equal(dry.json.planned_changes.some((c) => c.type === 'remove_permission_rules'), false);
    assert.equal(dry.json.planned_changes.some((c) => String(c.target) === workspaceFile), false);
    const guard = (dry.json.you_check || []).find((item) => item.category === 'sync_prune_unreadable_sources');
    assert.ok(guard, JSON.stringify(dry.json.you_check));
    assert.match(guard.message, /\.mcp\.json/);
    assert.match(guard.message, /settings\.json/);
    assert.deepEqual(Object.keys(readJson(workspaceFile).mcpServers).sort(), ['alpha', 'beta']);
  });
});

test('sync selection excludes hook bridge files and plugin hooks when hooks are excluded', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);
    writeText(
      path.join(fx.plugMktA, 'skills', 'lint', 'SKILL.md'),
      '---\nname: lint\ndescription: Lint helper A changed.\n---\n'
    );
    const settingsPath = path.join(fx.claudeDir, 'settings.json');
    const settings = readJson(settingsPath);
    settings.hooks.PreToolUse[0].hooks[0].command = 'echo changed-pre';
    writeJson(settingsPath, settings);

    const dry = sync(fx, ['--sync-exclude', 'hooks']);
    assert.equal(dry.code, 0, dry.stdout);
    const targets = dry.json.planned_changes.map((c) => String(c.target).replace(/\\/g, '/'));
    assert.ok(targets.some((t) => t.includes('claude-helper-mkt-a/skills/lint/SKILL.md')));
    assert.equal(targets.some((t) => t.includes('hook-bridge.mjs') || t.includes('hook-bridge.json') || t.includes('hooks.proposed.json')), false, JSON.stringify(targets));
    const applied = syncApply(fx, dry.json.plan_id, ['--sync-exclude', 'hooks']);
    assert.equal(applied.code, 0, applied.stdout);
    const bridge = readJson(path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'hook-bridge.json'));
    assert.ok(Object.values(bridge.hooks).some((entry) => entry.command === 'echo pre'));
    assert.equal(Object.values(bridge.hooks).some((entry) => entry.command === 'echo changed-pre'), false);

    const onlyPlugins = sync(fx, ['--sync-only', 'plugins']);
    assert.equal(onlyPlugins.code, 0, onlyPlugins.stdout);
    const onlyTargets = onlyPlugins.json.planned_changes.map((c) => String(c.target).replace(/\\/g, '/'));
    assert.equal(onlyTargets.some((t) => t.includes('hook-bridge') || t.includes('hooks.proposed.json')), false);
  });
});

test('sync infers legacy categories for category-less manifest records under partial selection', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const dupContent = '---\nname: dup-skill\ndescription: Native duplicate skill.\n---\n';
    const keepContent = '---\nname: keep\ndescription: Third-party plugin skill.\n---\n';

    // Run a baseline migration first so the manifest is HMAC-signed and complete.
    migrate(fx);

    // Place a duplicate skill natively in ~/.agents/skills AND inside claude-user/skills,
    // plus an unrelated claude-other-mkt plugin skill, and record both WITHOUT `category`.
    const nativeDupDir = path.join(fx.homeDir, '.agents', 'skills', 'dup-skill');
    const claudeDupDir = path.join(fx.claudeDir, 'skills', 'dup-skill');
    const migratedDupDir = path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'skills', 'dup-skill');
    const migratedDupFile = path.join(migratedDupDir, 'SKILL.md');
    const keepPluginDir = path.join(fx.geminiConfigDir, 'plugins', 'claude-other-mkt', 'skills', 'keep');
    const keepPluginFile = path.join(keepPluginDir, 'SKILL.md');
    writeText(path.join(nativeDupDir, 'SKILL.md'), dupContent);
    writeText(path.join(claudeDupDir, 'SKILL.md'), dupContent);
    writeText(migratedDupFile, dupContent);
    writeText(keepPluginFile, keepContent);

    const paths = resolveRuntimePaths({ home: fx.homeDir, geminiConfig: fx.geminiConfigDir });
    const manifest = loadManifest(paths);
    manifest.created_dirs.push(migratedDupDir, keepPluginDir);
    manifest.created_files.push(
      { path: migratedDupFile, sha256: sha256Hex(Buffer.from(dupContent, 'utf8')) },
      { path: keepPluginFile, sha256: sha256Hex(Buffer.from(keepContent, 'utf8')) },
    );
    saveManifest(paths.manifestPath, manifest);

    const dry = sync(fx, ['--sync-exclude', 'plugins']);
    assert.equal(dry.code, 0, dry.stdout);
    const removedTargets = (dry.json.sync.removed || []).map((r) => String(r.target).replace(/\\/g, '/'));
    const skippedTargets = (dry.json.sync.skipped_by_selection || []).map((r) => String(r.target).replace(/\\/g, '/'));
    assert.ok(removedTargets.some((t) => t.endsWith('plugins/claude-user/skills/dup-skill/SKILL.md')), JSON.stringify(removedTargets));
    assert.equal(removedTargets.some((t) => t.includes('claude-other-mkt')), false, JSON.stringify(removedTargets));
    assert.ok(skippedTargets.some((t) => t.endsWith('plugins/claude-other-mkt/skills/keep/SKILL.md')), JSON.stringify(skippedTargets));

    const applied = syncApply(fx, dry.json.plan_id, ['--sync-exclude', 'plugins']);
    assert.equal(applied.code, 0, applied.stdout);
    assert.equal(fs.existsSync(migratedDupFile), false);
    assert.equal(fs.existsSync(migratedDupDir), false);
    assert.equal(fs.existsSync(keepPluginFile), true);
  });
});

test('sync keeps active plugin markers and selected enabled_hooks out of skipped_by_selection', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);

    const paths = resolveRuntimePaths({ home: fx.homeDir, geminiConfig: fx.geminiConfigDir });
    const manifest = loadManifest(paths);
    const hooksJsonPath = userPlugin(fx, 'hooks.json');
    const hooksJsonText = JSON.stringify({ 'claude-user': { enabled: true } }, null, 2);
    writeText(hooksJsonPath, hooksJsonText);

    const otherPluginDir = path.join(fx.geminiConfigDir, 'plugins', 'claude-other-mkt', 'skills', 'keep');
    const otherPluginFile = path.join(otherPluginDir, 'SKILL.md');
    const otherContent = '---\nname: keep\ndescription: Third-party plugin skill.\n---\n';
    writeText(otherPluginFile, otherContent);

    manifest.created_dirs.push(otherPluginDir);
    manifest.created_files.push(
      { path: hooksJsonPath, sha256: sha256Hex(Buffer.from(hooksJsonText, 'utf8')), category: 'enabled_hooks' },
      { path: otherPluginFile, sha256: sha256Hex(Buffer.from(otherContent, 'utf8')), category: 'claude_plugin' },
    );
    saveManifest(paths.manifestPath, manifest);

    const excludePlugins = sync(fx, ['--sync-exclude', 'plugins']);
    assert.equal(excludePlugins.code, 0, excludePlugins.stdout);
    const skippedExPlugins = (excludePlugins.json.sync.skipped_by_selection || []).map((r) => String(r.target).replace(/\\/g, '/'));
    const removedExPlugins = (excludePlugins.json.sync.removed || []).map((r) => String(r.target).replace(/\\/g, '/'));
    assert.equal(skippedExPlugins.some((t) => t.endsWith('plugins/claude-user/plugin.json')), false, JSON.stringify(skippedExPlugins));
    assert.equal(skippedExPlugins.some((t) => t.endsWith('plugins/claude-user/assets/logo.png')), false, JSON.stringify(skippedExPlugins));
    assert.equal(skippedExPlugins.some((t) => t.endsWith('plugins/claude-user/hooks.json')), false, JSON.stringify(skippedExPlugins));
    assert.equal(removedExPlugins.some((t) => t.endsWith('plugins/claude-user/hooks.json')), false, JSON.stringify(removedExPlugins));
    assert.ok(skippedExPlugins.some((t) => t.endsWith('plugins/claude-other-mkt/skills/keep/SKILL.md')), JSON.stringify(skippedExPlugins));

    const excludeHooks = sync(fx, ['--sync-exclude', 'hooks']);
    assert.equal(excludeHooks.code, 0, excludeHooks.stdout);
    const skippedExHooks = (excludeHooks.json.sync.skipped_by_selection || []).map((r) => String(r.target).replace(/\\/g, '/'));
    assert.ok(skippedExHooks.some((t) => t.endsWith('plugins/claude-user/hooks.json')), JSON.stringify(skippedExHooks));

    const onlySettings = sync(fx, ['--sync-only', 'settings']);
    assert.equal(onlySettings.code, 0, onlySettings.stdout);
    const skippedSettings = (onlySettings.json.sync.skipped_by_selection || []).map((r) => String(r.target).replace(/\\/g, '/'));
    assert.ok(skippedSettings.some((t) => t.endsWith('plugins/claude-user/plugin.json')), JSON.stringify(skippedSettings));
    assert.equal(fs.existsSync(userPlugin(fx, 'plugin.json')), true);
  });
});

test('sync prunes verified native skill duplicates under mixed or edited manifests and keeps diverged, non-duplicate, and unverified records', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx, ['--include-repos']);

    const dupContent = '---\nname: dup-skill\ndescription: Native duplicate skill.\n---\n';
    const driftedOldContent = '---\nname: dup-skill\ndescription: Earlier copy.\n---\n';
    const extraContent = 'Diverged extra content.\n';
    const nonDupContent = '---\nname: non-dup\ndescription: Migrated only.\n---\n';
    const projDupContent = '---\nname: proj-dup\ndescription: Project duplicate skill.\n---\n';

    const nativeDupDir = path.join(fx.homeDir, '.agents', 'skills', 'dup-skill');
    const migratedDupDir = userPlugin(fx, 'skills', 'dup-skill');
    const migratedDupFile = path.join(migratedDupDir, 'SKILL.md');
    const migratedExtraFile = path.join(migratedDupDir, 'extra.md');
    const nonDupDir = userPlugin(fx, 'skills', 'non-dup');
    const nonDupFile = path.join(nonDupDir, 'SKILL.md');

    const projNativeDupDir = path.join(fx.repoNormal, '.agents', 'skills', 'proj-dup');
    const projMigratedDupDir = path.join(fx.repoNormal, '.agents', 'plugins', 'claude-project', 'skills', 'proj-dup');
    const projMigratedDupFile = path.join(projMigratedDupDir, 'SKILL.md');

    writeText(path.join(nativeDupDir, 'SKILL.md'), dupContent);
    writeText(migratedDupFile, dupContent);
    writeText(migratedExtraFile, extraContent);
    writeText(nonDupFile, nonDupContent);
    writeText(path.join(projNativeDupDir, 'SKILL.md'), projDupContent);
    writeText(projMigratedDupFile, projDupContent);

    const paths = resolveRuntimePaths({ home: fx.homeDir, geminiConfig: fx.geminiConfigDir });
    const manifest = loadManifest(paths);
    manifest.migration_options_mixed = true;
    manifest.created_dirs.push(migratedDupDir, nonDupDir, projMigratedDupDir);
    manifest.created_files.push(
      // Recorded hash intentionally differs from disk to simulate an edited/drifted copy
      // that matches ~/.agents/skills byte-for-byte.
      { path: migratedDupFile, sha256: sha256Hex(Buffer.from(driftedOldContent, 'utf8')), category: 'standalone_skill' },
      { path: migratedExtraFile, sha256: sha256Hex(Buffer.from(extraContent, 'utf8')), category: 'standalone_skill' },
      { path: nonDupFile, sha256: sha256Hex(Buffer.from(nonDupContent, 'utf8')), category: 'standalone_skill' },
      { path: projMigratedDupFile, sha256: sha256Hex(Buffer.from(projDupContent, 'utf8')), category: 'project_skill' },
    );
    saveManifest(paths.manifestPath, manifest);

    const dry = sync(fx);
    assert.equal(dry.code, 0, dry.stdout);
    const removed = dry.json.sync.removed || [];
    const kept = (dry.json.sync.source_removed_kept || []).map((r) => String(r.target).replace(/\\/g, '/'));

    const globalDupRemoval = removed.find((r) => samePath(r.target, migratedDupFile));
    assert.ok(globalDupRemoval, JSON.stringify(removed));
    assert.equal(globalDupRemoval.duplicate_native_skill, '~/.agents/skills');

    const projDupRemoval = removed.find((r) => samePath(r.target, projMigratedDupFile));
    assert.ok(projDupRemoval, JSON.stringify(removed));
    assert.equal(projDupRemoval.duplicate_native_skill, '.agents/skills');

    assert.equal(removed.some((r) => samePath(r.target, migratedExtraFile)), false, JSON.stringify(removed));
    assert.equal(removed.some((r) => samePath(r.target, nonDupFile)), false, JSON.stringify(removed));
    assert.ok(kept.some((t) => samePath(t, migratedExtraFile)), JSON.stringify(kept));
    assert.ok(kept.some((t) => samePath(t, nonDupFile)), JSON.stringify(kept));

    const applied = syncApply(fx, dry.json.plan_id);
    assert.equal(applied.code, 0, applied.stdout);
    assert.ok(applied.json.backup_dir && fs.existsSync(applied.json.backup_dir));
    assert.equal(fs.existsSync(migratedDupFile), false);
    assert.equal(fs.existsSync(projMigratedDupFile), false);
    assert.equal(fs.existsSync(projMigratedDupDir), false);
    assert.equal(fs.existsSync(migratedExtraFile), true);
    assert.equal(fs.existsSync(nonDupFile), true);
  });
});

test('sync refuses to remove even a byte-for-byte native skill duplicate when the manifest record is unverified', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    migrate(fx);

    const dupContent = '---\nname: unverified-dup\ndescription: Native duplicate skill.\n---\n';
    const nativeDupDir = path.join(fx.homeDir, '.agents', 'skills', 'unverified-dup');
    const migratedDupDir = userPlugin(fx, 'skills', 'unverified-dup');
    const migratedDupFile = path.join(migratedDupDir, 'SKILL.md');
    writeText(path.join(nativeDupDir, 'SKILL.md'), dupContent);
    writeText(migratedDupFile, dupContent);

    const paths = resolveRuntimePaths({ home: fx.homeDir, geminiConfig: fx.geminiConfigDir });
    const manifest = loadManifest(paths);
    manifest.created_dirs.push(migratedDupDir);
    manifest.created_files.push({
      path: migratedDupFile,
      sha256: sha256Hex(Buffer.from(dupContent, 'utf8')),
      category: 'standalone_skill',
      unverified: true,
    });
    // Tamper the manifest MAC directly so records are untrusted.
    const raw = JSON.parse(JSON.stringify(manifest));
    raw.mac = '0'.repeat(64);
    fs.writeFileSync(paths.manifestPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');

    const dry = sync(fx);
    assert.equal(dry.code, 0, dry.stdout);
    assert.equal((dry.json.sync.removed || []).some((r) => samePath(r.target, migratedDupFile)), false, JSON.stringify(dry.json.sync.removed));
    assert.ok((dry.json.sync.source_removed_kept || []).some((r) => samePath(r.target, migratedDupFile)), JSON.stringify(dry.json.sync.source_removed_kept));
    assert.equal(fs.existsSync(migratedDupFile), true);
  });
});
