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
| `--cwd <dir>` | `process.cwd()` | Working directory for `agy` and git diff snapshot. Rejects filesystem root, home directory, home ancestors, symlinks/junctions to broad paths, and UNC/device paths. |
| `--add-dir <dir>` | `[]` | Repeatable extra directory passed to `agy --add-dir` (also forwarded at `agy acp` launch). Same path validation as `--cwd`. |
| `--read-only` | `false` | Runs `agy --mode plan` with restrictive `--settings` (`allowNonWorkspaceAccess: false`, `toolPermission: "request-review"`, write/command actions set to `ask`). First confirms `agy --help` lists `--settings` (cached probe) and fails `CLI_FLAG_ERROR` (`16`) if missing or unreadable. |
| `--allow-url` | `false` | Requires `--read-only`. Adds `read_url(*)` to the read-only allowlist for documentation/web research. |
| `--diff [base-ref]` | `false` | Implies `--read-only` and cannot be combined with `--isolated`. Collects bounded git diff (working tree or vs `base-ref`), escapes closing XML tags, records `provenance.diff_summary` (`{ included_untracked_count, skipped_count, truncated, bytes }`), and prepends `<repository_context><diff>...</diff></repository_context>` (uses a default review prompt if none is provided). |
| `--isolated` | `false` | Implies `--read-only`, rejects `--add-dir` and `--diff`, and ignores project `.claude/settings*.json`. Copies the workspace into a temporary snapshot stripped of `.git`, `.claude`, `.gemini`, `.agents`, `.agent`, `_agents`, `_agent`, `.cursor`, `.antigravity`, `.windsurf`, `.github/copilot-instructions.md`, `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md`, `CLAUDE.local.md`, `GEMINI.md`, `ANTIGRAVITY.md`, `.cursorrules`, `.windsurfrules`, and `.clinerules`, then deletes the snapshot on exit. |
| `--model <name>` | `null` | Model slug, display name, or family alias. A family such as `neon` uses the 24h catalog cache or queries `agy models` on a cold cache. Explicit versioned models retain their requested identity. |
| `--effort <level>` | `null` | Reasoning effort: `low`, `medium`, `high`, `xhigh`, or `max`. Fails `USAGE_ERROR` (`1`) if conflicting with an effort embedded in `--model`. |
| `--agent <name>` | `null` | Optional native AGY agent name (from `agy agents`), forwarded as `--agent <name>` on `stream-json` or `acp` launch (honors `userConfig.default_agent`). |
| `--sync-claude-permissions <off\|deny-ask\|all>` | `off` | Translated subset of Claude Code's effective permissions (user, project, local, and managed settings) into AGY's session-only `--settings`. `deny-ask` merges `deny` + `ask` only; `all` also merges `allow` rules and never widens `--read-only`. Rules are parsed and compiled by the same policy engine as migration ([mappings](../../migrate/references/mappings.md#claude---agy-permission-translator)): an allow rule translates only when its literal words name the program and what it runs (`Bash(timeout 60 npm test:*)`, `Bash(python -m pytest:*)`); a wildcard in the program name, a wildcard that reaches what runs (`Bash(node:*)`), inline code (`bash -c`, `node -e`), broad paths (`Edit(*)`, `Read(~/**)`) and `WebFetch` allows (AGY `read_url` also matches subdomains) are refused with a warning naming the reason. Deny and ask rules compile to forms that match at least what Claude Code matches; one AGY cannot express (`Read(!x)`) is reported as a warning. Relative paths resolve against `--cwd`, `~/` against the home directory, `/path` against the settings source (the working directory for project settings, the settings file's directory otherwise), and `//path` is absolute. Recorded in `provenance.claude_permissions_synced`. |
| `--resume <id>` / `--conversation <id>` | `null` | Wrapper aliases for resuming a prior `conversation_id`; forwarded to AGY as `--conversation <id>` (or `session/resume` in ACP). Acquires a local per-conversation lock to block concurrent writes. |
| `--resume-last` | `false` | Looks up the most recent journaled `conversation_id` for `--cwd` (mutually exclusive with `--resume`). |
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
| `--auto-route <flag\|settings>` | `flag` | How a stream-json Auto run requests Auto: `flag` passes `--mode auto`; `settings` omits it and puts `"agentMode": "auto"` in the wrapper-generated `--settings` (merged with any synced permissions), the upstream workaround for the false `--mode auto` fallback warning (issue #1787). Every fallback check still applies; `provenance.auto_route` names the route and `settings` adds `auto_mode_proof: "unverified"`. Ignored for ACP and read-only runs. Honors `userConfig.auto_route`. |
| `--timeout <duration>` | Unbounded | Finite turn timeout (`300`, `10m`, `1h`, max `86400s`), forwarded as `--print-timeout` plus an outer wall-clock grace timer. |
| `--stall-timeout <sec>` | `900` | Kills the process tree after `N` seconds of stdout/stderr silence (`0` disables, max `86400`). |
| `--no-git-diff` | `false` | Skips pre/post git status/fingerprint workspace verification. |
| `--journal` / `--no-journal` | `--journal` | Enables or disables writing the run entry to the local delegation journal (`--journal` overrides `default_journal: false`). |
| `--allow-slash-commands` / `--disable-slash-commands` | Disabled | Controls whether `agy` slash commands are permitted (`--disable-slash-commands` is passed to `agy` by default; mutually exclusive). |

**Rejected fail-closed flags:** `--dangerously-skip-permissions`, `--yolo`, `--settings`, and `--mode <anything-other-than-auto>` always exit `1` (`USAGE_ERROR`).

Before an Auto run, the wrapper checks OS/version support (failing `17` on Windows build `<26100`, `agy <1.4.4` on Windows, `agy <1.3.5` on Linux/macOS/WSL, or **WSL1**), then reads a one-hour cached `agy -p /config --output-format json` probe (zero quota) and exits `17` (`AUTO_UNAVAILABLE`) when it explicitly reports `auto_available: false`. A saved `agentMode: "auto"` is a preference, not proof the account can run Auto, so the pre-step mode check and stderr kill-switch remain authoritative. `CLAUDE_AGY_SKIP_AUTO_PROBE=1` skips the `/config` probe; `CLAUDE_AGY_SKIP_CAPABILITY_PROBE=1` skips the `agy --help` `--settings` capability probe used by `--read-only` and permission sync.

### Other Subcommands

- **`models [--refresh]`**: Runs `agy models` (30s timeout) and caches results for 24h in `<cache-dir>/models-cache.json`, fingerprinted by `agy` binary metadata and `~/.gemini/antigravity-cli/settings.json` hash.
- **`agents`**: Runs `agy agents` with scrubbed environment and emits `{ ok, status, exit_code, agents, raw }`.
- **`conversations <list|compact|clean> [args...]`**: Runs `agy conversations <action> ...` after rejecting forbidden flags (`--dangerously-skip-permissions`, `--yolo`, `--settings`, `--mode`). Per-action strict flag allowlists:
  - `list`: `--limit`, `--sort`, `--help` (`-h`)
  - `compact`: `--delete-backups`, `--dry-run`, `--undo`, `--yes` (`-y`), `--help` (`-h`)
  - `clean`: `--dry-run`, `--keep-recent`, `--min-size`, `--older-than`, `--yes` (`-y`), `--help` (`-h`)
- **`quota`**: Runs zero-quota probes for `/usage`, `/credits`, and `/quota` (`agy -p <cmd> --output-format json`) and aggregates them into one JSON envelope, exiting `10` (`QUOTA_EXHAUSTED`) only when every reported bucket is drained. Quota is grouped per model family (Gemini and Claude/GPT), so inspect the per-group `remaining_fraction` before choosing a model.
- **`runs [--cwd <dir>] [--status <STATUS>] [--limit N]`**: Lists recent delegation journal entries (default limit `20`), optionally filtered by `--cwd` and/or uppercase `--status` (e.g., `SUCCESS`, `AGY_FAILED`).
- **`doctor [--support]`**: Add `--support` to emit only version identifiers, capability flags, status and exit code.  Runs zero-quota checks without modifying files and emits `plugin_version`, `node_version`, `platform`, `os_release`, `is_wsl`, `wsl_version`, `git_check`, `auto_support` (flagging **WSL1** as unsupported for Auto), `help_flags`, `config_check`, `models_check`, `plugin_config`, `stdio_mcp_servers`, `admin_settings` (`pluginsDisabled`, `permissionPreset`, `routeWebFetch`), `permissions_audit` (including Windows `agy v1.5.8+` exact-match `command()` warning), `ambient_env_vars_scrubbed`, and `warnings`. Exits `17` (`AUTO_UNAVAILABLE`) when `agy /config` reports Auto mode unavailable.
- **`kill-pid <pid> [--started-at <ms|ISO>]` / `kill-pids [--trusted] <pid[@started-at-ms]...>`**: Internal process-tree cleanup helpers used by the Mod's `turn.complete` / `session.end` abort handlers. `kill-pid` refuses PIDs whose image name cannot be verified as `agy` or `node` unless `CLAUDE_AGY_ALLOW_UNKNOWN_PID=1`. Given the recorded start time (`started_at` from the `child_pid` progress event), a PID whose process started more than 3 s away from it is skipped as `pid-reused`, and one whose start time cannot be read as `start-time-unverified`. `kill-pids` uses a single snapshot + batch `taskkill` on Windows; `--trusted` handles recorded plugin-spawned PIDs inside `session.end`'s short timeout budget. If executable identity is unavailable, the batch skips the PID and retains it for diagnosis.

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
| `17` | `AUTO_UNAVAILABLE` | Auto unsupported on OS/WSL1/CLI/account or fallback detected before step 1. Fail closed; suggest `--read-only` or upgrade. |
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

Declared in `.claude-plugin/plugin.json` under `userConfig` (14 options): `default_model`, `default_effort`, `default_transport` (`stream-json` default; `acp` is Auto-only and incompatible with read-only or permission sync), `timeout`, `stall_timeout` (`number`, default `900`), `digest_warn_chars` (`number`, default `12000`), `default_redact`, `default_journal`, `default_agent`, `native_turn_limit` (0 disables the native per-session cap; maximum 10000), `sync_claude_permissions`, `enforcement` (`agy` default, or `client`), `auto_route` (`flag` default, or `settings`) and `permission_answer_timeout` (`number`, seconds, default `120`). Permission-bypass options are intentionally forbidden.

Precedence (highest to lowest):
1. Explicit CLI flags passed to `scripts/agy.mjs`
2. `CLAUDE_PLUGIN_OPTION_*` environment variables (for example `CLAUDE_PLUGIN_OPTION_DEFAULT_MODEL`)
3. Project `.claude/settings*.json` `pluginConfigs` (`pluginConfigs["agy@..."].options`)
4. User `~/.claude/settings.json` `pluginConfigs`
5. Built-in defaults

Project settings cannot widen what a run may do: a repository's `.claude/settings*.json` cannot set `sync_claude_permissions`, `default_transport`, `enforcement` or `auto_route`, can turn `default_redact` and `default_journal` on but not off, and its `permissions.allow` rules are reported for review rather than passed to AGY. Project `deny` and `ask` rules still apply. A warning names each ignored key.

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
