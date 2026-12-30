/**
 * Hook conversion. Claude hooks become strictly disabled hooks.proposed.json
 * documents in AGY's hooks.json shape (named hook definitions, matcher groups
 * for tool events and flat handlers for the rest). Events AGY has no
 * equivalent for go to a separate review document. Hooks a native import
 * brings in are disabled the same way.
 */

import fs from 'node:fs';
import path from 'node:path';

import { AGENT_TOOL_MAP, HOOK_BRIDGE_SCRIPT_PATH, HOOK_EVENT_MAP } from './constants.mjs';
import { isDirectory, safeRealpath } from './fs-utils.mjs';
import { walkSafeContainedDirectory } from './plugin-discovery.mjs';

// AGY expects matcher/hooks groups for these events and flat handler lists
// for every other event.
const TOOL_EVENT_NAMES = new Set(['PreToolUse', 'PostToolUse']);
const AGY_EVENT_ORDER = Object.freeze([
  'SessionStart',
  'PreToolUse',
  'PostToolUse',
  'PreInvocation',
  'PostInvocation',
  'Stop',
]);

// Longest names first so MultiEdit is replaced before Edit and PowerShell
// before any name it contains.
const CLAUDE_TOOL_ENTRIES = Object.entries(AGENT_TOOL_MAP).sort((a, b) => b[0].length - a[0].length);
const PLAIN_ALTERNATION_RE = /^[A-Za-z0-9_|\-\s]+$/;
const MCP_SERVER_TOOL_RE = /^mcp__([A-Za-z0-9_-]+)__([A-Za-z0-9_-]+)$/;
const MCP_SERVER_RE = /^mcp__([A-Za-z0-9_-]+)$/;

/** @param {string} text */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * @param {object[]} warnings
 * @param {string} category
 * @param {string} target
 * @param {string} message
 */
function warn(warnings, category, target, message) {
  warnings.push({ category, target, message });
}

// AGY names the standard MCP tool call_mcp_tool and eager tools
// mcp_<server>_<tool>; Claude names them mcp__<server>__<tool>.
/** @param {string} token @returns {string | null} */
function mcpTokenToAgy(token) {
  const exact = MCP_SERVER_TOOL_RE.exec(token);
  if (exact) return `(?:call_mcp_tool|mcp_${exact[1]}_${exact[2]})`;
  const server = MCP_SERVER_RE.exec(token);
  if (server) return `(?:call_mcp_tool|mcp_${server[1]}_.*)`;
  return null;
}

/**
 * @param {string} text
 * @param {((count: number) => void) | undefined} [onTranslate]
 * @returns {string}
 */
function translateMcpRegex(text, onTranslate) {
  let out = text;
  let count = 0;
  /** @param {RegExp} pattern @param {(...args: any[]) => string} replacer */
  const replace = (pattern, replacer) => {
    out = out.replace(pattern, (...args) => {
      count += 1;
      return replacer(...args);
    });
  };
  replace(/(?<![A-Za-z0-9_])(?:mcp__\.\*|mcp__\.\+)/g, () => '(?:call_mcp_tool|mcp_.*)');
  replace(/(?<![A-Za-z0-9_])mcp__([A-Za-z0-9_-]+)__(?:\.\*|\.\+|\*)/g, (_m, srv) => `(?:call_mcp_tool|mcp_${srv}_.*)`);
  replace(/(?<![A-Za-z0-9_])mcp__([A-Za-z0-9_-]+)__([A-Za-z0-9_-]+)/g, (_m, srv, tool) => `(?:call_mcp_tool|mcp_${srv}_${tool})`);
  replace(/(?<![A-Za-z0-9_])mcp__([A-Za-z0-9_-]+)(?![A-Za-z0-9_-])/g, (_m, srv) => `(?:call_mcp_tool|mcp_${srv}_.*)`);
  if (count > 0 && onTranslate) onTranslate(count);
  return out;
}

/**
 * Translate a Claude tool-name matcher regex into AGY's tool names.
 * @param {unknown} rawMatcher
 * @param {object[]} warnings
 * @param {string} targetLabel
 */
