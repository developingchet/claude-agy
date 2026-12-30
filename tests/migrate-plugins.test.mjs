// Installed Claude plugins: symlink containment, skills copies or live pointers, slugs and scope.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { SELF_DELEGATION_DENYLIST, buildMigrationPlan } from '../scripts/migrate.mjs';
import {
  buildSyntheticFixture,
  dryRunAndApply,
  fixtureArgs,
  runMigrateCli,
  withTempDir,
  writeJson,
  writeText,
} from './helpers/migrate-fixtures.mjs';

// ---------------------------------------------------------------------------
// 4. External/escaping symlinks inside Claude plugins are skipped safely
// ---------------------------------------------------------------------------
test('migrate 4: external/escaping symlinks inside Claude plugins are skipped with plugin_symlink warning', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const outsideSecret = path.join(root, 'outside-plugin-secret.md');
    writeText(outsideSecret, 'TOP SECRET OUTSIDE PLUGIN');

    const linkPath = path.join(fx.plugMktA, 'skills', 'lint', 'escape.md');
    let createdRealSymlink = false;
    try {
      fs.symlinkSync(outsideSecret, linkPath);
      createdRealSymlink = true;
    } catch {}

    let plan;
    if (createdRealSymlink) {
      plan = buildMigrationPlan({
        home: fx.homeDir,
        geminiConfig: fx.geminiConfigDir,
      });
    } else {
      // Fallback when Windows sandbox forbids creating symlinks with EPERM
      writeText(linkPath, 'placeholder');
      const origLstat = fs.lstatSync;
      const origRealNative = fs.realpathSync.native;
      // Plugin directories are walked from their real location.
      const linkForms = new Set([linkPath, origRealNative(linkPath)].map((p) => path.resolve(p).toLowerCase()));
      const isLink = (p) => linkForms.has(path.resolve(String(p)).toLowerCase());
      try {
        fs.lstatSync = (p, ...rest) => {
          const st = origLstat.call(fs, p, ...rest);
          if (isLink(p)) {
            return { ...st, isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false };
          }
          return st;
        };
        fs.realpathSync.native = (p, ...rest) => {
          if (isLink(p)) {
            return outsideSecret;
          }
          return origRealNative.call(fs.realpathSync, p, ...rest);
        };
        plan = buildMigrationPlan({
          home: fx.homeDir,
          geminiConfig: fx.geminiConfigDir,
        });
      } finally {
        fs.lstatSync = origLstat;
        fs.realpathSync.native = origRealNative;
      }
    }

    assert.ok(
      plan.compatibility_warnings.some(
        (w) => w.category === 'plugin_symlink' && /external\/escaping symlink/i.test(w.message),
      ),
      `Expected external symlink warning, got: ${JSON.stringify(plan.compatibility_warnings)}`,
    );
    assert.equal(
      plan.operations.copied_plugin_files.some((f) => path.basename(f.target) === 'escape.md'),
      false,
      'External symlink must never be staged for copy into AGY plugin dir',
    );
  });
});

