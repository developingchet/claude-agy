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