export function translateHookMatcher(rawMatcher, warnings, targetLabel) {
  if (typeof rawMatcher !== 'string') return rawMatcher;
  const matcher = rawMatcher.trim();
  if (matcher === '' || matcher === '*') return matcher;

  if (PLAIN_ALTERNATION_RE.test(matcher)) {
    const mapped = [];
    const seen = new Set();
    let mcpChanged = false;
    let unknown = [];
    for (const rawToken of matcher.split('|').map((t) => t.trim()).filter(Boolean)) {
      let token = rawToken;
      if (token === '*') {
        token = '*';
      } else if (Object.prototype.hasOwnProperty.call(AGENT_TOOL_MAP, token)) {
        token = AGENT_TOOL_MAP[token];
      } else if (token.startsWith('mcp__')) {
        const viaPattern = mcpTokenToAgy(token);
        if (viaPattern) {
          token = viaPattern;
          mcpChanged = true;
        } else {
          unknown.push(rawToken);
        }
      } else {
        unknown.push(rawToken);
      }
      if (!seen.has(token)) {
        seen.add(token);
        mapped.push(token);
      }
    }
    for (const name of unknown) {
      warn(warnings, 'hooks_matcher_unknown', targetLabel,
        `Claude hook matcher tool "${name}" has no AGY equivalent and was left as written; AGY matches its own tool names, so it will not match.`);
    }
    if (mcpChanged) {
      warn(warnings, 'hooks_matcher_mcp', targetLabel,
        `Claude MCP matcher "${matcher}" was translated to "${mapped.join('|')}": Claude names MCP tools mcp__<server>__<tool>, while AGY uses call_mcp_tool and eager names mcp_<server>_<tool>. Review this matcher.`);
    }
    return mapped.join('|');
  }

  // A regular expression. Replace every name AGY knows and keep the rest of
  // the expression; AGY's tool names and regex matching differ from Claude's.
  let out = translateMcpRegex(matcher, (count) => {
    warn(warnings, 'hooks_matcher_mcp', targetLabel,
      `Claude MCP matcher "${matcher}" was translated mechanically (${count} MCP pattern(s)): AGY uses call_mcp_tool and eager names mcp_<server>_<tool>. Review the regex.`);
  });
  for (const [claudeName, agyName] of CLAUDE_TOOL_ENTRIES) {
    out = out.replace(new RegExp(`\\b${escapeRegExp(claudeName)}\\b`, 'g'), agyName);
  }
  if (out !== matcher) {
    warn(warnings, 'hooks_matcher_regex', targetLabel,
      `Claude hook matcher regex "${matcher}" was translated mechanically to "${out}". AGY matches a different tool-name set, so review the regex and the tool names.`);
  } else {
    warn(warnings, 'hooks_matcher_regex', targetLabel,
      `Claude hook matcher regex "${matcher}" names no tool AGY knows and was kept as written; AGY matches its own tool names.`);
  }
  return out;
}

/** @param {Record<string, any>} entry @returns {Record<string, any>[]} */
function handlersOf(entry) {
  if (Array.isArray(entry.hooks)) {
    return entry.hooks.filter((h) => h && typeof h === 'object' && !Array.isArray(h));
  }
  // Some hooks files write the handler directly instead of wrapping it.
  if (typeof entry.command === 'string' || typeof entry.type === 'string') return [entry];
  return [];
}

/**
 * @param {Record<string, any>} handler
 * @param {object[]} warnings
 * @param {string} targetLabel
 * @returns {Record<string, any>}
 */
function normalizeHandler(handler, warnings, targetLabel) {
  const copy = JSON.parse(JSON.stringify(handler));
  delete copy.enabled;
  if (typeof copy.type === 'string' && copy.type && copy.type !== 'command') {
    warn(warnings, 'hooks_handler_type', targetLabel,
      `Claude hook handler type "${copy.type}" is not supported by AGY (only "command"); it is kept in the proposal for review but will not run.`);
  }
  return copy;
}

/**
 * Bridge registry for one hooks.proposed.json target. Each Claude command
 * handler is registered under a stable id and replaced in the proposal by a
 * call to hook-bridge.mjs, which translates the AGY payload and runs the
 * original command.
 */
