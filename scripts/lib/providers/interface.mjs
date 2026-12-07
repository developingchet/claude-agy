// The contract every coding-agent CLI adapter implements. The wrapper keeps
// one fail-closed pipeline (argument parsing, preflight, journal, cancellation,
// progress, envelope) and asks the adapter only for what differs between
// CLIs: how to find the binary, how to start a headless turn in a mode the
// CLI itself enforces, how to read its event stream and how to name its
// failures.
//
// A mode an adapter cannot enforce with the CLI's own controls is declared
// unsupported and refused before launch; it is never approximated.

/**
 * @typedef {'read-only' | 'workspace-write'} RunMode
 */

/**
 * @typedef {object} ResolvedBinary
 * @property {string} command      Executable to spawn with shell: false.
 * @property {string[]} prefixArgs Arguments placed before the adapter's own (the script path for `node <script>`).
 * @property {string} displayPath  Path shown in envelopes and diagnostics.
 */

/**
 * @typedef {object} ModeSupport
 * @property {boolean} supported
 * @property {string} enforcement  How the CLI enforces the mode, or why it cannot.
 */

/**
 * @typedef {object} ProviderFeatures
 * @property {boolean} model        Accepts a model name.
 * @property {boolean} effort       Accepts a reasoning effort.
 * @property {boolean} resume       Resumes a session by id.
 * @property {boolean} addDir       Grants extra directories.
 * @property {boolean} allowUrl     Can fetch URLs in read-only mode.
 * @property {boolean} listModels   Has a command that lists models.
 * @property {boolean} agent        Selects a native agent by name.
 * @property {boolean} permissionSync Applies synced Claude Code permission rules.
 * @property {boolean} clientEnforcement Lets the wrapper answer permission requests.
 */

/**
 * @typedef {object} BuildArgsInput
 * @property {RunMode} mode
 * @property {string} cwd               Absolute workspace directory.
 * @property {string[]} addDirs         Absolute extra directories.
 * @property {string | null} model
 * @property {string | null} effort
 * @property {string | null} resume     Session id to resume.
 * @property {boolean} allowUrl
 * @property {string} prompt
 * @property {string} scratchDir        Private directory for generated files, removed after the run.
 */

/**
 * @typedef {object} BuiltInvocation
 * @property {string[]} args              Arguments after the resolved prefix.
 * @property {string | null} stdin        Text written to the child's stdin, or null to close it empty.
 * @property {Record<string, string>} env Variables added to the scrubbed environment.
 * @property {string | null} [presetConversationId] Session id the wrapper chose and passed to the CLI; reported as the run's init.
 * @property {string | null} [expectConversationId] A resumed session id the stream must report; a CLI that starts a new session instead is stopped.
 */

/**
 * Normalized stream events. `tool` states use the progress vocabulary
 * (ACTIVE, DONE, ERROR, FAILED, DENIED). `usage` carries the tokens of one
 * model request as the CLI reported it, for run budgets; only adapters that
 * set `liveUsage` emit it.
 *
 * @typedef {{ kind: 'init', conversationId: string | null, model: string | null }
 *   | { kind: 'tool', id: string, name: string, state: string, preview: string }
 *   | { kind: 'text', text: string }
 *   | { kind: 'denied', action: string }
 *   | { kind: 'error', message: string }
 *   | { kind: 'result', ok: boolean, error: string | null }
 *   | { kind: 'usage', usage: Record<string, unknown> }} StreamEvent
 */

/**
 * @typedef {object} StreamSummary
 * @property {string | null} conversationId
 * @property {string | null} model
 * @property {string} response
 * @property {Record<string, unknown> | null} usage
 * @property {string[]} deniedActions
 * @property {string[]} errors
 * @property {boolean} resultSeen       A terminal result event arrived.
 * @property {boolean} resultOk         That event reported success.
 */

