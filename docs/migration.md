# Migrating Claude Code Config to Antigravity (`agy`)

`scripts/migrate.mjs` (and `/agy:migrate` inside Claude Code) is a deterministic, dry-run-first, reversible migrator from Claude Code assets to Antigravity (`agy`). Every mutating operation requires two steps: preview a plan and inspect its 8-hex `plan_id`, then re-run with `--apply --plan-id <8-hex-id>`.

```bash
# Inspect current manifest and available backups (read-only)
node ./scripts/migrate.mjs --status

# Turn 1: dry-run plan (--project implies --include-repos; --agents-mode implies --include-agents)
node ./scripts/migrate.mjs --project "$PWD" --agents-mode convert --only skills,rules,agents

# Turn 2: apply after reviewing planned_changes, compatibility_warnings, and plan_id
node ./scripts/migrate.mjs --apply --plan-id <8-hex-id> --project "$PWD" --agents-mode convert --only skills,rules,agents
```

TTY output defaults to human-readable (`--json` forces JSON); non-TTY defaults to JSON (`--human` forces human-readable).

See [skills/migrate/references/mappings.md](../skills/migrate/references/mappings.md) for the full 12-category asset mapping table and permission translator details.

## Layout and scoping

- **Copy-based plugins:** Skills and converted agents are copied into documented AGY directories (`~/.gemini/config/plugins/claude-user/skills/`, `plugins/claude-<slug>/skills/`, and `claude-user/agents/`). Legacy `--experimental-json-registry`, `--link-mode`, and `--agents-mode link` flags are rejected (exit `1`); older manifests that recorded them remain readable for `--status`, `--sync`, and `--uninstall`.
- **Instruction pointers:** Rules, `CLAUDE.md`, and `AGENTS.md` always use `@[...]` pointers (no symlinks or junctions are created).
- **Repositories (`--include-repos`, `--project <dir>`):** Project skills copy into `<repo>/.agents/plugins/claude-project/skills/`, nested `CLAUDE.md` files become glob-scoped rules, `CLAUDE.local.md` is wired only when its target is gitignored, project hooks are proposed disabled in `claude-project/hooks.proposed.json`, and project/local plugins map into `<repo>/.agents/plugins/claude-<slug>/` only when that repository is selected.
- **Native import (`--use-native-import`):** Opts into staging plugins through `agy plugin import claude`.
- **Native discovery dedup:** Standalone and project skills/agents already natively discovered by AGY (`~/.agents/skills/`, `~/.gemini/config/skills/`, `~/.gemini/antigravity/skills/`, non-migrated plugins, `<repo>/.agents/skills/`, and matching agent roots) are skipped so items do not appear twice.
- **Plugin agents:** Convert with their plugin, mapping `skills:` to AGY `skills:` and recording explicit `agent_decisions` (exposed as `known_gaps.agents` on `--sync --check`) for dropped tools, fields, and unrecognized models.
- **Project registration (`--register-project <dir>`):** Adds a repository root to the recorded projects on a normal migration (also including verified previously recorded projects without marking the manifest mixed). Refused with `--sync`.

## Hooks and the hook bridge

Hooks are generated in AGY's named-hook shape (`hooks.proposed.json`, flat handlers for non-tool events) and **always stay `"enabled": false`** during migration. Events with no AGY equivalent are written to `hooks.unmapped.proposed.json`.

- **Shared bridge:** User-scoped migrated plugins share `claude-user/hook-bridge.mjs` and repository-scoped plugins share `claude-project/hook-bridge.mjs`, paired with a per-plugin `hook-bridge.json` command map.
- **Translation:** `hook-bridge.mjs` translates AGY payloads and decisions with `shell: false`, a scrubbed environment, and a bounded timeout. It maps `call_mcp_tool` to `mcp__<server>__<tool>` (with `server_prefix_map` normalization for plugin-prefixed server names), gates `PreToolUse` / `PostToolUse` execution using the original Claude `matcher`, returns no decision for `allow` (leaving AGY `ask`/`deny` rules in effect), and denies on unmapped tools, bridge errors, timeouts, or invalid JSON. AGY still fails open if Node or the bridge never starts.
- **Guarded MCP allow rules:** MCP `allow` rules are refused dynamically whenever a Claude `PreToolUse` hook matcher covers the server (or a migrated plugin alias).

## Keeping in sync (`--sync`)

After a migration is applied, `--sync` plans only what changed in Claude Code since the last apply using the flags recorded in the manifest:

```bash
node ./scripts/migrate.mjs --sync --check              # read-only: exit 0 in sync, 2 drift/conflict, 1 error
node ./scripts/migrate.mjs --sync                      # dry-run
node ./scripts/migrate.mjs --sync --apply --plan-id <id>
```

- **Edits preserved:** Destinations edited after migration are never overwritten unless explicitly named with `--take-source <path>` (backed up first).
- **Asset-group selection:** Choose groups with `--sync-preset all|no-plugins|no-mcp|no-mcp-plugins`, `--sync-only <groups>`, or `--sync-exclude <groups>`. The selection persists in the manifest; excluded groups are left untouched.
- **Permissions on sync:** `--apply-permissions <off|deny-ask|all>` is never replayed from the manifest; pass it explicitly with `--sync` when merging permissions. The manifest records the mode actually applied so `MIGRATION_NOTES.md` stays in sync.
- **Pruning:** Unchanged files, workspace MCP servers, registry entries, and `AGENTS.md` reference lines whose Claude source is gone are pruned only when the manifest MAC verifies and every Claude source parsed (unreadable sources skip all pruning with a `you_check` warning). Stale merged permission rules are reported by default; `--prune-allow-permissions` removes stale allow rules only, and `--prune-all-permissions` also removes stale deny/ask rules after a widening warning and `--plan-id` confirmation.
- **Manifest integrity:** Every manifest write is HMAC-SHA256 signed with an owner-only key stored outside `~/.gemini` (`%LOCALAPPDATA%\claude-agy\migrate\manifest.key` on Windows, `${XDG_STATE_HOME:-~/.local/state}/claude-agy/migrate/manifest.key` elsewhere). If the MAC fails to verify, `--sync` treats every differing destination as a conflict needing `--take-source`, prunes nothing, and reports `manifest_integrity: "unverified"`.

