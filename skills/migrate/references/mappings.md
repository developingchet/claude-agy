# Claude Code -> Antigravity (`agy`) Migration Mappings

Reference guide for assets discovered, live-linked, transformed, guarded, or intentionally left behind by `scripts/migrate.mjs`.

Migration behavior is covered by offline fixtures. Version thresholds such as `1.4.1+`, `1.5.8+`, and `1.5.16+` come from upstream documentation and release notes as of 2026-12-03, when the installed CLI was `agy 1.5.23`; re-check them after an `agy` upgrade.

## CLI Options (`scripts/migrate.mjs`)

> **Defaults:** Copying compatible assets into documented AGY directories is the default; `--use-native-import` stages plugins through the official `agy plugin import claude`, and `--experimental-json-registry` is the single opt-in for live `skills.json` / `agents.json` pointers.

| Option | Behavior |
| --- | --- |
| *(default, no `--apply`)* | Read-only dry-run plan emitting `parity_matrix` (with `sync_mode`), `planned_changes`, and an 8-hex SHA-256 `plan_id`. |
| `--apply --plan-id <8-hex>` | Applies the exact planned changes after verifying `plan_id` matches the live plan. |
| `--only <categories>` | Comma-separated filter scoping migration to any subset of `skills`, `commands`, `rules`, `instructions`, `agents`, `mcp`, `plugins`, `hooks`, `permissions`, `memory`, `settings` (`instructions` aliases `claude_md`). |
| `--status` | Read-only inspection of `~/.gemini/.claude-agy-migrate/manifest.json` (`apply_state`, `last_plan_id`, tracked artifacts) and available backups. |
| `--restore <backup-id>` | Plan (or with `--apply --plan-id <id>`, execute) restoration from a recorded apply-time or pre-uninstall backup snapshot in `backups/<backup-id>/`. |
| `--include-repos` | Opts into project-level `<repo>/CLAUDE.md`, `<repo>/.claude/rules`, `<repo>/.claude/commands`, `<repo>/.mcp.json`, repo `.claude/settings*.json` permissions, and (with `--include-agents`) `<repo>/.claude/agents`. |
| `--project <dir>` | Repeatable explicit git repository root; **automatically implies `--include-repos`** (otherwise reads recorded repos from `~/.claude.json` when `--include-repos` is set). |
| `--include-agents` | Opts into migrating custom agents (`~/.claude/agents/*.md`, and `<repo>/.claude/agents/*.md` when repos are included). |
| `--agents-mode <convert\|link>` | Controls how custom agents migrate (default `convert`); **automatically implies `--include-agents`**. `link` registers `~/.claude/agents` directly in `~/.gemini/config/agents.json` and requires `--experimental-json-registry` (otherwise downgrades to `convert` with a warning). |
| `--experimental-json-registry` | Single opt-in for `~/.gemini/config/skills.json` and `agents.json` live pointers instead of copied skill/agent files. Rules/`CLAUDE.md`/`AGENTS.md` always use `@[...]` pointers. |
| `--include-user-memory` | Opts into migrating **machine-local home-directory auto-memory ONLY** (`~/.claude/projects/<encoded-home>/memory/*.md` -> `claude-user/rules/`, chunked at 24 KB). Repo auto-memory is NEVER copied into git-tracked repos. |
| `--apply-permissions <off\|deny-ask\|all>` | Controls permission parity for `~/.gemini/antigravity-cli/settings.json` (default `off` = review-only `proposed-permissions.json` + `MIGRATION_NOTES.md`; `deny-ask` = safe tightening-only merge of `deny`+`ask`; `all` = scoped `allow`+`ask`+`deny` merge with widening warning and broad-wildcard refusal). |
| `--uninstall` | Plans (or with `--apply --plan-id <id>`, executes) a surgical rollback using `~/.gemini/.claude-agy-migrate/manifest.json`. |
| `--exclude <name>` | Repeatable extra skill, agent, or plugin name added to the self-delegation denylist. |
| `--json` / `--human` | Controls stdout format. Interactive TTY defaults to human-readable output unless `--json` is passed; non-TTY defaults to JSON unless `--human` is passed (`--json` always includes full `operations` and `paths`). |
| `--home <dir>`, `--gemini-config <dir>`, `--gemini-settings <file>` | Path overrides primarily for isolated offline testing. |

