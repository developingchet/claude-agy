/**
 * Translation of single Claude permission rules into AGY permission rules through
 * the parsed-command policy engine, and the MIGRATION_NOTES.md review document for
 * the permission set.
 */

import { translateClaudeRule } from '../policy/translate.mjs';

/**
 * Where a rule's paths resolve. A rule from user settings has no fixed working
 * directory, so its relative paths become targets relative to the AGY workspace
 * root; a rule from a repository's settings resolves against that repository.
 * @typedef {object} RuleContext
 * @property {string} [cwd] working directory for relative path rules
 * @property {string} [settingsDir] directory that `/path` rules anchor at
 * @property {string} [home] home directory for `~/` rules
 * @property {string} [platform] Node platform name; `win32` selects Windows path handling
 * @property {readonly string[]} [guardedMcpMatchers] PreToolUse MCP matchers blocking allow rules
 * @property {Map<string, Iterable<string>> | Record<string, readonly string[]>} [mcpServerAliases]
 *   AGY plugin-prefixed server names emitted alongside migrated MCP servers
 */

/**
 * @typedef {{ ok: true, original: string, rule: string, rules: string[], notes: string[], unmatched: string | null }} PermissionTranslation
 * @typedef {{ ok: false, original: string, reason: string, blocked_wildcard?: boolean, detail?: string }} PermissionRefusal
 */

/**
 * Translate one Claude permission rule. Allow rules that could widen what Claude
 * Code allows are refused with `blocked_wildcard: true`; deny and ask rules
 * compile to forms that match at least what Claude Code matches.
 * @param {unknown} rule
 * @param {'allow'|'ask'|'deny'} [bucket]
 * @param {RuleContext|null} [context]
 * @returns {PermissionTranslation | PermissionRefusal}
 */
export function translateClaudePermissionRule(rule, bucket = 'allow', context = null) {
  const s = typeof rule === 'string' ? rule.trim() : '';
  const ctx = context || {};
  const res = translateClaudeRule(s, bucket, {
    platform: (ctx.platform || process.platform) === 'win32' ? 'win32' : 'posix',
    cwd: ctx.cwd,
    settingsDir: ctx.settingsDir,
    home: ctx.home,
    workspaceRelative: !ctx.cwd,
    guardedMcpMatchers: ctx.guardedMcpMatchers,
    mcpServerAliases: ctx.mcpServerAliases,
  });
  if (res.ok) {
    return { ok: true, original: s, rule: res.rules[0], rules: res.rules, notes: res.notes, unmatched: res.unmatched ?? null };
  }
  if (!res.reportable) {
    return { ok: false, original: s, reason: `No Antigravity permission rule equivalent (${res.reason}).` };
  }
  if (bucket === 'allow') {
    return { ok: false, blocked_wildcard: true, original: s, reason: `Refused allow rule: ${res.reason}.`, detail: res.reason };
  }
  return { ok: false, original: s, reason: `Cannot be expressed as an Antigravity rule: ${res.reason}.` };
}

/**
 * @param {any} rawBuckets
 * @param {any} translated
 * @param {string} applyPermissionsMode
 * @param {Map<string, any>} [permissionContexts]
 * @param {Record<string, any> | null} [extraContext]
 */
