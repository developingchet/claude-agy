// Google Gemini CLI, driven headless with `--output-format stream-json` and
// the prompt on stdin (a non-TTY stdin starts the headless path).
//
// Docs and source this adapter follows (CLI 0.39):
//   https://github.com/google-gemini/gemini-cli/blob/v0.39.0/docs/cli/headless.md
//   https://github.com/google-gemini/gemini-cli/blob/v0.39.0/docs/core/policy-engine.md
//   https://github.com/google-gemini/gemini-cli/blob/v0.39.0/docs/cli/sandbox.md
//   https://github.com/google-gemini/gemini-cli/blob/v0.39.0/docs/cli/plan-mode.md
//   https://github.com/google-gemini/gemini-cli/blob/v0.39.0/packages/core/src/output/types.ts
//   https://github.com/google-gemini/gemini-cli/blob/v0.39.0/packages/core/src/policy/policies/write.toml
//   https://github.com/google-gemini/gemini-cli/blob/v0.39.0/packages/cli/src/config/settings.ts (findEnvFile, loadEnvironment)
//   https://github.com/google-gemini/gemini-cli/blob/v0.39.0/packages/cli/src/config/sandboxConfig.ts
//   https://github.com/google-gemini/gemini-cli/blob/v0.39.0/packages/cli/src/utils/sandbox.ts
//
// Plan mode is not used: headless, exit_plan_mode is allowed and switches the
// session to YOLO. Read-only runs use the default approval mode (ask becomes
// deny headless) plus an admin-tier policy file that denies every tool except
// the read tools. Write runs use auto_edit inside the CLI's own sandbox
// (GEMINI_SANDBOX, which wins over project .env files), and fail with exit 44
// where no sandbox can start; the whole CLI, with its MCP servers and hooks,
// then runs inside the sandbox.
//
// The CLI copies every variable of the nearest project `.env` (or
// `.gemini/.env`) that is not already set into its environment before it
// reads settings. SANDBOX=1 from that file makes it skip the sandbox, and
// SANDBOX_FLAGS, SANDBOX_MOUNTS or BUILD_SANDBOX widen it, so a project
// environment file that sets any variable refuses the run in both modes, and
// those variables are removed from the ambient environment.
//
// Headless runs always trust the folder, so a workspace's .gemini/settings.json
// loads, and with it MCP servers (stdio commands start at launch), hooks and
// tool discovery commands. A read-only run therefore also:
//   - passes --allowed-mcp-server-names with a random name no server has, which
//     blocks every MCP server, settings.mcp.serverCommand included, before it
//     starts (McpClientManager.isBlockedBySettings);
//   - points GEMINI_CLI_SYSTEM_SETTINGS_PATH at a generated copy of the system
//     settings, the highest-precedence scope for single values, that turns
//     hooks, tool discovery and call commands, IDE mode and telemetry off;
//   - refuses workspace settings that add include directories
//     (workspace-config.mjs).
// The local system file's `admin` block is ignored by the CLI (only remote
// admin controls set it), so these controls use ordinary settings keys.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EXIT, fail } from '../cli.mjs';
import { COMMON_USAGE_RE, asObject, assertResumeId, resolveProviderBinary, textOf } from './common.mjs';
import { PROVIDER_FORBIDDEN_FLAGS } from './forbidden-flags.mjs';
import { defineProvider } from './interface.mjs';
import { assertGeminiWorkspaceUsable, assertNoGeminiProjectEnv, readJsonObject } from './workspace-config.mjs';

const READ_TOOLS = ['glob', 'grep_search', 'list_directory', 'read_file', 'read_many_files', 'codebase_investigator', 'cli_help', 'get_internal_docs', 'complete_task', 'update_topic'];
const URL_TOOLS = ['web_fetch', 'google_web_search'];
const MUTATING_TOOL_RE = /^(?:write_file|replace|edit|run_shell_command|save_memory|activate_skill|exit_plan_mode|enter_plan_mode|write_todos_file)$/;

