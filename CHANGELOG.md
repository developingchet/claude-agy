## Unreleased

### Fixed

- Infer categories for legacy category-less manifest file records inside `claude-user`, `claude-project`, and `claude-*` plugin directories during `--sync` so duplicate `claude-user/skills/` copies are pruned under partial selections (such as `--sync-exclude plugins`) while keeping excluded third-party plugin files untouched.
- Prune migrated skill files under `claude-user/skills/` and `<repo>/.agents/plugins/claude-project/skills/` during `--sync` when a verified manifest record matches a byte-for-byte identical native AGY skill copy (`~/.agents/skills/`, `~/.gemini/config/skills/`, `~/.gemini/antigravity/skills/`, non-`claude-*` plugin skills, or `<repo>/.agents/skills/`), even under mixed or edited manifests. Diverged, non-duplicate, and unverified records remain kept.
- Stop listing active `claude-user` / `claude-project` plugin markers (`plugin.json`, `assets/logo.png`) and selected `enabled_hooks` (`hooks.json`) in `sync.skipped_by_selection` under partial `--sync` selections (such as `--sync-exclude plugins`).
- Map `NotebookEdit` to `notebook_edit` in `scripts/lib/agy-schema.mjs`, `scripts/hook-bridge.mjs`, `scripts/permission-guard.mjs`, and `scripts/lib/migrate/constants.mjs` so translated hook matchers, permission checks, and agent tool lists handle notebooks cleanly.

## 0.5.3

### Added

- Auto-declare Antigravity plugin `mcpServers.<server>.variables` entries for `${VAR}` placeholders (excluding `${PLUGIN_ROOT}` and `${PLUGIN_DATA}`) when migrating MCP servers into plugin `mcp_config.json` files, with a `you_check` notice to fill values in Antigravity's plugin setup UI.

## 0.5.2

### Fixed

- Stripped embedded PNG metadata chunks (`tEXt`, `eXIf`, `oFFs`) from `.claude-plugin/icon.png` without altering pixels, and added PNG/WebP metadata checks in `scripts/validate-manifest.mjs` and `tests/agy-manifest.test.mjs` so ancillary image metadata cannot ship in packaged assets.

## 0.5.1

### Added

- Synced Desktop + CLI permission guard (`scripts/permission-guard.mjs`, `permission-guard.json`, and disabled `permissions-hooks.proposed.json` under `ONLY_GROUPS.permissions`) enforcing Claude `deny` and `ask` rules (including wildcard file globs and Windows UNC/WSL paths) across both Antigravity Desktop and CLI via `--enable-hooks claude-user-permissions --smoke-test`.
- Structured `permissions_synopsis` in `migrate.mjs` envelopes (dry-run, apply, `--sync`, `--sync --check`), human CLI output, and `/agy:migrate` reporting so the most important permission gaps appear at a glance.
- `agy doctor` now reports `permission_guard` health (`permission_guard_ok` in `--support`).

### Changed

- Updated `DESKTOP_PERMISSIONS_GUIDE.md` to document the automatic `claude-user-permissions` guard and list bare target values grouped by the current Antigravity Desktop **Settings > Permissions** UI sections (instead of `action(target)` wrappers).
- Migrated `claude-user` and `claude-project` plugin manifests now include `displayName` (`AGY Claude Sync` / `AGY Claude Sync (Project)`), `description`, `version`, and a bundled `assets/logo.png` icon copied from `.claude-plugin/icon.png`; migrated `claude-<slug>` plugin manifests preserve source `displayName`, `description`, and `version` or fall back to readable defaults.

### Fixed

- Preserved Claude hook handler `args` arrays inside `hook-bridge.json` (executed directly with `shell: false`), expanded `${CLAUDE_PLUGIN_ROOT}` / `${PLUGIN_ROOT}` inside `args`, stripped non-AGY fields (`args`, `async`, `onFailure`, `statusMessage`) from bridged `hooks.proposed.json` handlers, and validated `args` in `hook-bridge.mjs` and `assist.mjs`.
- Recorded `--enable-hooks` output under the `enabled_hooks` manifest category and skipped it during `--sync` source-removed classification so `--sync --check` stays in sync after enabling hooks.
- Kept manifest file records deduplicated when `--promote-proposal` or `--enable-hooks` updates an already-created file, preserving promoted proposals as `kept_user_edits` so `--sync --check` stays valid and in sync.
- Mapped multi-edit `edit_file` calls (`Edits`) to Claude `MultiEdit` in `scripts/hook-bridge.mjs` and failed closed on empty, malformed, or ambiguous `Edits`.

## 0.5.0

### Added

- Shared `scripts/lib/agy-schema.mjs` defining AGY tool names, events, permission actions, and plugin MCP naming helpers, pinned against standalone `scripts/hook-bridge.mjs` by `tests/agy-schema-sync.test.mjs`.
- Validated user pricing overrides (`AGY_MODELS_PRICING_FILE`, `$CLAUDE_AGY_HOME/models-pricing.json`, `~/.claude/agy-models.json`) and dynamic model catalog routing in `scripts/lib/orchestrate/router.mjs`.
- Guided hook activation (`migrate.mjs --enable-hooks <id[,id...]|all> [--plugin <claude-slug>] [--smoke-test]`) with static validation, optional mock-stdin smoke tests, backups, preservation of unrelated hooks, and `plan_id` confirmation.
- Legacy manifest repair (`migrate.mjs --repair-manifest [--prune-stale]`) that reverifies unchanged records against a fresh plan, forgets missing entries, keeps user-edited files, and backs up before removing unmodified stale files inside migration-owned namespaces.
- Repeatable `--image <path>` attachments (plus `AGY image:` headers in the Mod) with `@path` prefixing, `--add-dir` handling for external images, credential-path checks, and `provenance.images`.
- Instant read-only `/agy-sync` and prompt-filling `/agy-review` Mod slash commands.
- Named `userConfig.preset` (`standard`, `client-enforced`, `contained`) and proactive `config_audit` conflict reporting in `doctor`.
- macOS Seatbelt containment (`--contain seatbelt` via `/usr/bin/sandbox-exec`) and `--contain auto` backend dispatch across Linux/WSL2 (`bwrap`) and macOS (`seatbelt`).
- Focused documentation guides in `docs/containment.md`, `docs/client-enforcement.md`, and `docs/migration.md`.

### Changed

- Moved development harnesses (`benchmark.mjs`, `mutate.mjs`, `mutate-operators.mjs`) from `scripts/` to `tools/`.
- Migrated plugins share canonical `claude-user/hook-bridge.mjs` and `claude-project/hook-bridge.mjs` copies instead of duplicating the script into each plugin directory.
- Trimmed `README.md` into a concise overview linking to the dedicated `docs/` guides and `docs/compatibility.md`.
- Refreshed the repository logo (`.github/logo.webp`) and plugin icon (`.claude-plugin/icon.png`).

### Removed

