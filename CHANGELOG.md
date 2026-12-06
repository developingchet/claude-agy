# Changelog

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
