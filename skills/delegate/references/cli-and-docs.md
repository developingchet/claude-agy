# `agy.mjs` CLI Reference, Transports & 1st-Party Documentation

Detailed reference for `scripts/agy.mjs` and `hooks/register.mjs` used by the `delegate` skill.

## Global Flags & Discovery

```text
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy.mjs" [--help|-h] [--version|-v] [--json] [--pretty|--compact] <subcommand> ...
```

- `--help` / `-h`: Print root usage or subcommand-specific usage (`node agy.mjs <subcommand> --help`); combine with `--json` to emit structured JSON (`{ ok, status, exit_code, usage, ... }`).
- `--version` / `-v`: Print the plugin version from `.claude-plugin/plugin.json` (or `{ ok, status, exit_code, name, version }` with `--json`).
- `--pretty` / `--compact`: Control JSON indentation across normal and error envelopes (`doctor`, `models`, `quota`, `runs`, and `agents` default to pretty output on TTYs and compact output when piped; `run`, `conversations`, `kill-pid`, and `kill-pids` default to compact unless `--pretty` is passed).

## Subcommands & Complete Flag Reference

### `run`

```text
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy.mjs" run --prompt-file <path> [options]
```

| Flag | Default | Description & Guardrails |
| --- | --- | --- |
| `--prompt-file <path>` | Required from Claude | UTF-8 prompt file path (BOM-stripped, rejects NUL bytes, UNC/device paths, and Windows DOS device names). Preferred over `--stdin` or `--prompt`. |
| `--stdin` | `false` | Read prompt from stdin (mutually exclusive with `--prompt-file` and `--prompt`). |
| `--prompt <text>` | `null` | Direct short terminal prompt only. Do **not** use from Claude Code shells to avoid shell quoting/injection hazards. |
| `--provider <id>` | `agy` | `agy`, `codex`, `gemini`, `copilot` or `opencode` (see [Providers](#providers)). Honors `userConfig.default_provider`; project settings cannot set it. |
| `--cwd <dir>` | `process.cwd()` | Working directory for `agy` and git diff snapshot. Rejects filesystem root, home directory, home ancestors, symlinks/junctions to broad paths, and UNC/device paths. |
| `--add-dir <dir>` | `[]` | Repeatable extra directory passed to `agy --add-dir` (also forwarded at `agy acp` launch). Same path validation as `--cwd`. |
| `--read-only` | `false` | Runs `agy --mode plan` with restrictive `--settings` (`allowNonWorkspaceAccess: false`, `toolPermission: "request-review"`, write/command actions set to `ask`). First confirms `agy --help` lists `--settings` (cached probe) and fails `CLI_FLAG_ERROR` (`16`) if missing or unreadable. |
| `--allow-url` | `false` | Requires `--read-only`. Adds `read_url(*)` to the read-only allowlist for documentation/web research. |
| `--diff [base-ref]` | `false` | Implies `--read-only` and cannot be combined with `--isolated`. Collects bounded git diff (working tree or vs `base-ref`), escapes closing XML tags, records `provenance.diff_summary` (`{ included_untracked_count, skipped_count, truncated, bytes }`), and prepends `<repository_context><diff>...</diff></repository_context>` (uses a default review prompt if none is provided). |
| `--isolated` | `false` | Implies `--read-only`, rejects `--add-dir` and `--diff`, and ignores project `.claude/settings*.json`. Copies the workspace into a temporary snapshot stripped of `.git`, `.claude`, `.gemini`, `.agents`, `.agent`, `_agents`, `_agent`, `.cursor`, `.antigravity`, `.windsurf`, `.github/copilot-instructions.md`, `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md`, `CLAUDE.local.md`, `GEMINI.md`, `ANTIGRAVITY.md`, `.cursorrules`, `.windsurfrules`, and `.clinerules`, then deletes the snapshot on exit. |
| `--model <name>` | `null` | Model slug, display name, or family alias. A family such as `neon` uses the 24h catalog cache or queries `agy models` on a cold cache. Explicit versioned models retain their requested identity. |
| `--effort <level>` | `null` | Reasoning effort: `low`, `medium`, `high`, `xhigh`, or `max`. Fails `USAGE_ERROR` (`1`) if conflicting with an effort embedded in `--model`. |
| `--agent <name>` | `null` | Optional native AGY agent name (from `agy agents`), forwarded as `--agent <name>` on `stream-json` or `acp` launch (honors `userConfig.default_agent`). |
| `--sync-claude-permissions <off\|deny-ask\|all>` | `off` | Translated subset of Claude Code's effective permissions (user, project, local, and managed settings) into AGY's session-only `--settings`. `deny-ask` merges `deny` + `ask` only; `all` also merges `allow` rules and never widens `--read-only`. Rules are parsed and compiled by the same policy engine as migration ([mappings](../../migrate/references/mappings.md#claude---agy-permission-translator)): an allow rule translates only when its literal words name the program and what it runs (`Bash(timeout 60 npm test:*)`, `Bash(python -m pytest:*)`); a wildcard in the program name, a wildcard that reaches what runs (`Bash(node:*)`), inline code (`bash -c`, `node -e`), broad paths (`Edit(*)`, `Read(~/**)`) and `WebFetch` allows (AGY `read_url` also matches subdomains) are refused with a warning naming the reason. Deny and ask rules compile to forms that match at least what Claude Code matches; one AGY cannot express (`Read(!x)`) is reported as a warning. Relative paths resolve against `--cwd`, `~/` against the home directory, `/path` against the settings source (the working directory for project settings, the settings file's directory otherwise), and `//path` is absolute. Windows targets keep their drive letter (`C:/...`): AGY 1.5.25 matched `read_file(C:/dir)` and not `read_file(/dir)` against a file under `C:\dir`, though its permissions page says drive letters are stripped. AGY matches file rules as literal paths or directories, not wildcard patterns, so a deny or ask rule that compiles only to patterns (`Read(//**/*.pem)`) is kept and reported with a warning that it may not be enforced; use `--enforce client` for those. A generated `--settings` value over 8000 characters is passed as the path of an owner-only temporary file, which `agy --settings` accepts, and the file is removed after the run. Recorded in `provenance.claude_permissions_synced`. |
| `--resume <id>` / `--conversation <id>` | `null` | Wrapper aliases for resuming a prior `conversation_id`; forwarded to AGY as `--conversation <id>` (or `session/resume` in ACP). Acquires a local per-conversation lock to block concurrent writes. |
| `--resume-last` | `false` | Looks up the most recent journaled `conversation_id` for `--cwd` and the same provider (mutually exclusive with `--resume`). |
| `--json-schema <json-or-file>` | `null` | Inline JSON or file path with root `"type": "object"`. Supports `type`, `const`, `enum`, string/number/array/object constraints, `properties`, `required`, `additionalProperties`, `items`, and `allOf`/`anyOf`/`oneOf`; unsupported constructs (`$ref`, `if`/`then`, `not`, `patternProperties`, `uniqueItems`, `multipleOf`, `minProperties`/`maxProperties`, `dependencies`, tuple `items`, ...) are rejected before dispatch. Validated locally against `structured_output` (under `--transport acp`, also extracts JSON from `response` text before validation; returns `SCHEMA_VALIDATION_FAILED` on mismatch; salvages valid `structured_output` when `agy` returns `ERROR` per `antigravity-cli#848`). |
| `--output-file <path>` | `null` | Atomically writes the formatted JSON envelope to disk when `ok` is true or output was produced. |
| `--progress <path>` | `null` | Atomically writes a bounded (<=8 KiB) JSON progress snapshot with 30s heartbeats, active tool calls, subagents, and step count. |
| `--stream-progress` | `false` | Emits structured `AGY_PROGRESS: {...}` NDJSON lines on `stderr` (`child_pid`, `init`, `tool`, `subagent`, `heartbeat`, `done`, and under `--enforce client` `permission_request` and `permission_resolved`, which are written even without this flag) for real-time Mod/UI observability. |
| `--cancel-file <path>` | `null` | Cooperative abort sentinel file polled every 250ms; cancels the `agy` process tree cleanly and exits `130` (`CANCELED`). |
| `--digest-warn-chars <N>` | `12000` | Emits a warning in `envelope.warnings` if `response.length > N` (`0` disables). |
| `--redact` / `--no-redact` | `false` | Enables or disables redacting common secret patterns (private keys, AWS keys, GitHub tokens, Google/Anthropic/OpenAI API keys, Bearer tokens) from `response`, `structured_output`, `error`, `agy_error`, and `schema_errors` (`--no-redact` overrides `default_redact: true`). |
| `--nonce-fence` | `false` | Wraps `response` in a random-nonce delimiter block and populates `envelope.response_nonce` to help isolate untrusted output. |
| `--transport <stream-json\|acp>` | `stream-json` | Selects headless NDJSON streaming (`stream-json`) or Agent Client Protocol (`acp`) via `scripts/lib/acp.mjs`. `acp` is Auto-only and refuses `--read-only`, `--isolated`, `--diff`, and `--sync-claude-permissions`. |
| `--enforce <agy\|client>` | `agy` | `client` runs ACP in AGY's `default` mode and decides every permission request with the Claude Code rules (user and managed settings; project allow rules review-only, project deny/ask applied), answering `allow_once` or `reject_once`, never `allow_always`. Writes, which AGY does not ask about, are audited from the tool-call stream; a refused write kills the run, is reverted from a pre-run workspace copy when possible and exits `15` with `policy_violations`. An unmatched write inside the workspace is allowed; an unmatched write outside it is refused (`reverted: false`). A command that completes without a permission request also stops the run. Requires `--transport acp` (a configured `enforcement: client` selects ACP when `--transport` is omitted); refuses `--read-only`, `--isolated`, `--diff` and an explicit `--sync-claude-permissions` (a configured one is ignored with a warning). Launches `agy acp --sandbox`, so commands run in AGY's terminal sandbox; a missing sandbox exits `17` (see `--allow-unsandboxed`), and a `BypassSandbox` command request always goes to the person. The deliberate exception to Auto-only ACP. Honors `userConfig.enforcement`. |
| `--allow-unsandboxed` | `false` | Under `--enforce client`, runs commands unsandboxed with a warning where AGY's terminal sandbox is unavailable (Auto host checks fail, `agy --help` lacks `--sandbox`, or the session offers no `auto` mode) instead of exiting `17`. Command line only; ignored with a warning without client enforcement. |
| `--answer-dir <dir>` | `null` | Under `--enforce client`, where the person's answers arrive: a request no rule decides emits `AGY_PROGRESS: {"event":"permission_request","id","tool","command"\|"path"\|"url","sandbox_bypass"?,"reason","rule","timeout_ms"}` and waits for `<dir>/<id>.json` containing `{"decision":"allow"\|"deny"}`; `permission_resolved` reports the outcome. Validated like `--cancel-file` and created if missing. Without it, such requests are denied. The Mod passes a directory next to the cancel file and asks in Claude Code's dialog. Ignored without client enforcement. |
| `--answer-timeout <sec>` | `120` | How long a permission question waits before it is denied (`1..3600`). Honors `userConfig.permission_answer_timeout`. |
| `--contain <off\|bwrap>` | `off` | `bwrap` runs the whole CLI process under bubblewrap (Linux and WSL2 only): workspace and `--add-dir` directories read-write, the rest of the filesystem read-only, an empty tmpfs over `/tmp`, `/var/tmp`, `/run`, `/mnt`, `/media`, `/home`, `/root` and the home directory, the CLI's state directory mounted back read-write with its configuration read-only (missing configuration directories as empty read-only tmpfs; missing files reported in `created_config_files`), an allowlisted environment, network shared. Applies to both AGY transports, client enforcement, every `--provider` and the `--verify` commands of a contained `task`. Windows, macOS, WSL1, no root-owned `bwrap` in `/usr/bin`, `/bin`, `/usr/local/bin` or `/usr/sbin`, no unprivileged user namespaces, or a CLI state directory outside the home directory or on a credential location exit `17` (`CONTAINMENT_UNAVAILABLE`) before the CLI starts; a workspace or `--add-dir` that is `/`, the home directory, a hidden root, or overlaps state, configuration or credential paths exits `1`. `docker` is refused with exit `1`. Host git afterwards runs hardened and is skipped (`changed_files.skipped`, `git_config_changed`) when the run changed git configuration or attributes. Records `provenance.containment`. Honors `userConfig.containment`, which `--contain off` and `CLAUDE_PLUGIN_OPTION_CONTAINMENT=off` cannot lower and project settings cannot set; a caller controlling the environment can still select other user settings. |
| `--auto-route <flag\|settings>` | `flag` | How a stream-json Auto run requests Auto: `flag` passes `--mode auto`; `settings` omits it and puts `"agentMode": "auto"` in the wrapper-generated `--settings` (merged with any synced permissions), the upstream workaround for the false `--mode auto` fallback warning (issue #1787). Every fallback check still applies; `provenance.auto_route` names the route and `settings` adds `auto_mode_proof: "unverified"`. Ignored for ACP and read-only runs. Honors `userConfig.auto_route`. |
| `--timeout <duration>` | Unbounded | Finite turn timeout (`300`, `10m`, `1h`, max `86400s`), forwarded as `--print-timeout` plus an outer wall-clock grace timer. |
| `--stall-timeout <sec>` | `900` | Kills the process tree after `N` seconds of stdout/stderr silence (`0` disables, max `86400`). |
| `--no-git-diff` | `false` | Skips pre/post git status/fingerprint workspace verification. |
| `--journal` / `--no-journal` | `--journal` | Enables or disables writing the run entry to the local delegation journal (`--journal` overrides `default_journal: false`). |
| `--allow-slash-commands` / `--disable-slash-commands` | Disabled | Controls whether `agy` slash commands are permitted (`--disable-slash-commands` is passed to `agy` by default; mutually exclusive). |

**Rejected fail-closed flags:** `--dangerously-skip-permissions`, `--yolo`, `--settings`, and `--mode <anything-other-than-auto>` always exit `1` (`USAGE_ERROR`), as does every provider bypass flag listed under [Providers](#providers).

Before an Auto run, the wrapper checks OS/version support (failing `17` on Windows build `<26100`, `agy <1.4.4` on Windows, `agy <1.3.5` on Linux/macOS/WSL, or **WSL1**), then reads a one-hour cached `agy -p /config --output-format json` probe (zero quota) and exits `17` (`AUTO_UNAVAILABLE`) when it explicitly reports `auto_available: false`. A saved `agentMode: "auto"` is a preference, not proof the account can run Auto, so the pre-step mode check and stderr kill-switch remain authoritative. `CLAUDE_AGY_SKIP_AUTO_PROBE=1` skips the `/config` probe; `CLAUDE_AGY_SKIP_CAPABILITY_PROBE=1` skips the `agy --help` `--settings` capability probe used by `--read-only` and permission sync.

### Other Subcommands

- **`models --provider <id>`**: Lists another provider's models with its own command (`codex debug models`, `opencode models --standalone`); `gemini` and `copilot` have no listing and exit `1`.
- **`doctor --provider <id>`**: Zero-quota check of another provider: `binary`, `version`, `modes` (`supported`, `usable`, `enforcement`, `missing_flags` per mode), `features`, `forbidden_flags`, `ambient_env_vars_scrubbed`, `login_hint`, `docs` and `capabilities` (the capability record described under `doctor`). Exit `0` when at least one mode is usable.
- **`models [--refresh]`**: Runs `agy models` (30s timeout) and caches results for 24h in `<cache-dir>/models-cache.json`, fingerprinted by `agy` binary metadata and `~/.gemini/antigravity-cli/settings.json` hash.
- **`agents`**: Runs `agy agents` with scrubbed environment and emits `{ ok, status, exit_code, agents, raw }`.
- **`conversations <list|compact|clean> [args...]`**: Runs `agy conversations <action> ...` after rejecting forbidden flags (`--dangerously-skip-permissions`, `--yolo`, `--settings`, `--mode`). Per-action strict flag allowlists:
  - `list`: `--limit`, `--sort`, `--help` (`-h`)
  - `compact`: `--delete-backups`, `--dry-run`, `--undo`, `--yes` (`-y`), `--help` (`-h`)
  - `clean`: `--dry-run`, `--keep-recent`, `--min-size`, `--older-than`, `--yes` (`-y`), `--help` (`-h`)
- **`quota`**: Runs zero-quota probes for `/usage`, `/credits`, and `/quota` (`agy -p <cmd> --output-format json`) and aggregates them into one JSON envelope, exiting `10` (`QUOTA_EXHAUSTED`) only when every reported bucket is drained. Quota is grouped per model family (Gemini and Claude/GPT), so inspect the per-group `remaining_fraction` before choosing a model.
- **`runs [--cwd <dir>] [--status <STATUS>] [--limit N]`**: Lists recent delegation journal entries (default limit `20`), optionally filtered by `--cwd` and/or uppercase `--status` (e.g., `SUCCESS`, `AGY_FAILED`).
- **`doctor [--support]`**: Add `--support` to emit only version identifiers, capability flags, status and exit code.  Runs zero-quota checks without modifying files and emits `plugin_version`, `node_version`, `platform`, `os_release`, `is_wsl`, `wsl_version`, `git_check`, `auto_support` (flagging **WSL1** as unsupported for Auto), `help_flags`, `capabilities` (from `agy --help` and `agy acp --help`: `version`, `flags`, `capabilities` such as `--settings`, `--sandbox`, `--json-schema`, `acp` and `acp --sandbox` mapped to booleans, `forbidden_flags_present`, and `modes` with `requires` and `missing` for `read-only`, `workspace-write`, `acp` and `client-enforcement`; a missing ACP requirement adds a warning), `containment` (`platform`, `bwrap` with `available`, `binary`, `version` and `reason`, found and test-started as `--contain bwrap` does, always unavailable off Linux/WSL2; `docker.available` is always `false`; a configured `containment: "bwrap"` that cannot start adds a warning; also in `doctor --provider` and the canary report), `config_check`, `models_check`, `plugin_config`, `stdio_mcp_servers`, `admin_settings` (`pluginsDisabled`, `permissionPreset`, `routeWebFetch`), `permissions_audit` (including Windows `agy v1.5.8+` exact-match `command()` warning), `ambient_env_vars_scrubbed`, and `warnings`. Exits `17` (`AUTO_UNAVAILABLE`) when `agy /config` reports Auto mode unavailable.
- **`scripts/canary.mjs [--only <ids>] [--baseline <file>] [--update-baseline] [--strict] [--turns] [--output <file>] [--print-schedule [--at HH:MM]]`**: Separate script, not an `agy.mjs` subcommand. Probes agy and each provider CLI with `--version` and help commands only and compares the capability records with `scripts/lib/compat/baseline.json`. Reports `status` (`NO_DRIFT`, `DRIFT`, `BREAKING_DRIFT`), `breaking` and per CLI `version`, `added_flags`, `removed_flags`, `gained`, `lost`, `newly_missing` and `status` (`unchanged`, `drift`, `breaking`, `not_installed`, `not_in_baseline`). Exits `16` when a CLI lost a flag a mode depended on in the baseline, `2` for drift under `--strict` or a failed turn, `1` for usage errors. `--turns` (the only option that spends quota) runs one read-only AGY turn on `gemini-4-hydrogen-low` in a temporary directory. `--update-baseline` keeps entries of CLIs not installed on this host; regenerate `docs/compatibility.md` afterwards with `node scripts/gen-compat.mjs`. `--print-schedule` prints a `schtasks` (Windows) or crontab line and registers nothing.
- **`kill-pid <pid> [--started-at <ms|ISO>]` / `kill-pids [--trusted] <pid[@started-at-ms]...>`**: Internal process-tree cleanup helpers used by the Mod's `turn.complete` / `session.end` abort handlers. `kill-pid` refuses PIDs whose image name cannot be verified as `agy` or `node` unless `CLAUDE_AGY_ALLOW_UNKNOWN_PID=1`. A `bwrap` PID, a contained run's child, is accepted only with its recorded start time: `kill-pid` refuses it without `--started-at`, and `kill-pids` skips it as `bwrap-needs-start-time` without `@started-at-ms`. Given the recorded start time (`started_at` from the `child_pid` progress event), a PID whose process started more than 3 s away from it is skipped as `pid-reused`, and one whose start time cannot be read as `start-time-unverified`. `kill-pids` uses a single snapshot + batch `taskkill` on Windows; `--trusted` handles recorded plugin-spawned PIDs inside `session.end`'s short timeout budget. If executable identity is unavailable, the batch skips the PID and retains it for diagnosis.

### Orchestration Subcommands

These start `node agy.mjs run` as child processes, so every `run` rule applies. Flags after `--` go to each child `run`. The subcommand sets `--prompt*`, `--cwd`, `--resume*`, `--diff`, `--read-only`, `--isolated`, `--mode` and `--settings` itself, and refuses them there.

- **`task`** `--prompt <text> | --prompt-file <file>` `[--cwd <dir>] [--files a,b] [--with-diff] [--diff-base <ref>] [--summary-file <file>] [--budget-chars N] [--no-rules] [--verify "<cmd>"]... [--verify-timeout <s>] [--retries N] [--rollback-on-fail] [--allow-dirty] [--context-mcp] [--route auto|off] [--review-diff-chars N] [--keep-bundle] [--dry-run] [-- <run flags>]`.
  - The prompt is a bundle: task, project rules (`AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md`, `.claude/rules/*.md`), summary, files, then diff, in that priority. It is cut to `--budget-chars` (default 120000, range 2000 to 1000000) with truncation notes, inside nonce delimiters marking file, summary and diff text as data.
  - Paths must resolve inside the workspace, including through links. UNC and device paths, binary files, files over 64 KiB, and credential-like files are skipped and listed under `bundle.skipped`. Secrets are redacted.
  - `--verify` lines are tokenized with the permission-rule parser. Chaining, pipes, redirection, grouping, substitution, variable expansion and leading assignments are refused, as are `.cmd`/`.bat` programs on Windows. Bare program names resolve on `PATH` only, never the current directory. Each command runs without a shell with a timeout (default 600 s, at most 3600) and an 8000-character output tail.
  - Up to `--retries` (default 1, at most 5) further attempts resume the conversation with the failing output.
  - Envelope: `{ ok, status: SUCCESS|VERIFY_FAILED|RUN_FAILED|DRY_RUN, exit_code, cwd, route, bundle, conversation_id, attempts[{attempt, resumed, run, verification}], verification, changed_files, diff_stat, head_moved?, rollback, git_config_changed?, review_request{instructions, task_excerpt, final_response, verification_summary, changed_files, diff_stat, diff, diff_truncated} }`.
  - `VERIFY_FAILED` exits `2`. `RUN_FAILED` carries the child run's exit code.
- **`fanout`** `--tasks <file> [--cwd <dir>] [--concurrency N (1-8, default 2)] [--retries N] [--route auto|off] [--context-mcp] [--merge-plan] [--keep] [-- <run flags>]`.
  - Task objects hold `id` (`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`, case-insensitively unique), exactly one of `prompt` and `prompt_file`, and optional `files`, `verify`, `retries`, `provider`, `model` and `effort`. At most 16 tasks.
  - Worktrees live under `<cache-dir>/fanout/<run-id>/`. Branches are `agy/fanout/<run-id>/<task-id>`, committed with plumbing only, without hooks.
  - `merge_plan` holds `{ order, steps[{id, ref, merges_cleanly, conflicts}], pairwise_conflicts, all_merge_cleanly, suggested_commands }`.
  - Status `SUCCESS`, `PARTIAL` or `FAILED`. Exit `2` unless every task succeeded.
- **`review`** `--diff <base> [--reviewers <model|provider:model>,...] [--focus <text>] [--max-diff-chars N] [--concurrency N] [--cwd <dir>]`.
  - Each reviewer runs read-only against the findings schema.
  - The envelope holds `reviewers[{id, ok, status, finding_count, findings, error}]`, `agreements`, `single_reviewer` and `severity_conflicts`.
  - `NO_CHANGES` when the diff is empty. Exit `2` when a reviewer fails.
- **`route`** `--task <text> | --task-file <file> [--type <type>] [--read-only] [--verify] [--no-quota] [--config <models.json>] [--json]`.
  - Returns `{ task_type, provider, family, model, effort, mode, cost_tier, quota_state, quota, alternatives, run_args, reasons }`.
  - Exit `10` when every preferred family is exhausted.
- **Context MCP server** (`scripts/context-mcp.mjs --workspace <dir> [--task-context <file>]`): newline-delimited JSON-RPC over stdio.
  - Speaks MCP `2026-07-28` (per-request `_meta`, `server/discover`) and the `initialize` handshake of `2025-11-25` and earlier.
  - Read-only tools: `get_project_rules`, `get_diff`, `read_file`, `search_files` (literal by default; a regex with nested quantifiers is refused) and `get_task_context`.
  - `task --context-mcp` passes it to ACP `session/new` as `mcpServers`, under a per-run name (`claude-agy-context-<8 hex>`), and only when its workspace is the run's working directory. AGY lists its tools as `mcp_<server>_<tool>` and sends `session/request_permission` before each call, even in Auto mode.
  - Auto mode answers `allow_once` for those read-only tools of the attached server and keeps rejecting every other client prompt. Under `--enforce client`, `read_file` is judged by the Read rules, `get_task_context` and `get_project_rules` are allowed, and `search_files` and `get_diff` are decided like any other request.
- **Git hardening:** each git call runs with:
  - an empty private hooks directory, `core.fsmonitor=false` and an empty `core.attributesFile`;
  - a private system config holding only the real one's line-ending keys;
  - no inherited `GIT_*` variables, no auto gc or maintenance, `--no-optional-locks`, and `--no-textconv --no-ext-diff` on diffs.

  After the run, a changed config, included config, `info/attributes`, `.gitattributes` or worktree `.git` pointer refuses the diff and the rollback and is listed in `git_config_changed`.

## Providers

`run --provider <id>` drives another coding CLI through the same envelope, exit codes, journal (`provider` field), progress stream, cancellation and Mod roles. The adapters live in `scripts/lib/providers/`; each header cites the documentation it follows.

| Provider | Invocation | `--read-only` | Write run | Refused options |
| --- | --- | --- | --- | --- |
| `codex` | `codex exec --json --skip-git-repo-check --sandbox <mode> --cd <cwd> [resume <id>] -`, prompt on stdin | `--sandbox read-only` | `--sandbox workspace-write`, `sandbox_workspace_write.network_access=false`, on Windows `windows.sandbox="unelevated"` | `--agent`, `--allow-url`; `--effort max` (codex takes low to xhigh) |
| `gemini` | `gemini --output-format stream-json`, prompt on stdin | `--approval-mode default --admin-policy <generated dir>` (deny every tool, allow the read tools; `--allow-url` adds `web_fetch` and `google_web_search`), `--allowed-mcp-server-names <random name>`, `GEMINI_CLI_SYSTEM_SETTINGS_PATH` pointing at generated system settings, `GEMINI_SANDBOX=false` | `--approval-mode auto_edit --sandbox`, `GEMINI_SANDBOX=true` | `--agent`, `--effort`; `models` |
| `copilot` | `copilot --prompt=<text> --output-format json --no-ask-user --disallow-temp-dir` with `--session-id` or `--resume` | `--available-tools=view,grep,glob` (`web_fetch` with `--allow-url`), `--deny-tool=write,shell,memory`, `--disable-builtin-mcps` | `--sandbox --allow-tool=write,shell --deny-tool=memory`; refused (exit `17`) when `copilot --help` lacks `--sandbox` | `--agent`; prompts over 24000 characters; `models` |
| `opencode` | `opencode run --standalone --format json [--session <id>] <prompt>` | `OPENCODE_CONFIG_CONTENT` with `tool.use` policies (deny `*`, allow `read`, `glob`, `grep`, plus `webfetch` and `websearch` with `--allow-url`), project configuration disabled | Refused (exit `17`): no OS sandbox | `--agent`, `--effort`, `--add-dir`; prompts over 24000 characters |

- **Forbidden flags (exit `1`):** codex `--dangerously-bypass-approvals-and-sandbox`, `--yolo`, `--full-auto`, `--sandbox`/`-s`, `--ask-for-approval`/`-a`, `--config`/`-c`, `--profile`/`-p`, `--enable`, `--disable`, `--ignore-rules`, `--oss`, `--local-provider`, `--remote`, `--remote-auth-token-env`; gemini `--yolo`/`-y`, `--approval-mode`, `--allowed-tools`, `--policy`, `--admin-policy`, `--allowed-mcp-server-names`, `--sandbox`/`-s`, `--extensions`/`-e`, `--raw-output`, `--accept-raw-output-risk`, `--include-directories`; copilot `--allow-all-tools`, `--allow-all-paths`, `--allow-all-urls`, `--allow-all`, `--yolo`, `--allow-tool`, `--available-tools`, `--excluded-tools`, `--autopilot`, `--assisted-approval`, `--experimental`, MCP and plugin flags, `--remote`, `--connect`, `--share`, `--share-gist`; opencode `--auto`, `--yolo`, `--dangerously-skip-permissions`, `--server`. The wrapper's own `--model`, `--add-dir`, `--resume` and `--allow-url` keep their wrapper meaning.
- **Environment:** runs use the CLI's signed-in account. The child environment loses the AGY scrub list plus each provider's own keys and switches (`OPENAI_API_KEY`, `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN`; `GOOGLE_GENAI_USE_GCA`, `GEMINI_SANDBOX`, `GEMINI_SYSTEM_MD`; `GH_TOKEN`, `GITHUB_TOKEN`, `COPILOT_GITHUB_TOKEN`, `COPILOT_ALLOW_ALL`, `COPILOT_PROVIDER_*`; `OPENCODE_CONFIG*`, `OPENCODE_PERMISSION`, provider API keys). Gemini runs set `NO_BROWSER=true`, and output showing an interactive sign-in stops the run with exit `11`.
- **Workspace configuration (exit `17` before launch):** a repository's CLI configuration never starts processes or adds tools. Gemini read-only runs block every MCP server (an allow list holding only a random name) and generate system settings from the machine's own with `hooksConfig.enabled`, `ide.enabled` and `telemetry.enabled` false and `tools.discoveryCommand`, `tools.callCommand` and `mcp.serverCommand` empty; they refuse a project `.env` or `.gemini/.env` (the nearest one walking up, not the home directory's) that sets a variable the CLI reads, and a `.gemini/settings.json` that sets `context.includeDirectories` or cannot be parsed. opencode runs set `OPENCODE_DISABLE_PROJECT_CONFIG=1`. Codex runs (both modes) refuse `.codex/config.toml` or `.codex/hooks.json` in the working directory or a parent, other than `~/.codex` and `CODEX_HOME`. Copilot runs (both modes) refuse `.mcp.json`, `.github/mcp.json`, `.lsp.json`, `.github/lsp.json`, a non-empty `.github/hooks/` or `.github/extensions/`, and `hooks`, `enabledPlugins` or `extraKnownMarketplaces` in `.github/copilot/settings*.json` or `.claude/settings*.json`, from the working directory up to the git root. Codex and Copilot load these only in trusted folders, but folder trust lives in user configuration the wrapper does not read.
- **Kill switches:** a write-capable tool event in a read-only run (exit `15`); a resumed session id that differs from the requested one (exit `1`); Gemini reporting that it ignored `--admin-policy` (exit `17`); the cancel file, stall and wall timeouts as for AGY.
- **Capability probe:** each run reads `--version` and the CLI's help (cached for an hour per binary) and refuses a build without a flag the mode needs: `16` (`CLI_FLAG_ERROR`) for shared flags, `17` for a flag only that mode needs (a write-mode sandbox flag, Gemini's `--allowed-mcp-server-names` for read-only). The builds last checked, their flags and known issues are in the generated [compatibility page](../../../docs/compatibility.md).
- **AGY-only options:** `--transport acp`, `--sync-claude-permissions`, `--enforce client` on write runs and `--agent` are refused, not dropped. `--allow-unsandboxed`, `--auto-route`, `--answer-dir` and `--allow-slash-commands` are ignored with a warning. A prompt starting with `/` is sent as `Task:\n<prompt>`.
- **Envelope:** top-level `provider`; `provenance.provider`, `provenance.provider_version`, `provenance.enforcement: "provider"` and `provenance.mode_enforcement` (what the CLI enforces for the mode).
- **Mod:** an `AGY provider: <id>` line at the start of an Agent task, before or after `AGY model:`, selects the provider; an unknown id is answered without launching anything.

## Complete Exit Code & Envelope Reference

Every `run` invocation emits a single JSON envelope on stdout:
`{ ok, status, exit_code, mode, conversation_id, model, response, structured_output, denied_actions, finished_reason, usage, duration_ms, dispatched, changed_files, error, agy_error, warnings, provenance }` (plus `schema_errors`, `auth_url`, `available_models`, or `response_nonce` when applicable). Under `--enforce client`, `mode` is `client` and the envelope adds `policy_violations` (`{tool, access: write|read|fetch|command, path|url|command, decision, rule, reason, reverted, revert_detail}`) and `policy_decisions` (`{tool, target, decision, source: rule|default|person|timeout|no-answer-channel|aborted|invalid|too-long, rule}`), with `provenance.enforcement` and `provenance.client_policy` (rule sources and counts, answer channel, workspace copy size, `terminal_sandbox`: `on`, inferred from AGY offering `auto`, `unavailable` or `unverified`). A refused change that could not be reverted also adds a `NOT REVERTED` warning.

| Exit | Status | Cause & Required Action |
| --- | --- | --- |
| `0` | `SUCCESS` | Completed with output (and schema pass if `--json-schema` set). Verify `changed_files` and run project tests. |
| `1` | `USAGE_ERROR` | Rejected flags/config, invalid `--json-schema`, active conversation lock, or unsafe path. Fix input and retry. |
| `2` | `AGY_FAILED` | Generic `agy` error, `HOST_SANDBOX_DENIED`, `SCHEMA_VALIDATION_FAILED`, or `EXTERNAL_KILL_OR_OOM` (exit 137). Inspect `error`; run `doctor`. |
| `3` | `EMPTY_RESPONSE` | `agy` exited `0` without `response` or `structured_output`. Narrow scope and retry once if appropriate. |
| `10` | `QUOTA_EXHAUSTED` | Antigravity quota or spend cap exhausted. Stop immediately without retrying; inspect via `quota`. |
| `11` | `AUTH_REQUIRED` | `agy` is unauthenticated. Instruct the user to run `agy login` interactively (include `auth_url` if present). |
| `12` | `TIMEOUT` | Hit `--timeout`, `--stall-timeout`, or `print_timeout`. Preserve partial `response`/`conversation_id`; offer `--resume` or larger timeout. |
| `13` | `AGY_MISSING` | Native `agy` binary missing (or `.cmd`/`.bat` shim on Windows / Windows interop `agy.exe` in WSL). Install native binary. |
| `14` | `MODEL_UNAVAILABLE` | Requested model unavailable. Check `available_models` or run `models --refresh` and pick an entitled model. |
| `15` | `PERMISSION_DENIED` | Action blocked (`denied_actions`, headless soft denial, or a client-policy violation in `policy_violations`). Report denials and any `reverted: false` entry; never bypass—narrow scope or adjust settings. |
| `16` | `CLI_FLAG_ERROR` | `agy` rejected a flag or lacks `--settings` for `--read-only`/`--sync-claude-permissions`. Run `doctor`. |
| `17` | `AUTO_UNAVAILABLE` | Auto unsupported on OS/WSL1/CLI/account or fallback detected before step 1. Fail closed; suggest `--read-only` or upgrade. With status `CONTAINMENT_UNAVAILABLE`, `--contain bwrap` could not be provided on this host and nothing was started; never retry with `--contain off` unless the user asks for it. |
| `130` | `CANCELED` | Terminated via `SIGINT`/`SIGTERM` or `--cancel-file`. Report cancellation cleanly. |

## Zero-Haiku Claude Code Mod (`hooks/register.mjs`)

When loaded in local Claude Code CLI sessions (where `$.process.spawn` is available), `hooks/register.mjs` dynamically registers:

- **Dynamic subagents** (`model: "inherit"`, `omitClaudeMd: true`, zero static `agents/*.md` files):
  - `agy:general` — general-purpose AGY Auto agent for open-ended or multi-step tasks. It can edit the workspace and follows the same transport and permission settings as the worker.
  - `agy:worker` — native AGY Auto mode implementation, refactoring, and debugging (uses `userConfig.default_transport`, or `stream-json` if `sync_claude_permissions` is active; with `enforcement: client` it runs `--enforce client` over ACP and asks you in Claude Code's dialog, `Allow once` or `Deny`, for each request no rule decides, with the pending question shown on the badge, spinner and pane).
  - `agy:reviewer` — `--read-only` code/PR review and codebase Q&A (always pins `--transport stream-json`).
  - `agy:researcher` — `--read-only --allow-url` live web and documentation research (always pins `--transport stream-json`).
- The optional first prompt line `AGY model: neon` selects the AGY model for this agent and its follow-ups. The Mod removes the line before forwarding the task. Without the line, a new agent uses the configured default. A family missing from the catalog returns `MODEL_UNAVAILABLE` before a turn starts.
- **Zero-token `turn.step` interception:** Intercepts `turn.step` for tracked AGY subagents without calling `next(e)`, answering normal turns with a zero-token `usage` object (`input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: e.model`) and returning `usage: null` on abort, error, empty prompt, or unavailable spawn. Streams live `AGY_PROGRESS:` updates into `$.state`, honors `isolation: "worktree"` via `$.session.cwd()`, and resumes via `--resume <convId>` on `SendMessage`. The first step streams a `SubagentHandback` tool call with the report. Repeated steps reuse the cached answer.
- **8 instant zero-LLM-token slash commands:** `/agy-status [cleanup]` (inspect or clean up tracked Mod runs in `$.state`), `/agy-pane [off]` (open the live run pane at any terminal width; `off` closes it for the rest of the session), `/agy-doctor`, `/agy-models [--refresh]`, `/agy-quota`, `/agy-runs`, `/agy-agents`, and `/agy-conversations <list|compact|clean>` (defaults to `list`).
- **Live UI & Windows abort cleanup:** Opens the `AGY run` pane (`agy-run-transcript`) on the first native dispatch and draws it through a `ui.render` `Pane` hook; wraps `ToolUse`, `Spinner`, and `ToolResult` via `ui.render`, and writes `--cancel-file` + invokes `kill-pid` / `kill-pids --trusted` on `turn.complete` (`isAborted === true`) or `session.end`.

## Transport Notes (`stream-json` vs `acp`)

- **`stream-json` (default):** Spawns `agy --input-format stream-json --output-format stream-json` directly (`shell: false`), normalizes both nested (`{"event":"init","init":{...}}`) and flat NDJSON events, withholds the task until the session's `init` arrives, and kills the process tree fail-closed with exit `17` when a fallback warning or a non-`auto` init appears first. The exit-17 envelope reports `prompt_dispatched` and `actions_before_kill`, so a caller can see that no task was sent. It salvages `SUCCESS` results if `agy` hangs on exit. On `agy 1.5.23`, headless `--mode auto` can report the fallback before sign-in even when Auto works interactively (upstream issue #1787); the wrapper still treats it as fatal instead of continuing in the default mode. The session-settings workaround (`agentMode: "auto"` in `--settings`) is opt-in through `--auto-route settings`; on `agy 1.5.25` it ran without the warning and kept synced deny rules in force, but the init event always reports `permission_mode: "request-review"`, so the applied mode is recorded as unverified.
- **`acp` (`--transport acp`):** Communicates over `agy acp` (JSON-RPC 2.0 stdio via `scripts/lib/acp.mjs`). Strictly Auto-only: `--read-only`, `--isolated`, `--diff`, and `--sync-claude-permissions` are refused after `userConfig`/settings merge because ACP has no `--settings` equivalent, and client-side `session/request_permission` prompts are rejected rather than auto-approved. Supports `--model`, `--effort`, `--agent`, `--add-dir` (launch arg), `--resume`, `--progress`, `--stream-progress`, `--cancel-file`, and local post-response `--json-schema` validation. On `agy 1.5.23`, ACP advertised and applied `auto` after authentication, unlike headless `--mode auto` (upstream issue #1787); quota exhaustion can arrive as an ordinary assistant message and is mapped to exit `10`.

## Plugin `userConfig` Defaults & Precedence

Declared in `.claude-plugin/plugin.json` under `userConfig` (16 options): `default_provider` (`agy` default, or `codex`, `gemini`, `copilot`, `opencode`), `default_model`, `default_effort`, `default_transport` (`stream-json` default; `acp` is Auto-only and incompatible with read-only or permission sync), `timeout`, `stall_timeout` (`number`, default `900`), `digest_warn_chars` (`number`, default `12000`), `default_redact`, `default_journal`, `default_agent`, `native_turn_limit` (0 disables the native per-session cap; maximum 10000), `sync_claude_permissions`, `enforcement` (`agy` default, or `client`), `auto_route` (`flag` default, or `settings`), `containment` (`off` default, or `bwrap`) and `permission_answer_timeout` (`number`, seconds, default `120`). Permission-bypass options are intentionally forbidden.

Precedence (highest to lowest):
1. Explicit CLI flags passed to `scripts/agy.mjs`
2. `CLAUDE_PLUGIN_OPTION_*` environment variables (for example `CLAUDE_PLUGIN_OPTION_DEFAULT_MODEL`)
3. Project `.claude/settings*.json` `pluginConfigs` (`pluginConfigs["agy@..."].options`)
4. User `~/.claude/settings.json` `pluginConfigs`
5. Built-in defaults

Project settings cannot widen what a run may do: a repository's `.claude/settings*.json` cannot set `default_provider`, `sync_claude_permissions`, `default_transport`, `enforcement`, `auto_route` or `containment`, can turn `default_redact` and `default_journal` on but not off, and its `permissions.allow` rules are reported for review rather than passed to AGY. Project `deny` and `ask` rules still apply. A warning names each ignored key.

## Cache & State Locations

- **Windows:** `%LOCALAPPDATA%\claude-agy` (override with `CLAUDE_AGY_CACHE_DIR`)
- **Linux / macOS / WSL:** `${XDG_CACHE_HOME:-~/.cache}/claude-agy` (override with `CLAUDE_AGY_CACHE_DIR`)
- Stores `models-cache.json`, delegation journal `runs.jsonl` (14-day / 200-entry bounded retention), and per-conversation lock files. No OAuth tokens are read or stored.

## Relative-Path Creation Guardrail

In Antigravity CLI, creating a file with a bare filename (e.g., `notes.md`) may write into `~/.gemini/antigravity-cli/scratch/` instead of `--cwd`. Always instruct `agy` in the prompt packet to use explicit repo-relative paths (`./notes.md`, `src/feature.ts`) or absolute paths inside `--cwd`.

## Official 1st-Party Documentation Index

### Google Antigravity (`agy`)
- Terms of Service: <https://antigravity.google/terms>
- FAQ: <https://antigravity.google/docs/faq>
- Headless CLI: <https://antigravity.google/docs/cli/headless>
- CLI Modes (Auto / Plan / Default): <https://antigravity.google/docs/cli/modes>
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
