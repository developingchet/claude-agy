// GitHub Copilot CLI, driven with `copilot -p <prompt> --output-format json`.
//
// Docs this adapter follows (CLI 1.0.x):
//   https://docs.github.com/en/copilot/reference/cli-command-reference
//   https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-programmatic-reference
//   https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/allowing-tools
//   https://docs.github.com/en/copilot/how-tos/cloud-and-local-sandboxes/using-local-sandboxing
//   https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/streaming-events
//   `copilot help permissions`, `copilot help sandbox`, `copilot help environment`
//
// In -p mode a request that needs approval is denied, and deny rules beat
// every allow. Read-only runs expose only the view/grep/glob tools and deny
// write, shell and memory on top. Write runs need the CLI's own OS sandbox
// (--sandbox); a build without that flag is refused, and on a host where the
// sandbox cannot start every shell command fails rather than running outside
// it. The JSON event stream is not documented for plain -p runs; the parser
// reads the Copilot SDK session events, which the CLI also writes there.
// Repository configuration that starts processes (MCP and LSP servers, hooks,
// plugins, extensions) refuses the run (see workspace-config.mjs). Every
// value goes in `--flag=value` form, so a resume id is never read as a flag.

import crypto from 'node:crypto';
import { EXIT, fail } from '../cli.mjs';
import { COMMON_USAGE_RE, asObject, assertResumeId, resolveProviderBinary, textOf } from './common.mjs';
import { PROVIDER_FORBIDDEN_FLAGS } from './forbidden-flags.mjs';
import { defineProvider } from './interface.mjs';
import { assertNoCopilotRepoConfig } from './workspace-config.mjs';

// Windows caps a command line at 32767 characters, and -p takes the prompt as
// an argument.
const MAX_PROMPT_CHARS = 24000;
const READ_TOOLS = ['view', 'grep', 'glob'];
const MUTATING_TOOL_RE = /^(?:bash|powershell|write_bash|write_powershell|apply_patch|create|edit|str_replace(?:_editor)?|write_agent|task|memory)$/i;

