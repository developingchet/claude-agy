// Static readers for the Claude Code engine's type declarations and for the
// engine API the plugin's hooks module uses. Shared by tests/contract.test.mjs
// and scripts/typecheck.mjs; zero dependencies, no TypeScript compiler.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ENGINE_TYPES_ENV = 'CLAUDE_CODE_TYPES';

function compareVersions(a, b) {
  const pa = a.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const pb = b.split('.').map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * The newest `plugin-authoring/types/claude-code.d.ts` the engine unpacked
 * under `<tmp>/claude/bundled-skills/<version>/<build>/`, or null.
 *
 * @param {string} [tempRoot]
 * @returns {string | null}
 */
export function findBundledEngineTypes(tempRoot = tmpdir()) {
  const base = join(tempRoot, 'claude', 'bundled-skills');
  const versions = safeReaddir(base).filter((name) => /^\d+(\.\d+)*$/.test(name)).sort(compareVersions).reverse();
  for (const version of versions) {
    const candidates = safeReaddir(join(base, version))
      .map((build) => join(base, version, build, 'plugin-authoring', 'types', 'claude-code.d.ts'))
      .filter((file) => existsSync(file))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    if (candidates.length > 0) return candidates[0];
  }
  return null;
}

/**
 * Locates the engine's API declarations: `CLAUDE_CODE_TYPES` (a .d.ts file or
 * a folder holding `claude-code/index.d.ts`), then the copy the engine writes
 * beside a loaded plugin, then the newest bundled plugin-authoring copy.
 *
 * @param {string} pluginRoot
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ file: string, source: string } | null}
 */
export function findEngineTypes(pluginRoot, env = process.env) {
  const fromEnv = typeof env[ENGINE_TYPES_ENV] === 'string' ? env[ENGINE_TYPES_ENV].trim() : '';
  if (fromEnv) {
    const target = resolve(fromEnv);
    const file = existsSync(target) && statSync(target).isDirectory() ? join(target, 'claude-code', 'index.d.ts') : target;
    if (existsSync(file)) return { file, source: ENGINE_TYPES_ENV };
    throw new Error(`${ENGINE_TYPES_ENV} names ${fromEnv}, which holds no engine type declarations`);
  }
  const beside = join(pluginRoot, '.claude-plugin', 'types', 'claude-code', 'index.d.ts');
  if (existsSync(beside)) return { file: beside, source: '.claude-plugin/types' };
  const bundled = findBundledEngineTypes();
  if (bundled) return { file: bundled, source: 'bundled plugin-authoring skill' };
  return null;
}

/**
 * Replaces comments with spaces, keeping string and template literals and
 * every offset intact, so later scans never match text inside a comment.
 *
 * @param {string} src
 * @returns {string}
 */
export function stripComments(src) {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '/' && next === '/') {
      const end = src.indexOf('\n', i);
      const stop = end === -1 ? src.length : end;
      out += ' '.repeat(stop - i);
      i = stop;
    } else if (ch === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
    } else if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== ch) {
        if (src[j] === '\\') j += 1;
        if (ch !== '`' && src[j] === '\n') break;
        j += 1;
      }
      out += src.slice(i, j + 1);
      i = j + 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

function findBlock(text, header) {
  const at = text.indexOf(header);
  if (at === -1) return null;
  const open = text.indexOf('{', at + header.length - 1);
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return null;
}

/**
 * Member names of an object type body, by nesting depth: depth 0 entries map
 * to the names declared inside them one level down.
 *
 * @param {string} body
 * @returns {Map<string, Set<string>>}
 */
function readNestedMembers(body) {
  const members = new Map();
  const memberRe = /^(?:readonly\s+)?([A-Za-z_$][\w$]*)\??\s*[:(<]/;
  let depth = 0;
  let parens = 0;
  /** @type {string | null} */
  let current = null;
  let previous = '{';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) current = null;
    } else if (ch === '(') parens += 1;
    else if (ch === ')') parens -= 1;
    else if (/[A-Za-z_$]/.test(ch) && parens === 0 && (previous === '{' || previous === ';') && depth <= 1) {
      const match = memberRe.exec(body.slice(i, i + 200));
      if (match) {
        if (depth === 0) {
          current = match[1];
          if (!members.has(current)) members.set(current, new Set());
        } else if (current) {
          members.get(current).add(match[1]);
        }
        i += match[0].length - 2;
        previous = '';
        continue;
      }
    }
    if (!/\s/.test(ch)) previous = ch;
  }
  return members;
}

/**
 * Reads what the contract tests compare against out of an engine .d.ts.
 *
 * @param {string} source the declarations' text
 */