- Removed `--require-quota` from `scripts/agy.mjs` and run preflight.
- Removed legacy `--experimental-json-registry`, `--link-mode`, and `--agents-mode link` flags from `scripts/migrate.mjs` (explicit exit-1 rejection; older manifests recording them remain readable for `--status`, `--sync`, and `--uninstall`).

## 0.4.0

### Added

- `--promote-proposal <plan-id>` previews and (with `--apply --plan-id`) promotes validated hook proposals from `proposals/<plan-id>/proposed/` into their `claude-*` plugin directory while keeping hooks disabled and never writing active `hooks.json` or auto-merging `permissions.json`.
- `scripts/hook-bridge.mjs` maps `call_mcp_tool` (with `server_prefix_map` normalization for AGY plugin-prefixed MCP server names), `search_web`, `invoke_subagent`, `grep_search`, `find_by_name`, `list_dir`, and `read_url_content`, and gates `PreToolUse` / `PostToolUse` handlers using the original Claude `matcher` stored in `hook-bridge.json`.
- Migration and `--sync --check` record explicit per-item `agent_decisions` (exposed as `known_gaps.agents` on sync checks) for dropped agent tools, fields, and unrecognized models, map full Claude model IDs (`claude-opus-*`, `claude-sonnet-*`, `claude-haiku-*`), and report `autoMode`, `permissions.defaultMode`, and `permissions.additionalDirectories` under `stays_behind`.
- Migrated MCP permission rules emit plugin-prefixed AGY aliases (`mcp(claude-user_<server>/<tool>)`, `mcp(claude-<slug>_<server>/<tool>)`) alongside unprefixed rules, because AGY 1.6.6 matches plugin-hosted MCP servers by their prefixed name.

### Fixed

- Nested `CLAUDE.md` candidates are checked against the repository's real path, so a swapped parent link cannot pull a file outside the repository into the migration.
- `doctor` labels hook bridge failures as `global:` or `repo:` and does not treat a home directory that is itself a git repository as the workspace repository.
- MCP `allow` rules are refused dynamically whenever a Claude `PreToolUse` hook matcher covers the server (or a migrated plugin alias), instead of relying on hardcoded server names, across migration, `--sync`, `DESKTOP_PERMISSIONS_GUIDE.md`, `--assist`, `applyPermissionMerges`, and live `--sync-claude-permissions`.
- `--sync --apply-permissions <mode>` records the applied permission mode in the manifest and renders `MIGRATION_NOTES.md` from that recorded mode so `--sync --check` stays in sync, and `--sync` re-verifies unchanged pre-MAC files whose on-disk SHA-256 matches the fresh conversion.
- Hook matcher translation collapses MCP regex branches strictly to `call_mcp_tool`, expands `${CLAUDE_PLUGIN_ROOT}` / `${PLUGIN_ROOT}` explicitly for plugin hooks, keeps `parenDepth` intact when parsing `Agent(a, b)` tool lists, and validates assisted hook drafts against dead `mcp_*` matchers, unexpanded root tokens, missing bridge matchers, and omitted gap hooks.
- A Claude `PreToolUse` `allow` (or legacy `approve`) returns no decision so AGY's own `ask` and `deny` rules stay in effect.
- Migration skips standalone and project skills/agents already natively discovered by AGY (`~/.agents/skills/`, `~/.gemini/config/skills/`, `~/.gemini/antigravity/skills/`, non-migrated plugins, `<repo>/.agents/skills/`, and matching agent roots) and excludes them from JSON registries so they do not appear twice in AGY; `--sync` removes previously duplicated copies.

## 0.3.1

### Fixed

- A legitimate Claude `PreToolUse` exit-2 block no longer carries the `hook-bridge: ` prefix, so `--assist --run-fixtures` accepts it and user hook denials are not reported as bridge errors.
- Nested `CLAUDE.md` discovery uses batched `git ls-files` calls instead of spawning `git check-ignore` for every directory, and `doctor` checks repository-scoped `claude-*` hook bridge maps too.
- The optional session-start migration hint has a 4-second timeout and forwards `CLAUDE_AGY_HOME` as `--home`.
- Capability baseline and compatibility page refreshed to AGY 1.6.6, and the literal BOM characters in the task and fanout prompt regexes are now `\uFEFF` escapes.

## 0.3.0

### Added

- Migration covers AGY 1.6.5 customizations: named hook definitions, tool matchers, review-only `hooks.unmapped.proposed.json`, agent `skills:` mapped to AGY skill paths, plugin and repository agents, repository skills, nested `CLAUDE.md` glob rules, `CLAUDE.local.md` only when its rule target is gitignored, project and local plugins mapped into their repository, read-only managed settings, project MCP approval settings and repository hooks.
- Claude command hooks migrate disabled and run through `scripts/hook-bridge.mjs` with `hook-bridge.json`, translating AGY payloads and exit-0 JSON decisions to Claude hook input and results. Unmapped tools, bridge errors and timeouts deny, and `doctor` reports `hook_bridge` health.
- `--sync` accepts asset-group selections (`--sync-preset all|no-plugins|no-mcp|no-mcp-plugins`, `--sync-only`, `--sync-exclude`) remembered in the manifest; `--sync --check` exits 0 in sync, 2 on drift or conflict, 1 on error; stale workspace MCP servers, registry entries, `AGENTS.md` lines and (with `--prune-allow-permissions` or `--prune-all-permissions`) merged permission rules are pruned after verified, unmodified checks; `--register-project` records additional repositories. `doctor` adds `migration_sync`, and the off-by-default `migration_sync_hint` setting shows a session-start toast when drift exists.
- `--assist` writes deterministic gaps and a drafting prompt under `proposals/<plan-id>/` and validates drafts statically; `--run-fixtures` runs bridged hooks in a minimal-environment fixture after human review, and drafted hooks stay disabled. `--link-mode copy|auto` records the AGY 1.6.5 migration findings in `docs/compatibility.md` and refuses junction and symlink link modes.
- `DESKTOP_PERMISSIONS_GUIDE.md` sits beside `MIGRATION_NOTES.md` with desktop UI steps, CLI `settings.json` copy-paste JSON, rule lists and a static `--sync` diff. `scripts/verify-parity.mjs` runs offline checks by default and opt-in `--live` and `--turn` checks.
- Reference pages for calling `agy` directly (`docs/native-cli.md`), model selection (`docs/models.md`) and MCP servers and profiles (`docs/mcp-and-profiles.md`).

### Fixed

- A model `agy` 1.6.4 refuses with `invalid model selection` exits `14` (`MODEL_UNAVAILABLE`) instead of `2`.
- `doctor` lists stdio MCP servers marked `disabled` and warns about them, because `agy` 1.6.4 still starts them.
- Sync skips all source-gone pruning while a Claude source is unreadable, removes disabled repository-scoped `claude-*` plugins, and resolves repository roots through symlinks or short names when checking removal namespaces.
- `--register-project` includes verified recorded projects in the plan, carries over only validated projects from a verified manifest, and expanding the project set does not mark the manifest mixed.
- `--assist` never executes drafted commands without `--run-fixtures`, refuses a drafted `hook-bridge.mjs`, and rejects bridge failures for every hook event. Hook bridge plain-text output from `SessionStart` and `UserPromptSubmit` is injected as context, and multiline hook commands are rejected.
- `--only plugins` stages only plugin-scoped hook bridge files, hook accounting and prune counts report under their own groups, and the desktop permissions guide no longer embeds live AGY settings that caused false drift. Nested `CLAUDE.md` globs are repository-root-scoped and gitignored directories are skipped.