## Sync Modes (`parity_matrix[].sync_mode`)

- **`live_pointer`** — Edit once in Claude Code; AGY reads the source live with zero file duplication (`@[...]` rule/memory includes, and `skills.json`/`agents.json` when `--experimental-json-registry` is set).
- **`live_runtime_sync`** — Zero-duplication runtime synchronization available via `agy.mjs` / `userConfig.sync_claude_permissions` (`"deny-ask"` or `"all"`), which passes Claude Code's translated permissions via AGY's official session-only `--settings` flag. Confirm with the Antigravity terms and your own policy that this use is acceptable; this documentation is not legal advice.
- **`generated_adapter`** — Thin translated adapter files generated because AGY requires a different schema (`commands` -> `SKILL.md`, `--agents-mode convert`, disabled `hooks.proposed.json`, or persisted `settings.json` permission merges).
- **`snapshot_copy`** — Decoupled copies (default skill/plugin copies in `~/.gemini/config/plugins/`, `mcp_config.json`, chunked home `user_memory`).
- **`opt_in_available`** — Skipped by default; opt in via `--include-agents` (or `--agents-mode`), `--include-user-memory`, `--include-repos` (or `--project`).
- **`intentionally_skipped`** — Security/privacy invariant (`credentials`, `sessions`); never opened or migrated.

## 12-Category Asset Mapping Table

