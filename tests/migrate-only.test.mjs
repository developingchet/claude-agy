// --only: what each group plans, and --sync after a migration limited with it.

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { buildMigrationPlan, encodeClaudeProjectPath, parseCliArgs } from '../scripts/migrate.mjs';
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

const MARKERS = ['claude_user_plugin', 'claude_project_plugin'];
const GROUPS = ['skills', 'commands', 'rules', 'claude_md', 'agents', 'mcp', 'plugins', 'hooks', 'permissions', 'memory'];

// A fixture with at least one asset for every --only group.
function buildFullFixture(root) {
  const fx = buildSyntheticFixture(root);
  writeText(path.join(fx.claudeDir, 'commands', 'review.md'), 'Review.\n');
  writeText(path.join(fx.claudeDir, 'rules', 'style.md'), 'Use tabs.\n');
  writeText(path.join(fx.claudeDir, 'agents', 'planner.md'), '---\nname: planner\n---\nPlan.\n');
  writeText(path.join(fx.claudeDir, 'projects', encodeClaudeProjectPath(fx.homeDir), 'memory', 'MEMORY.md'), 'Remember.\n');
  writeText(path.join(fx.repoNormal, '.claude', 'rules', 'always.md'), 'Always.\n');
  writeText(path.join(fx.repoNormal, '.claude', 'rules', 'scoped.md'), '---\npaths: src/**\n---\nScoped.\n');
  writeText(path.join(fx.repoNormal, '.claude', 'commands', 'ship.md'), 'Ship.\n');
  writeText(path.join(fx.repoNormal, '.claude', 'agents', 'helper.md'), '---\nname: helper\n---\nHelp.\n');
  writeJson(path.join(fx.repoNormal, '.mcp.json'), { mcpServers: { docs: { command: 'node' } } });
  return fx;
}

function planWith(fx, flags) {
  return buildMigrationPlan(parseCliArgs(fixtureArgs(
    fx,
    '--gemini-settings', path.join(fx.geminiRoot, 'antigravity-cli', 'settings.json'),
    '--include-repos', '--include-agents', '--include-user-memory', ...flags,
  )));
}

function stagedCategories(plan) {
  return new Set(Object.values(plan.operations).flat().flatMap((op) => op.line_categories || [op.category]));
}

test('every --only group plans its own assets, and every staged category belongs to a group', async () => {
  await withTempDir(async (root) => {
    const fx = buildFullFixture(root);
    const grouped = new Set(MARKERS);
    const scopes = [
      ['--apply-permissions', 'deny-ask'],
      ['--apply-permissions', 'deny-ask', '--experimental-json-registry', '--agents-mode', 'link'],
    ];
    for (const scope of scopes) {
      for (const group of GROUPS) {
        const plan = planWith(fx, [...scope, '--only', group]);
        const found = [...stagedCategories(plan)].filter((category) => !MARKERS.includes(category));
        assert.ok(found.length > 0, `--only ${group} plans nothing`);
        for (const category of found) grouped.add(category);
      }
      for (const category of stagedCategories(planWith(fx, scope))) {
        assert.ok(grouped.has(category), `${category} belongs to no --only group`);
      }
    }
  });
});

test('--only splits the AGENTS.md references between the rules and claude_md groups', async () => {
  await withTempDir(async (root) => {
    const fx = buildFullFixture(root);
    const planned = (group) => {
      const plan = planWith(fx, ['--only', group]);
      const row = plan.parity_matrix.find((item) => item.asset === group);
      return { lines: plan.operations.agents_md_appends.flatMap((append) => append.lines), count: row.planned };
    };
    assert.deepEqual(planned('rules'), { lines: ['@[.claude/rules/always.md](.claude/rules/always.md)'], count: 3 });
    assert.deepEqual(planned('claude_md').lines, ['@[CLAUDE.md](CLAUDE.md)', '@[.claude/CLAUDE.md](.claude/CLAUDE.md)']);
  });
});

test('--only shows no review items about groups it leaves out', async () => {
  await withTempDir(async (root) => {
    const fx = buildFullFixture(root);
    const mentions = (flags) => planWith(fx, flags).you_check.some((item) => /proposed-permissions\.json/.test(item.message));
    assert.equal(mentions(['--only', 'skills']), false);
    assert.equal(mentions(['--only', 'permissions']), true);
  });
});

test('sync after a migration limited with --only changes nothing, run after run', async () => {
  for (const only of ['skills', 'skills,mcp', 'rules', 'plugins']) {
    await withTempDir(async (root) => {
      const fx = buildFullFixture(root);
      dryRunAndApply(fixtureArgs(fx, '--include-repos', '--only', only));
      const before = walkFiles(fx.geminiConfigDir);
      for (let run = 0; run < 3; run += 1) {
        const { dry } = dryRunAndApply(fixtureArgs(fx, '--sync'));
        assert.deepEqual(dry.planned_changes, [], `--only ${only}, sync ${run + 1}`);
        assert.deepEqual(dry.sync.source_removed_kept, []);
      }
      assert.deepEqual(walkFiles(fx.geminiConfigDir), before);
    });
  }
});

test('sync after --only does not take an edited plugin manifest for one whose source is gone', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    dryRunAndApply(fixtureArgs(fx, '--only', 'skills'));
    writeJson(path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'plugin.json'), { name: 'claude-user', version: '1.0.0' });
    const res = runMigrateCli(fixtureArgs(fx, '--sync'));
    assert.deepEqual(res.json.planned_changes, []);
    assert.deepEqual(res.json.sync.source_removed_kept, []);
  });
});
