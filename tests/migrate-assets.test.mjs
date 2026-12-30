// Standalone and project assets: commands, rules, agents, home memory and project containment.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { encodeClaudeProjectPath } from '../scripts/migrate.mjs';
import { initGitRepo } from './helpers/agy-harness.mjs';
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

// ---------------------------------------------------------------------------
// 8. Standalone commands & rules (user + repo, paths: -> trigger: glob)
// ---------------------------------------------------------------------------
test('migrate 8: standalone commands and rules (user + repo, paths: -> trigger: glob) migrate cleanly', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);

    // User standalone commands (~/.claude/commands/**/*.md)
    writeText(
      path.join(fx.claudeDir, 'commands', 'review.md'),
      '---\ndescription: Code review helper\nallowed-tools: Read\n---\nReview $ARGUMENTS carefully.\n',
    );
    writeText(
      path.join(fx.claudeDir, 'commands', 'ops', 'deploy.md'),
      '---\ndescription: Deploy helper\n---\nDeploy target $1.\n',
    );
    // Denied command name
    writeText(
      path.join(fx.claudeDir, 'commands', 'delegate.md'),
      '---\ndescription: Self delegation\n---\nLoop.\n',
    );

    // Repo commands (<repo>/.claude/commands/**/*.md)
    writeText(
      path.join(fx.repoNormal, '.claude', 'commands', 'release.md'),
      '---\ndescription: Release workflow\n---\nRun release $ARGUMENTS.\n',
    );

    // User rules (~/.claude/rules/**/*.md): scoped (paths:) and unscoped
    writeText(
      path.join(fx.claudeDir, 'rules', 'ts-style.md'),
      '---\npaths:\n  - "src/**/*.ts"\n  - "tests/**/*.ts"\n---\nUse strict TypeScript.\n',
    );
    writeText(
      path.join(fx.claudeDir, 'rules', 'always.md'),
      '# Always-on global rule\nBe concise.\n',
    );

    // Repo rules (<repo>/.claude/rules/**/*.md): scoped and unscoped
    writeText(
      path.join(fx.repoNormal, '.claude', 'rules', 'sql.md'),
      '---\npaths: ["db/**/*.sql"]\n---\nAlways parameterize queries.\n',
    );
    writeText(
      path.join(fx.repoNormal, '.claude', 'rules', 'repo-general.md'),
      '# Repo general rule\nRun tests before push.\n',
    );

    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--include-repos'];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, `Dry-run failed: ${dry.stdout}`);
    const apply = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(apply.code, 0, `Apply failed: ${apply.stdout}`);

    const userPlugin = path.join(fx.geminiConfigDir, 'plugins', 'claude-user');
    // User commands -> claude-user/skills/cmd-*/SKILL.md
    const reviewSkill = fs.readFileSync(path.join(userPlugin, 'skills', 'cmd-review', 'SKILL.md'), 'utf8');
    assert.match(reviewSkill, /name:\s*cmd-review/);
    assert.match(reviewSkill, /\$ARGUMENTS/);
    assert.equal(fs.existsSync(path.join(userPlugin, 'skills', 'cmd-ops-deploy', 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(userPlugin, 'skills', 'cmd-delegate', 'SKILL.md')), false);
    assert.ok(
      (apply.json?.skipped_denied ?? []).some((s) => s.category === 'standalone_command' && s.name === 'delegate'),
    );

    // Repo command -> <repo>/.agents/plugins/claude-project/skills/cmd-release/SKILL.md
    const repoPlugin = path.join(fx.repoNormal, '.agents', 'plugins', 'claude-project');
    assert.equal(fs.existsSync(path.join(repoPlugin, 'skills', 'cmd-release', 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(repoPlugin, 'plugin.json')), true);

    // User rules -> live @[...] references with trigger: glob + globs: for scoped and trigger: always_on for unscoped
    const tsRule = fs.readFileSync(path.join(userPlugin, 'rules', 'claude-rule-ts-style.md'), 'utf8');
    assert.match(tsRule, /trigger:\s*glob/);
    assert.match(tsRule, /globs:\s*"src\/\*\*\/\*\.ts,\s*tests\/\*\*\/\*\.ts"/);
    assert.match(tsRule, /@\[Claude rule ts-style\.md\]\(~\/\.claude\/rules\/ts-style\.md\)/);

    const alwaysRule = fs.readFileSync(path.join(userPlugin, 'rules', 'claude-rule-always.md'), 'utf8');
    assert.match(alwaysRule, /trigger:\s*always_on/);
    assert.match(alwaysRule, /@\[Claude rule always\.md\]\(~\/\.claude\/rules\/always\.md\)/);

    // Repo rules -> scoped in claude-project/rules/, unscoped appended to AGENTS.md
    const sqlRule = fs.readFileSync(path.join(repoPlugin, 'rules', 'claude-rule-sql.md'), 'utf8');
    assert.match(sqlRule, /trigger:\s*glob/);
    assert.match(sqlRule, /globs:\s*"db\/\*\*\/\*\.sql"/);
    assert.match(sqlRule, /@\[\.claude\/rules\/sql\.md\]\(\.claude\/rules\/sql\.md\)/);

    const agentsMd = fs.readFileSync(path.join(fx.repoNormal, 'AGENTS.md'), 'utf8');
    assert.ok(agentsMd.includes('@[.claude/rules/repo-general.md](.claude/rules/repo-general.md)'));
  });
});

