/**
 * Plans user hooks (disabled hooks.proposed.json) and permission translation:
 * review-only documents by default, settings merges with --apply-permissions.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  MIGRATE_SCRIPT_PATH,
  PERMISSION_GUARD_HOOK_ID,
  PERMISSION_GUARD_SCRIPT_PATH,
} from './constants.mjs';
import { buildDesktopPermissionsGuideMarkdown } from './desktop-guide.mjs';
import { isRegularFile, pathExists, readJsonSafe, safeRealpath } from './fs-utils.mjs';
import { convertHooksObject, createHookBridge, stageHookBridgeFiles } from './hooks.mjs';
import { shellQuote } from './output.mjs';
import { resolveContainedRealpath } from './path-guard.mjs';
import { buildPermissionGuardConfig, buildPermissionGuardHooksDoc } from './permission-guard-rules.mjs';
import { collectMcpPreToolUseMatchers } from '../policy/compile-agy.mjs';
import {
  buildPermissionsNotesMarkdown,
  translateClaudePermissionRule,
} from './permission-rules.mjs';

function isPermissionGuardActive(pluginDir) {
  const activeHooksPath = path.join(pluginDir, 'hooks.json');
  if (!isRegularFile(activeHooksPath)) return false;
  const parsed = readJsonSafe(activeHooksPath);
  if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
    return false;
  }
  const entry = parsed.data[PERMISSION_GUARD_HOOK_ID];
  return Boolean(entry && typeof entry === 'object' && entry.enabled === true);
}

function buildPermissionsSynopsis({
  allowRules,
  askRules,
  denyRules,
  managedRuleCount,
  translatedAllow,
  translatedAsk,
  translatedDeny,
  unconvertible,
  unenforcedAskRules,
  unenforcedDenyRules,
  projectAllowCount,
  appliedMode,
  recordedMode,
  cliSettingsPath,
  guardStaged,
  guardActive,
  enableGuardCommand,
}) {
  const unconvertibleDenyAsk = unconvertible.filter((item) => item.bucket !== 'allow');
  const refusedAllow = unconvertible.filter((item) => item.bucket === 'allow');
  const unenforcedTotal = unenforcedAskRules.length + unenforcedDenyRules.length;
  /** @type {Array<{ severity: 'high' | 'medium' | 'low', category: string, summary: string }>} */
  const criticalGaps = [];

  if (unconvertibleDenyAsk.length > 0) {
    criticalGaps.push({
      severity: 'high',
      category: 'unconvertible_deny_ask',
      summary: `${unconvertibleDenyAsk.length} deny/ask rule(s) could not translate for AGY CLI (${unconvertibleDenyAsk.slice(0, 3).map((r) => r.rule).join(', ')}${unconvertibleDenyAsk.length > 3 ? ', ...' : ''}).`,
    });
  }
  if (guardStaged && !guardActive) {
    criticalGaps.push({
      severity: 'high',
      category: 'desktop_sync',
      summary: `Antigravity Desktop uses a separate UI rule store from AGY CLI settings.json. Enable the synced ${PERMISSION_GUARD_HOOK_ID} PreToolUse guard (${enableGuardCommand}) to enforce deny/ask rules and wildcard globs in both Desktop and CLI.`,
    });
  } else if (guardStaged && guardActive) {
    criticalGaps.push({
      severity: 'low',
      category: 'desktop_sync',
      summary: `Antigravity Desktop UI rules stay separate from CLI settings.json, but the synced ${PERMISSION_GUARD_HOOK_ID} PreToolUse guard is active and enforces deny/ask rules (including wildcard globs) in both Desktop and CLI.`,
    });
  }
  if (unenforcedTotal > 0) {
    const sampleList = [...unenforcedDenyRules.slice(0, 4), ...unenforcedAskRules.slice(0, 2)].join(', ');
    criticalGaps.push({
      severity: guardActive ? 'medium' : 'high',
      category: 'unenforced_wildcards',
      summary: guardActive
        ? `${unenforcedTotal} wildcard file rule(s) (${unenforcedDenyRules.length} deny, ${unenforcedAskRules.length} ask) may not enforce natively in AGY CLI, but are covered by the active ${PERMISSION_GUARD_HOOK_ID} guard (${sampleList}).`
        : `${unenforcedTotal} wildcard file rule(s) (${unenforcedDenyRules.length} deny, ${unenforcedAskRules.length} ask) may not enforce natively in AGY CLI because AGY matches literal paths/directories (${sampleList}). Enable ${PERMISSION_GUARD_HOOK_ID} or use --enforce client.`,
    });
  }
  if (managedRuleCount > 0) {
    criticalGaps.push({
      severity: 'medium',
      category: 'managed_read_only',
      summary: `${managedRuleCount} organization-managed Claude permission rule(s) are read-only and never merged into user AGY settings.`,
    });
  }
  if (projectAllowCount > 0) {
    criticalGaps.push({
      severity: 'low',
      category: 'project_allow_review_only',
      summary: `${projectAllowCount} repository-only allow rule(s) stayed out of global AGY settings for per-project review.`,
    });
  }
  if (refusedAllow.length > 0) {
    criticalGaps.push({
      severity: 'low',
      category: 'refused_allow',
      summary: `${refusedAllow.length} allow rule(s) were refused (hook-guarded MCP allows, broad wildcards, or env-prefixed commands — convenience prompts only).`,
    });
  }

  return {
    source_counts: {
      allow: allowRules.length,
      ask: askRules.length,
      deny: denyRules.length,
      managed: managedRuleCount,
    },
    translated_counts: {
      allow: translatedAllow.length,
      ask: translatedAsk.length,
      deny: translatedDeny.length,
      unconvertible: unconvertible.length,
    },
    applied_mode: appliedMode,
    recorded_mode: recordedMode,
    cli_settings_path: cliSettingsPath,
    desktop_sync: {
      native_ui_synced: false,
      guard_staged: guardStaged,
      guard_active: guardActive,
      guard_hook_id: PERMISSION_GUARD_HOOK_ID,
      enable_command: enableGuardCommand,
    },
    unenforced_wildcards: {
      total: unenforcedTotal,
      ask: unenforcedAskRules.length,
      deny: unenforcedDenyRules.length,
      samples: {
        ask: unenforcedAskRules.slice(0, 5),
        deny: unenforcedDenyRules.slice(0, 8),
      },
    },
    unconvertible_deny_ask: unconvertibleDenyAsk,
    refused_allow: refusedAllow,
    project_allow_review_only_count: projectAllowCount,
    managed_read_only_count: managedRuleCount,
    critical_gaps: criticalGaps,
  };
}

