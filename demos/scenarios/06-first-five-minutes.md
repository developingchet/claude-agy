# First five minutes

![Local install, AGY doctor success, and the first read-only review](../first-five-minutes.gif)

**Reconstruction for 0.1.4.** The 23-second walkthrough uses a local install,
an excerpt from the support report and a real read-only review on Claude Code 2.1.348.
The example recorded 38,171 tokens with no price estimate. Counts depend on context.

**Goal:** show a clean install, a zero-quota doctor success, and one real review.

**Audience:** a new user deciding whether the first run works.

## Setup

Use a fresh Claude profile and the local checkout:

```bash
claude plugin install agy --marketplace /absolute/path/to/claude-agy
```

Open a new session in a copy of the checkout fixture. Leave all plugin options unset.

## Prompts and commands

```text
/agy-doctor --support
```

Then:

```text
Have AGY review checkout.mjs as a read-only subagent. What goes wrong with a 25% coupon?
```

## What to watch for

| Time | Screen |
| --- | --- |
| 0–6s | Install from a local checkout and open a new session. |
| 6–11s | The support report shows a successful configuration and model check. |
| 11–17s | The reviewer identifies the coupon bug in the fixture. |
| 17–23s | `/agy-status` shows completion, measured tokens and an unknown cost. |

## Pass condition

Check that the reviewer finds the incorrect formula and exits successfully.
The measured and priced run counts should match the available telemetry.
Use `/agy-runs` for journal details when journaling is enabled.

## Sanitize

- Use a fresh profile with no personal plugins or history.
- Do not show the marketplace path if it contains the recorder’s username; replace it with `$PLUGIN_DIR`.
- Do not show `agy login`, OAuth, email addresses, or quota values.
- The public marketplace command is verified; use the generic owner/repository name and do not show a local checkout path.

## Caveats

- Public marketplace installation succeeded from a fresh profile; loading the reviewer from that install still needs verification.
- If doctor exits 17, show the actual status and stop; do not trim it into a success.
