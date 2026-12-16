// Migration planning: dry-run determinism, plan_id confirmation, --only, parity matrix and output.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { renderMigrationOutput, shellQuote } from '../scripts/lib/migrate/output.mjs';
import { parseCliArgs } from '../scripts/migrate.mjs';
import {
  buildSyntheticFixture,
  runMigrateCli,
  walkFiles,
  withTempDir,
  writeJson,
  writeText,
} from './helpers/migrate-fixtures.mjs';

// ---------------------------------------------------------------------------
// 1. Dry-run default writes ZERO files & emits deterministic 8-hex plan_id
// ---------------------------------------------------------------------------
test('migrate 1: dry-run default writes zero files and emits deterministic 8-hex plan_id', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const beforeGeminiFiles = walkFiles(fx.geminiRoot);
    const beforeAgentsMd = fs.readFileSync(path.join(fx.repoNormal, 'AGENTS.md'), 'utf8');

    const baseArgs = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--include-repos'];
    const r1 = runMigrateCli(baseArgs);
    const r2 = runMigrateCli(baseArgs);

    assert.equal(r1.code, 0, `Dry-run 1 failed: ${r1.stdout} ${r1.stderr}`);
    assert.equal(r2.code, 0, `Dry-run 2 failed: ${r2.stdout} ${r2.stderr}`);
    assert.equal(r1.json?.ok, true);
    assert.equal(r1.json?.mode, 'dry-run');
    assert.match(r1.json?.plan_id ?? '', /^[0-9a-f]{8}$/);
    assert.equal(r1.json?.plan_id, r2.json?.plan_id, 'Dry-run plan_id must be deterministic across identical runs');
    assert.ok((r1.json?.planned_changes?.length ?? 0) > 0);

    // Zero filesystem mutations during dry-run
    assert.deepEqual(walkFiles(fx.geminiRoot), beforeGeminiFiles);
    assert.equal(fs.readFileSync(path.join(fx.repoNormal, 'AGENTS.md'), 'utf8'), beforeAgentsMd);
    assert.equal(fs.existsSync(path.join(fx.repoCircular, 'AGENTS.md')), false);
  });
});

// ---------------------------------------------------------------------------
// 2. --apply without --plan-id or with wrong --plan-id exits 1 & writes nothing
// ---------------------------------------------------------------------------
test('migrate 2: --apply without --plan-id or with wrong --plan-id exits 1 without writing anything', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const beforeGeminiFiles = walkFiles(fx.geminiRoot);
    const baseArgs = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--include-repos'];

    const noId = runMigrateCli([...baseArgs, '--apply']);
    assert.equal(noId.code, 1);
    assert.equal(noId.json?.ok, false);
    assert.match(noId.json?.error ?? '', /plan-id/i);
    assert.deepEqual(walkFiles(fx.geminiRoot), beforeGeminiFiles);

    const wrongId = runMigrateCli([...baseArgs, '--apply', '--plan-id', 'deadbeef']);
    assert.equal(wrongId.code, 1);
    assert.equal(wrongId.json?.ok, false);
    assert.match(wrongId.json?.error ?? '', /mismatch/i);
    assert.deepEqual(walkFiles(fx.geminiRoot), beforeGeminiFiles);
  });
});