// ---------------------------------------------------------------------------
// 5. Top-level <plugin>/skills symlink pointing outside installPath is skipped
// ---------------------------------------------------------------------------
test('migrate 5: top-level <plugin>/skills symlink pointing outside plugin.installPath is skipped with plugin_symlink warning', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const outsideSkillsDir = path.join(root, 'outside-skills-dir');
    writeText(path.join(outsideSkillsDir, 'stolen', 'SKILL.md'), '---\nname: stolen\ndescription: outside\n---\nSECRET\n');

    const pluginSkillsDir = path.join(fx.plugMktA, 'skills');
    fs.rmSync(pluginSkillsDir, { recursive: true, force: true });

    let createdRealSymlink = false;
    try {
      fs.symlinkSync(outsideSkillsDir, pluginSkillsDir, process.platform === 'win32' ? 'junction' : 'dir');
      createdRealSymlink = true;
    } catch {}

    let plan;
    if (createdRealSymlink) {
      plan = buildMigrationPlan({
        home: fx.homeDir,
        geminiConfig: fx.geminiConfigDir,
      });
    } else {
      fs.mkdirSync(pluginSkillsDir, { recursive: true });
      const origRealNative = fs.realpathSync.native;
      try {
        fs.realpathSync.native = (p, ...rest) => {
          if (path.resolve(String(p)).toLowerCase() === path.resolve(pluginSkillsDir).toLowerCase()) {
            return outsideSkillsDir;
          }
          return origRealNative.call(fs.realpathSync, p, ...rest);
        };
        plan = buildMigrationPlan({
          home: fx.homeDir,
          geminiConfig: fx.geminiConfigDir,
        });
      } finally {
        fs.realpathSync.native = origRealNative;
      }
    }

    assert.ok(
      plan.compatibility_warnings.some(
        (w) => w.category === 'plugin_symlink' && /skills/i.test(w.message),
      ),
      `Expected plugin_symlink warning for top-level skills symlink, got: ${JSON.stringify(plan.compatibility_warnings)}`,
    );
    assert.equal(
      plan.operations.copied_plugin_files.some((f) => f.source.includes('outside-skills-dir') || f.target.includes('stolen')),
      false,
      'Files from external top-level skills symlink must never be staged',
    );
  });
});

// ---------------------------------------------------------------------------
// 7. Default copies skills; --experimental-json-registry emits live pointers
// ---------------------------------------------------------------------------
test('migrate 7: default copies skills into AGY directories while --experimental-json-registry registers live pointers', async () => {
  await withTempDir(async (root) => {
    // Default: no skills.json entries, skills materialized under plugins/
    const fxDefault = buildSyntheticFixture(path.join(root, 'default'));
    const defaultArgs = ['--home', fxDefault.homeDir, '--gemini-config', fxDefault.geminiConfigDir];
    const dryDefault = runMigrateCli(defaultArgs);
    assert.equal(dryDefault.code, 0, `Dry-run default failed: ${dryDefault.stdout}`);
    const applyDefault = runMigrateCli([...defaultArgs, '--apply', '--plan-id', dryDefault.json.plan_id]);
    assert.equal(applyDefault.code, 0, `Apply default failed: ${applyDefault.stdout}`);

    const defaultPlugins = path.join(fxDefault.geminiConfigDir, 'plugins');
    assert.equal(
      fs.existsSync(path.join(defaultPlugins, 'claude-helper-mkt-a', 'skills', 'lint', 'SKILL.md')),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(defaultPlugins, 'claude-helper-mkt-b', 'skills', 'format', 'SKILL.md')),
      true,
    );
    const defaultSkillsJson = JSON.parse(fs.readFileSync(path.join(fxDefault.geminiConfigDir, 'skills.json'), 'utf8'));
    assert.deepEqual(defaultSkillsJson.entries, [{ path: '/foreign/custom/skills', exclude: [] }]);

    // Opt-in registry: POSIX-slash live pointers, zero skill copies
    const fxRegistry = buildSyntheticFixture(path.join(root, 'registry'));
    const registryArgs = [
      '--home', fxRegistry.homeDir,
      '--gemini-config', fxRegistry.geminiConfigDir,
      '--experimental-json-registry',
    ];
    const dryRegistry = runMigrateCli(registryArgs);
    assert.equal(dryRegistry.code, 0, `Dry-run registry failed: ${dryRegistry.stdout}`);
    const applyRegistry = runMigrateCli([...registryArgs, '--apply', '--plan-id', dryRegistry.json.plan_id]);
    assert.equal(applyRegistry.code, 0, `Apply registry failed: ${applyRegistry.stdout}`);

    const registrySkillsJson = JSON.parse(
      fs.readFileSync(path.join(fxRegistry.geminiConfigDir, 'skills.json'), 'utf8'),
    );
    assert.equal(registrySkillsJson.entries.length, 4);
    assert.equal(registrySkillsJson.entries[0].path, '/foreign/custom/skills');
    const claudeEntry = registrySkillsJson.entries.find((e) => e.path.endsWith('/.claude/skills'));
    assert.ok(claudeEntry, 'Expected standalone ~/.claude/skills live pointer in skills.json');
    assert.equal(claudeEntry.path.includes('\\'), false, 'skills.json path must use POSIX forward slashes');
    for (const denied of SELF_DELEGATION_DENYLIST) {
      assert.ok(claudeEntry.exclude.includes(denied), `skills.json exclude must contain "${denied}"`);
    }
    assert.ok(
      registrySkillsJson.entries.some((e) => !e.path.includes('\\') && e.path.endsWith('/mkt-a/helper/1.0.0/skills')),
    );
    assert.ok(
      registrySkillsJson.entries.some((e) => !e.path.includes('\\') && e.path.endsWith('/mkt-b/helper/2.0.0/skills')),
    );
    const registryPlugins = path.join(fxRegistry.geminiConfigDir, 'plugins');
    assert.equal(
      fs.existsSync(path.join(registryPlugins, 'claude-helper-mkt-a', 'skills', 'lint', 'SKILL.md')),
      false,
      'Registry mode must not copy plugin skills',
    );
    assert.equal(
      fs.existsSync(path.join(registryPlugins, 'claude-helper-mkt-b')),
      false,
      'Skills-only plugin must not create a plugin directory in registry mode',
    );
  });
});

