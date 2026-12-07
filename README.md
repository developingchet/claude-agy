# `claude-agy` (`agy` Plugin for Claude Code)

[![CI](https://github.com/developingchet/claude-agy/actions/workflows/ci.yml/badge.svg)](https://github.com/developingchet/claude-agy/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org/)

Fail-closed, zero-dependency Claude Code plugin for delegating scoped engineering tasks and second-opinion reviews to Google's official Antigravity CLI (`agy`) in native Auto or read-only mode, plus dry-run-first config migration across Linux, macOS, WSL, and Windows.

This project is not affiliated with or endorsed by Google or Anthropic. It does not bundle or redistribute `agy`; it drives an existing installation, and every `run` consumes the user's own Antigravity quota.

![AGY reviewer finds the coupon bug, then AGY worker fixes it and proves the fix with a regression test](demos/review-to-fix.gif)

A read-only AGY reviewer finds the pricing bug, returns a regression test, and an AGY worker fixes it in a worktree. The six short demos are narrated from real console excerpts; the [demo index](demos/README.md) links worker fix, review to fix, cancellation, budget guard, migration, and first five minutes. The [uncut live review](demos/live-review.md) has the original cast and reproduction steps.

## Quick Start

1. Install Node.js 22 or later and the official Antigravity CLI. Open a terminal, run `agy --version`, then sign in with `agy login`. [Google’s CLI installation guide](https://antigravity.google/docs/cli/tutorial/)
2. Install from the GitHub marketplace with `/plugin install agy --marketplace developingchet/claude-agy` in Claude Code. To install from a local checkout, run `claude plugin install agy --marketplace "$PWD"` from its root in Bash, or `claude plugin install agy --marketplace $PWD.Path` in PowerShell.
3. Open a new session in the project you want reviewed. **All plugin settings are optional.** You can leave them unset for your first review.
4. Run `/agy-doctor` for a zero-quota environment check. If the Mod commands are unavailable, type `/agy:delegate Run AGY doctor and explain the result.` This uses the installed skill and needs no checkout. Exit 17 indicates that Auto mode is unavailable; a read-only review may still work.
5. Ask for a review the way the recording does:

   ```text
   Have AGY review the current changes as a read-only subagent and report the most important bug with its file and line.
   ```

   Claude selects `agy:reviewer`, lists it beside the main agent, and returns its finding. Asking that same reviewer a follow-up resumes its AGY conversation. If native agents are unavailable on your host, use the skill instead: `/agy:delegate --read-only Review the current changes and report the most important bug with its file and line.`

Use `claude plugin configure agy@claude-agy` when you want to set a default model or change another option. [Plugin configuration](#plugin-configuration-userconfig)

To try a checkout for one session, pass its path to Claude Code.

```bash
git clone https://github.com/developingchet/claude-agy
claude --plugin-dir ./claude-agy
node ./claude-agy/scripts/agy.mjs doctor
```

**PowerShell (Windows):**

```powershell
git clone https://github.com/developingchet/claude-agy
claude --plugin-dir .\claude-agy
node .\claude-agy\scripts\agy.mjs doctor
```

**Naming convention (`/agy:<skill>` vs `/agy-<command>`):**
- **Plugin skills** use the colon namespace: `/agy:delegate` and `/agy:migrate`.
- **Mod instant commands** (`hooks/register.mjs`) register as hyphenated top-level commands: `/agy-status`, `/agy-pane`, `/agy-stats`, `/agy-doctor`, `/agy-models`, `/agy-quota`, `/agy-runs`, `/agy-agents`, and `/agy-conversations`.

**Observable `doctor` success criterion:** Exits `0` with a single JSON object containing `"ok": true`, `"status": "SUCCESS"`, `"auto_support": { "supported": true }`, `"help_flags": { "ok": true, "missing": [] }`, `"config_check": { "ok": true }`, and `"models_check": { "ok": true }`, alongside `plugin_version`, `node_version`, `wsl_version`, and `git_check`. `auto_support.supported` covers the OS, CLI version, and WSL checks only; account-level Auto is confirmed by `config_check.auto_available: true`. When `/config` reports Auto unavailable, `doctor` exits `17` (`AUTO_UNAVAILABLE`) instead of reporting success; when it cannot confirm availability, `auto_available` is `null` and `doctor` warns rather than claiming entitlement. `capabilities` records what the installed build exposes, from `agy --help` and `agy acp --help` only: every flag listed, the safety-relevant ones, and anything read-only, write, ACP or client-enforcement runs would lack (a missing `acp --sandbox` also adds a warning). `doctor --provider <id>` carries the same record for that CLI. `containment` says whether `--contain bwrap` could start on this host: `bwrap.available` with the resolved binary and version on Linux and WSL2 (found and test-started exactly as a contained run checks it), otherwise `false` with the reason; Windows and macOS are always unavailable, and `docker.available` is always `false`. A configured `containment: "bwrap"` that cannot start adds a warning.

### Delegate from Claude Code

In Claude Code with the Mod enabled, ask **“Have AGY/Gemini Neon review our work as a subagent.”** Claude can select the read-only `agy:reviewer` and request the Neon model family for that task. For mixed work, try **“Have AGY investigate the failing checkout test, fix the cause, and verify the change as a subagent.”** Claude can select `agy:general`, which runs in Auto mode and can edit the workspace. This workflow works on Windows with the plugin’s `default_transport` set to `acp` ([live coverage](demos/live-review.md#live-coverage)). Use `agy:worker` for a specific implementation task or `agy:researcher` for read-only web research. A coordinating Claude agent can request these roles when its Agent tool and nesting permissions allow it. If you want to select the reviewer yourself, use the agent picker or mention `@agent-agy:reviewer`.

Ordinary AGY delegation and diagnostics are available to Claude. Type `/agy:migrate` yourself for migration, restore or uninstall. Claude Code enforces user-only invocation for that skill, and applying a migration still requires a confirmed plan ID.

From a terminal, a read-only check needs no prompt file:

```bash
node ./scripts/agy.mjs run --read-only --prompt "Summarize the repository structure in 3 bullets."
```

Inside Claude Code, use the skill instead of shell-inlining prompts:

```text
/agy:delegate --read-only Summarize the repository structure and flag any missing tests.
```

> [!NOTE]
> Each dispatched AGY turn can consume quota from your signed-in account. To allow a single native AGY turn in a Claude session, set `native_turn_limit` to `1` under `claude plugin configure agy@claude-agy` and start a new session. A follow-up or retry uses another turn. The cap applies to the native Agent tool path. A skill or script that calls the CLI wrapper directly has a separate quota cost. Use `node ./scripts/agy.mjs quota` (or `/agy-quota`) beforehand for zero-quota `/usage`, `/credits`, and `/quota` checks. Quota is reported per model group (Gemini and Claude/GPT separately); exit `10` (`QUOTA_EXHAUSTED`) means every reported bucket is drained, so a `0` exit can still coexist with one exhausted group. In Claude Code shells, pass `--prompt-file` rather than `--prompt` to avoid shell quoting hazards.

## Which Entrypoint Should I Use?

| Entrypoint | Surface | Best For | Claude Tokens / Cost |
| --- | --- | --- | --- |
| **Mod subagents** (`agy:general`, `agy:worker`, `agy:reviewer`, `agy:researcher`) | Claude Code Mods (`v2.1.299+`) | Zero-Claude-token delegation with live UI badges, a live `AGY run` pane listing recent steps, worktrees, and `SendMessage` continuation (`reviewer`/`researcher` pin `stream-json`) | `0` Claude subagent tokens (`usage` = `0`); spends AGY quota |
| **Mod instant commands** (`/agy-status [cleanup]`, `/agy-pane [off]`, `/agy-stats [--since 7d] [--json]`, `/agy-doctor`, `/agy-models [--refresh]`, `/agy-quota`, `/agy-runs`, `/agy-agents`, `/agy-conversations <list\|compact\|clean>`) | Claude Code Mods (`v2.1.299+`) | Instant diagnostics, live Mod run tracking/cleanup, journal history and statistics, model/agent lists, and conversation maintenance | `0` Claude tokens; `0` AGY quota for `doctor`/`quota`/`status`/`runs`/`stats`/`agents` |
| **`/agy:delegate` skill** | Any Claude Code session | Reliable structured delegation, `--diff`, `--isolated`, `--json-schema`, and returning full responses cleanly (works without Mods and on hosts without native agents) | Normal Claude turn + AGY quota |
| **`/agy:migrate` skill** | Any Claude Code session | Two-turn dry-run-first migration of skills, commands, rules, `CLAUDE.md`, agents, MCP, and permissions, plus status, restore, and uninstall | Normal Claude turn (`scripts/migrate.mjs` itself is deterministic) |
| **Direct CLI** (`scripts/agy.mjs`, `scripts/migrate.mjs`) | Terminal / scripts / CI | Automation, scripted `--diff`/`--json-schema` checks, direct `doctor`/`quota`/`runs`, and standalone migration | `0` Claude tokens |

The first native AGY subagent dispatch opens an `AGY run` pane. It lists up to three runs, active ones first, each with its model, status, active tool and last 12 steps (tool calls, subagent counts and mode), updating from the same progress stream as the subagent badge. AGY's tools are not Claude tool calls, so the pane is the live view of what the provider is doing. Claude Code draws a pane it was not asked for only on terminals at least 144 columns wide; run `/agy-pane` to open it at any width. `/agy-pane off` closes it and keeps it closed for later runs in the session. `/agy:delegate` and direct CLI runs do not use the pane.

Each run in the pane has buttons:

- **Cancel** (while the run streams) writes the run's cancel file; the wrapper stops AGY and reports the run as `CANCELED` with its envelope and journal entry. If the child ignores it, the button becomes **Force stop**, which ends the process tree through `kill-pids --trusted`, refusing a PID that now belongs to another process.
- **Resume** (a finished run with a conversation id) puts a line in the prompt box that asks for the same subagent with `AGY resume: <conversation id>` at the start of its task; add the follow-up and press Enter. A pane button cannot start a subagent with text the person has not written yet, so nothing is sent until you submit. Where no prompt box takes the line, it is copied to the clipboard, or shown in a notice.
- **Details** shows one run: provider, model, mode and transport, token usage and the wrapper's budget (`budget` in the envelope or the live `budget` progress events), every recorded step (the last 40), policy decisions and violations, denied actions, warnings and changed files. When the envelope carries a unified diff (`changed_files.diff`), it is drawn as a diff of whole hunks, at most 6000 characters and 20 files, without any file a policy refused or a hunk cut short. **Back** returns to every run.

Lines are cut to the pane's width and buttons stack below 60 columns; the desktop app's widget seat shows run headers only.

`/agy-stats` (and `node scripts/agy.mjs stats`) summarizes the run journal without spending quota: counts by status, exit code, provider, model, mode and transport, median, p95 and longest duration, token usage and policy denials where the journal records them, and the latest failures. `--since 7d` (`<N>m`, `<N>h`, `<N>d`, `<N>w` or an ISO date) limits the window, `--cwd <dir>` the workspace, `--failures N` the failure list (default 10), and `--json` prints the summary as JSON. It reads at most the newest 4 MiB and 5000 entries of the journal, which holds no prompt or response text.

Native reviewers deliver findings and provider errors to the parent through `SubagentHandback`. If your host reports a missing handback, inspect `/agy-runs` before retrying. A completed subprocess may already have spent quota. Use the skill `/agy:delegate --read-only …` when starting a review on a host without native agents.

## Prerequisites

- **Node.js `>=22`** (standard library ESM only; zero npm dependencies)
- **Official Antigravity CLI (`agy`)**, authenticated interactively via `agy login`:
  - **Linux / macOS / WSL2:** `agy >=1.3.5` (WSL1 is unsupported for Auto mode)
  - **Windows:** `agy >=1.4.4` on Windows 11 24H2+ (OS build `>=26100` with the August 2026 cumulative update for native Auto mode)
- **Claude Code CLI** (`>=2.1.275` for plugin installation and `userConfig`; `v2.1.299+` non-`--safe-mode` with `$.process` for the Zero-Haiku Mod)
- **Git** (optional; required for `--diff` and workspace `changed_files` verification—checked by `doctor` under `git_check`)

Version thresholds in this documentation reflect `agy 1.5.24` and were rechecked against `agy 1.5.25` on Windows 11 on 2026-12-05, plus the upstream behavior documented at that date. Re-run `doctor` and the upstream release notes after a major `agy` upgrade; this project does not control `agy` releases or model entitlement.

## Known Limits

- **Auto mode is conditional.** `agy` decides availability by OS build, CLI version, account tier, and WSL version; the wrapper fails closed with exit `17` rather than falling back to another mode. Use `--read-only` where Auto is unavailable.
- **Not a sandbox.** Native Auto mode can read outside the workspace and perform VCS/additive writes. Reviews should use `--read-only` or `--isolated`; untrusted repositories belong in a VM or container.
- **ACP is Auto-only unless the client enforces.** `--read-only`, `--isolated`, `--diff`, and permission sync are refused with `--transport acp`. In Auto mode ACP ignores the session `--settings` policy and AGY's own `settings.json` deny/ask rules (measured on `agy 1.5.25`). Use stream-json with permission sync, or `--enforce client`, for runs that depend on permission enforcement.
- **Containment is opt-in and Linux-only.** `--contain bwrap` puts the whole CLI process under bubblewrap on a Linux or WSL2 host; Windows, macOS, WSL1 and hosts without bubblewrap or unprivileged user namespaces refuse the run with exit `17`. The network stays available, and the CLI's own state directory (for AGY `~/.gemini`) stays readable and writable inside the sandbox, sign-in tokens and conversation history included, so the agent the CLI runs can read them and send them out. See [OS containment](#os-containment).
- **Client enforcement audits writes after the fact.** Under `--enforce client` AGY asks before commands and some reads but never before file writes, so a write is checked once AGY reports it. A refused write stops the run and is restored from a copy taken before the run; the copy covers the workspace's tracked and untracked (not ignored) files up to 4 MiB each and 128 MiB in total, and a write outside the workspace or to an uncopied file is reported with `reverted: false`. Commands, which AGY does ask about, run in its terminal sandbox; `--allow-unsandboxed` lifts that requirement where the sandbox is unavailable.
- **Migration is intentionally conservative, but MCP configs travel.** Credential files and session transcripts are never read or copied; hooks stay disabled; permissions are review-only by default; repository-only allow rules are not merged user-wide. MCP server definitions, including any `env` values and HTTP headers written in `.mcp.json`, are copied because they are part of the server config — review them before applying and keep secrets in environment variables where possible.
- **Live coverage.** On Windows, the native reviewer and worker returned findings and edits, cancellation stopped a live child process, the local turn budget blocked a second dispatch, and a full user migration completed into a real AGY profile. Native researcher handbacks, stream-json permission enforcement, and end-to-end Linux/macOS/WSL2 runs still need live verification. [Results and outstanding tests](demos/live-review.md#live-coverage)
- **Headless Auto can report a false fallback.** On `agy 1.5.23`, `--mode auto` can print `--mode auto is not available for this account; continuing in the default mode` before sign-in completes, even when Auto works interactively and appears in `/config` (upstream issue #1787). The wrapper treats that warning as fatal (exit `17`) rather than continuing in the default mode, and no writes happen before the stop. On `agy 1.5.25` the documented workaround, `"agentMode": "auto"` inside `--settings` without `--mode auto`, ran without the warning and kept synced deny rules in force. It is opt-in as `auto_route: "settings"` (`--auto-route settings`): the wrapper still stops on any fallback wording, but the stream's init always reports `permission_mode: "request-review"`, so the applied mode cannot be proven and the envelope records `provenance.auto_mode_proof: "unverified"`. A separate direct ACP Auto run completed and wrote the requested contents in a disposable project. Auto runs withhold the task until the session's `init` event arrives; a fallback warning or non-`auto` init stops the tree before any prompt is sent, and the exit-17 result reports `prompt_dispatched` and `actions_before_kill`. For reviews, use `--read-only` on stream-json.
- **Budgets are best-effort.** `--max-tokens` and `--max-cost` are checked against the usage the CLI reports after each step, so the step that passes a limit has already been spent and a run can end above it by one step. The cost is an estimate at the vendors' API list prices in `models.json`, not a bill: AGY, ChatGPT and Copilot sign-ins are billed by subscription or quota. Runs whose CLI reports usage only after the turn (Codex, Gemini, and AGY over ACP, which client enforcement uses) refuse a token or cost budget instead of running without it. See [Budgets](#budgets).
- **Quota can arrive as assistant text.** On ACP, an exhausted account returned `Individual quota reached … Resets in …` as an ordinary message with `SUCCESS` status. The wrapper maps short quota-shaped responses to exit `10` (`QUOTA_EXHAUSTED`) instead of reporting them as a successful answer.

## Common Workflows

- **Scoped feature work (native Auto mode):**
  ```text
  /agy:delegate Implement input validation in src/parser.ts and add unit tests.
  ```
  Enforces `--mode auto`, snapshots git status before/after, and reports `changed_files` so Claude verifies every edit. In a git workspace `changed_files.diff` holds the run's changes to the files it touched, against the commit checked out before the run, redacted and cut to whole hunks of at most 20 files and about 6000 characters; files a policy refused are left out (git is never asked to diff them) and changes inside submodules are not listed, and a run that changed git configuration or attributes gets `diff_skipped` instead, because diffing would run the filters they select. Use `--agent <name>` for a native `agy` agent or `--sync-claude-permissions <off|deny-ask|all>` to sync translated Claude permissions into AGY's session-only `--settings` (allow rules that could reach more than Claude Code allows are refused with a warning; `--read-only` never widened).
- **Second-opinion diff review (`--diff`):**
  ```bash
  node ./scripts/agy.mjs run --diff main --cwd "$PWD"
  ```
  Implies `--read-only`, attaches a bounded diff against `main` (or the working tree), records `provenance.diff_summary`, and reviews for bugs and regressions.
- **Read-only research (`--read-only --allow-url`):**
  ```text
  /agy:delegate --read-only --allow-url Compare the ACP options documented at https://antigravity.google/docs/cli/acp
  ```
  Keeps writes and commands gated while allowing the `read_url(*)` permission. Available tools depend on the AGY session. A live web search completed, while an exact-page request on the same model produced no fetched content.
- **Stripped-context review (`--isolated`):**
  ```bash
  node ./scripts/agy.mjs run --isolated --prompt-file /tmp/review.md --cwd "$PWD"
  ```
  Implies `--read-only` (cannot combine with `--add-dir` or `--diff`), ignores project `.claude/settings*.json`, strips `.git`, `.claude`, `.gemini`, `.agents`, `AGENTS.md`, `CLAUDE.md`, and similar instruction files in a temporary copy, and deletes it on exit.
- **Agent Client Protocol (`--transport acp`):**
  ```bash
  node ./scripts/agy.mjs run --transport acp --prompt-file /tmp/task.md --cwd "$PWD"
  ```
  Runs `agy acp` (JSON-RPC 2.0 stdio via `scripts/lib/acp.mjs`) with progress tracking and local post-response `--json-schema` validation. **ACP is Auto-only:** `--read-only`, `--isolated`, `--diff`, and `--sync-claude-permissions` are refused (including when set via `userConfig.default_transport`), `agy:reviewer`/`agy:researcher` pin `stream-json`, and client-side permission prompts are rejected rather than auto-approved.
- **Client-side enforcement (`--enforce client`):**
  ```bash
  node ./scripts/agy.mjs run --transport acp --enforce client --answer-dir /tmp/agy-answers --prompt-file /tmp/task.md --cwd "$PWD"
  ```
  The deliberate exception to Auto-only ACP: the session runs in AGY's `default` mode and the wrapper decides every permission request AGY raises with your Claude Code rules (user and managed settings; repository allow rules stay review-only, repository deny and ask rules apply), answering `allow_once` or `reject_once` and never `allow_always`. A request no rule decides is emitted as a `permission_request` progress event and waits up to `--answer-timeout` seconds (default 120) for `<answer-dir>/<id>.answer` holding exactly one of the two random tokens the event carries in `answer_tokens` (`allow` or `deny`). The file is read once and removed; any other content, no answer, a timeout or no `--answer-dir` denies it. The tokens go only to the wrapper's stderr, so a program the agent started can rewrite the file to a deny but cannot forge an allow. In Claude Code the Mod asks you in the approval dialog. Writes are not asked by AGY, so each reported write is checked, judged by where it really lands through symlinks and junctions: one a deny or ask rule matches, an unmatched write outside the workspace, an unmatched write to a protected path (`.git`, `.claude`, `.gemini`, `.agents`, `.vscode`, `.idea`, `.husky`, `.githooks`, `.mcp.json`, `.envrc`, `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`) or a write that names no path kills the run, is reverted from the pre-run copy where possible, and exits `15` with `policy_violations` (`{tool, access, path|url|command, decision, rule, reverted}`). Any other unmatched write inside the workspace is allowed; allow a protected path with a rule such as `Edit(AGENTS.md)`. A read or fetch AGY runs without asking that a deny or ask rule covers also stops the run once it finishes; it cannot be undone. A command too long to show in full in the approval question (over 4000 characters) is refused instead of asked about, and a Claude settings file that exists but cannot be read stops the run before it starts. Commands run in AGY's terminal sandbox: the wrapper launches `agy acp --sandbox`, which keeps commands to the workspace, temporary directories and build caches and cuts off network access. AGY ignores the flag where the sandbox is unavailable and then stops offering `auto`, so a host or CLI without the sandbox (the Auto host checks, no `--sandbox` in `agy --help`, or a session without `auto`) fails closed with exit `17` unless `--allow-unsandboxed` accepts unsandboxed commands; `provenance.client_policy.terminal_sandbox` records `on` (inferred from AGY offering `auto` after `--sandbox`) or `unavailable`. A command that asks to bypass the sandbox (`BypassSandbox`) goes to the person even when an allow rule covers it, since the rule allows the command, not running it with full disk and network access. Set `userConfig.enforcement` to `client` to use it for `agy:general` and `agy:worker`.
- **Diagnostics, models, agents, conversations, and runs:**
  ```bash
  node ./scripts/agy.mjs models --refresh
  node ./scripts/agy.mjs agents
  node ./scripts/agy.mjs conversations list   # list | compact | clean
  node ./scripts/agy.mjs runs --cwd "$PWD" --status SUCCESS --limit 10
  node ./scripts/agy.mjs --version            # or <subcommand> --help [--json] [--pretty|--compact]
  ```
- **Dry-run-first migration (`scripts/migrate.mjs` / `/agy:migrate`):**
  By default, copies skills and converted agents into documented AGY directories (`~/.gemini/config/plugins/claude-user/skills/`, `plugins/claude-<slug>/skills/`, `claude-user/agents/`), while rules, `CLAUDE.md`, and `AGENTS.md` always use `@[...]` pointers. `--use-native-import` stages plugins through the official `agy plugin import claude`; `--experimental-json-registry` opts into live `skills.json`/`agents.json` pointers. `--only` limits the plan to named groups, `--status` inspects the manifest and backups, and `--restore` restores a backup dry-run-first. After a migration is applied, `--sync` plans only what changed in Claude Code since then with the recorded flags: new and changed sources are added or updated, unchanged files whose source is gone are removed after a backup, and a destination you edited is never overwritten unless `--take-source <path>` names it.
  ```bash
  # Inspect current manifest & available backups (read-only)
  node ./scripts/migrate.mjs --status

  # Turn 1: dry-run plan (--project implies --include-repos; --agents-mode implies --include-agents)
  node ./scripts/migrate.mjs --project "$PWD" --agents-mode convert --only skills,rules,agents

  # Turn 2: apply after reviewing planned_changes, compatibility_warnings, and plan_id
  node ./scripts/migrate.mjs --apply --plan-id <8-hex-id> --project "$PWD" --agents-mode convert --only skills,rules,agents

  # Later: bring Claude Code changes over (add --apply --plan-id <id> to execute)
  node ./scripts/migrate.mjs --sync

  # Opt in to live skills.json / agents.json pointers
  node ./scripts/migrate.mjs --experimental-json-registry --agents-mode link

  # Restore a backup snapshot or run surgical rollback (add --apply --plan-id <id> to execute)
  node ./scripts/migrate.mjs --restore <backup-id>
  node ./scripts/migrate.mjs --uninstall
  ```
  TTY output defaults to human-readable (`--json` forces JSON); non-TTY defaults to JSON (`--human` forces human-readable).

### OS containment

```bash
node ./scripts/agy.mjs run --contain bwrap --prompt-file /tmp/task.md --cwd "$PWD"
```

An outer boundary around the whole CLI process, on top of the CLI's own modes and sandbox; it applies to AGY on both transports, under client enforcement, to every `--provider`, and to `task --verify` commands when the task's runs are contained. On a Linux or WSL2 host with bubblewrap, the whole CLI process runs under bubblewrap with the workspace and `--add-dir` directories writable, the rest of the filesystem read-only, and an empty tmpfs over `/tmp`, `/var/tmp`, `/run`, `/mnt`, `/media`, `/home`, `/root` and the home directory, under `$HOME`, its real path and the account's home directory from the password database. Inside the home directory only the CLI's state is mounted back read-write (AGY and Gemini `~/.gemini`, Codex `$CODEX_HOME` or `~/.codex`, Copilot `$COPILOT_HOME` or `~/.copilot`, opencode's XDG data, state and cache directories). The configuration a later run loads is mounted read-only over it: AGY and Gemini `settings.json`, `trustedFolders.json`, `GEMINI.md`, `AGENTS.md`, `.env`, `antigravity-cli/settings.json` and `antigravity-cli/mcp_config.json`, and the `config/`, `commands/`, `extensions/`, `policies/`, `skills/`, `agents/` and `hooks/` directories; Codex `config.toml`, `AGENTS.md`, `AGENTS.override.md`, `hooks.json`, `rules/`, `prompts/`, `skills/`, `agents/`, `plugins/` and `packages/` (the standalone installer's releases); Copilot `config.json`, `mcp-config.json`, `copilot-instructions.md`, `agents/`, `skills/`, `hooks/`, `extensions/`, `installed-plugins/` and `pkg/`; opencode's whole config directory and the `bin/`, `plugin/` and `node_modules/` directories in its data and cache directories. A protected directory that does not exist yet gets an empty read-only tmpfs, so the agent cannot create it. A protected file that does not exist yet cannot be covered without leaving a file on the host, which the CLI would then read as empty JSON or TOML, so the wrapper moves one the run created out of the load path after the run: it renames the entry next to where it was with an `.agy-quarantined-<time>-<random>` suffix, makes it owner-only, warns `QUARANTINED CONFIGURATION` and lists `{path, moved_to}` in `provenance.containment.quarantined_config_files`. If a directory above the file became a link during the run, the link is moved instead. Rename the file back after inspecting it to keep it. The check cannot tell who created the file, so one the person, an uncontained run or the CLI itself on its first start wrote there while the contained run was going is moved aside too; of two contained runs that finish together, the first to rename it reports it. A file that cannot be moved stays in place, with `UNPROTECTED CONFIGURATION CREATED` and `created_config_files`. A CLI binary that lies inside a read-write state directory (Codex's standalone install under `~/.codex/packages/`) has the top-level directory of the state directory that holds it mounted read-only as well, so a contained agent cannot replace what a later run starts on the host; the CLI cannot update itself there during a contained run. The wrapper only names those paths for bubblewrap and renames a created file without opening it; it never reads or copies anything in them. The sandbox gets new user, PID, IPC, UTS and cgroup namespaces but shares the network, because the CLI needs its API. Paths keep their names inside, so tool calls, changed files and the ACP session need no translation.

A state directory named by the environment (`CODEX_HOME`, `COPILOT_HOME`, the `XDG_*` directories) must resolve, through links, to a directory strictly inside the real home directory that neither is, contains nor lies inside a credential location (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.claude`, `~/.kube`, `~/.docker`, `~/.netrc`, `~/.npmrc`, browser profiles, another provider CLI's state directory and others); a protected path that links out of its state directory is refused as well. Either refusal exits `17`. A workspace or `--add-dir` directory is refused with exit `1` when it is `/` or the home directory; is, contains or lies inside a state directory, a protected path or a credential location; is or contains `/tmp`, `/var/tmp`, `/run`, `/mnt`, `/media` or `/root`; or lies inside `/run` or `/root`. The read-only mounts also come after the writable ones. Directories below `/tmp` and `/mnt` (an `--isolated` copy, a repository on a Windows drive) stay allowed.

The sandbox gets an allowlisted environment, handed to bubblewrap as its own environment rather than on its command line, which other local users can read: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TERM`, `COLORTERM`, `NO_COLOR`, `FORCE_COLOR`, `LANG`, `LANGUAGE`, `LC_*`, `TZ`, the XDG directories, proxy variables, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`, the CLI's own variables (`CODEX_HOME`, `COPILOT_HOME`, `GH_HOST`) and those the provider adapter sets, with `TMPDIR=/tmp`. Tokens such as `GITHUB_TOKEN`, `AWS_*` and `NPM_TOKEN` do not reach it.

Before any turn starts, the wrapper resolves `bwrap` only from `/usr/bin`, `/bin`, `/usr/local/bin` and `/usr/sbin`, never from `PATH`: the file, its real path and their directories must be owned by root and not writable by group or others, and the real path is what runs. It then starts `true` under the same namespace flags. A host where any of that fails (no bubblewrap, WSL1, an AppArmor or sysctl policy against unprivileged user namespaces, a container) refuses the run with exit `17` and status `CONTAINMENT_UNAVAILABLE` instead of running uncontained. The recorded child PID is bubblewrap's: `--die-with-parent`, the new PID namespace and the wrapper's process-group kill stop every process inside, including ones that called `setsid`, on cancel, timeout, Auto fallback and policy stops. `kill-pid` stops a `bwrap` PID only with the `--started-at` time its run recorded, which the Mod sends, because bubblewrap may be another program's sandbox. `provenance.containment` records `{mode, binary, version, network, state_dirs}`, with `quarantined_config_files` and `created_config_files` when there are any, or `{mode: "off"}`.

An agent can write the workspace's `.git` directory, and git run on the host after the run would execute a filter, diff driver or hook configured there. For every run that is not isolated, contained or not, the wrapper records the repository's git configuration, attributes files, `.git` pointer and the entries of its hooks directories (`.git/hooks`, or the common git directory's for a linked worktree, and a configured `core.hooksPath`) before the run, with the guard `task` uses, and, under containment, mounts `.git/config`, `config.worktree` and `info/attributes` read-only inside the sandbox where they exist, the hooks directories inside the workspace read-only, or as an empty read-only tmpfs where one does not exist yet, along with each submodule's config and attributes under `.git/modules/`, its `.git` pointer file and its `.gitattributes` files (git commands that write the repository or submodule configuration fail there). After the run it calls git only with hooks, fsmonitor, external diff and textconv switched off and submodules ignored, so git never runs inside a submodule, and skips collecting changed files when any recorded file, any `.gitattributes`, any hook, or any submodule config or attributes file changed: `changed_files` then carries `skipped: true` and `git_config_changed`, and the wrapper warns. A workspace that was not a repository before the run gets no git calls after it.

`task --verify` commands of a contained task (`--contain bwrap` after `--`, or `userConfig.containment`) run under the same layout with the workspace writable. They see the system's programs and the workspace, not tools installed under the home directory (an nvm Node.js, `~/.cargo/bin`), so such a command fails instead of running uncontained. A task that is not contained runs its verify commands on the host, like any command the person runs.

Set `userConfig.containment` to `bwrap` to contain every run. Project settings cannot set it, and neither `--contain off` nor `CLAUDE_PLUGIN_OPTION_CONTAINMENT=off` lowers a `bwrap` from user settings. That is no boundary against whoever controls the wrapper's environment: `CLAUDE_CONFIG_DIR` or `CLAUDE_AGY_HOME` pointed at another directory selects other user settings, so a caller who can set environment variables can run uncontained. Docker is not offered: the CLI would need its sign-in baked into image layers (the wrapper scrubs API keys and never mounts credential directories), stopping the `docker run` client does not stop the container, and the wrapper's version, Auto and capability checks would examine the host binary instead of the one in the image.

Limits: tools the agent runs from the home directory (`~/.local/bin`, `~/.cargo/bin`, an nvm install other than the CLI's own Node.js) and the user's `~/.gitconfig` are hidden; local network services, including abstract-namespace Unix sockets, stay reachable; the CLI's own sign-in tokens and conversation history are readable by the agent it runs, and the shared network lets it send them anywhere; a protected configuration file that does not exist yet can be created during the run and is moved aside only afterwards, together with any file another process wrote at that path meanwhile; the empty directory bubblewrap creates on the host as the mount point for a missing protected directory or a missing `.git/hooks` stays after the run, because removing it could detach the mount of a concurrent run; the repository's hooks directory and a `core.hooksPath` directory inside the workspace are read-only, so a step that writes hooks there, such as husky's install, cannot write them inside the sandbox, while tracked scripts those hooks call (`.husky/pre-commit`) stay writable; a mount protects a link's target but not the link, which the agent could replace, so a run is refused with exit `17` when protected configuration or a directory above it is a symbolic link inside the state directory (a dotfiles manager's linked `~/.codex/config.toml`: copy the file over the link, or use the manager's copy mode), when the CLI is started through a link at the top of its state directory (start it by its real path), or when a hooks directory, `core.hooksPath`, `.git` or another protected git file is or lies below a link inside the workspace (for a linked `.git/hooks`, remove the link and run `git config core.hooksPath <directory>`; husky's `.husky` and `.husky/_` are real directories and are not affected); and writes to the workspace, instruction files and `.gitattributes` included, persist. The boundary has been checked on WSL2 with bubblewrap 0.11.1 and the test CLI (workspace writes, hidden home and `/run`, read-only and missing configuration, the filtered environment, a nested bubblewrap sandbox, kills reaching `setsid` processes); no run has been made with a Linux AGY build, so an AGY build that keeps state outside `~/.gemini` would not find it, and Copilot has not been run with its `config.json` read-only.

### Budgets

```bash
node ./scripts/agy.mjs run --prompt-file /tmp/task.md --cwd "$PWD" --max-tokens 400000 --min-quota 20
```

- `--max-tokens <N>` stops the run once its input, output and thinking tokens pass `N` (cache reads are reported, not counted). AGY on stream-json reports usage after every agent step, Copilot after every model request and opencode after every step; the wrapper stops the process tree as soon as a report passes the limit, like the stall watchdog, and exits `18` (`BUDGET_EXCEEDED`). The conversation can be resumed with `--resume <id>`.
- `--max-cost <usd>` does the same with an estimated cost: tokens times the `price_usd_per_mtok` (`input`, `output`, optional `thinking` and `cache_read`, in US dollars per million tokens) of the model's family in `scripts/lib/orchestrate/models.json`. The shipped families carry the vendors' API list prices: Gemini 4 Hydrogen, Carbon and Neon from the Gemini API paid Standard tier, Claude Sonnet 5.5 and Opus 5.5 from the Claude API standard prices, each with the input, output, thinking (billed as output) and cached-input rate. AGY's model list names each slug by the vendor's model (`gemini-4-neon-high` is Gemini 4 Neon at high effort), and effort changes how many thinking tokens a turn uses, not the rate. A signed-in AGY, ChatGPT or Copilot account draws on a subscription or quota, so the figure is a yardstick at list price, not what the account is charged; the envelope says so in `budget.price` (`basis: "api_list_price"`, `api_model`, `price_url`, `price_checked`, `note`). Cache writes, Priority or Batch tiers and regional premiums are not modelled. Every price needs a `price_source` (`model`, `api_model`, `tier`, an `https` `url` of the vendor's pricing page and the `checked` date as `YYYY-MM-DD`), or the cost table is refused. A model no family prices, such as AGY's orchestrator models, is refused (exit `1`) rather than guessed.
- `--min-quota <percent>` refuses to start (exit `18`) when the remaining quota of the model's group is below it. It reads the quota that `quota` (`/agy-quota`) and `route` cache, up to an hour old (`quota.budget_cache_seconds`), and makes no quota call itself. Without `--model` or `default_model` the CLI's default model is not known before the turn, so every quota group of the provider's families in `models.json` is checked (`budget.quota.groups_checked`) and the lowest decides. Unknown quota (nothing cached, a cache older than the limit, a group the cache has no figure for, or a model or provider without a quota group) refuses the run too, whether the minimum came from `--min-quota` or `min_quota`; the message says to refresh the cache with `/agy-quota` or lower the minimum. `--require-quota` is still accepted and changes nothing.
- Codex and Gemini report usage only when the turn has ended, and AGY over ACP reports it only in the prompt result (measured on `agy 1.5.25`), so `--max-tokens` and `--max-cost` are refused for them (exit `1`), including under client enforcement, which runs over ACP.

The envelope carries `budget: {limits, used, exceeded, live, price?, quota?}`; with `--stream-progress` each change is also an `AGY_PROGRESS {"event":"budget",...}` line. `exceeded` is `tokens`, `cost_usd`, `min_quota` or `null`, and `live: false` means no usage arrived while the turn ran. The `max_tokens`, `max_cost` and `min_quota` options set defaults; a flag can tighten them but not loosen them, and the tightest value wins when a flag repeats.

## Orchestration

Four subcommands build on `run`. Each one starts `node scripts/agy.mjs run` as a child process, so every `run` check (Auto fail-closed, flag rejection, permission sync, transport rules) still applies. Each prints one JSON envelope. Flags after `--` go to every child `run`, except those the subcommand sets itself (`--prompt*`, `--cwd`, `--resume*`, `--diff`, `--read-only`, `--isolated`, `--mode`, `--settings`); a `--model`, `--effort` or `--provider` given there takes precedence over routing.

- **`task`**: one delegated change with a handover bundle, verification and retries.
  ```bash
  node ./scripts/agy.mjs task --prompt-file /tmp/task.md --cwd "$PWD" --files src/parser.ts --with-diff \
    --verify "npm test" --retries 2 --rollback-on-fail -- --model gemini-4-carbon-medium
  ```
  The prompt is a bundle of the task, the repository's `AGENTS.md`, `CLAUDE.md` and `.claude/rules/*.md`, an optional `--summary-file`, the files named by `--files` (and with `--with-diff` the files touched against `--diff-base`, default `HEAD`), and a bounded diff. Each section has a size cap, the whole bundle fits `--budget-chars` (default 120000) with truncation noted, binary files and credential-like files (`.env`, keys, `.npmrc`, files under `.git`, `.ssh`, `.gemini` and similar) are skipped, secrets are redacted, and every path must stay inside the workspace. After each run the `--verify` commands run in order. They are tokenized like permission rules, so shell chaining, pipes, redirection and substitution are refused; each runs without a shell, with a timeout (`--verify-timeout`, default 600 s) and bounded output. A failure resumes the same conversation (`--resume`) with the failing output appended, up to `--retries` (default 1, at most 5). `--rollback-on-fail` snapshots the tree first and restores it when verification still fails; it refuses a dirty tree unless `--allow-dirty`. The envelope reports `attempts`, `verification`, `changed_files`, `diff_stat` and a `review_request` block for Claude to check the result. Exit `0` on success, `2` (`VERIFY_FAILED`) when verification still fails, or the run's own exit code. `--dry-run` writes the bundle and prints the run arguments without starting AGY.
- **`fanout`**: independent tasks in parallel, each in its own git worktree.
  ```bash
  node ./scripts/agy.mjs fanout --tasks tasks.json --cwd "$PWD" --concurrency 2 --merge-plan
  ```
  `tasks.json` is an array (or `{ "tasks": [...] }`) of up to 16 objects with `id`, exactly one of `prompt` and `prompt_file` (relative to the tasks file), and optional `files`, `verify`, `retries`, `model`, `effort` and `provider`. Each task runs as a `task` in a worktree under the plugin cache, and its result is committed to `agy/fanout/<run-id>/<task-id>` without hooks. Nothing is merged: `--merge-plan` computes a merge order and the conflicts of each step and each pair with `git merge-tree --write-tree`, without changing a ref. Worktrees of successful tasks are removed unless `--keep`; a failed task keeps its worktree for inspection. Status is `SUCCESS`, `PARTIAL` or `FAILED` (exit `2` unless every task succeeded).
- **`review`**: the same bounded diff reviewed read-only by several models.
  ```bash
  node ./scripts/agy.mjs review --diff main --reviewers gemini-4-neon-high,gemini-4-carbon-high --focus "error handling"
  ```
  Reviewers are `model` or `provider:model`, at most six. Each reviewer runs `run --read-only` with a JSON schema for `{findings:[{file,line,severity,summary}]}`. Findings on the same file within three lines from different reviewers are reported as `agreements`, the rest as `single_reviewer`, and agreements with different severities also as `severity_conflicts`. An unchanged tree returns `NO_CHANGES` without starting a run.
- **`route`**: picks a model for a task.
  ```bash
  node ./scripts/agy.mjs route --task "Fix the failing parser tests" --json
  ```
  Classifies the task as `review`, `research`, `implement`, `refactor`, `test-fix` or `docs`, then takes the first preferred model family in `scripts/lib/orchestrate/models.json` whose quota group has room. Quota comes from the zero-quota `quota` command, cached for ten minutes. Low quota lowers the effort, and an exhausted group moves to the next family. Exit `10` when no family has quota. `task --route auto` and `fanout --route auto` apply the route unless `--model` is given.

`task --context-mcp` writes the bundle's metadata to a task context file and runs over ACP with `scripts/context-mcp.mjs` attached to the session as a read-only stdio MCP server. The server offers `get_project_rules`, `get_diff`, `read_file`, `search_files` (literal text only; a regular expression could stall the single-threaded server) and `get_task_context` over the same containment, credential-file and size rules as the bundle, and refuses `get_diff` once the repository's git configuration differs from when it started. AGY 1.5.25 attaches session `mcpServers`, lists the tools as `mcp_<server>_<tool>` and asks the client before each call, even in Auto mode. The run answers `allow_once` only for the read-only tools of the server it attached itself, under a per-run name (`claude-agy-context-<8 hex>`); every other client prompt in Auto mode is still rejected. Under `--enforce client`, `read_file` is judged by the Read rules like any read, `get_task_context` and `get_project_rules` are allowed, and `search_files` and `get_diff` are decided like any other request. The task context is served only from the `task-context.json` that `task` wrote into its own `claude-agy-task-*` temporary directory and only while it still has the SHA-256 recorded when `task` wrote it; a `CLAUDE_AGY_CONTEXT_MCP` value naming any other file attaches no server.

`task`, `fanout` and `review` accept `--budget-tokens <N>` and `--budget-cost <usd>` for all their child runs together. Each child starts with a share of what is left as its own `--max-tokens`/`--max-cost` (a fanout task as its own `--budget-*` for its attempts); children that start at the same time split it, and a child's unused share returns when it ends. Once the budget is spent no further attempt, task or reviewer starts: they are listed under `budget.skipped` and as `NOT_STARTED`. `task` exits `18` when its budget ran out, `fanout` when a task the budget stopped or never started kept it from succeeding, and `review` when the budget left no reviewer with an answer; a review that still has answers exits `0` with status `PARTIAL`. A child can overshoot its share by its last step, so the total can too. The envelope's `budget` reports `limits`, `used`, `remaining`, `exhausted` and `children_stopped`. A child whose usage cannot be read, because it was killed or crashed, counts as having spent its whole share, marked with `usage_incomplete` (and `cost_incomplete` for a cost budget), so retries of a failing child cannot each spend a share. `task --context-mcp` needs ACP and so refuses a budget.

Limits:
- Verify commands run code the agent may have written, with your user's rights and without a sandbox.
- Git runs with the repository's hooks, fsmonitor, and diff and merge drivers off, and never inside a submodule: status and diff ignore submodules, and snapshots record each submodule by the commit checked out in it. Before `task` or `fanout` touches a tree after the agent ran, it compares the repository and worktree config, the files those include (and the files those include in turn), `info/attributes`, every `.gitattributes`, the worktree's `.git` pointer, the entries of the hooks directories (`hooks/` and a configured `core.hooksPath`), and each submodule's config, `info/attributes`, `.git` pointer and `.gitattributes` files with their hashes from before the run. Any change refuses the rollback and the diff and is reported as `git_config_changed`; restore such a tree by hand. Your global git configuration is still read.
- Over ACP, the host's permission sync must be off (`--sync-claude-permissions off`); otherwise use `--auto-route settings` on stream-json.

## Providers

`run` drives AGY by default. `--provider <id>` (or `userConfig.default_provider`) runs the same task through another coding CLI instead, with the same envelope, exit codes, journal, progress stream, cancellation, Mod roles and pane. Each provider runs in its own read-only mode or in its own sandboxed write mode; the wrapper builds every safety-relevant flag itself, and a mode a CLI cannot enforce is refused (exit `17` for write runs, `1` for read-only) instead of being started without that protection.

```bash
node ./scripts/agy.mjs run --provider codex --read-only --prompt-file /tmp/review.md --cwd "$PWD"
node ./scripts/agy.mjs doctor --provider gemini     # binary, version, flags each mode needs; no quota
node ./scripts/agy.mjs models --provider opencode   # codex and opencode can list models
```

`models --provider codex` prints Codex's model catalog (`codex debug models`), which is not checked against the models the signed-in account may use: the envelope carries `catalog.account_checked: false` and a warning, and a listed model the account's plan does not include is refused at run time with `model_not_in_accessible_catalog` (exit `14`, with a hint that the account cannot use it).

| Provider | CLI and transport | Read-only mode | Write mode | Permission sync / client enforcement | Live status (Windows 11, 2026-12-06) |
| --- | --- | --- | --- | --- | --- |
| `agy` (default) | `agy` 1.5.x, stream-json or ACP | Plan mode plus generated `--settings` | Native Auto mode (not an OS sandbox) | Yes / yes | Read-only reply on `gemini-4-hydrogen-low` |
| `codex` | `codex exec --json` 0.124 to 0.174 | `--sandbox read-only`, exec-policy rules ignored; on Windows the unelevated Windows sandbox | `--sandbox workspace-write` without network; on Windows the unelevated Windows sandbox | No / no | Signed in (0.124); the account refused every model tried with `model_not_in_accessible_catalog` (exit `14`) |
| `gemini` | `gemini --output-format stream-json` 0.39 | Default approval mode plus an admin-tier policy that allows only read tools | `auto_edit` inside the CLI sandbox (Docker, Podman or Seatbelt); refused by the CLI where none can start | No / no | Not signed in for headless use (exit `11`) |
| `copilot` | `copilot -p --output-format json` 1.0 | Only `view`, `grep`, `glob` available; write, shell and memory denied | `--sandbox` with write and shell allowed; refused on builds without `--sandbox` (1.0.91 has none) | No / no | Read-only reply with `--model auto` |
| `opencode` | `opencode run --standalone --format json` 2.0 | Project configuration off; policies deny every tool except read, glob, grep | Refused: opencode has no OS sandbox | No / no | Read-only reply on `opencode/big-pickle` |

The exact CLI builds the wrapper was checked against, the safety-relevant flags each one exposes and the known upstream issues are in [docs/compatibility.md](docs/compatibility.md), generated from the capability canary's baseline (see [Testing](#testing)).

- **Forbidden flags.** Each provider's bypass flags are refused with exit `1` wherever they appear on the wrapper command line or in a slash command: for example `--dangerously-bypass-approvals-and-sandbox`, `--full-auto`, `--sandbox`, `--config`, `--approve-for-me`, `--dangerously-bypass-hook-trust`, `--trust`, `--worktree` (codex), `--yolo`, `--approval-mode`, `--admin-policy`, `--allowed-tools` (gemini), `--allow-all*`, `--allow-tool`, `--available-tools`, `--autopilot` (copilot) and `--auto`, `--dangerously-skip-permissions` (opencode). The full lists are in `scripts/lib/providers/forbidden-flags.mjs`.
- **Signed-in account only.** Runs use the account the CLI is signed in with. The wrapper removes ambient API keys and the provider's bypass switches from the child environment (`OPENAI_API_KEY`, `CODEX_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GH_TOKEN`, `GITHUB_TOKEN`, `COPILOT_GITHUB_TOKEN`, `COPILOT_ALLOW_ALL`, `OPENCODE_PERMISSION`, and others per provider) and never starts a sign-in: a Gemini run that reaches the manual sign-in prompt is stopped as `AUTH_REQUIRED`. `doctor --provider` lists the variables it would remove.
- **Workspace configuration cannot start processes.** A repository's own CLI configuration never runs code in a provider run. Gemini read-only runs block every MCP server with `--allowed-mcp-server-names` set to a random name, and point `GEMINI_CLI_SYSTEM_SETTINGS_PATH` at a generated copy of the machine's system settings that turns hooks, tool discovery and call commands, IDE mode and telemetry off; a `.gemini/settings.json` with `context.includeDirectories` refuses the run. A project `.env` or `.gemini/.env` that sets any variable refuses Gemini runs in both modes, since the CLI copies it into its own environment and its tools' (`SANDBOX=1` from it even skips the write sandbox). Every provider run also drops `LD_*`, `DYLD_*`, `RIPGREP_*`, `GIT_*`, `BASH_ENV`, `ENV`, `SANDBOX*` and `SEATBELT_*` from the ambient environment. opencode runs set `OPENCODE_DISABLE_PROJECT_CONFIG`, which skips `opencode.json` and `.opencode/` (MCP servers, plugins, commands). Codex runs are refused when the workspace or a parent has `.codex/config.toml`, `.codex/hooks.json`, exec-policy rules in `.codex/rules/` (an `allow` rule runs a command outside the sandbox) or agent roles in `.codex/agents/`, and Copilot runs when the repository has `.mcp.json`, `.github/mcp.json`, `.lsp.json`, `.github/lsp.json`, `.github/hooks/`, `.github/extensions/`, or hooks or plugins in `.github/copilot/settings*.json` or `.claude/settings*.json`: those CLIs load them in trusted folders, start them outside the command sandbox, and keep the trust decision in user configuration the wrapper does not read. Refusals exit `17` before the CLI starts. `doctor --provider` and `models --provider` run the CLI's version, help and listing commands from a new empty directory, with the run's environment and opencode's project configuration off, and AGY's own version, help, `/config`, `models`, quota, `agents` and `conversations` commands run from a new empty directory as well. The dropped loader variables are never passed through: a CLI that needs `LD_LIBRARY_PATH` or `DYLD_LIBRARY_PATH` to start fails with exit `13` and a message naming them, and has to be installed so that it finds its libraries on its own (an rpath or the system library path).
- **Read-only runs are watched.** A write-capable tool call in a read-only run stops the process tree with exit `15`. A resume that lands in a different session than the one requested stops with exit `1` (codex and opencode start a new session silently otherwise).
- **AGY-only options.** `--transport acp`, `--sync-claude-permissions`, `--enforce client` on write runs, and `--agent` are refused for other providers rather than dropped; `--effort` works where the CLI has an equivalent (codex, copilot). The `default_model`, `default_effort`, `default_agent` and `default_transport` settings apply to AGY only. `--resume-last` resumes the last journaled session of the same provider, and refuses one whose id is not a plain conversation id.
- **In Claude Code.** Put `AGY provider: <id>` on its own line at the start of an Agent task, before or after `AGY model: <name>` and `AGY resume: <conversation id>`. Reviewer and researcher run the provider's read-only mode; general and worker run its write mode or are refused where it has none. The badge, spinner, footer and pane show `AGY <role> via <provider>`.

## Plugin Configuration (`userConfig`)

Configure defaults during plugin setup or in Claude Code settings via `.claude-plugin/plugin.json` (`19` options):
`default_provider` (`agy` default, or `codex`, `gemini`, `copilot`, `opencode`), `default_model`, `default_effort`, `default_transport` (`stream-json` default; `acp` is Auto-only and incompatible with read-only or permission sync), `timeout`, `stall_timeout` (`number`, default `900`), `digest_warn_chars` (`number`, default `12000`), `default_redact`, `default_journal`, `default_agent`, `native_turn_limit` (`number`, default `0`, disabled; valid range `0..10000`), `sync_claude_permissions` (`"off" | "deny-ask" | "all"`, default `"off"`), `enforcement` (`"agy"` default, or `"client"` for client-side enforcement of Auto roles over ACP), `auto_route` (`"flag"` default, or `"settings"` to request stream-json Auto through `agentMode` in the generated `--settings`), `containment` (`"off"` default, or `"bwrap"` to run every CLI under bubblewrap on Linux and WSL2), `permission_answer_timeout` (`number`, seconds, default `120`, range `1..3600`), and the per-run budgets `max_tokens` (`number`, `0` disabled, up to `1000000000`), `max_cost` (`number`, US dollars, `0` disabled) and `min_quota` (`number`, percent, `0` disabled, up to `100`); see [Budgets](#budgets). `native_turn_limit` is a local per-Claude-session reservation budget: each new or resumed `(agentId, turnId)` provider turn counts once, including concurrent dispatches; replayed steps do not. When capped, the parent receives the exact local `used/limit` reservation and an explicit `provider: not_launched` status. Provider quota is independent and remains unknown until `/agy-quota`. Permission bypasses are never configurable.

Run `claude plugin configure agy@claude-agy` to list these options, and add `--values-stdin` with a JSON object to save values; the same values are accepted through `CLAUDE_PLUGIN_OPTION_*` variables.

**Precedence (highest to lowest):** Explicit CLI flags -> `CLAUDE_PLUGIN_OPTION_*` env vars -> Project `.claude/settings*.json` (`pluginConfigs["agy@..."].options`) -> User `~/.claude/settings.json` `pluginConfigs` -> Built-in defaults.

Project settings cannot widen what a run may do: a repository's `.claude/settings*.json` cannot set `default_provider`, `sync_claude_permissions`, `default_transport`, `enforcement`, `auto_route` or `containment`, nor `default_agent` (an agent the repository defines would become the default), `default_model` or `default_effort` (it could pick the most expensive model and effort for every run). It can turn `default_redact` and `default_journal` on but not off, can shorten `timeout`, `stall_timeout` and `permission_answer_timeout` but not lengthen, clear or disable them (a `stall_timeout` of `0` is ignored), can lower `max_tokens` and `max_cost` and raise `min_quota` but not loosen or clear them, and its `permissions.allow` rules are reported for review rather than passed to AGY. Project `deny` and `ask` rules still apply. A warning names each ignored key.

Configured client enforcement and permission sync are floors, like containment and budgets: `--enforce agy` cannot lower `enforcement: "client"` (except on a read-only run, which never uses client enforcement), and `--sync-claude-permissions` cannot lower `sync_claude_permissions` for an AGY run (`off` < `all` < `deny-ask`, since `all` adds allow rules). Both are usage errors that name the configured value, and the same holds for flags passed through `task`, `fanout` or `review` after `--`. Other providers cannot apply synced rules, so `--sync-claude-permissions off` is accepted together with a non-AGY `--provider` (or `default_provider`), and under client enforcement, which applies the rules itself. `CLAUDE_PLUGIN_OPTION_ENFORCEMENT` and `CLAUDE_PLUGIN_OPTION_SYNC_CLAUDE_PERMISSIONS` may raise but not lower a value from user settings.

## Exit Codes & Troubleshooting

| Exit | Status | Cause & Resolution |
| --- | --- | --- |
| `0` | `SUCCESS` | Completed; inspect `changed_files` and run project tests. |
| `1` | `USAGE_ERROR` | Rejected flag/config, bad `--json-schema`, active conversation lock, or unsafe path. Fix input and retry. |
| `2` | `AGY_FAILED` | Generic failure, `HOST_SANDBOX_DENIED`, `SCHEMA_VALIDATION_FAILED`, or `EXTERNAL_KILL_OR_OOM` (137). Run `doctor`. |
| `3` | `EMPTY_RESPONSE` | `agy` exited `0` without output. Narrow scope and retry once. |
| `10` | `QUOTA_EXHAUSTED` | Antigravity quota or spend cap exhausted for the requested model group, including quota text returned as an assistant message. Stop retrying; check `quota` and switch models if another group has capacity. |
| `11` | `AUTH_REQUIRED` | Session unauthenticated. Run `agy login` interactively (follow any returned `auth_url`). |
| `12` | `TIMEOUT` | Hit `--timeout`, `--stall-timeout`, or `print_timeout`. Resume with `--resume <id>` or raise timeout. |
| `13` | `AGY_MISSING` | Binary missing, `.cmd`/`.bat` shim on Windows, Windows `agy.exe` interop in WSL, or a CLI the dynamic loader could not start without `LD_*`/`DYLD_*`. Install native binary or fix its library path. |
| `14` | `MODEL_UNAVAILABLE` | Model unavailable for account. Check `available_models` or `models --refresh`. |
| `15` | `PERMISSION_DENIED` | Action blocked (`denied_actions` or headless soft denial). Narrow scope or review policy. |
| `16` | `CLI_FLAG_ERROR` | Unsupported flag or missing `--settings` capability for `--read-only`/permission sync. Run `doctor`. |
| `17` | `AUTO_UNAVAILABLE` | Auto unsupported on OS/WSL1/CLI/account or fallback detected before step 1. Use `--read-only` or upgrade. Status `CONTAINMENT_UNAVAILABLE`: `--contain bwrap` on a host without a root-owned bubblewrap or user namespaces, or with a CLI state directory outside the home directory or on a credential location; the run did not start. |
| `18` | `BUDGET_EXCEEDED` | The run passed `--max-tokens` or `--max-cost` and its process tree was stopped, or `--min-quota` refused to start it because the quota was below the minimum or unknown. Resume with `--resume <id>` under a larger budget, wait for quota, or refresh it with `/agy-quota`. `task`, `fanout` and `review` exit `18` when their shared budget stopped them short (a review only when no reviewer answered). |
| `130` | `CANCELED` | Terminated via `SIGINT`/`SIGTERM` or `--cancel-file` (or Mod `turn.complete`/`session.end`). |

## Platform & Security Boundaries

- **Plugin trust:** The Mod (`hooks/register.mjs`) runs in your Claude Code session with your permissions: it reads settings, spawns `node` and `agy`, and writes local state under the cache directory. It opens no sockets of its own, but the spawned `agy` process makes authenticated Google requests. Read the module before installing, and disable the plugin if you do not want that behaviour.
- **Fail-closed Auto mode:** Refuses `--dangerously-skip-permissions`, `--yolo`, `--settings`, and non-`auto` `--mode`; only the wrapper generates `--settings`. Terminates the process tree with exit `17` if `agy` falls back from Auto mode before step 1, on either Auto route.
- **Other providers fail closed too:** Each provider's approval, sandbox and tool-restriction bypasses are refused with exit `1`, and a read-only or write mode the installed CLI cannot enforce (a missing flag, no OS sandbox) is refused before the CLI starts. See [Providers](#providers).
- **Not a full OS sandbox:** When the account and platform make Auto mode available, native `agy` can read outside the workspace and perform VCS/additive writes. Use `--read-only` or `--isolated` for reviews, and run untrusted repositories inside an external VM or container. On Linux and WSL2, `--contain bwrap` adds a filesystem and process boundary around the CLI but not a network one, and shares the kernel with the host; see [OS containment](#os-containment).
- **ACP & Schema boundaries:** `--transport acp` is Auto-only (client permission prompts are rejected) except under `--enforce client`, where the client answers each prompt once from the Claude Code rules or the person and stops the run on a refused write. `--json-schema` validates bounded schemas locally and rejects `$ref`, `if`/`then`, `not`, `patternProperties`, `uniqueItems`, `multipleOf`, `minProperties`/`maxProperties`, `dependencies`, tuple `items`, and other keywords it cannot enforce pre-dispatch.
- **Migration safety:** Dry-run by default with SHA-256 `plan_id` confirmation; `hooks.proposed.json` stays `"enabled": false`; real-parent containment skips escaping symlinks/junctions; project MCP stays in `<repo>/.agents/mcp_config.json`; project/local plugins are never promoted globally; repository-only `allow` rules stay review-only instead of merging user-wide; restore plans bind each file's hashes, owning root, and mode and re-check them before writing; the manifest and backups are treated as untrusted, so uninstall, restore and `--sync` touch only migration destinations (the AGY configuration and settings file, a repository's `.agents/` and `AGENTS.md`) and never write through a symlink or junction; the manifest carries an HMAC whose owner-only key lives outside `~/.gemini`, and when it does not verify `--sync` treats every destination that differs from the new conversion as a conflict needing `--take-source` and the dry-runs report `manifest_integrity: "unverified"`; restore and uninstall copy a backup back only when it matches the hash the signed manifest recorded for it.
- **Windows:** Native Auto requires `agy >=1.4.4` on Windows 11 24H2+ (build `>=26100` + August 2026 UBR; `doctor` inspects OS build via `os.release()`). `.cmd`/`.bat` shims are refused; `agy v1.5.8+` uses exact full-line or `regex:` matching for `command()` rules.
- **Linux & WSL:** Native Auto requires unprivileged user namespaces (supported on WSL2 unless restricted; **not supported on WSL1**). Inside WSL, install native Linux `agy` and prefer Linux-native paths (`~/...`) over `/mnt/*`.
- **What leaves your machine:** The plugin starts your authenticated AGY CLI. The task prompt and any diff supplied with `--diff` become input to AGY, or to the provider CLI and its service when `--provider` names another one. Read-only mode restricts actions but still lets the agent read project context.
- **What stays in the local journal:** By default the plugin records the workspace path, run and conversation IDs, model, status, timing, and a short error when present. Use `--no-journal` for a run or turn off `default_journal` in plugin settings. For a public issue, use `/agy-doctor --support` to generate a report without local paths.
- **Credentials & redaction:** Never reads `~/.gemini` OAuth tokens or `~/.claude` credentials; scrubs ambient API-key env vars (`GEMINI_API_KEY`, `GOOGLE_API_KEY`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, etc.) before spawning `agy`. Pass `--redact` for best-effort output scrubbing and `--nonce-fence` for response delimiter fencing.

## Update, Uninstall & Cache Cleanup

- **Update:** `claude plugin update agy@claude-agy` (restart Claude Code to apply), or `git pull` in a cloned plugin folder.
- **Uninstall:** `claude plugin uninstall agy@claude-agy`, or stop passing `--plugin-dir`. If you ran `/agy:migrate`, preview and apply rollback first:
  ```bash
  node ./scripts/migrate.mjs --uninstall
  ```
- **Persistent data cleanup:**
  - Plugin cache (models, `auto-probe.json`, `cli-capabilities.json`, journal, conversation locks):
    - **PowerShell:** `Remove-Item -Recurse -Force "$env:LOCALAPPDATA\claude-agy"`
    - **Bash:** `rm -rf "${XDG_CACHE_HOME:-$HOME/.cache}/claude-agy"`
  - Migration state (`manifest.json` and rollback backups), after any required rollback is complete:
    - **PowerShell:** `Remove-Item -Recurse -Force "$env:USERPROFILE\.gemini\.claude-agy-migrate"`
    - **Bash:** `rm -rf "$HOME/.gemini/.claude-agy-migrate"`
  - Migration manifest key, once the migration state above is gone:
    - **PowerShell:** `Remove-Item -Recurse -Force "$env:LOCALAPPDATA\claude-agy\migrate"`
    - **Bash:** `rm -rf "${XDG_STATE_HOME:-$HOME/.local/state}/claude-agy"`

## Testing

```bash
# Offline syntax, manifest, docs, and test suite (zero network, zero quota; runs in CI)
node scripts/check-syntax.mjs
node scripts/validate-manifest.mjs
node scripts/check-docs.mjs
node --test --test-concurrency=1 tests/agy-*.test.mjs tests/migrate-*.test.mjs tests/policy*.test.mjs tests/providers-*.test.mjs tests/orchestrate-*.test.mjs tests/context-*.test.mjs tests/mod.test.mjs

# Equivalent npm shortcuts (no dependencies are installed)
npm run check
npm test
```

Official skill validation: `skills-ref validate skills/delegate` passes. `skills-ref validate skills/migrate` reports only `disable-model-invocation`, the Claude Code extension that keeps migration user-invoked; the repository check enforces that intentional split rather than dropping the guard.

Opt-in live drift checks (`tests/live-drift.test.mjs`, requires authenticated `agy`, never run in CI):
- Zero-quota probes: `AGY_LIVE=1 node --test tests/live-drift.test.mjs` (PowerShell: `$env:AGY_LIVE='1'; node --test tests/live-drift.test.mjs; Remove-Item Env:AGY_LIVE`)
- Three quota-consuming turns (one each for read-only, Auto and ACP): `AGY_LIVE=1 AGY_LIVE_TURNS=1 node --test tests/live-drift.test.mjs`
- One quota-consuming permission probe against an existing deny rule: set `AGY_LIVE=1 AGY_LIVE_PERM=1 AGY_LIVE_PERM_COMMAND="echo AGY-PERM-MARKER"` and optionally `AGY_LIVE_PERM_TRANSPORT=acp` (default) or `stream-json`. The command must match a rule already in `~/.gemini/antigravity-cli/settings.json`; the test appends `> probe-output.txt` and fails if that file is created.

Capability canary (`scripts/canary.mjs`, zero quota unless `--turns` is given):

```bash
node scripts/canary.mjs                    # probe every installed CLI, compare with scripts/lib/compat/baseline.json
node scripts/canary.mjs --turns            # also one read-only AGY turn on gemini-4-hydrogen-low (spends quota)
node scripts/canary.mjs --update-baseline  # record the installed builds, then:
node scripts/gen-compat.mjs                # regenerate docs/compatibility.md
node scripts/canary.mjs --print-schedule   # print a schtasks or crontab line that runs it daily
```

The canary runs only `--version` and help commands (`agy --help`, `agy acp --help`, each provider's help) and reports, per CLI, version changes, flags that appeared or disappeared, and requirements a mode lost. It exits `16` when a CLI no longer has a flag a run mode depended on in the baseline, `2` for any drift under `--strict` or a failed `--turns` turn, and `0` otherwise; `--output <file>` keeps the JSON report. `--print-schedule` only prints the command: nothing registers a scheduled task. `scripts/check-docs.mjs` fails when `docs/compatibility.md` differs from what `scripts/gen-compat.mjs` generates.

## Documentation & Community

- [CHANGELOG.md](CHANGELOG.md) — Public release notes
- [docs/compatibility.md](docs/compatibility.md) — CLI versions tested, capabilities, supported modes and known issues (generated)
- [AGENTS.md](AGENTS.md) — Coding-agent and contributor architecture guide
- [skills/delegate/SKILL.md](skills/delegate/SKILL.md) & [skills/delegate/references/cli-and-docs.md](skills/delegate/references/cli-and-docs.md) — `/agy:delegate` reference & 1st-party doc index
- [skills/migrate/SKILL.md](skills/migrate/SKILL.md) & [skills/migrate/references/mappings.md](skills/migrate/references/mappings.md) — `/agy:migrate` asset mappings & rollback details
- [Live review and follow-up](demos/live-review.md) — Sanitized replay and a reproducible one-file example
- [Demo index](demos/README.md) — Six short recordings with fixtures and storyboards
- [SECURITY.md](SECURITY.md) — Security policy and private vulnerability reporting
- [CONTRIBUTING.md](CONTRIBUTING.md) — Development workflow and PR standards
- [SUPPORT.md](SUPPORT.md) — Where to ask questions or file issues
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) — Community conduct standards
- [LICENSE](LICENSE) — MIT License