// ---------------------------------------------------------------------------
// 13. parity_matrix sync_mode verification across all 12 asset categories
// ---------------------------------------------------------------------------
test('migrate 13: parity_matrix emits valid sync_mode across all 12 asset categories', async () => {
  const VALID_SYNC_MODES = new Set([
    'live_pointer',
    'live_runtime_sync',
    'generated_adapter',
    'snapshot_copy',
    'opt_in_available',
    'intentionally_skipped',
  ]);
  const EXPECTED_ASSETS = [
    'skills',
    'commands',
    'rules',
    'claude_md',
    'mcp_servers',
    'plugins',
    'agents',
    'user_memory',
    'hooks',
    'permissions',
    'credentials',
    'sessions',
  ];

  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);

    // Default (--apply-permissions off)
    const dryDefault = runMigrateCli(['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir]);
    assert.equal(dryDefault.code, 0);
    const matrix = dryDefault.json?.parity_matrix;
    assert.equal(Array.isArray(matrix), true);
    assert.deepEqual(matrix.map((m) => m.asset), EXPECTED_ASSETS);
    for (const row of matrix) {
      assert.ok(VALID_SYNC_MODES.has(row.sync_mode), `Invalid sync_mode "${row.sync_mode}" for ${row.asset}`);
    }

    const byAsset = Object.fromEntries(matrix.map((m) => [m.asset, m]));
    assert.equal(byAsset.skills.sync_mode, 'snapshot_copy');
    assert.match(byAsset.skills.note, /--experimental-json-registry/);
    assert.equal(byAsset.commands.sync_mode, 'generated_adapter');
    assert.equal(byAsset.rules.sync_mode, 'live_pointer');
    assert.equal(byAsset.claude_md.sync_mode, 'live_pointer');
    assert.equal(byAsset.mcp_servers.sync_mode, 'snapshot_copy');
    assert.equal(byAsset.plugins.sync_mode, 'snapshot_copy');
    assert.equal(byAsset.agents.sync_mode, 'opt_in_available');
    assert.equal(byAsset.user_memory.sync_mode, 'opt_in_available');
    assert.equal(byAsset.hooks.sync_mode, 'generated_adapter');
    assert.equal(byAsset.permissions.sync_mode, 'live_runtime_sync');
    assert.match(byAsset.permissions.note, /userConfig\.sync_claude_permissions/);
    assert.equal(byAsset.credentials.sync_mode, 'intentionally_skipped');
    assert.equal(byAsset.sessions.sync_mode, 'intentionally_skipped');

    // Opt-in flags change sync_mode accurately
    const dryOptIn = runMigrateCli([
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--include-agents', '--agents-mode', 'link',
      '--include-user-memory',
      '--apply-permissions', 'deny-ask',
      '--experimental-json-registry',
    ]);
    assert.equal(dryOptIn.code, 0);
    const byAssetOpt = Object.fromEntries(dryOptIn.json.parity_matrix.map((m) => [m.asset, m]));
    assert.equal(byAssetOpt.skills.sync_mode, 'live_pointer');
    assert.equal(byAssetOpt.plugins.sync_mode, 'live_pointer');
    assert.equal(byAssetOpt.agents.sync_mode, 'live_pointer');
    assert.equal(byAssetOpt.user_memory.sync_mode, 'snapshot_copy');
    assert.equal(byAssetOpt.permissions.sync_mode, 'generated_adapter');

    // --agents-mode link downgrades without the opt-in registry.
    const dryLinkDowngrade = runMigrateCli([
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--agents-mode', 'link',
    ]);
    assert.equal(dryLinkDowngrade.code, 0);
    const byAssetLink = Object.fromEntries(dryLinkDowngrade.json.parity_matrix.map((m) => [m.asset, m]));
    assert.equal(byAssetLink.plugins.sync_mode, 'snapshot_copy');
    assert.equal(byAssetLink.agents.sync_mode, 'generated_adapter');
    assert.ok(dryLinkDowngrade.json.compatibility_warnings.some((w) => w.category === 'agents_mode'));
  });
});

test('migrate 18b: --json omits file contents so MCP secrets do not reach stdout', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    writeJson(path.join(fx.repoNormal, '.mcp.json'), {
      mcpServers: {
        'secret-srv': {
          command: 'node',
          args: ['server.js'],
          env: { SERVICE_TOKEN: 'super-secret-value' },
        },
      },
    });
    const dry = runMigrateCli([
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--include-repos',
      '--json',
    ]);
    assert.equal(dry.code, 0, `Dry failed: ${dry.stdout}`);
    assert.equal(dry.stdout.includes('super-secret-value'), false, 'Secret values must not appear on stdout');
    for (const file of dry.json?.operations?.files_to_write || []) {
      assert.equal(Object.prototype.hasOwnProperty.call(file, 'content'), false, 'files_to_write entries must not carry content');
      assert.equal(typeof file.sha256, 'string', 'files_to_write entries must carry a content hash instead');
    }
  });
});

