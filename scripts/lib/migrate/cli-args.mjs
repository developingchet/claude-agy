/**
 * Command-line parsing for the migration CLI and the --only category groups.
 */

import { VALID_AGENTS_MODES, VALID_APPLY_PERMISSIONS } from './constants.mjs';
import { SCOPE_FLAGS } from './migration-options.mjs';
import { validateCliPath } from './path-guard.mjs';

// Friendly --only groups mapped to the category names plan operations carry.
export const ONLY_GROUPS = Object.freeze({
  skills: [
    'standalone_skill', 'skill_frontmatter', 'skill_missing_manifest', 'skill_symlink',
    'plugin_skill', 'plugin_skill_frontmatter', 'standalone_skills', 'plugin_skills_link',
    'project_skill', 'project_skill_frontmatter', 'project_skill_missing_manifest',
    'skill_already_in_agy', 'project_skill_already_in_agy',
  ],
  commands: [
    'standalone_command', 'standalone_command_frontmatter', 'standalone_command_syntax',
    'standalone_command_collision', 'project_command', 'project_command_frontmatter',
    'project_command_syntax', 'project_command_collision', 'plugin_command',
    'plugin_command_frontmatter', 'plugin_command_syntax', 'plugin_command_collision',
  ],
  rules: ['user_claude_rule', 'project_claude_rule', 'rule_collision', 'rule_symlink', 'claude_rule_size'],
  claude_md: [
    'user_claude_md', 'project_claude_md', 'claude_md_size', 'circular_include',
    'project_nested_claude_md', 'project_local_claude_md', 'claude_local_md', 'claude_md_symlink',
  ],
  agents: [
    'custom_agent', 'custom_agents', 'project_agent', 'agent_link_frontmatter',
    'agent_collision', 'agent_symlink', 'custom_agents_link',
    'agent_field', 'agent_model', 'agent_tool', 'agent_tools_unmapped',
    'plugin_agent', 'agent_skill_unresolved',
    'agent_already_in_agy', 'project_agent_already_in_agy',
  ],
  mcp: [
    'mcp', 'mcp_servers', 'mcp_launcher', 'workspace_mcp', 'agy_mcp_config', 'plugin_mcp',
    'plugin_mcp_entry', 'plugin_mcp_support', 'mcp_collision', 'mcp_headers', 'mcp_secrets',
    'mcp_private_server', 'mcp_disabled', 'mcp_not_approved',
  ],
  plugins: [
    'plugins', 'claude_plugin', 'native_plugin_import', 'plugin_skill', 'plugin_skills_link',
    'plugin_command', 'plugin_hooks', 'plugin_hooks_unmapped', 'plugin_agent', 'plugin_mcp',
    'plugin_mcp_entry', 'plugin_mcp_support', 'plugin_symlink', 'disabled_plugin', 'plugin_scope',
    'plugin_hook_bridge', 'plugin_hook_bridge_config',
  ],
  hooks: [
    'hooks', 'user_hooks', 'user_hooks_unmapped', 'hooks_unmapped', 'plugin_hooks',
    'plugin_hooks_unmapped', 'project_hooks', 'project_hooks_unmapped', 'project_hooks_local',
    'hooks_matcher_mcp', 'hooks_matcher_regex', 'hooks_matcher_unknown', 'hooks_matcher_dropped',
    'hooks_plugin_root_unresolved',
    'hooks_handler_type', 'hook_bridge', 'hook_bridge_config',
    'project_hook_bridge', 'project_hook_bridge_config',
    'plugin_hook_bridge', 'plugin_hook_bridge_config',
  ],
  permissions: [
    'permissions', 'permissions_proposed', 'permissions_notes', 'permissions_guide', 'permissions_merge', 'permissions_widening',
    'permissions_unenforced', 'permissions_project_allow', 'permissions_managed',
    'permissions_guard_script', 'permissions_guard_rules', 'permissions_guard_proposal',
  ],
  memory: ['user_memory', 'user_memory_chunked', 'user_memory_collision', 'user_memory_symlink', 'private_auto_memory'],
  settings: ['settings', 'claude_settings', 'claude_json', 'agy_settings'],
});

const ALL_ASSET_GROUPS = Object.freeze(Object.keys(ONLY_GROUPS));