## 0.2.0

### Changed

What to expect after updating from 0.1.5; the reasons are under Fixed.

- Under client enforcement more commands ask, also when an allow rule names the program: options that are not known to be harmless for `tar`, `rsync`, `ssh`, `make`, `sqlite3`, `go`, `git` and the other listed programs, commands fed to `sqlite3`, `gdb`, vim, `sftp` or `ssh` through a pipe or redirection, and file operands that a deny or ask path rule may cover.
- Permission sync and migration no longer translate an allow rule with a wildcard after `rg`, `sort`, `split`, `fd` or `fdfind`.
- A user settings or `agy-projects.json` file that cannot be parsed, and `--allow-unsandboxed=<value>`, stop the run with an error.
- `task --rollback-on-fail` refuses a work tree with an open merge, cherry-pick, revert or rebase, and reports `rollback.ok` false when any path could not be restored or checked.
- Migration leaves a private MCP server out of a repository unless git ignores `.agents/mcp_config.json`.

### Fixed

- Under `--contain bwrap`, a contained agent could rename a directory above a read-only path (`.git`, `~/.gemini/antigravity-cli`) and put its own copy, with its own hooks or settings, at the old name. Those directories are now mount points that cannot be renamed or removed inside the sandbox, and the run is refused when one of them became a link after the sandbox was planned.
- On Windows, git is started from an absolute `PATH` directory. A `git.exe` at the root of a workspace was found before `PATH` and ran on the host, for example for the workspace check of a `--read-only` run.
- On Linux and macOS, a cancel, timeout, budget or policy stop also ends a command that ignores `SIGTERM` after AGY itself has exited. It could keep running and writing before.
- Under client enforcement, a tool update that carries only its id and status is judged by what was reported for that call before, and a session message over 8 MiB stops the run (exit `15`) instead of being skipped with a warning.
- On Windows, client enforcement also judges a reported path by the name the system opens, so a write to `AGENTS.md.` or `secret.txt::$DATA` no longer passes the rules and defaults for `AGENTS.md` and `secret.txt`.
- An ACP launch that fails, for example because containment refuses it, reports its error and exit code. It ended without any output before.
- Client enforcement allowed some commands that run another program than the rule names. It asks now for a launcher started by a path of its own (`./timeout 5 ls` under `Bash(ls:*)`), an expansion or `xargs` input that can become an option running a command (`find $X`, `tar -cf a.tar *`), and abbreviated or clustered forms of such options (`git fetch --upload-pac=...`, `git rebase -ix ...`). `rg --pre`, `sort --compress-program`, `split --filter` and `fd -x` count as well, as do `gdb -init-command` in every spelling, abbreviated and piped sqlite3 dot-commands, `load_extension()`, `scp -D` and any `ssh`, `scp` or `sftp` option for `-o` that is not known to be harmless. Permission sync and migration no longer translate an allow rule with a wildcard after `rg`, `sort`, `split`, `fd` or `fdfind`.
- Under client enforcement, an allow rule for a program with options that run a command or load code covers only the options known to be harmless; any other one asks. This applies to `tar`, `rsync`, `ssh`, `scp`, `sftp`, `zip`, `vim`, `gdb`, `rg`, `sort`, `split`, `fd`, `make`, `sqlite3`, `go` and the git subcommands `rebase`, `difftool`, `grep`, `clone`, `fetch`, `pull`, `ls-remote`, `push`, `archive`, `send-email` and `filter-branch`. Forms that ran without a question before and ask now include `make -f <file>`, `make CC=<program>` (any variable other than common names, versions and directories), `tar -T <list>`, `git pull -s <strategy>`, `git config <key> <value>` for a key that is not known, custom `go test` flags without `-args`, `sqlite3` dot-commands with an option or a `|`, `sftp -b <file>` and abbreviated long options (`git rebase --cont`).
- Client enforcement resolves a redirection target where a `cd` earlier in the command left the shell. `cd .. && echo x >> notes.txt` was judged as a file in the workspace.
- Read and Edit deny and ask rules apply to the files given to `cat`, `head`, `tail`, `sed` (the files its script reads and writes included) and the PowerShell file cmdlets under client enforcement, as in Claude Code, and the file `time -o` writes needs an Edit rule. `Bash(cat:*)` allowed reading a file that `Read(...)` denies.
- Client enforcement anchors `/path` rules of project settings at the working directory, as Claude Code and permission sync do. `Edit(/vault/**)` in a project protected `.claude/vault` instead of `vault`.
- A user settings or `agy-projects.json` file that exists but cannot be parsed refuses the run (exit `1`) with the file and the reason. One trailing comma turned configured containment, client enforcement, permission sync and budgets off with only a warning. `doctor` still works and reports the file.
- `--allow-unsandboxed=<value>` is a usage error. `--allow-unsandboxed=false` turned the option on.
- An answer or a failed tool step that contains the words "Authentication required" no longer ends the run with exit `11` and loses the answer. Only text outside AGY's JSON events, and the error of an event that is not a step, count as a sign-in prompt.
- Many AGY subagents started at once no longer lose a run record. An AGY subagent without one is refused, where its task went to the Claude model before, for `agy:reviewer` without the read-only limits.
- An approval dialog nobody answers no longer holds a client-enforced run after its answer timeout. The question counts as denied and a later answer is ignored.
- A run that a refused action kept from completing names that action in `warnings`: the command, file or URL, and the rule when AGY reports it or a synced Claude rule covers it. So does a completed run, and client enforcement gives the rule or the missing answer. Credentials in these entries are masked.
- The text the agent wrote before a refusal is kept as the `response` when the result of the refused run has none, and `agy:*` subagents mark the output of such a run as partial.
- A run that syncs Claude `ask` rules warns that they act as deny rules in headless Auto, where nobody can approve the action.
- Under `--contain bwrap`, a contained agent could create `.git/commondir` and so send the next `git commit` on the host to a configuration and hooks of its own. `commondir`, `config.worktree` and the configuration files a repository includes from the workspace are read-only in the sandbox, and one that a run or a `--verify` command creates is moved aside and reported.
- Client enforcement splits a `sed` script where sed does. A delimiter inside `[...]` or a label hid the file of a `w` command from an `Edit` deny rule, and `sed 's/[^/]*$//'` asked for approval. Where implementations of sed read a script differently, everything one of them does counts.
- Under client enforcement, `tar xf -- --to-command='...'` and `tar -W use-compress-program=...` ask under a `Bash(tar:*)` allow rule. The first took the value of `f` for the end of the options, and bsdtar reads `-W` as a long option. `-H`, `-L` and `-s` ask as well, since GNU tar and bsdtar read them differently.
- Under client enforcement, `sqlite3`, `gdb`, the vim family, `sftp` and `ssh` ask when a pipe, an input redirection or a here-document feeds them, whatever rule allows them. They run the commands they read there, so `echo '.shell id' | sqlite3 a.db` ran a program under `Bash(sqlite3:*)`.
- A `go build -ldflags=...` command of a certain form no longer hangs a client-enforced run. The check for harmless linker flags could take exponential time.
- Client enforcement treats the GNU programs that Homebrew installs with a `g` in front (`gfind`, `gtar`, `gsed`, `gtimeout`, `gxargs`, `genv` and others) like the plain ones. `Bash(gfind:*)` covered `gfind . -delete`, and a deny rule for `rm` missed `gtimeout 5 rm`.
- Under client enforcement, Read and Edit rules recognize another spelling of a file in a command. On Windows `gc secret.txt.`, `gc 'secret.txt::$DATA'`, `FileSystem::` and `/cygdrive/c/` paths, and on macOS and Windows drives under WSL a name in another letter case, passed a deny rule for `secret.txt`. A drive-relative, 8.3, network or provider-qualified name asks when a deny or ask path rule could cover it.
- A wildcard in a command (`cat src/*.js`) asks only when it can match a file that a deny or ask path rule covers, not beside any such rule.
- A directory with brackets in its name no longer hides the rest of a path from Read and Edit rules (`cat 'a[1]/../.env'`).
- A run that is stopped waits until the kill of the agent's process group has finished before it restores refused writes. A program in the group that ignored the stop signal could write again after the restore.
- Warnings about refused commands mask the password in `-u name:password` and `--user`, in `-p` for `sshpass` and the MySQL and MariaDB clients, and the value of any header whose name contains `auth`.
- Under client enforcement, only the null device of the shell counts as empty input or discarded output: `/dev/null` in a POSIX shell, `nul` in cmd, `$null` and `nul` in PowerShell. `sqlite3 a.db < nul` on Linux or macOS read commands from a file named `nul` in the workspace without asking.
- `task --rollback-on-fail` removes only files the task created. A file that only an uncommitted `.gitignore` edit ignores, or that was staged with `git add -f`, is no longer deleted. Every path that is not as it was before the task, or could not be checked, is listed in the new `rollback.unrestored`, with `rollback.ok` false, instead of a successful rollback.
- Git has no copy of the files it ignores: one that the task deleted or changed is listed in `rollback.unrestored`, and one that it added inside an ignored directory stays unlisted. They are compared by size and modification time, inside an ignored directory such as `node_modules/` up to 50000 files per directory and 200000 in all; a larger directory is listed as not checked.
- The rollback also covers a tracked directory the task replaced with a link, local edits hidden by `--assume-unchanged` or `--skip-worktree`, sparse checkouts, exact bytes under `core.autocrlf`, and names changed only by case. It lists a submodule or embedded repository that is gone or at another commit, without looking at edits inside it, and never writes through a link the task created.
- `task --rollback-on-fail` refuses a work tree with an open merge, cherry-pick, revert or rebase, whose state a rollback would lose.
- `task` and `fanout` keep the Git LFS filter when it is configured in git's system config, as Git for Windows does. LFS files are no longer listed as modified, rolled back to pointer text or committed as plain blobs. Only the values `git lfs install` writes are taken over, and a changed `.lfsconfig` now counts as a changed git configuration.
- A `--verify` command returns when it exits, and `--verify-timeout` ends it, also when a background process it started keeps the output open.
- `task` without `--rollback-on-fail` starts during an unfinished merge or beside an embedded repository without a commit, with a warning and without a diff.
- `migrate --uninstall` removes only the MCP servers migration wrote and keeps servers added by hand, also between two migrations. It backs up every file it removes and keeps the signed manifest, so `--restore` works for every listed backup after an uninstall. It also removes a natively imported plugin that was imported more than once and an `AGENTS.md` that a later migration extended.
- A migration dry-run lists destinations that apply would refuse, such as a path behind a symlink or junction, in `refused_destinations`. It prints no apply command for such a plan, and an apply writes nothing. A home directory under git, or a repository whose `.agents` is a link, is skipped with a warning.
- `migrate --use-native-import` installs each plugin where the dry-run said. It stops before any change when AGY's output matches no single planned plugin, and it never writes or deletes through a link.
- `migrate --sync` changes nothing after a migration limited with `--only`, and removes nothing while a Claude Code file that names the sources cannot be read. It updates workspace MCP servers that migration wrote and nobody edited.
- `migrate --only` covers every category, and its review items leave out groups that were not selected.
- An agent whose listed tools have no AGY equivalent is skipped with a warning instead of getting AGY's default tools.
- A private MCP server (local scope, or a git-ignored `.mcp.json`) is written to a repository only when git ignores `.agents/mcp_config.json`, whatever its definition holds. Otherwise it is listed in `you_check` as `mcp_private_server`.
- MCP servers in an `.agents/mcp_config.json` that an earlier version created are recorded by the next migration that writes to the file. `migrate --uninstall` names the servers that no record covers, and leaves a file that several migrations wrote to before servers were recorded instead of deleting or restoring it with the servers added by hand.
- Migrated deny and ask rules that AGY may not enforce are listed under `you_check` and marked in `MIGRATION_NOTES.md`.
- Migration reads YAML block scalars, multi-line values and quoted keys in frontmatter. A `paths` or `tools` list that starts or continues on a later line no longer turns a scoped rule into one that is always on, or loses tool names.
- Migration keeps the execute bits of copied scripts and never adds a reference to a `CLAUDE.md` that is the same file as `AGENTS.md`.

