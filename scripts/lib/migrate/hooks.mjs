/**
 * Hook conversion. Claude hooks become strictly disabled hooks.proposed.json
 * documents, and hooks that a native import brings in are disabled the same way.
 */

import path from 'node:path';

import { HOOK_EVENT_MAP, TOOL_MATCHER_REPLACEMENTS } from './constants.mjs';
import { isDirectory, safeRealpath } from './fs-utils.mjs';
import { walkSafeContainedDirectory } from './plugin-discovery.mjs';

function mapClaudeToolMatcher(matcher) {
  if (typeof matcher !== 'string') return matcher;
  let mapped = matcher;
  for (const [pattern, replacement] of TOOL_MATCHER_REPLACEMENTS) {
    mapped = mapped.replace(pattern, replacement);
  }
  return mapped;
}

export function convertHooksObject(rawHooksSources, warnings, targetLabel) {
  const mappedHooks = {};
  const unmappedHooks = {};
  let totalConverted = 0;
  let totalUnmapped = 0;

  for (const { source, hooks } of rawHooksSources) {
    if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) continue;

    for (const [eventName, entries] of Object.entries(hooks)) {
      const list = Array.isArray(entries) ? entries : [entries];
      const agyEvent = HOOK_EVENT_MAP[eventName];

      for (const rawEntry of list) {
        if (!rawEntry || typeof rawEntry !== 'object') continue;
        const entryCopy = JSON.parse(JSON.stringify(rawEntry));
        const originalMatcher = typeof entryCopy.matcher === 'string' ? entryCopy.matcher : undefined;
        const mappedMatcher = originalMatcher !== undefined ? mapClaudeToolMatcher(originalMatcher) : undefined;

        /** @type {Record<string, any>} */
        const proposedEntry = {
          enabled: false,
          source,
          ...(mappedMatcher !== undefined ? { matcher: mappedMatcher } : {}),
          ...(originalMatcher !== undefined && originalMatcher !== mappedMatcher
            ? { original_matcher: originalMatcher }
            : {}),
          ...(agyEvent && agyEvent !== eventName ? { original_event: eventName } : {}),
        };

        if (Array.isArray(entryCopy.hooks)) {
          proposedEntry.hooks = entryCopy.hooks.map((h) =>
            h && typeof h === 'object' ? { ...h, enabled: false } : h
          );
        } else {
          for (const [k, v] of Object.entries(entryCopy)) {
            if (k !== 'matcher' && k !== 'enabled') {
              proposedEntry[k] = v;
            }
          }
        }

        if (agyEvent) {
          if (!mappedHooks[agyEvent]) mappedHooks[agyEvent] = [];
          mappedHooks[agyEvent].push(proposedEntry);
          totalConverted += 1;
        } else {
          if (!unmappedHooks[eventName]) unmappedHooks[eventName] = [];
          unmappedHooks[eventName].push(proposedEntry);
          totalUnmapped += 1;
        }
      }
    }
  }

  if (totalConverted === 0 && totalUnmapped === 0) {
    return null;
  }

  warnings.push({
    category: 'hooks',
    target: targetLabel,
    message:
      'Hooks are NEVER auto-enabled. Written strictly disabled ("enabled": false) to hooks.proposed.json. Claude hook scripts use snake_case payloads + exit code 2 to block, whereas AGY hooks use camelCase payloads + exit code 0 JSON decisions and fail open on non-zero exit.',
  });

  if (totalUnmapped > 0) {
    warnings.push({
      category: 'hooks_unmapped',
      target: targetLabel,
      message: `Unmapped Claude hook event(s) (${Object.keys(unmappedHooks).join(', ')}) have no direct AGY event mapping and were placed under "unmapped_hooks" (disabled).`,
    });
  }

  const payload = {
    enabled: false,
    _warning:
      'DISABLED PROPOSAL ONLY. Do not rename to hooks.json until scripts are ported from Claude Code (snake_case + exit-2 blocking) to AGY (camelCase + exit-0 JSON; non-zero exits fail open).',
    hooks: mappedHooks,
  };
  if (totalUnmapped > 0) {
    payload.unmapped_hooks = unmappedHooks;
  }

  return payload;
}

function disableImportedHooksDoc(rawDoc) {
  const disableHookList = (list) => {
    const arr = Array.isArray(list) ? list : [list];
    return arr.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const copy = { ...item, enabled: false };
      if (Array.isArray(copy.hooks)) {
        copy.hooks = copy.hooks.map((h) => (h && typeof h === 'object' ? { ...h, enabled: false } : h));
      }
      return copy;
    });
  };

  const sourceHooks =
    rawDoc && typeof rawDoc === 'object' && rawDoc.hooks && typeof rawDoc.hooks === 'object' && !Array.isArray(rawDoc.hooks)
      ? rawDoc.hooks
      : rawDoc && typeof rawDoc === 'object' && !Array.isArray(rawDoc)
        ? rawDoc
        : {};

  const disabledHooks = {};
  for (const [eventName, entries] of Object.entries(sourceHooks)) {
    if (eventName === 'enabled' || eventName === '_warning') continue;
    disabledHooks[eventName] = disableHookList(entries);
  }

  return {
    enabled: false,
    _warning:
      'DISABLED PROPOSAL ONLY (post-processed from `agy plugin import claude`). Review and verify hook scripts before enabling.',
    hooks: disabledHooks,
  };
}

export function mergeDisabledHooksDocs(docs) {
  const mergedHooks = {};
  for (const rawDoc of docs) {
    const disabled = disableImportedHooksDoc(rawDoc);
    for (const [eventName, entries] of Object.entries(disabled.hooks || {})) {
      if (!mergedHooks[eventName]) mergedHooks[eventName] = [];
      mergedHooks[eventName].push(...entries);
    }
  }
  return {
    enabled: false,
    _warning:
      'DISABLED PROPOSAL ONLY (post-processed from `agy plugin import claude`). Review and verify hook scripts before enabling.',
    hooks: mergedHooks,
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
