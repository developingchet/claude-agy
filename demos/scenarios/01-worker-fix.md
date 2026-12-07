# Worker fix

![AGY worker fixes the failing coupon test in a worktree and the test passes](../worker-fix.gif)

**Recording:** 23s narrated excerpt. Observed: the worker exited SUCCESS over ACP and the fixture test passed on the fix.

**Goal:** show a native AGY worker changing a real file, running the test, and returning a verified result.

**Audience:** someone deciding whether delegation is worth installing.

## Setup

```bash
mkdir -p ~/demo/checkout && cp demos/fixtures/checkout-fix/* ~/demo/checkout/
cd ~/demo/checkout && git init -q && git add . && git commit -qm fixture
node --test checkout.test.mjs
```

The test must fail with `actual: 50` and `expected: 150`.

Start Claude Code in that directory with the plugin loaded. Use a model with AGY quota and leave `default_transport` at `stream-json` unless Auto is unavailable.

## Prompt

```text
Have AGY investigate the failing checkout test, fix the cause in a worktree,
and prove it with a test as a subagent.
```

## Beats

The times below pace a full take. The published GIF is a 23-second narrated excerpt of it, so its own timing is shorter.

| Time | Screen |
| --- | --- |
| 0–4s | `node --test` fails with 50 vs 150 |
| 4–8s | The prompt is entered |
| 8–14s | Claude selects `agy:worker`; the status shows the worktree |
| 14–30s | AGY reads the file, changes the coupon calculation, runs the test |
| 30–40s | Handback shows the diff and a passing test |
| 40–50s | Claude reruns the test independently; `/agy-runs` shows one run |
| 50–55s | End caption: “one AGY run, verified diff” |

## Pass condition

- The test fails before delegation and passes afterward.
- The diff changes only `checkout.mjs` and uses `1 - percentOff / 100`.
- `/agy-runs` records exactly one AGY run with `SUCCESS`.
- The parent rerun passes without another AGY turn.

Do not claim “zero Claude subagent tokens” unless the run metadata shows `usage` 0.

## Sanitize

- Use a scratch repository, not a real project.
- Replace the home path with `~/demo/checkout` on screen or crop it.
- Hide AGY conversation IDs and account details.
- Do not show the model picker if it exposes an email address.
- Do not record `agy login` or any OAuth screen.

## Caveats

- Stream-json Auto can fail closed with exit 17 on some accounts. If it does, record the same worker in a session where Auto is available; do not substitute a different role and call it `agy:worker`.
- If the host reports a missing handback, check `/agy-runs` before retrying; a failed retry can spend another turn.
