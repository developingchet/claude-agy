# Cancellation

![Esc stops the host wait, cleanup terminates the AGY process tree, and the run is canceled](../cancellation.gif)

**Reconstruction for 0.1.4.** A 23-second example of a confirmed stop. The original
recording observed one stopped process tree and exit 130. The animation uses the current
status format and illustrates a run with no final token measurement.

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

## What to watch for

| Time | Screen |
| --- | --- |
| 0–6s | The worker starts the sample child process. |
| 6–11s | Esc interrupts the host wait. The child may still be running. |
| 11–17s | In this example `/agy-status cleanup` confirms one stop. |
| 17–23s | The tracked record is aborted, usage is unknown and a second cleanup finds no active runs. |

## Pass condition

Verify the process and its child are gone. If Esc already stopped them, the first
cleanup can report no active runs. If confirmation is missing, the record stays
unresolved. Check the recorded identity before retrying cleanup. A missing PID,
a cancellation request or a missing journal result alone cannot establish exit.
When available, the final journal result may show `CANCELED` with exit 130.

## Sanitize

- Do not show real process IDs from unrelated software; the fixture pid is synthetic.
- Crop the home path or show a generic `~/demo/cancel`.
- Do not show the model picker, account, or quota.

## Caveats

- This is the highest-value reliability demo, but it needs an AGY turn that spawns a real child process. A one-process turn does not demonstrate tree cleanup.
- The current cancellation path retains an unconfirmed PID and retries it. Show that behavior if it occurs; do not hide it.