export function parseEngineTypes(source) {
  const versionMatch = /Written by Claude Code (\d+(?:\.\d+)*)/.exec(source.slice(0, 400));
  const text = stripComments(source);

  const coreBody = findBlock(text, 'export interface CoreEngineInterface {');
  const apiMembers = coreBody ? readNestedMembers(coreBody) : new Map();

  const callsBody = findBlock(text, 'export type EventCalls = {');
  const eventCalls = callsBody ? readNestedMembers(callsBody) : new Map();

  const eventNames = new Set();
  for (const match of text.matchAll(/^\s*'([a-z][A-Za-z]*\.[A-Za-z]+)'\??\s*:/gm)) eventNames.add(match[1]);

  const classicEvents = new Set();
  for (const match of text.matchAll(/hook_event_name:\s*'([A-Za-z]+)'/g)) classicEvents.add(match[1]);

  const elementsBody = findBlock(text, 'export interface Elements {');
  const elements = elementsBody ? readNestedMembers(elementsBody) : new Map();

  const renderComponents = new Set();
  const componentMatch = /export type RenderComponent = ([^;]+);/.exec(text);
  if (componentMatch) {
    for (const match of componentMatch[1].matchAll(/'([A-Za-z]+)'/g)) renderComponents.add(match[1]);
  }

  return {
    version: versionMatch ? versionMatch[1] : null,
    apiMembers,
    eventCalls,
    eventNames,
    classicEvents,
    elements,
    renderComponents,
  };
}

/**
 * The engine API a hooks module uses, read from its source: each
 * `$.<noun>.<method>(` call, each `on('<event>'` hook, each element read off a
 * `$.ui.resolve(...)` table and each `ui.render` component matcher.
 *
 * @param {string} source the hooks module's text
 */
export function extractModUsage(source) {
  const text = stripComments(source);
  const calls = new Set();
  for (const match of text.matchAll(/\$\.([a-z][A-Za-z]*)\.([A-Za-z_][\w]*)\s*\(/g)) calls.add(`${match[1]}.${match[2]}`);

  const hooks = new Set();
  for (const match of text.matchAll(/\bon\(\s*['"]([^'"]+)['"]/g)) hooks.add(match[1]);

  const elements = new Set();
  for (const match of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\$\.ui\.resolve\(/g)) {
    const name = match[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const use of text.matchAll(new RegExp(`(?<![\\w$])${name}\\.([A-Z][A-Za-z]*)\\b`, 'g'))) elements.add(use[1]);
  }
  for (const match of text.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*\$\.ui\.resolve\(/g)) {
    for (const part of match[1].split(',')) {
      const name = part.split(':')[0].trim();
      if (/^[A-Z][A-Za-z]*$/.test(name)) elements.add(name);
    }
  }

  const components = new Set();
  for (const match of text.matchAll(/\bon\(\s*['"]ui\.render['"]\s*,\s*\{[^}]*?\bcomponent:\s*['"]([A-Za-z]+)['"]/g)) components.add(match[1]);

  return { calls, hooks, elements, components };
}

/**
 * Whether the engine declares `$.<noun>.<method>`, as a core API member or
 * as one of its events' calls.
 *
 * @param {ReturnType<typeof parseEngineTypes>} engine
 * @param {string} call `noun.method`
 */
export function engineHasCall(engine, call) {
  const [noun, method] = call.split('.');
  if (engine.apiMembers.get(noun)?.has(method)) return true;
  if (engine.eventCalls.get(noun)?.has(method)) return true;
  return engine.eventNames.has(call);
}

/**
 * Whether a hook may be registered for `event`: an engine event, or a
 * classic settings event under `classic.`.
 *
 * @param {ReturnType<typeof parseEngineTypes>} engine
 * @param {string} event
 */
export function engineHasEvent(engine, event) {
  if (event.startsWith('classic.')) return engine.classicEvents.has(event.slice('classic.'.length));
  return engine.eventNames.has(event) || engineHasCall(engine, event);
}

/**
 * Loads and parses the engine types for a plugin, or explains why not.
 *
 * @param {string} pluginRoot
 */
export function loadEngineTypes(pluginRoot) {
  const found = findEngineTypes(pluginRoot);
  if (!found) {
    return {
      engine: null,
      found: null,
      reason: `no engine type declarations found: set ${ENGINE_TYPES_ENV}, or load the plugin once in Claude Code so it writes .claude-plugin/types/`,
    };
  }
  return { engine: parseEngineTypes(readFileSync(found.file, 'utf8')), found, reason: '' };
}
