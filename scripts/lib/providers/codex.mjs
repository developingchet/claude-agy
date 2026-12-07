// OpenAI Codex CLI, driven through `codex exec --json`.
//
// Docs and source this adapter follows (CLI 0.124; flags checked against the
// `codex exec --help` of 0.174):
//   https://developers.openai.com/codex/cli (now served from learn.chatgpt.com/docs)
//   https://learn.chatgpt.com/docs/non-interactive-mode
//   https://learn.chatgpt.com/docs/agent-approvals-security
//   https://github.com/openai/codex/blob/rust-v0.124.0/codex-rs/exec/src/exec_events.rs
//   https://github.com/openai/codex/blob/rust-v0.124.0/codex-rs/exec/src/lib.rs
//   https://github.com/openai/codex/blob/rust-v0.124.0/codex-rs/utils/cli/src/shared_options.rs
//   https://github.com/openai/codex/blob/rust-v0.124.0/codex-rs/core/README.md (Windows sandbox backends)
//   https://github.com/openai/codex/blob/rust-v0.124.0/codex-rs/core/src/exec_policy.rs
//   https://github.com/openai/codex/blob/rust-v0.124.0/codex-rs/core/src/config/agent_roles.rs
//   `codex exec --help`, `codex exec resume --help`
//
// exec always runs with approval policy "never", so nothing waits for a
// person. The sandbox is chosen explicitly on every run because the default
// depends on the directory's trust entry. On native Windows the CLI runs
// commands unsandboxed unless `windows.sandbox` is set, in read-only runs as
// much as in write runs, so every run there asks for the unelevated Windows
// sandbox (the restricted-token backend, which enforces the legacy read-only
// and workspace-write policies) and fails if it cannot start.
//
// Codex reads the workspace with shell commands (`ls`, `rg`, `sed -n`), so a
// command_execution item is not a write and does not stop a read-only run. Those commands stay
// inside the sandbox except when an exec-policy `allow` rule matches them,
// which runs the command unsandboxed. Read-only runs therefore pass
// --ignore-rules, which drops the user's and the project's `.rules` files
// (administrator requirements still apply), and refuse a build without it.
//
// A `.codex/config.toml`, `.codex/hooks.json`, `.codex/rules/` or
// `.codex/agents/` in the working directory or a parent refuses the run (see
// workspace-config.mjs). A resumed session id is passed after `--`, so it is
// never read as a flag.
//
// `codex debug models` prints Codex's model catalog: the list for this CLI
// version from OpenAI's servers, or the one bundled with the CLI when the
// refresh fails. It costs no quota and is not checked against the models the
// signed-in account may use; a model outside the account's plan is refused at
// run time with `model_not_in_accessible_catalog`. Entries the catalog marks
// `visibility: "hide"` (internal models such as the auto-review model) are not
// listed.

import { EXIT, fail } from '../cli.mjs';
import {
  ACCOUNT_MODEL_RE,
  asObject,
  assertResumeId,
  COMMON_AUTH_RE,
  COMMON_USAGE_RE,
  resolveProviderBinary,
  textOf,
} from './common.mjs';
import { PROVIDER_FORBIDDEN_FLAGS } from './forbidden-flags.mjs';
import { defineProvider } from './interface.mjs';
import { assertNoCodexProjectConfig } from './workspace-config.mjs';