// ---------------------------------------------------------------------------
// 9. --include-agents with --agents-mode convert AND --agents-mode link (+ surgical --uninstall)
// ---------------------------------------------------------------------------
test('migrate 9: --include-agents supports convert mode and link mode (agents.json live pointer + surgical uninstall)', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);

    // Enrich ~/.claude/agents/reviewer.md + add repo agent
    writeText(
      path.join(fx.claudeDir, 'agents', 'reviewer.md'),
      [
        '---',
        'name: reviewer',
        'description: Security reviewer',
        'model: opus',
        'tools: [Read, Grep, UnknownTool]',
        'disallowedTools: Bash',
        'permissionMode: plan',
        'hooks: {}',
        '---',
        '',
        'Review code for vulnerabilities.',
      ].join('\n'),
    );
    writeText(
      path.join(fx.repoNormal, '.claude', 'agents', 'db-auditor.md'),
      '---\nname: db-auditor\ndescription: DB auditor\nmodel: haiku\ntools: [Read, Bash]\n---\nAudit SQL.\n',
    );

    // --- 9a. --agents-mode convert ---
    const convertArgs = [
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--include-repos',
      '--include-agents',
      '--agents-mode', 'convert',
    ];
    const dryConv = runMigrateCli(convertArgs);
    assert.equal(dryConv.code, 0, `Dry convert failed: ${dryConv.stdout}`);
    assert.equal(dryConv.json?.agents_mode, 'convert');
    const applyConv = runMigrateCli([...convertArgs, '--apply', '--plan-id', dryConv.json.plan_id]);
    assert.equal(applyConv.code, 0, `Apply convert failed: ${applyConv.stdout}`);

    const userAgentPath = path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'agents', 'reviewer.md');
    assert.equal(fs.existsSync(userAgentPath), true);
    const userAgentText = fs.readFileSync(userAgentPath, 'utf8');
    assert.match(userAgentText, /subagent:\s*true/);
    assert.match(userAgentText, /model:\s*pro/);
    assert.match(userAgentText, /- read_file/);
    assert.match(userAgentText, /- grep_search/);
    assert.ok(
      (applyConv.json?.compatibility_warnings ?? []).some((w) => w.category === 'agent_field' && /disallowedTools/.test(w.message)),
    );
    assert.ok(
      (applyConv.json?.compatibility_warnings ?? []).some((w) => w.category === 'agent_tool' && /UnknownTool/.test(w.message)),
    );

    const repoAgentPath = path.join(fx.repoNormal, '.agents', 'plugins', 'claude-project', 'agents', 'db-auditor.md');
    assert.equal(fs.existsSync(repoAgentPath), true);
    assert.match(fs.readFileSync(repoAgentPath, 'utf8'), /model:\s*flash/);

    // Uninstall convert run cleanly before testing link mode
    const unConvDry = runMigrateCli(['--uninstall', '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir]);
    assert.equal(unConvDry.code, 0);
    const unConvApply = runMigrateCli([
      '--uninstall', '--apply', '--plan-id', unConvDry.json.plan_id,
      '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir,
    ]);
    assert.equal(unConvApply.code, 0);
    assert.equal(fs.existsSync(userAgentPath), false);

    // --- 9b. --agents-mode link (live pointer in agents.json + foreign entry preservation + surgical uninstall) ---
    const agentsJsonPath = path.join(fx.geminiConfigDir, 'agents.json');
    writeJson(agentsJsonPath, { entries: [{ path: '/foreign/custom/agents', exclude: [] }] });

    // link needs the opt-in registry; without it the request downgrades to convert
    const downgraded = runMigrateCli([
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--include-agents',
      '--agents-mode', 'link',
    ]);
    assert.equal(downgraded.code, 0);
    assert.equal(downgraded.json?.agents_mode, 'convert');
    assert.ok(
      (downgraded.json?.compatibility_warnings ?? []).some((w) => w.category === 'agents_mode'),
      'Expected agents_mode warning when link lacks --experimental-json-registry',
    );

    const linkArgs = [
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--include-agents',
      '--agents-mode', 'link',
      '--experimental-json-registry',
    ];
    const dryLink = runMigrateCli(linkArgs);
    assert.equal(dryLink.code, 0, `Dry link failed: ${dryLink.stdout}`);
    assert.equal(dryLink.json?.agents_mode, 'link');
    assert.ok(
      (dryLink.json?.compatibility_warnings ?? []).some(
        (w) => w.category === 'agent_link_frontmatter' && /disallowedTools/.test(w.message),
      ),
      'Expected agent_link_frontmatter warning for Claude-only frontmatter keys',
    );

    const applyLink = runMigrateCli([...linkArgs, '--apply', '--plan-id', dryLink.json.plan_id]);
    assert.equal(applyLink.code, 0, `Apply link failed: ${applyLink.stdout}`);

    // Zero duplicated agent file in claude-user/agents/
    assert.equal(fs.existsSync(userAgentPath), false, 'link mode must NOT copy agents into claude-user/agents/');

    const agentsJson = JSON.parse(fs.readFileSync(agentsJsonPath, 'utf8'));
    assert.equal(agentsJson.entries.length, 2);
    assert.equal(agentsJson.entries[0].path, '/foreign/custom/agents');
    assert.equal(agentsJson.entries[1].path.includes('\\'), false);
    assert.ok(agentsJson.entries[1].path.endsWith('/.claude/agents'));

    // Surgical --uninstall removes ONLY migrator's agents.json entry while preserving foreign entry!
    const unLinkDry = runMigrateCli(['--uninstall', '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir]);
    assert.equal(unLinkDry.code, 0);
    const unLinkApply = runMigrateCli([
      '--uninstall', '--apply', '--plan-id', unLinkDry.json.plan_id,
      '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir,
    ]);
    assert.equal(unLinkApply.code, 0, `Uninstall link failed: ${unLinkApply.stdout}`);

    const postAgentsJson = JSON.parse(fs.readFileSync(agentsJsonPath, 'utf8'));
    assert.deepEqual(postAgentsJson.entries, [{ path: '/foreign/custom/agents', exclude: [] }]);
  });
});