test('migrate 18c: next_command carries --experimental-json-registry', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const dry = runMigrateCli([
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--experimental-json-registry',
    ]);
    assert.equal(dry.code, 0, `Dry failed: ${dry.stdout}`);
    const nextCommand = dry.json?.next_command ?? '';
    assert.match(nextCommand, /--experimental-json-registry/);
    assert.match(nextCommand, /^node '/, 'next_command must quote the script path for PowerShell and POSIX shells');
    assert.ok(nextCommand.includes('migrate.mjs'));
    assert.ok(nextCommand.includes(`--home '`), 'next_command must quote path arguments');
  });
});

test('migrate 18d: plan_id mismatch returns the current plan and its next command', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, `Dry failed: ${dry.stdout}`);
    const planId = dry.json?.plan_id;
    assert.match(planId ?? '', /^[0-9a-f]{8}$/);
    const wrongId = planId === 'deadbeef' ? '00000000' : 'deadbeef';
    const failed = runMigrateCli([...args, '--apply', '--plan-id', wrongId]);
    assert.equal(failed.code, 1);
    assert.equal(failed.json?.expected_plan_id, planId);
    assert.equal(failed.json?.plan_id, planId);
    assert.ok(failed.json?.current_plan_summary, 'mismatch output must include the current plan summary');
    assert.ok((failed.json?.next_command ?? '').includes(`--plan-id ${planId}`));
  });
});

test('migrate 21: --only filters categories and specific flags imply their include flags', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    writeText(
      path.join(fx.claudeDir, 'agents', 'planner.md'),
      '---\nname: planner\ndescription: Plan work\nmodel: opus\n---\nPlan.\n',
    );
    const base = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--json'];

    const onlySkills = runMigrateCli([...base, '--only', 'skills']);
    assert.equal(onlySkills.code, 0, onlySkills.stdout);
    const skillCategories = new Set([
      'standalone_skill', 'skill_frontmatter', 'skill_missing_manifest', 'skill_symlink',
      'plugin_skill', 'plugin_skill_frontmatter',
    ]);
    const skillOps = [
      ...(onlySkills.json?.operations?.files_to_write || []),
      ...(onlySkills.json?.operations?.copied_plugin_files || []),
    ];
    for (const file of skillOps) {
      if (['claude_user_plugin', 'claude_plugin'].includes(file.category)) {
        assert.ok(skillOps.some((artifact) => artifact.target?.startsWith(path.dirname(file.path) + path.sep)));
      } else {
        assert.ok(skillCategories.has(file.category), `--only skills emitted ${file.category}`);
      }
    }
    assert.ok(skillOps.some((op) => op.category === 'claude_user_plugin'), 'AGY needs a discovery manifest for standalone skills');

    const byProject = runMigrateCli([...base, '--project', fx.repoNormal]);
    assert.equal(byProject.code, 0, byProject.stdout);
    assert.ok(
      (byProject.json?.planned_changes || []).some((c) => String(c.target).includes('app-one')),
      '--project must imply --include-repos and plan project assets',
    );
    assert.equal(
      (byProject.json?.compatibility_warnings || []).some((w) => /without --include-repos/.test(w.message)),
      false,
    );

    const byAgentsMode = runMigrateCli([...base, '--agents-mode', 'convert']);
    assert.equal(byAgentsMode.code, 0, byAgentsMode.stdout);
    assert.ok(
      (byAgentsMode.json?.operations?.files_to_write || []).some((f) => f.category === 'custom_agent'),
      '--agents-mode must imply --include-agents',
    );

    writeJson(path.join(fx.repoNormal, '.mcp.json'), {
      mcpServers: { workspace_docs: { command: 'node', args: ['docs-server.mjs'] } },
    });
    const onlyMcp = runMigrateCli([...base, '--only', 'mcp', '--project', fx.repoNormal]);
    assert.equal(onlyMcp.code, 0, onlyMcp.stdout);
    assert.ok(
      (onlyMcp.json?.operations?.files_to_write || []).some((f) => f.category === 'workspace_mcp'),
      '--only mcp must include workspace-scoped MCP config writes',
    );
    assert.equal(
      (onlyMcp.json?.operations?.files_to_write || []).some((f) => f.category === 'standalone_skill'),
      false,
      '--only mcp must not emit unrelated skill writes',
    );

    const badOnly = runMigrateCli([...base, '--only', 'nonsense']);
    assert.equal(badOnly.code, 1);
    assert.match(badOnly.json?.error ?? '', /Invalid --only category/);
  });
});

