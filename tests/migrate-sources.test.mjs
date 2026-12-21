// How Claude Code sources are read: frontmatter forms, tool limits and what a
// converted asset cannot carry over.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { convertCustomAgentMarkdown } from '../scripts/lib/migrate/asset-convert.mjs';
import {
  extractYamlScalar,
  extractYamlStringList,
  parseFrontmatter,
} from '../scripts/lib/migrate/frontmatter.mjs';
import {
  buildSyntheticFixture,
  dryRunAndApply,
  fixtureArgs,
  runMigrateCli,
  withTempDir,
  writeJson,
  writeText,
} from './helpers/migrate-fixtures.mjs';

const pluginDir = (fx, name) => path.join(fx.geminiConfigDir, 'plugins', name);
const frontmatter = (...lines) => parseFrontmatter(['---', ...lines, '---', 'Body.', ''].join('\n'));

test('an agent whose listed tools have no AGY equivalent is not migrated with the default tools', async () => {
  for (const [tools, reason] of [
    ['tools: mcp__github__get_issue', /mcp__github__get_issue/],
    ['tools: []', /no tools/],
  ]) {
    const warnings = [];
    const youCheck = [];
    const source = `---\nname: narrow\n${tools}\n---\nWork.\n`;
    assert.equal(convertCustomAgentMarkdown('narrow', source, 'narrow.md', warnings, youCheck), null);
    assert.match(youCheck[0].message, reason);
    assert.ok(warnings.some((item) => item.category === 'agent_tools_unmapped'));
  }
  assert.match(convertCustomAgentMarkdown('some', '---\ntools: Read, mcp__x__y\n---\nWork.\n', 'some.md', []).agentMd, /^tools:/m);
  assert.doesNotMatch(convertCustomAgentMarkdown('all', '---\nname: all\n---\nWork.\n', 'all.md', []).agentMd, /^tools:/m);

  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    for (const dir of [path.join(fx.claudeDir, 'agents'), path.join(fx.repoNormal, '.claude', 'agents')]) {
      writeText(path.join(dir, 'narrow.md'), '---\nname: narrow\ntools: mcp__github__get_issue\n---\nWork.\n');
    }
    const { dry } = dryRunAndApply(fixtureArgs(fx, '--include-repos', '--include-agents'));
    assert.equal(dry.you_check.filter((item) => item.category === 'agent_tools_unmapped').length, 2);
    assert.equal(fs.existsSync(path.join(pluginDir(fx, 'claude-user'), 'agents', 'narrow.md')), false);
    assert.equal(fs.existsSync(path.join(fx.repoNormal, '.agents', 'plugins', 'claude-project', 'agents', 'narrow.md')), false);
  });
});

test('frontmatter block scalars and continued lines are read as their text', () => {
  const description = (...lines) => extractYamlScalar(frontmatter(...lines, 'name: x'), 'description');
  assert.equal(description('description: >-', '  Folded', '  text.'), 'Folded text.');
  assert.equal(description('description: |', '  First', '    indented', '', '  last'), 'First\n  indented\n\nlast');
  assert.equal(description('description: "Quoted', '  text"'), 'Quoted text');
  assert.equal(description('description: plain'), 'plain');
});

test('frontmatter lists may continue over several lines', () => {
  const paths = (...lines) => extractYamlStringList(frontmatter(...lines, 'name: x'), 'paths');
  assert.deepEqual(paths('paths: [', '  "src/**/*.ts", # sources', '  lib/{a,b}/**', ']'), ['src/**/*.ts', 'lib/{a,b}/**']);
  assert.deepEqual(paths('paths: [a, b]'), ['a', 'b']);
  assert.deepEqual(paths('paths:', '  - a', '  - b'), ['a', 'b']);
});

test('a deny rule AGY may not enforce is reported and marked in MIGRATION_NOTES.md', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    writeJson(path.join(fx.claudeDir, 'settings.json'), {
      permissions: { deny: ['Read(//**/*.secret)', 'Bash(rm -rf:*)'] },
    });
    const settings = path.join(fx.geminiRoot, 'antigravity-cli', 'settings.json');
    const { dry } = dryRunAndApply(fixtureArgs(fx, '--gemini-settings', settings, '--apply-permissions', 'deny-ask'));
    const reported = dry.you_check.filter((item) => item.category === 'permissions_unenforced');
    assert.equal(reported.length, 1);
    assert.match(reported[0].message, /"Read\(\/\/\*\*\/\*\.secret\)" may not be enforced/);
    const notes = fs.readFileSync(path.join(pluginDir(fx, 'claude-user'), 'MIGRATION_NOTES.md'), 'utf8');
    assert.match(notes, /`Read\(\/\/\*\*\/\*\.secret\)` -> .*may not be enforced/);
    assert.doesNotMatch(notes, /`Bash\(rm -rf:\*\)` -> .*may not be enforced/);
  });
});