## 0.1.5

### Fixed

- A run that AGY completed after refusing one of its actions (a `SUCCESS` result with output, child exit `0` or a salvaged result) is reported as `SUCCESS` with exit `0` instead of `PERMISSION_DENIED`. The envelope keeps `denied_actions` and adds a warning with the number of refused actions. Exit `15` now means the run did not complete because of a refusal.

## 0.1.4

- Combine split usage counters before retrying, retain incomplete reservations and share normalization with the session pane.
- Group similar findings without asserting agreement. Preserve real a/ and b/ paths and require positive exit evidence for cleanup.

- Refresh the AGY 1.5.31 compatibility baseline, first-review demo and cancellation walkthrough.

- Inspect a run by ID, find interrupted work and set personal review defaults.
- Reduce migration checkpoint serialization and separate run state transitions from engine calls.

- Load the batch cleanup handler directly on session end and allow up to five seconds for identity checks and termination, subject to the host deadline.
- Keep missing usage distinct from zero, propagate incomplete shared budgets and label estimated costs.
- Preserve late child PIDs, require confirmation before reporting cancellation, and retain partial migration details on final save failures.
- Match reviews by subject as well as location, and normalize token aliases in run history.
- Keep cumulative native usage when a follow-up replaces a run or old details leave the pane.
- Add session usage coverage, content-free status JSON and exact-directory presets in user configuration.

