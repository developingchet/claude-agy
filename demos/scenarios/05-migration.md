# Migration

![Migration plan, apply, file listing, status and uninstall in a disposable profile](../migration.gif)

**Recording:** 23s narrated excerpt. Observed: 6 planned changes, 6 applied, status complete, and 6 rollback actions in a disposable profile.

**Goal:** show a dry-run plan, a matching `plan_id` apply, the migrated files, and a rollback in an isolated profile.

**Audience:** someone with existing Claude Code skills, commands, rules, or memory who wants to try Antigravity without touching their real profile.

This recording uses a disposable Claude home and a disposable AGY config. It does not migrate the recorder’s real account.

## Setup

```bash
node demos/fixtures/migration/setup.mjs
```

The script prints `home`, `gemini_config`, and `gemini_settings`. Keep those values in the terminal or in variables. They are temporary paths; do not show the recorder’s home directory.

## Commands

```bash
node scripts/migrate.mjs --home "$HOME_DIR" --gemini-config "$GEMINI_CONFIG" \
  --gemini-settings "$GEMINI_SETTINGS" --status --human
node scripts/migrate.mjs --home "$HOME_DIR" --gemini-config "$GEMINI_CONFIG" \
  --gemini-settings "$GEMINI_SETTINGS" --only skills,commands,rules,claude_md,permissions \
  --apply-permissions deny-ask --human
```

Copy the printed `plan_id`, then apply:

```bash
node scripts/migrate.mjs --home "$HOME_DIR" --gemini-config "$GEMINI_CONFIG" \
  --gemini-settings "$GEMINI_SETTINGS" --only skills,commands,rules,claude_md,permissions \
  --apply-permissions deny-ask --apply --plan-id "$PLAN_ID" --human
```

Verify, then preview and apply rollback:

```bash
node scripts/migrate.mjs --home "$HOME_DIR" --gemini-config "$GEMINI_CONFIG" \
  --gemini-settings "$GEMINI_SETTINGS" --status --human
find "$GEMINI_CONFIG/plugins/claude-user" -type f
node scripts/migrate.mjs --home "$HOME_DIR" --gemini-config "$GEMINI_CONFIG" \
  --gemini-settings "$GEMINI_SETTINGS" --uninstall --human
```

Copy the rollback `plan_id`, then apply it:

```bash
node scripts/migrate.mjs --home "$HOME_DIR" --gemini-config "$GEMINI_CONFIG" \
  --gemini-settings "$GEMINI_SETTINGS" --uninstall --apply --plan-id "$UNINSTALL_PLAN_ID" --human
```

## Beats

The times below pace a full take. The published GIF is a 23-second narrated excerpt of it, so its own timing is shorter.

| Time | Screen |
| --- | --- |
| 0–5s | `--status` reports `never applied` |
| 5–20s | Dry-run prints planned changes and a `plan_id` |
| 20–30s | Apply runs; the backup snapshot and manifest paths appear |
| 30–45s | File list shows the skill, command, rule, memory, and permission notes |
| 45–55s | `--status` reports `complete` and one backup |
| 55–70s | Uninstall dry-run then apply; files are removed and permission rules restored |
| 70–75s | End caption: “plan, apply, verify, roll back” |

## Pass condition

- Dry-run modifies nothing.
- Apply accepts only the printed `plan_id`.
- The skill, converted command, rule pointer, and memory pointer exist.
- `--status` changes from `never applied` to `complete`.
- Uninstall removes the migrated files and restores the pre-migration settings hash in the isolated profile.

## Sanitize

- Use only the fixture paths printed by `setup.mjs`; never the real `~/.claude` or `~/.gemini`.
- Crop temporary directory names or replace them with `$DEMO_HOME`.
- Do not show MCP env values or real credentials; this fixture has none.
- Delete the temporary directory after recording.

## Caveats

- Applying to a real profile copies MCP env values and headers. This fixture does not.
- ACP does not reliably apply merged deny/ask rules; use stream-json for permission-sensitive demos and do not claim ACP parity.
