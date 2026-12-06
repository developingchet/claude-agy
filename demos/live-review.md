# A native AGY review in Claude Code

![Claude launches a background AGY reviewer, receives its finding, resumes it and receives a regression test](live-review.gif)

Recorded in an interactive Claude Code 2.1.336 session on Windows. The plugin was loaded with `--plugin-dir`. The GIF renders excerpts from the real console buffer. Captions were added, idle waits shortened, and local paths and session identifiers omitted. The [terminal recording](live-review.cast) contains the same excerpts without captions.

### What happened

1. The user asked for a read-only AGY review of `checkout.js` using `claude-sonnet-5-5-low`. Claude selected `agy:reviewer` and launched it in the background. The agent list showed both `main` and the reviewer.
2. The reviewer returned a specific bug. A 25% coupon on a $200 order charged $50. The expected charge was $150. The source file was unchanged.
3. The user asked the same reviewer for a regression test. The first follow-up hit a read-only permission denial. Claude retried and offered its own answer while waiting. The AGY-authored test arrived afterward. The journal recorded `SUCCESS → PERMISSION_DENIED → SUCCESS`, all with the same AGY conversation ID.

The retry matters because a follow-up can spend more than one AGY turn. When a background task has not delivered a result yet, check its status before resending. The agent list and follow-up shown here establish background visibility and resumption. A separate interactive test below covers the reviewer pane, queued messages and cancellation.

### Reproduce the review

Put this line in `checkout.js` in a scratch project:

```js
export function totalAfterCoupon(subtotal, percentOff) { return subtotal * (percentOff / 100); }
```

Start Claude Code in that project with the plugin loaded. Select a model with available AGY quota. Send the second message after the finding arrives.

```text
Have AGY review checkout.js as a read-only subagent using claude-sonnet-5-5-low. What goes wrong with a 25% coupon?

Ask that same AGY reviewer for one regression test for the coupon bug. Return its test case in one line.
```

## Live coverage

These results cover specific Windows runs. A passing fixture test or a green CLI exit alone does not establish that a user received the intended outcome.

| Workflow | Observed outcome |
| --- | --- |
| Native reviewer, background UI and handback | The recording shows Claude selecting the role, the model and read-only mode in its status, the parent receiving the finding, and same-conversation resumption. |
| Migrated skill through the native reviewer | After a full user migration, `agy:reviewer` invoked the migrated `python-patterns` skill and returned its first principle, `Readability Counts`, in the same AGY conversation. |
| Migrated permission rule under ACP | A matching migrated deny rule (`command(regex:^echo AGY-DENY-PROBE...`) did not block an `agy:general` command over ACP; the command ran. The wrapper now warns about this. Stream-json enforcement and the exact ACP cause remain unverified. |
| Native general agent | Claude Code selected `agy:general` for a mixed investigation, fix and verification request. With ACP and AGY model `claude-sonnet-5-5-low`, it corrected `count + unitPrice` to multiplication. The original test for six units at seven each had failed with 13 and passed with 42 on an independent rerun. |
| Single-delegation request | The same foreground session launched three agents despite an explicit request to delegate once. The AGY journal showed general (success), reviewer (permission denied, exit 15) and general (success). Claude reported three completed subagents. Host completion counts do not establish provider success or enforce a quota budget. |
| Enforced native dispatch budget | A fresh Claude profile persisted `native_turn_limit=1` through installation and restart. Claude requested two foreground reviewers in one session. The first read the expected fixture value, the second returned a local limit message, and the provider journal contained exactly one run. |
| Reviewer pane and cancellation | An interactive session opened the named reviewer in the agent picker. Its pane accepted a follow-up while AGY was active and displayed `1 queued`. The subsequent AGY handback contained the unique marker requested in that follow-up. In another turn, Esc displayed “Interrupted” and “stopped”; the streaming AGY process exited within one second. This process had no descendants when interrupted. |
| Migration and rollback | A real host rejected model invocation of the migration skill. In a disposable home, a skills-only CLI preview left the destination untouched. Apply created the required plugin manifest and real AGY listed the skill. Restore recovered the original file hash. Uninstall removed the discovery marker and catalog entry while preserving the source and unrelated files. |
| Full user-profile migration | A user-level migration into a real AGY profile created the expected skills, agents, rules, MCP servers and plugin directories. `agy plugin list` and `agy agents` showed them. A temporary deny-rule probe was restored and the original settings hash was recovered. |
| Direct delegation skill | A previous live `/agy:delegate --read-only` run returned a correct pricing finding without spawning a native reviewer. |
| Hydrogen Low read-only run | On `agy 1.5.25`, an explicit `gemini-4-hydrogen-low` read `sample.txt` and returned its marker and the product of two values (42). The configured default effort was ignored because the model names its own effort. |
| Auto fallback gate | On `agy 1.5.25`, a non-read-only Auto run in an empty directory returned exit 17 in 3.5 s with `prompt_dispatched: false`, `actions_before_kill: { prompt_dispatched: false, tool_events: 0 }`, and no file created. The fallback warning preceded the session init, and the task was never sent. |
| Named model with exhausted quota | An explicit Neon request resolved to `gemini-4-neon-high` and returned exit 10 to the parent. A successful Neon review still needs quota. |
| Diagnostics | All five zero-quota live probes passed: doctor, models, quota, agents, and conversation listing. The shareable doctor format was also verified live. |
| Diff review and JSON schema | A 173-byte Git diff changed a rollout string. A live read-only run returned the correct new value in its validated JSON field. The source hash was unchanged. |
| ACP Auto implementation | The direct wrapper returned success and an answer. An independent file read confirmed the requested contents in the disposable workspace. |
| Web research | On the read-only URL-enabled wrapper, progress showed a completed `search_web` call. The answer flagged a typo in the returned URL. A separate exact-page retrieval request produced no page contents. Treat a source as fetched only when there is evidence of retrieval. |
| Local and public marketplace installation | Installation from a local checkout and from `developingchet/claude-agy` each succeeded in a fresh profile. The local install was also opened in a new session, which loaded the reviewer. |

### Highest-priority live gaps

| Priority | Workflow | What would count as passing |
| --- | --- | --- |
| 1 | Native interaction and cancellation | Repeat cancellation with a provider that has a live child process. Check both process identities after cancellation and check that a background handback is delivered once. |
| 2 | Other native roles | Ask `agy:worker` to edit a scratch project in a worktree, inspect the real diff, and run its test. Ask `agy:researcher` for a fact from an exact page and verify the source and tool result. The verified ACP write and web search above used the wrapper directly. |
| 2b | Migrated permission enforcement | Use a migrated deny rule that matches a harmless command, assert the command's marker is absent, and repeat for stream-json and ACP. A probe whose command did not match any migrated rule proves nothing. |
| 3 | Safety and recovery | Exercise `--isolated` with repository instructions and sentinel files, translated deny rules, timeout/resume after a host restart, and concurrent runs. Verify filesystem state, denied operations, and recovered conversation IDs. |
| 4 | Migration and setup lifecycle | Exercise project-level migration, permission and MCP changes in disposable profiles, and verify precedence when project and user defaults conflict. |
| 5 | Distribution and platforms | From a new user profile, install from the public marketplace, complete a review, update, and uninstall. Repeat the primary workflow on Linux, macOS and WSL2. Run the hosted CI matrix against the public revision. |

Native stream-json Auto on AGY 1.5.23 previously reported a fallback before a worker could edit; the wrapper stopped. The successful ACP edit above covers a different transport. Live evidence for direct CLI execution and for the native Claude host is recorded separately so each claim can be reproduced.