/**
 * @typedef {object} StreamParser
 * @property {(line: Record<string, unknown>) => StreamEvent[]} onLine
 * @property {() => StreamSummary} summary
 * @property {(line: string) => StreamEvent[]} [onText] Lines of stdout or stderr that are not JSON.
 */

/**
 * @typedef {'auth' | 'quota' | 'model' | 'usage' | 'sandbox'} ErrorKind
 */

/**
 * @typedef {object} ProviderAdapter
 * @property {string} id
 * @property {string} displayName
 * @property {string} binEnvVar                Environment variable that points at a specific binary.
 * @property {string} loginHint                Interactive command that signs the CLI in.
 * @property {readonly string[]} docs          Official documentation the adapter follows.
 * @property {readonly string[]} transports
 * @property {Readonly<Record<RunMode, ModeSupport>>} modes
 * @property {Readonly<ProviderFeatures>} features
 * @property {readonly string[]} forbiddenFlags CLI flags that bypass the provider's approvals or sandbox.
 * @property {readonly string[]} scrubEnvKeys  Ambient variables removed before launch; a trailing `*` removes every variable with that prefix.
 * @property {Readonly<Record<string, string>>} [commandEnv] Variables added to the version, help and model-listing commands, which switch project configuration off as a run does.
 * @property {readonly string[]} helpArgs      Arguments that print the help text checked for required flags.
 * @property {readonly string[]} requiredHelpFlags
 * @property {Readonly<Partial<Record<RunMode, readonly string[]>>>} [requiredHelpFlagsByMode] Extra flags a mode depends on.
 * @property {(opts?: Record<string, any>) => ResolvedBinary} resolveBinary
 * @property {(input: BuildArgsInput) => BuiltInvocation} buildArgs
 * @property {() => StreamParser} createStreamParser
 * @property {(name: string) => boolean} isMutatingTool Whether a tool event in a read-only run means the CLI is writing.
 * @property {(text: string) => ErrorKind | null} classifyError
 * @property {boolean} [liveUsage]          The stream reports token usage per model request while the turn runs, so --max-tokens and --max-cost can stop it; without it those budgets are refused.
 * @property {RegExp | null} [stderrGuard]      Stderr text that means a safety control did not apply; the run is stopped when it appears.
 * @property {RegExp | null} [loginPromptGuard] Output that means the CLI started an interactive sign-in; the run is stopped and reported as AUTH_REQUIRED.
 * @property {((rawText: string) => string[]) | null} parseModels
 * @property {readonly string[] | null} modelsArgs
 * @property {{ accountChecked: boolean, note: string } | null} [modelsCatalog] What the model listing is: whether it reflects the signed-in account, and a note `models --provider` reports with it.
 */

const REQUIRED_KEYS = [
  'id', 'displayName', 'binEnvVar', 'loginHint', 'docs', 'transports', 'modes', 'features',
  'forbiddenFlags', 'scrubEnvKeys', 'helpArgs', 'requiredHelpFlags',
  'resolveBinary', 'buildArgs', 'createStreamParser', 'isMutatingTool', 'classifyError',
];

/**
 * Checks an adapter against the contract and freezes it, so a missing member
 * fails at import time rather than during a run.
 *
 * @param {ProviderAdapter} adapter
 * @returns {Readonly<ProviderAdapter>}
 */
export function defineProvider(adapter) {
  for (const key of REQUIRED_KEYS) {
    if (!(key in adapter) || /** @type {Record<string, unknown>} */ (adapter)[key] === undefined) {
      throw new Error(`Provider adapter "${adapter.id ?? '?'}" is missing "${key}"`);
    }
  }
  if (!/^[a-z][a-z0-9-]*$/.test(adapter.id)) throw new Error(`Invalid provider id "${adapter.id}"`);
  for (const flag of adapter.forbiddenFlags) {
    if (!flag.startsWith('-')) throw new Error(`Forbidden flag "${flag}" of ${adapter.id} is not a flag`);
  }
  return Object.freeze(adapter);
}
