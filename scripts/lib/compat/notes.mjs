// Hand-maintained facts for docs/compatibility.md that a help text cannot
// show: how each CLI sandboxes a run, and upstream behaviour the wrapper works
// around. Edit here, then run `node scripts/gen-compat.mjs`.

/** @type {Readonly<Record<string, string>>} */
export const SANDBOX_NOTES = Object.freeze({
  agy: 'Auto mode\'s terminal sandbox on write runs; `agy acp --sandbox` under client enforcement',
  codex: '`--sandbox read-only` or `workspace-write` without network; the unelevated Windows sandbox on native Windows',
  gemini: 'Write runs inside `--sandbox` (Docker, Podman or macOS Seatbelt); refused where none can start',
  copilot: 'Write runs inside the CLI\'s OS sandbox (`--sandbox`)',
  opencode: 'None; the shell runs with the user\'s full authority, so write runs are refused',
});

// `run --contain` wraps the whole CLI process the same way for every CLI.
export const CONTAINMENT_NOTE = 'bwrap (Linux/WSL2); docker refused';

/**
 * @typedef {object} KnownIssue
 * @property {string} title
 * @property {string} versions  Builds the behaviour was seen on, or '' when not pinned to one.
 * @property {string} detail    What happens and what the wrapper does about it.
 */

/** @type {Readonly<Record<string, readonly KnownIssue[]>>} */
export const KNOWN_ISSUES = Object.freeze({
  agy: Object.freeze([
    {
      title: 'Headless Auto can report a false fallback (upstream issue #1787)',
      versions: '1.5.23',
      detail: '`--mode auto` can print that Auto is unavailable and continue in the default mode before sign-in completes, even when Auto works interactively. The wrapper stops the run with exit `17` before the task is sent. `--auto-route settings` requests Auto through `"agentMode": "auto"` in `--settings` instead, which ran without the warning on 1.5.25; the applied mode is then recorded as unverified.',
    },
    {
      title: 'File rules match only drive-letter paths on Windows, never wildcard patterns',
      versions: '1.5.25',
      detail: '`read_file(C:/dir)` matched a file under `C:\\dir` and `read_file(/dir)` did not, and wildcard patterns such as `**/*.pem` are not matched at all. Permission sync keeps drive letters and reports deny or ask rules that compile only to patterns as possibly unenforced; use `--enforce client` when such a rule must hold.',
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
  ]),
  codex: Object.freeze([
    {
      title: 'Commands run unsandboxed on native Windows unless the Windows sandbox is configured',
      versions: '0.124',
      detail: '`--sandbox read-only` alone does not sandbox commands there. Read-only and write runs set `windows.sandbox="unelevated"` and fail when that sandbox cannot start, rather than running commands outside it.',
    },
    {
      title: 'Exec-policy `allow` rules run matching commands outside the sandbox',
      versions: '0.124',
      detail: 'Rules come from `~/.codex/rules/` and the `.codex/rules/` of a trusted project. Read-only runs pass `--ignore-rules` and are refused with exit `17` by a build without it; write runs keep the rules of the user.',
    },
    {
      title: 'Project `.codex/` configuration loads in trusted folders',
      versions: '0.124',
      detail: 'Folder trust lives in user configuration the wrapper does not read, so a `.codex/config.toml`, `.codex/hooks.json`, `.codex/rules/` or `.codex/agents/` (agent roles that can add MCP servers or change the sandbox) in the workspace or a parent refuses the run with exit `17`.',
    },
    {
      title: 'The model listing is a catalog, not the models the account may use',
      versions: '0.124, 0.174',
      detail: '`codex debug models` prints the catalog for the CLI version (from OpenAI\'s servers, or bundled with the CLI), and a ChatGPT account can refuse a listed model with `model_not_in_accessible_catalog`. `models --provider codex` reports `catalog.account_checked: false` with a warning, leaves out entries the catalog hides, and the refusal exits `14` with a hint that the account cannot use the model.',
    },
    {
      title: 'The standalone install links its binary in from `~/.codex`',
      versions: '0.174',
      detail: 'The standalone installer keeps `codex` under `~/.codex/packages/standalone/current/bin` and, on Windows, puts the junction `%LOCALAPPDATA%\\Programs\\OpenAI\\Codex\\bin` on the user PATH. The wrapper resolves it from PATH like any native executable; an older npm install earlier on PATH is resolved first, through its package entry, so set `CODEX_BIN` to pick one.',
    },
  ]),
  gemini: Object.freeze([
    {
      title: 'Headless runs always trust the folder',
      versions: '0.39',
      detail: 'A workspace `.gemini/settings.json` loads, with its MCP servers, hooks and tool discovery commands. Read-only runs block every MCP server and point the CLI at generated system settings that turn hooks and discovery off; workspace include directories refuse the run.',
    },
    {
      title: 'A project `.env` is loaded into the environment of the CLI',
      versions: '0.39',
      detail: 'The nearest `.gemini/.env` or `.env` above the workspace sets every variable not already set, before any setting, and reaches the shell, rg and git; `SANDBOX=1` from it skips the sandbox. A project environment file that sets any variable refuses read-only and write runs with exit `17`.',
    },
    {
      title: 'Headless plan mode can switch the session to YOLO',
      versions: '0.39',
      detail: '`exit_plan_mode` is allowed headless, so the wrapper does not use plan mode; read-only runs use the default approval mode with an admin-tier policy that allows only read tools.',
    },
    {
      title: '`--admin-policy` is ignored when system policies are present',
      versions: '0.39',
      detail: 'The CLI warns on stderr and continues; the wrapper stops the run with exit `17` when that warning appears.',
    },
  ]),
  copilot: Object.freeze([
    {
      title: 'Builds without `--sandbox` cannot run write mode',
      versions: '1.0.x',
      detail: 'Write runs need the CLI\'s OS sandbox; a build whose help lacks `--sandbox` is refused with exit `17`.',
    },
    {
      title: 'The JSON stream of plain `-p` runs is undocumented',
      versions: '1.0.x',
      detail: 'The parser reads the Copilot SDK session events, which the CLI also writes in `-p` mode.',
    },
  ]),
  opencode: Object.freeze([
    {
      title: 'No OS sandbox',
      versions: '2.0',
      detail: 'Write runs are refused before launch. Read-only runs use a private `--standalone` server with project configuration disabled and policies that allow only read, glob and grep.',
    },
  ]),
});