/** Presets a --sync selection can start from. */
export const SYNC_PRESETS = Object.freeze({
  all: Object.freeze({ description: 'Every asset group.', groups: ALL_ASSET_GROUPS }),
  'no-plugins': Object.freeze({
    description: 'Every asset group except plugins.',
    groups: Object.freeze(ALL_ASSET_GROUPS.filter((group) => group !== 'plugins')),
  }),
  'no-mcp': Object.freeze({
    description: 'Every asset group except mcp servers.',
    groups: Object.freeze(ALL_ASSET_GROUPS.filter((group) => group !== 'mcp')),
  }),
  'no-mcp-plugins': Object.freeze({
    description: 'Every asset group except mcp servers and plugins.',
    groups: Object.freeze(ALL_ASSET_GROUPS.filter((group) => group !== 'mcp' && group !== 'plugins')),
  }),
});

/**
 * @param {unknown} value  comma-separated asset group names for --sync-only / --sync-exclude
 * @returns {Set<string>}
 */
export function parseSyncGroupSet(value) {
  const names = String(value || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (names.length === 0) throw new Error('Sync asset group selection requires at least one group');
  const groups = new Set();
  for (const name of names) {
    const group = name === 'instructions' ? 'claude_md' : name;
    if (!Object.prototype.hasOwnProperty.call(ONLY_GROUPS, group)) {
      throw new Error(
        `Invalid sync asset group "${name}": expected one of ${Object.keys(ONLY_GROUPS).join(', ')}, instructions`,
      );
    }
    groups.add(group);
  }
  return groups;
}

/**
 * @param {unknown} value  comma-separated --only categories
 * @returns {Set<string>}
 */
export function parseOnlyGroups(value) {
  const names = String(value || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (names.length === 0) throw new Error('--only requires at least one category');
  const groups = new Set();
  for (const name of names) {
    const group = name === 'instructions' ? 'claude_md' : name;
    if (!Object.prototype.hasOwnProperty.call(ONLY_GROUPS, group)) {
      throw new Error(
        `Invalid --only category "${name}": expected one of ${Object.keys(ONLY_GROUPS).join(', ')}, instructions`,
      );
    }
    groups.add(group);
  }
  return groups;
}

const HOOK_BRIDGE_CATEGORIES = Object.freeze([
  {
    matches: ['hooks', 'hooks_unmapped', 'user_hooks', 'user_hooks_unmapped'],
    adds: ['hook_bridge', 'hook_bridge_config'],
  },
  {
    matches: ['project_hooks', 'project_hooks_unmapped'],
    adds: ['project_hook_bridge', 'project_hook_bridge_config'],
  },
  {
    matches: ['plugin_hooks', 'plugin_hooks_unmapped'],
    adds: ['plugin_hook_bridge', 'plugin_hook_bridge_config'],
  },
]);

export function onlyCategorySet(groups) {
  if (!groups || groups.size === 0) return null;
  const set = new Set();
  for (const group of groups) {
    for (const category of ONLY_GROUPS[group] || []) set.add(category);
  }
  for (const rule of HOOK_BRIDGE_CATEGORIES) {
    if (rule.matches.some((category) => set.has(category))) {
      for (const category of rule.adds) set.add(category);
    }
  }
  return set;
}

/**
 * Whether a category belongs only to groups that --only did not select.
 * @param {string} category
 * @param {Set<string> | null} onlyCategories  from onlyCategorySet
 */
export function isLeftOutByOnly(category, onlyCategories) {
  return onlyCategories !== null && !onlyCategories.has(category)
    && Object.values(ONLY_GROUPS).some((categories) => categories.includes(category));
}

export const USAGE_TEXT = `Usage: node scripts/migrate.mjs [options]

Safely plan (dry-run by default) and optionally apply a reversible migration
of compatible Claude Code assets to Antigravity CLI (agy).

Options:
  --apply                          Execute the planned changes (requires --plan-id <id>)
  --plan-id <8-hex>                SHA-256 plan confirmation ID from dry-run output
  --status                         Read-only manifest, apply-state and backup report
  --restore <backup-id>            Plan (or with --apply, execute) restoration of a backup
  --only <categories>              Limit migration to comma-separated groups: skills, commands,
                                   rules, claude_md, agents, mcp, plugins, hooks, permissions,
                                   memory, settings (instructions is an alias for claude_md)
  --include-repos                  Include project-level CLAUDE.md, .claude/rules, .claude/commands,
                                   <repo>/.mcp.json, repo permissions, and (with --include-agents) .claude/agents
  --include-agents                 Opt into custom agent migration (~/.claude/agents/*.md
                                   and with --include-repos, <repo>/.claude/agents/*.md)
  --agents-mode <convert>          How agents migrate (default: convert). Implies --include-agents.
  --include-user-memory            Opt into migrating machine-local home-directory auto-memory ONLY
                                   (~/.claude/projects/<encoded-home>/memory/*.md -> claude-user rules;
                                   repo auto-memory is NEVER copied into git-tracked repos)
  --apply-permissions <off|deny-ask|all>
                                   Permission parity mode for ~/.gemini/antigravity-cli/settings.json
                                   (default: off = review-only proposed-permissions.json + MIGRATION_NOTES.md;
                                   deny-ask = safe tightening-only merge of deny+ask rules;
                                   all = merge scoped allow+ask+deny with widening warning & wildcard guard)
  --use-native-import              Stage enabled non-denied Claude plugins into an isolated temp HOME
                                   and import via official \`agy plugin import claude\`, then enforce
                                   the self-delegation denylist and disable hooks.json -> hooks.proposed.json
  --project <dir>                  Explicit project repo root (repeatable; otherwise reads
                                   recorded repos from ~/.claude.json when --include-repos is set)
  --register-project <dir>         Add a repository root to the recorded migration projects
                                   (repeatable; implies --include-repos; not allowed with --sync)
  --uninstall                      Plan (or with --apply, execute) surgical rollback using manifest.json
  --sync                           Plan (or with --apply, execute) an update of an applied migration with
                                   only what changed in Claude Code since then, reusing the flags the
                                   manifest recorded. Destinations edited after migration are never
                                   overwritten; they are reported under you_check.
  --check                          With --sync: report drift without writing. Exits 0 in sync, 2 when
                                   drift or a conflict exists, 1 on error
  --sync-preset <name>             Asset groups a --sync manages: all, no-plugins, no-mcp,
                                   no-mcp-plugins (remembered in the manifest after apply)
  --sync-only <groups>             Granular --sync selection: comma-separated asset groups to manage
  --sync-exclude <groups>          Granular --sync selection: comma-separated asset groups to leave untouched
  --prune-allow-permissions        With --sync: also remove stale merged allow rules (tightening only)
  --prune-all-permissions          With --sync: also remove stale merged deny and ask rules
                                   (widens access; requires --plan-id confirmation)
  --assist                         Dry-run only: write deterministic gaps and a drafting prompt to
                                   <state-dir>/proposals/<plan-id>/ for an assistant to fill, and validate
                                   proposals under proposed/ statically (policy translator, hook schema and
                                   bridge preflight; drafted commands are not executed)
  --run-fixtures                   With --assist, after human review: run each bridged hook entry once
                                   with mock stdin in a minimal-environment temp fixture and require
                                   exit 0 JSON without a bridge error
  --promote-proposal <plan-id>     Plan (or with --apply --plan-id, execute) promotion of a validated
                                   hook proposal from proposals/<plan-id>/proposed/ into its claude-*
                                   plugin directory, keeping hooks disabled (never writes hooks.json)
  --enable-hooks <id,...|all>      Preview (or with --apply --plan-id, enable) reviewed hook
                                   definitions from hooks.proposed.json into hooks.json
  --plugin <claude-slug>           Target plugin directory for --enable-hooks (default: claude-user)
  --smoke-test                     With --enable-hooks: run isolated mock-stdin bridge fixtures before
                                   allowing activation
  --repair-manifest                Preview (or with --apply --plan-id, apply) re-verification of
                                   legacy unverified manifest records against current sources
  --prune-stale                    With --repair-manifest: back up and remove unmodified stale
                                   unverified files no longer produced by the plan
  --take-source <path>             With --sync, replace one edited destination with the conversion of its
                                   changed source (repeatable; the edited file is backed up first)
  --original-flags                 With --sync, for a manifest that does not record its flags: the scope
                                   flags on this command line are the ones the migration was applied with
  --home <dir>                     Override home directory (primarily for offline testing)
  --gemini-config <dir>            Override ~/.gemini/config (primarily for offline testing)
  --gemini-settings <file>         Override ~/.gemini/antigravity-cli/settings.json (primarily for testing)
  --exclude <name>                 Additional skill/plugin name to exclude (repeatable)
  --json                           Output full structured JSON report (default when stdout is not a terminal)
  --human                          Human-readable report (default on a terminal; --json takes precedence)
  --help, -h                       Show usage
`;

/**
 * @typedef {object} MigrateCliOptions
 * @property {boolean} apply
 * @property {string | null} planId
 * @property {boolean} includeRepos
 * @property {boolean} includeAgents
 * @property {string} agentsMode
 * @property {boolean} agentsModeExplicit
 * @property {boolean} includeUserMemory
 * @property {string} applyPermissions
 * @property {boolean} useNativeImport
 * @property {string[]} projects
 * @property {boolean} uninstall
 * @property {string | null} home
 * @property {string | null} geminiConfig
 * @property {string | null} geminiSettings
 * @property {string[]} excludes
 * @property {string[]} scopeFlags
 * @property {boolean} sync
 * @property {boolean} check
 * @property {string | null} syncPreset
 * @property {Set<string> | null} syncOnly
 * @property {Set<string> | null} syncExclude
 * @property {boolean} pruneAllowPermissions
 * @property {boolean} pruneAllPermissions
 * @property {string[]} registerProjects
 * @property {boolean} originalFlags
 * @property {string[]} takeSource
 * @property {boolean} status
 * @property {string | null} restore
 * @property {Set<string> | null} only
 * @property {boolean} human
 * @property {boolean} assist
 * @property {boolean} runFixtures
 * @property {string | null} promoteProposal
 * @property {string | null} enableHooks
 * @property {string | null} plugin
 * @property {boolean} smokeTest
 * @property {boolean} repairManifest
 * @property {boolean} pruneStale
 * @property {boolean} json
 * @property {boolean} help
 */

/**
 * @param {string[]} argv
 * @returns {MigrateCliOptions}
 */
export function parseCliArgs(argv) {
  /** @type {MigrateCliOptions} */
  const opts = {
    apply: false,
    planId: null,
    includeRepos: false,
    includeAgents: false,
    agentsMode: 'convert',
    agentsModeExplicit: false,
    includeUserMemory: false,
    applyPermissions: 'off',
    useNativeImport: false,
    projects: [],
    registerProjects: [],
    uninstall: false,
    home: null,
    geminiConfig: null,
    geminiSettings: null,
    excludes: [],
    scopeFlags: [],
    sync: false,
    check: false,
    syncPreset: null,
    syncOnly: null,
    syncExclude: null,
    pruneAllowPermissions: false,
    pruneAllPermissions: false,
    originalFlags: false,
    takeSource: [],
    status: false,
    restore: null,
    only: null,
    assist: false,
    runFixtures: false,
    promoteProposal: null,
    enableHooks: null,
    plugin: null,
    smokeTest: false,
    repairManifest: false,
    pruneStale: false,
    human: false,
    json: false,
    help: false,
  };

  const valueFlags = new Set([
    '--plan-id',
    '--restore',
    '--promote-proposal',
    '--enable-hooks',
    '--plugin',
    '--only',
    '--agents-mode',
    '--apply-permissions',
    '--link-mode',
    '--project',
    '--register-project',
    '--sync-preset',
    '--sync-only',
    '--sync-exclude',
    '--home',
    '--gemini-config',
    '--gemini-settings',
    '--exclude',
    '--take-source',
  ]);
  const scopeFlags = new Set(SCOPE_FLAGS);

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    let flag = raw;
    /** @type {string | null} */
    let inlineVal = null;

    if (raw.startsWith('--') && raw.includes('=')) {
      const idx = raw.indexOf('=');
      flag = raw.slice(0, idx);
      inlineVal = raw.slice(idx + 1);
    }

    const takeValue = () => {
      if (inlineVal !== null) return inlineVal;
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for option ${flag}`);
      }
      i += 1;
      return argv[i];
    };

    if (inlineVal !== null && !valueFlags.has(flag)) {
      throw new Error(`Option ${flag} does not accept a value`);
    }
    if (scopeFlags.has(flag) && !opts.scopeFlags.includes(flag)) {
      opts.scopeFlags.push(flag);
    }

    switch (flag) {
      case '--apply':
        opts.apply = true;
        break;
      case '--plan-id':
        opts.planId = takeValue().trim();
        break;
      case '--include-repos':
        opts.includeRepos = true;
        break;
      case '--include-agents':
        opts.includeAgents = true;
        break;
      case '--agents-mode': {
        const val = takeValue().trim().toLowerCase();
        if (val === 'link') {
          throw new Error('--agents-mode link was removed: migration uses AGY\'s documented plugin directory layout. Use --agents-mode convert.');
        }
        if (!VALID_AGENTS_MODES.includes(val)) {
          throw new Error(`Invalid --agents-mode value "${val}": expected "convert"`);
        }
        opts.agentsMode = val;
        opts.agentsModeExplicit = true;
        break;
      }
      case '--include-user-memory':
        opts.includeUserMemory = true;
        break;
      case '--apply-permissions': {
        const val = takeValue().trim().toLowerCase();
        if (!VALID_APPLY_PERMISSIONS.includes(val)) {
          throw new Error(`Invalid --apply-permissions value "${val}": expected "off", "deny-ask", or "all"`);
        }
        opts.applyPermissions = val;
        break;
      }
      case '--use-native-import':
        opts.useNativeImport = true;
        break;
      case '--experimental-json-registry':
        throw new Error('--experimental-json-registry was removed: migration uses AGY\'s documented plugin directory layout (copying into plugins/claude-user/ and plugins/claude-<slug>/).');
      case '--link-mode': {
        const val = takeValue().trim().toLowerCase();
        throw new Error(`--link-mode ${val} was removed: migration uses AGY's documented plugin directory copy layout.`);
      }
      case '--project':
        opts.projects.push(validateCliPath(takeValue(), '--project'));
        break;
      case '--register-project': {
        const value = validateCliPath(takeValue(), '--register-project');
        opts.registerProjects.push(value);
        if (!opts.projects.includes(value)) opts.projects.push(value);
        break;
      }
      case '--uninstall':
        opts.uninstall = true;
        break;
      case '--sync':
        opts.sync = true;
        break;
      case '--check':
        opts.check = true;
        break;
      case '--sync-preset': {
        const val = takeValue().trim().toLowerCase();
        if (!Object.prototype.hasOwnProperty.call(SYNC_PRESETS, val)) {
          throw new Error(`Invalid --sync-preset value "${val}": expected one of ${Object.keys(SYNC_PRESETS).join(', ')}`);
        }
        opts.syncPreset = val;
        break;
      }
      case '--sync-only':
        opts.syncOnly = parseSyncGroupSet(takeValue());
        break;
      case '--sync-exclude':
        opts.syncExclude = parseSyncGroupSet(takeValue());
        break;
      case '--prune-allow-permissions':
        opts.pruneAllowPermissions = true;
        break;
      case '--prune-all-permissions':
        opts.pruneAllPermissions = true;
        break;
      case '--original-flags':
        opts.originalFlags = true;
        break;
      case '--take-source':
        opts.takeSource.push(validateCliPath(takeValue(), '--take-source'));
        break;
      case '--home':
        opts.home = validateCliPath(takeValue(), '--home');
        break;
      case '--gemini-config':
        opts.geminiConfig = validateCliPath(takeValue(), '--gemini-config');
        break;
      case '--gemini-settings':
        opts.geminiSettings = validateCliPath(takeValue(), '--gemini-settings');
        break;
      case '--exclude':
        opts.excludes.push(takeValue());
        break;
      case '--only':
        opts.only = parseOnlyGroups(takeValue());
        break;
      case '--restore': {
        const val = takeValue().trim();
        if (!val) throw new Error('--restore requires a backup ID from --status');
        opts.restore = val;
        break;
      }
      case '--status':
        opts.status = true;
        break;
      case '--assist':
        opts.assist = true;
        break;
      case '--run-fixtures':
        opts.runFixtures = true;
        break;
      case '--promote-proposal': {
        const val = takeValue().trim();
        if (!val) throw new Error('--promote-proposal requires a proposal plan ID');
        opts.promoteProposal = val;
        break;
      }
      case '--enable-hooks': {
        const val = takeValue().trim();
        if (!val) throw new Error('--enable-hooks requires a hook ID, comma-separated list, or "all"');
        opts.enableHooks = val;
        break;
      }
      case '--plugin': {
        const val = takeValue().trim();
        if (!val) throw new Error('--plugin requires a claude-* plugin slug');
        opts.plugin = val;
        break;
      }
      case '--smoke-test':
        opts.smokeTest = true;
        break;
      case '--repair-manifest':
        opts.repairManifest = true;
        break;
      case '--prune-stale':
        opts.pruneStale = true;
        break;
      case '--human':
        opts.human = true;
        break;
      case '--json':
        opts.json = true;
        break;
      case '--help':
      case '-h':
        opts.help = true;
        break;
      default:
        throw new Error(`Unknown option: ${raw}`);
    }
  }

  // The specific selection flags carry their include flag so a user does not
  // silently get a plan that omits the assets they named.
  if (opts.projects.length > 0) opts.includeRepos = true;
  if (opts.agentsModeExplicit) opts.includeAgents = true;

  if (opts.sync && (opts.status || opts.uninstall || opts.restore)) {
    throw new Error('--sync cannot be combined with --status, --uninstall, or --restore');
  }
  if (!opts.sync && (opts.originalFlags || opts.takeSource.length > 0)) {
    throw new Error('--original-flags and --take-source apply only to --sync');
  }
  if (opts.check && !opts.sync) {
    throw new Error('--check applies only to --sync');
  }
  if (opts.check && opts.apply) {
    throw new Error('--check is read-only and cannot be combined with --apply');
  }
  if (opts.assist && (opts.apply || opts.sync || opts.status || opts.uninstall || opts.restore || opts.promoteProposal || opts.enableHooks || opts.repairManifest)) {
    throw new Error('--assist is dry-run only and cannot be combined with --apply, --sync, --status, --uninstall, --restore, --promote-proposal, --enable-hooks, or --repair-manifest');
  }
  if (opts.promoteProposal && (opts.sync || opts.status || opts.uninstall || opts.restore || opts.enableHooks || opts.repairManifest)) {
    throw new Error('--promote-proposal cannot be combined with --sync, --status, --uninstall, --restore, --enable-hooks, or --repair-manifest');
  }
  if (opts.enableHooks && (opts.sync || opts.status || opts.uninstall || opts.restore || opts.repairManifest)) {
    throw new Error('--enable-hooks cannot be combined with --sync, --status, --uninstall, --restore, or --repair-manifest');
  }
  if (opts.repairManifest && (opts.sync || opts.status || opts.uninstall || opts.restore)) {
    throw new Error('--repair-manifest cannot be combined with --sync, --status, --uninstall, or --restore');
  }
  if ((opts.plugin || opts.smokeTest) && !opts.enableHooks) {
    throw new Error('--plugin and --smoke-test apply only to --enable-hooks');
  }
  if (opts.pruneStale && !opts.repairManifest) {
    throw new Error('--prune-stale applies only to --repair-manifest');
  }
  if (opts.runFixtures && !opts.assist) {
    throw new Error('--run-fixtures applies only to --assist');
  }
  if (!opts.sync && (opts.syncPreset || opts.syncOnly || opts.syncExclude || opts.pruneAllowPermissions || opts.pruneAllPermissions)) {
    throw new Error('--sync-preset, --sync-only, --sync-exclude, --prune-allow-permissions and --prune-all-permissions apply only to --sync');
  }
  if (opts.syncPreset && opts.syncOnly) {
    throw new Error('Use either --sync-preset or --sync-only, not both');
  }
  if (opts.status && (opts.apply || opts.uninstall || opts.restore)) {
    throw new Error('--status is read-only and cannot be combined with --apply, --uninstall, or --restore');
  }
  if (opts.restore && opts.uninstall) {
    throw new Error('--restore cannot be combined with --uninstall');
  }
  if (opts.only && (opts.uninstall || opts.restore)) {
    throw new Error('--only applies to migration plans and cannot be combined with --uninstall or --restore');
  }
  if (opts.restore && !opts.apply && opts.planId) {
    throw new Error('--plan-id requires --apply');
  }

  return opts;
}