// ---------------------------------------------------------------------------
// 10. --include-user-memory (home memory chunked at 24 KB; repo memory NEVER copied)
// ---------------------------------------------------------------------------
test('migrate 10: --include-user-memory migrates home memory with 24KB chunking and never copies repo auto-memory', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const encodedHome = encodeClaudeProjectPath(fx.homeDir);
    const homeMemDir = path.join(fx.claudeDir, 'projects', encodedHome, 'memory');

    // Large >24 KB home memory file + small home memory file
    const bigMem = `# Home Preferences\n${'Preference line for chunking verification.\n'.repeat(700)}`;
    assert.ok(Buffer.byteLength(bigMem, 'utf8') > 24000);
    writeText(path.join(homeMemDir, 'MEMORY.md'), bigMem);
    writeText(path.join(homeMemDir, 'notes.md'), '# Short note\nAlways prefer ESM.\n');

    const args = [
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--include-repos',
      '--include-user-memory',
    ];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, `Dry memory failed: ${dry.stdout}`);
    const apply = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(apply.code, 0, `Apply memory failed: ${apply.stdout}`);

    const userRulesDir = path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'rules');
    const ruleFiles = fs.readdirSync(userRulesDir).sort();
    assert.ok(ruleFiles.includes('claude-memory-notes.md'));
    assert.ok(ruleFiles.includes('claude-memory-memory-part-1.md'));
    assert.ok(ruleFiles.includes('claude-memory-memory-part-2.md'));

    for (const f of ruleFiles.filter((n) => n.startsWith('claude-memory-memory-part-'))) {
      const content = fs.readFileSync(path.join(userRulesDir, f), 'utf8');
      assert.ok(Buffer.byteLength(content, 'utf8') <= 24000, `Chunk ${f} must be <= 24000 bytes`);
      assert.match(content, /trigger:\s*always_on/);
    }
    assert.ok(
      (apply.json?.compatibility_warnings ?? []).some((w) => w.category === 'user_memory_chunked'),
    );

    // Repo private auto-memory MUST stay behind and NEVER be copied to <repo>/.agents/rules/
    assert.equal(fs.existsSync(path.join(fx.repoNormal, '.agents', 'rules')), false);
    const stayMem = (apply.json?.stays_behind ?? []).find((s) => s.category === 'private_auto_memory');
    assert.ok(stayMem, 'Repo private auto-memory must remain in stays_behind');
    assert.equal(stayMem.count, 1);
  });
});

