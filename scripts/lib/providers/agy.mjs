// Antigravity CLI (agy). The run pipeline for AGY stays in run-args.mjs,
// turn.mjs, acp.mjs and classify.mjs; this adapter describes it to the
// provider registry so doctor, the Mod and the docs see AGY like any other
// provider, and so generic code paths (model listing, stream parsing in tests)
// have one interface.
//
// Docs: https://antigravity.google/docs/cli (headless stream-json, --mode,
// --settings, ACP), see skills/delegate/references/cli-and-docs.md.

import { resolveAgyBinary } from '../binary.mjs';
import { CLI_FLAG_ERROR_RE, QUOTA_RE } from '../classify.mjs';
import { parseModelsOutput } from '../cmd-models.mjs';
import { normalizeStreamEvent } from '../progress.mjs';
import { READ_ONLY_SETTINGS } from '../run-args.mjs';
import { AUTH_RE, SCRUB_ENV_KEYS } from '../util.mjs';
import { asObject, textOf } from './common.mjs';
import { defineProvider } from './interface.mjs';

const MODEL_UNAVAILABLE_RE = /(?:model[^\n]*not found|model[^\n]*unavailable|Available models:)/i;

export default defineProvider({
  id: 'agy',
  displayName: 'Antigravity',
  binEnvVar: 'AGY_BIN',
  loginHint: 'agy login',
  docs: ['https://antigravity.google/docs/cli'],
  transports: ['stream-json', 'acp'],
  modes: {
    'read-only': {
      supported: true,
      enforcement: 'plan mode with request-review --settings that ask for every write and command (stream-json only)',
    },
    'workspace-write': {
      supported: true,
      enforcement: 'native Auto mode with its terminal sandbox, stopped on any fallback to the default mode',
    },
  },
  features: {
    model: true, effort: true, resume: true, addDir: true, allowUrl: true,
    listModels: true, agent: true, permissionSync: true, clientEnforcement: true,
  },
  forbiddenFlags: ['--dangerously-skip-permissions', '--yolo', '--settings', '--mode'],
  scrubEnvKeys: SCRUB_ENV_KEYS,
  helpArgs: ['--help'],
  requiredHelpFlags: ['--mode', '--input-format', '--output-format', '--settings', '--print-timeout', '--add-dir', '--disable-slash-commands'],
  resolveBinary: (opts = {}) => /** @type {import('./interface.mjs').ResolvedBinary} */ (resolveAgyBinary(opts)),
  buildArgs(input) {
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
    if (input.mode === 'read-only') args.push('--mode', 'plan', '--settings', READ_ONLY_SETTINGS);
    else args.push('--mode', 'auto');
    args.push('--disable-slash-commands', '--add-dir', input.cwd);
    for (const dir of input.addDirs) args.push('--add-dir', dir);
    if (input.model) args.push('--model', input.model);
    if (input.effort) args.push('--effort', input.effort);
    if (input.resume) args.push('--conversation', input.resume);
    return {
      args,
      stdin: `${JSON.stringify({ event: 'user', message: { content: input.prompt } })}\n`,
      env: {},
    };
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
    let resultSeen = false;
    let resultOk = false;
    return {
      onLine(raw) {
        const ev = asObject(normalizeStreamEvent(raw));
        if (!ev) return [];
        const kind = ev.event ?? ev.type;
        if (typeof ev.conversation_id === 'string') conversationId = ev.conversation_id;
        if (typeof ev.model === 'string') model = ev.model;
        if (kind === 'init') return [{ kind: 'init', conversationId, model }];
        if (kind === 'step_update') {
          const name = String(ev.tool_name ?? ev.step_type ?? 'step');
          return [{ kind: 'tool', id: String(ev.tool_call_id ?? ev.step_index ?? name), name, state: String(ev.state ?? 'ACTIVE').toUpperCase(), preview: textOf(ev.detail) }];
        }
        if (kind === 'result') {
          resultSeen = true;
          resultOk = ev.status === 'SUCCESS';
          if (typeof ev.response === 'string') response = ev.response;
          usage = asObject(ev.usage);
          if (Array.isArray(ev.denied_actions)) denied.push(...ev.denied_actions.map(String));
          if (!resultOk && ev.error != null) errors.push(textOf(ev.error));
          return [{ kind: 'result', ok: resultOk, error: resultOk ? null : textOf(ev.error) }];
        }
        return [];
      },
      summary: () => ({ conversationId, model, response, usage, deniedActions: denied, errors, resultSeen, resultOk }),
    };
  },
  isMutatingTool: () => false,
  classifyError(text) {
    if (AUTH_RE.test(text)) return 'auth';
    if (QUOTA_RE.test(text)) return 'quota';
    if (MODEL_UNAVAILABLE_RE.test(text)) return 'model';
    if (CLI_FLAG_ERROR_RE.test(text)) return 'usage';
    return null;
  },
  parseModels: (raw) => parseModelsOutput(raw).map((m) => m.slug ?? m.name).filter((s) => typeof s === 'string'),
  modelsArgs: ['models'],
});
