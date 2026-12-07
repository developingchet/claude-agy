# Cancellation

![Esc stops the host wait, cleanup terminates the AGY process tree, and the run is canceled](../cancellation.gif)

**Recording:** 23s narrated excerpt. Observed: cleanup reported `stopped 1 of 1`; the run stayed in the journal with exit 130.

**Goal:** show Esc interrupting a live AGY worker and removing the child process tree, with no orphan left in `/agy-runs`.

**Audience:** someone who runs long delegated tasks and worries about stray processes.

## Setup

```bash
mkdir -p ~/demo/cancel && cp demos/fixtures/cancellation/* ~/demo/cancel/
cd ~/demo/cancel
```

Start Claude Code with the plugin loaded. Use a scratch repository or directory; the fixture writes nothing.

## Prompt

```text
Use agy:worker to run node slow-check.mjs in ~/demo/cancel and wait for it
to finish. Do not edit any files.
```

Wait until the screen shows the child pid from `slow-check.mjs`. The worker must still be running.

## Beats

The times below pace a full take. The published GIF is a 23-second narrated excerpt of it, so its own timing is shorter.

| Time | Screen |
| --- | --- |
| 0–5s | The prompt is entered |
| 5–12s | `agy:worker` starts; the fixture prints its child pid |
| 12–16s | Press Esc once |
| 16–20s | Claude shows “Interrupted” / “stopped”; the AGY process exits |
| 20–25s | `/agy-runs` shows the run as `CANCELED` (exit 130); `/agy-status` shows the Mod's record as `aborted`; `/agy-status cleanup` reports no active run |
| 25–28s | End caption: “child and grandchild terminated; run status retained” |

## Pass condition

- Both the `slow-check.mjs` process and its child are gone after Esc.
- `/agy-runs` shows the run as `CANCELED` with exit 130, and `/agy-status` shows it as `aborted`, not still running.
- `/agy-status cleanup` reports no active or orphaned runs.
- A second cleanup does not report an unconfirmed PID.

If the run shows `orphaned` with a retained PID, that is the failure case; stop and report it rather than cutting the recording.

## Sanitize

- Do not show real process IDs from unrelated software; the fixture pid is synthetic.
- Crop the home path or show a generic `~/demo/cancel`.
- Do not show the model picker, account, or quota.

## Caveats

- This is the highest-value reliability demo, but it needs an AGY turn that spawns a real child process. A one-process turn does not demonstrate tree cleanup.
- The current cancellation path retains an unconfirmed PID and retries it. Show that behavior if it occurs; do not hide it.