export function createHookBridge() {
  /** @type {Record<string, { event: string, command: string, timeout?: number }>} */
  const entries = {};
  let count = 0;
  return {
    entries,
    register(event, command, timeout) {
      count += 1;
      const id = `hook-${count}`;
      /** @type {{ event: string, command: string, timeout?: number }} */
      const entry = { event, command };
      const seconds = Number(timeout);
      if (Number.isFinite(seconds) && seconds > 0) entry.timeout = Math.floor(seconds);
      entries[id] = entry;
      return id;
    },
  };
}

/**
 * Stage the bridge script and its command map beside a hooks.proposed.json.
 * @param {{ stageTextFile: Function }} ctx
 * @param {string} targetDir
 * @param {{ entries: Record<string, any> } | null | undefined} bridge
 * @param {string} label
 * @param {'user' | 'project' | 'plugin'} [scope]
 */
export function stageHookBridgeFiles({ stageTextFile }, targetDir, bridge, label, scope = 'user') {
  const entries = bridge && bridge.entries ? bridge.entries : {};
  if (Object.keys(entries).length === 0) return { files: 0, changed: false };
  const prefix = scope === 'plugin' ? 'plugin_' : scope === 'project' ? 'project_' : '';
  let changed = false;
  const source = fs.readFileSync(HOOK_BRIDGE_SCRIPT_PATH, 'utf8');
  const scriptStatus = stageTextFile(
    path.join(targetDir, 'hook-bridge.mjs'),
    source,
    `${prefix}hook_bridge`,
    `Copy the hook bridge into ${label}`
  );
  if (scriptStatus !== 'unchanged') changed = true;
  const configStatus = stageTextFile(
    path.join(targetDir, 'hook-bridge.json'),
    `${JSON.stringify({ version: 1, hooks: entries }, null, 2)}\n`,
    `${prefix}hook_bridge_config`,
    `Write the hook bridge command map for ${label}`
  );
  if (configStatus !== 'unchanged') changed = true;
  return { files: 2, changed };
}

/**
 * Convert Claude hook event maps into a disabled AGY hooks.proposed.json
 * document and, separately, a review document for events AGY does not have.
 * @param {Array<{ source: string, hooks: Record<string, any> }>} rawHooksSources
 * @param {object[]} warnings
 * @param {string} targetLabel
 * @param {{ hookId?: string, bridge?: { register(event: string, command: string, timeout?: any): string } | null }} [options]
 * @returns {{ mapped: Record<string, any> | null, unmapped: Record<string, any> | null, convertedCount: number, unmappedCount: number }}
 */
