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
