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
- **ACP boundaries:** `--transport acp` is Auto-only; read-only, isolated, diff and permission-sync runs are refused, and permission prompts are rejected rather than auto-approved.
- **Schema subset:** Unsupported `--json-schema` constructs such as `$ref`, `if`/`then`, `not`, `patternProperties`, `uniqueItems`, `multipleOf`, and `dependencies` are rejected before dispatch instead of being silently ignored.
- **Not a full OS sandbox:** Where the account and platform make Auto mode available, native `agy` can read outside the workspace and perform VCS/additive writes under its native policy. For untrusted repositories, run inside an external VM or container.
- **Credential handling:** Neither `scripts/agy.mjs` nor `scripts/migrate.mjs` reads `~/.gemini` OAuth tokens or `~/.claude` credential files. Ambient API-key environment variables (`GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, etc.) are scrubbed before spawning `agy`.
- **Permission translation cannot widen:** Translated allow rules that could reach a shell or script interpreter (`Bash(node:*)`, `Bash(b*)`, `Bash(sudo bash:*)`), or a path above their base directory, are refused. A repository's `.claude/settings*.json` cannot turn on permission sync or supply allow rules to a run.
- **Best-effort output redaction:** `--redact` scrubs common credential patterns (private keys, AWS/GitHub/Google/Anthropic/API keys, Bearer tokens) but cannot guarantee detection of arbitrary or custom secrets.
- **Safe migration defaults:** `scripts/migrate.mjs` is dry-run by default, requires a matching SHA-256 `plan_id` for `--apply`, writes hooks strictly disabled (`hooks.proposed.json`), and never auto-applies or widens permissions. Project destinations are resolved through real parents, project MCP stays workspace-scoped, project-scoped plugins are skipped, `permissions.allow` rules found only in a repository stay review-only, and native-import and restore plans bind staged contents, destination roots, file modes, and pre/post hashes.
