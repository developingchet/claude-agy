// opencode (v2 line, npm @opencode/cli), driven with
// `opencode run --standalone --format json`.
//
// Docs and source this adapter follows (CLI 2.0):
//   https://opencode.ai/v2/docs/cli/commands/
//   https://opencode.ai/v2/docs/permissions/
//   https://opencode.ai/v2/docs/policies/
//   https://opencode.ai/v2/docs/tools/
//   https://github.com/anomalyco/opencode/blob/dev/packages/cli/src/run/noninteractive.ts
//   https://github.com/anomalyco/opencode/blob/dev/packages/cli/src/server-process.ts
//   https://github.com/Effect-TS/effect-smol/blob/main/packages/effect/src/unstable/cli/internal/lexer.ts
//     (the CLI parser: `--name=value` keeps a value that starts with "-")
//
// opencode has no OS sandbox: "shell runs with the host user's filesystem,
// process, and network authority". Workspace-write is therefore refused.
// Read-only runs use a private server (--standalone, so a background service
// with its own configuration is never reached), ignore project configuration,
// and pass a configuration whose `tool.use` policies deny every tool except
// read, glob and grep. Policies only tighten, and in `run` without --auto every
// remaining permission question is rejected. The session id is passed as
// `--session=<id>`, so it is never read as a flag. `models` and the version
// and help probes run from an empty directory with the same project-config
// switches and a configuration that denies every tool.

import { EXIT, fail } from '../cli.mjs';
import { COMMON_USAGE_RE, asObject, assertResumeId, resolveProviderBinary, textOf } from './common.mjs';
import { PROVIDER_FORBIDDEN_FLAGS } from './forbidden-flags.mjs';
import { defineProvider } from './interface.mjs';

