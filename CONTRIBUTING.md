# Contributing to `claude-agy`

Contributions that improve reliability, cross-platform behavior, documentation accuracy, or test coverage are welcome.

## Development Setup

1. Install **Node.js `>=22`** and **Git**.
2. Clone the repository and work from a feature or fix branch off `main`.
3. Keep the repository **zero-dependency**: all scripts must run on pure Node.js `>=22` standard library ESM (`node:*`) with no runtime npm packages.

## Running Offline Tests

All PR checks run completely offline with zero network calls and zero paid `agy` quota. The same commands work in Bash, PowerShell, and the Windows shell:

```bash
node scripts/check-syntax.mjs
node scripts/validate-manifest.mjs
node scripts/check-docs.mjs
node --test --test-concurrency=1 tests/agy.test.mjs tests/migrate.test.mjs tests/mod.test.mjs
```

`npm run check` and `npm test` run the same checks without installing anything.

`claude plugin validate --strict .` is the authoritative manifest check when the Claude Code CLI is available; `scripts/validate-manifest.mjs` and `scripts/check-docs.mjs` cover common structural and documentation failures offline, though not the validator's mod-code rules. The tests set `CLAUDE_AGY_TEST_ISOLATED=1` so they never read your own Claude or Antigravity settings.

Live integration tests (`AGY_LIVE=1`) are optional local smoke checks only; never require them in CI or automated PR checks.

## Engineering & Review Standards

- **Cross-platform rules (Linux, WSL, Windows):**
  - Spawn processes with `shell: false` and explicit argument arrays.
  - Refuse `.cmd`/`.bat` shims on Windows and Windows interop `agy.exe` inside WSL.
  - Never use `os.symlink` in migration flows.
  - Use atomic temp-file writes with Windows lock-retry backoff for persistent files.
  - Preserve strict path validation (reject UNC/device prefixes, Windows DOS device names, root/home/home-ancestor grants, and symlink escapes).
- **Security invariants:**
  - Never add `--dangerously-skip-permissions`, `--yolo`, arbitrary `--settings`, or permission-bypass `userConfig` options.
  - Preserve fail-closed Auto-mode enforcement (`exit 17` on unsupported versions or silent fallback).
  - Never read, log, copy, or migrate `~/.gemini` OAuth tokens or `~/.claude` credential files.
  - Keep `scripts/migrate.mjs` dry-run-first with SHA-256 `plan_id` confirmation, disabled `hooks.proposed.json`, and review-only permissions by default (only modifying `~/.gemini/antigravity-cli/settings.json` with opt-in `--apply-permissions deny-ask|all`, never auto-widening by default and refusing overly broad wildcards).
- **Agent Skills specification compliance:**
  - `skills/delegate/SKILL.md` and `skills/migrate/SKILL.md` must follow <https://agentskills.io/specification> using strictly the 6 official frontmatter keys (`name`, `description`, `license`, `compatibility`, `metadata`, `allowed-tools`).
  - `skills-ref validate skills/delegate` must pass. `skills/migrate` intentionally carries the single Claude Code extension `disable-model-invocation: true` so the model cannot invoke a mutating migration; the official validator reports that one field, and `scripts/check-docs.mjs` enforces the intended split. Do not remove the field without an equivalent guard.
  - Keep `SKILL.md` concise with imperative directives and relative links to `references/`.
- **Keep `scripts/migrate.mjs` decoupled:** Do not import `scripts/agy.mjs` into `scripts/migrate.mjs`.

## Pull Request Workflow

1. Open a focused branch (`fix/...`, `feat/...`, `docs/...`).
2. Add or update offline tests in `tests/` covering your change and edge cases.
3. Update `README.md`, `AGENTS.md`, and relevant `SKILL.md` / `references/` files if flags, exit codes, or behaviors changed.
4. Fill out `.github/PULL_REQUEST_TEMPLATE.md` accurately, including tests run and any tests not run.
5. Inspect staged files for personal paths, credentials, private launcher names and raw transcripts. For terminal demos, check the replay header, every displayed screen and the media metadata. Review the history reachable from the branch you intend to publish.

See [AGENTS.md](AGENTS.md) for the condensed repository architecture and invariants reference, and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) for community expectations.

## Public release verification

1. Set the public version in the plugin manifest, package and both skills, and update the supported versions table in `SECURITY.md`. Record the changes in the changelog.
2. In a fresh Claude profile, install the candidate with `claude plugin install agy --marketplace <absolute-checkout-path>`. Start a session in a different project and leave all plugin options unset.
3. Run `/agy-doctor --support`, request one native read-only review of a known bug, and send a follow-up to that reviewer. Verify the parent receives the answer and the journal shows one AGY run per requested turn. Check that an unavailable model produces its actual error.
4. Record the verified commit ID. Local preparation needs no tag. CI runs the offline suite on Windows, Linux and macOS with Node 22 and 24; if a version tag is published later, CI also checks it against the manifest.
5. Verify the advertised GitHub installation from a clean profile, and confirm the private vulnerability reporting form is reachable from a separate account. Check CI for the release commit before announcing it.
