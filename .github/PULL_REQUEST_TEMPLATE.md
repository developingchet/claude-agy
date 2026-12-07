## Purpose

<!-- Concise summary of what this PR changes and why. -->

## Linked Issue

<!-- Fixes #123 / Relates to #456 / N/A -->

## Tests Run (with Evidence)

<!-- List the exact commands run and their observed results (e.g., pass/fail counts). -->

- [ ] `node scripts/check-syntax.mjs`
- [ ] `node scripts/validate-manifest.mjs` (or `claude plugin validate --strict .`)
- [ ] `node scripts/check-docs.mjs`
- [ ] `node --test --test-concurrency=1 tests/agy-*.test.mjs tests/migrate-*.test.mjs tests/policy*.test.mjs tests/providers-*.test.mjs tests/orchestrate-*.test.mjs tests/context-*.test.mjs tests/mod.test.mjs`

```text
Paste concise test summary here
```

## Tests Not Run

<!-- Explicitly list any tests not run (for example, AGY_LIVE=1 live smoke tests or another OS) and why. -->

## Cross-Platform Compatibility (Linux / WSL / Windows)

- [ ] Subprocesses use `shell: false` with explicit argument arrays (no `.cmd`/`.bat` shims, no WSL->Windows `agy.exe` interop)
- [ ] No `os.symlink` introduced; path validation and atomic file writes remain cross-platform safe
- [ ] Verified path/line-ending behavior across POSIX and Windows conventions

## Security & Privacy Check

- [ ] No permission-bypass flags (`--dangerously-skip-permissions`, `--yolo`, arbitrary `--settings`, non-`auto` `--mode`) added or exposed
- [ ] Fail-closed Auto mode and credential isolation (`~/.gemini`, `~/.claude`) preserved
- [ ] No secrets, tokens, personal paths, `.env`, or local `CLAUDE.md` files included

## Documentation Updated

- [ ] `README.md` / `AGENTS.md` updated if user-facing behavior or constraints changed
- [ ] `skills/*/SKILL.md` and `skills/*/references/*` updated and compliant with <https://agentskills.io/specification>

## Rollback Plan

<!-- Explain how to revert this change cleanly if regressions occur (e.g., `git revert <sha>`, config/cache compatibility notes). -->
