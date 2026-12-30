// Hand-maintained facts for docs/compatibility.md that a help text cannot
// show: how AGY sandboxes a run, and upstream behaviour the wrapper works
// around. Edit here, then run `node scripts/gen-compat.mjs`.

export const SANDBOX_NOTE = 'Auto mode\'s terminal sandbox on write runs; `agy acp --sandbox` under client enforcement';

// `run --contain` wraps the whole CLI process.
export const CONTAINMENT_NOTE = 'bwrap (Linux/WSL2); docker refused';

/**
 * @typedef {object} KnownIssue
 * @property {string} title
 * @property {string} versions  Builds the behaviour was seen on, or '' when not pinned to one.
 * @property {string} detail    What happens and what the wrapper does about it.
 */

// What migration probes found on AGY 1.6.5 (see docs/compatibility.md).
export const MIGRATION_FINDINGS = Object.freeze([
  'Junctioned plugin skill folders are counted by `agy plugin validate` but omitted from `agy plugin list --json` and not loaded at runtime; a plugin directory reached through a junction does load. File links could not be created on this account for probing. Migration therefore copies skills and offers no filesystem junction or symlink link mode; `--link-mode auto` uses the documented JSON registry pointers and copies the rest.',
  '`~/.gemini/config/agents.json` live pointers load in `agy agent` with absolute paths using forward slashes; `exclude` matches an item basename with or without `.md` and does not match frontmatter names. `skills.json` uses the same documented schema.',
  '`agy plugin import claude` staged a fixture under `.gemini/config/plugins/<manifest-name>/`, kept `.claude-plugin/plugin.json`, wrote a root `plugin.json`, converted a command to a `<plugin>-cmd-<name>` skill, and copied its agent and `.mcp.json` to `mcp_config.json`. The fixture hooks file was not in the imported tree.',
  'Headless print mode on 1.6.5 takes the prompt attached to the flag (`--print=<prompt>`); `--print --mode auto --prompt "..."` treats `--mode` as the prompt and exits 2.',
  'Live hook capture on 1.6.5 and 1.6.6 saw `SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse` and `Stop` payloads with camelCase common fields and `toolCall: { id, name, args }`. Captured tool arguments: `run_command` `CommandLine` (also `WaitMsBeforeAsync`, `toolSummary`), `read_file` `Path`, `write_file` `Path`/`Content`/`Overwrite`, `edit_file` `Path`/`Target`/`Replacement`, `call_mcp_tool` `ServerName`/`ToolName`/`Arguments`, `search_web` `query`, and `invoke_subagent` `Prompt`/`Role`/`TypeName`; `PostToolUse` adds `result` and `error`. `list_dir`, `find_by_name`, `grep_search`, and `read_url_content` were not declared in the 1.6.6 CLI default toolset.',
  'Headless `PreToolUse` hook probes on 1.6.6 showed: `{}` and `{ decision: "allow" }` leave AGY rules in effect (never overriding `deny` and never auto-approving without an `allow` rule); `{ decision: "deny", reason }` blocks even when an `allow` rule matches and surfaces `reason`; `{ decision: "ask", reason }` auto-denies headless without an `allow` rule, and an AGY `allow` rule overrides `ask`. Interactive TTY prompt rendering for `ask` remains unverified.',
  'Plugin hook probes on 1.6.6 loaded `plugins/<name>/hooks.json` (not `plugins/<name>/hooks/hooks.json`) and ran handlers with both `cwd` and `PLUGIN_ROOT` set to the plugin directory.',
  'Plugin MCP probes on 1.6.6 showed AGY prefixes plugin-scoped MCP servers as `<plugin-name>_<server-name>` in both `call_mcp_tool.args.ServerName` and permission matching (`mcp(<plugin-name>_<server-name>/<tool>)`). An unprefixed `deny` rule (`mcp(<server>/<tool>)`) did not block a `claude-user`-hosted server.',
]);

/** @type {readonly KnownIssue[]} */
export const KNOWN_ISSUES = Object.freeze([
  {
    title: 'Headless Auto can report a false fallback (upstream issue #1787)',
    versions: '1.5.23',
    detail: '`--mode auto` can print that Auto is unavailable and continue in the default mode before sign-in completes, even when Auto works interactively. The wrapper stops the run with exit `17` before the task is sent. `--auto-route settings` requests Auto through `"agentMode": "auto"` in `--settings` instead, which ran without the warning on 1.5.25; the applied mode is then recorded as unverified.',
  },
  {
    title: 'File rules match only drive-letter paths on Windows, never wildcard patterns',
    versions: '1.5.25',
    detail: '`read_file(C:/dir)` matched a file under `C:\\dir` and `read_file(/dir)` did not, and wildcard patterns such as `**/*.pem` are not matched at all. Permission sync keeps drive letters, expands deny or ask rules that compile only to patterns into literal targets for the files that exist when the run starts, and reports them as not fully enforced; use `--enforce client` when such a rule must hold.',
  },
  {
    title: 'ACP in Auto mode ignores session and settings permission rules',
    versions: '1.5.25',
    detail: 'ACP has no `--settings` and does not apply `settings.json` deny or ask rules in Auto mode. The wrapper refuses `--read-only`, `--isolated`, `--diff` and permission sync over ACP; `--enforce client` decides each permission request in the wrapper instead.',
  },
  {
    title: 'Structured output can arrive with status ERROR (upstream issue #848)',
    versions: '',
    detail: 'A `--json-schema` run can end in `ERROR` while carrying valid `structured_output`. The wrapper validates the output locally and keeps it when it matches the schema.',
  },
]);
