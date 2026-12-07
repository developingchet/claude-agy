# Budget guard

![First AGY review succeeds and the second is capped locally before dispatch](../budget-guard.gif)

**Recording:** 23s narrated excerpt. Observed: the second request returned the local `1/1` cap message; the AGY journal held one run.

**Goal:** show the local native-turn budget stopping a second AGY turn before it spends quota.

**Audience:** someone who wants delegation without an unbounded retry loop.

## Setup

Use a fresh Claude profile so the setting is visible from the start:

```text
claude plugin configure agy@claude-agy
```

Set `native_turn_limit` to `1`, then start a new session in the checkout fixture. Confirm the value is present in the plugin configuration before recording.

## Prompt

```text
Use agy:reviewer for two separate read-only reviews of checkout.mjs.
The first should report the coupon bug; the second should check the fix.
```

Follow the host’s prompts. The first review may run; the second must be refused locally with the exact `used/limit` reservation and `provider: not_launched`.

## Beats

The times below pace a full take. The published GIF is a 23-second narrated excerpt of it, so its own timing is shorter.

| Time | Screen |
| --- | --- |
| 0–5s | Plugin configuration shows `native_turn_limit = 1` |
| 5–10s | The two-review prompt is entered |
| 10–20s | First reviewer runs and returns the finding |
| 20–28s | Second reviewer receives the local limit message |
| 28–35s | `/agy-runs` shows exactly one AGY run |
| 35–38s | End caption: “second turn blocked before dispatch” |

## Pass condition

- The first run appears in `/agy-runs`.
- The second request shows a local limit message, not an AGY error.
- The AGY journal contains exactly one run for the session.
- No quota message or retry loop appears.

## Sanitize

- Do not show the account-level quota values; they are personal usage data.
- Do not show the model picker or any email address.
- Show only the plugin option and the run journal.

## Caveats

- The host may report two completed subagents even when the second was blocked locally. Show `/agy-runs` as the authoritative count.
- Do not describe the local budget as AGY quota enforcement; they are separate.
