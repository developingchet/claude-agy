<p align="center">
  <img src=".github/logo.webp" width="176" alt="A cyan crystal suspended inside a gyroscope">
</p>

# `claude-agy` (`agy` Plugin for Claude Code)

[![CI](https://github.com/developingchet/claude-agy/actions/workflows/ci.yml/badge.svg)](https://github.com/developingchet/claude-agy/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org/)

Fail-closed, zero-dependency Claude Code plugin for delegating scoped engineering tasks and second-opinion reviews to Google's official Antigravity CLI (`agy`) in native Auto or read-only mode, plus dry-run-first config migration across Linux, macOS, WSL, and Windows.

This project is not affiliated with or endorsed by Google or Anthropic. It does not bundle or redistribute `agy`; it drives an existing installation, and every `run` consumes the user's own Antigravity quota.

![AGY reviewer finds the coupon bug, then AGY worker fixes it and proves the fix with a regression test](demos/review-to-fix.gif)

A read-only AGY reviewer finds the pricing bug, returns a regression test, and an AGY worker fixes it in a worktree. The six short demos reconstruct observed workflows; the [demo index](demos/README.md) links worker fix, review to fix, cancellation, budget guard, migration, and first five minutes. The [uncut live review](demos/live-review.md) has the original cast and reproduction steps.

## Quick Start

1. Install Node.js 22 or later and the official Antigravity CLI. In a terminal, run `agy --version` and sign in with `agy login`. [CLI installation guide](https://antigravity.google/docs/cli/tutorial/)
2. In Claude Code, run `/plugin install agy --marketplace developingchet/claude-agy`. Open a new session in a project with changes to review. The default settings work for a first review.
3. Run `/agy-doctor` to check the installation. This check uses no AGY quota.
4. Ask **“Have AGY review my current changes as a read-only subagent. Give me the most important bug with its file and line.”** The review uses your AGY quota.

A reviewer reply might say “`src/pricing.js:42` applies the coupon twice when the cart has two eligible items.” You can ask the same reviewer a follow-up.

If the Mod commands are unavailable, use `/agy:delegate Run AGY doctor and explain the result.` For the review, use `/agy:delegate --read-only Review my current changes.` [Troubleshooting](#exit-codes--troubleshooting)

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
| **Mod instant commands** (`/agy-status [cleanup|json]`, `/agy-pane [off]`, `/agy-stats [--since 7d] [--json]`, `/agy-doctor`, `/agy-models [--refresh]`, `/agy-quota`, `/agy-runs`, `/agy-agents`, `/agy-conversations <list\|compact\|clean>`) | Claude Code Mods (`v2.1.299+`) | Instant diagnostics, live Mod run tracking/cleanup, journal history and statistics, model/agent lists, and conversation maintenance | `0` Claude tokens; `0` AGY quota for `doctor`/`quota`/`status`/`runs`/`stats`/`agents` |
| **`/agy:delegate` skill** | Any Claude Code session | Reliable structured delegation, `--diff`, `--isolated`, `--json-schema`, and returning full responses cleanly (works without Mods and on hosts without native agents) | Normal Claude turn + AGY quota |
| **`/agy:migrate` skill** | Any Claude Code session | Two-turn dry-run-first migration of skills, commands, rules, `CLAUDE.md`, agents, MCP, and permissions, plus status, restore, and uninstall | Normal Claude turn (`scripts/migrate.mjs` itself is deterministic) |
| **Direct CLI** (`scripts/agy.mjs`, `scripts/migrate.mjs`) | Terminal / scripts / CI | Automation, scripted `--diff`/`--json-schema` checks, direct `doctor`/`quota`/`runs`, and standalone migration | `0` Claude tokens |

The first native AGY subagent dispatch opens an `AGY run` pane. It lists up to three runs, active ones first, each with its model, status, active tool and last 12 steps (tool calls, subagent counts and mode), updating from the same progress stream as the subagent badge. AGY's tools are not Claude tool calls, so the pane is the live view of what AGY is doing. Claude Code draws a pane it was not asked for only on terminals at least 144 columns wide; run `/agy-pane` to open it at any width. `/agy-pane off` closes it and keeps it closed for later runs in the session. `/agy:delegate` and direct CLI runs do not use the pane.

Each run in the pane has buttons:

- **Cancel** (while the run streams) writes the run's cancel file; the wrapper stops AGY and reports the run as `CANCELED` with its envelope and journal entry. If the child ignores it, the button becomes **Force stop**, which ends the process tree through `kill-pids --trusted`, refusing a PID that now belongs to another process.
- **Resume** (a finished run with a conversation id) puts a line in the prompt box that asks for the same subagent with `AGY resume: <conversation id>` at the start of its task; add the follow-up and press Enter. A pane button cannot start a subagent with text the person has not written yet, so nothing is sent until you submit. Where no prompt box takes the line, it is copied to the clipboard, or shown in a notice.
- **Details** shows one run: model, mode and transport, token usage and the wrapper's budget (`budget` in the envelope or the live `budget` progress events), every recorded step (the last 40), policy decisions and violations, denied actions, warnings and changed files. When the envelope carries a unified diff (`changed_files.diff`), it is drawn as a diff of whole hunks, at most 6000 characters and 20 files, without any file a policy refused or a hunk cut short. **Back** returns to every run.

Lines are cut to the pane's width and buttons stack below 60 columns; the desktop app's widget seat shows run headers only.

Use `/agy-status` to see current work and cumulative native session usage.
The pane keeps up to 50 detailed records, retaining active or unresolved runs even
above that limit. Totals include completed turns after eviction and follow-ups on
the same agent. `/agy-status json` shows counts with measured tokens and estimated
prices. Missing measurements stay unknown. Sessions upgraded in place cannot recover
details already evicted by older versions.

Use `/agy-runs --incomplete` to find interruptions and `/agy-runs --id ID` to inspect
a journal entry. The journal stores outcomes without answer transcripts. A RUNNING
entry may still be active. Check `/agy-status` and local changes before resuming.
`/agy-status cleanup` attempts to stop **all** tracked active and orphaned runs.
A stop remains unresolved until confirmed. Recovery never starts a paid run automatically.

`/agy-stats` (and `node scripts/agy.mjs stats`) summarizes the run journal without spending quota: counts by status, exit code, model, mode and transport, median, p95 and longest duration, token usage and policy denials where the journal records them, and the latest failures. `--since 7d` (`<N>m`, `<N>h`, `<N>d`, `<N>w` or an ISO date) limits the window, `--cwd <dir>` the workspace, `--failures N` the failure list (default 10), and `--json` prints the summary as JSON. It reads at most the newest 4 MiB and 5000 entries of the journal, which holds no prompt or response text.

Native reviewers deliver findings and AGY errors to the parent through `SubagentHandback`. If your host reports a missing handback, inspect `/agy-runs` before retrying. A completed subprocess may already have spent quota. Use the skill `/agy:delegate --read-only …` when starting a review on a host without native agents.

## Prerequisites

For a local checkout, run `claude plugin install agy --marketplace "$PWD"` from its root in Bash or `claude plugin install agy --marketplace $PWD.Path` in PowerShell. To try it for one session, run `claude --plugin-dir .` from the checkout.

- **Node.js `>=22`** (standard library ESM only; zero npm dependencies)
- **Official Antigravity CLI (`agy`)**, authenticated interactively via `agy login`:
  - **Linux / macOS / WSL2:** `agy >=1.3.5` (WSL1 is unsupported for Auto mode)
  - **Windows:** `agy >=1.4.4` on Windows 11 24H2+ (OS build `>=26100` with the August 2026 cumulative update for native Auto mode)
- **Claude Code CLI** (`>=2.1.275` for plugin installation and `userConfig`; `v2.1.299+` non-`--safe-mode` with `$.process` for the Zero-Haiku Mod)
- **Git** (optional; required for `--diff` and workspace `changed_files` verification—checked by `doctor` under `git_check`)

Version 0.1.4 was checked on Windows with Claude Code 2.1.348 and AGY 1.5.31.
The [capability baseline](docs/compatibility.md) records the tested flags. An interactive
read-only review and the CLI canary succeeded. Run `/agy-doctor` on your own installation
to check available features. Account access and model availability can vary.

## Known Limits

- **Auto mode is conditional.** `agy` decides availability by OS build, CLI version, account tier, and WSL version; the wrapper fails closed with exit `17` rather than falling back to another mode. Use `--read-only` where Auto is unavailable.
- **Not a sandbox.** Native Auto mode can read outside the workspace and perform VCS/additive writes. Reviews should use `--read-only` or `--isolated`; untrusted repositories belong in a VM or container.
- **ACP is Auto-only unless the client enforces.** `--read-only`, `--isolated`, `--diff`, and permission sync are refused with `--transport acp`. In Auto mode ACP ignores the session `--settings` policy and AGY's own `settings.json` deny/ask rules (measured on `agy 1.5.25`). Use stream-json with permission sync, or `--enforce client`, for runs that depend on permission enforcement.
- **Containment is opt-in and Linux-only.** `--contain bwrap` puts the whole CLI process under bubblewrap on a Linux or WSL2 host; Windows, macOS, WSL1 and hosts without bubblewrap or unprivileged user namespaces refuse the run with exit `17`. The network stays available, and the CLI's own state directory (for AGY `~/.gemini`) stays readable and writable inside the sandbox, sign-in tokens and conversation history included, so the agent the CLI runs can read them and send them out. See [OS containment](#os-containment).
- **Client enforcement audits writes after the fact.** Under `--enforce client` AGY asks before commands and some reads but never before file writes, so a write is checked once AGY reports it. A refused write stops the run and is restored from a copy taken before the run; the copy covers the workspace's tracked and untracked (not ignored) files up to 4 MiB each and 128 MiB in total, and a write outside the workspace or to an uncopied file is reported with `reverted: false`. Commands, which AGY does ask about, run in its terminal sandbox; `--allow-unsandboxed` lifts that requirement where the sandbox is unavailable.
- **Migration is intentionally conservative, but MCP configs travel.** Credential files and session transcripts are never read or copied; hooks stay disabled in `hooks.proposed.json` (with unmapped Claude events in `hooks.unmapped.proposed.json`); permissions are review-only by default; Claude managed settings are read-only and never merged; repository-only allow rules are not merged user-wide. Project `.mcp.json` servers rejected by `disabledMcpjsonServers` or left unapproved by `enableAllProjectMcpServers: false` stay behind in `stays_behind`. MCP server definitions, including any `env` values and HTTP headers written in `.mcp.json`, are copied because they are part of the server config. Review them before applying and keep secrets in environment variables where possible. A server that only you can see (local scope, or a git-ignored `.mcp.json`) is left out of a repository, whatever it holds, unless git ignores its `.agents/mcp_config.json`.
- **Live coverage.** On Windows, the native reviewer and worker returned findings and edits, cancellation stopped a live child process, the local turn budget blocked a second dispatch, and a full user migration completed into a real AGY profile. Native researcher handbacks, stream-json permission enforcement, and end-to-end Linux/macOS/WSL2 runs still need live verification. [Results and outstanding tests](demos/live-review.md#live-coverage)
- **Headless Auto can report a false fallback.** On `agy 1.5.23`, `--mode auto` can print `--mode auto is not available for this account; continuing in the default mode` before sign-in completes, even when Auto works interactively and appears in `/config` (upstream issue #1787). The wrapper treats that warning as fatal (exit `17`) rather than continuing in the default mode, and no writes happen before the stop. On `agy 1.5.25` the documented workaround, `"agentMode": "auto"` inside `--settings` without `--mode auto`, ran without the warning and kept synced deny rules in force. It is opt-in as `auto_route: "settings"` (`--auto-route settings`): the wrapper still stops on any fallback wording, but the stream's init always reports `permission_mode: "request-review"`, so the applied mode cannot be proven and the envelope records `provenance.auto_mode_proof: "unverified"`. A separate direct ACP Auto run completed and wrote the requested contents in a disposable project. Auto runs withhold the task until the session's `init` event arrives; a fallback warning or non-`auto` init stops the tree before any prompt is sent, and the exit-17 result reports `prompt_dispatched` and `actions_before_kill`. For reviews, use `--read-only` on stream-json.
- **Budgets are best-effort.** `--max-tokens` and `--max-cost` are checked against the usage the CLI reports after each step, so the step that passes a limit has already been spent and a run can end above it by one step. The cost is an estimate at the vendors' API list prices in `models.json`, not a bill: an AGY sign-in is billed by subscription or quota. AGY over ACP, which client enforcement uses, reports usage only after the turn, so ACP runs refuse a token or cost budget instead of running without it. See [Budgets](#budgets).
- **Quota can arrive as assistant text.** On ACP, an exhausted account returned `Individual quota reached … Resets in …` as an ordinary message with `SUCCESS` status. The wrapper maps short quota-shaped responses to exit `10` (`QUOTA_EXHAUSTED`) instead of reporting them as a successful answer.

## Common Workflows

- **Scoped feature work (native Auto mode):**
  ```text
  /agy:delegate Implement input validation in src/parser.ts and add unit tests.
  ```
  Enforces `--mode auto`, snapshots git status before/after, and reports `changed_files` so Claude verifies every edit. In a git workspace `changed_files.diff` holds the run's changes to the files it touched, against the commit checked out before the run, redacted and cut to whole hunks of at most 20 files and about 6000 characters; files a policy refused are left out (git is never asked to diff them) and changes inside submodules are not listed, and a run that changed git configuration or attributes gets `diff_skipped` instead, because diffing would run the filters they select. Use `--agent <name>` for a native `agy` agent or `--sync-claude-permissions <off|deny-ask|all>` to sync translated Claude permissions into AGY's session-only `--settings` (allow rules that could reach more than Claude Code allows are refused with a warning; `--read-only` never widened). AGY matches file rules only by literal path or directory, so a deny or ask rule written as a pattern (`Read(//**/*.pem)`) also becomes literal targets for the matching files that exist in the workspace and `--add-dir` directories when the run starts; files created during the run are not covered, and one warning counts such rules. `--enforce client` judges them as written, but stops a read AGY makes without asking only after it has happened.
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
  The deliberate exception to Auto-only ACP: the session runs in AGY's `default` mode and the wrapper decides every permission request AGY raises with your Claude Code rules (user and managed settings; repository allow rules stay review-only, repository deny and ask rules apply), answering `allow_once` or `reject_once` and never `allow_always`. A request no rule decides is emitted as a `permission_request` progress event and waits up to `--answer-timeout` seconds (default 120) for `<answer-dir>/<id>.answer` holding exactly one of the two random tokens the event carries in `answer_tokens` (`allow` or `deny`). The file is read once and removed; any other content, no answer, a timeout or no `--answer-dir` denies it. The tokens go only to the wrapper's stderr, so a program the agent started can rewrite the file to a deny but cannot forge an allow. In Claude Code the Mod asks you in the approval dialog. Writes are not asked by AGY, so each reported write is checked, judged by where it really lands through symlinks and junctions: one a deny or ask rule matches, an unmatched write outside the workspace, an unmatched write to a protected path (`.git`, `.claude`, `.gemini`, `.agents`, `.vscode`, `.idea`, `.husky`, `.githooks`, `.mcp.json`, `.envrc`, `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`) or a write that names no path kills the run, is reverted from the pre-run copy where possible, and exits `15` with `policy_violations` (`{tool, access, path|url|command, decision, rule, reverted}`). Any other unmatched write inside the workspace is allowed; allow a protected path with a rule such as `Edit(AGENTS.md)`. A read or fetch AGY runs without asking that a deny or ask rule covers also stops the run once it finishes; it cannot be undone. Read and Edit deny and ask rules also apply to redirection targets and to the files given to `cat`, `head`, `tail`, `sed`, `tee`, `time -o` and the PowerShell file cmdlets such as `Get-Content`, resolved where a `cd` earlier in the command left the shell. Letter case is ignored where the volume ignores it (Windows, macOS, Windows drives under WSL). On Windows a file is also judged by the name the system opens, so `secret.txt.`, `secret.txt::$DATA` and `\\localhost\c$\...` count as the file itself, and a name that does not tell which file it is (`C:secret.txt`, `SECRET~1.TXT`, a network path, a path with a PowerShell provider) asks when a deny or ask path rule could cover it. A wildcard asks only when it can match a file such a rule covers: beside `Read(./.env)`, `cat *` asks and `cat src/*.js` does not. Where an expansion or an unknown directory leaves such a file open, or could turn an argument into an option that runs a command (`find $X`, `tar -cf a.tar *`), the request goes to the person even when an allow rule matches. So does an option that is not known to be harmless (`make -f`, `gdb -x`, `rg --pre`, `git fetch --upload-pack`), for a fixed list of programs whose options can run a command or load code: `tar`, `bsdtar`, `rsync`, `ssh`, `scp`, `sftp`, `zip`, `sed`, the vim family, `gdb`, `rg`, `sort`, `split`, `fd`, `make`, `sqlite3`, `go`, `cargo --config`, and `git` (`-c`, `config` and the subcommands with such options). The GNU ones count under their Homebrew names too (`gtar`, `gsed`). `sqlite3`, `gdb`, the vim family, `sftp` and `ssh` also ask when a pipe or a redirection feeds them, since they run the commands they read. The list is closed: any other program is judged by your rules alone, so an allow rule such as `Bash(less:*)` covers everything that program can do. A command too long to show in full in the approval question (over 4000 characters) is refused instead of asked about, and a Claude settings file that exists but cannot be read stops the run before it starts. Commands run in AGY's terminal sandbox: the wrapper launches `agy acp --sandbox`, which keeps commands to the workspace, temporary directories and build caches and cuts off network access. AGY ignores the flag where the sandbox is unavailable and then stops offering `auto`, so a host or CLI without the sandbox (the Auto host checks, no `--sandbox` in `agy --help`, or a session without `auto`) fails closed with exit `17` unless `--allow-unsandboxed` accepts unsandboxed commands; `provenance.client_policy.terminal_sandbox` records `on` (inferred from AGY offering `auto` after `--sandbox`) or `unavailable`. A command that asks to bypass the sandbox (`BypassSandbox`) goes to the person even when an allow rule covers it, since the rule allows the command, not running it with full disk and network access. Set `userConfig.enforcement` to `client` to use it for `agy:general` and `agy:worker`.
- **Diagnostics, models, agents, conversations, and runs:**
  ```bash
  node ./scripts/agy.mjs models --refresh
  node ./scripts/agy.mjs agents
  node ./scripts/agy.mjs conversations list   # list | compact | clean
  node ./scripts/agy.mjs runs --cwd "$PWD" --status SUCCESS --limit 10
  node ./scripts/agy.mjs --version            # or <subcommand> --help [--json] [--pretty|--compact]
  ```
- **Dry-run-first migration (`scripts/migrate.mjs` / `/agy:migrate`):**
  By default, copies skills and converted agents into documented AGY directories (`~/.gemini/config/plugins/claude-user/skills/`, `plugins/claude-<slug>/skills/`, `claude-user/agents/`), while rules, `CLAUDE.md`, and `AGENTS.md` always use `@[...]` pointers. With `--include-repos`, project skills copy into `<repo>/.agents/plugins/claude-project/skills/`, nested `CLAUDE.md` files become glob-scoped rules, `CLAUDE.local.md` is wired only into a gitignored target, project hooks are proposed disabled in `claude-project/hooks.proposed.json`, and project/local plugins map into `<repo>/.agents/plugins/claude-<slug>/` only when that repository is selected. Plugin agents convert with their plugin, and agent `skills:` map to AGY `skills:`. Hooks are proposed in AGY's named-hook shape (flat handlers for events without matchers) and stay `"enabled": false`; Claude command handlers are wrapped with `hook-bridge.mjs` and `hook-bridge.json` beside the proposal to translate AGY payloads and decisions (unmapped tools or bridge errors deny; AGY still fails open if the bridge itself never starts), and events AGY has no counterpart for go to `hooks.unmapped.proposed.json`. `--use-native-import` stages plugins through the official `agy plugin import claude`; `--experimental-json-registry` opts into live `skills.json`/`agents.json` pointers, and `--link-mode auto` enables those pointers while copying other assets. Filesystem junction and symlink link modes are refused: on AGY 1.6.5 a junctioned plugin skill folder is counted by `plugin validate` but skipped by `plugin list` and not loaded at runtime (see `docs/compatibility.md`). `--only` limits the plan to named groups, `--register-project <dir>` adds a repository to the recorded migration projects (also including verified previously recorded projects in the plan, without marking the manifest mixed), `--status` inspects the manifest and backups, and `--restore` restores a backup dry-run-first. After a migration is applied, `--sync` plans only what changed in Claude Code since then with the recorded flags: new and changed sources are added or updated, unchanged files whose source is gone are removed after a backup, stale workspace MCP servers, registry entries, AGENTS.md reference lines and (when asked) merged permission rules are pruned only when the manifest verified, the item is unmodified and every Claude source parsed (unreadable sources skip all pruning with a `you_check` item), and a destination you edited is never overwritten unless `--take-source <path>` names it. The dry-run prints `sync_selection` with every asset group's counts and presets; choose groups with `--sync-preset all|no-plugins|no-mcp|no-mcp-plugins`, `--sync-only <groups>` or `--sync-exclude <groups>` (remembered in the manifest; excluded groups are left untouched). `--sync --check` reports drift without writing (exit `0` in sync, `2` on drift, `1` on error). Stale merged permission rules are reported by default; `--prune-allow-permissions` removes stale allow rules, and `--prune-all-permissions` removes stale deny and ask rules too with a widening warning before `--plan-id` confirmation. `--assist` (dry-run only, refused with `--apply`, `--sync`, `--status`, `--uninstall` or `--restore`) writes deterministic gaps and a drafting prompt under `<state-dir>/proposals/<plan-id>/` and validates drafts under its `proposed/` folder statically: permission suggestions through the policy translator, hook drafts against the named-hook schema (`enabled: false`, bridged commands only) and bridge preflight. It never executes drafted commands by default and always uses the repository bridge, refusing a drafted `proposed/hook-bridge.mjs`. After human review, `--assist --run-fixtures` runs each bridged hook entry once with mock stdin in a temporary fixture with a minimal environment and `--strict-fixture`, which exits nonzero on bridge failures for every event (including UserPromptSubmit and PostToolUse) while a legitimate Claude block stays exit `0`; drafts never touch live paths and hooks stay disabled for review. Alongside `MIGRATION_NOTES.md` the migration writes `DESKTOP_PERMISSIONS_GUIDE.md` into the `claude-user` plugin: desktop app steps (Settings > General > Global Permissions and Project overrides), CLI `settings.json` copy-paste JSON, one-rule-per-line lists for the desktop UI, and a static `--sync` diff of translated rules (`+` additions). The guide says plainly that desktop storage is never written by the migration and never embeds live AGY settings, so editing AGY settings does not report drift; desktop users add the rules in the UI. Regenerate it with `--sync` when Claude permission rules change. `scripts/verify-parity.mjs` runs offline checks by default (`check-syntax`, `validate-manifest`, `check-docs`, the test suite, `typecheck`, `contract`) and optional `--live` checks (never in CI): `--sync --check` in sync, `agy plugin list`/`validate` matching the manifest, and `agy mcp list` showing migrated servers with none disabled; `--turn` adds the opt-in single AGY turn for a migrated skill resolution plus the bridged hook allow/deny contract probe. `doctor` and the optional `migration_sync_hint` setting (off by default) use the same read-only check.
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

An outer boundary around the whole CLI process, on top of the CLI's own modes and sandbox; it applies to AGY on both transports, under client enforcement, and to `task --verify` commands when the task's runs are contained. On a Linux or WSL2 host with bubblewrap, the whole CLI process runs under bubblewrap with the workspace and `--add-dir` directories writable, the rest of the filesystem read-only, and an empty tmpfs over `/tmp`, `/var/tmp`, `/run`, `/mnt`, `/media`, `/home`, `/root` and the home directory, under `$HOME`, its real path and the account's home directory from the password database. Inside the home directory only AGY's state, `~/.gemini`, is mounted back read-write. The configuration a later run loads is mounted read-only over it: `settings.json`, `trustedFolders.json`, `GEMINI.md`, `AGENTS.md`, `.env`, `antigravity-cli/settings.json` and `antigravity-cli/mcp_config.json`, and the `config/`, `commands/`, `extensions/`, `policies/`, `skills/`, `agents/` and `hooks/` directories. A protected directory that does not exist yet gets an empty read-only tmpfs, so the agent cannot create it. A protected file that does not exist yet cannot be covered without leaving a file on the host, which the CLI would then read as empty JSON or TOML, so the wrapper moves one the run created out of the load path after the run: it renames the entry next to where it was with an `.agy-quarantined-<time>-<random>` suffix, makes it owner-only, warns `QUARANTINED CONFIGURATION` and lists `{path, moved_to}` in `provenance.containment.quarantined_config_files`. If a directory above the file became a link during the run, the link is moved instead. Rename the file back after inspecting it to keep it. The check cannot tell who created the file, so one the person, an uncontained run or the CLI itself on its first start wrote there while the contained run was going is moved aside too; of two contained runs that finish together, the first to rename it reports it. A file that cannot be moved stays in place, with `UNPROTECTED CONFIGURATION CREATED` and `created_config_files`. A CLI binary that lies inside the read-write state directory has the top-level directory of the state directory that holds it mounted read-only as well, so a contained agent cannot replace what a later run starts on the host; the CLI cannot update itself there during a contained run. The wrapper only names those paths for bubblewrap and renames a created file without opening it; it never reads or copies anything in them. The sandbox gets new user, PID, IPC, UTS and cgroup namespaces but shares the network, because the CLI needs its API. Paths keep their names inside, so tool calls, changed files and the ACP session need no translation.

The state directory must resolve, through links, to a directory strictly inside the real home directory that neither is, contains nor lies inside a credential location (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.claude`, `~/.kube`, `~/.docker`, `~/.netrc`, `~/.npmrc`, browser profiles, other coding-agent CLIs' sign-in directories and others); a protected path that links out of its state directory is refused as well. Either refusal exits `17`. A workspace or `--add-dir` directory is refused with exit `1` when it is `/` or the home directory; is, contains or lies inside a state directory, a protected path or a credential location; is or contains `/tmp`, `/var/tmp`, `/run`, `/mnt`, `/media` or `/root`; or lies inside `/run` or `/root`. The read-only mounts also come after the writable ones, and every directory between a writable mount and a protected path (`.git`, a submodule's git directory, the directories above `core.hooksPath`, `~/.gemini/antigravity-cli`) is a mount point of its own: inside the sandbox it can be written but not renamed or removed. Directories below `/tmp` and `/mnt` (an `--isolated` copy, a repository on a Windows drive) stay allowed.

The sandbox gets an allowlisted environment, handed to bubblewrap as its own environment rather than on its command line, which other local users can read: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TERM`, `COLORTERM`, `NO_COLOR`, `FORCE_COLOR`, `LANG`, `LANGUAGE`, `LC_*`, `TZ`, the XDG directories, proxy variables, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`, with `TMPDIR=/tmp`. Tokens such as `GITHUB_TOKEN`, `AWS_*` and `NPM_TOKEN` do not reach it.

Before any turn starts, the wrapper resolves `bwrap` only from `/usr/bin`, `/bin`, `/usr/local/bin` and `/usr/sbin`, never from `PATH`: the file, its real path and their directories must be owned by root and not writable by group or others, and the real path is what runs. It then starts `true` under the same namespace flags. A host where any of that fails (no bubblewrap, WSL1, an AppArmor or sysctl policy against unprivileged user namespaces, a container) refuses the run with exit `17` and status `CONTAINMENT_UNAVAILABLE` instead of running uncontained. The recorded child PID is bubblewrap's: `--die-with-parent`, the new PID namespace and the wrapper's process-group kill stop every process inside, including ones that called `setsid`, on cancel, timeout, Auto fallback and policy stops. `kill-pid` stops a `bwrap` PID only with the `--started-at` time its run recorded, which the Mod sends, because bubblewrap may be another program's sandbox. `provenance.containment` records `{mode, binary, version, network, state_dirs}`, with `quarantined_config_files` and `created_config_files` when there are any, or `{mode: "off"}`.

An agent can write the workspace's `.git` directory, and git run on the host after the run would execute a filter, diff driver or hook configured there. For every run that is not isolated, contained or not, the wrapper records the repository's git configuration, attributes files, `.git` pointer and the entries of its hooks directories (`.git/hooks`, or the common git directory's for a linked worktree, and a configured `core.hooksPath`) before the run, with the guard `task` uses, and, under containment, mounts `.git/config`, the workspace files it includes, `info/attributes`, and `commondir` and `config.worktree` of the repository, its linked worktrees and its submodules read-only inside the sandbox where they exist, the hooks directories inside the workspace read-only, or as an empty read-only tmpfs where one does not exist yet, along with each submodule's config and attributes under `.git/modules/`, its `.git` pointer file and its `.gitattributes` files (git commands that write the repository or submodule configuration fail there). A `commondir`, `config.worktree` or included configuration file that did not exist and that the run or a contained `--verify` command created is moved aside afterwards, like created CLI configuration: git would read other settings and hooks through it. After the run it calls git only with hooks, fsmonitor, external diff and textconv switched off and submodules ignored, so git never runs inside a submodule, and skips collecting changed files when any recorded file, any `.gitattributes`, any hook, or any submodule config or attributes file changed: `changed_files` then carries `skipped: true` and `git_config_changed`, and the wrapper warns. A workspace that was not a repository before the run gets no git calls after it.

`task --verify` commands of a contained task (`--contain bwrap` after `--`, or `userConfig.containment`) run under the same layout with the workspace writable. They see the system's programs and the workspace, not tools installed under the home directory (an nvm Node.js, `~/.cargo/bin`), so such a command fails instead of running uncontained. A task that is not contained runs its verify commands on the host, like any command the person runs.

Set `userConfig.containment` to `bwrap` to contain every run. Project settings cannot set it, and neither `--contain off` nor `CLAUDE_PLUGIN_OPTION_CONTAINMENT=off` lowers a `bwrap` from user settings. That is no boundary against whoever controls the wrapper's environment: `CLAUDE_CONFIG_DIR` or `CLAUDE_AGY_HOME` pointed at another directory selects other user settings, so a caller who can set environment variables can run uncontained. Docker is not offered: the CLI would need its sign-in baked into image layers (the wrapper scrubs API keys and never mounts credential directories), stopping the `docker run` client does not stop the container, and the wrapper's version, Auto and capability checks would examine the host binary instead of the one in the image.

Limits: tools the agent runs from the home directory (`~/.local/bin`, `~/.cargo/bin`, an nvm install other than the CLI's own Node.js) and the user's `~/.gitconfig` are hidden; local network services, including abstract-namespace Unix sockets, stay reachable; the CLI's own sign-in tokens and conversation history are readable by the agent it runs, and the shared network lets it send them anywhere; a protected configuration file that does not exist yet can be created during the run and is moved aside only afterwards, together with any file another process wrote at that path meanwhile; the empty directory bubblewrap creates on the host as the mount point for a missing protected directory or a missing `.git/hooks` stays after the run, because removing it could detach the mount of a concurrent run; the repository's hooks directory and a `core.hooksPath` directory inside the workspace are read-only, so a step that writes hooks there, such as husky's install, cannot write them inside the sandbox, while tracked scripts those hooks call (`.husky/pre-commit`) stay writable; a mount protects a link's target but not the link, which the agent could replace, so a run is refused with exit `17` when protected configuration or a directory above it is a symbolic link inside the state directory (a dotfiles manager's linked `~/.gemini/settings.json`: copy the file over the link, or use the manager's copy mode), when the CLI is started through a link at the top of its state directory (start it by its real path), or when a hooks directory, `core.hooksPath`, `.git` or another protected git file is or lies below a link inside the workspace (for a linked `.git/hooks`, remove the link and run `git config core.hooksPath <directory>`; husky's `.husky` and `.husky/_` are real directories and are not affected); and writes to the workspace, instruction files and `.gitattributes` included, persist. The boundary has been checked on WSL2 with bubblewrap 0.11.1 and the test CLI (workspace writes, hidden home and `/run`, read-only and missing configuration, the filtered environment, a nested bubblewrap sandbox, kills reaching `setsid` processes); no run has been made with a Linux AGY build, so an AGY build that keeps state outside `~/.gemini` would not find it.

### Budgets

Step and final reports can contain different counters. The meter uses at least the combined input, output and thinking counts, or a larger reported total. Without final usage, a live measurement is a lower bound and the shared pool retains at least the reserved share. A confirmed final zero releases the share.

```bash
node ./scripts/agy.mjs run --prompt-file /tmp/task.md --cwd "$PWD" --max-tokens 400000 --min-quota 20
```

- `--max-tokens <N>` stops the run once its input, output and thinking tokens pass `N` (cache reads are reported, not counted). AGY on stream-json reports usage after every agent step; the wrapper stops the process tree as soon as a report passes the limit, like the stall watchdog, and exits `18` (`BUDGET_EXCEEDED`). The conversation can be resumed with `--resume <id>`.
- `--max-cost <usd>` does the same with an estimated cost: tokens times the `price_usd_per_mtok` (`input`, `output`, optional `thinking` and `cache_read`, in US dollars per million tokens) of the model's family in `scripts/lib/orchestrate/models.json`. The shipped families carry the vendors' API list prices: Gemini 4 Hydrogen, Carbon and Neon from the Gemini API paid Standard tier, Claude Sonnet 5.5 and Opus 5.5 from the Claude API standard prices, each with the input, output, thinking (billed as output) and cached-input rate. AGY's model list names each slug by the vendor's model (`gemini-4-neon-high` is Gemini 4 Neon at high effort), and effort changes how many thinking tokens a turn uses, not the rate. A signed-in AGY account draws on a subscription or quota, so the figure is a yardstick at list price, not what the account is charged; the envelope says so in `budget.price` (`basis: "api_list_price"`, `api_model`, `price_url`, `price_checked`, `note`). Cache writes, Priority or Batch tiers and regional premiums are not modelled. Every price needs a `price_source` (`model`, `api_model`, `tier`, an `https` `url` of the vendor's pricing page and the `checked` date as `YYYY-MM-DD`), or the cost table is refused. A model no family prices, such as AGY's orchestrator models, is refused (exit `1`) rather than guessed.
- `--min-quota <percent>` refuses to start (exit `18`) when the remaining quota of the model's group is below it. It reads the quota that `quota` (`/agy-quota`) and `route` cache, up to an hour old (`quota.budget_cache_seconds`), and makes no quota call itself. Without `--model` or `default_model` the CLI's default model is not known before the turn, so every quota group of the families in `models.json` is checked (`budget.quota.groups_checked`) and the lowest decides. Unknown quota (nothing cached, a cache older than the limit, a group the cache has no figure for, or a model without a quota group) refuses the run too, whether the minimum came from `--min-quota` or `min_quota`; the message says to refresh the cache with `/agy-quota` or lower the minimum. `--require-quota` is accepted for compatibility: with a minimum set it changes nothing, and without one (`--min-quota` or `min_quota`) it is a usage error (exit `1`).
- AGY over ACP reports usage only in the prompt result (measured on `agy 1.5.25`), so `--max-tokens` and `--max-cost` are refused there (exit `1`), including under client enforcement, which runs over ACP.

The envelope carries `budget: {limits, used, exceeded, live, price?, quota?}`; with `--stream-progress` each change is also an `AGY_PROGRESS {"event":"budget",...}` line. `exceeded` is `tokens`, `cost_usd`, `min_quota` or `null`, and `live: false` means no usage arrived while the turn ran. The `max_tokens`, `max_cost` and `min_quota` options set defaults; a flag can tighten them but not loosen them, and the tightest value wins when a flag repeats.

## Orchestration

Four subcommands build on `run`. Each one starts `node scripts/agy.mjs run` as a child process, so every `run` check (Auto fail-closed, flag rejection, permission sync, transport rules) still applies. Each prints one JSON envelope. Flags after `--` go to every child `run`, except those the subcommand owns, which are refused there: `--prompt`, `--prompt-file`, `--stdin`, `--cwd`, `--resume`, `--resume-last`, `--conversation`, `--output-file`, `--diff`, `--read-only`, `--isolated`, `--mode`, `--settings`, `--dangerously-skip-permissions` and `--yolo`. `--budget-tokens` and `--budget-cost` go before `--`. A `--model` or `--effort` given after `--` takes precedence over routing.

- **`task`**: one delegated change with a handover bundle, verification and retries.
  ```bash
  node ./scripts/agy.mjs task --prompt-file /tmp/task.md --cwd "$PWD" --files src/parser.ts --with-diff \
    --verify "npm test" --retries 2 --rollback-on-fail -- --model gemini-4-carbon-medium
  ```
  The prompt is a bundle of the task, the repository's `AGENTS.md`, `CLAUDE.md` and `.claude/rules/*.md`, an optional `--summary-file`, the files named by `--files` (and with `--diff-files` the files the current git diff touches), and with `--with-diff` a bounded diff against `HEAD` or `--diff-base <ref>`. Each section has a size cap, the whole bundle fits `--budget-chars` (default 120000) with truncation noted, binary files and credential-like files (`.env`, keys, `.npmrc`, files under `.git`, `.ssh`, `.gemini` and similar) are skipped, secrets are redacted, and every path must stay inside the workspace. After each run the `--verify` commands run in order. They are tokenized like permission rules, so shell chaining, pipes, redirection and substitution are refused; each runs without a shell, with a timeout (`--verify-timeout`, default 600 s) and bounded output. A failure resumes the same conversation (`--resume`) with the failing output appended, up to `--retries` (default 1, at most 5). `--rollback-on-fail` snapshots the tree first and restores it when verification still fails; it refuses a dirty tree unless `--allow-dirty`. It also refuses a tree with an open merge, cherry-pick, revert or rebase. The rollback removes only files the task created, and it lists every path that is not as it was, or could not be checked, in `rollback.unrestored` with `rollback.ok` false. Git has no copy of the files it ignores: one that the task deleted or changed is listed in `rollback.unrestored`, and one that it added inside an ignored directory stays unlisted. They are compared by size and modification time, inside an ignored directory such as `node_modules/` up to 50000 files per directory and 200000 in all; a larger directory is listed as not checked. The envelope reports `attempts`, `verification`, `changed_files`, `diff_stat` and a `review_request` block for Claude to check the result. Exit `0` on success, `2` (`VERIFY_FAILED`) when verification still fails, or the run's own exit code. `--dry-run` writes the bundle and prints the run arguments without starting AGY.
- **`fanout`**: independent tasks in parallel, each in its own git worktree.
  ```bash
  node ./scripts/agy.mjs fanout --tasks tasks.json --cwd "$PWD" --concurrency 2 --merge-plan
  ```
  `tasks.json` is an array (or `{ "tasks": [...] }`) of up to 16 objects with `id`, exactly one of `prompt` and `prompt_file` (relative to the tasks file), and optional `files`, `verify`, `retries`, `model` and `effort`. Each task runs as a `task` in a worktree under the plugin cache, and its result is committed to `agy/fanout/<run-id>/<task-id>` without hooks. Nothing is merged: `--merge-plan` computes a merge order and the conflicts of each step and each pair with `git merge-tree --write-tree`, without changing a ref. Worktrees of successful tasks are removed unless `--keep`; a failed task keeps its worktree for inspection. Status is `SUCCESS`, `PARTIAL` or `FAILED` (exit `2` unless every task succeeded).
- **`review`**: the same bounded diff reviewed read-only by several models.
  ```bash
  node ./scripts/agy.mjs review --diff main --reviewers gemini-4-neon-high,gemini-4-carbon-high --focus "error handling"
  ```
  Reviewers are AGY model names, at most six. Each reviewer runs `run --read-only` with a JSON schema for `{findings:[{file,line,severity,summary}]}`. The `similar_findings` list groups related wording on the same file. Opposite recommendations can share words. Compare each original explanation before drawing conclusions. The legacy `agreements` array stays empty. When both lines are known they must be within three lines. Zero means unknown. This grouping is a heuristic. Inspect each reviewer's evidence. Unmatched findings remain `single_reviewer`, and matched findings with different severities also appear in `severity_conflicts`. Read-only reviewers use `stream-json`, including when the default is ACP. Review output lists omitted paths in `skipped_files`. A clean comparison returns `NO_CHANGES` (exit 0). If every change was skipped, `NO_REVIEWABLE_CHANGES` (exit 2) explains why no reviewer ran. Diff prompts exclude private paths on both sides of the comparison.
- **`route`**: picks a model for a task.
  ```bash
  node ./scripts/agy.mjs route --task "Fix the failing parser tests" --json
  ```
  Classifies the task as `review`, `research`, `implement`, `refactor`, `test-fix` or `docs`, then takes the first preferred model family in `scripts/lib/orchestrate/models.json` whose quota group has room. Quota comes from the zero-quota `quota` command, cached for ten minutes. Low quota lowers the effort, and an exhausted group moves to the next family. Exit `10` when no family has quota. `task --route auto` and `fanout --route auto` apply the route unless `--model` is given.

`task --context-mcp` writes the bundle's metadata to a task context file and runs over ACP with `scripts/context-mcp.mjs` attached to the session as a read-only stdio MCP server. The server offers `get_project_rules`, `get_diff`, `read_file`, `search_files` (literal text only; a regular expression could stall the single-threaded server) and `get_task_context` over the same containment, credential-file and size rules as the bundle, and refuses `get_diff` once the repository's git configuration differs from when it started. AGY 1.5.25 attaches session `mcpServers`, lists the tools as `mcp_<server>_<tool>` and asks the client before each call, even in Auto mode. The run answers `allow_once` only for the read-only tools of the server it attached itself, under a per-run name (`claude-agy-context-<8 hex>`); every other client prompt in Auto mode is still rejected. Under `--enforce client`, `read_file` is judged by the Read rules like any read, `get_task_context` and `get_project_rules` are allowed, and `search_files` and `get_diff` are decided like any other request. The task context is served only from the `task-context.json` that `task` wrote into its own `claude-agy-task-*` temporary directory and only while it still has the SHA-256 recorded when `task` wrote it; a `CLAUDE_AGY_CONTEXT_MCP` value naming any other file attaches no server.

The run budget's `measurement` distinguishes `live`, `final`, `unknown` and `not_started`.
When a dispatched turn has no usage, its counters are null and shared budgets charge
its reservation. A reported total without token categories can establish token use
while leaving cost unknown. Costs shown in history are estimates at list prices.

`task`, `fanout` and `review` accept `--budget-tokens <N>` and `--budget-cost <usd>` for all their child runs together. Each child starts with a share of what is left as its own `--max-tokens`/`--max-cost` (a fanout task as its own `--budget-*` for its attempts); children that start at the same time split it, and a child's unused share returns when it ends. Once the budget is spent no further attempt, task or reviewer starts: they are listed under `budget.skipped` and as `NOT_STARTED`. `task` exits `18` when its budget ran out, `fanout` when a task the budget stopped or never started kept it from succeeding, and `review` when the budget left no reviewer with an answer; a review that still has answers exits `0` with status `PARTIAL`. A child can overshoot its share by its last step, so the total can too. The envelope's `budget` reports `limits`, `used`, `remaining`, `exhausted` and `children_stopped`. A child whose usage cannot be read, because it was killed or crashed, counts as having spent its whole share, marked with `usage_incomplete` (and `cost_incomplete` for a cost budget), so retries of a failing child cannot each spend a share. `task --context-mcp` needs ACP and so refuses a budget.

Limits:
- Verify commands run code the agent may have written, with your user's rights and without a sandbox.
- Git runs with the repository's hooks, fsmonitor, and diff and merge drivers off, and never inside a submodule: status and diff ignore submodules, and snapshots record each submodule by the commit checked out in it. Before `task` or `fanout` touches a tree after the agent ran, it compares the repository and worktree config, the files those include (and the files those include in turn), `.lfsconfig`, `info/attributes`, every `.gitattributes`, the worktree's `.git` pointer, the entries of the hooks directories (`hooks/` and a configured `core.hooksPath`), and each submodule's config, `info/attributes`, `.git` pointer and `.gitattributes` files with their hashes from before the run. Any change refuses the rollback and the diff and is reported as `git_config_changed`; restore such a tree by hand. Your global git configuration is still read.
- Over ACP, the host's permission sync must be off (`--sync-claude-permissions off`); otherwise use `--auto-route settings` on stream-json.

## Compatibility

The exact AGY build the wrapper was checked against, the safety-relevant flags it exposes and the known upstream issues are in [docs/compatibility.md](docs/compatibility.md), generated from the capability canary's baseline (see [Testing](#testing)).

## Plugin Configuration (`userConfig`)

Start with `/agy-doctor` to see which settings apply. Run
`claude plugin configure agy@claude-agy` to list options. Substitute the marketplace
name you installed from, such as `agy@chet-plugins`. Use `--values-stdin` to save a
JSON object. The [configuration reference](skills/delegate/references/cli-and-docs.md#plugin-userconfig-defaults--precedence)
covers all 18 options, precedence and which values a project may tighten.
See [Budgets](#budgets) for token, cost and quota limits.

**Personal project presets.** In `agy-projects.json` next to your user-level Claude
`settings.json`, map an absolute working directory to your preferred options. For example,

```json
{
  "/work/store": { "default_model": "gemini-4-carbon-low", "default_effort": "high", "max_tokens": "12000" }
}
```

Use the exact working directory, including on Windows (for example `D:/work/store`).
The supported keys are `default_model`, `default_effort`, `max_tokens`, `max_cost`,
`min_quota`, `review_concurrency` (1–6) and `review_max_diff_chars` (2000–400000).
Explicit review flags override review defaults. Presets load after user settings and before
project settings. They can only tighten budgets. Check effective layers with `/agy-doctor`. Use `/agy-doctor --support`
for the existing shareable report that omits paths, raw errors, and settings.

Use an explicit CLI flag for a single run. Environment variables can override project
defaults. Permission, containment and budget limits still apply across all layers.

## Exit Codes & Troubleshooting

**Observable `doctor` success criterion:** Exits `0` with a single JSON object containing `"ok": true`, `"status": "SUCCESS"`, `"auto_support": { "supported": true }`, `"help_flags": { "ok": true, "missing": [] }`, `"config_check": { "ok": true }`, and `"models_check": { "ok": true }`, alongside `plugin_version`, `node_version`, `wsl_version`, and `git_check`. `auto_support.supported` covers the OS, CLI version, and WSL checks only; account-level Auto is confirmed by `config_check.auto_available: true`. When `/config` reports Auto unavailable, `doctor` exits `17` (`AUTO_UNAVAILABLE`) instead of reporting success; when it cannot confirm availability, `auto_available` is `null` and `doctor` warns rather than claiming entitlement. `capabilities` records what the installed build exposes, from `agy --help` and `agy acp --help` only: every flag listed, the safety-relevant ones, and anything read-only, write, ACP or client-enforcement runs would lack (a missing `acp --sandbox` also adds a warning). `containment` says whether `--contain bwrap` could start on this host: `bwrap.available` with the resolved binary and version on Linux and WSL2 (found and test-started exactly as a contained run checks it), otherwise `false` with the reason; Windows and macOS are always unavailable, and `docker.available` is always `false`. A configured `containment: "bwrap"` that cannot start adds a warning.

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
| `15` | `PERMISSION_DENIED` | The run did not complete because an action was refused (`denied_actions` or headless soft denial). `warnings` name the refused command, file or URL and the rule when AGY or a synced Claude rule tells, and `response` keeps the text written before the refusal. Check `changed_files`, then narrow scope or review policy; a synced `ask` rule denies in headless Auto. A run that completed despite a refused action exits `0`, keeps `denied_actions` and reports the refusal in `warnings` the same way. |
| `16` | `CLI_FLAG_ERROR` | Unsupported flag or missing `--settings` capability for `--read-only`/permission sync. Run `doctor`. |
| `17` | `AUTO_UNAVAILABLE` | Auto unsupported on OS/WSL1/CLI/account or fallback detected before step 1. Use `--read-only` or upgrade. Status `CONTAINMENT_UNAVAILABLE`: `--contain bwrap` on a host without a root-owned bubblewrap or user namespaces, or with a CLI state directory outside the home directory or on a credential location; the run did not start. |
| `18` | `BUDGET_EXCEEDED` | The run passed `--max-tokens` or `--max-cost` and its process tree was stopped, or `--min-quota` refused to start it because the quota was below the minimum or unknown. Resume with `--resume <id>` under a larger budget, wait for quota, or refresh it with `/agy-quota`. `task`, `fanout` and `review` exit `18` when their shared budget stopped them short (a review only when no reviewer answered). |
| `130` | `CANCELED` | Terminated via `SIGINT`/`SIGTERM` or `--cancel-file` (or Mod `turn.complete`/`session.end`). |

## Platform & Security Boundaries

- **Plugin trust:** The Mod (`hooks/register.mjs`) runs in your Claude Code session with your permissions: it reads settings, spawns `node` and `agy`, and writes local state under the cache directory. It opens no sockets of its own, but the spawned `agy` process makes authenticated Google requests. Read the module before installing, and disable the plugin if you do not want that behaviour.
- **Fail-closed Auto mode:** Refuses `--dangerously-skip-permissions`, `--yolo`, `--settings`, and non-`auto` `--mode`; only the wrapper generates `--settings`. Terminates the process tree with exit `17` if `agy` falls back from Auto mode before step 1, on either Auto route.
- **Not a full OS sandbox:** When the account and platform make Auto mode available, native `agy` can read outside the workspace and perform VCS/additive writes. Use `--read-only` or `--isolated` for reviews, and run untrusted repositories inside an external VM or container. On Linux and WSL2, `--contain bwrap` adds a filesystem and process boundary around the CLI but not a network one, and shares the kernel with the host; see [OS containment](#os-containment).
- **ACP & Schema boundaries:** `--transport acp` is Auto-only (client permission prompts are rejected) except under `--enforce client`, where the client answers each prompt once from the Claude Code rules or the person and stops the run on a refused write. `--json-schema` validates bounded schemas locally and rejects `$ref`, `if`/`then`, `not`, `patternProperties`, `uniqueItems`, `multipleOf`, `minProperties`/`maxProperties`, `dependencies`, tuple `items`, and other keywords it cannot enforce pre-dispatch.
- **Migration safety:** Dry-run by default with SHA-256 `plan_id` confirmation; `hooks.proposed.json` and `hooks.unmapped.proposed.json` stay `"enabled": false`; real-parent containment skips escaping symlinks/junctions; project MCP stays in `<repo>/.agents/mcp_config.json`, where only servers the migration wrote are updated or removed later; a dry-run lists destinations behind a link in `refused_destinations`, and an apply of that plan writes nothing; project/local plugins are never promoted globally (they map into a selected repository's `.agents/plugins/claude-<slug>/`); repository-only `allow` rules stay review-only instead of merging user-wide; Claude managed settings are read-only and their rules are never merged into AGY settings; `--sync` prunes workspace MCP servers, registry entries, AGENTS.md lines and merged permission rules only from a verified manifest, an unmodified value and a source that is gone, skips all pruning when any Claude source is unreadable, keeps and reports edited values, reports stale permissions by default, removes stale allow rules only with `--prune-allow-permissions`, and removes stale deny/ask rules only with `--prune-all-permissions` after a widening warning; `--sync --check` and `doctor`'s `migration_sync` check never write; `DESKTOP_PERMISSIONS_GUIDE.md` is generated under the `claude-user` plugin with a static rule diff and never writes undocumented desktop app storage or embeds live AGY settings; `--assist` validates statically by default and executes drafted hook commands only with explicit `--run-fixtures` in a minimal-environment fixture; `scripts/verify-parity.mjs --live` and `--turn` refuse to run when `CI` is set; an excluded sync selection never updates, prunes or removes its assets; restore plans bind each file's hashes, owning root, and mode and re-check them before writing; the manifest and backups are treated as untrusted, so uninstall, restore and `--sync` touch only migration destinations (the AGY configuration and settings file, a repository's `.agents/` and `AGENTS.md`) and never write through a symlink or junction; the manifest carries an HMAC whose owner-only key lives outside `~/.gemini`, and when it does not verify `--sync` treats every destination that differs from the new conversion as a conflict needing `--take-source`, prunes nothing, and the dry-runs report `manifest_integrity: "unverified"`; restore and uninstall copy a backup back only when it matches the hash the signed manifest recorded for it.
- **Windows:** Native Auto requires `agy >=1.4.4` on Windows 11 24H2+ (build `>=26100` + August 2026 UBR; `doctor` inspects OS build via `os.release()`). `.cmd`/`.bat` shims are refused; `agy v1.5.8+` uses exact full-line or `regex:` matching for `command()` rules.
- **Linux & WSL:** Native Auto requires unprivileged user namespaces (supported on WSL2 unless restricted; **not supported on WSL1**). Inside WSL, install native Linux `agy` and prefer Linux-native paths (`~/...`) over `/mnt/*`.
- **What leaves your machine:** The plugin starts your authenticated AGY CLI. The task prompt and any diff supplied with `--diff` become input to AGY. Read-only mode restricts actions but still lets the agent read project context.
- **What stays in the local journal:** By default the plugin records the workspace path, run and conversation IDs, model, status, timing, and a short error when present. Use `--no-journal` for a run or turn off `default_journal` in plugin settings. For a public issue, use `/agy-doctor --support` to generate a report without local paths.
- **Credentials & redaction:** Never reads `~/.gemini` OAuth tokens or `~/.claude` credentials; scrubs ambient API-key env vars (`GEMINI_API_KEY`, `GOOGLE_API_KEY`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, etc.) before spawning `agy`. Pass `--redact` for best-effort output scrubbing and `--nonce-fence` for response delimiter fencing.

## Update, Uninstall & Cache Cleanup

- **Update:** `claude plugin update agy@claude-agy` (restart Claude Code to apply), or `git pull` in a cloned plugin folder.
- **Uninstall:** If you ran `/agy:migrate`, roll the migration back first, while the plugin and its data are still there: preview it, then apply it with the `plan_id` the preview prints.
  ```bash
  node ./scripts/migrate.mjs --uninstall
  node ./scripts/migrate.mjs --uninstall --apply --plan-id <8-hex-id>
  ```
  Then run `claude plugin uninstall agy@claude-agy`, or stop passing `--plugin-dir`.
- **Persistent data cleanup**, only after the rollback above. The migration manifest is signed with a key the plugin keeps outside `~/.gemini`: `%LOCALAPPDATA%\claude-agy\migrate\manifest.key` on Windows, inside the plugin's cache folder, and `${XDG_STATE_HOME:-~/.local/state}/claude-agy/migrate/manifest.key` elsewhere. Without the key, `--uninstall` and `--restore` treat the manifest as unverified and do not restore its backups.
  - Plugin cache (models, `auto-probe.json`, `cli-capabilities.json`, journal, conversation locks) and the manifest key:
    - **PowerShell:** `Remove-Item -Recurse -Force "$env:LOCALAPPDATA\claude-agy"`
    - **Bash:** `rm -rf "${XDG_CACHE_HOME:-$HOME/.cache}/claude-agy" "${XDG_STATE_HOME:-$HOME/.local/state}/claude-agy"`
  - Migration state (`manifest.json` and rollback backups). `--uninstall` keeps both, so `--restore <backup-id>` still works until you delete them:
    - **PowerShell:** `Remove-Item -Recurse -Force "$env:USERPROFILE\.gemini\.claude-agy-migrate"`
    - **Bash:** `rm -rf "$HOME/.gemini/.claude-agy-migrate"`

## Testing

```bash
# Offline syntax, manifest, docs, and test suite (zero network, zero quota; runs in CI)
node scripts/check-syntax.mjs
node scripts/validate-manifest.mjs
node scripts/check-docs.mjs
node --test --test-concurrency=1 tests/agy-*.test.mjs tests/migrate-*.test.mjs tests/policy*.test.mjs tests/orchestrate-*.test.mjs tests/context-*.test.mjs tests/mod.test.mjs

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
node scripts/canary.mjs                    # probe the installed agy, compare with scripts/lib/compat/baseline.json
node scripts/canary.mjs --turns            # also one read-only AGY turn on gemini-4-hydrogen-low (spends quota)
node scripts/canary.mjs --update-baseline  # record the installed build, then:
node scripts/gen-compat.mjs                # regenerate docs/compatibility.md
node scripts/canary.mjs --print-schedule   # print a schtasks or crontab line that runs it daily
```

The canary runs only `--version` and help commands (`agy --version`, `agy --help`, `agy acp --help`) and reports version changes, flags that appeared or disappeared, and requirements a mode lost. It exits `16` when `agy` no longer has a flag a run mode depended on in the baseline, `2` for any drift under `--strict` or a failed `--turns` turn, and `0` otherwise; `--output <file>` keeps the JSON report. `--print-schedule` only prints the command: nothing registers a scheduled task. `scripts/check-docs.mjs` fails when `docs/compatibility.md` differs from what `scripts/gen-compat.mjs` generates.

## Documentation & Community

- [CHANGELOG.md](CHANGELOG.md) — Public release notes
- [docs/compatibility.md](docs/compatibility.md) — AGY versions tested, capabilities, supported modes and known issues (generated)
- [docs/native-cli.md](docs/native-cli.md) — Calling `agy` directly: print mode, images, stdin and settings
- [docs/models.md](docs/models.md) — Model names, family aliases and the model list cache
- [docs/mcp-and-profiles.md](docs/mcp-and-profiles.md) — MCP configuration, startup hangs and profiles
- [docs/acp-tool-updates.md](docs/acp-tool-updates.md) — Mapping MCP tool results into ACP `tool_call_update`, including `rawOutput`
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