export function convertHooksObject(rawHooksSources, warnings, targetLabel, options = {}) {
  const hookId = options.hookId || 'claude-user';
  /** @type {Map<string, any[]>} */
  const mappedEvents = new Map();
  /** @type {Record<string, any[]>} */
  const unmappedEvents = {};
  let totalConverted = 0;
  let totalUnmapped = 0;

  for (const { source, hooks } of rawHooksSources) {
    if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) continue;

    for (const [eventName, entries] of Object.entries(hooks)) {
      if (eventName === 'enabled' || eventName === '_warning') continue;
      const list = Array.isArray(entries) ? entries : [entries];
      const agyEvent = HOOK_EVENT_MAP[eventName];

      for (const rawEntry of list) {
        if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
        const handlers = handlersOf(rawEntry);
        if (handlers.length === 0) continue;

        if (!agyEvent) {
          const copy = JSON.parse(JSON.stringify(rawEntry));
          copy._source = source;
          unmappedEvents[eventName] = [...(unmappedEvents[eventName] || []), copy];
          totalUnmapped += 1;
          continue;
        }

        const bridge = options.bridge || null;
        const normalizedHandlers = handlers.map((handler) => {
          const copy = normalizeHandler(handler, warnings, targetLabel);
          if (
            bridge
            && (copy.type === undefined || copy.type === 'command')
            && typeof copy.command === 'string'
            && copy.command.trim()
          ) {
            const id = bridge.register(eventName, copy.command, copy.timeout);
            copy.command = `node ./hook-bridge.mjs --config ./hook-bridge.json --id ${id}`;
          }
          return copy;
        });

        if (TOOL_EVENT_NAMES.has(agyEvent)) {
          const rawMatcher = typeof rawEntry.matcher === 'string' ? rawEntry.matcher : '*';
          const matcher = translateHookMatcher(rawMatcher, warnings, targetLabel);
          const group = {
            matcher,
            hooks: normalizedHandlers,
          };
          mappedEvents.set(agyEvent, [...(mappedEvents.get(agyEvent) || []), group]);
        } else {
          const matcher = typeof rawEntry.matcher === 'string' ? rawEntry.matcher.trim() : '';
          if (matcher && matcher !== '*') {
            warn(warnings, 'hooks_matcher_dropped', targetLabel,
              `Claude matcher "${matcher}" on ${eventName} was dropped: AGY runs ${agyEvent} handlers as a flat list without a matcher.`);
          }
          const flat = mappedEvents.get(agyEvent) || [];
          for (const h of normalizedHandlers) flat.push(h);
          mappedEvents.set(agyEvent, flat);
        }
        totalConverted += 1;
      }
    }
  }

  if (totalConverted === 0 && totalUnmapped === 0) {
    return { mapped: null, unmapped: null, convertedCount: 0, unmappedCount: 0 };
  }

  if (totalConverted > 0) {
    warnings.push({
      category: 'hooks',
      target: targetLabel,
      message:
        'Hooks are NEVER auto-enabled. Written strictly disabled ("enabled": false) to hooks.proposed.json under a named hook definition. Claude command handlers are wrapped with hook-bridge.mjs (copied beside the proposal with hook-bridge.json) to translate AGY camelCase payloads and exit-0 JSON decisions; review the proposal and bridge files before enabling, and remember AGY fails open when a hook process cannot start.',
    });
  }
  if (totalUnmapped > 0) {
    warnings.push({
      category: 'hooks_unmapped',
      target: targetLabel,
      message: `Unmapped Claude hook event(s) (${Object.keys(unmappedEvents).sort().join(', ')}) have no AGY event and were written to hooks.unmapped.proposed.json for manual review.`,
    });
  }

  /** @type {Record<string, any> | null} */
  let mapped = null;
  if (totalConverted > 0) {
    /** @type {Record<string, any>} */
    const hookBody = { enabled: false };
    for (const eventName of AGY_EVENT_ORDER) {
      if (mappedEvents.has(eventName)) hookBody[eventName] = mappedEvents.get(eventName);
    }
    for (const [eventName, entries] of mappedEvents) {
      if (!AGY_EVENT_ORDER.includes(eventName)) hookBody[eventName] = entries;
    }
    mapped = {
      _warning:
        'DISABLED PROPOSAL ONLY. Do not rename to hooks.json until every handler is ported from Claude Code (snake_case payloads and exit-2 blocking) to AGY (camelCase payloads and exit-0 JSON decisions; non-zero exits fail open).',
      [hookId]: hookBody,
    };
  }

  /** @type {Record<string, any> | null} */
  let unmapped = null;
  if (totalUnmapped > 0) {
    /** @type {Record<string, any>} */
    const sortedUnmapped = {};
    for (const eventName of Object.keys(unmappedEvents).sort()) sortedUnmapped[eventName] = unmappedEvents[eventName];
    unmapped = {
      _warning:
        'REVIEW ONLY. These Claude hook events have no AGY hook event and are not loaded by AGY; port or remove them by hand.',
      [hookId]: { enabled: false, ...sortedUnmapped },
    };
  }

  return { mapped, unmapped, convertedCount: totalConverted, unmappedCount: totalUnmapped };
}

/** @param {any} entry @returns {any} */
function stripEntryEnabled(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  const copy = JSON.parse(JSON.stringify(entry));
  delete copy.enabled;
  if (Array.isArray(copy.hooks)) {
    copy.hooks = copy.hooks.map((h) => {
      if (!h || typeof h !== 'object') return h;
      delete h.enabled;
      return h;
    });
  }
  return copy;
}

