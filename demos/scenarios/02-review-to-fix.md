# Review to fix

![AGY reviewer finds the coupon bug, then AGY worker fixes it and the test passes](../review-to-fix.gif)

**Recording:** 23s narrated excerpt. Observed: reviewer SUCCESS after 3 steps and 9.7s over stream-json; the worker fix and its passing test are the same ones shown in the [worker-fix](01-worker-fix.md) run.

**Goal:** show a reviewer finding a real bug, writing a regression test that fails, and a worker making that test pass.

**Audience:** someone who wants a second opinion, not just another code generator.

## Setup

Use the same checkout fixture and failing test as [worker fix](01-worker-fix.md). Start from the buggy `checkout.mjs` and the failing `checkout.test.mjs`.

## Prompts

```text
Have AGY review checkout.mjs as a read-only subagent. What goes wrong with a 25% coupon?
```

After the finding arrives:

```text
Ask that same AGY reviewer for one regression test for the coupon bug.
Return its test case in one line.
```

Then, after the test is shown:

```text
Have AGY apply the reviewer's regression test to the checkout fixture and fix
the cause. Prove the test fails on the old code and passes on the fix.
```

## Beats

The times below pace a full take. The published GIF is a 23-second narrated excerpt of it, so its own timing is shorter.

| Time | Screen |
| --- | --- |
| 0–5s | The buggy test fails |
| 5–10s | The review prompt is entered |
| 10–25s | `agy:reviewer` returns the coupon finding |
| 25–35s | Follow-up asks the same reviewer for one regression test |
| 35–50s | `agy:worker` applies the test and the fix in a worktree |
| 50–65s | The test fails on the old code, passes on the fix; diff is shown |
| 65–70s | `/agy-runs` shows the reviewer and worker entries |

## Pass condition

- The reviewer names the wrong formula and the file/line.
- The regression test fails against the original code and passes after the fix.
- The final diff is limited to the fixture.
- The journal shows separate reviewer and worker runs, each with a status.

Do not imply the reviewer edited the file; only the worker may change it.

## Sanitize

- Do not show the AGY conversation ID.
- Do not show the account, quota, or model picker if it contains personal data.
- Use the generic fixture, never the plugin repository itself.

## Caveats

- A follow-up can spend another AGY turn. Show `/agy-runs` before retrying.
- If the reviewer returns a permission denial, show it as a denial, not as a finding.