// ---------------------------------------------------------------------------
// 19. Project destination containment
// ---------------------------------------------------------------------------
test('migrate 19: a .agents junction cannot redirect project writes outside the repository', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const outside = path.join(root, 'outside-agents');
    fs.mkdirSync(outside, { recursive: true });
    let linked = false;
    try {
      fs.symlinkSync(outside, path.join(fx.repoNormal, '.agents'), 'junction');
      linked = true;
    } catch {}

    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--include-repos'];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, `Dry failed: ${dry.stdout}`);
    if (linked) {
      assert.ok(
        (dry.json?.compatibility_warnings ?? []).some((w) => w.category === 'project_containment'),
        'Expected a project_containment warning',
      );
    }
    const apply = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(apply.code, 0, `Apply failed: ${apply.stdout}`);
    const leaked = walkFiles(outside);
    assert.deepEqual(leaked, [], `No migration writes may land outside the repository: ${JSON.stringify(leaked)}`);
  });
});

// ---------------------------------------------------------------------------
// 30. Project skills, nested CLAUDE.md and CLAUDE.local.md
// ---------------------------------------------------------------------------
test('project skills copy into claude-project with denylist and containment, and nested CLAUDE.md becomes a glob rule', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    writeText(
      path.join(fx.repoNormal, '.claude', 'skills', 'team-helper', 'SKILL.md'),
      '---\nname: team-helper\ndescription: Team helper\nallowed-tools: Read\n---\nHelp.\n'
    );
    writeText(path.join(fx.repoNormal, '.claude', 'skills', 'team-helper', 'scripts', 'run.sh'), '#!/bin/sh\necho ok\n');
    writeText(
      path.join(fx.repoNormal, '.claude', 'skills', 'claude-agy', 'SKILL.md'),
      '---\nname: claude-agy\ndescription: self\n---\n'
    );
    writeText(path.join(fx.repoNormal, 'packages', 'api', 'CLAUDE.md'), '# API instructions\nUse the API style.\n');
    writeText(path.join(fx.repoNormal, 'CLAUDE.local.md'), '# Local notes\nOnly on this machine.\n');

    const { dry } = dryRunAndApply(fixtureArgs(fx, '--include-repos'));
    const projectDir = path.join(fx.repoNormal, '.agents', 'plugins', 'claude-project');
    assert.equal(fs.existsSync(path.join(projectDir, 'plugin.json')), true);
    assert.equal(fs.existsSync(path.join(projectDir, 'skills', 'team-helper', 'SKILL.md')), true);
    assert.equal(
      fs.readFileSync(path.join(projectDir, 'skills', 'team-helper', 'scripts', 'run.sh'), 'utf8'),
      '#!/bin/sh\necho ok\n'
    );
    assert.equal(fs.existsSync(path.join(projectDir, 'skills', 'claude-agy')), false);
    assert.ok((dry.skipped_denied || []).some((s) => s.category === 'project_skill' && s.name === 'claude-agy'));
    assert.ok(
      (dry.compatibility_warnings || []).some(
        (w) => w.category === 'project_skill_frontmatter' && /allowed-tools/.test(w.message)
      )
    );

    const ruleDir = path.join(projectDir, 'rules');
    const ruleFiles = fs.readdirSync(ruleDir);
    const nestedRule = ruleFiles.map((f) => fs.readFileSync(path.join(ruleDir, f), 'utf8'))
      .find((text) => text.includes('@[packages/api/CLAUDE.md](packages/api/CLAUDE.md)'));
    assert.ok(nestedRule, `Expected a nested CLAUDE.md rule in ${JSON.stringify(ruleFiles)}`);
    assert.match(nestedRule, /trigger:\s*glob/);
    assert.match(nestedRule, /globs:\s*"packages\/api\/\*\*"/);

    // CLAUDE.local.md stays local: without a gitignored target it is a review item, not a rule.
    assert.equal(
      ruleFiles.some((f) => fs.readFileSync(path.join(ruleDir, f), 'utf8').includes('CLAUDE.local.md')),
      false
    );
    assert.ok((dry.you_check || []).some((item) => item.category === 'claude_local_md'));
  });
});

