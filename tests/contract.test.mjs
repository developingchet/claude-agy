// Contract between hooks/register.mjs and the Claude Code engine API: every
// `$` call, hook event, render component and resolved element the hooks
// module uses must be declared by the engine's type declarations. The engine
// writes those per build (see tests/contract-types.mjs for where they are
// looked up); without them the comparison is skipped and only the extractor
// itself is checked.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  engineHasCall,
  engineHasEvent,
  extractModUsage,
  loadEngineTypes,
  parseEngineTypes,
} from './contract-types.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOOKS_SOURCE = readFileSync(join(ROOT, 'hooks', 'register.mjs'), 'utf8');
const usage = extractModUsage(HOOKS_SOURCE);
const { engine, found, reason } = loadEngineTypes(ROOT);
const skip = engine ? false : reason;

if (found) {
  console.log(`# engine types: ${found.file} (${found.source}, Claude Code ${engine?.version ?? 'unknown'})`);
} else {
  console.log(`# ${reason}`);
}

function missing(names, has) {
  return [...names].filter((name) => !has(name)).sort();
}

test('the extractor reads the engine API the hooks module uses', () => {
  for (const call of ['state.get', 'state.set', 'ui.open', 'ui.close', 'ui.resolve', 'process.run', 'command.register']) {
    assert.ok(usage.calls.has(call), `expected $.${call}( in hooks/register.mjs`);
  }
  for (const hook of ['session.start', 'command.run', 'ui.render', 'turn.step']) {
    assert.ok(usage.hooks.has(hook), `expected on('${hook}') in hooks/register.mjs`);
  }
  assert.ok(usage.elements.has('Box') && usage.elements.has('Text'), 'expected Box and Text read off $.ui.resolve');
  assert.ok(usage.components.has('Pane') && usage.components.has('ToolUse'), 'expected Pane and ToolUse render hooks');
});

test('the extractor ignores comments and reads destructured element tables', () => {
  const sample = [
    '// $.never.called(',
    "/* on('never.hooked', */",
    "on('ui.render', { component: 'Spinner' }, async ($, e) => {",
    '  const { Box, Text: Label } = $.ui.resolve(e);',
    '  await $.ui.log(`x`);',
    '});',
  ].join('\n');
  const found = extractModUsage(sample);
  assert.deepEqual([...found.calls].sort(), ['ui.log', 'ui.resolve']);
  assert.deepEqual([...found.hooks], ['ui.render']);
  assert.deepEqual([...found.elements].sort(), ['Box', 'Text']);
  assert.deepEqual([...found.components], ['Spinner']);
});

test('the extractor reads elements off a table whose name holds a dollar sign', () => {
  const sample = [
    "on('ui.render', { component: 'Spinner' }, async ($, e) => {",
    '  const $el = $.ui.resolve(e);',
    '  return $el.Box({ children: [x$el.Ghost(), $elX.Phantom(), $el.Text()] });',
    '});',
  ].join('\n');
  assert.deepEqual([...extractModUsage(sample).elements].sort(), ['Box', 'Text']);
});

test('the type reader finds nouns, events, elements and components in a declaration', () => {
  const sample = [
    '// Written by Claude Code 9.9.9.',
    "declare module 'claude-code' {",
    '  export interface CoreEngineInterface {',
    '      /** A comment holding { braces } and name: tokens. */',
    '      state: {',
    '          get: (key: StateAddress) => Promise<{ value: unknown }>;',
    '          set(key: StateAddress, value: unknown): Promise<void>;',
    '      };',
    '      readonly plugin: { name: string; root: string };',
    '  }',
    '  export type EventCalls = {',
    '      ui: { render: <C>(input: C) => Promise<void>; resolve: (e: unknown) => unknown };',
    '  };',
    '  type X = {',
    "      'session.start': SessionStartInput;",
    "      'turn.step'?: TurnStepInput;",
    '  };',
    "  type Y = { hook_event_name: 'SubagentStart' };",
    '  export interface Elements { terminal: { Box: A; Text: B }; mobile: { Box: A } }',
    "  export type RenderComponent = 'Pane' | 'ToolUse';",
    '}',
  ].join('\n');
  const parsed = parseEngineTypes(sample);
  assert.equal(parsed.version, '9.9.9');
  assert.deepEqual([...parsed.apiMembers.get('state')].sort(), ['get', 'set']);
  assert.deepEqual([...parsed.apiMembers.get('plugin')].sort(), ['name', 'root']);
  assert.ok(engineHasCall(parsed, 'ui.resolve'));
  assert.ok(!engineHasCall(parsed, 'state.delete'));
  assert.ok(engineHasEvent(parsed, 'turn.step'));
  assert.ok(engineHasEvent(parsed, 'classic.SubagentStart'));
  assert.ok(!engineHasEvent(parsed, 'classic.NoSuchEvent'));
  assert.deepEqual([...parsed.elements.get('mobile')], ['Box']);
  assert.deepEqual([...parsed.renderComponents], ['Pane', 'ToolUse']);
});

test('every $.<noun>.<method>( call is declared by the engine', { skip }, () => {
  assert.ok(engine.apiMembers.size > 0, 'CoreEngineInterface not found in the engine types');
  assert.deepEqual(missing(usage.calls, (call) => engineHasCall(engine, call)), []);
});

test('every on(<event>) hook names an engine event', { skip }, () => {
  assert.ok(engine.eventNames.size > 0, 'no event names found in the engine types');
  assert.deepEqual(missing(usage.hooks, (event) => engineHasEvent(engine, event)), []);
});

test('every ui.render component matcher names a render site', { skip }, () => {
  assert.ok(engine.renderComponents.size > 0, 'RenderComponent not found in the engine types');
  assert.deepEqual(missing(usage.components, (name) => engine.renderComponents.has(name)), []);
});

test('every element read off $.ui.resolve exists on every surface', { skip }, () => {
  assert.ok(engine.elements.size > 0, 'Elements not found in the engine types');
  const gaps = [];
  for (const [surface, table] of engine.elements) {
    for (const element of usage.elements) {
      if (!table.has(element)) gaps.push(`${surface}.${element}`);
    }
  }
  assert.deepEqual(gaps.sort(), []);
});
