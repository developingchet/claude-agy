# First five minutes

![Local install, AGY doctor success, and the first read-only review](../first-five-minutes.gif)

**Recording:** 23s narrated excerpt. Observed: doctor exited 0 and the reviewer returned the coupon finding.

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
/agy-doctor
```

Then:

```text
Have AGY review checkout.mjs as a read-only subagent. What goes wrong with a 25% coupon?
```

## Beats

The times below pace a full take. The published GIF is a 23-second narrated excerpt of it, so its own timing is shorter.

| Time | Screen |
| --- | --- |
| 0–8s | The local marketplace install succeeds |
| 8–15s | A new session opens in the fixture |
| 15–25s | `/agy-doctor` prints `AGY doctor: OK (exit 0)` |
| 25–40s | The review prompt is entered; `agy:reviewer` returns the coupon finding |
| 40–48s | `/agy-runs` shows one successful run |
| 48–50s | End caption: “install, doctor, first review” |

## Pass condition

- Installation succeeds from the local marketplace path.
- Doctor exits 0 with `ok: true` and `status: SUCCESS`.
- The reviewer identifies the wrong formula and the file.
- `/agy-runs` contains the corresponding run.

A green install alone is not the success criterion; the review must return the finding.

## Sanitize

- Use a fresh profile with no personal plugins or history.
- Do not show the marketplace path if it contains the recorder’s username; replace it with `$PLUGIN_DIR`.
- Do not show `agy login`, OAuth, email addresses, or quota values.
- The public marketplace command is verified; use the generic owner/repository name and do not show a local checkout path.

## Caveats

- Public marketplace installation succeeded from a fresh profile; loading the reviewer from that install still needs verification.
- If doctor exits 17, show the actual status and stop; do not trim it into a success.
