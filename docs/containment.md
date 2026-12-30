# OS Containment

Optional outer boundary around the `agy` process, on top of the CLI's own modes and sandbox. It applies on both transports, under client enforcement, and to `task --verify` commands when the task's runs are contained.

```bash
node ./scripts/agy.mjs run --contain auto --prompt-file /tmp/task.md --cwd "$PWD"
```

Supported modes:

| Mode | Platform | Mechanism |
| --- | --- | --- |
| `off` | All | Default. No outer OS containment wrapper. |
| `bwrap` | Linux, WSL2 | Bubblewrap namespaces and read-only/tmpfs mounts. Refused on Windows, macOS, WSL1, and hosts without root-owned `bwrap` or unprivileged user namespaces (exit `17`, `CONTAINMENT_UNAVAILABLE`). |
| `seatbelt` | macOS (`darwin`) | `/usr/bin/sandbox-exec` with a `(version 1)` Seatbelt profile. Refused on Linux and Windows or when `sandbox-exec` fails verification (exit `17`, `CONTAINMENT_UNAVAILABLE`). |
| `auto` | Linux, WSL2, macOS | Selects `bwrap` on Linux/WSL2 and `seatbelt` on macOS. Fails closed with exit `17` on Windows and any host where the selected backend is unavailable. |
| `docker` | None | Refused (exit `1`). See [Why Docker is not offered](#why-docker-is-not-offered). |

`doctor` reports host readiness under `containment` (`bwrap` and `seatbelt` availability, binary/version or reason, and `docker.available: false`).

## Linux and WSL2 (`--contain bwrap`)

```bash
node ./scripts/agy.mjs run --contain bwrap --prompt-file /tmp/task.md --cwd "$PWD"
```

On a Linux or WSL2 host with bubblewrap, the whole CLI process runs under bubblewrap with:

- The workspace and `--add-dir` directories mounted writable; the rest of the filesystem read-only.
- An empty tmpfs over `/tmp`, `/var/tmp`, `/run`, `/mnt`, `/media`, `/home`, `/root`, and the home directory (under `$HOME`, its real path, and the account's home directory from the password database). Directories below `/tmp` and `/mnt` (an `--isolated` copy, a repository on a Windows drive) remain allowed as explicit writable mounts.
- Inside the home directory, only AGY's state directory (`~/.gemini`) mounted back read-write.
- Protected configuration mounted read-only over the state directory: `settings.json`, `trustedFolders.json`, `GEMINI.md`, `AGENTS.md`, `.env`, `antigravity-cli/settings.json`, `antigravity-cli/mcp_config.json`, and the `config/`, `commands/`, `extensions/`, `policies/`, `skills/`, `agents/`, and `hooks/` directories.
- A missing protected directory receives an empty read-only tmpfs so the agent cannot create it.
- A missing protected file cannot be covered with a placeholder file (which the CLI would read as empty JSON or TOML). After the run, any protected file the run created is renamed aside next to its path with an `.agy-quarantined-<time>-<random>` suffix, made owner-only, warned as `QUARANTINED CONFIGURATION`, and listed as `{path, moved_to}` in `provenance.containment.quarantined_config_files`. If a directory above the file became a symlink during the run, the link is moved instead. Entries that cannot be moved stay in place with `UNPROTECTED CONFIGURATION CREATED` and `created_config_files`. The check cannot tell who created the file, so a file created concurrently by another process at that path is moved aside too.
- If the CLI binary lives inside the read-write state directory, the top-level directory holding it is mounted read-only as well, preventing self-replacement during a contained run (the CLI cannot self-update there while contained).

The wrapper only names these paths for bubblewrap and renames created files without opening them; it never reads or copies their contents.

### Namespaces, network, and environment

Bubblewrap creates new user, PID, IPC, UTS, and cgroup namespaces, but **shares the host network** because the CLI needs its API. Paths keep their host names inside the sandbox, so tool calls, changed files, and ACP sessions need no translation.

An allowlisted environment is handed to bubblewrap as its own environment rather than on its command line (which other local users can read): `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TERM`, `COLORTERM`, `NO_COLOR`, `FORCE_COLOR`, `LANG`, `LANGUAGE`, `LC_*`, `TZ`, XDG directories, proxy variables, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`, and `TMPDIR=/tmp`. Tokens such as `GITHUB_TOKEN`, `AWS_*`, and `NPM_TOKEN` do not reach the sandbox.

### State directory and workspace validation

- **State directory refusal (exit `17`):** `~/.gemini` must resolve through links to a directory strictly inside the real home directory that neither is, contains, nor lies inside a credential location (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.claude`, `~/.kube`, `~/.docker`, `~/.netrc`, `~/.npmrc`, browser profiles, other coding-agent CLIs' sign-in directories, and others). A protected path linking outside its state directory is also refused.
- **Workspace / `--add-dir` refusal (exit `1`):** Refused when it is `/` or the home directory; is, contains, or lies inside a state directory, protected path, or credential location; is or contains `/tmp`, `/var/tmp`, `/run`, `/mnt`, `/media`, or `/root`; or lies inside `/run` or `/root`.
- **Binary resolution (exit `17`):** Resolves `bwrap` only from `/usr/bin`, `/bin`, `/usr/local/bin`, and `/usr/sbin`, never from `PATH`. The file, its real path, and their directories must be owned by root and not writable by group or others. It then probes `true` under the same namespace flags before starting a turn.
- **Mount order and directory anchors:** Read-only mounts come after writable ones. Every directory between a writable mount and a protected path (`.git`, a submodule's git directory, directories above `core.hooksPath`, `~/.gemini/antigravity-cli`) is a mount point of its own so it cannot be renamed or removed inside the sandbox.

### Process stopping and provenance

The recorded child PID is bubblewrap's. `--die-with-parent`, the new PID namespace, and the wrapper's process-group kill stop every process inside (including processes that called `setsid`) on cancel, timeout, Auto fallback, and policy stops. `kill-pid` stops a `bwrap` PID only with the `--started-at` time its run recorded, because another program may own an arbitrary `bwrap` PID.

`provenance.containment` records `{mode, binary, version, network, state_dirs}`, plus `quarantined_config_files` and `created_config_files` when present (or `{mode: "off"}` when uncontained).

## macOS (`--contain seatbelt`)

```bash
node ./scripts/agy.mjs run --contain seatbelt --prompt-file /tmp/task.md --cwd "$PWD"
```

Uses `/usr/bin/sandbox-exec` (verified to exist, be root-owned, and not be group/world-writable along with its parent directory) with a `(version 1)` Seatbelt profile probed against `/usr/bin/true` before any turn runs:

- **Default deny with shared network:** `(deny default)`, allowing `process*`, `signal`, `sysctl-read`, `mach-lookup`, `ipc-posix-shm`, `network*`, and `file-read*`.
- **Credential read denials:** Because Seatbelt applies last-matching-rule-wins, explicit `(deny file-read* ...)` entries are emitted **after** `(allow file-read*)` for credential locations.
- **Bounded writes:** `(allow file-write* ...)` permits only `/dev/null`, `/dev/zero`, temp directories (`/tmp`, `/private/tmp`, `/private/var/folders`, `os.tmpdir()`), writable workspace/`--add-dir` paths, and CLI state directories.
- **Protected write denials:** Explicit `(deny file-write* ...)` entries are emitted **after** the write allows for protected CLI configuration and workspace git controls.
- **Path escaping:** Control characters and NUL bytes in paths are refused before generating the TinyScheme profile literal.

## Git guard and `task --verify`

An agent can write the workspace's `.git` directory, and host git run afterwards would execute a filter, diff driver, or hook configured there. For every non-isolated run (contained or not), the wrapper records the repository's git configuration, attributes files, `.git` pointer, and entries of its hooks directories (`.git/hooks`, the common git directory for linked worktrees, and any configured `core.hooksPath`).

Under containment, `.git/config`, included workspace config files, `info/attributes`, `commondir`, `config.worktree`, hooks directories inside the workspace (or an empty read-only tmpfs where one does not exist), submodule config/attributes under `.git/modules/`, submodule `.git` pointer files, and `.gitattributes` files are protected read-only. Missing `commondir`, `config.worktree`, or included config files created during the run or a contained `--verify` command are moved aside afterwards like created CLI configuration.

After the run, host git runs with hooks, fsmonitor, external diff, and textconv disabled and submodules ignored. If any recorded file, `.gitattributes`, hook, or submodule config/attributes file changed, collecting changed files is skipped (`changed_files.skipped: true`, `git_config_changed`) and the wrapper warns. A workspace that was not a repository before the run receives no git calls afterwards.

`task --verify` commands of a contained task (`--contain bwrap|seatbelt|auto` after `--`, or via `userConfig.containment`) run under the same layout with the workspace writable. Under `bwrap`, verify commands see system programs and the workspace, not tools installed under the home directory (such as nvm or `~/.cargo/bin`).

## Configuration floor

Set `userConfig.containment` to `bwrap`, `seatbelt`, or `auto` (or `userConfig.preset: "contained"`, which selects `auto` when containment is `off` and enables `default_redact`) to contain every run. Project settings cannot set `containment`, and neither `--contain off` nor `CLAUDE_PLUGIN_OPTION_CONTAINMENT=off` lowers a value from user settings.

This is not a boundary against whoever controls the wrapper's environment: `CLAUDE_CONFIG_DIR` or `CLAUDE_AGY_HOME` pointed at another directory selects different user settings.

## Why Docker is not offered

Docker containment is refused (exit `1`) because the CLI would need its sign-in state baked into image layers (the wrapper scrubs API keys and never mounts credential directories), stopping the `docker run` client does not stop the container, and the wrapper's version, Auto, and capability checks would inspect the host binary instead of the one inside the image.

## Limits

- The CLI's own sign-in tokens and conversation history remain readable by the agent inside the sandbox, and the shared network lets it send them anywhere.
- Under `bwrap`, tools installed under the home directory (`~/.local/bin`, `~/.cargo/bin`, an nvm install other than the CLI's own Node.js) and `~/.gitconfig` are hidden; local network services, including abstract-namespace Unix sockets, stay reachable.
- Protected configuration files that do not exist yet can be created during the run and are moved aside only afterwards. Empty host mount-point directories created by bubblewrap for missing protected or `.git/hooks` directories remain after the run so concurrent mounts are not detached.
- Inside the workspace, `.git/hooks` and `core.hooksPath` directories are read-only (tracked scripts they call, such as `.husky/pre-commit`, stay writable).
- A mount protects a symlink's target, not the link itself. Under `bwrap`, runs exit `17` when protected configuration or a directory above it is a symlink inside the state directory, when the CLI is started through a symlink at the top of its state directory, or when `.git`, a hooks directory, `core.hooksPath`, or another protected git file is or lies below a symlink inside the workspace.
- Writes to the workspace, including instruction files and `.gitattributes`, persist.
- `bwrap` has been verified on WSL2 with bubblewrap 0.11.1 and the test CLI; no run has been made with a Linux AGY build (a build keeping state outside `~/.gemini` would not find it there). Seatbelt profile generation and binary checks have unit tests; live macOS `sandbox-exec` enforcement remains unverified on non-macOS hosts.