const AUTH_RE = /(?:No authentication information found|Authentication failed|Access denied by policy settings|Classic Personal Access Tokens|not (?:logged|signed) in|copilot login)/i;
const QUOTA_RE = /(?:premium request|exceeded your[^\n]{0,40}(?:allowance|limit|quota)|quota|Session limit reached|usage limit|rate limit|\b429\b|AI credits?)/i;
const MODEL_RE = /(?:model[^\n]{0,60}(?:not (?:available|found|supported)|unavailable|unknown|invalid)|unknown model|invalid model)/i;
const SANDBOX_RE = /(?:sandbox(?:ing)?[^\n]{0,80}(?:not supported|unavailable|failed|cannot run|can't run))/i;

export default defineProvider({
  id: 'copilot',
  displayName: 'Copilot CLI',
  binEnvVar: 'COPILOT_BIN',
  loginHint: 'copilot login',
  docs: [
    'https://docs.github.com/en/copilot/reference/cli-command-reference',
    'https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-programmatic-reference',
    'https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/allowing-tools',
    'https://docs.github.com/en/copilot/how-tos/cloud-and-local-sandboxes/using-local-sandboxing',
  ],
  transports: ['stream-json'],
  modes: {
    'read-only': {
      supported: true,
      enforcement: 'only the view, grep and glob tools are available; write, shell and memory are denied; paths stay inside the workspace; repository MCP, LSP, hook, plugin and extension configuration refuses the run',
    },
    'workspace-write': {
      supported: true,
      enforcement: 'write and shell allowed inside the CLI OS sandbox (--sandbox, MXC); refused when the build has no --sandbox flag; repository MCP, LSP, hook, plugin and extension configuration refuses the run',
    },
  },
  features: {
    model: true, effort: true, resume: true, addDir: true, allowUrl: true,
    listModels: false, agent: false, permissionSync: false, clientEnforcement: false,
  },
  forbiddenFlags: PROVIDER_FORBIDDEN_FLAGS.copilot,
  scrubEnvKeys: [
    'COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN',
    'COPILOT_ALLOW_ALL', 'COPILOT_ASSISTED_APPROVAL', 'COPILOT_PLAN_THEN_AUTOPILOT',
    'COPILOT_PROVIDER_*', 'COPILOT_PROVIDERS_CONFIG', 'COPILOT_OFFLINE', 'OLLAMA_HOST',
  ],
  helpArgs: ['--help'],
  requiredHelpFlags: ['--prompt', '--output-format', '--available-tools', '--deny-tool', '--session-id', '--resume', '--disallow-temp-dir', '--no-ask-user'],
  requiredHelpFlagsByMode: { 'workspace-write': ['--sandbox', '--allow-tool'] },
  resolveBinary: (opts = {}) => resolveProviderBinary({
    id: 'copilot', displayName: 'Copilot CLI', binEnvVar: 'COPILOT_BIN', binName: 'copilot', packageName: '@github/copilot',
  }, opts),
  buildArgs(input) {
    if (input.prompt.length > MAX_PROMPT_CHARS) {
      fail(`Copilot CLI takes the prompt as a command-line argument; this prompt has ${input.prompt.length} characters (limit ${MAX_PROMPT_CHARS}). Hint: Shorten it or use another provider.`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
    }
    // Repository hooks, plugins, MCP and LSP servers start outside the
    // command sandbox, so they are refused in both modes.
    assertNoCopilotRepoConfig(input.cwd);
    const readOnly = input.mode === 'read-only';
    if (input.resume) assertResumeId('Copilot CLI', input.resume);
    const sessionId = input.resume ?? crypto.randomUUID();
    const args = [
      `--prompt=${input.prompt}`,
      '--output-format', 'json',
      '--no-ask-user',
      '--disallow-temp-dir',
      '--no-color',
    ];
    if (input.resume) args.push(`--resume=${input.resume}`);
    else args.push(`--session-id=${sessionId}`);
    if (readOnly) {
      const tools = input.allowUrl ? [...READ_TOOLS, 'web_fetch'] : READ_TOOLS;
      args.push(`--available-tools=${tools.join(',')}`, '--deny-tool=write,shell,memory', '--disable-builtin-mcps');
      if (input.allowUrl) args.push('--allow-all-urls');
    } else {
      args.push('--sandbox', '--allow-tool=write,shell', '--deny-tool=memory');
    }
    for (const dir of input.addDirs) args.push(`--add-dir=${dir}`);
    if (input.model) args.push(`--model=${input.model}`);
    if (input.effort) args.push(`--reasoning-effort=${input.effort}`);
    return {
      args,
      stdin: null,
      env: { COPILOT_ALLOW_ALL: '' },
      presetConversationId: input.resume ? null : sessionId,
      expectConversationId: input.resume,
    };
  },
  createStreamParser() {
    /** @type {string | null} */
    let conversationId = null;
    /** @type {string | null} */
    let model = null;
    let response = '';
    let deltas = '';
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
        const data = asObject(raw.data) ?? raw;
        if (type === 'session.start' || type === 'session.resume') {
          if (typeof data.sessionId === 'string') conversationId = data.sessionId;
          if (typeof data.selectedModel === 'string') model = data.selectedModel;
          return [{ kind: 'init', conversationId, model }];
        }
        if (type === 'assistant.message_delta') {
          deltas += textOf(data.deltaContent);
          return [];
        }
        if (type === 'assistant.message') {
          const text = textOf(data.content);
          if (text.trim()) response = text;
          deltas = '';
          return text ? [{ kind: 'text', text }] : [];
        }
        if (type === 'assistant.usage') {
          if (typeof data.model === 'string') model = data.model;
          usage = { input_tokens: data.inputTokens ?? null, output_tokens: data.outputTokens ?? null };
          return [{ kind: 'usage', usage: data }];
        }
        if (type === 'tool.execution_start') {
          const id = String(data.toolCallId ?? data.toolName ?? 'tool');
          const name = String(data.toolName ?? 'tool');
          toolNames.set(id, name);
          const args = asObject(data.arguments);
          return [{ kind: 'tool', id, name, state: 'ACTIVE', preview: textOf(args?.command ?? args?.path ?? args?.pattern ?? '') }];
        }
        if (type === 'tool.execution_complete') {
          const id = String(data.toolCallId ?? 'tool');
          const name = toolNames.get(id) ?? String(data.toolName ?? 'tool');
          const errMsg = textOf(asObject(data.error)?.message ?? '');
          const wasDenied = data.success === false && /denied|not permitted|permission/i.test(errMsg);
          if (wasDenied) denied.push(name);
          return [{ kind: 'tool', id, name, state: data.success === false ? (wasDenied ? 'DENIED' : 'ERROR') : 'DONE', preview: errMsg }];
        }
        if (type === 'permission.completed') {
          const kind = String(asObject(data.result)?.kind ?? '');
          if (/denied|reject/i.test(kind)) denied.push(String(asObject(data.permissionRequest)?.kind ?? kind));
          return [];
        }
        if (type === 'session.error') {
          const msg = textOf(data.message ?? data.errorType);
          if (msg) errors.push(msg);
          return [{ kind: 'error', message: msg }];
        }
        if (type === 'result' || type.endsWith('.result')) {
          resultSeen = true;
          const status = String(data.status ?? data.exitStatus ?? raw.status ?? '').toLowerCase();
          resultOk = status === 'success' || status === 'completed' || data.exitCode === 0 || raw.exitCode === 0;
          const msg = textOf(asObject(data.error)?.message ?? data.error ?? '');
          if (!resultOk && msg) errors.push(msg);
          return [{ kind: 'result', ok: resultOk, error: resultOk ? null : msg }];
        }
        return [];
      },
      summary: () => ({
        conversationId, model, response: response || deltas, usage, deniedActions: denied, errors, resultSeen, resultOk,
      }),
    };
  },
  // assistant.usage reports each model request's tokens as it completes.
  liveUsage: true,
  isMutatingTool: (name) => MUTATING_TOOL_RE.test(name),
  classifyError(text) {
    if (AUTH_RE.test(text)) return 'auth';
    if (SANDBOX_RE.test(text)) return 'sandbox';
    if (QUOTA_RE.test(text)) return 'quota';
    if (MODEL_RE.test(text)) return 'model';
    if (COMMON_USAGE_RE.test(text)) return 'usage';
    return null;
  },
  stderrGuard: null,
  parseModels: null,
  modelsArgs: null,
});