test('CLAUDE.local.md is wired only when the rule target is gitignored', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    fs.rmSync(path.join(fx.repoNormal, '.git'), { recursive: true });
    initGitRepo(fx.repoNormal, {});
    writeText(path.join(fx.repoNormal, '.gitignore'), '.agents/plugins/claude-project/rules/claude-local-md.md\n');
    writeText(path.join(fx.repoNormal, 'CLAUDE.local.md'), '# Local notes\nOnly on this machine.\n');

    const { dry } = dryRunAndApply(fixtureArgs(fx, '--include-repos'));
    const rulePath = path.join(fx.repoNormal, '.agents', 'plugins', 'claude-project', 'rules', 'claude-local-md.md');
    assert.equal(fs.existsSync(rulePath), true);
    const rule = fs.readFileSync(rulePath, 'utf8');
    assert.match(rule, /trigger:\s*always_on/);
    assert.match(rule, /@\[CLAUDE\.local\.md\]\(CLAUDE\.local\.md\)/);
    assert.equal((dry.you_check || []).some((item) => item.category === 'claude_local_md'), false);
  });
});

test('nested CLAUDE.md globs are root-scoped and gitignored directories are skipped', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    fs.rmSync(path.join(fx.repoNormal, '.git'), { recursive: true });
    initGitRepo(fx.repoNormal, { '.gitignore': 'dist/\n' });
    writeText(path.join(fx.repoNormal, 'dist', 'CLAUDE.md'), '# Ignored build instructions\n');
    writeText(path.join(fx.repoNormal, 'packages', 'api', 'CLAUDE.md'), '# API instructions\n');

    dryRunAndApply(fixtureArgs(fx, '--include-repos'));
    const ruleDir = path.join(fx.repoNormal, '.agents', 'plugins', 'claude-project', 'rules');
    const rules = fs.readdirSync(ruleDir).map((f) => fs.readFileSync(path.join(ruleDir, f), 'utf8'));
    const nestedRule = rules.find((text) => text.includes('@[packages/api/CLAUDE.md](packages/api/CLAUDE.md)'));
    assert.ok(nestedRule);
    assert.match(nestedRule, /globs:\s*"packages\/api\/\*\*"/);
    assert.equal(nestedRule.includes('**/packages/api/**'), false);
    assert.equal(rules.some((text) => text.includes('dist/CLAUDE.md')), false);
    assert.equal(
      fs.readFileSync(path.join(fx.repoNormal, 'AGENTS.md'), 'utf8').includes('dist/CLAUDE.md'),
      false
    );
  });
});
