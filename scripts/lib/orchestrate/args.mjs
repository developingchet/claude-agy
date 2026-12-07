// Argument parsing shared by the orchestration subcommands (task, fanout,
// review, route). Flags take `--flag value` or `--flag=value`; everything
// after a bare `--` is passed to `run` unchanged, apart from the output
// format flags, which apply to the orchestration envelope.

import { fail } from '../cli.mjs';

/**
 * @typedef {'string'|'bool'|'int'|'list'|'multi'} FlagType
 * @typedef {{type: FlagType, key: string, min?: number, max?: number}} FlagSpec
 */

// Flags a caller may not pass through to `run`: the orchestration command
// owns the prompt, the workspace, the conversation and the output.
const RESERVED_RUN_FLAGS = new Set([
  '--prompt', '--prompt-file', '--stdin', '--cwd', '--resume', '--resume-last', '--conversation',
  '--output-file', '--diff', '--read-only', '--isolated', '--mode', '--settings',
  '--dangerously-skip-permissions', '--yolo',
]);

const RUN_VALUE_FLAGS = new Set([
  '--add-dir', '--model', '--effort', '--agent', '--sync-claude-permissions', '--json-schema',
  '--progress', '--cancel-file', '--digest-warn-chars', '--transport', '--timeout', '--stall-timeout',
  '--enforce', '--auto-route', '--answer-dir', '--answer-timeout', '--provider', '--contain',
  '--max-tokens', '--max-cost', '--min-quota',
]);

/**
 * @param {string[]} argv
 * @param {Record<string, FlagSpec>} spec
 * @param {string} command
 * @returns {{opts: Record<string, any>, passthrough: string[], pretty: boolean}}
 */
export function parseFlags(argv, spec, command) {
  /** @type {Record<string, any>} */
  const opts = {};
  for (const s of Object.values(spec)) {
    if (s.type === 'list' || s.type === 'multi') opts[s.key] = [];
    else if (s.type === 'bool') opts[s.key] = false;
    else opts[s.key] = null;
  }
  let pretty = false;
  /** @type {string[]} */
  let passthrough = [];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--') {
      passthrough = argv.slice(i + 1).filter((t) => {
        if (t === '--pretty') { pretty = true; return false; }
        if (t === '--compact') { pretty = false; return false; }
        return true;
      });
      break;
    }
    if (tok === '--pretty') { pretty = true; continue; }
    if (tok === '--compact') { pretty = false; continue; }
    if (!tok.startsWith('--')) fail(`Unexpected argument for ${command}: ${tok}. Hint: Run "agy.mjs ${command} --help".`);
    const eq = tok.indexOf('=');
    const flag = eq === -1 ? tok : tok.slice(0, eq);
    const s = spec[flag];
    if (!s) fail(`Unknown flag for ${command}: ${flag}. Hint: pass run flags after "--".`);
    if (s.type === 'bool') {
      if (eq !== -1) fail(`Flag ${flag} does not accept a value`);
      opts[s.key] = true;
      continue;
    }
    let value;
    if (eq !== -1) value = tok.slice(eq + 1);
    else {
      if (i + 1 >= argv.length) fail(`Missing value for ${flag}`);
      i += 1;
      value = argv[i];
    }
    if (typeof value !== 'string' || value.includes('\0')) fail(`Invalid value for ${flag}`);
    if (s.type === 'int') {
      if (!/^\d+$/.test(value)) fail(`${flag} must be an integer`);
      const n = Number(value);
      if ((s.min !== undefined && n < s.min) || (s.max !== undefined && n > s.max)) {
        fail(`${flag} must be between ${s.min ?? 0} and ${s.max ?? Number.MAX_SAFE_INTEGER}`);
      }
      opts[s.key] = n;
    } else if (s.type === 'list') {
      opts[s.key].push(...value.split(',').map((v) => v.trim()).filter(Boolean));
    } else if (s.type === 'multi') {
      opts[s.key].push(value);
    } else {
      if (opts[s.key] !== null) fail(`Duplicate ${flag}`);
      opts[s.key] = value;
    }
  }
  return { opts, passthrough, pretty };
}

/**
 * Check flags meant for `run` and report which of model, effort, provider
 * and transport they set.
 * @param {string[]} passthrough
 * @returns {{model: string|null, effort: string|null, provider: string|null, transport: string|null, contain: string|null}}
 */
export function inspectRunPassthrough(passthrough) {
  /** @type {{model: string|null, effort: string|null, provider: string|null, transport: string|null, contain: string|null}} */
  const seen = { model: null, effort: null, provider: null, transport: null, contain: null };
  for (let i = 0; i < passthrough.length; i += 1) {
    const tok = passthrough[i];
    if (!tok.startsWith('-')) continue;
    const eq = tok.indexOf('=');
    const flag = eq === -1 ? tok : tok.slice(0, eq);
    if (RESERVED_RUN_FLAGS.has(flag)) fail(`Flag ${flag} cannot be passed through to run: the orchestration command sets it.`);
    if (!RUN_VALUE_FLAGS.has(flag)) continue;
    const value = eq === -1 ? passthrough[i + 1] ?? null : tok.slice(eq + 1);
    if (eq === -1) i += 1;
    if (flag === '--model') seen.model = value;
    else if (flag === '--effort') seen.effort = value;
    else if (flag === '--provider') seen.provider = value;
    else if (flag === '--transport') seen.transport = value;
    else if (flag === '--contain') seen.contain = value;
  }
  return seen;
}

/**
 * Parse a `provider:model` reviewer or task target. A bare value is a model.
 * @param {string} raw
 * @returns {{provider: string|null, model: string|null}}
 */
export function parseTarget(raw) {
  const text = String(raw || '').trim();
  if (!text) fail('Empty provider:model target');
  const idx = text.indexOf(':');
  const provider = idx === -1 ? null : text.slice(0, idx).trim() || null;
  const model = idx === -1 ? text : text.slice(idx + 1).trim() || null;
  if (provider !== null && !/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(provider)) fail(`Invalid provider name: ${provider}`);
  if (model !== null && (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(model))) fail(`Invalid model name: ${model}`);
  return { provider, model };
}

/**
 * `run` flags for an optional provider, model and effort.
 * @param {{provider?: string|null, model?: string|null, effort?: string|null}} target
 * @returns {string[]}
 */
export function targetArgs({ provider = null, model = null, effort = null }) {
  return [
    ...(provider ? ['--provider', provider] : []),
    ...(model ? ['--model', model] : []),
    ...(effort ? ['--effort', effort] : []),
  ];
}