## 0.1.3

### Fixed

- Diff prompts exclude private files in committed, staged, working-tree and untracked changes. Direct diff prompts also redact recognizable secrets in otherwise reviewable files.
- Read-only reviewers use the stream transport even when ACP is the configured default. Review output lists skipped files and reports `NO_REVIEWABLE_CHANGES` (exit 2) when every change was skipped. A clean comparison still returns `NO_CHANGES` (exit 0).
- Fanout includes commits workers made on their assigned branches. If Git cannot finalize a task, fanout reports the failure and preserves the worktree for recovery.
- Task and fanout forward interactive permission requests and their resolutions. Concurrent fanout workers can share an answer directory, and answer tokens stay out of result JSON.
- Task dry runs avoid writing Git snapshot objects. Changed-file reporting handles both path fields of a Git rename or copy.
- Partial migrations in human-readable mode list completed changes, the available backup and a status command for the same configuration.

### Changed

- The Quick Start walks through installation, a zero-quota environment check and a first read-only review in four steps.

## 0.1.2

### Fixed

- Denied actions are rendered from the string or object form AGY reports, so the envelope and the Details view name the tool instead of `[object Object]`.
- A read-only reviewer continues from the context it already has when a tool is denied and reports what it could not inspect, instead of discarding the review.
- A result that reports a denied action starts a bounded exit timer, so a process that stays alive after the result no longer waits for the stall or wall timeout.
- The read-only denial guidance suggests narrowing the request, retrying without tools, or adding `--allow-url` for a URL fetch, and says not to drop `--read-only` for the same action.
- The read-only allow-rule warning states that applying deny and ask rules only is the intended behavior, and the file-pattern warning names the residual risk, `--enforce client`, and reviewing new files after the run.

## 0.1.1

### Changed

- Permission sync expands a deny or ask file rule written as a pattern (`Read(//**/*.pem)`), which AGY cannot match, into literal `read_file`/`write_file` targets for the matching files and directories that exist when the run starts in `--cwd` and the `--add-dir` directories, and for a pattern whose wildcards are all in its last segment (`Read(~/.ssh/id_*)`) in the one directory it names. Only names are read, the walk is bounded and never enters linked directories, and files created during the run stay uncovered. `provenance.claude_permissions_synced.unenforced` lists these rules with the targets each added, and rules that could not be translated, with the reason.
- One warning per run counts the pattern rules, in place of a warning per rule; rules that could not be translated are named one by one up to three and counted beyond that.
- The Mod no longer hooks `classic.SubagentStart`. AGY subagents are tracked from `agent.spawn`, and a run without a working directory uses the session's. Where an organization manages Claude Code, the plugin details no longer warn that its `SubagentStart` hook does not run.

### Fixed

- ACP runs, client enforcement included, started AGY in an empty temporary directory and named the workspace only in `session/new`. AGY resolves a relative path in a file tool call against its own working directory, so a write to `hello.txt` landed in that directory and was lost, or under client enforcement stopped the run with exit `15` as a write outside the workspace. AGY now starts in the workspace, as it does for stream-json runs.
- A deny or ask command rule whose quote is never closed (`Bash(*vault "export*)`) was skipped by permission sync and migration and matched almost nothing under client enforcement. Claude Code matches rules against the command text, where that quote is an ordinary character, so the rule now matches the command text with the quote and the arguments without it, in the AGY translation and under client enforcement. An allow rule with such a quote is still refused.
- Migration and `--sync` no longer copy Python bytecode caches (`__pycache__/`, `*.pyc`, `*.pyo`) out of skills and plugins, and a rebuilt cache is no longer a change to sync.

## 0.1.0

### Added

