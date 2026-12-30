// Frontmatter lists that limit a rule's paths or an agent's tools.

import assert from 'node:assert/strict';
import test from 'node:test';

import { extractYamlScalar, extractYamlStringList, parseFrontmatter } from '../scripts/lib/migrate/frontmatter.mjs';

const frontmatter = (...lines) => parseFrontmatter(['---', ...lines, 'name: x', '---', 'Body.', ''].join('\n'));
const list = (key, ...lines) => extractYamlStringList(frontmatter(...lines), key);

test('a frontmatter value that starts on the next line is read', () => {
  assert.deepEqual(list('paths', 'paths:', '  src/**'), ['src/**']);
  assert.deepEqual(list('paths', 'paths:', '  "src/**/*.{ts,tsx}", lib/**'), ['src/**/*.{ts,tsx}', 'lib/**']);
  assert.deepEqual(list('paths', 'paths:', '  [src/**, lib/**]'), ['src/**', 'lib/**']);
  assert.deepEqual(list('paths', 'paths: # sources', '  # and tests', '  src/**'), ['src/**']);
});

test('a comma-separated frontmatter value keeps the names on its continuation lines', () => {
  assert.deepEqual(list('tools', 'tools: Read,', '  Grep,', '  # searching', '  Glob'), ['Read', 'Grep', 'Glob']);
  assert.deepEqual(list('tools', 'tools: "Read,', '  Grep"'), ['Read', 'Grep']);
});

test('a quoted frontmatter key is the same key', () => {
  assert.deepEqual(list('tools', '"tools": Read'), ['Read']);
  assert.deepEqual(list('tools', "'tools':", '  - Read', '  - Grep'), ['Read', 'Grep']);
  const parsed = frontmatter('"tools": Read', '"description": Text');
  assert.deepEqual(parsed.keys, ['tools', 'description', 'name']);
  assert.equal(extractYamlScalar(parsed, 'description'), 'Text');
});

test('frontmatter lists preserve commas inside parenthesized tool scopes', () => {
  assert.deepEqual(
    list(
      'tools',
      'tools: Read, TaskStop, Agent(claude-security:scan-inventory, claude-security:scan-component-researcher, claude-security:explore), Workflow(claude-security:scan)'
    ),
    [
      'Read',
      'TaskStop',
      'Agent(claude-security:scan-inventory, claude-security:scan-component-researcher, claude-security:explore)',
      'Workflow(claude-security:scan)',
    ]
  );
});

test('frontmatter lists are read in block, flow and folded form', () => {
  assert.deepEqual(list('paths', 'paths: # sources', '- a', '- "b, c"'), ['a', 'b, c']);
  assert.deepEqual(list('paths', 'paths: [', '  "src/**/*.ts", # sources', '  lib/{a,b}/**', ']'), ['src/**/*.ts', 'lib/{a,b}/**']);
  assert.deepEqual(list('tools', 'tools: >-', '  Read,', '  Grep'), ['Read', 'Grep']);
  assert.deepEqual(list('tools', 'tools:'), []);
  assert.deepEqual(list('tools', 'description: x'), []);
});