const MAX_PROMPT_CHARS = 24000;
const READ_RESOURCES = ['read:*', 'glob:*', 'grep:*'];
const URL_RESOURCES = ['webfetch:*', 'websearch:*'];
const MUTATING_TOOL_RE = /^(?:edit|write|patch|apply_patch|multiedit|bash|shell|execute|task|subagent|generate_image)$/i;
const PERMISSION_TEXT_RE = /permission requested:\s*([^\s(;]+)[^\n]*auto-rejecting/i;

const AUTH_RE = /(?:auth_required|no (?:providers?|credentials) (?:configured|found)|not authenticated|unauthori[sz]ed|\b401\b|invalid api key|opencode auth login)/i;
const QUOTA_RE = /(?:rate limit|\b429\b|quota|insufficient_quota|usage limit|too many requests|credits?)/i;
const MODEL_RE = /(?:ProviderModelNotFoundError|Model unavailable|model-resolution error|model[^\n]{0,60}not (?:found|available)|Cannot select a variant)/i;

// opencode reads project configuration unless both switches are set.
const PROJECT_CONFIG_OFF = Object.freeze({ OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_CONFIG_PROJECT_DISABLE: '1' });

/** @param {boolean} allowUrl */
function readOnlyConfig(allowUrl) {
  const allow = allowUrl ? [...READ_RESOURCES, ...URL_RESOURCES] : READ_RESOURCES;
  return JSON.stringify({
    policies: [
      { action: 'tool.use', resource: '*', effect: 'deny' },
      ...allow.map((resource) => ({ action: 'tool.use', resource, effect: 'allow' })),
    ],
  });
}

export default defineProvider({
  id: 'opencode',
  displayName: 'opencode',
  binEnvVar: 'OPENCODE_BIN',
  loginHint: 'opencode auth login',
  docs: [
    'https://opencode.ai/v2/docs/cli/commands/',
    'https://opencode.ai/v2/docs/permissions/',
    'https://opencode.ai/v2/docs/policies/',
    'https://opencode.ai/v2/docs/tools/',
  ],
  transports: ['stream-json'],
  modes: {
    'read-only': {
      supported: true,
      enforcement: 'private --standalone server, project configuration disabled, tool.use policies that deny every tool except read, glob and grep',
    },
    'workspace-write': {
      supported: false,
      enforcement: 'opencode has no OS sandbox; its shell runs with the full authority of the user',
    },
  },
  features: {
    model: true, effort: false, resume: true, addDir: false, allowUrl: true,
    listModels: true, agent: false, permissionSync: false, clientEnforcement: false,
  },
  forbiddenFlags: PROVIDER_FORBIDDEN_FLAGS.opencode,
  scrubEnvKeys: [
    'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_PERMISSION',
    'OPENCODE_PASSWORD', 'OPENCODE_SERVER_*',
    'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'GROQ_API_KEY', 'XAI_API_KEY', 'DEEPSEEK_API_KEY',
    'MISTRAL_API_KEY', 'TOGETHER_API_KEY', 'FIREWORKS_API_KEY', 'CEREBRAS_API_KEY',
    'AZURE_API_KEY', 'AZURE_RESOURCE_NAME', 'AWS_BEARER_TOKEN_BEDROCK',
    'GITHUB_TOKEN', 'GH_TOKEN', 'OPENCODE_API_KEY',
  ],
  commandEnv: Object.freeze({
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ policies: [{ action: 'tool.use', resource: '*', effect: 'deny' }] }),
    ...PROJECT_CONFIG_OFF,
  }),
  helpArgs: ['run', '--help'],
  requiredHelpFlags: ['--standalone', '--format', '--session', '--model'],
  resolveBinary: (opts = {}) => resolveProviderBinary({
    id: 'opencode', displayName: 'opencode', binEnvVar: 'OPENCODE_BIN', binName: 'opencode', packageName: '@opencode/cli',
  }, opts),
  buildArgs(input) {
    if (input.mode !== 'read-only') {
      fail('opencode has no OS sandbox, so workspace-write runs are refused.', EXIT.AUTO_UNAVAILABLE, 'AUTO_UNAVAILABLE');
    }
    if (input.prompt.length > MAX_PROMPT_CHARS) {
      fail(`opencode takes the prompt as a command-line argument; this prompt has ${input.prompt.length} characters (limit ${MAX_PROMPT_CHARS}). Hint: Shorten it or use another provider.`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
    }
    const args = ['run', '--standalone', '--format', 'json'];
    if (input.model) args.push('--model', input.model);
    if (input.resume) {
      assertResumeId('opencode', input.resume);
      args.push(`--session=${input.resume}`);
    }
    // A message that starts with "-" would be read as a flag.
    args.push(input.prompt.startsWith('-') ? ` ${input.prompt}` : input.prompt);
    return {
      args,
      stdin: null,
      env: {
        OPENCODE_CONFIG_CONTENT: readOnlyConfig(input.allowUrl),
        ...PROJECT_CONFIG_OFF,
      },
      expectConversationId: input.resume,
    };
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
    let initSent = false;
    return {
      onLine(raw) {
        /** @type {import('./interface.mjs').StreamEvent[]} */
        const out = [];
        if (typeof raw.sessionID === 'string' && !initSent) {
          conversationId = raw.sessionID;
          initSent = true;
          out.push({ kind: 'init', conversationId, model: null });
        }
        const type = String(raw.type ?? '');
        const part = asObject(raw.part);
        if (type === 'text' && part) {
          const text = textOf(part.text);
          response += text;
          out.push({ kind: 'text', text });
        } else if (type === 'tool_use' && part) {
          const state = asObject(part.state);
          const status = String(state?.status ?? '').toLowerCase();
          const name = String(part.tool ?? 'tool');
          const errMsg = textOf(state?.error ?? '');
          const wasDenied = status === 'error' && /blocked by|policy|rejected|denied/i.test(errMsg);
          if (wasDenied) denied.push(name);
          out.push({
            kind: 'tool',
            id: String(part.id ?? part.partID ?? name),
            name,
            state: status === 'completed' ? 'DONE' : (wasDenied ? 'DENIED' : (status === 'error' ? 'ERROR' : 'ACTIVE')),
            preview: errMsg || textOf(asObject(state?.input)?.filePath ?? asObject(state?.input)?.pattern ?? ''),
          });
        } else if (type === 'step_finish' && part) {
          const tokens = asObject(part.tokens);
          if (tokens) {
            usage = { ...tokens, cost: part.cost ?? null };
            out.push({ kind: 'usage', usage: tokens });
          }
        } else if (type === 'error') {
          const err = asObject(raw.error);
          const msg = textOf(err?.message ?? err ?? raw.message);
          if (msg) errors.push(msg);
          out.push({ kind: 'error', message: msg });
        }
        return out;
      },
      onText(line) {
        const m = PERMISSION_TEXT_RE.exec(line);
        if (!m) return [];
        denied.push(String(m[1]));
        return [{ kind: 'denied', action: String(m[1]) }];
      },
      // `run` prints no terminal result line; success is a clean exit without
      // an error event, decided by the runner from the exit code.
      summary: () => ({
        conversationId, model: null, response, usage, deniedActions: denied, errors,
        resultSeen: errors.length > 0, resultOk: false,
      }),
    };
  },
  // step_finish reports each step's tokens as it completes.
  liveUsage: true,
  isMutatingTool: (name) => MUTATING_TOOL_RE.test(name),
  classifyError(text) {
    if (AUTH_RE.test(text)) return 'auth';
    if (MODEL_RE.test(text)) return 'model';
    if (QUOTA_RE.test(text)) return 'quota';
    if (COMMON_USAGE_RE.test(text)) return 'usage';
    return null;
  },
  stderrGuard: null,
  parseModels: (raw) => String(raw || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[A-Za-z0-9._-]+\/\S+$/.test(line)),
  modelsArgs: ['models', '--standalone'],
});