const EFFORTS = new Map([['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['xhigh', 'xhigh']]);

const QUOTA_RE = /(?:you've hit your usage limit|usage limit|quota exceeded|rate limit|\b429\b|upgrade to plus|at capacity|exceeded retry limit)/i;
const MODEL_RE = /(?:model[^\n]{0,80}(?:not found|not supported|does not exist|unknown|invalid)|unexpected status 404|model_not_found|unsupported model)/i;
const AUTH_RE = /(?:unexpected status 401|not logged in|login required|please (?:run )?`?codex login|sign in again|token (?:expired|revoked)|refresh token)/i;
const SANDBOX_RE = /(?:windows sandbox|sandbox (?:setup|initiali[sz]ation) failed|failed to (?:start|create) (?:the )?sandbox|landlock|seccomp)[^\n]{0,120}(?:fail|error|unavailable|not supported)/i;

/** @param {string} status */
function itemState(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'in_progress') return 'ACTIVE';
  if (s === 'completed') return 'DONE';
  if (s === 'declined') return 'DENIED';
  if (s === 'failed') return 'FAILED';
  return 'ACTIVE';
}

/** @param {Record<string, any>} item */
function itemToolName(item) {
  if (item.type === 'command_execution') return 'command';
  if (item.type === 'file_change') return 'file_change';
  if (item.type === 'mcp_tool_call') return `mcp:${item.server ?? '?'}/${item.tool ?? '?'}`;
  if (item.type === 'web_search') return 'web_search';
  if (item.type === 'collab_tool_call') return `agent:${item.tool ?? 'spawn_agent'}`;
  return null;
}

/** @param {Record<string, any>} item */
function itemPreview(item) {
  if (item.type === 'command_execution') return textOf(item.command);
  if (item.type === 'file_change' && Array.isArray(item.changes)) {
    return item.changes.map((/** @type {any} */ c) => `${c?.kind ?? '?'} ${c?.path ?? ''}`).join(', ');
  }
  if (item.type === 'web_search') return textOf(item.query);
  return '';
}

export default defineProvider({
  id: 'codex',
  displayName: 'Codex',
  binEnvVar: 'CODEX_BIN',
  loginHint: 'codex login',
  docs: [
    'https://developers.openai.com/codex/cli',
    'https://learn.chatgpt.com/docs/non-interactive-mode',
    'https://learn.chatgpt.com/docs/agent-approvals-security',
    'https://github.com/openai/codex/blob/rust-v0.124.0/codex-rs/exec/src/exec_events.rs',
  ],
  transports: ['stream-json'],
  modes: {
    'read-only': {
      supported: true,
      enforcement: 'codex exec --sandbox read-only with approval policy never and exec-policy rules ignored (unelevated Windows sandbox on native Windows); file_change events stop the run; project .codex configuration refuses the run',
    },
    'workspace-write': {
      supported: true,
      enforcement: 'codex exec --sandbox workspace-write with network access off (unelevated Windows sandbox on native Windows); project .codex configuration refuses the run',
    },
  },
  features: {
    model: true, effort: true, resume: true, addDir: true, allowUrl: false,
    listModels: true, agent: false, permissionSync: false, clientEnforcement: false,
  },
  forbiddenFlags: PROVIDER_FORBIDDEN_FLAGS.codex,
  scrubEnvKeys: ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID'],
  helpArgs: ['exec', '--help'],
  requiredHelpFlags: ['--sandbox', '--json', '--model', '--config', '--add-dir', '--skip-git-repo-check', '--cd'],
  requiredHelpFlagsByMode: { 'read-only': ['--ignore-rules'] },
  resolveBinary: (opts = {}) => resolveProviderBinary({
    id: 'codex', displayName: 'Codex', binEnvVar: 'CODEX_BIN', binName: 'codex', packageName: '@openai/codex',
  }, opts),
  buildArgs(input) {
    // Project MCP servers, hooks, exec-policy rules and agent roles reach
    // outside the command sandbox, so they are refused in both modes.
    assertNoCodexProjectConfig(input.cwd);
    const readOnly = input.mode === 'read-only';
    // --sandbox, -C and --add-dir belong to exec itself and must precede the
    // resume subcommand.
    const args = ['exec', '--json', '--skip-git-repo-check', '--color', 'never', '--sandbox', readOnly ? 'read-only' : 'workspace-write', '--cd', input.cwd];
    if (process.platform === 'win32') args.push('--config', 'windows.sandbox="unelevated"');
    if (readOnly) {
      args.push('--ignore-rules');
    } else {
      args.push('--config', 'sandbox_workspace_write.network_access=false');
      for (const dir of input.addDirs) args.push('--add-dir', dir);
    }
    if (input.effort) {
      const effort = EFFORTS.get(input.effort);
      if (!effort) fail(`Codex does not support --effort ${input.effort}. Hint: Use low, medium, high or xhigh.`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
      args.push('--config', `model_reasoning_effort="${effort}"`);
    }
    if (input.resume) {
      assertResumeId('Codex', input.resume);
      args.push('resume');
    }
    if (input.model) args.push('--model', input.model);
    // After `--` the session id and the stdin marker are positional only.
    if (input.resume) args.push('--', input.resume, '-');
    else args.push('-');
    return { args, stdin: input.prompt, env: {}, expectConversationId: input.resume };
  },
  createStreamParser() {
    /** @type {string | null} */
    let conversationId = null;
    let response = '';
    /** @type {Record<string, unknown> | null} */
    let usage = null;
    /** @type {string[]} */
    const denied = [];
    /** @type {string[]} */
    const errors = [];
    let resultSeen = false;
    let resultOk = false;
    return {
      onLine(raw) {
        const type = String(raw.type ?? '');
        if (type === 'thread.started') {
          conversationId = typeof raw.thread_id === 'string' ? raw.thread_id : conversationId;
          return [{ kind: 'init', conversationId, model: null }];
        }
        if (type === 'turn.completed') {
          resultSeen = true;
          resultOk = true;
          usage = asObject(raw.usage);
          return [{ kind: 'result', ok: true, error: null }];
        }
        if (type === 'turn.failed') {
          resultSeen = true;
          resultOk = false;
          const msg = textOf(asObject(raw.error)?.message ?? raw.error);
          if (msg) errors.push(msg);
          return [{ kind: 'result', ok: false, error: msg }];
        }
        if (type === 'error') {
          const msg = textOf(raw.message);
          if (msg) errors.push(msg);
          return [{ kind: 'error', message: msg }];
        }
        if (!type.startsWith('item.')) return [];
        const item = asObject(raw.item);
        if (!item) return [];
        if (item.type === 'agent_message') {
          if (type === 'item.completed' && typeof item.text === 'string') response = item.text;
          return type === 'item.completed' ? [{ kind: 'text', text: textOf(item.text) }] : [];
        }
        if (item.type === 'error') {
          const msg = textOf(item.message);
          if (msg) errors.push(msg);
          return [{ kind: 'error', message: msg }];
        }
        const name = itemToolName(item);
        if (!name) return [];
        const state = type === 'item.started' ? 'ACTIVE' : itemState(item.status);
        if (state === 'DENIED') denied.push(`${name}: ${itemPreview(item)}`.trim());
        return [{ kind: 'tool', id: String(item.id ?? name), name, state, preview: itemPreview(item) }];
      },
      summary: () => ({ conversationId, model: null, response, usage, deniedActions: denied, errors, resultSeen, resultOk }),
    };
  },
  // The read-only sandbox blocks writes from commands (see the header for the
  // rules and Windows cases); a file_change item means the agent's own patch
  // tool is writing.
  isMutatingTool: (name) => name === 'file_change',
  classifyError(text) {
    if (AUTH_RE.test(text) || COMMON_AUTH_RE.test(text)) return 'auth';
    if (QUOTA_RE.test(text)) return 'quota';
    if (MODEL_RE.test(text) || ACCOUNT_MODEL_RE.test(text)) return 'model';
    if (SANDBOX_RE.test(text)) return 'sandbox';
    if (COMMON_USAGE_RE.test(text)) return 'usage';
    return null;
  },
  parseModels(rawText) {
    let parsed = null;
    try { parsed = JSON.parse(rawText); } catch { return []; }
    const list = Array.isArray(parsed) ? parsed : (asObject(parsed)?.models ?? asObject(parsed)?.data ?? []);
    if (!Array.isArray(list)) return [];
    return list
      .filter((m) => asObject(m)?.visibility !== 'hide')
      .map((m) => (typeof m === 'string' ? m : asObject(m)?.slug ?? asObject(m)?.id ?? asObject(m)?.model ?? null))
      .filter((s) => typeof s === 'string' && s.length > 0);
  },
  modelsArgs: ['debug', 'models'],
  modelsCatalog: {
    accountChecked: false,
    note: 'Codex\'s model catalog (`codex debug models`): the list for this CLI version from OpenAI\'s servers, or the one bundled with the CLI when that refresh fails. It is not checked against the models the signed-in account may use, so a listed model can still be refused with model_not_in_accessible_catalog (exit 14).',
  },
});