test('migrate 17: 0-byte AGY mcp_config/skills/agents/settings parse cleanly with zero warnings and claude-* plugin slugs do not double-prefix', async () => {
  await withTempDir(async (root) => {
    const homeDir = path.join(root, 'home');
    const claudeDir = path.join(homeDir, '.claude');
    const geminiConfigDir = path.join(root, 'gemini', 'config');
    const geminiSettingsPath = path.join(root, 'gemini', 'antigravity-cli', 'settings.json');

    // Empty 0-byte / whitespace-only AGY config files
    writeText(path.join(geminiConfigDir, 'mcp_config.json'), '');
    writeText(path.join(geminiConfigDir, 'skills.json'), '   \n');
    writeText(path.join(geminiConfigDir, 'agents.json'), '');
    writeText(geminiSettingsPath, '\n');

    // Standalone skill + custom agent + permission rule to exercise all 4 AGY JSON files
    writeText(
      path.join(claudeDir, 'skills', 'clean-skill', 'SKILL.md'),
      '---\nname: clean-skill\ndescription: Clean skill\n---\n# Clean\n',
    );
    writeText(
      path.join(claudeDir, 'agents', 'clean-agent.md'),
      '---\nname: clean-agent\ndescription: Clean agent\n---\nYou help.\n',
    );

    // Installed plugin whose sanitized name already starts with "claude-"
    const plugSec = path.join(claudeDir, 'plugins', 'cache', 'claude-plugins-official', 'claude-security', '1.0.0');
    writeJson(path.join(plugSec, '.claude-plugin', 'plugin.json'), { name: 'claude-security' });
    writeText(path.join(plugSec, 'commands', 'audit.md'), '---\ndescription: Run security audit\n---\nAudit $ARGUMENTS.\n');

    writeJson(path.join(claudeDir, 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: {
        'claude-security@claude-plugins-official': [{ scope: 'user', installPath: plugSec }],
      },
    });
    writeJson(path.join(claudeDir, 'settings.json'), {
      enabledPlugins: {
        'claude-security@claude-plugins-official': true,
      },
      permissions: {
        deny: ['Read(.env)'],
      },
    });

    const args = [
      '--home',
      homeDir,
      '--gemini-config',
      geminiConfigDir,
      '--gemini-settings',
      geminiSettingsPath,
      '--include-agents',
      '--agents-mode',
      'link',
      '--experimental-json-registry',
      '--apply-permissions',
      'deny-ask',
    ];

    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, `Dry-run failed: ${dry.stdout} ${dry.stderr}`);
    assert.equal(dry.json?.ok, true);

    // Zero parse warnings for empty mcp_config.json, skills.json, agents.json, or settings.json
    const parseWarnings = (dry.json?.compatibility_warnings || []).filter((w) =>
      /File is empty|Could not parse existing AGY|could not be parsed/i.test(w.message || ''),
    );
    assert.deepEqual(parseWarnings, [], `Expected zero empty-file warnings, got: ${JSON.stringify(parseWarnings)}`);

    // Plugin directory must be claude-security-claude-plugins-official (NOT claude-claude-security-...)
    const plannedTargets = (dry.json?.planned_changes || []).map((c) => String(c.target || '').replace(/\\/g, '/'));
    assert.ok(
      plannedTargets.some((t) => t.includes('/plugins/claude-security-claude-plugins-official/')),
      `Expected deduplicated slug claude-security-claude-plugins-official in planned changes: ${JSON.stringify(plannedTargets)}`,
    );
    assert.equal(
      plannedTargets.some((t) => t.includes('claude-claude-')),
      false,
      `Must never double-prefix claude-claude- in planned targets: ${JSON.stringify(plannedTargets)}`,
    );

    // Apply must also succeed cleanly against the pre-existing 0-byte AGY JSON files
    const apply = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(apply.code, 0, `Apply failed on 0-byte AGY JSON files: ${apply.stdout} ${apply.stderr}`);
    assert.equal(apply.json?.ok, true);
    assert.equal(
      fs.existsSync(path.join(geminiConfigDir, 'plugins', 'claude-security-claude-plugins-official', 'plugin.json')),
      true,
    );
    const writtenManifest = JSON.parse(
      fs.readFileSync(path.join(geminiConfigDir, 'plugins', 'claude-security-claude-plugins-official', 'plugin.json'), 'utf8'),
    );
    assert.equal(writtenManifest.name, 'claude-security-claude-plugins-official');
  });
});

