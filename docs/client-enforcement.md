# Client-Side Enforcement (`--enforce client`)

`--enforce client` is the deliberate exception to Auto-only ACP. The session runs in AGY's `default` mode over `agy acp --sandbox`, and the wrapper decides every permission request AGY raises using your Claude Code rules.

```bash
node ./scripts/agy.mjs run --transport acp --enforce client --answer-dir /tmp/agy-answers --prompt-file /tmp/task.md --cwd "$PWD"
```

Set `userConfig.enforcement` to `client` (or `userConfig.preset: "client-enforced"`) to use it for `agy:general` and `agy:worker`. Project settings cannot set `enforcement`, and a configured `client` enforcement is a floor that `--enforce agy` (except on read-only runs) and environment variables cannot lower.

## Rule sources and decisions

- User and managed Claude Code settings are enforced; repository `allow` rules remain review-only while repository `deny` and `ask` rules apply.
- Every permission request is answered `allow_once` or `reject_once`, never `allow_always`.
- A Claude settings file that exists but cannot be read stops the run before it starts.
- Any mode change away from `default` at any point stops the run with exit `17`.

## Asking the person (answer files)

A request no rule decides is emitted as a `permission_request` progress event and waits up to `--answer-timeout` seconds (default `120`, max `3600`) for `<answer-dir>/<id>.answer` containing exactly one of the two per-request random tokens from `answer_tokens` (`allow` or `deny`).

- The file is read once and removed.
- Any other content, a missing answer, a timeout, or an absent `--answer-dir` denies the request.
- The tokens are emitted only on the wrapper's stderr, so a child process started by the agent can overwrite the file to deny but cannot forge an allow.
- In Claude Code, the Mod presents the approval dialog and writes the chosen token (never a decision word).
- A command longer than 4000 characters cannot be shown in full in the approval dialog and is refused instead of asked about.
- Approval text escapes control, format, invisible, and blank-rendering characters and counts long blank runs, both in `acp-policy.mjs` and in the Mod.

## Write auditing and revert bounds

AGY does not ask before file writes, so each reported write is audited from the tool-call stream after it occurs, resolved through symlinks and junctions to where it really lands:

- Refused immediately (process tree killed, exit `15`, recorded in `policy_violations` as `{tool, access, path|url|command, decision, rule, reverted}`):
  - Any write matching a `deny` or `ask` rule.
  - Any unmatched write outside the workspace.
  - Any unmatched write to a protected path (`.git`, `.claude`, `.gemini`, `.agents`, `.vscode`, `.idea`, `.husky`, `.githooks`, `.mcp.json`, `.envrc`, `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`). Allow one explicitly with a rule such as `Edit(AGENTS.md)`.
  - Any write that names no path.
- Any other unmatched write inside the workspace is allowed.
- Refused writes are reverted from a pre-run copy of the workspace covering tracked and untracked (non-ignored) files up to 4 MiB each and 128 MiB total. Writes outside the workspace or to uncopied files are reported with `reverted: false`.
- A read or fetch AGY performs without asking that matches a `deny` or `ask` rule also stops the run once it completes; it cannot be undone.
- A command that finishes without raising a permission request stops the run the same way.

## Command, path, and option checks

Read and Edit `deny` and `ask` rules also apply to redirection targets and file operands passed to `cat`, `head`, `tail`, `sed`, `tee`, `time -o`, and PowerShell file cmdlets such as `Get-Content`, resolved relative to where an earlier `cd` left the shell.

- **Case sensitivity:** Letter case is ignored on case-insensitive volumes (Windows, macOS, Windows drives under WSL).
- **Windows path forms:** A file is also judged by the name Windows opens, so `secret.txt.`, `secret.txt::$DATA`, and `\\localhost\c$\...` match the file itself. Ambiguous names (`C:secret.txt`, `SECRET~1.TXT`, network paths, PowerShell provider paths) ask when a `deny` or `ask` path rule could cover them.
- **Wildcards and expansions:** A wildcard asks only when it can match a file covered by a `deny` or `ask` rule (beside `Read(./.env)`, `cat *` asks while `cat src/*.js` does not). Expansions or unknown directories that leave such a file open, or that could turn an argument into an option running a command (`find $X`, `tar -cf a.tar *`), go to the person even when an `allow` rule matches.
- **Programs with command-running options:** An option not known to be harmless (such as `make -f`, `gdb -x`, `rg --pre`, `git fetch --upload-pack`) asks for a fixed list of programs: `tar`, `bsdtar`, `rsync`, `ssh`, `scp`, `sftp`, `zip`, `sed`, the vim family, `gdb`, `rg`, `sort`, `split`, `fd`, `make`, `sqlite3`, `go`, `cargo --config`, and `git` (`-c`, `config`, and subcommands with such options). GNU commands count under their Homebrew names too (`gtar`, `gsed`).
- **Piped command interpreters:** `sqlite3`, `gdb`, the vim family, `sftp`, and `ssh` ask when a pipe or redirection feeds them stdin.
- The program list is closed: any other program is judged by your rules alone (for example, `Bash(less:*)` covers everything that program can do).

## Terminal sandbox

Client mode launches `agy acp --sandbox`, which restricts commands to the workspace, temporary directories, and build caches and disables network access. AGY ignores `--sandbox` where unavailable and then stops offering `auto`. A host, CLI, or session without the terminal sandbox (missing `--sandbox` in `agy --help`, failing Auto host checks, or no `auto` offered) fails closed with exit `17` unless `--allow-unsandboxed` is passed explicitly.

`provenance.client_policy.terminal_sandbox` records `on` (inferred from AGY offering `auto` after `--sandbox`) or `unavailable`. A command request carrying `BypassSandbox` always goes to the person even when an allow rule matches.

## Budgets and ACP

AGY over ACP reports usage only when the prompt completes (measured on `agy 1.5.25`), so `--max-tokens` and `--max-cost` are refused with exit `1` under `--enforce client`.
