// Custom agents: preloaded skills become AGY skill paths, and plugin agents
// convert with their plugin.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  convertCustomAgentMarkdown,
  resolveAgentSkillReferences,
} from '../scripts/lib/migrate/asset-convert.mjs';
import {
  buildSyntheticFixture,
  dryRunAndApply,
  fixtureArgs,
  runMigrateCli,
  withTempDir,
  writeText,
} from './helpers/migrate-fixtures.mjs';

test('agent skills map to AGY skill paths and unresolved references are warned', () => {
  const warnings = [];
  const skillReferences = [];
  const source = [
    '---',
    'name: helper',
    'description: Helps with deployments',
    'skills:',
    '  - deploy-checklist',
    '  - skills/security-audit',
    '  - plugin:namespaced',
    '  - deploy-checklist',
    '---',
    'Body.',
  ].join('\n');
  const converted = convertCustomAgentMarkdown('helper', source, 'helper.md', warnings, [], { skillReferences });
  assert.match(converted.agentMd, /skills:\n  - skills\/deploy-checklist\n  - skills\/security-audit\n  - skills\/namespaced/);
  assert.deepEqual(converted.mappedSkills, ['skills/deploy-checklist', 'skills/security-audit', 'skills/namespaced']);
  assert.equal(
    warnings.some((w) => w.category === 'agent_field' && /skills/.test(w.message)),
    false,
    'skills is mapped, not dropped'
  );
  assert.equal(warnings.length, 0, 'resolution is deferred to the collected references');

  resolveAgentSkillReferences(skillReferences, new Set(['deploy-checklist', 'security-audit']), warnings);
  const unresolved = warnings.filter((w) => w.category === 'agent_skill_unresolved');
  assert.equal(unresolved.length, 1);
  assert.match(unresolved[0].message, /namespaced/);
  assert.equal(unresolved[0].target, 'helper.md');

  const direct = [];
  convertCustomAgentMarkdown(
    'helper',
    '---\nname: helper\nskills: [missing-skill]\n---\nBody.\n',
    'helper.md',
    direct,
    [],
    { knownSkills: new Set() }
  );
  assert.equal(direct.filter((w) => w.category === 'agent_skill_unresolved').length, 1);
});

test('user and plugin agents keep their skills and flag only skills the migration cannot find', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    writeText(
      path.join(fx.claudeDir, 'skills', 'deploy-checklist', 'SKILL.md'),
      '---\nname: deploy-checklist\ndescription: Deploy steps\n---\nSteps.\n'
    );
    writeText(
      path.join(fx.claudeDir, 'agents', 'release.md'),
      '---\nname: release\ndescription: Release helper\nskills: [deploy-checklist, missing-skill]\n---\nRelease.\n'
    );
    // Plugin agent: plugin skill `lint` exists in the same plugin.
    writeText(
      path.join(fx.plugMktA, 'agents', 'review.md'),
      '---\nname: review\ndescription: Review helper\ntools: [Read, Grep]\nskills: [lint]\n---\nReview.\n'
    );
    // Denied plugin agent name and an agent whose only tool has no AGY equivalent.
    writeText(
      path.join(fx.plugMktA, 'agents', 'claude-agy.md'),
      '---\nname: claude-agy\ndescription: Self\n---\nLoop.\n'
    );
    writeText(
      path.join(fx.plugMktA, 'agents', 'narrow.md'),
      '---\nname: narrow\ntools: mcp__github__get_issue\n---\nNarrow.\n'
    );

    const { dry } = dryRunAndApply(fixtureArgs(fx, '--include-agents'));
    const userAgent = fs.readFileSync(
      path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'agents', 'release.md'),
      'utf8'
    );
    assert.match(userAgent, /skills:\n  - skills\/deploy-checklist\n  - skills\/missing-skill/);
    const unresolved = (dry.compatibility_warnings || []).filter((w) => w.category === 'agent_skill_unresolved');
    assert.equal(unresolved.length, 1, JSON.stringify(unresolved));
    assert.match(unresolved[0].message, /missing-skill/);

    const pluginDir = path.join(fx.geminiConfigDir, 'plugins', 'claude-helper-mkt-a');
    const pluginAgent = fs.readFileSync(path.join(pluginDir, 'agents', 'review.md'), 'utf8');
    assert.match(pluginAgent, /subagent:\s*true/);
    assert.match(pluginAgent, /- read_file/);
    assert.match(pluginAgent, /- grep_search/);
    assert.match(pluginAgent, /skills:\n  - skills\/lint/);
    assert.equal(fs.existsSync(path.join(pluginDir, 'agents', 'claude-agy.md')), false);
    assert.equal(fs.existsSync(path.join(pluginDir, 'agents', 'narrow.md')), false);
    assert.ok((dry.skipped_denied || []).some((s) => s.category === 'plugin_agent' && /claude-agy/.test(s.name)));
    assert.ok((dry.you_check || []).some((item) => item.category === 'agent_tools_unmapped'));
  });
});