// ---------------------------------------------------------------------------
// 20. Project-scoped Claude plugins are not promoted to global
// ---------------------------------------------------------------------------
test('migrate 20: project-scoped plugins are skipped with a scope warning', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const projPlugin = path.join(fx.repoNormal, '.claude', 'plugins', 'projplug');
    writeJson(path.join(projPlugin, '.claude-plugin', 'plugin.json'), { name: 'projplug' });
    writeText(path.join(projPlugin, 'skills', 'proj-skill', 'SKILL.md'), '---\nname: proj-skill\ndescription: Project skill\n---\n');

    const installedPath = path.join(fx.claudeDir, 'plugins', 'installed_plugins.json');
    const installed = JSON.parse(fs.readFileSync(installedPath, 'utf8'));
    installed.plugins['projplug@mkt'] = [{ scope: 'project', installPath: projPlugin }];
    writeJson(installedPath, installed);
    const settings = JSON.parse(fs.readFileSync(path.join(fx.claudeDir, 'settings.json'), 'utf8'));
    settings.enabledPlugins['projplug@mkt'] = true;
    writeJson(path.join(fx.claudeDir, 'settings.json'), settings);

    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, `Dry failed: ${dry.stdout}`);
    assert.ok(
      (dry.json?.compatibility_warnings ?? []).some((w) => w.category === 'plugin_scope' && /projplug/.test(w.target)),
      'Expected a plugin_scope warning for the project-scoped plugin',
    );
    const apply = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(apply.code, 0, `Apply failed: ${apply.stdout}`);
    assert.equal(
      fs.existsSync(path.join(fx.geminiConfigDir, 'plugins', 'claude-projplug-mkt')),
      false,
      'Project-scoped plugin must not be copied into the global plugin directory',
    );
  });
});

