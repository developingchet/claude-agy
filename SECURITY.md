# Security Policy

## Scope

This policy covers the code, manifests, and skill definitions maintained in the `claude-agy` repository:

- `.claude-plugin/plugin.json`
- `hooks/hooks.json` and `hooks/register.mjs`
- `scripts/agy.mjs` and `scripts/lib/*.mjs`
- `scripts/migrate.mjs` and `scripts/mcp-hidden.mjs`
- `skills/delegate/` and `skills/migrate/`

Vulnerabilities in upstream Google Antigravity CLI (`agy`) or Anthropic Claude Code itself should be reported through their respective official security channels.

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.0.4` | Yes |
| `0.0.3` | No |
| `0.0.2` | No |
| `0.0.1` | No |

## Reporting a Vulnerability

**Do not open a public GitHub issue for suspected security vulnerabilities.**

Use **GitHub Private Vulnerability Reporting** on this repository's **Security -> Advisories** tab to submit a confidential report.

Include as much of the following as you can safely share:

- Affected file(s), command/flag combination, and version
- Platform details (OS, Windows build or Linux/WSL version, Node.js version, `agy` version)
- Minimal reproduction steps using local/offline inputs or your own test environment
- Expected fail-closed behavior vs. observed behavior
- Scrubbed logs (remove tokens, private keys, personal paths, or proprietary code)

## Responsible Reproduction & Coordinated Disclosure

- Reproduce issues only against local test workspaces, offline fixtures, or systems and accounts you own or are explicitly authorized to test.
- Please allow reasonable time to triage, develop a fix, and publish a release before public disclosure.

## Response Targets (Best-Effort)

This repository is maintained on a best-effort basis and does not offer a binding SLA. Typical targets are:

- **Initial acknowledgement:** within 5 business days
- **Triage & severity assessment:** within 10 business days
- **Fix & coordinated disclosure:** prioritized based on severity and complexity

## Security Boundaries & Non-Goals

Understanding what this plugin enforces—and what it intentionally does not claim—helps evaluate real risk:

- **Fail-closed wrapper:** `scripts/agy.mjs` executes subprocesses with `shell: false`, rejects `.cmd`/`.bat` shims, rejects `--dangerously-skip-permissions`, `--yolo`, `--settings`, and non-`auto` `--mode` flags, and terminates the process tree with exit `17` if `agy` attempts to fall back from Auto mode before step 1. A headless soft-denied action that still exits `0` is reported as exit `15`.
- **Other provider CLIs:** `--provider codex|gemini|copilot|opencode` runs the task through that CLI in its own read-only mode (codex `--sandbox read-only`; gemini default approval mode plus a generated admin-tier policy that allows only read tools; copilot with only `view`, `grep` and `glob` available; opencode with project configuration off and deny-by-default tool policies) or its own sandboxed write mode (codex `workspace-write` without network; gemini `auto_edit` in its sandbox; copilot `--sandbox`). opencode has no OS sandbox, so its write runs are refused, as is any mode whose flags the installed build lacks. Each provider's approval, sandbox and tool-restriction bypass flags are refused with exit `1`, a write-capable tool call in a read-only run kills the process tree, a resume that lands in another session is stopped, and output showing that a safety control did not apply (Gemini ignoring `--admin-policy`) or that the CLI started an interactive sign-in stops the run. These are the providers' own controls; the wrapper selects and checks them but adds no containment of its own, and AGY's permission sync and client enforcement do not apply to them (both are refused rather than dropped). Provider runs use the signed-in account: ambient API keys and bypass variables are removed from the child environment, and credential stores (`~/.codex/auth.json`, Copilot and `gh` tokens, opencode auth) are never read. A repository's own CLI configuration does not run code in a provider run: Gemini read-only runs block MCP servers, hooks and tool discovery commands through a random MCP allow list and generated system settings, opencode runs disable project configuration, and a workspace whose configuration the wrapper cannot switch off (a Gemini project `.env` that sets CLI variables or workspace include directories; Codex `.codex/` project configuration; Copilot repository MCP, LSP, hook, plugin or extension configuration) is refused with exit `17` before the CLI starts. Gemini enterprise admin controls fetched at runtime are outside the wrapper's view.
- **Fail-closed Auto routes:** only the wrapper generates `--settings`. The opt-in `auto_route: "settings"` requests Auto through `"agentMode": "auto"` in that generated object, keeps every fallback check, and records the applied mode as unverified because the stream cannot prove it.
- **ACP boundaries:** `--transport acp` is Auto-only; read-only, isolated, diff and permission-sync runs are refused, and permission prompts are rejected rather than auto-approved. The deliberate exception is `--enforce client`: AGY runs in its ACP `default` mode and the wrapper decides each permission request with the Claude Code rules, answering only `allow_once` or `reject_once`; a request no rule decides is asked of the person through an answer file and is denied on timeout or without an answer channel.
- **Client enforcement limits:** AGY does not ask before file writes, so under `--enforce client` writes are checked after AGY reports them, by the real location they resolve to through links. A refused write kills the process tree and is restored from a pre-run copy of the workspace (tracked and untracked, not ignored, files within size caps); a refused write outside the workspace, inside `.git`, or to a file without a copy cannot be undone and is reported with `reverted: false` and a `NOT REVERTED` warning. Writes to agent and editor configuration and instruction files are refused unless a rule allows them, and a write whose path the policy cannot read stops the run. Reads and fetches AGY runs without asking are checked once they finish; one a deny or ask rule covers stops the run, but the disclosure has happened. Commands that write files run inside AGY's terminal sandbox and are not audited per file. The answer directory is created owner-only and refused when it exists with another owner or group/world write access; a local process running as the same user could still answer a question. Request ids are random UUIDs, and approval questions show control and bidirectional characters as escapes. Rules from a Claude settings file that cannot be parsed are never silently dropped: the run does not start. Commands run in AGY's terminal sandbox (`agy acp --sandbox`: writes limited to the workspace, temporary directories and build caches, no network); where the sandbox is unavailable AGY ignores the flag silently and stops offering `auto`, which the wrapper treats as a missing sandbox and refuses unless `--allow-unsandboxed` is given. A request to bypass the sandbox always goes to the person. The policy and the sandbox are AGY's and the client's, not containment of AGY itself.
- **Schema subset:** Unsupported `--json-schema` constructs such as `$ref`, `if`/`then`, `not`, `patternProperties`, `uniqueItems`, `multipleOf`, and `dependencies` are rejected before dispatch instead of being silently ignored.
- **Not a full OS sandbox:** Where the account and platform make Auto mode available, native `agy` can read outside the workspace and perform VCS/additive writes under its native policy. For untrusted repositories, run inside an external VM or container.
- **Credential handling:** Neither `scripts/agy.mjs` nor `scripts/migrate.mjs` reads `~/.gemini` OAuth tokens or `~/.claude` credential files. Ambient API-key environment variables (`GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, etc.) are scrubbed before spawning `agy`.
- **Context server in Auto mode:** `task --context-mcp` attaches `scripts/context-mcp.mjs` to the ACP session under a per-run name. AGY asks before every MCP call, even in Auto mode; the run answers `allow_once` only for that server's read-only tools (project rules, task context, and workspace reads, search and diff, confined to the workspace with credential files refused) and keeps rejecting every other client prompt. Under `--enforce client` its file reads are judged by the Read rules.
- **Permission translation cannot widen:** Migration and permission sync parse each Claude Code rule with one policy engine (`scripts/lib/policy/`). An allow rule is translated only when its literal words name the program and what it runs, and compiles to an anchored regex whose wildcards cannot carry chaining, substitution or redirection. Rules with a wildcard in the program name (`Bash(b*)`), a wildcard that reaches what runs (`Bash(node:*)`, `Bash(sudo:*)`), inline code (`bash -c`, `node -e`), a path above their base directory or over a whole drive or home directory, and `WebFetch` allows (AGY `read_url` also matches subdomains) are refused and reported. Deny and ask rules compile to forms that match at least what Claude Code matches, with one limit AGY sets: it matches file rules as literal paths or directories (on Windows with the drive letter, which translated targets keep), not wildcard patterns, so a file deny or ask rule that compiles only to patterns (`Read(//**/*.pem)`) is kept but reported as possibly unenforced. Use `--enforce client` when such a rule must hold. A repository's `.claude/settings*.json` cannot turn on permission sync, choose client enforcement or the Auto route, or supply allow rules to a run.
- **Best-effort output redaction:** `--redact` scrubs common credential patterns (private keys, AWS/GitHub/Google/Anthropic/API keys, Bearer tokens) but cannot guarantee detection of arbitrary or custom secrets.
- **Safe migration defaults:** `scripts/migrate.mjs` is dry-run by default, requires a matching SHA-256 `plan_id` for `--apply`, writes hooks strictly disabled (`hooks.proposed.json`), and never auto-applies or widens permissions. Project destinations are resolved through real parents, project MCP stays workspace-scoped, project-scoped plugins are skipped, `permissions.allow` rules found only in a repository stay review-only, and native-import and restore plans bind staged contents, destination roots, file modes, and pre/post hashes.