test('dropped agent tools, fields, and unmapped models are recorded with explicit reasons and listed as known gaps on sync check', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    writeText(
      path.join(fx.claudeDir, 'agents', 'scanner.md'),
      [
        '---',
        'name: scanner',
        'description: Security scanner',
        'model: custom-model-v2',
        'omitClaudeMd: true',
        'tools: Read, TaskCreate, TaskGet, TaskList, TaskUpdate, TaskOutput, TaskStop, AskUserQuestion, Workflow, Workflow(claude-security:scan), Agent(claude-security:explore), Agent(claude-security:scan-inventory, claude-security:explore), claude-security:custom',
        '---',
        'Scan.',
      ].join('\n')
    );

    const { dry } = dryRunAndApply(fixtureArgs(fx, '--include-agents'));
    const decisions = (dry.agent_decisions || []).filter((d) => d.agent === 'scanner');
    const byItem = (item) => decisions.find((d) => d.item === item);

    for (const tool of [
      'TaskCreate',
      'TaskGet',
      'TaskList',
      'TaskUpdate',
      'TaskOutput',
      'TaskStop',
      'AskUserQuestion',
      'Workflow',
      'Workflow(claude-security:scan)',
      'Agent(claude-security:explore)',
      'Agent(claude-security:scan-inventory, claude-security:explore)',
      'claude-security:custom',
    ]) {
      const entry = byItem(tool);
      assert.ok(entry, `missing decision for ${tool}: ${JSON.stringify(decisions)}`);
      assert.equal(entry.kind, 'tool');
      assert.equal(entry.decision, 'drop');
      assert.ok(entry.reason.length > 10);
    }

    const field = byItem('omitClaudeMd');
    assert.ok(field);
    assert.equal(field.kind, 'field');
    assert.equal(field.decision, 'drop');
    assert.match(field.reason, /CLAUDE\.md/);

    const model = byItem('custom-model-v2');
    assert.ok(model);
    assert.equal(model.kind, 'model');
    assert.equal(model.decision, 'omit_model');
    assert.match(model.reason, /model alias map/);

    const check = runMigrateCli(['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--sync', '--check', '--json']);
    assert.equal(check.code, 0, check.stdout);
    assert.equal(check.json.in_sync, true);
    assert.deepEqual(check.json.planned_changes, []);
    assert.ok(Array.isArray(check.json.known_gaps?.agents));
    assert.ok(check.json.known_gaps.agents.some((d) => d.agent === 'scanner' && d.item === 'omitClaudeMd'));
    assert.ok(check.json.known_gaps.agents.some((d) => d.agent === 'scanner' && d.item === 'custom-model-v2'));
    assert.match(check.json.summary, /known agent drop\(s\)/);
  });
});

test('standard Claude family model IDs map to AGY model tiers and runtime settings keys stay behind', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const settingsPath = path.join(fx.claudeDir, 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    settings.autoMode = { enabled: true };
    settings.permissions.defaultMode = 'acceptEdits';
    settings.permissions.additionalDirectories = ['/extra/dir'];
    fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);

    for (const [slug, model] of [
      ['opus-agent', 'claude-opus-4-6'],
      ['haiku-agent', 'claude-haiku-4-5-20251001'],
      ['sonnet-agent', 'claude-sonnet-4-6'],
      ['custom-agent', 'vendor-model-x'],
    ]) {
      writeText(path.join(fx.claudeDir, 'agents', `${slug}.md`), `---\nname: ${slug}\ndescription: ${slug}\nmodel: ${model}\n---\nBody.\n`);
    }

    const { dry } = dryRunAndApply(fixtureArgs(fx, '--include-agents'));
    const userAgents = path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'agents');
    assert.match(fs.readFileSync(path.join(userAgents, 'opus-agent.md'), 'utf8'), /model:\s*pro/);
    assert.match(fs.readFileSync(path.join(userAgents, 'haiku-agent.md'), 'utf8'), /model:\s*flash/);
    assert.match(fs.readFileSync(path.join(userAgents, 'sonnet-agent.md'), 'utf8'), /model:\s*inherit/);
    assert.equal(/model:/.test(fs.readFileSync(path.join(userAgents, 'custom-agent.md'), 'utf8')), false);
    assert.ok(dry.agent_decisions.some((d) => d.agent === 'custom-agent' && d.item === 'vendor-model-x' && d.decision === 'omit_model'));
    assert.equal(dry.agent_decisions.some((d) => d.agent === 'opus-agent' && d.kind === 'model'), false);

    const claudeSettings = dry.stays_behind.find((s) => s.category === 'claude_settings');
    assert.ok(claudeSettings);
    for (const key of ['autoMode', 'permissions.defaultMode', 'permissions.additionalDirectories']) {
      assert.ok(claudeSettings.keys.includes(key), JSON.stringify(claudeSettings.keys));
    }
  });
});
