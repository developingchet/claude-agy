# Support

Use the right channel below so your question or report reaches the fastest resolution.

## Usage Questions & Configuration Help

- Start with [README.md](README.md) for installation, quick-start commands, `userConfig` precedence, and platform caveats.
- Review [skills/delegate/references/cli-and-docs.md](skills/delegate/references/cli-and-docs.md) for full `agy.mjs` flags, transports, and cache paths.
- Review [skills/migrate/references/mappings.md](skills/migrate/references/mappings.md) for migration mappings, untouched files, and `--uninstall` rollback.
- Run `/agy-doctor` in Claude Code, or `node ./scripts/agy.mjs doctor` from a clone, first—its JSON output diagnoses binary discovery, OS/CLI Auto support, required flags, `/config`, `models`, stdio MCP servers, and settings permissions without spending quota. A non-zero exit still prints the full report; exit `17` (`AUTO_UNAVAILABLE`) means native Auto mode is not available, so use `--read-only` or fix the platform/CLI limitation.

## Bug Reports & Feature Requests

- **Bug reports:** Open a GitHub Issue using the **Bug report** template (`.github/ISSUE_TEMPLATE/bug_report.yml`) with the JSON from `/agy-doctor --support` (or `/agy:delegate Run AGY doctor --support` when the Mod is unavailable), OS/WSL/Node/`agy`/Claude versions, and reproduction steps.
- **Feature requests:** Open a GitHub Issue using the **Feature request** template (`.github/ISSUE_TEMPLATE/feature_request.yml`).

## Security Vulnerabilities

- **Do not** file a public issue for security reports. Follow [SECURITY.md](SECURITY.md) and submit a report via GitHub Private Vulnerability Reporting on this repository's **Security -> Advisories** tab.

## Upstream Issues (`agy` or Claude Code)

This repository wraps official CLIs and does not control their upstream binaries or backend services:

- **Google Antigravity CLI (`agy`)** — authentication, quota, billing, model availability, Auto mode OS support, ACP behavior, and Terms of Service:
  - <https://antigravity.google/docs/faq>
  - <https://antigravity.google/docs/cli/reference>
  - <https://antigravity.google/terms>
- **Anthropic Claude Code** — plugin loader, slash command dispatch, `userConfig` UI, and Claude Code permissions:
  - <https://code.claude.com/docs/en/plugins/overview>
  - <https://code.claude.com/docs/en/skills>