/**
 * Where a settings file's path rules resolve. Claude Code anchors `/path` at the
 * working directory for repository settings and at the settings file's
 * directory otherwise; user settings have no fixed working directory, so their
 * relative paths stay relative to the AGY workspace root.
 */
function permissionContextFor(sf, scope, homeDir) {
  if (scope === 'project') {
    return { cwd: sf.repoRoot, settingsDir: sf.repoRoot, home: homeDir };
  }
  return { settingsDir: path.dirname(sf.path), home: homeDir };
}

/**
 * Hooks (~/.claude/settings.json + ~/.claude/settings.local.json)
 */
export function planUserHooks(ctx) {
  const { claudeUserPluginDir, flags, guardedMcpMatchers, loadedSettings, migratedMcpPrefixMap, parity, stageTextFile, warnings } = ctx;
  const userHookSources = [];
  for (const sf of loadedSettings) {
    if (sf.data.hooks && typeof sf.data.hooks === 'object') {
      userHookSources.push({ source: sf.label, hooks: sf.data.hooks });
      if (guardedMcpMatchers) {
        for (const matcher of collectMcpPreToolUseMatchers(sf.data.hooks)) guardedMcpMatchers.add(matcher);
      }
    }
  }

  if (userHookSources.length > 0) {
    const bridge = createHookBridge();
    const converted = convertHooksObject(
      userHookSources,
      warnings,
      path.join(claudeUserPluginDir, 'hooks.proposed.json'),
      { hookId: 'claude-user', bridge }
    );
    if (converted.mapped || converted.unmapped) {
      parity.hooks.discovered += 1;
      flags.needsClaudeUserPlugin = true;
      let changed = false;
      if (converted.mapped) {
        const stagedBridge = stageHookBridgeFiles(
          { stageTextFile, stagedBridgePaths: ctx.stagedBridgePaths },
          claudeUserPluginDir,
          bridge,
          'claude-user hooks',
          'user',
          { serverPrefixMap: migratedMcpPrefixMap }
        );
        if (stagedBridge.changed) changed = true;
        const st = stageTextFile(
          path.join(claudeUserPluginDir, 'hooks.proposed.json'),
          `${JSON.stringify(converted.mapped, null, 2)}\n`,
          'user_hooks',
          'Write disabled hooks.proposed.json merged from settings.json and settings.local.json'
        );
        if (st !== 'unchanged') changed = true;
      }
      if (converted.unmapped) {
        const st = stageTextFile(
          path.join(claudeUserPluginDir, 'hooks.unmapped.proposed.json'),
          `${JSON.stringify(converted.unmapped, null, 2)}\n`,
          'user_hooks_unmapped',
          'Write review-only hooks.unmapped.proposed.json merged from settings.json and settings.local.json'
        );
        if (st !== 'unchanged') changed = true;
      }
      if (changed) parity.hooks.planned += 1;
      else parity.hooks.unchanged += 1;
    }
  }
}