export function buildPermissionsNotesMarkdown(rawBuckets, translated, applyPermissionsMode, permissionContexts = new Map(), extraContext = null) {
  const modeSummary =
    applyPermissionsMode === 'deny-ask'
      ? '> **Safe tightening-only apply mode (`--apply-permissions deny-ask`):** Translated `permissions.deny` and `permissions.ask` rules are staged for merge into `~/.gemini/antigravity-cli/settings.json`; `permissions.allow` rules are NOT auto-applied.'
      : applyPermissionsMode === 'all'
        ? '> **Full scoped apply mode (`--apply-permissions all`):** Translated `permissions.deny`, `permissions.ask`, and scoped `permissions.allow` rules are staged for merge into `~/.gemini/antigravity-cli/settings.json` after `--plan-id` approval. Overly broad wildcard bypasses (`Bash(*)`, `PowerShell(*)`, `Edit(*)`, `Write(*)`, `command(*)`, `write_file(*)`) are explicitly refused.'
        : '> **Review-only mode (`--apply-permissions off`, default):** Permissions were NOT modified in `~/.gemini/antigravity-cli/settings.json`. Pass `--apply-permissions deny-ask` for safe tightening-only merge, `--apply-permissions all` for full scoped merge, or enable live zero-sync runtime enforcement via `userConfig.sync_claude_permissions` (`"deny-ask"` or `"all"`) in Claude Code\'s plugin settings (which uses AGY\'s official session-only `--settings` flag within Google/Antigravity Terms of Service Clause 6).';

  const lines = [
    '# Claude Code -> Antigravity (`agy`) Migration Notes',
    '',
    modeSummary,
    '',
    '## Single-Source-of-Truth Live Runtime Sync Option',
    '',
    'If you prefer **zero-sync translated-subset permissions** from Claude Code without duplicating rules into `~/.gemini/antigravity-cli/settings.json`, set `userConfig.sync_claude_permissions` to `"deny-ask"` (tightening-only) or `"all"` (full scoped `allow`/`ask`/`deny`, blocking overly broad wildcards) in Claude Code\'s plugin settings — or pass `--sync-claude-permissions=deny-ask` / `--sync-claude-permissions=all` to `scripts/agy.mjs` (uses AGY\'s official session-only `--settings` flag cleanly within Google/Antigravity Terms of Service Clause 6).',
    '',
    '## Windows Compatibility Warning (`agy v1.5.8+`)',
    '',
    'On Windows (`agy v1.5.8+`), `PowerShell` and `cmd.exe` **disable command prefix matching** and require either **exact full-line matches** or explicit `regex:` patterns. Allow rules below are therefore translated into anchored `command(regex:^...$)` patterns that match the same full command line on Linux, WSL, and Windows; deny and ask rules add an unanchored regex so they also match inside chained commands. File paths use forward slashes and keep Windows drive letters (`C:/...`), which AGY needs to match a Windows path; AGY does not match wildcard patterns in file rules, so a deny or ask rule that compiles only to patterns is reported as possibly unenforced; relative paths from user settings are relative to the AGY workspace root, and paths from repository settings resolve against that repository.',
    '',
    '## How Rules Are Translated',
    '',
    'Each rule is parsed rather than pattern-matched. An allow rule translates only when its literal words name the program and everything that decides what runs (launchers such as `timeout` or `sudo`, a package-manager subcommand, an interpreter\'s script or module); a wildcard in the program name, a wildcard that reaches what runs, and inline code (`bash -c`, `node -e`, `python -c`) are refused. WebFetch allow rules are refused because AGY `read_url` also matches subdomains. Path allow rules that cover a drive, the home directory or a top-level directory, or climb above their base with `..`, are refused. Refused rules are listed below with the reason.',
    '',
    '## Transport Caveat',
    '',
    'These rules are written to `~/.gemini/antigravity-cli/settings.json` and evaluated by AGY. ACP does not accept the session `--settings` policy, and migrated `deny`/`ask` rules have not been proven to block commands under ACP. Verify enforcement with the transport you use, and prefer stream-json for permission-sensitive work.',
    '',
  ];

  const renderBucket = (rawList, bucketKey) => {
    lines.push(`## Discovered \`permissions.${bucketKey}\` Rules`);
    lines.push('');
    if (rawList.length === 0) {
      lines.push('_None found in scanned Claude settings files._');
    } else {
      for (const rawRule of rawList) {
        const bases = permissionContexts.get(`${bucketKey}\0${rawRule}`) || [{ ctx: null, scope: 'user' }];
        const rendered = [];
        /** @type {string | null} */
        let unmatched = null;
        /** @type {PermissionRefusal | null} */
        let failure = null;
        for (const base of bases) {
          const mergedCtx = extraContext ? { ...(base.ctx || {}), ...extraContext } : base.ctx;
          const tr = translateClaudePermissionRule(rawRule, bucketKey, mergedCtx);
          if (tr.ok) {
            rendered.push(...tr.rules.filter((r) => !rendered.includes(r)));
            unmatched = unmatched ?? tr.unmatched;
          } else failure = tr;
        }
        if (rendered.length > 0) {
          lines.push(`- \`${rawRule}\` -> \`${rendered.join('`, `')}\`${unmatched ? ` (**may not be enforced:** ${unmatched})` : ''}`);
        } else {
          lines.push(`- \`${rawRule}\` -> _(unconverted: ${failure?.reason})_`);
        }
      }
    }
    lines.push('');
  };

  renderBucket(rawBuckets.allow, 'allow');
  renderBucket(rawBuckets.ask, 'ask');
  renderBucket(rawBuckets.deny, 'deny');

  if (translated.unconvertible.length > 0) {
    lines.push('## Unconverted / Refused Rules');
    lines.push('');
    for (const item of translated.unconvertible) {
      lines.push(`- [\`${item.bucket}\`] \`${item.rule}\` — ${item.reason}`);
    }
    lines.push('');
  }

  const projectAllow = Array.isArray(translated.project_allow_review_only)
    ? translated.project_allow_review_only
    : [];
  if (projectAllow.length > 0) {
    lines.push('## Project-Only Allow Rules (Not Applied User-Wide)');
    lines.push('');
    lines.push('These `permissions.allow` rules were found only in repository settings files. They are listed in `proposed-permissions.json` under `project_allow_review_only` and are deliberately not merged into the user-wide `~/.gemini/antigravity-cli/settings.json`; apply them per repository after review.');
    lines.push('');
    for (const rule of projectAllow) {
      lines.push(`- \`${rule}\``);
    }
    lines.push('');
  }

  const managed = translated.managed_read_only;
  if (managed && typeof managed === 'object') {
    lines.push('## Managed Settings Rules (Read-Only)');
    lines.push('');
    lines.push('Claude Code managed settings define rules the organization enforces. They are listed in `proposed-permissions.json` under `managed_read_only` and are never merged into your user-wide AGY settings; configure equivalent AGY policy for the organization.');
    lines.push('');
    for (const bucket of ['allow', 'ask', 'deny']) {
      for (const rule of Array.isArray(managed[bucket]) ? managed[bucket] : []) {
        lines.push(`- [\`${bucket}\`] \`${rule}\``);
      }
    }
    for (const item of Array.isArray(managed.unconvertible) ? managed.unconvertible : []) {
      lines.push(`- [\`${item.bucket}\`] \`${item.rule}\` -> _(unconverted: ${item.reason})_`);
    }
    lines.push('');
  }

  return `${lines.join('\n')}`;
}