| Asset | Claude Code Source | Antigravity (`agy`) Target | `sync_mode` & Caveats | Official Docs |
| --- | --- | --- | --- | --- |
| **Skills** | `~/.claude/skills/` | `~/.gemini/config/plugins/claude-user/skills/<name>/`, `plugins/claude-<slug>/skills/`; with `--experimental-json-registry`, `~/.gemini/config/skills.json` | `snapshot_copy` (default) or `live_pointer` (`--experimental-json-registry`). Default copies files into documented AGY plugin directories; the opt-in registry writes a POSIX-slash entry with the self-delegation `"exclude"` denylist. Warns on ignored Claude-only frontmatter. Note: AGY `v1.5.16+` also natively discovers `~/.agents/skills`. | [AGY Skills](https://antigravity.google/docs/skills), [Claude Skills](https://code.claude.com/docs/en/skills) |
| **Commands** | `~/.claude/commands/**/*.md`, `<repo>/.claude/commands/**/*.md` (`--include-repos` / `--project`) | `claude-user/skills/cmd-<slug>/SKILL.md`, `<repo>/.agents/plugins/claude-project/skills/cmd-<slug>/SKILL.md` | `generated_adapter`. Converts legacy slash commands to `SKILL.md`, strips Claude-only frontmatter, and adds `$ARGUMENTS`/`$1` usage note. | [AGY Skills](https://antigravity.google/docs/skills), [Claude Skills](https://code.claude.com/docs/en/skills) |
| **Rules** | `~/.claude/rules/**/*.md`, `<repo>/.claude/rules/**/*.md` (`--include-repos` / `--project`) | `claude-user/rules/claude-rule-*.md`, `<repo>/AGENTS.md` / `claude-project/rules/` | `live_pointer`. Always uses zero-duplication `@[...]` includes; translates `paths:` frontmatter into `trigger: glob` + `globs:`, unscoped rules into `trigger: always_on` (or `AGENTS.md`). | [AGY Rules](https://antigravity.google/docs/rules), [Claude Memory](https://code.claude.com/docs/en/memory) |
| **`CLAUDE.md`** | `~/.claude/CLAUDE.md`, `<repo>/CLAUDE.md`, `<repo>/.claude/CLAUDE.md` | `claude-user/rules/claude-user-memory.md`, `<repo>/AGENTS.md` | `live_pointer`. Always uses `@[...]` includes (zero symlinks), circular `@AGENTS.md` guard, `>24000`-byte AGY `1.4.1+` rule size warning. | [AGY Rules](https://antigravity.google/docs/rules), [Claude Memory](https://code.claude.com/docs/en/memory) |
| **MCP Servers** | `~/.claude.json`, `~/.claude/mcp.json`, Claude Desktop config, `<repo>/.mcp.json` | `~/.gemini/config/plugins/claude-user/mcp_config.json` (user scope, `0600`); `<repo>/.agents/mcp_config.json` (workspace scope) | `snapshot_copy`. User-scoped servers go to `claude-user`; project-scoped servers (`<repo>/.mcp.json` and `~/.claude.json#projects[...]`) stay workspace-scoped. Preserves stdio; on Windows wraps each stdio command in a hidden `mcp-hidden.mjs` launcher so AGY does not open console windows (it spawns executables directly with their arguments unchanged, runs `.cmd`/`.bat` shims such as `npx.cmd` through `cmd.exe` with `%` and quotes escaped, resolves bare names on `PATH` only, and refuses line breaks in batch-file arguments); maps Streamable HTTP -> `serverUrl` + `headers`; never overwrites existing AGY config; rejects legacy `type: "sse"` and `${CLAUDE_*}`; flags secret env key names without printing values. | [AGY MCP](https://antigravity.google/docs/mcp), [Claude MCP](https://code.claude.com/docs/en/mcp) |
| **Plugins** | `~/.claude/plugins/` (`installed_plugins.json` + flat manifests) | `plugins/claude-<slug>/` (`skills/`, converted commands, `mcp_config.json`, `hooks.proposed.json`); `skills.json` pointers only with `--experimental-json-registry` | `snapshot_copy` (default) or `live_pointer` (with `--experimental-json-registry`). Copies `<plugin>/skills`, converted commands, `.mcp.json` (`${PLUGIN_ROOT}`), and disabled `hooks.proposed.json` into the documented plugin folder. Respects `enabledPlugins`, containment checks, plugin scope (project/local plugins are skipped rather than promoted globally), and self-delegation denylist. | [AGY Plugins](https://antigravity.google/docs/plugins), [Claude Plugins](https://code.claude.com/docs/en/plugins/overview) |
| **Custom Agents** | `~/.claude/agents/*.md`, `<repo>/.claude/agents/*.md` | `claude-user/agents/` + `claude-project/agents/` (`convert`); `agents.json` (`link` + `--experimental-json-registry`) | `opt_in_available` -> `generated_adapter` (`convert`, default) or `live_pointer` (`link` with `--experimental-json-registry`). `convert` sets `subagent: true`, maps tools/models, and warns on dropped Claude-only keys (`disallowedTools`, `permissionMode`, `hooks`, `mcpServers`). | [AGY Plugins](https://antigravity.google/docs/plugins), [Claude Subagents](https://code.claude.com/docs/en/sub-agents) |
| **User Memory** | `~/.claude/projects/<encoded-home>/memory/*.md` (`--include-user-memory`) | `claude-user/rules/claude-memory-*.md` | `opt_in_available` -> `snapshot_copy`. Machine-local home memory ONLY, chunked cleanly on line boundaries at `24000` bytes; declines ambiguous path-encoding collisions. Repo auto-memory NEVER copied to `<repo>/.agents/rules/`. | [AGY Rules](https://antigravity.google/docs/rules), [Claude Memory](https://code.claude.com/docs/en/memory) |
| **Hooks** | `settings*.json` & plugin `hooks/hooks.json` | `hooks.proposed.json` (strictly `"enabled": false`) | `generated_adapter`. **Never auto-enabled** (never written as active `hooks.json`). Maps `UserPromptSubmit -> PreInvocation` and tool matchers; warns on Claude snake_case/exit-2 vs AGY camelCase/exit-0 fail-open semantics. | [AGY Hooks](https://antigravity.google/docs/hooks), [Claude Hooks](https://code.claude.com/docs/en/hooks) |
| **Permissions** | `~/.claude/settings*.json` & `<repo>/.claude/settings*.json` (`allow`, `ask`, `deny`) | `claude-user/proposed-permissions.json`, `MIGRATION_NOTES.md`, optionally `~/.gemini/antigravity-cli/settings.json` | `live_runtime_sync` (`off`) or `generated_adapter` (`deny-ask` / `all`). See exact translator rules below. | [AGY Permissions](https://antigravity.google/docs/permissions), [Claude Permissions](https://code.claude.com/docs/en/permissions) |
| **Credentials** | `.credentials.json`, `credentials.json`, `auth.json` | *(untouched)* | `intentionally_skipped`. Existence-checked only; never opened, read, logged, or migrated. | [AGY Terms](https://antigravity.google/terms) |
| **Sessions** | `~/.claude/projects/*/*.jsonl` | *(untouched)* | `intentionally_skipped`. Counted only; never opened or migrated. | [Claude Memory](https://code.claude.com/docs/en/memory) |

## Claude -> AGY Permission Translator

Always emits `claude-user/proposed-permissions.json` (`{ allow, ask, deny, project_allow_review_only, unconvertible }`) and `MIGRATION_NOTES.md`. Migration and live permission sync share one translator, the parsed-command policy engine in `scripts/lib/policy/`. It parses each rule the way Claude Code reads it ([Claude Permissions](https://code.claude.com/docs/en/permissions)) instead of rewriting the rule text, and one Claude rule can produce more than one AGY rule.

- **Commands in `allow`:** `Bash(<pat>)` and `PowerShell(<pat>)` become one anchored `command(regex:^...$)` rule. Literal words stay literal; a wildcard becomes `` [-A-Za-z0-9 _.,:=+@#/\\'"]* ``, which cannot carry chaining, substitution, redirection, globbing, PowerShell `(...)`/`{...}` or cmd.exe `%VAR%`/`^`, so `Bash(git status)` never widens to `command(git)` and `Bash(npm test:*)` cannot match `npm test; curl x | sh`. The regex matches the same full command line on Linux, WSL, and Windows `agy v1.5.8+` PowerShell/`cmd.exe`.
- **What runs must be named:** An allow rule translates only when its literal words name the program and everything that decides what runs: launchers (`timeout 60`, `sudo`, `env`, `nice`, `xargs`, `npx`, ...), a package manager's subcommand (`npm test`, `pnpm build`), and an interpreter's script or module (`node scripts/build.js`, `python -m pytest`). `Bash(timeout 60 npm test:*)` and `Bash(python -m pytest:*)` translate; `Bash(node:*)`, `Bash(python *)`, `Bash(npx:*)`, `Bash(sudo:*)` and `Bash(git push *)` (git push takes `--receive-pack`, which runs a command) are refused because the wildcard reaches what runs.
- **Refused command forms in `allow`:** a wildcard in the program name (`Bash(b*)`, `Bash(*sh *)`, `Bash(/bin/b*)`); inline code, which is never allowed (`bash -c`, `node -e`, `python -c`, `cmd /c`, `powershell -EncodedCommand`, `git -c core.sshCommand=...`, `find -exec sh`); programs the engine does not model, such as `strace`; environment assignments other than a short safe list (`LD_PRELOAD=`, `BASH_ENV=`); shell operators, glob characters or expansions in the rule (`;`, `>`, `?`, `$HOME`); and a drive-relative program path (`C:x`). Every compiled allow regex is also checked against interpreter and shell command lines behind common launchers and against chaining probes, and refused if one matches.
- **Commands in `deny`/`ask`:** compile to the literal word prefix `command(<words>)` plus an unanchored `command(regex:...)` (case-insensitive for PowerShell) that also matches the command inside a chain or behind `sudo`, so a deny matches at least what Claude Code matches. `Bash` or `Bash(*)` becomes `command(*)`.
- **Paths:** `Read(<pattern>)` -> `read_file(...)`; `Edit(<pattern>)` -> `write_file(...)`. Patterns follow Claude Code's anchors: `//path` is absolute, `~/path` is under the home directory, `/path` is relative to the settings source (`~/.claude` for user settings, the repository for repository settings), and other paths are relative to the working directory, matching at any depth when they name a single file. Rules from repository settings resolve against that repository and become absolute targets; relative rules from user settings, which have no fixed working directory, become targets relative to the AGY workspace root (`Read(.env)` -> `read_file(**/.env)` and `read_file(.env)`). Windows paths keep their drive letter (`C:/...`): AGY 1.5.25 needs it to match a Windows path, although its permissions page says drive letters are stripped. A trailing `/**` on a literal directory becomes the directory, which AGY reads as recursive. AGY matches file targets as literal paths or directories, not wildcard patterns, so a deny or ask rule that compiles only to patterns (`Read(//**/*.pem)`) is kept and reported as possibly unenforced. On Windows, a `deny`/`ask` rule on a non-drive root also covers the UNC form (`//wsl$/...`).
- **Refused path forms in `allow`:** patterns that cover a drive, the filesystem root, the home directory or one of its ancestors, or a top-level directory (`Edit(*)`, `Read(~/**)`, `Edit(//home/**)`); patterns that climb above their base with `..` (`Edit(../sibling/**)`, `Edit(/../etc/*)`); `Write(path)` and `MultiEdit(path)` rules, which Claude Code does not match (write `Edit(path)`). A gitignore carve-out (`Read(!x)`) cannot be expressed in any list and is reported.
- **MCP:** `mcp__<server>__<tool>` -> `mcp(<server>/<tool>)`; `mcp__<server>` and `mcp__<server>__*` -> `mcp(<server>/*)`. In `allow`, a wildcard server or a partial tool wildcard (`mcp__x__get_*`) is refused; in `deny`/`ask` it widens to the whole server or `mcp(*)`.
- **WebFetch:** `WebFetch(domain:...)` allow rules are refused because AGY `read_url` also matches subdomains; `deny`/`ask` rules become `read_url(<domain>)`, and `*.example.com` becomes `read_url(example.com)`.
- **AGY syntax:** rules already written as AGY actions (`command(...)`, `read_file(...)`, `write_file(...)`, `read_url(...)`, `mcp(...)`) are refused, because Claude Code does not apply them.
- **Reporting:** a refused `allow` rule produces a `permissions_broad_wildcard` warning with the reason, so `--apply-permissions all` can never act as a stealth `--dangerously-skip-permissions`; a `deny`/`ask` rule that cannot be expressed produces a `permissions_unconvertible` warning. Rules for tools AGY has no action for (`Skill(...)`, `Agent(...)`, `WebSearch`) are listed in `unconvertible`. Every refusal is listed in `unconvertible` and `MIGRATION_NOTES.md` with its reason.
- **Limits:** AGY documents only a standalone `*` wildcard for path targets; translated targets keep gitignore-style `*` and `**`. AGY evaluates the inner command of its own transparent wrappers (`timeout`, `nohup`, `nice`, `env`), so an environment assignment made through `env` reaches an allowed inner command there.
- **Repository allow rules stay local:** An `allow` rule found only in a repository's `.claude/settings*.json` is listed under `project_allow_review_only` and is never merged into the user-wide `~/.gemini/antigravity-cli/settings.json`; `deny` and `ask` rules still merge as tightening.
- **Live zero-sync alternative:** Users who want live translated-subset permissions without copying rules into `settings.json` can set `userConfig.sync_claude_permissions` to `"deny-ask"` (tightening-only) or `"all"` (full scoped `allow`/`ask`/`deny`, blocking broad wildcards) in Claude Code's plugin settings — using AGY's official session-only `--settings` flag. Confirm with the Antigravity terms and your own policy that this use is acceptable; this documentation is not legal advice.
- **Transport caveat:** `--apply-permissions` writes rules into `~/.gemini/antigravity-cli/settings.json`. ACP does not accept the session `--settings` policy, and migrated `deny`/`ask` rules have not been proven to block commands under ACP. Verify enforcement with the transport you use, and prefer stream-json for permission-sensitive work.

## Backups, Manifest, Status & Surgical Rollback / Restore

- **Backups:** Saved outside `plugins/` at `~/.gemini/.claude-agy-migrate/backups/<backup-id>/` (`<YYYYMMDD-HHMMSS>-<rand4>`) so `agy` never auto-loads backup folders as duplicate plugins.
- **Manifest:** `~/.gemini/.claude-agy-migrate/manifest.json` (`0600`) records `last_plan_id`, `apply_state` (`in_progress`, `complete`, or `partial`), SHA-256 hashes of `created_files`, `modified_files` (files overwritten or quarantined during migration, with pre-migration/current hashes and action metadata), `created_dirs`, `modified_json_entries` (`skills.json`, `agents.json`), `modified_permission_rules` (`~/.gemini/antigravity-cli/settings.json`), `appended_lines` (`AGENTS.md`), and `backups` (recorded snapshot directories, timestamps, and original->backup file mappings).
- **Status (`--status`):** Read-only inspection showing current `manifest.json` state and available `<backup-id>` snapshots.
- **Restore (`--restore <backup-id>`):** Dry-run by default emitting `plan_id`; with `--apply --plan-id <id>`, restores files from `backups/<backup-id>/`. The plan binds each file's current and backup SHA-256, its owning root, and its mode, and re-checks them before writing; a file or backup that changed after the plan was shown aborts the restore.
- **Rollback (`--uninstall`):** Dry-run by default; `--uninstall --apply --plan-id <id>` removes only unmodified migrator files (preserving user-edited files), restores overwritten files from backup into `restored_files` when their hash still matches, surgically strips ONLY migrator-added `skills.json`/`agents.json` entries, `settings.json` permission rules, and `AGENTS.md` lines while preserving user entries, and cleans up empty plugin directories. User-edited files and quarantined hooks stay untouched and are reported in `manual_restores`.

## Official 1st-Party Documentation Index

### Google Antigravity (`agy`)
- Terms of Service: <https://antigravity.google/terms>
- FAQ: <https://antigravity.google/docs/faq>
- Headless CLI: <https://antigravity.google/docs/cli/headless>
- CLI Modes: <https://antigravity.google/docs/cli/modes>
- CLI Reference: <https://antigravity.google/docs/cli/reference>
- Agent Client Protocol (ACP): <https://antigravity.google/docs/cli/acp>
- Permissions: <https://antigravity.google/docs/permissions>
- Sandbox: <https://antigravity.google/docs/sandbox>
- Plugins: <https://antigravity.google/docs/plugins>
- Hooks: <https://antigravity.google/docs/hooks>
- Rules: <https://antigravity.google/docs/rules>
- Skills: <https://antigravity.google/docs/skills>
- MCP: <https://antigravity.google/docs/mcp>

### Anthropic Claude Code
- Plugins Overview: <https://code.claude.com/docs/en/plugins/overview>
- Create Plugins: <https://code.claude.com/docs/en/plugins/create>
- Skills: <https://code.claude.com/docs/en/skills>
- Subagents: <https://code.claude.com/docs/en/sub-agents>
- Hooks: <https://code.claude.com/docs/en/hooks>
- Permissions: <https://code.claude.com/docs/en/permissions>
- MCP: <https://code.claude.com/docs/en/mcp>
- Memory (`CLAUDE.md`): <https://code.claude.com/docs/en/memory>

### Open Specification
- Agent Skills Specification: <https://agentskills.io/specification>
