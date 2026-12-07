# AGENTS.md

Repository-scoped engineering guide for coding agents and contributors working on `claude-agy` (the `agy` Claude Code plugin).

## Repository Layout

- `package.json` & `.gitattributes` — npm shortcut scripts (`check`, `test`, `typecheck`, `contract`, `mutate`) with no dependencies, and LF normalization for every text file.
- `demos/` — six 23-second narrated demos (`worker-fix.gif`, `review-to-fix.gif`, `cancellation.gif`, `budget-guard.gif`, `migration.gif`, `first-five-minutes.gif`), their storyboards and fixtures; `live-review.md`, `live-review.gif` and `live-review.cast` keep the raw native review and document live coverage.
- `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` & `.claude-plugin/icon.png` — Claude Code plugin manifest (`name`, `displayName`, `version`, `repository`, `homepage`, `network.hosts`, `icon`, `types`, `userConfig`), marketplace entry, and plugin icon.
- `types/index.d.ts` — TypeScript module augmentation declaring the `PluginState['agy']['runs']` schema for `claude plugin validate --strict`.
- `hooks/hooks.json` & `hooks/register.mjs` — Zero-Haiku Claude Code Mod registering dynamic `agy:general`, `agy:worker`, `agy:reviewer`, and `agy:researcher` subagents, instant slash commands (`/agy-status`, `/agy-pane`, `/agy-doctor`, `/agy-models`, `/agy-quota`, `/agy-runs`, `/agy-agents`, `/agy-conversations`), and a live `AGY run` pane.
- `scripts/agy.mjs` — Fail-closed wrapper around the official Antigravity CLI (`agy`) supporting `run`, the orchestration subcommands `task`, `fanout`, `review` and `route`, `models`, `agents`, `conversations`, `quota`, `runs`, `doctor`, `kill-pid`, and `kill-pids`. It parses global flags, dispatches subcommands, and re-exports the wrapper API the tests import.
- `scripts/lib/` — Pure Node.js helper modules (`acp.mjs`, `journal.mjs`, `models.mjs`, `permissions.mjs`, `review.mjs`, `schema-validate.mjs`, `util.mjs`) and the wrapper's modules:
  - `cli.mjs` (exit codes, `CliError`, JSON output), `host-env.mjs` (WSL detection, scrubbed environment, path validation), `binary.mjs` (binary resolution, version and Auto support, capability probes), `plugin-config.mjs` (option validators, `userConfig` and settings layering);
  - `run-args.mjs`, `run-preflight.mjs`, `settings-file.mjs` (long generated `--settings` passed as an owner-only file), `turn.mjs` (stream-json turn and prompt gate), `progress.mjs`, `classify.mjs`, `run-output.mjs`, `envelope.mjs`, `git-snapshot.mjs` and `cmd-run.mjs` for `run`;
  - `client-enforcement.mjs` (run setup and reporting for `--enforce client`), `client-rules.mjs` (Claude rules as the client policy), `acp-policy.mjs` (ACP permission broker and write auditor), `permission-answers.mjs` (answer-file channel to the person) and `workspace-guard.mjs` (pre-run workspace copy and revert);
  - `cmd-models.mjs` (`models`, `quota`), `cmd-agents.mjs` (`agents`, `conversations`), `cmd-runs.mjs`, `doctor.mjs`, `process-tree.mjs` (process-tree kill, PID verification) and `cmd-kill.mjs` (`kill-pid`, `kill-pids`);
  - `orchestrate/` for the subcommands that compose `run` as child processes: `args.mjs` (flag parsing, reserved run flags), `child-run.mjs` (spawning `agy.mjs` subcommands), `verify.mjs` (`--verify` parsing without a shell, program resolution, bounded execution), `git-ops.mjs` (hardened git calls, snapshots, rollback, the git configuration guard), `merge-plan.mjs` (`git merge-tree` order and conflicts), `task.mjs`, `fanout.mjs`, `second-opinion.mjs` (`review`), `router.mjs` with its cost table `models.json` (`route`);
  - `providers/` for the provider CLIs `run --provider` drives: `interface.mjs` (adapter typedefs, `defineProvider`), `forbidden-flags.mjs` (provider ids and bypass flags, import-free), `common.mjs` (binary resolution without shims, scrubbed environment, help-flag probe, shared error patterns), `turn.mjs` (spawn, stream parsing, kill switches), `classify.mjs` (exit codes), `run.mjs` (run setup), `workspace-config.mjs` (repository configuration each CLI would load), `commands.mjs` (`doctor --provider`, `models --provider`), `index.mjs` (registry) and one adapter each: `agy.mjs`, `codex.mjs`, `gemini.mjs`, `copilot.mjs`, `opencode.mjs`, each citing the documentation it follows;
  - `context/` for the handover bundle and the context MCP server: `workspace-fs.mjs` (containment, credential-file refusal, bounded reads), `project-rules.mjs`, `bundle.mjs`, `mcp-server.mjs` (protocol and tools) and `mcp-launch.mjs` (ACP `mcpServers` entries, tool-call matching).
