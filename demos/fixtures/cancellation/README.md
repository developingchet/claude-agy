# Cancellation fixture

`slow-check.mjs` starts a child process and then waits forever. It gives the demo a real two-process tree to cancel, instead of an idle one-process turn.

```bash
node slow-check.mjs
```

Do not leave it running outside the recording. Cancellation should remove both the script and its child.