## Assisted drafting (`--assist`) and proposal promotion

`--assist` is dry-run only (refused with `--apply`, `--sync`, `--status`, `--uninstall`, or `--restore`):

1. Run a dry-run with `--assist` to write deterministic gaps (`gaps.json`) and a drafting prompt under `<state-dir>/proposals/<plan-id>/`.
2. Write drafts under `proposed/` (`permissions.json`, `hooks.proposed.json`, `hook-bridge.json`), keeping every hook `"enabled": false`.
3. Re-run with `--assist` to validate permissions through the policy translator and hook drafts through the schema and repository bridge preflight without executing drafted commands (a drafted `proposed/hook-bridge.mjs` is refused).
4. Optionally, after human review, run `--assist --run-fixtures` to execute each bridged entry once with mock stdin in a temporary minimal-environment fixture using `--strict-fixture` (exits nonzero on bridge failures for every event while a legitimate Claude block stays exit `0`).
5. Run `--promote-proposal <plan-id>` (dry-run first, then `--apply --plan-id <id>`) to stage a validated hook proposal into its `claude-*` plugin directory while keeping hooks disabled.

## Guided hook activation (`--enable-hooks`)

Once you have reviewed `hooks.proposed.json` (and `hook-bridge.json`) or `permissions-hooks.proposed.json` (and `permission-guard.json`) in a `claude-*` plugin directory, activate specific entries with backup and rollback support:

```bash
node ./scripts/migrate.mjs --enable-hooks <id[,id...]|all> [--plugin <claude-slug>] [--smoke-test]
node ./scripts/migrate.mjs --enable-hooks <id[,id...]|all> [--plugin <claude-slug>] [--smoke-test] --apply --plan-id <id>
```

Runs static validation (and optional mock-stdin smoke tests with `--smoke-test`), refuses unbridged or failing entries, backs up an existing `hooks.json`, preserves unrelated hook definitions, and merges only the selected IDs with `"enabled": true`.

## Synced Desktop + CLI permission guard

Because Antigravity Desktop and Antigravity CLI store UI permissions separately (and AGY only documents `~/.gemini/antigravity-cli/settings.json` on disk), migrating Claude `deny` and `ask` rules also stages `permission-guard.mjs`, `permission-guard.json`, and disabled `permissions-hooks.proposed.json` inside `claude-user/`:

```bash
node ./scripts/migrate.mjs --enable-hooks claude-user-permissions --smoke-test
node ./scripts/migrate.mjs --enable-hooks claude-user-permissions --smoke-test --apply --plan-id <id>
```

Once enabled, `claude-user-permissions` enforces Claude `deny` and `ask` rules (including wildcard file globs and Windows UNC/WSL paths) in both Antigravity Desktop and Antigravity CLI, and future `--sync --apply` runs update `permission-guard.json` automatically without re-enabling the hook. It never returns `allow` or `auto_approve`, never writes undocumented Desktop storage, and AGY fails open if `node` cannot start.

## Repairing legacy manifests (`--repair-manifest`)

If an older manifest carries `unverified` file records from pre-MAC versions or stale duplicate files:

```bash
node ./scripts/migrate.mjs --repair-manifest [--prune-stale]
node ./scripts/migrate.mjs --repair-manifest [--prune-stale] --apply --plan-id <id>
```

Re-verifies unchanged records whose on-disk SHA-256 matches a fresh migration plan, forgets missing entries, and reports user-edited files for manual review. With `--prune-stale`, unmodified stale files inside migration-owned namespaces are backed up and removed while user-edited files remain intact.

## Desktop permissions guide

Alongside `MIGRATION_NOTES.md`, migration writes `DESKTOP_PERMISSIONS_GUIDE.md` inside `claude-user/` with desktop app steps (Settings > General > Global Permissions and Project overrides), a CLI `~/.gemini/antigravity-cli/settings.json` copy-paste JSON block, one-rule-per-line copy-paste lists, and a static `--sync` diff of translated rules (`+` additions). It never writes undocumented Antigravity desktop storage and never embeds live AGY settings, so editing AGY settings directly does not report drift.

## Rollback, restore, and verification

```bash
node ./scripts/migrate.mjs --restore <backup-id>
node ./scripts/migrate.mjs --uninstall
```

Both are dry-run by default and require `--apply --plan-id <id>`. Restore plans bind destination roots, modes, and both hashes and re-check them before writing; backups are copied back only when they match the SHA-256 recorded in a verified manifest. Rollback keeps `manifest.json` and backups so `--restore` remains available until you delete them manually.

`scripts/verify-parity.mjs` runs offline checks by default (`check-syntax`, `validate-manifest`, `check-docs`, full test suite, `typecheck`, `contract`). `--live` adds zero-quota `--sync --check`, `agy plugin list`/`validate`, and `agy mcp list` checks against a verified manifest, and `--turn` adds the opt-in single AGY turn for skill resolution plus the bridged hook allow/deny contract probe. Both `--live` and `--turn` refuse to run when `CI` is set.
