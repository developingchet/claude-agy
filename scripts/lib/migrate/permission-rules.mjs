/**
 * Translation of single Claude permission rules into AGY permission rules, and the
 * MIGRATION_NOTES.md review document for the permission set.
 */

import {
  BROAD_ALLOW_REASON,
  INTERPRETER_ALLOW_REASON,
  claudeCommandPatternToRegex,
  claudePathEscapesBase,
  commandPatternRunsInterpreter,
  isOverlyBroadCommandPattern,
  isOverlyBroadFilePattern,
  isOverlyBroadMcpTarget,
  isOverlyBroadReadUrlPattern,
  matchesInterpreterCanary,
  normalizeAgyPathPattern,
  resolveClaudePathPattern,
  validateAllowRegex,
} from './permission-patterns.mjs';

export function translateClaudePermissionRule(rule, bucket = 'allow', baseDir = null) {
  const s = String(rule || '').trim();
  if (!s) {
    return { ok: false, original: s, reason: 'Empty permission rule.' };
  }
  if (s.includes('\0')) {
    return { ok: false, blocked_wildcard: bucket === 'allow', original: s, reason: 'Permission rule contains NUL byte.' };
  }

  // Read(<glob>) or read_file(<glob>) -> read_file(<normalized>)
  const readMatch = s.match(/^(?:Read|read_file)\(([\s\S]*)\)$/);
  if (readMatch) {
    if (bucket === 'allow' && claudePathEscapesBase(readMatch[1], baseDir)) {
      return {
        ok: false,
        blocked_wildcard: true,
        original: s,
        reason: `Refused relative allow rule escaping base directory "${s}".`,
      };
    }
    const normalized = normalizeAgyPathPattern(resolveClaudePathPattern(readMatch[1], baseDir));
    if (!normalized) {
      return { ok: false, blocked_wildcard: bucket === 'allow', original: s, reason: 'Empty Read/read_file(...) path pattern.' };
    }
    if (bucket === 'allow' && isOverlyBroadFilePattern(normalized)) {
      return {
        ok: false,
        blocked_wildcard: true,
        original: s,
        reason: BROAD_ALLOW_REASON,
      };
    }
    return { ok: true, original: s, rule: `read_file(${normalized})` };
  }

  // Edit(<glob>), Write(<glob>), MultiEdit(<glob>), write_file(<glob>) -> write_file(<normalized>)
  const writeMatch = s.match(/^(?:Edit|Write|MultiEdit|write_file)\(([\s\S]*)\)$/);
  if (writeMatch) {
    if (bucket === 'allow' && claudePathEscapesBase(writeMatch[1], baseDir)) {
      return {
        ok: false,
        blocked_wildcard: true,
        original: s,
        reason: `Refused relative allow rule escaping base directory "${s}".`,
      };
    }
    const normalized = normalizeAgyPathPattern(resolveClaudePathPattern(writeMatch[1], baseDir));
    if (!normalized) {
      return { ok: false, blocked_wildcard: bucket === 'allow', original: s, reason: 'Empty Edit/Write/MultiEdit/write_file(...) path pattern.' };
    }
    if (bucket === 'allow' && isOverlyBroadFilePattern(normalized)) {
      return {
        ok: false,
        blocked_wildcard: true,
        original: s,
        reason: BROAD_ALLOW_REASON,
      };
    }
    return { ok: true, original: s, rule: `write_file(${normalized})` };
  }

  // Bash(<pat>), PowerShell(<pat>), command(<pat>) -> command(regex:<escaped-glob-or-validated-regex>)
  const cmdMatch = s.match(/^(?:Bash|PowerShell|command)\(([\s\S]*)\)$/);
  if (cmdMatch) {
    const inner = cmdMatch[1].trim();
    if (!inner) {
      return { ok: false, blocked_wildcard: bucket === 'allow', original: s, reason: 'Empty Bash/PowerShell/command(...) pattern.' };
    }
    if (/^regex:/i.test(inner)) {
      const body = inner.slice(6).trim();
      if (bucket === 'allow') {
        const check = validateAllowRegex(body);
        if (!check.ok) {
          return {
            ok: false,
            blocked_wildcard: Boolean(check.blocked_wildcard),
            original: s,
            reason: check.reason,
          };
        }
        return { ok: true, original: s, rule: `command(regex:${check.body})` };
      }
      if (!body) {
        return { ok: false, original: s, reason: 'Empty regex command pattern.' };
      }
      try {
        new RegExp(body);
      } catch (err) {
        return {
          ok: false,
          original: s,
          reason: `Invalid regex in command rule: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      return { ok: true, original: s, rule: `command(regex:${body})` };
    }

    if (bucket === 'allow' && isOverlyBroadCommandPattern(inner)) {
      return {
        ok: false,
        blocked_wildcard: true,
        original: s,
        reason: BROAD_ALLOW_REASON,
      };
    }
    const regex = claudeCommandPatternToRegex(inner, { chainingSafe: bucket === 'allow' });
    if (
      bucket === 'allow'
      && (commandPatternRunsInterpreter(inner) || matchesInterpreterCanary(new RegExp(regex)))
    ) {
      return { ok: false, blocked_wildcard: true, original: s, reason: INTERPRETER_ALLOW_REASON };
    }
    return { ok: true, original: s, rule: `command(regex:${regex})` };
  }

  // mcp__<server>__<tool> -> mcp(<server>/<tool>)
  const mcpToolMatch = s.match(/^mcp__((?:(?!__)[^()])+?)__((?:(?!__)[^()])+)$/);
  if (mcpToolMatch) {
    const server = mcpToolMatch[1].trim();
    const tool = mcpToolMatch[2].trim();
    if (bucket === 'allow' && isOverlyBroadMcpTarget(`${server}/${tool}`)) {
      return {
        ok: false,
        blocked_wildcard: true,
        original: s,
        reason: BROAD_ALLOW_REASON,
      };
    }
    return { ok: true, original: s, rule: `mcp(${server}/${tool})` };
  }

  // mcp__<server> -> mcp(<server>/*)
  const mcpServerMatch = s.match(/^mcp__((?:(?!__)[^()])+)$/);
  if (mcpServerMatch) {
    const server = mcpServerMatch[1].trim();
    if (bucket === 'allow' && isOverlyBroadMcpTarget(`${server}/*`)) {
      return {
        ok: false,
        blocked_wildcard: true,
        original: s,
        reason: BROAD_ALLOW_REASON,
      };
    }
    return { ok: true, original: s, rule: `mcp(${server}/*)` };
  }

  // AGY native mcp(<server>/<tool>)
  const rawMcpMatch = s.match(/^mcp\(([\s\S]*)\)$/);
  if (rawMcpMatch) {
    const inner = rawMcpMatch[1].trim();
    if (!inner) {
      return { ok: false, blocked_wildcard: bucket === 'allow', original: s, reason: 'Empty mcp(...) rule.' };
    }
    if (bucket === 'allow' && isOverlyBroadMcpTarget(inner)) {
      return {
        ok: false,
        blocked_wildcard: true,
        original: s,
        reason: BROAD_ALLOW_REASON,
      };
    }
    return { ok: true, original: s, rule: `mcp(${inner})` };
  }

  // AGY native read_url(<url-glob>)
  const rawReadUrlMatch = s.match(/^read_url\(([\s\S]*)\)$/);
  if (rawReadUrlMatch) {
    const inner = rawReadUrlMatch[1].trim();
    if (!inner) {
      return { ok: false, blocked_wildcard: bucket === 'allow', original: s, reason: 'Empty read_url(...) rule.' };
    }
    if (bucket === 'allow' && isOverlyBroadReadUrlPattern(inner)) {
      return {
        ok: false,
        blocked_wildcard: true,
        original: s,
        reason: BROAD_ALLOW_REASON,
      };
    }
    return { ok: true, original: s, rule: `read_url(${inner})` };
  }

  return {
    ok: false,
    original: s,
    reason: 'No exact 1:1 Antigravity permission rule equivalent (unscoped bare tool name or Claude-specific matcher).',
  };
}

export function buildPermissionsNotesMarkdown(rawBuckets, translated, applyPermissionsMode, permissionBaseDirs = new Map()) {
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
    'On Windows (`agy v1.5.8+`), `PowerShell` and `cmd.exe` **disable command prefix matching** and require either **exact full-line matches** or explicit `regex:` patterns. All `Bash(...)` and `PowerShell(...)` rules below are therefore translated into anchored `command(regex:^...$)` patterns intended to match the same full command line on Linux, WSL, and Windows, and file paths strip Windows drive letters (`C:`) / Git Bash prefixes (`//c/`) with POSIX `/` slashes.',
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
        const bases = permissionBaseDirs.get(`${bucketKey}\0${rawRule}`) || [{ dir: null, scope: 'user' }];
        const rendered = [];
        let failure = null;
        for (const base of bases) {
          const tr = translateClaudePermissionRule(rawRule, bucketKey, base.dir);
          if (tr.ok) rendered.push(tr.rule);
          else failure = tr;
        }
        if (rendered.length > 0) {
          lines.push(`- \`${rawRule}\` -> \`${rendered.join('`, `')}\``);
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

  return `${lines.join('\n')}`;
}
