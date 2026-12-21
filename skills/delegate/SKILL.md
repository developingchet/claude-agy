---
name: delegate
description: "Routes AGY, Antigravity, and Gemini delegation requests from users or Claude agents. Handles requests such as 'have agy/gemini neon review our work as a subagent', general-purpose or mixed tasks, second opinions, implementation, documentation research, multi-step tasks checked by tests or a build, independent changes fanned out in parallel, reviews of one diff by several models, choosing a model for a task, and runs held to a token, cost or quota budget. Also handles read-only AGY diagnostics (models, quota, agents, conversations, runs, stats, doctor) and explicit /agy:delegate invocation."
license: MIT
compatibility: "Requires Node.js >=22, authenticated agy (>=1.3.5 Linux/macOS/WSL; >=1.4.4 Win11 24H2+), and Claude Code."
metadata:
  version: "0.1.5"
  spec: "https://agentskills.io/specification"
---

# Delegate to Antigravity CLI (`agy`)

Use when the current task calls for AGY or Gemini delegation or diagnostics. A natural-language request from the user or a coordinating Claude agent is sufficient.

Read [references/cli-and-docs.md](references/cli-and-docs.md) for all 25+ flags, the 14-code exit table, envelope schema, Mod internals, ACP details, and official doc links.

Official docs: [Antigravity](https://antigravity.google/docs), [Claude Code plugins](https://code.claude.com/docs/en/plugins/overview), and the [Agent Skills specification](https://agentskills.io/specification).

## 1. Choose Entrypoint

- For a subagent request, call Claude's `Agent` tool with `subagent_type: "agy:general"` for open-ended or mixed tasks, `"agy:reviewer"` for read-only reviews and codebase questions, `"agy:worker"` for edits, or `"agy:researcher"` for web research. Turn “our work” into concrete scope such as the uncommitted diff, relevant paths, or a commit range. Include the expected result. Put a named AGY model on the **first line of the Agent prompt**, for example `AGY model: neon` followed by a newline and the task. Leave the Agent tool's Claude model field unset. Omit the header to use configured defaults.
- If the current agent cannot spawn the requested role, tell the coordinating agent which role and model to launch. When a native subagent is optional, the wrapper can perform the task directly with equivalent mode and `--model` flags. If the user sets a limit on delegations, count Agent calls, including retries and verification, against that limit. When the host says a report was delivered, read the agent message before dispatching again. If the report is missing, tell the user.
- For diagnostics, call the wrapper's `doctor` (use `--support` for a shareable report), `models`, `quota`, `agents`, `runs`, `stats`, or `conversations list` entry point directly. Reserve conversation cleanup, compaction and termination for a user request. Direct the user to `/agy:migrate` for migration, restore and uninstall.

- **Mod (`hooks/register.mjs`):** Zero-token subagents (`agy:general` and `agy:worker` Auto, `agy:reviewer` `--read-only`, `agy:researcher` `--read-only --allow-url`; read-only roles pin `--transport stream-json`) and 9 commands (`/agy-status [cleanup|json]`, `/agy-pane [off]`, `/agy-stats`, `/agy-doctor [--support]`, `/agy-models [--refresh]`, `/agy-quota`, `/agy-runs`, `/agy-agents`, `/agy-conversations`). The Mod hands the actual AGY response or error back to the parent. If the requested model is exhausted, report it and ask before switching models.
- **CLI (`scripts/agy.mjs`):** `run`, `task`, `fanout`, `review`, `route`, `models [--refresh]`, `agents`, `conversations <list|compact|clean>`, `quota`, `runs [--id ID] [--incomplete] [--cwd <dir>] [--status <S>] [--limit N]`, `stats [--since <window>] [--cwd <dir>] [--failures N]`, `doctor`, `kill-pid`/`kill-pids`; `--help`/`-h`, `--version`/`-v`, `--pretty`, `--compact`.
- **Orchestration:** Use `task` for a change that tests or a build can check (`--verify "<cmd>"`, repeatable, no shell operators; `--retries N`; `--rollback-on-fail`). Use `fanout --tasks <file>` for independent changes that can run side by side; it leaves one branch per task and never merges, so review each branch and merge yourself. Use `review --diff <base> --reviewers <models>` for a second opinion from several models. Use `route --task "<text>"` to pick a model by task type and quota. `task --context-mcp` attaches a read-only workspace context server; it needs ACP, so it refuses `--budget-tokens`/`--budget-cost`. Pass run flags after `--`. Check `skipped_files` for review coverage and `worktree` for recovery after a fanout commit failure. Inspect `review_request` and `git_config_changed` in every envelope, and treat `--verify` as running agent-written code. See [references/cli-and-docs.md](references/cli-and-docs.md#orchestration-subcommands).

## 2. Key `run` Flags

- **Modes:** `--read-only`, `--allow-url` (needs `--read-only`), `--diff [base]` (implies `--read-only`), `--isolated` (implies `--read-only`; rejects `--add-dir` & `--diff`; strips instructions & `.git`).
- **Options:** `--cwd`, `--add-dir`, `--model`, `--effort <low|medium|high|xhigh|max>`, `--agent`, `--sync-claude-permissions <off|deny-ask|all>`, `--json-schema`, `--redact`/`--no-redact`, `--nonce-fence`, `--timeout`, `--stall-timeout`.
- **Transport & resume:** `--transport <stream-json|acp>` (`acp` is Auto-only; refuses `--read-only`, `--isolated`, `--diff`, and permission sync). `--enforce client` runs ACP under the Claude Code rules instead, with commands in AGY's terminal sandbox (exit `15` with `policy_violations` when a write is refused, `17` without a sandbox unless `--allow-unsandboxed`); `--auto-route settings` requests stream-json Auto through `--settings`. Reserve `--resume <id>`/`--resume-last` for timeouts or coupled state.
- **Containment:** `--contain <off|bwrap>` (`userConfig.containment`) runs AGY under bubblewrap on Linux and WSL2 only: a filesystem and process boundary with the workspace writable and the rest read-only. The network is shared, so it is not a full sandbox.
- **Native turn budget:** The optional `userConfig.native_turn_limit` caps AGY turns per Claude session. Each new or resumed `(agentId, turnId)` counts once; replayed steps and concurrent reservation retries do not double-count. A cap response reports local `used/limit` and `provider: not_launched`; this local budget is independent of AGY quota.
- **Run budgets:** `--max-tokens <N>` and `--max-cost <usd>` stop the run once reported usage passes the limit (best-effort: the last step overshoots; cost needs a priced model in `models.json`); `--min-quota <percent>` refuses to start below the cached quota and whenever quota is unknown; `--require-quota` is accepted for compatibility and exits `1` when no minimum is set. ACP runs (client enforcement included) refuse token and cost budgets. `task`, `fanout` and `review` share one budget across their children with `--budget-tokens`/`--budget-cost`.
- **Background:** Use the Agent tool's background option for native subagents. For direct CLI jobs, use the shell tool's background option. Never pass `--background` to the wrapper.

## 3. Write a Prompt File for Direct CLI Runs

Never pass `--prompt` from Claude Code shells. `Write` UTF-8 to a resolved absolute path (never `$TEMP` or `$XDG_RUNTIME_DIR`):
- **Windows:** `C:\Users\<user>\AppData\Local\Temp\agy-task-<id>.md`
- **Linux / WSL / macOS:** `/run/user/<uid>/agy-task-<id>.md` or `/tmp/agy-task-<id>.md`

Use four sections and delete after `agy.mjs` exits:

```markdown
## Task
<Self-contained objective>

## Workspace / Target Files
- Repository root: <abs-path>
- Focus paths: <explicit repo-relative or absolute paths>

## Constraints
- <Scope, read-only vs edit rules, tests>
- File creation: pass repo-relative (`./src/foo.ts`) or absolute paths; never bare names (`agy` may write to `~/.gemini/antigravity-cli/scratch/`).

## Expected Output
- <Summary, edits, or JSON shape>
```

## 4. Invoke & Platform Checks

```text
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy.mjs" run --prompt-file "<abs-prompt-path>" --cwd "<repo-root>" [flags...]
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy.mjs" doctor
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy.mjs" quota
```

Linux needs unprivileged userns for Auto; WSL needs WSL2 and native Linux `agy` (not `agy.exe`); Windows needs `agy >=1.4.4`, Win11 24H2+ (`>=26100`), and refuses `.cmd`/`.bat`.

## 5. Critical Exit Actions

Parse stdout JSON (`ok`, `status`, `exit_code`, `response`, `structured_output`, `conversation_id`, `changed_files`, `warnings`):

- **`0` (`SUCCESS`):** Return output and verify `changed_files`.
- **`10` (`QUOTA_EXHAUSTED`):** Stop without retrying; report exhaustion.
- **`11` (`AUTH_REQUIRED`):** Ask user to run `agy login` interactively (include `auth_url`).
- **`12` (`TIMEOUT`):** Keep partial `response` / `conversation_id`; offer `--resume <id>` or larger `--timeout`.
- **`15` (`PERMISSION_DENIED`):** The run did not complete because of a refusal. Report the partial `response`, `changed_files`, `denied_actions` and the refused target and rule from `warnings` (a "Likely cause" is not confirmed); never bypass or resume unchanged, narrow scope or policy instead. A synced `ask` rule denies in headless Auto. A run that completed despite a refused action exits `0`: return its output with its `denied_actions` and the refusal warning from `warnings`.
- **`17` (`AUTO_UNAVAILABLE`):** Fail closed; suggest `--read-only` or OS/WSL2/`agy` upgrade. With status `CONTAINMENT_UNAVAILABLE`, `--contain bwrap` could not start on this host and nothing ran; never retry with `--contain off` unless the user asks.
- **`18` (`BUDGET_EXCEEDED`):** Report `budget.used` against `budget.limits`; do not raise the budget or resume without the user's say.
- **`130` (`CANCELED`):** Report cancellation cleanly.

See [references/cli-and-docs.md](references/cli-and-docs.md) for `1`, `2`, `3`, `13`, `14`, `16`.

## 6. Verify & Security

- Check `changed_files` (`added`, `modified`, `deleted`, `head_changed`, `unexpected_in_readonly`), inspect edits, and run tests. Alert if `unexpected_in_readonly` is `true`.
- Check quota beforehand via zero-quota `quota` (or `/agy-quota`).
- Never pass `--dangerously-skip-permissions`, `--yolo`, `--settings`, or non-`auto` `--mode`, nor read `~/.gemini` OAuth or `~/.claude` credentials. Run untrusted repos in a VM/container.
