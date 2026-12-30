/**
 * Reports Claude-only runtime settings and builds the per-asset parity matrix.
 */

/**
 * Claude settings (model, effortLevel, env) — report key presence only, NEVER env values!
 */
export function planClaudeSettings(ctx) {
  const { loadedSettings, staysBehind } = ctx;
  const claudeOnlySettingsKeys = new Set();
  for (const sf of loadedSettings) {
    if (sf.data.model !== undefined) claudeOnlySettingsKeys.add('model');
    if (sf.data.effortLevel !== undefined) claudeOnlySettingsKeys.add('effortLevel');
    if (sf.data.autoMode !== undefined) claudeOnlySettingsKeys.add('autoMode');
    if (sf.data.env && typeof sf.data.env === 'object' && Object.keys(sf.data.env).length > 0) {
      claudeOnlySettingsKeys.add('env');
    }
    const perms = sf.data.permissions;
    if (perms && typeof perms === 'object' && !Array.isArray(perms)) {
      if (perms.defaultMode !== undefined) claudeOnlySettingsKeys.add('permissions.defaultMode');
      if (Array.isArray(perms.additionalDirectories) && perms.additionalDirectories.length > 0) {
        claudeOnlySettingsKeys.add('permissions.additionalDirectories');
      }
    }
  }
  if (claudeOnlySettingsKeys.size > 0) {
    const keys = [...claudeOnlySettingsKeys].sort();
    staysBehind.push({
      category: 'claude_settings',
      keys,
      reason: `Claude Code runtime settings (${keys.join(', ')}) remain in Claude Code and are not migrated.`,
    });
  }
}

/**
 * Build structured 12-category parity matrix with sync_mode
 */