test('migrate 24: every documented CLI flag parses', () => {
  const status = parseCliArgs(['--status']);
  assert.equal(status.status, true);
  assert.equal(parseCliArgs(['--human']).human, true);
  assert.deepEqual([...parseCliArgs(['--only', 'skills,rules,agents']).only].sort(), ['agents', 'rules', 'skills']);
  assert.equal(parseCliArgs(['--restore', '20260101-000000-000']).restore, '20260101-000000-000');
  const project = parseCliArgs(['--project', '.']);
  assert.equal(project.includeRepos, true, '--project must imply --include-repos');
  const agentsMode = parseCliArgs(['--agents-mode', 'convert']);
  assert.equal(agentsMode.includeAgents, true, '--agents-mode must imply --include-agents');
  assert.equal(parseCliArgs(['--json']).json, true);
  assert.equal(parseCliArgs(['--experimental-json-registry']).experimentalJsonRegistry, true);
  assert.equal(parseCliArgs(['--use-native-import']).useNativeImport, true);
  assert.throws(() => parseCliArgs(['--source-of-truth', 'claude']), /Unknown option/);
});

test('migrate 23: --human prints readable text and never JSON', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const human = runMigrateCli([
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--human',
    ]);
    assert.equal(human.code, 0, human.stdout);
    assert.equal(human.json, null, '--human output must not be JSON');
    assert.match(human.stdout, /Migration DRY-RUN complete/);
    assert.match(human.stdout, /Plan ID|plan_id|To apply after review/);
  });
});

test('migrate --help lists every output and help option the parser accepts', () => {
  const res = runMigrateCli(['--help']);
  assert.equal(res.code, 0, res.stderr);
  for (const flag of ['--json', '--human', '--help', '-h']) {
    assert.match(res.stdout, new RegExp(`^  ${flag}(?![\\w-])|, ${flag}(?![\\w-])`, 'm'), `--help lists ${flag}`);
  }
  assert.equal(parseCliArgs(['--human']).human, true);
});

test('partial migration terminal output identifies completed work, backup and scoped status command', () => {
  const options = { human: true, home: 'fixture home', geminiConfig: 'fixture config' };
  for (const backupField of ['backup_dir', 'backup_of_restore']) {
    const output = renderMigrationOutput({
      ok: false, error: 'Stopped partway', apply_state: 'partial',
      applied_changes: [{ type: 'write', target: 'skill.md' }], [backupField]: 'backup-1',
    }, options);
    assert.match(output, /Stopped partway/);
    assert.match(output, /write: skill\.md/);
    assert.match(output, /Backup: backup-1/);
    assert.ok(output.includes('--status --home ' + shellQuote(options.home) + ' --gemini-config ' + shellQuote(options.geminiConfig)));
  }
});

import { buildMigrationPlan } from '../scripts/lib/migrate/build-plan.mjs';
import { executeMigrationPlan } from '../scripts/lib/migrate/apply.mjs';

test('a failed final manifest write reports partial changes and recovery metadata', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const options = parseCliArgs(['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir]);
    const plan = buildMigrationPlan(options);
    const outcome = executeMigrationPlan(plan, options, {
      afterSteps() { plan.paths.manifestPath = root; },
    });
    assert.equal(outcome.apply_state, 'partial');
    assert.ok(outcome.applied_changes.length > 0);
    assert.ok(Object.hasOwn(outcome, 'backup_dir'));
  });
});

test('indexed manifest updates keep file ownership and replace a repeated path in place', async () => {
  const { recordCreatedFile, recordModifiedFile } = await import('../scripts/lib/migrate/manifest.mjs');
  const manifest = { created_files: [], modified_files: [] };
  const created = new Map(), modified = new Map();
  for (const hash of ['first', 'second']) {
    recordCreatedFile(manifest, 'created', hash, created);
    recordModifiedFile(manifest, 'existing', hash, 'overwritten', modified);
  }
  assert.deepEqual(manifest.created_files, [{ path: path.resolve('created'), sha256: 'second' }]);
  assert.deepEqual(manifest.modified_files, [{ path: path.resolve('existing'), sha256: 'second', action: 'overwritten' }]);
});