- `scripts/context-mcp.mjs` — Read-only stdio MCP server entry (`--workspace`, `--task-context`) that `task --context-mcp` attaches to an ACP session.
- `scripts/migrate.mjs` — Standalone, dry-run-first, reversible migration utility from Claude Code assets to Antigravity (`agy`): the CLI entry, re-exporting the migration API the tests import. Kept decoupled from `scripts/agy.mjs` and its modules; its implementation lives in `scripts/lib/migrate/`:
  - `cli-args.mjs` (flags, `--only` groups), `constants.mjs` (denylist, field maps, sibling script paths), `fs-utils.mjs` (atomic writes, hashing, canonical JSON, `plan_id`), `path-guard.mjs` (containment, UNC/device path refusal, runtime paths);
  - `frontmatter.mjs`, `asset-convert.mjs` (commands, rules, agents, memory chunking), `mcp-transform.mjs`, `hooks.mjs` (disabled `hooks.proposed.json`), `permission-patterns.mjs` and `permission-rules.mjs` (permission translation and its widening guards), `plugin-discovery.mjs`;
  - `build-plan.mjs` runs the planning steps over `plan-context.mjs`: `plan-user-assets.mjs`, `plan-projects.mjs`, `plan-mcp.mjs`, `plan-plugins.mjs`, `plan-permissions.mjs`, `plan-local-state.mjs`, `plan-parity.mjs`, then `only-filter.mjs` and `plan-finalize.mjs` (ordering and `plan_id`);
  - `apply.mjs`, `manifest.mjs` (manifest and backups), `native-import.mjs` with `agy-binary.mjs`, `uninstall-plan.mjs`, `uninstall-apply.mjs`, `status.mjs`, `restore.mjs`, `output.mjs` and `run.mjs` (the CLI dispatcher).
- `scripts/mcp-hidden.mjs` — Windows launcher that starts a migrated stdio MCP server without a console window; `migrate.mjs` copies it into `claude-user/` and points each user-scoped stdio server at it.
- `scripts/validate-manifest.mjs` — Offline structural validation of `plugin.json`, `hooks/hooks.json`, skill frontmatter, and relative `references/` links. It is a fast offline subset, not a replacement for `claude plugin validate --strict`.
- `scripts/check-syntax.mjs` — Discovers every `**/*.mjs` under the plugin root and runs `node --check` once per file; the CLI only parses the first filename otherwise.
- `scripts/check-docs.mjs` — Offline documentation check: required community files, relative Markdown links, issue-form structure, and version agreement between `plugin.json` and `package.json`.
- `scripts/typecheck.mjs` with `jsconfig.json` (scripts, Node types) and `hooks/jsconfig.json` (hooks module, engine types) — checkJs with a pinned TypeScript; `scripts/mutate.mjs` with `scripts/mutate-operators.mjs` — dependency-free mutation testing on a temporary copy of the repository.
- `skills/delegate/` — `/agy:delegate` skill (`SKILL.md` + `references/cli-and-docs.md`).
- `skills/migrate/` — `/agy:migrate` skill (`SKILL.md` + `references/mappings.md`).
- `tests/` — Offline test suite (`agy-*.test.mjs` by wrapper feature with shared helpers in `helpers/agy-harness.mjs`, `migrate-*.test.mjs` by migration feature with shared fixtures in `helpers/migrate-fixtures.mjs`, `orchestrate-*.test.mjs` and `context-*.test.mjs` on temporary git repositories, `providers-*.test.mjs` against the fake provider CLIs in `fakes/`, `mod.test.mjs`, `fake-agy.mjs`), the engine API contract test (`contract.test.mjs` with `contract-types.mjs`), `claude plugin test` files (`plugin/*.test.ts`) and opt-in live drift suite (`live-drift.test.mjs`).