export function buildParityMatrix(ctx) {
  const { applyPermissions, effectiveAgentsMode, options, parity, useJsonRegistry, useNativeImport } = ctx;
  const resolveStandardStatus = (entry) => {
    if (entry.planned > 0) return 'planned';
    if (entry.unchanged > 0) return 'up_to_date';
    if (entry.discovered > 0) return 'skipped';
    return 'none';
  };

  const parityMatrix = [
    {
      asset: 'skills',
      status: resolveStandardStatus(parity.skills),
      sync_mode: useJsonRegistry ? 'live_pointer' : 'snapshot_copy',
      discovered: parity.skills.discovered,
      planned: parity.skills.planned,
      opt_in_flag: useJsonRegistry ? null : '--experimental-json-registry',
      note: useJsonRegistry
        ? 'Live skills.json pointers are opt-in: both skills.json and directory discovery are documented, but copied files stay the default for portability. Standalone skills go to the claude-user plugin, plugin skills to plugins/claude-<slug>/.'
        : 'Copies skills into AGY directories by default. Pass --experimental-json-registry to register ~/.gemini/config/skills.json live pointers instead; both locations are documented by Antigravity.',
    },
    {
      asset: 'commands',
      status: resolveStandardStatus(parity.commands),
      sync_mode: 'generated_adapter',
      discovered: parity.commands.discovered,
      planned: parity.commands.planned,
      opt_in_flag: '--include-repos',
      note: 'Converts ~/.claude/commands/**/*.md into claude-user/skills/cmd-<slug>/SKILL.md. Pass --include-repos to also convert <repo>/.claude/commands/**/*.md into <repo>/.agents/plugins/claude-project/skills/.',
    },
    {
      asset: 'rules',
      status: resolveStandardStatus(parity.rules),
      sync_mode: 'live_pointer',
      discovered: parity.rules.discovered,
      planned: parity.rules.planned,
      opt_in_flag: '--include-repos',
      note: 'Generates zero-duplication @[...] live pointers in claude-user/rules/ (translating paths: to trigger: glob + globs:). Pass --include-repos to also link <repo>/.claude/rules/**/*.md.',
    },
    {
      asset: 'claude_md',
      status: resolveStandardStatus(parity.claude_md),
      sync_mode: 'live_pointer',
      discovered: parity.claude_md.discovered,
      planned: parity.claude_md.planned,
      opt_in_flag: '--include-repos',
      note: 'Live @[...] pointer referencing ~/.claude/CLAUDE.md via always_on rule in claude-user. Pass --include-repos to append @[CLAUDE.md](CLAUDE.md) pointers to <repo>/AGENTS.md (zero symlinks), turn nested CLAUDE.md files into glob-scoped rules, and wire CLAUDE.local.md only into a gitignored rule target.',
    },
    {
      asset: 'mcp_servers',
      status: resolveStandardStatus(parity.mcp_servers),
      sync_mode: 'snapshot_copy',
      discovered: parity.mcp_servers.discovered,
      planned: parity.mcp_servers.planned,
      opt_in_flag: '--include-repos',
      note: 'Copies compatible stdio and Streamable HTTP servers into isolated claude-user/mcp_config.json without overwriting existing AGY config. Pass --include-repos to include <repo>/.mcp.json.',
    },
    {
      asset: 'plugins',
      status: resolveStandardStatus(parity.plugins),
      sync_mode: useNativeImport
        ? 'snapshot_copy'
        : useJsonRegistry
          ? 'live_pointer'
          : 'snapshot_copy',
      discovered: parity.plugins.discovered,
      planned: parity.plugins.planned,
      opt_in_flag: '--experimental-json-registry / --use-native-import',
      note: useNativeImport
        ? 'Native import (--use-native-import): stages enabled non-denied plugins in isolated temp HOME, runs official `agy plugin import claude`, enforces denylist, and disables any imported hooks.json -> hooks.proposed.json.'
        : useJsonRegistry
          ? 'Experimental live pointers (--experimental-json-registry): registers <plugin>/skills directly in ~/.gemini/config/skills.json (zero copy) and emits adapters in plugins/claude-<slug>/ for commands, MCP, and disabled hooks.'
          : 'Copies plugin skills, converted commands, converted agents, MCP (${PLUGIN_ROOT}), and disabled hooks.proposed.json into ~/.gemini/config/plugins/claude-<slug>/ (documented AGY directory discovery). With --include-repos, a project- or local-scoped plugin is mapped into its own repository\'s .agents/plugins/claude-<slug>/ instead of the global directory.',
    },
    {
      asset: 'agents',
      status: !options.includeAgents ? 'opt_in' : resolveStandardStatus(parity.agents),
      sync_mode: !options.includeAgents
        ? 'opt_in_available'
        : effectiveAgentsMode === 'link'
          ? 'live_pointer'
          : 'generated_adapter',
      discovered: parity.agents.discovered,
      planned: parity.agents.planned,
      opt_in_flag: '--include-agents [--agents-mode convert|link]',
      note: !options.includeAgents
        ? (parity.agents.planned + parity.agents.unchanged > 0
          ? 'Plugin agents migrate with their plugin (best-effort translation with warnings for dropped fields). User and repository agents stay behind due to Claude-only fields (disallowedTools, permissionMode, hooks, mcpServers); pass --include-agents (--agents-mode convert or link) to opt in.'
          : 'Stays behind by default due to Claude-only fields (disallowedTools, permissionMode, hooks, mcpServers). Pass --include-agents (--agents-mode convert or link) to opt in; plugin agents migrate with their plugin.')
        : effectiveAgentsMode === 'link'
          ? 'Live-linked (--include-agents --agents-mode link): registers ~/.claude/agents directly in ~/.gemini/config/agents.json (zero duplication; Claude-only frontmatter keys are ignored by AGY), while plugin and repository agents convert.'
          : 'Best-effort translation (--include-agents --agents-mode convert): sets subagent: true, maps tools/models/skills, and emits warnings for every dropped Claude-only field.',
    },
    {
      asset: 'user_memory',
      status: !options.includeUserMemory
        ? 'opt_in'
        : parity.user_memory.planned > 0
          ? 'planned'
          : parity.user_memory.unchanged > 0
            ? 'up_to_date'
            : parity.user_memory.collision
              ? 'skipped'
              : 'none',
      sync_mode: !options.includeUserMemory ? 'opt_in_available' : 'snapshot_copy',
      discovered: parity.user_memory.discovered,
      planned: parity.user_memory.planned,
      opt_in_flag: '--include-user-memory',
      note: options.includeUserMemory
        ? 'Machine-local home auto-memory migrated into claude-user/rules/claude-memory-*.md (chunked at 24,000 bytes). Repo auto-memory ALWAYS stays behind and is never copied into git-tracked repos.'
        : 'Private auto-memory stays behind by default. Pass --include-user-memory to migrate ONLY machine-local home memory into claude-user/rules/; repo auto-memory is NEVER copied into git-tracked repos.',
    },
    {
      asset: 'hooks',
      status: 'review_only',
      sync_mode: 'generated_adapter',
      discovered: parity.hooks.discovered,
      planned: parity.hooks.planned,
      opt_in_flag: null,
      note: 'Never auto-enabled. Exported strictly disabled ("enabled": false) to hooks.proposed.json in AGY hooks.json shape (named hook definitions; matcher groups for PreToolUse and PostToolUse, flat handlers for SessionStart, PreInvocation, PostInvocation and Stop). Events without an AGY counterpart go to hooks.unmapped.proposed.json for manual review. Tool matchers translate to AGY tool names; MCP matchers and regex matchers are translated with a warning. Repository settings hooks go to claude-project/hooks.proposed.json; gitignored settings.local.json hooks stay behind.',
    },
    {
      asset: 'permissions',
      status:
        applyPermissions === 'off'
          ? 'review_only'
          : parity.permissions.applied_rules > 0
            ? 'planned'
            : parity.permissions.unchanged > 0
              ? 'up_to_date'
              : parity.permissions.discovered > 0
                ? 'review_only'
                : 'none',
      sync_mode: applyPermissions === 'off' ? 'live_runtime_sync' : 'generated_adapter',
      discovered: parity.permissions.discovered,
      planned: parity.permissions.planned,
      opt_in_flag: '--apply-permissions off|deny-ask|all',
      note:
        applyPermissions === 'off'
          ? 'Review-only default: writes proposed-permissions.json + MIGRATION_NOTES.md without touching settings.json. For live zero-sync translated-subset permissions, set userConfig.sync_claude_permissions to "deny-ask" (tightening-only) or "all" (full scoped allow/ask/deny, blocking broad wildcards) in Claude Code plugin settings (uses AGY official session-only --settings flag within ToS Clause 6), or pass --apply-permissions deny-ask|all.'
          : applyPermissions === 'deny-ask'
            ? 'Safe tightening-only merge (--apply-permissions deny-ask): merges ONLY translated deny/ask rules into ~/.gemini/antigravity-cli/settings.json (Windows v1.5.8+ anchored regex + normalized paths; surgically reversible via --uninstall). Live zero-sync is also available via userConfig.sync_claude_permissions ("deny-ask" or "all").'
            : 'Full scoped merge (--apply-permissions all): merges translated deny, ask, and scoped allow rules into ~/.gemini/antigravity-cli/settings.json after --plan-id approval (refuses overly broad wildcards like Bash(*), Write(*); surgically reversible via --uninstall). Live zero-sync is also available via userConfig.sync_claude_permissions ("deny-ask" or "all").',
    },
    {
      asset: 'credentials',
      status: 'never_migrated',
      sync_mode: 'intentionally_skipped',
      discovered: parity.credentials.discovered,
      planned: 0,
      opt_in_flag: null,
      note: 'Security invariant: ~/.claude/.credentials.json, credentials.json, and auth.json are existence-checked only and never opened, read, or migrated.',
    },
    {
      asset: 'sessions',
      status: 'never_migrated',
      sync_mode: 'intentionally_skipped',
      discovered: parity.sessions.discovered,
      planned: 0,
      opt_in_flag: null,
      note: 'Claude Code session histories (~/.claude/projects/*/*.jsonl) are counted only and never opened or migrated.',
    },
  ];
  return { parityMatrix };
}