/** @param {any} rawDoc @returns {Record<string, any[]>} */
function eventsFromImportedDoc(rawDoc) {
  /** @type {Record<string, any[]>} */
  const events = {};
  /** @param {string} name @param {any[]} entries */
  const add = (name, entries) => {
    if (!Array.isArray(entries)) return;
    events[name] = [...(events[name] || []), ...entries.map(stripEntryEnabled)];
  };
  if (!rawDoc || typeof rawDoc !== 'object' || Array.isArray(rawDoc)) return events;
  if (rawDoc.hooks && typeof rawDoc.hooks === 'object' && !Array.isArray(rawDoc.hooks)) {
    for (const [name, entries] of Object.entries(rawDoc.hooks)) {
      if (name === 'enabled' || name === '_warning') continue;
      add(name, Array.isArray(entries) ? entries : [entries]);
    }
    return events;
  }
  for (const [name, value] of Object.entries(rawDoc)) {
    if (name === 'enabled' || name === '_warning') continue;
    if (Array.isArray(value)) {
      add(name, value);
    } else if (value && typeof value === 'object') {
      for (const [eventName, entries] of Object.entries(value)) {
        if (eventName === 'enabled' || eventName === '_warning') continue;
        add(eventName, Array.isArray(entries) ? entries : [entries]);
      }
    }
  }
  return events;
}

/**
 * @param {any[]} docs
 * @param {string} [hookId]
 */
export function mergeDisabledHooksDocs(docs, hookId = 'claude-plugin') {
  /** @type {Record<string, any[]>} */
  const mergedEvents = {};
  for (const rawDoc of docs) {
    for (const [eventName, entries] of Object.entries(eventsFromImportedDoc(rawDoc))) {
      mergedEvents[eventName] = [...(mergedEvents[eventName] || []), ...entries];
    }
  }
  return {
    _warning:
      'DISABLED PROPOSAL ONLY (post-processed from `agy plugin import claude`). Review and verify hook scripts before enabling.',
    [hookId]: { enabled: false, ...mergedEvents },
  };
}

export function normalizeRelativeHookPath(rawPath) {
  if (typeof rawPath !== 'string') return null;
  let p = rawPath.trim().replace(/\\/g, '/');
  while (p.startsWith('./')) p = p.slice(2);
  p = p.replace(/^\/+/, '');
  return p ? p.toLowerCase() : null;
}

export function isHookConfigPath(filePath) {
  const base = path.basename(filePath).toLowerCase();
  if (base === 'hooks.json' || base.endsWith('.hooks.json')) return true;
  return path.basename(path.dirname(filePath)).toLowerCase() === 'hooks' && base.endsWith('.json');
}

export function isImportedHookFilePath(relPosix, customHookRelPaths) {
  const lowerRel = relPosix.toLowerCase();
  if (lowerRel === 'hooks.proposed.json') return false;
  if (lowerRel === 'hooks.unmapped.proposed.json') return false;
  if (lowerRel === 'hooks.json') return true;
  if (lowerRel.startsWith('hooks/') && lowerRel.endsWith('.json')) return true;
  if (path.posix.basename(lowerRel).endsWith('.hooks.json')) return true;
  if (customHookRelPaths && customHookRelPaths.has(lowerRel)) return true;
  return false;
}

export function findPreExistingActiveHookFiles(destPluginDir, customHookRelPaths) {
  if (!isDirectory(destPluginDir)) return [];
  const rootReal = safeRealpath(destPluginDir);
  const visited = new Set([rootReal]);
  const existingFiles = [];
  const dummyWarnings = [];
  walkSafeContainedDirectory(
    rootReal,
    rootReal,
    '',
    existingFiles,
    dummyWarnings,
    visited,
    'native_import_symlink',
    'destination plugin'
  );
  const activeHooks = [];
  for (const f of existingFiles) {
    if (isImportedHookFilePath(f.relPath, customHookRelPaths)) {
      activeHooks.push({
        path: path.join(destPluginDir, f.relPath.split('/').join(path.sep)),
        relPath: f.relPath,
      });
    }
  }
  return activeHooks;
}