const AUTH_RE = /(?:Please set an Auth method|FATAL_AUTHENTICATION|FatalAuthenticationError|Authentication cancelled|Error authenticating|Failed to authenticate with user code|auth(?:entication)? (?:failed|required)|\b401\b|UNAUTHENTICATED|login required)/i;
const QUOTA_RE = /(?:exhausted your (?:daily )?quota|quota exceeded|RESOURCE_EXHAUSTED|TerminalQuotaError|\b429\b|rate limit|Possible quota limitations)/i;
const MODEL_RE = /(?:ModelNotFoundError|Model not found|model[^\n]{0,60}not (?:found|supported|available)|Status: 404)/i;
const SANDBOX_RE = /(?:FatalSandboxError|Missing sandbox command|failed to determine command for sandbox|Invalid sandbox command|sandboxing is only supported)/i;

/**
 * @param {string[]} allowed
 */
function readOnlyPolicy(allowed) {
  return [
    '# Generated per run: deny every tool, then allow the read tools.',
    '[[rule]]',
    'toolName = "*"',
    'decision = "deny"',
    'priority = 900',
    '',
    '[[rule]]',
    `toolName = [${allowed.map((t) => JSON.stringify(t)).join(', ')}]`,
    'decision = "allow"',
    'priority = 950',
    '',
  ].join('\n');
}

// Values the generated system settings file forces in read-only runs. System
// settings are merged last, so a single value set here wins over user and
// workspace settings.
const READ_ONLY_SYSTEM_OVERRIDES = Object.freeze({
  hooksConfig: { enabled: false },
  tools: { discoveryCommand: '', callCommand: '' },
  mcp: { serverCommand: '' },
  ide: { enabled: false },
  telemetry: { enabled: false },
});

/** The file the CLI reads system settings from when GEMINI_CLI_SYSTEM_SETTINGS_PATH is unset. */
function defaultSystemSettingsPath() {
  if (process.platform === 'darwin') return '/Library/Application Support/GeminiCli/settings.json';
  if (process.platform === 'win32') return 'C:\\ProgramData\\gemini-cli\\settings.json';
  return '/etc/gemini-cli/settings.json';
}

/**
 * @param {Record<string, any>} base
 * @param {Readonly<Record<string, any>>} overrides
 * @returns {Record<string, any>}
 */
function mergeSettings(base, overrides) {
  /** @type {Record<string, any>} */
  const out = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    const current = out[key];
    const bothObjects = value && typeof value === 'object' && !Array.isArray(value)
      && current && typeof current === 'object' && !Array.isArray(current);
    out[key] = bothObjects ? mergeSettings(current, value) : value;
  }
  return out;
}

/**
 * The machine's system settings with the read-only overrides on top, so an
 * administrator's own system settings still apply.
 *
 * @param {Record<string, any>} base
 */
export function readOnlySystemSettings(base) {
  return mergeSettings(base, READ_ONLY_SYSTEM_OVERRIDES);
}

/**
 * @param {string} scratchDir
 * @returns {Record<string, string>} Environment that points the CLI at the generated file.
 */
function writeReadOnlySystemSettings(scratchDir) {
  const realPath = defaultSystemSettingsPath();
  /** @type {Record<string, any>} */
  let base = {};
  if (fs.existsSync(realPath)) {
    const parsed = readJsonObject(realPath);
    if (!parsed) {
      fail(`The Gemini system settings file ${realPath} could not be read as a JSON object, so the read-only settings cannot be layered on it. The run was refused before Gemini CLI started.`, EXIT.AUTO_UNAVAILABLE, 'AUTO_UNAVAILABLE');
    }
    base = parsed;
  }
  const dir = path.join(scratchDir, 'gemini-system');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, `${JSON.stringify(readOnlySystemSettings(base), null, 2)}\n`, { mode: 0o600 });
  // The defaults file is found next to the system settings file unless named;
  // it keeps its usual location.
  return {
    GEMINI_CLI_SYSTEM_SETTINGS_PATH: file,
    GEMINI_CLI_SYSTEM_DEFAULTS_PATH: path.join(path.dirname(realPath), 'system-defaults.json'),
  };
}