## Offline Verification Commands

Run syntax checks and the full offline test suite without requiring live `agy` credentials or paid quota:

```bash
node scripts/check-syntax.mjs
node scripts/validate-manifest.mjs
node scripts/check-docs.mjs
node --test --test-concurrency=1 tests/agy-*.test.mjs tests/migrate-*.test.mjs tests/policy*.test.mjs tests/providers-*.test.mjs tests/orchestrate-*.test.mjs tests/context-*.test.mjs tests/mod.test.mjs
```

`--test-concurrency=1` keeps the Windows process-tree tests deterministic; they share the host with the CLI suites otherwise.

The tests set `CLAUDE_AGY_TEST_ISOLATED=1` so the wrapper never reads the host's real Claude or Antigravity settings. `AGY_BIN` only selects the binary under test and must not change settings, cache, or audit behaviour.

`claude plugin validate --strict .` is the authoritative manifest check when the Claude Code CLI is available; `scripts/validate-manifest.mjs` and `scripts/check-docs.mjs` cover common structural and documentation failures offline, but not the validator's mod-code rules.

Further checks, none of which adds a `package.json` dependency:

```bash
npm run typecheck    # checkJs with pinned TypeScript; fails only on paths listed in REQUIRED_CLEAN in scripts/typecheck.mjs
npm run contract     # hooks/register.mjs against the engine API types (skips the comparison when no types are on disk)
claude plugin test . # tests/plugin/*.test.ts through the engine's test kit
npm run mutate -- --file scripts/lib/permissions.mjs --test "node --test --test-concurrency=1 tests/agy-permissions.test.mjs" --max 20
```

`scripts/typecheck.mjs` installs `typescript` and `@types/node` at pinned versions into `node_modules/.cache/`. The engine writes its types to `.claude-plugin/types/` (gitignored) when it loads the plugin; `CLAUDE_CODE_TYPES` points the contract test and the hooks typecheck at another copy. `scripts/mutate.mjs` mutates a temporary copy of the repository, never the working tree; CI runs it only on manual `workflow_dispatch`.

Live drift checks against a real authenticated `agy` binary are strictly opt-in in `tests/live-drift.test.mjs` (`AGY_LIVE=1` for zero-quota probes, `AGY_LIVE=1 AGY_LIVE_TURNS=1` for three single-turn checks that spend quota) and must never run in CI.

## Engineering Constraints

- **Zero runtime dependencies:** Use only Node.js `>=22` standard library ESM modules (`node:*`). Do not introduce `package.json` runtime dependencies or external binaries beyond `agy`, `git` and the provider CLIs `run --provider` drives (`codex`, `gemini`, `copilot`, `opencode`).
- **Claude Code Mod VM rules (`hooks/register.mjs`):** Must stay pure Mod-VM JavaScript with zero `node:*` imports, zero `Buffer`/`setTimeout`/`import()`, literal `atom` and `$.env` keys, and `$` passed only to top-level `function` declarations.
- **Cross-platform safety (Linux, WSL, Windows):**
  - Always invoke subprocesses with `shell: false` and explicit argument arrays.
  - Refuse `.cmd` / `.bat` wrappers for `agy` on Windows; prefer native Linux `agy` inside WSL over Windows interop `agy.exe`.
  - Never call `os.symlink` in migration code (Windows privilege restrictions); use `@` imports for local instructions and POSIX forward slashes in `skills.json`.
  - Use atomic temp-file-plus-rename writes with Windows `EPERM`/`EBUSY`/`EACCES` retry backoff for state and cache files.
  - Validate paths against UNC/NT-device prefixes, Windows reserved DOS device names, broad directories (root, home, home ancestors), and symlinks escaping containment.