- `task` delegates one change with a bounded context bundle (the task, project rules, selected files, a summary and the diff), runs `--verify` commands without a shell after each attempt, retries through `--resume` with the failing output, and can roll back with `--rollback-on-fail`. It reports attempts, verification, changed files, a diff stat and a `review_request` block for Claude to check the result.
- `fanout --tasks <file>` runs independent tasks in parallel git worktrees, commits each to `agy/fanout/<run-id>/<task-id>` and never merges; `--merge-plan` reports a merge order and conflicts from `git merge-tree`. Each task runs in the worktree's copy of the `--cwd` subdirectory, also when `--cwd` is reached through a link or another name for the same directory (macOS's `/var` for `/private/var`, a Windows 8.3 short name). A cache directory inside the repository, directly or through a link, is refused.
- `review --diff <base> --reviewers <list>` runs read-only reviews of one bounded diff by several AGY models against a findings schema and reports where they agree and disagree. A review with at least one answer succeeds (`PARTIAL` when another reviewer failed).
- `route --task <text>` classifies a task and picks a model family from `scripts/lib/orchestrate/models.json` and the cached quota; `task` and `fanout` accept `--route auto`. A family's cost tier follows its list price for a million input plus a million output tokens: hydrogen 9, sonnet 12, neon 18, carbon and opus 24 US dollars, ranked hydrogen, sonnet, neon, then carbon and opus.
- The orchestration subcommands run git with the repository's hooks, fsmonitor, textconv and external diff drivers off, and refuse to diff or roll back a tree whose git configuration, included config files, attributes, hooks or worktree pointer changed during the run.
- `scripts/context-mcp.mjs` serves project rules, the diff, files, literal text search and the task context as a read-only stdio MCP server; `task --context-mcp` attaches it to an ACP session under a per-run name. The task context is served only from the `task-context.json` that `task` wrote into its own temporary directory and only while it keeps the SHA-256 recorded then. In Auto mode the run answers AGY's permission prompts for the server's read-only tools and rejects every other client prompt; under `--enforce client` the server's file reads are judged by the Read rules.
- Run budgets: `run --max-tokens <N>` and `--max-cost <usd>` stop the process tree once the usage AGY reports passes the limit and exit `18` (`BUDGET_EXCEEDED`) with a resume hint. Input, output and thinking tokens count. The cost is estimated from the API list prices in `models.json` (Gemini 4 Hydrogen, Carbon and Neon from the Gemini API paid Standard tier, Claude Sonnet 5.5 and Opus 5.5 from the Claude API standard prices, read on 2026-12-07); every price names its source in `price_source`, `budget.price` records `basis: "api_list_price"` and a note that a signed-in account is not charged this way, and a model without a price, such as AGY's orchestrators, refuses a cost budget. AGY over stream-json reports usage while the turn runs; ACP runs, client enforcement included, refuse token and cost budgets. The envelope and `AGY_PROGRESS` carry `budget: {limits, used, exceeded}`.
- `--min-quota <percent>` refuses to start (exit `18`) below the cached quota of the model's group, and whenever that quota is unknown; without a model it checks every quota group the default model could use. `--require-quota` is accepted for compatibility and is a usage error without a quota minimum. `quota` writes the cache that `route` and `--min-quota` read.
- The options `max_tokens`, `max_cost` and `min_quota` set budget defaults that flags and project settings can tighten but not loosen, and the Mod forwards them to each run. `task`, `fanout` and `review` take `--budget-tokens` and `--budget-cost` for all their child runs: each child starts with a share of what is left, no further attempt, task or reviewer starts once it is spent, and a child whose usage cannot be read (killed or crashed) counts as having spent its whole share (`usage_incomplete`).
- `--enforce client` (`userConfig.enforcement: "client"`) runs ACP in AGY's `default` mode and decides every command and read AGY asks about with the Claude Code permission rules, answering `allow_once` or `reject_once`. A request no rule decides is asked in Claude Code's approval dialog through an answer file (`--answer-dir`, `--answer-timeout`, default 120 seconds): `<answer-dir>/<id>.answer` must hold one of two random tokens the wrapper sends only on its stderr, is read once and removed, and anything else, no answer or a timeout is a deny. Path rules apply to a requested path and to its real location alike: relative, `~/` and settings-relative rules are anchored at the working, home and settings directories as given and at their real locations, so a workspace reached through a link, macOS's `/var` or a Windows 8.3 short name is judged by the same rules. AGY does not ask before file writes, so each reported write is checked by where it really lands through links, and reported once per file: one a rule refuses, an unmatched write outside the workspace or to agent and editor configuration (`.git`, `.claude`, `.vscode`, `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, ...) and a write that names no path stop the run, are restored from a copy of the workspace taken before the run, and exit `15` with `policy_violations`; a write that cannot be restored is reported with `reverted: false`. Unasked reads and fetches a deny or ask rule covers stop the run too. Client mode launches `agy acp --sandbox` and fails closed with exit `17` where AGY's terminal sandbox is unavailable unless `--allow-unsandboxed` is passed; a command that asks to bypass the sandbox is always asked of the person. Approval questions list every path and show control, format and blank-rendering characters as escapes; a command too long to show is refused, an unreadable Claude settings file stops the run before it starts, and the answer directory must be owner-only. A configured `enforcement: "client"` cannot be lowered by a flag, including one passed through `task`, `fanout` or `review` after `--`, or by `CLAUDE_PLUGIN_OPTION_ENFORCEMENT`, except with `--enforce agy` on a read-only run.
- `--auto-route settings` (`userConfig.auto_route`) requests stream-json Auto through `"agentMode": "auto"` in the generated `--settings` instead of `--mode auto`, which avoids the false fallback warning of upstream issue #1787. Fallback warnings still stop the run, and the envelope records `provenance.auto_route` and `auto_mode_proof: "unverified"`.
- `run --contain bwrap` (`userConfig.containment`) runs the whole CLI process under bubblewrap on Linux and WSL2 hosts, for both transports, under client enforcement and for the `--verify` commands of a contained `task`. The workspace and `--add-dir` directories stay writable, the rest of the filesystem is read-only, `/tmp`, `/run`, `/mnt`, `/home` and the home directory are hidden apart from AGY's state directory, whose configuration files and directories are read-only even before they exist, the environment is reduced to an allowlist, and the network stays available. A protected configuration file the run created is moved aside afterwards with an `.agy-quarantined-<time>-<random>` suffix and listed in `quarantined_config_files`; a CLI binary inside the state directory has its top-level directory there mounted read-only; the repository's hooks directories, git configuration and attributes, and those of its submodules, are read-only inside the sandbox. A symbolic link inside a writable directory that leads to something the sandbox protects refuses the run with exit `17` and a remedy. The state directory must resolve inside the home directory and off credential locations, workspaces that would re-expose hidden or protected paths are refused, and `bwrap` is taken only from root-owned system directories after a namespace test; Windows, macOS, WSL1 and hosts without bubblewrap or user namespaces exit `17` with status `CONTAINMENT_UNAVAILABLE`. Kills and the cancel file reach every process in the sandbox, `kill-pid` accepts a recorded `bwrap` child only with its start time, and the envelope records `provenance.containment`. Project settings cannot set containment, and neither `--contain off` nor `CLAUDE_PLUGIN_OPTION_CONTAINMENT=off` lowers it. Docker containment is not offered.
- The `run` envelope's `changed_files` carries `diff`: what the run changed in the files it touched, against the commit checked out before it, redacted and cut to whole hunks of at most 20 files and about 6000 characters (`diff_truncated`). Files a policy refused are left out (`diff_files_omitted`) and never passed to git, changed paths go to git as literal pathspecs, and no diff is taken for isolated runs, with `--no-git-diff`, or when the run changed git configuration or attributes.
- `stats` and `/agy-stats` summarize the run journal: counts by status, exit code, model, mode and transport, median, p95 and longest duration, token usage and policy denials where the journal records them, and the latest failures. `--since <N>m|h|d|w` or an ISO date limits the window, `--cwd` the workspace and `--failures N` the failure list. The journal is read from its end, at most 4 MiB and 5000 entries, and holds no prompt or response text.
- The `AGY run` pane has buttons for each run. Cancel writes the run's cancel file, so the wrapper ends it as `CANCELED` with its envelope and journal entry; a second press, Force stop, ends the process tree through `kill-pids --trusted` with the recorded start time. Resume puts a line in the prompt box that continues the run's conversation with the same subagent. Details shows one run: model, mode and transport, token usage and budget, every recorded step, policy decisions and violations, denied actions, warnings, changed files and the run's diff. Narrow panes stack the buttons; a desktop widget shows run headers only.
- `/agy-pane off` closes the `AGY run` pane and keeps later runs in the session from reopening it; `/agy-pane` opens it again.
- An `AGY resume: <conversation id>` line at the start of an Agent task resumes that AGY conversation; a value that is not a conversation id is refused before agy starts.
- `doctor` reports a `capabilities` record (the version, every flag the help lists, the safety-relevant flags and what each run mode would lack) and `containment` (whether bubblewrap can start for `--contain bwrap` on this host). It warns when the build has no `agy acp --sandbox`, which client enforcement launches, or when a configured `containment: "bwrap"` cannot start. `/agy-doctor` lists the configured enforcement, Auto route, containment and budget options.
- `scripts/canary.mjs` probes agy with version and help commands only, compares the result with the committed baseline (`scripts/lib/compat/baseline.json`) and reports version changes, flags that appeared or disappeared, and run-mode requirements a build lost; it exits `16` when a requirement the baseline met is gone. `--turns` adds one read-only AGY turn on `gemini-4-hydrogen-low`, `--update-baseline` records the installed build, and `--print-schedule` prints a `schtasks` or crontab line for a daily check without installing it.
- `docs/compatibility.md` lists the AGY version tested, its safety-relevant flags, the modes the wrapper supports on it and known upstream issues. `scripts/gen-compat.mjs` generates it from the baseline, and `scripts/check-docs.mjs` fails when the committed page differs.

### Changed

