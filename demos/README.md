# Demo scenarios

Six 23-second demos illustrate observed workflows. The 0.1.4 cancellation and first-review
animations reconstruct the current terminal output with shortened rows and anonymized IDs.
The other four retain their original narrated excerpts. The [live review](live-review.md)
keeps the historical uncut cast for comparison.

| Scenario | Proves | Recording |
| --- | --- | --- |
| [Worker fix](scenarios/01-worker-fix.md) | Native `agy:worker` edits a worktree and a failing test becomes passing | [GIF](worker-fix.gif) |
| [Review to fix](scenarios/02-review-to-fix.md) | Reviewer finds the bug, its regression test fails, worker fixes it | [GIF](review-to-fix.gif) |
| [Cancellation](scenarios/03-cancellation.md) | Esc interrupts the wait and cleanup confirms the recorded child stopped | [GIF](cancellation.gif) |
| [Budget guard](scenarios/04-budget-guard.md) | `native_turn_limit=1` blocks a second AGY turn locally | [GIF](budget-guard.gif) |
| [Migration](scenarios/05-migration.md) | Dry-run, apply, verify, and roll back in an isolated profile | [GIF](migration.gif) |
| [First five minutes](scenarios/06-first-five-minutes.md) | Local install, doctor success, and a first review | [GIF](first-five-minutes.gif) |

Fixtures:

- `fixtures/checkout-fix/` — one failing pricing test.
- `fixtures/cancellation/` — a script with a real child process.
- `fixtures/migration/setup.mjs` — an isolated Claude home and AGY config.