## Security Invariants (Non-Negotiable)

1. **Fail-closed Auto mode:** Never pass `--dangerously-skip-permissions`, `--yolo`, arbitrary `--settings`, or non-`auto` `--mode` overrides. Reject them with exit code `1` (`USAGE_ERROR`). If `agy` reports non-`auto` mode or attempts default-mode fallback before step 1, terminate the process tree and exit `17` (`AUTO_UNAVAILABLE`). Only the wrapper generates `--settings`. The `auto_route: "settings"` route requests Auto through `"agentMode": "auto"` inside that generated object instead of `--mode auto`; it keeps every fallback check, and because the stream cannot prove the applied mode it records `provenance.auto_mode_proof: "unverified"`.
2. **Never touch credentials:** Never read, copy, log, or transmit `~/.gemini` OAuth tokens, `~/.claude` credential files (`.credentials.json`, `credentials.json`, `auth.json`), `~/.codex/auth.json`, `gh` or Copilot tokens, or opencode's auth store. Scrub ambient API-key env vars (`GEMINI_API_KEY`, `GOOGLE_API_KEY`, etc.) before spawning `agy`, and each provider's own credential and bypass variables (its adapter's `scrubEnvKeys`) before spawning that provider. Provider runs use the signed-in account and never start or answer a sign-in: output that shows an interactive sign-in stops the run as `AUTH_REQUIRED`.
3. **Safe migration defaults:** `scripts/migrate.mjs` must remain dry-run by default, require a matching SHA-256 `plan_id` for `--apply`, keep hooks strictly disabled in `hooks.proposed.json`, never auto-apply or widen `permissions`, and enforce the self-delegation denylist. Allow rules found only in repository settings stay review-only (`project_allow_review_only`) and are never merged into the user-wide AGY settings file; restore plans bind destination roots, modes, and both hashes and re-check them before writing. Live `skills.json`/`agents.json` pointers stay behind `--experimental-json-registry`; the default copies files into documented AGY directories (`~/.gemini/config/plugins/claude-user/skills/`, `plugins/claude-<slug>/skills/`, and `claude-user/agents/`).
4. **Honest boundaries:** Do not claim native CLI modes are full OS containment sandboxes or make unverified SLA/isolation promises.
5. **ACP is Auto-only, except client enforcement:** `--transport acp` must refuse `--read-only`, `--isolated`, `--diff` and permission sync because ACP cannot apply `--settings`; the refusal runs after `userConfig`/settings merge so a configured `default_transport: "acp"` cannot carry those modes in. Mod read-only roles always pass `--transport stream-json`. In Auto mode client-side permission prompts are rejected, never auto-approved, except for the read-only tools of the context server the run attached itself (`task --context-mcp`, per-run name matched by `context/mcp-launch.mjs`), which are answered `allow_once`; under client enforcement its `read_file` is judged by the Read rules. The one deliberate exception is `--enforce client` (`userConfig.enforcement: "client"`): the session runs in AGY's ACP `default` mode and the client decides every permission request with the Claude Code rules (user and managed settings; project allow rules stay review-only, project deny and ask rules apply). It answers only `allow_once` or `reject_once`, never `allow_always`; an ask goes to the person through the answer file and a missing answer, timeout or absent `--answer-dir` is a deny. AGY does not ask before writes, so writes are audited from the tool-call stream: a refused write kills the tree, is reverted from the pre-run workspace copy when it lies in the workspace (reported `reverted: false` otherwise) and exits `15` with `policy_violations`; a command that finishes without a permission request stops the run the same way. Client mode launches `agy acp --sandbox`; a host, CLI or session without the terminal sandbox (no `auto` offered) exits `17` unless `--allow-unsandboxed` is passed explicitly, and a `BypassSandbox` command request always goes to the person. A mode change away from `default` at any point exits `17`. Project settings cannot set `enforcement` or `auto_route`.
6. **Bounded inputs:** Reject unsupported `--json-schema` constructs (`$ref`, `if`/`then`, `not`, `patternProperties`, `uniqueItems`, `multipleOf`, `dependencies`, tuple `items`, ...) before dispatch. Resolve migration destinations through real parent directories and re-check containment at apply time; native-import plans bind every staged file, including denylisted directories, by hash.
7. **Fail closed per provider:** Every provider in `scripts/lib/providers/` runs only in a read-only mode or a sandboxed write mode that its own CLI enforces, with every safety-relevant flag chosen by the adapter; caller flags are never forwarded. Each provider's approval, sandbox and tool-restriction bypass flags live in `forbidden-flags.mjs` and are refused with exit `1` by `run-args.mjs` and by the Mod's slash commands. A mode the CLI cannot enforce (opencode writes: no OS sandbox) or whose flags the installed build lacks (copilot without `--sandbox`) is refused before the CLI starts: exit `17` for write runs, `1` or `16` for read-only. A write-capable tool event in a read-only run kills the tree (exit `15`), a resume that reports another session id kills it (exit `1`), and a provider's `stderrGuard` match (Gemini ignoring `--admin-policy`) kills it (exit `17`). Workspace configuration never starts processes or adds tools in a provider run: an adapter switches each such source off with the CLI's own controls (Gemini's MCP allow list and generated system settings in read-only runs, opencode's `OPENCODE_DISABLE_PROJECT_CONFIG`) or refuses the run with exit `17` before launch (`workspace-config.mjs`: Gemini project `.env` and include directories, Codex `.codex/` project files, Copilot repository MCP, LSP, hook, plugin and extension files), and a check never reads or reports environment-file values. AGY-only controls (permission sync, client enforcement on write runs, ACP, `--agent`) are refused for other providers, never silently dropped. Project settings cannot set `default_provider`. A new adapter cites the documentation it follows in its header and adds its fake CLI and `providers-*` tests.
8. **Permission translation cannot widen:** A translated prefix allow (`Bash(npm test:*)`) must not match shell chaining (`;`, `&&`, `|`, command substitution), shell interpreters, or wildcard interpreter forms (`bash*`, `cmd*`), and settings-relative paths must not resolve outside their settings directory.

## Agent Skills Specification Rules

Both skills follow <https://agentskills.io/specification> with one Claude Code extension for migration.

- `skills-ref validate skills/delegate` passes unchanged.
- `skills-ref validate skills/migrate` reports exactly one deviation: `disable-model-invocation`, which the specification does not allow. The field is required to keep migration user-invoked; removing it would let the model run a mutating migration on its own, so the extension stays and `scripts/check-docs.mjs` enforces that it is present on `migrate` and absent from `delegate`. Report any other validation error as a defect.

- Frontmatter uses the six portable keys `name`, `description`, `license`, `compatibility`, `metadata`, and `allowed-tools`. The single Claude Code extension is required on `migrate` only: `disable-model-invocation: true` keeps migration user-invoked.
- `name` matches the parent directory name (`delegate`, `migrate`).
- Descriptions are third-person and identify natural-language triggers. Delegation is available to Claude, including explicit requests for a Gemini model. Migration requires direct user invocation.
- `allowed-tools`, when a skill needs to restrict tools, uses a space-separated string.
- Bodies use concise imperative directives for Claude and progressive disclosure via relative links to `references/`.

## PR Checklist

- [ ] Syntax checks and the offline suite (`npm test`, the command under Offline Verification Commands) pass.
- [ ] Changes tested or verified against Linux/WSL/Windows path and process-handling rules.
- [ ] Security invariants preserved (no permission bypasses, no credential reads, fail-closed Auto).
- [ ] `README.md`, `SKILL.md`, and `references/` updated for any user-visible flag, exit code, or config change.
- [ ] No personal paths, secrets, `.env` files, or local `CLAUDE.md` files staged.