- Permission sync and migration translate Claude Code rules through one parsed-command policy engine (`scripts/lib/policy/`) that tokenizes POSIX shell, PowerShell and cmd lines, unwraps launchers such as `sudo`, `env` and `timeout 60`, and finds what a command really runs. An allow rule translates when its literal words name the program and what it runs, so `Bash(timeout 60 npm test:*)` and `Bash(python -m pytest:*)` translate (0.0.4 refused the second). Inline code is refused with the reason, such as `bash -c runs inline code` for `Bash(bash -c id)` and `node -e runs inline code` for `Bash(node -e x)`, which 0.0.4 translated. Client enforcement and `task --verify` use the same engine.
- Project settings can no longer set `default_agent`, `default_model` or `default_effort`, and can only shorten `timeout`, `stall_timeout` and `permission_answer_timeout`; a `stall_timeout` of `0` from a project is ignored. A configured `sync_claude_permissions` cannot be lowered by a flag, including one passed through `task`, `fanout` or `review` after `--`, or by `CLAUDE_PLUGIN_OPTION_SYNC_CLAUDE_PERMISSIONS`; `--sync-claude-permissions off` is accepted under client enforcement, which applies the rules itself.
- Permission sync keeps the drive letter in Windows file targets (`read_file(C:/Users/me/.ssh)`). AGY 1.5.25 did not match drive-less targets against Windows paths, so synced Windows file deny and ask rules had no effect. A deny or ask file rule that compiles only to wildcard patterns, which AGY does not match, is reported as possibly unenforced.
- A generated `--settings` value over 8000 characters is passed to AGY as an owner-only temporary file, so a large synced rule set no longer fails the run with `spawn ENAMETOOLONG` on Windows.
- AGY's own version, help, `/config`, `models`, quota, `agents` and `conversations` commands run from a new empty directory instead of the caller's, so a repository's AGY configuration cannot load into them.
- An AGY binary the dynamic loader cannot start (`error while loading shared libraries`, `dyld: Library not loaded`) exits `13` with a message that names the variables the wrapper drops (`LD_*`, `DYLD_*`, ...) and says the CLI must find its libraries without them. The variables are still never passed through.
- An error `run` prints to a terminal's stderr writes line breaks and other control characters as escapes, so a message that quotes an argument cannot start an `AGY_PROGRESS:` line the run pane reads as an event.

### Security

- `--prompt-file` refuses credential stores and private files (`.ssh/`, `.env`, `.credentials.json`, `auth.json`, `gh` hosts and the like), judged where the path leads through links; `task --summary-file` and a fanout task's `prompt_file` follow the same rules.
- Every `run` that is not isolated records the repository's git configuration (with the files it includes, recursively), hooks directories (`.git/hooks`, a linked worktree's common hooks and a configured `core.hooksPath`), attributes files and `.git` pointer before the agent starts, and calls git afterwards only with hooks, fsmonitor, external diff and textconv off. When the run changed any of them, changed files are not collected (`changed_files.skipped` and `git_config_changed`) and the wrapper warns. A filter planted in `.git/config` and `.gitattributes` could otherwise run on the host from the post-run `git status`.
- Post-run git never enters a submodule. `git status` recursed into initialized submodules under the submodule's own config and attributes, so a clean filter written to `.git/modules/<name>/config` ran on the host. Status and diff pass `--ignore-submodules=all` with submodule recursion off, snapshots record a submodule by the commit checked out in it, and the repository guard also records each submodule's config, `config.worktree`, `info/attributes`, `.git` pointer and `.gitattributes` files. Changes inside a submodule are no longer listed in `changed_files`.
- `--resume-last` refuses a journaled conversation id that is not a plain id (`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`), and the journal records such ids as `null`, so an edited journal cannot put a flag on agy's command line.

### Migration

