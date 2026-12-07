# Changelog

## Unreleased

- `/agy-pane off` closes the `AGY run` pane and keeps later runs in the session from reopening it; `/agy-pane` opens it again.
- `--enforce client` (`userConfig.enforcement: "client"`) runs ACP in AGY's `default` mode and decides every command and read AGY asks about with the Claude Code permission rules, answering `allow_once` or `reject_once`. A request no rule decides is asked in Claude Code's approval dialog through an answer file (`--answer-dir`, `--answer-timeout`, default 120 seconds) and denied when nobody answers. AGY does not ask before file writes, so each reported write is checked: one a rule refuses stops the run, is restored from a copy of the workspace taken before the run, and exits `15` with `policy_violations`; a refused write that cannot be restored is reported with `reverted: false`. Client mode launches `agy acp --sandbox` and fails closed with exit `17` where AGY's terminal sandbox is unavailable unless `--allow-unsandboxed` is passed; a command that asks to bypass the sandbox is always asked of the person.
- `--auto-route settings` (`userConfig.auto_route`) requests stream-json Auto through `"agentMode": "auto"` in the generated `--settings` instead of `--mode auto`, which avoids the false fallback warning of upstream issue #1787. Fallback warnings still stop the run, and the envelope records `provenance.auto_route` and `auto_mode_proof: "unverified"`.
- Project settings cannot set `enforcement` or `auto_route`.
- Permission sync keeps the drive letter in Windows file targets (`read_file(C:/Users/me/.ssh)`). AGY 1.5.25 did not match drive-less targets against Windows paths, so synced Windows file deny and ask rules had no effect. A deny or ask file rule that compiles only to wildcard patterns, which AGY does not match, is now reported as possibly unenforced.
- A generated `--settings` value over 8000 characters is passed to AGY as an owner-only temporary file, so a large synced rule set no longer fails the run with `spawn ENAMETOOLONG` on Windows.
- The run answers AGY's permission prompts for the read-only tools of its own context server in Auto mode; under `--enforce client` the server's file reads are judged by the Read rules.
- `task` delegates one change with a bounded context bundle (task, project rules, selected files, diff, summary), runs `--verify` commands without a shell, retries through `--resume` with the failing output, and can roll back with `--rollback-on-fail`. It reports attempts, verification, changed files, a diff stat and a `review_request` block.
- `fanout --tasks <file>` runs independent tasks in parallel git worktrees, commits each to `agy/fanout/<run-id>/<task-id>` and never merges; `--merge-plan` reports a merge order and conflicts from `git merge-tree`.
- `review --diff <base> --reviewers <list>` runs read-only reviews of one bounded diff against a findings schema and reports where reviewers agree and disagree.
- `route --task <text>` classifies a task and picks a model from `scripts/lib/orchestrate/models.json` and cached quota; `task` and `fanout` accept `--route auto`.
- `scripts/context-mcp.mjs` serves project rules, the diff, files, search and the task context as a read-only stdio MCP server; `task --context-mcp` attaches it to an ACP session.
- `run --provider <agy|codex|gemini|copilot|opencode>` (`userConfig.default_provider`, which project settings cannot set) runs a task through the Codex, Gemini, Copilot or opencode CLI with the same envelope, exit codes, journal, progress stream, cancellation and pane. Each runs in its own read-only mode or sandboxed write mode; opencode write runs, and Copilot write runs on builds without `--sandbox`, are refused. Each provider's bypass flags are refused with exit `1`, ambient API keys are removed from its environment, and a write tool in a read-only run, a resume that lands in another session or an interactive sign-in stops the run. A repository's CLI configuration cannot run code in a provider run: Gemini read-only runs block MCP servers, hooks and tool discovery commands and refuse a project `.env` that sets CLI variables, opencode ignores project configuration, and Codex `.codex/` project files or Copilot repository MCP, LSP, hook, plugin and extension configuration refuse the run with exit `17`. `doctor --provider` and `models --provider` check a provider without spending quota, the envelope and journal record `provider`, and `--resume-last` stays within one provider.
- In Claude Code, an `AGY provider: <id>` line at the start of an Agent task selects the provider; reviewer and researcher use its read-only mode, and the badge, spinner, footer and pane name it.
- Orchestration runs git with the repository's hooks, fsmonitor, textconv and external diff drivers off, and refuses to diff or roll back a tree whose git configuration, included config files, attributes or worktree pointer changed during the run.
- Client enforcement judges each reported path by where it really lands through symlinks, junctions and dangling links, restores files of a workspace reached through a link, and keeps auditing until AGY has exited, so every refused write made during the stop is reverted. Unmatched writes to `.git`, `.claude`, `.vscode` and other agent or editor configuration, to `CLAUDE.md`, `AGENTS.md` or `GEMINI.md`, and writes that name no path stop the run. Unasked reads and fetches a deny or ask rule covers stop it too. Approval questions list every path, show control characters as escapes, and a command too long to show is refused. An unreadable Claude settings file stops client enforcement before the run, and the answer directory must be owner-only.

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