test('project and local scoped plugins map into their selected repository, not the global plugin directory', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const projPlugin = path.join(fx.repoNormal, '.claude', 'plugins', 'projplug');
    writeJson(path.join(projPlugin, '.claude-plugin', 'plugin.json'), { name: 'projplug' });
    writeText(path.join(projPlugin, 'skills', 'proj-skill', 'SKILL.md'), '---\nname: proj-skill\ndescription: Project skill\n---\n');
    const localPlugin = path.join(fx.repoNormal, '.claude', 'plugins', 'localplug');
    writeJson(path.join(localPlugin, '.claude-plugin', 'plugin.json'), { name: 'localplug' });
    writeText(path.join(localPlugin, 'skills', 'local-skill', 'SKILL.md'), '---\nname: local-skill\ndescription: Local skill\n---\n');

    const installedPath = path.join(fx.claudeDir, 'plugins', 'installed_plugins.json');
    const installed = JSON.parse(fs.readFileSync(installedPath, 'utf8'));
    installed.plugins['projplug@mkt'] = [{ scope: 'project', installPath: projPlugin, projectPath: fx.repoNormal }];
    installed.plugins['localplug@mkt'] = [{ scope: 'local', installPath: localPlugin }];
    writeJson(installedPath, installed);
    const settingsPath = path.join(fx.claudeDir, 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    settings.enabledPlugins['projplug@mkt'] = true;
    settings.enabledPlugins['localplug@mkt'] = true;
    writeJson(settingsPath, settings);

    const { dry } = dryRunAndApply(fixtureArgs(fx, '--include-repos'));
    const repoPlugins = path.join(fx.repoNormal, '.agents', 'plugins');
    assert.equal(fs.existsSync(path.join(repoPlugins, 'claude-projplug-mkt', 'skills', 'proj-skill', 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(repoPlugins, 'claude-localplug-mkt', 'skills', 'local-skill', 'SKILL.md')), true);
    const globalPlugins = path.join(fx.geminiConfigDir, 'plugins');
    assert.equal(fs.existsSync(path.join(globalPlugins, 'claude-projplug-mkt')), false);
    assert.equal(fs.existsSync(path.join(globalPlugins, 'claude-localplug-mkt')), false);
    assert.equal(
      (dry.compatibility_warnings || []).some((w) => w.category === 'plugin_scope' && /projplug|localplug/.test(w.target)),
      false
    );
  });
});

test('sync removes files of a repository-scoped plugin when its Claude plugin is disabled', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const projPlugin = path.join(fx.repoNormal, '.claude', 'plugins', 'projplug');
    writeJson(path.join(projPlugin, '.claude-plugin', 'plugin.json'), { name: 'projplug' });
    writeText(path.join(projPlugin, 'skills', 'proj-skill', 'SKILL.md'), '---\nname: proj-skill\ndescription: Project skill\n---\n');
    const installedPath = path.join(fx.claudeDir, 'plugins', 'installed_plugins.json');
    const installed = JSON.parse(fs.readFileSync(installedPath, 'utf8'));
    installed.plugins['projplug@mkt'] = [{ scope: 'project', installPath: projPlugin, projectPath: fx.repoNormal }];
    writeJson(installedPath, installed);
    const settingsPath = path.join(fx.claudeDir, 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    settings.enabledPlugins['projplug@mkt'] = true;
    writeJson(settingsPath, settings);

    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--include-repos', '--json'];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, dry.stdout);
    const applied = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);
    const repoPluginDir = path.join(fx.repoNormal, '.agents', 'plugins', 'claude-projplug-mkt');
    const skillPath = path.join(repoPluginDir, 'skills', 'proj-skill', 'SKILL.md');
    assert.equal(fs.existsSync(skillPath), true);

    settings.enabledPlugins['projplug@mkt'] = false;
    writeJson(settingsPath, settings);
    const syncDry = runMigrateCli(['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--sync', '--json']);
    assert.equal(syncDry.code, 0, syncDry.stdout);
    const removals = syncDry.json.planned_changes.filter((c) => c.type === 'remove_file');
    const canonicalReal = (file) => {
      try { return fs.realpathSync.native(file); } catch { return path.resolve(file); }
    };
    const sameFile = (a, b) => {
      const left = canonicalReal(a);
      const right = canonicalReal(b);
      return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
    };
    assert.ok(removals.some((c) => sameFile(c.target, skillPath)), JSON.stringify(syncDry.json.planned_changes));
    const syncApplied = runMigrateCli([
      '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--sync', '--apply', '--plan-id', syncDry.json.plan_id, '--json',
    ]);
    assert.equal(syncApplied.code, 0, syncApplied.stdout);
    assert.equal(fs.existsSync(skillPath), false);
  });
});