- `migrate --sync` updates an applied migration with only what changed in Claude Code since then, planned with the flags the manifest records for each apply. New sources are added and changed ones update destinations still as migration wrote them; a destination edited after migration is kept and reported under `you_check`, and `--take-source <path>` replaces it after a backup. Unchanged files whose source is gone are removed after a backup, deleted destinations are not recreated unless their source changed, and registry entries, permission rules and `AGENTS.md` lines the user removed are not added again. The plan binds every write and the on-disk hash of each touched file, so `--sync --apply --plan-id <id>` refuses anything changed since the dry-run. Sync merges permissions only when `--apply-permissions` is on its command line, removes files only inside `plugins/claude-*` and a resolved repository's `.agents/plugins/claude-project`, refuses a manifest with conflicting duplicate or hashless records, and shows the current, recorded and new hash of every overwrite.
- The migration manifest is signed. Each write records an HMAC-SHA256 over its canonical JSON, keyed by 32 random bytes in an owner-only `manifest.key` outside `~/.gemini` (`%LOCALAPPDATA%\claude-agy\migrate\`, or `$XDG_STATE_HOME/claude-agy/migrate/` with `~/.local/state` as default), which the first apply creates; a key file that is a link, not a regular file, owned by another account, accessible to group or others, hard-linked or inside the AGY profile is refused with exit `1`. `--status`, `--sync`, `--uninstall` and `--restore` verify the MAC and report `manifest_integrity`. When it is missing or wrong, `--status` reports it, `--uninstall` and `--restore` warn, and `--sync` does not trust the recorded hashes: a destination that differs from the new conversion is a conflict that needs `--take-source`, and a file whose source is gone is kept. Records from an unverified manifest keep an `unverified` mark under the next MAC until an apply writes the file again or a sync finds it already holding the new conversion (`reverify_record`), and the sync, uninstall and restore `plan_id` binds the integrity status.
- `--restore` and the restore step of `--uninstall` copy a backup only when it matches the SHA-256 recorded for it in the signed manifest when it was taken; the plan binds that hash and apply checks it again before writing. A backup changed afterwards, one listed only in its own `backup-index.json`, one without a recorded hash and one listed by a manifest whose MAC does not verify are not restored: `--restore` skips them with the reason and the backup file to copy by hand, and `--uninstall` reports them in `manual_restores`. In 0.0.4, whatever a backup under `~/.gemini` held was copied into the destination.
- `--uninstall` and `--restore` treat the manifest and backup indexes as untrusted. A record without a hash is never removed or restored over, a backup must lie inside the backups directory, and every file they remove, rewrite or restore must be a migration destination (the AGY configuration, the AGY settings file, or a repository's `.agents/` or `AGENTS.md`) with no symlink or junction on the way. In 0.0.4 an edited manifest could make uninstall overwrite or delete files anywhere.
- Every migration apply refuses to write through a symlink or junction below the destination's root, including copied plugin files, and re-hashes each file it copies, stopping before it copies a source that changed after the plan was built.
- A standalone skill file that is already up to date is listed under `unchanged` in the migration plan, and `--uninstall` that keeps user-edited files leaves the manifest with `apply_state: "uninstalled"`.
- `migrate --help` lists `--human` and `-h`.

### Contributors

- `npm run typecheck` (checkJs with a pinned TypeScript), `npm run mutate` (dependency-free mutation testing on a temporary copy), `npm run contract` (the Mod against the engine API types) and `claude plugin test .` (`tests/plugin/*.test.ts`) join the offline checks.

### Upgrading from 0.0.4

- Migrations applied with 0.0.4 have an unsigned manifest. The first `--sync` reports every destination that differs from the new conversion as a conflict (`--take-source` resolves one) and re-signs the records of files that already hold it. Backups 0.0.4 took carry no signed hash, so `--uninstall` lists the files they would restore under `manual_restores` and `--restore` skips them, each naming the backup file to copy by hand.
- Project settings no longer choose `default_model`, `default_agent` or `default_effort`; set them in user settings or `CLAUDE_PLUGIN_OPTION_*`.
- `--contain bwrap` refuses a repository whose `.git/hooks` is a symbolic link (exit `17`); remove the link and point `git config core.hooksPath` at the hooks directory instead.

## 0.0.4

- A live `AGY run` pane opens on the first native subagent dispatch and lists up to three runs, active ones first, with each run's model, status, active tool and last 12 steps. It updates from the same progress stream that feeds the subagent badge. `/agy-pane` opens it on terminals narrower than the 144 columns Claude Code needs to place a pane on its own.
- The Windows MCP launcher starts each migrated server directly, so commands and arguments containing spaces, quotes, `%` or `&` reach the server unchanged. Only `.cmd` and `.bat` servers go through `cmd.exe`, with every argument escaped. Servers migrated with 0.0.3 need the migration run again to pick up the launcher.
- `--only mcp` migrates user-scoped MCP servers and their launcher, not only workspace servers.
- Allow rules that could reach a shell or script interpreter, such as `Bash(b*)`, `Bash(sudo bash:*)` or `Bash(node:*)`, and allow paths that climb above their base directory are refused by both permission sync and migration. The allowed argument characters exclude parentheses and braces, which PowerShell evaluates.
- A repository's `.claude/settings*.json` can no longer turn on permission sync, change the transport, turn off redaction or journaling, or supply allow rules to a run; its deny and ask rules still apply.
- ACP checks for a fallback, mode change or cancel just before it sends the task, and a late `init` never releases the task once a stop has begun. The exit-17 message says whether the task was sent.
- Process cleanup records each child's start time and skips a PID that now belongs to another process, and it no longer runs once the child has exited.
- `--json-schema` rejects `multipleOf`, `minProperties`, `maxProperties`, `dependencies`, `additionalItems` and the `content*` keywords instead of ignoring them.
- A busy or locked journal no longer truncates run history, and a stale journal lock is only removed by its owner.
- Model aliases ignore date suffixes such as `-05-06` when choosing the newest version.
- `--redact` also covers denied actions, warnings and the sign-in URL's query. `GOOGLE_APPLICATION_CREDENTIALS` and `GOOGLE_GENAI_USE_VERTEXAI` are removed from AGY's environment.

## 0.0.3

- Windows migrations wrap each stdio MCP server in a hidden launcher, so AGY no longer opens a console window when it starts the migrated servers. The launcher keeps stdin, stdout and stderr connected to the real server.
- Windows termination returns as soon as `taskkill /T /F` succeeds instead of walking process tables afterward, so a fail-closed stop stays prompt.

## 0.0.2

- Auto runs withhold the task until the stream's `init` event confirms the session started. A fallback warning or a non-`auto` init stops the tree before a prompt is sent; an explicit fallback warning or mode change after work has started also stops it. The exit-17 envelope reports `prompt_dispatched` and `actions_before_kill`. On Windows the root tree is terminated immediately before process discovery.
- A model that names its effort, such as `gemini-4-hydrogen-low`, overrides the configured default effort, including when a native agent prompt selects it; only an explicit `--effort` that contradicts the model is rejected.

## 0.0.1

First release of the `agy` plugin for Claude Code. It delegates work to the official Antigravity CLI using your signed-in account and quota. Requires Node.js 22 or later and has no npm runtime dependencies.

### Delegation and reviews

- Ask Claude to use `agy:general` for open-ended or multi-step work, `agy:reviewer` for a read-only review, `agy:researcher` for read-only web research, or `agy:worker` for implementation. Name an AGY model or family in the request. Each role appears as a native Claude subagent, reports progress, returns its result or provider error, and can resume the AGY conversation on follow-up.
- Use `/agy:delegate` or the CLI directly for read-only reviews, bounded Git diffs, stripped workspace copies, and schema-validated answers. Runs report the model, conversation ID, status, and detected file changes. Failed diff collection stops dispatch.
- The default stream transport supports read-only permissions. ACP supports Auto mode and rejects combinations whose permissions it cannot enforce. Auto stops when AGY reports a fallback to another mode.
- Configure default model, effort, transport, timeouts, redaction, journaling, and permission translation. Set an optional native AGY turn budget per Claude session to limit retries and follow-ups. Settings that bypass permission checks are rejected.

### Diagnostics and recovery

- Check setup, model availability, quota by model group, agents, conversations, and recent runs. `/agy-doctor --support` produces shareable diagnostics. Instant commands also expose active Mod runs separately from the persistent run journal.
- Command output uses ASCII separators, so run listings and doctor summaries stay readable on Windows consoles with legacy code pages.
- Runs support cancellation, stall timeouts, bounded output, and explicit or last-conversation resume. Journal writes are serialized. Cleanup checks process identity before terminating a recorded PID. Repeated host steps reuse the original result. POSIX cleanup identifies the executable from `/proc` and waits for the termination window before reporting.
- The wrapper strips ambient API keys before starting AGY, validates workspace paths, and reports permission denials, authentication failures, exhausted quota, and unavailable models separately.

### Migration

- Use the user-invoked `/agy:migrate` skill to preview copying compatible Claude assets to Antigravity. Applying a plan requires its matching SHA-256 plan ID. Inspect migration status, preview a restore, or roll back using the recorded backups.
- Backups record POSIX modes and restore plans bind canonical destinations. A restore refuses a target whose recorded root or parent was replaced by a link, and an owner-only file stays owner-only after restore or uninstall.
- Scope a plan by asset category, project, and agent mode. The default layout uses documented AGY directories. Native plugin import and experimental JSON registries are explicit choices.
- Proposed hooks stay disabled. Repository-only allow rules stay review-only. Migration checks containment and content hashes, protects reserved plugin files, and tracks overwritten files for restoration. Review MCP environment values and headers before applying.
- Merged permission rules are written to the AGY settings file. ACP does not apply the session `--settings` policy; use stream-json when migrated deny or ask rules must block commands.

### Installation and verification

- Install through a Claude plugin marketplace or load a local checkout for one session. The plugin includes typed configuration, a diagnostic CLI, issue forms, support and security policies, and offline structural, documentation, and syntax checks.
- The offline CI matrix targets Windows, macOS, and Linux on Node 22 and 24. The opt-in live suite exercises an authenticated AGY installation. See the [live coverage and recording](demos/live-review.md) for workflows actually observed.