/**
 * Permissions (allow, ask, deny -> proposed-permissions.json, MIGRATION_NOTES.md,
 *    and optional safe merge into ~/.gemini/antigravity-cli/settings.json)
 */
export function planPermissions(ctx) {
  const { applyPermissions, claudeUserPluginDir, flags, guardedMcpMatchers, loadedSettings, managedSettings,
    migratedMcpPrefixMap, migratedMcpServerAliases, notesApplyPermissions, options, parity, paths, permissionMerges, resolvedRepos,
    stageTextFile, staysBehind, unchangedItems, unreadableSources, warnings, youCheck } = ctx;
  /** @type {{ path: string, allow: string[], ask: string[], deny: string[] } | null} */
  let expectedPermissionRules = null;
  /** @type {Record<string, any> | null} */
  let permissionsSynopsis = null;
  const permSources = [...loadedSettings];
  if (options.includeRepos) {
    for (const repoRoot of resolvedRepos) {
      const repoRootReal = safeRealpath(repoRoot);
      for (const relName of ['settings.json', 'settings.local.json']) {
        const repoSettingsPath = path.join(repoRoot, '.claude', relName);
        if (!pathExists(repoSettingsPath)) continue;
        const settingsReal = resolveContainedRealpath(repoRootReal, repoSettingsPath);
        if (!settingsReal) {
          warnings.push({
            category: 'settings_symlink',
            target: repoSettingsPath,
            message: `Skipped external/escaping symlink for ${repoSettingsPath} pointing outside repository root.`,
          });
          continue;
        }
        if (!isRegularFile(settingsReal)) continue;
        const parsed = readJsonSafe(settingsReal);
        if (parsed.ok && parsed.data && typeof parsed.data === 'object') {
          permSources.push({ path: settingsReal, label: repoSettingsPath, scope: 'project', repoRoot: repoRootReal, data: parsed.data });
        } else if (!parsed.ok) {
          unreadableSources.push(repoSettingsPath);
          warnings.push({
            category: 'settings',
            target: repoSettingsPath,
            message: `Failed to parse ${repoSettingsPath}: ${parsed.error}`,
          });
        }
      }
    }
  }

  const allowSet = new Set();
  const askSet = new Set();
  const denySet = new Set();
  const managedAllowSet = new Set();
  const managedAskSet = new Set();
  const managedDenySet = new Set();
  // Rule origin is kept so a project-scoped allow rule is never promoted into
  // the user-wide AGY settings file, and managed rules stay read-only.
  const permissionScopes = new Map();
  const permissionContexts = new Map();
  const noteRule = (r, bucket, scope, ctx, ctxKey) => {
    if (typeof r !== 'string' || !r.trim()) return;
    // Keyed by bucket too: the same rule text in another repo's deny list
    // must not resolve paths for this repo's allow list.
    const key = `${bucket}\0${r.trim()}`;
    const bases = permissionContexts.get(key) || [];
    // The same rule text can come from several settings files; a relative
    // path resolves against each of them, so keep every context.
    if (!bases.some((b) => b.key === ctxKey && b.scope === scope)) {
      bases.push({ key: ctxKey, ctx, scope });
    }
    permissionContexts.set(key, bases);
    const scopes = permissionScopes.get(key) || new Set();
    scopes.add(scope);
    permissionScopes.set(key, scopes);
  };
  const collectSource = (sf) => {
    const perms = sf.data.permissions;
    if (!perms || typeof perms !== 'object') return;
    const scope = sf.scope === 'project' ? 'project' : sf.scope === 'managed' ? 'managed' : 'user';
    const ctx = permissionContextFor(sf, scope, paths.homeDir);
    const ctxKey = JSON.stringify(ctx);
    const targets = scope === 'managed'
      ? { allow: managedAllowSet, ask: managedAskSet, deny: managedDenySet }
      : { allow: allowSet, ask: askSet, deny: denySet };
    for (const bucket of ['allow', 'ask', 'deny']) {
      if (!Array.isArray(perms[bucket])) continue;
      for (const r of perms[bucket]) {
        if (typeof r !== 'string' || !r.trim()) continue;
        targets[bucket].add(r.trim());
        noteRule(r, bucket, scope, ctx, ctxKey);
      }
    }
  };
  for (const sf of permSources) collectSource(sf);
  if (managedSettings && managedSettings.data && typeof managedSettings.data === 'object') {
    collectSource(managedSettings);
  }

  const allowRules = [...allowSet];
  const askRules = [...askSet];
  const denyRules = [...denySet];
  const managedAllowRules = [...managedAllowSet];
  const managedAskRules = [...managedAskSet];
  const managedDenyRules = [...managedDenySet];
  const managedRuleCount = managedAllowRules.length + managedAskRules.length + managedDenyRules.length;
  parity.permissions.discovered = allowRules.length + askRules.length + denyRules.length + managedRuleCount;

  // Collect PreToolUse MCP matchers from all permission-bearing settings files
  // so allow rules are refused even when --only permissions skips hook staging.
  const hookMatcherSet = guardedMcpMatchers || new Set();
  for (const sf of permSources) {
    for (const matcher of collectMcpPreToolUseMatchers(sf.data?.hooks)) hookMatcherSet.add(matcher);
  }
  if (managedSettings && managedSettings.data && typeof managedSettings.data === 'object') {
    for (const matcher of collectMcpPreToolUseMatchers(managedSettings.data.hooks)) hookMatcherSet.add(matcher);
  }
  const activeGuardedMatchers = [...hookMatcherSet].sort();
  const extraTranslateContext = {
    guardedMcpMatchers: activeGuardedMatchers,
    mcpServerAliases: migratedMcpServerAliases,
  };

  if (managedSettings && managedSettings.data && typeof managedSettings.data === 'object') {
    const managedHooks = managedSettings.data.hooks;
    if (managedHooks && typeof managedHooks === 'object' && !Array.isArray(managedHooks)
      && Object.keys(managedHooks).length > 0) {
      staysBehind.push({
        category: 'managed_settings_hooks',
        path: managedSettings.path,
        reason: 'Organization-managed Claude Code hooks stay enforced in Claude Code and are not migrated into AGY.',
      });
    }
  }

  if (parity.permissions.discovered > 0) {
    const translatedAllow = [];
    const translatedAsk = [];
    const translatedDeny = [];
    const seenTranslated = { allow: new Set(), ask: new Set(), deny: new Set() };
    const unconvertible = [];
    /** @type {string[]} */
    const unenforcedAskRules = [];
    /** @type {string[]} */
    const unenforcedDenyRules = [];

    const translateBucket = (rawList, bucketKey, outArr, opts = {}) => {
      const onlyScopes = opts.onlyScopes || null;
      const quiet = opts.quiet === true;
      const seen = opts.seen || seenTranslated[bucketKey];
      for (const rawRule of rawList) {
        if (onlyScopes) {
          const scopes = permissionScopes.get(`${bucketKey}\0${rawRule}`);
          if (!scopes || ![...scopes].some((s) => onlyScopes.has(s))) continue;
        }
        const allBases = permissionContexts.get(`${bucketKey}\0${rawRule}`) || [{ ctx: null, scope: 'user' }];
        const bases = onlyScopes ? allBases.filter((b) => onlyScopes.has(b.scope)) : allBases;
        let translatedAny = false;
        /** @type {string | null} */
        let unmatched = null;
        /** @type {import('./permission-rules.mjs').PermissionRefusal | null} */
        let lastFailure = null;
        for (const base of bases) {
          const tr = translateClaudePermissionRule(rawRule, bucketKey, { ...(base.ctx || {}), ...extraTranslateContext });
          if (tr.ok) {
            translatedAny = true;
            unmatched = unmatched ?? tr.unmatched;
            for (const rule of tr.rules) {
              if (seen.has(rule)) continue;
              seen.add(rule);
              outArr.push(rule);
            }
          } else {
            lastFailure = tr;
          }
        }
        if (unmatched && !quiet) {
          if (bucketKey === 'ask') unenforcedAskRules.push(rawRule);
          else if (bucketKey === 'deny') unenforcedDenyRules.push(rawRule);
          const item = {
            category: 'permissions_unenforced',
            target: paths.geminiCliSettingsPath,
            message: `permissions.${bucketKey} rule "${rawRule}" may not be enforced: ${unmatched}.`,
          };
          warnings.push(item);
          youCheck.push({ ...item });
        }
        if (translatedAny) continue;
        if (quiet) continue;
        const tr = lastFailure;
        unconvertible.push({ bucket: bucketKey, rule: rawRule, reason: tr?.reason });
        warnings.push({
          category: tr?.blocked_wildcard ? 'permissions_broad_wildcard' : 'permissions_unconvertible',
          target: paths.geminiCliSettingsPath,
          message: tr?.blocked_wildcard
            ? `Refused allow permission "${rawRule}": ${tr.detail}`
            : `Could not convert Claude permissions.${bucketKey} rule "${rawRule}": ${tr?.reason}`,
        });
      }
    };

    const nonManagedScopes = new Set(['user', 'project']);
    translateBucket(allowRules, 'allow', translatedAllow, { onlyScopes: nonManagedScopes });
    translateBucket(askRules, 'ask', translatedAsk, { onlyScopes: nonManagedScopes });
    translateBucket(denyRules, 'deny', translatedDeny, { onlyScopes: nonManagedScopes });

    // Managed (organization) rules are read-only: translate them for review
    // only and never merge them into the user's AGY settings file.
    /** @type {{ allow: string[], ask: string[], deny: string[], unconvertible: any[] } | null} */
    let managedReadOnly = null;
    if (managedRuleCount > 0) {
      /** @type {{ allow: string[], ask: string[], deny: string[], unconvertible: Array<{ bucket: string, rule: string, reason?: string }> }} */
      const managed = { allow: [], ask: [], deny: [], unconvertible: [] };
      const translateManagedBucket = (rawList, bucketKey, outArr) => {
        for (const rawRule of rawList) {
          const scopes = permissionScopes.get(`${bucketKey}\0${rawRule}`);
          if (!scopes || !scopes.has('managed')) continue;
          const bases = (permissionContexts.get(`${bucketKey}\0${rawRule}`) || [])
            .filter((b) => b.scope === 'managed');
          let translatedAny = false;
          /** @type {import('./permission-rules.mjs').PermissionRefusal | null} */
          let lastFailure = null;
          for (const base of bases) {
            const tr = translateClaudePermissionRule(rawRule, bucketKey, { ...(base.ctx || {}), ...extraTranslateContext });
            if (tr.ok) {
              translatedAny = true;
              for (const rule of tr.rules) {
                if (!outArr.includes(rule)) outArr.push(rule);
              }
            } else {
              lastFailure = tr;
            }
          }
          if (!translatedAny) {
            managed.unconvertible.push({ bucket: bucketKey, rule: rawRule, reason: lastFailure?.reason });
          }
        }
      };
      translateManagedBucket(managedAllowRules, 'allow', managed.allow);
      translateManagedBucket(managedAskRules, 'ask', managed.ask);
      translateManagedBucket(managedDenyRules, 'deny', managed.deny);
      managedReadOnly = managed;
    }

    // Only user-scoped allow rules may be staged into the user-wide AGY
    // settings file; a rule found only in a repository's settings stays a
    // review item for that repository.
    const translatedAllowUser = [];
    translateBucket(allowRules, 'allow', translatedAllowUser, {
      onlyScopes: new Set(['user']),
      quiet: true,
      seen: new Set(),
    });
    const translatedAllowUserSet = new Set(translatedAllowUser);
    const translatedAllowProjectOnly = translatedAllow.filter((r) => !translatedAllowUserSet.has(r));
    expectedPermissionRules = {
      path: path.resolve(paths.geminiCliSettingsPath),
      allow: translatedAllowUser,
      ask: translatedAsk,
      deny: translatedDeny,
    };

    const proposedPermissions = {
      allow: translatedAllow,
      ask: translatedAsk,
      deny: translatedDeny,
      project_allow_review_only: translatedAllowProjectOnly,
      unconvertible,
    };
    if (managedReadOnly) {
      proposedPermissions.managed_read_only = managedReadOnly;
      youCheck.push({
        category: 'permissions_managed',
        target: managedSettings.path,
        message: `Claude managed settings at ${managedSettings.path} define ${managedRuleCount} permission rule(s) (${managedAllowRules.length} allow, ${managedAskRules.length} ask, ${managedDenyRules.length} deny). They are read-only: translated copies are listed under managed_read_only in proposed-permissions.json and are never merged into ${paths.geminiCliSettingsPath}. Configure equivalent AGY policy for the organization.`,
      });
    }

    flags.needsClaudeUserPlugin = true;
    const proposedPermsPath = path.join(claudeUserPluginDir, 'proposed-permissions.json');
    const stProposed = stageTextFile(
      proposedPermsPath,
      `${JSON.stringify(proposedPermissions, null, 2)}\n`,
      'permissions_proposed',
      `Write translated proposed-permissions.json (${translatedAllow.length} allow, ${translatedAsk.length} ask, ${translatedDeny.length} deny, ${unconvertible.length} unconvertible)`
    );

    const notesPath = path.join(claudeUserPluginDir, 'MIGRATION_NOTES.md');
    const notesContent = buildPermissionsNotesMarkdown(
      { allow: allowRules, ask: askRules, deny: denyRules },
      proposedPermissions,
      notesApplyPermissions,
      permissionContexts,
      extraTranslateContext
    );
    const stNotes = stageTextFile(
      notesPath,
      notesContent,
      'permissions_notes',
      `Write human-reviewable MIGRATION_NOTES.md (${allowRules.length} allow, ${askRules.length} ask, ${denyRules.length} deny rules; apply_permissions=${notesApplyPermissions})`
    );

    const guardStaged = askRules.length + denyRules.length > 0;
    let stGuardScript = 'unchanged';
    let stGuardRules = 'unchanged';
    let stGuardProposal = 'unchanged';
    if (guardStaged) {
      const guardScriptSource = fs.readFileSync(PERMISSION_GUARD_SCRIPT_PATH, 'utf8');
      stGuardScript = stageTextFile(
        path.join(claudeUserPluginDir, 'permission-guard.mjs'),
        guardScriptSource,
        'permissions_guard_script',
        'Copy the permission guard into claude-user'
      );
      const guardConfig = buildPermissionGuardConfig({
        askRules,
        denyRules,
        permissionContexts,
        serverPrefixMap: migratedMcpPrefixMap,
        platform: process.platform,
      });
      stGuardRules = stageTextFile(
        path.join(claudeUserPluginDir, 'permission-guard.json'),
        `${JSON.stringify(guardConfig, null, 2)}\n`,
        'permissions_guard_rules',
        `Write permission-guard.json (${guardConfig.deny.length} deny, ${guardConfig.ask.length} ask rules)`
      );
      stGuardProposal = stageTextFile(
        path.join(claudeUserPluginDir, 'permissions-hooks.proposed.json'),
        `${JSON.stringify(buildPermissionGuardHooksDoc(), null, 2)}\n`,
        'permissions_guard_proposal',
        `Write disabled permissions-hooks.proposed.json for ${PERMISSION_GUARD_HOOK_ID}`
      );
    }

    const guidePath = path.join(claudeUserPluginDir, 'DESKTOP_PERMISSIONS_GUIDE.md');
    const guideContent = buildDesktopPermissionsGuideMarkdown({
      target: expectedPermissionRules,
      proposed: proposedPermissions,
      settingsPath: path.resolve(paths.geminiCliSettingsPath),
      guardStaged,
    });
    const stGuide = stageTextFile(
      guidePath,
      guideContent,
      'permissions_guide',
      'Write DESKTOP_PERMISSIONS_GUIDE.md with desktop copy-paste rules and the AGY settings sync diff'
    );

    if (
      stProposed === 'unchanged'
      && stNotes === 'unchanged'
      && stGuide === 'unchanged'
      && stGuardScript === 'unchanged'
      && stGuardRules === 'unchanged'
      && stGuardProposal === 'unchanged'
    ) {
      parity.permissions.unchanged += 1;
    } else {
      parity.permissions.planned += 1;
    }

    const enableGuardCommand = `node ${shellQuote(MIGRATE_SCRIPT_PATH)} --enable-hooks ${PERMISSION_GUARD_HOOK_ID} --smoke-test`;
    permissionsSynopsis = buildPermissionsSynopsis({
      allowRules,
      askRules,
      denyRules,
      managedRuleCount,
      translatedAllow,
      translatedAsk,
      translatedDeny,
      unconvertible,
      unenforcedAskRules,
      unenforcedDenyRules,
      projectAllowCount: translatedAllowProjectOnly.length,
      appliedMode: applyPermissions,
      recordedMode: notesApplyPermissions,
      cliSettingsPath: path.resolve(paths.geminiCliSettingsPath),
      guardStaged,
      guardActive: guardStaged && isPermissionGuardActive(claudeUserPluginDir),
      enableGuardCommand,
    });

    if (applyPermissions === 'off') {
      youCheck.push({
        category: 'permissions',
        target: notesPath,
        message: `Discovered ${allowRules.length} allow, ${askRules.length} ask, and ${denyRules.length} deny permission rule(s). Review-only default (--apply-permissions off): wrote proposed-permissions.json and MIGRATION_NOTES.md without modifying settings.json. Pass --apply-permissions deny-ask (safe tightening-only) or --apply-permissions all (with widening review), or enable live zero-sync via userConfig.sync_claude_permissions ("deny-ask" or "all").`,
      });
    } else {
      const settingsFile = path.resolve(paths.geminiCliSettingsPath);
      const settingsExists = isRegularFile(settingsFile);
      let existingSettings = {};
      let canMergeSettings = true;

      if (settingsExists) {
        const parsedSettings = readJsonSafe(settingsFile, { allowEmptyObject: true });
        if (parsedSettings.ok && parsedSettings.data && typeof parsedSettings.data === 'object' && !Array.isArray(parsedSettings.data)) {
          existingSettings = parsedSettings.data;
        } else {
          canMergeSettings = false;
          warnings.push({
            category: 'agy_settings',
            target: settingsFile,
            message: `Existing AGY settings.json could not be parsed (${parsedSettings.error || 'not an object'}); skipping --apply-permissions=${applyPermissions} merge to avoid overwriting malformed JSON.`,
          });
        }
      }

      if (canMergeSettings) {
        const existingPerms =
          existingSettings.permissions && typeof existingSettings.permissions === 'object'
            ? existingSettings.permissions
            : {};
        const existingAllowSet = new Set(Array.isArray(existingPerms.allow) ? existingPerms.allow : []);
        const existingAskSet = new Set(Array.isArray(existingPerms.ask) ? existingPerms.ask : []);
        const existingDenySet = new Set(Array.isArray(existingPerms.deny) ? existingPerms.deny : []);

        const deltaAllow =
          applyPermissions === 'all' ? translatedAllowUser.filter((r) => !existingAllowSet.has(r)) : [];
        const deltaAsk = translatedAsk.filter((r) => !existingAskSet.has(r));
        const deltaDeny = translatedDeny.filter((r) => !existingDenySet.has(r));

        if (translatedAllowProjectOnly.length > 0) {
          warnings.push({
            category: 'permissions_project_allow',
            target: settingsFile,
            message: `${translatedAllowProjectOnly.length} allow rule(s) came only from repository settings and are not staged into the user-wide ${settingsFile}; review them in proposed-permissions.json (project_allow_review_only) and apply per repository.`,
          });
        }

        if (applyPermissions === 'all' && translatedAllow.length > 0) {
          warnings.push({
            category: 'permissions_widening',
            target: settingsFile,
            message: `WIDENING WARNING (--apply-permissions all): staging ${deltaAllow.length} scoped allow rule(s) into ${settingsFile} in addition to ask/deny. Review every rule carefully before confirming --plan-id.`,
          });
          youCheck.push({
            category: 'permissions_widening',
            target: settingsFile,
            message: `Confirm before --apply: --apply-permissions all will add ${deltaAllow.length} scoped allow, ${deltaAsk.length} ask, and ${deltaDeny.length} deny rule(s) to ${settingsFile} (overly broad wildcards were blocked).`,
          });
        }

        const totalDelta = deltaAllow.length + deltaAsk.length + deltaDeny.length;
        if (totalDelta > 0) {
          permissionMerges.push({
            path: settingsFile,
            mode: applyPermissions,
            allow: deltaAllow,
            ask: deltaAsk,
            deny: deltaDeny,
            create_if_missing: !settingsExists,
            category: 'permissions_merge',
            detail:
              applyPermissions === 'deny-ask'
                ? `Merge tightening-only permissions (${deltaAsk.length} ask, ${deltaDeny.length} deny) into ${settingsFile}`
                : `Merge scoped permissions (${deltaAllow.length} allow, ${deltaAsk.length} ask, ${deltaDeny.length} deny) into ${settingsFile}`,
          });
          parity.permissions.applied_rules = totalDelta;
          parity.permissions.planned += totalDelta;
        } else {
          unchangedItems.push({
            category: 'permissions_merge',
            target: settingsFile,
            detail: `All translated ${applyPermissions} permission rule(s) are already present in ${settingsFile}`,
          });
          parity.permissions.unchanged += 1;
        }
      }
    }
  }
  return { expectedPermissionRules, permissionsSynopsis };
}