export default defineProvider({
  id: 'gemini',
  displayName: 'Gemini CLI',
  binEnvVar: 'GEMINI_BIN',
  loginHint: 'gemini',
  docs: [
    'https://github.com/google-gemini/gemini-cli/blob/v0.39.0/docs/cli/headless.md',
    'https://github.com/google-gemini/gemini-cli/blob/v0.39.0/docs/core/policy-engine.md',
    'https://github.com/google-gemini/gemini-cli/blob/v0.39.0/docs/cli/sandbox.md',
  ],
  transports: ['stream-json'],
  modes: {
    'read-only': {
      supported: true,
      enforcement: 'default approval mode (headless denies ask) plus an admin-tier policy that denies every tool except the read tools; MCP servers, hooks and tool discovery commands blocked; a project .env that sets any variable or workspace include directories refuse the run',
    },
    'workspace-write': {
      supported: true,
      enforcement: 'auto_edit approval mode inside the CLI sandbox (GEMINI_SANDBOX=true: Docker, Podman or macOS Seatbelt); refused by the CLI when no sandbox can start; a project .env that sets any variable refuses the run',
    },
  },
  features: {
    model: true, effort: false, resume: true, addDir: true, allowUrl: true,
    listModels: false, agent: false, permissionSync: false, clientEnforcement: false,
  },
  forbiddenFlags: PROVIDER_FORBIDDEN_FLAGS.gemini,
  scrubEnvKeys: [
    'GOOGLE_GENAI_USE_GCA', 'GEMINI_CLI_USE_COMPUTE_ADC', 'GEMINI_SANDBOX', 'SEATBELT_PROFILE',
    'GEMINI_SYSTEM_MD', 'GEMINI_CLI_SYSTEM_SETTINGS_PATH', 'GEMINI_CLI_SYSTEM_DEFAULTS_PATH',
    'GEMINI_CLI_TRUSTED_FOLDERS_PATH', 'GEMINI_CLI_INTEGRATION_TEST',
    'BUILD_SANDBOX', 'GEMINI_SANDBOX_IMAGE', 'GEMINI_SANDBOX_IMAGE_DEFAULT', 'GEMINI_SANDBOX_PROXY_COMMAND',
  ],
  helpArgs: ['--help'],
  requiredHelpFlags: ['--approval-mode', '--output-format', '--admin-policy', '--model', '--resume', '--include-directories'],
  requiredHelpFlagsByMode: { 'read-only': ['--allowed-mcp-server-names'], 'workspace-write': ['--sandbox'] },
  resolveBinary: (opts = {}) => resolveProviderBinary({
    id: 'gemini', displayName: 'Gemini CLI', binEnvVar: 'GEMINI_BIN', binName: 'gemini', packageName: '@google/gemini-cli',
  }, opts),
  buildArgs(input) {
    const readOnly = input.mode === 'read-only';
    if (readOnly) assertGeminiWorkspaceUsable(input.cwd);
    else assertNoGeminiProjectEnv(input.cwd);
    if (input.resume) assertResumeId('Gemini CLI', input.resume);
    const args = ['--output-format', 'stream-json'];
    // A project .env never overwrites a variable that is already set, so the
    // credential switches are pinned empty and the sandbox choice explicit.
    /** @type {Record<string, string>} */
    const env = {
      GEMINI_API_KEY: '', GOOGLE_API_KEY: '', GOOGLE_GENAI_USE_VERTEXAI: '', GOOGLE_GENAI_USE_GCA: '',
      GOOGLE_APPLICATION_CREDENTIALS: '', GEMINI_CLI_USE_COMPUTE_ADC: '',
      GEMINI_SANDBOX: readOnly ? 'false' : 'true',
      // Without cached credentials the CLI starts a browser sign-in and reads
      // the consent answer from stdin, where the task prompt is. NO_BROWSER
      // switches to the manual code flow, which opens nothing and is stopped
      // by loginPromptGuard.
      NO_BROWSER: 'true',
    };
    if (readOnly) {
      const policyDir = path.join(input.scratchDir, 'gemini-admin-policy');
      fs.mkdirSync(policyDir, { recursive: true });
      fs.writeFileSync(path.join(policyDir, 'read-only.toml'), readOnlyPolicy(input.allowUrl ? [...READ_TOOLS, ...URL_TOOLS] : READ_TOOLS), { mode: 0o600 });
      Object.assign(env, writeReadOnlySystemSettings(input.scratchDir));
      // A non-empty allow list blocks every server whose name is not on it.
      const noServer = `claude-agy-no-mcp-${crypto.randomUUID()}`;
      args.push('--approval-mode', 'default', '--admin-policy', policyDir, '--allowed-mcp-server-names', noServer);
    } else {
      args.push('--approval-mode', 'auto_edit', '--sandbox');
    }
    for (const dir of input.addDirs) args.push('--include-directories', dir);
    if (input.model) args.push('--model', input.model);
    if (input.resume) args.push(`--resume=${input.resume}`);
    return { args, stdin: input.prompt, env, expectConversationId: input.resume };
  },
  createStreamParser() {
    /** @type {string | null} */
    let conversationId = null;
    /** @type {string | null} */
    let model = null;
    let response = '';
    /** @type {Record<string, unknown> | null} */
    let usage = null;
    /** @type {string[]} */
    const denied = [];
    /** @type {string[]} */
    const errors = [];
    /** @type {Map<string, string>} */
    const toolNames = new Map();
    let resultSeen = false;
    let resultOk = false;
    return {
      onLine(raw) {
        const type = String(raw.type ?? '');
        if (type === 'init') {
          conversationId = typeof raw.session_id === 'string' ? raw.session_id : conversationId;
          model = typeof raw.model === 'string' ? raw.model : model;
          return [{ kind: 'init', conversationId, model }];
        }
        if (type === 'message') {
          if (raw.role !== 'assistant') return [];
          const text = textOf(raw.content);
          response = raw.delta === true ? response + text : text;
          return [{ kind: 'text', text }];
        }
        if (type === 'tool_use') {
          const id = String(raw.tool_id ?? raw.tool_name ?? 'tool');
          const name = String(raw.tool_name ?? 'tool');
          toolNames.set(id, name);
          const params = asObject(raw.parameters);
          const preview = textOf(params?.command ?? params?.file_path ?? params?.path ?? params?.pattern ?? '');
          return [{ kind: 'tool', id, name, state: 'ACTIVE', preview }];
        }
        if (type === 'tool_result') {
          const id = String(raw.tool_id ?? 'tool');
          const name = toolNames.get(id) ?? 'tool';
          const err = asObject(raw.error);
          const deniedByPolicy = /policy_violation|denied/i.test(String(err?.type ?? '')) || /denied by policy/i.test(String(err?.message ?? ''));
          if (deniedByPolicy) denied.push(name);
          const state = raw.status === 'success' ? 'DONE' : (deniedByPolicy ? 'DENIED' : 'ERROR');
          return [{ kind: 'tool', id, name, state, preview: textOf(err?.message ?? '') }];
        }
        if (type === 'error') {
          const msg = textOf(raw.message);
          if (raw.severity === 'error' && msg) errors.push(msg);
          return [{ kind: 'error', message: msg }];
        }
        if (type === 'result') {
          resultSeen = true;
          resultOk = raw.status === 'success';
          usage = asObject(raw.stats);
          const err = asObject(raw.error);
          const msg = err ? textOf(err.message ?? err) : '';
          if (!resultOk && msg) errors.push(msg);
          return [{ kind: 'result', ok: resultOk, error: resultOk ? null : msg }];
        }
        return [];
      },
      summary: () => ({ conversationId, model, response, usage, deniedActions: denied, errors, resultSeen, resultOk }),
    };
  },
  isMutatingTool: (name) => MUTATING_TOOL_RE.test(name),
  classifyError(text) {
    if (SANDBOX_RE.test(text)) return 'sandbox';
    if (AUTH_RE.test(text)) return 'auth';
    if (QUOTA_RE.test(text)) return 'quota';
    if (MODEL_RE.test(text)) return 'model';
    if (COMMON_USAGE_RE.test(text)) return 'usage';
    return null;
  },
  // System policies make the CLI ignore --admin-policy; the read-only policy
  // would then be missing, so the run is stopped.
  stderrGuard: /Ignoring --admin-policy|Skipping system policies|Approval mode "?[a-z_]+"? is disabled/i,
  loginPromptGuard: /Please visit the following URL to authorize|Enter the authorization code|Opening authentication page in your browser|Authentication consent could not be obtained/i,
  parseModels: null,
  modelsArgs: null,
});
