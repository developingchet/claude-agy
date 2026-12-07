import {
  budgetLine,
  cleanText,
  formatDuration,
  formatStatsReport,
  isConversationId,
  resumeInstruction,
  summarizeBudget,
  summarizeEnvelope,
  usageLine,
} from './run-detail.mjs';

const RUNS_STATE = { plugin: 'agy', key: 'runs' };
const NATIVE_BUDGET_STATE = { plugin: 'agy', key: 'native_dispatch_budget' };
const PANE_HIDDEN_STATE = { plugin: 'agy', key: 'pane_hidden' };
const PANE_SELECTED_STATE = { plugin: 'agy', key: 'pane_selected' };
const PANE_ID = 'agy-run-transcript';
const PANE_TITLE = 'AGY run';
const PANE_TRANSCRIPT_LINES = 12;
// Steps kept per run for the drill-down; the overview shows the last
// PANE_TRANSCRIPT_LINES of them.
const RUN_TRANSCRIPT_LINES = 40;
const PANE_RUN_LIMIT = 3;
const PANE_LINE_CHARS = 140;
const PANE_MIN_LINE_CHARS = 20;
// Below this body width the pane stacks its buttons instead of laying them in a row.
const PANE_NARROW_COLUMNS = 60;
const KILL_TIMEOUT_MS = 5000;

const MAX_TRACKED_RUNS = 50;
// A delegation can stream for hours; the module keeps only a bounded tail so a
// runaway child cannot exhaust the session's memory.
const MAX_STREAM_TEXT_CHARS = 4 * 1024 * 1024;
const MAX_PROGRESS_LINE_CHARS = 64 * 1024;

function nativeTurnLimit(options) {
  const raw = options?.native_turn_limit;
  if (raw === undefined || raw === null || raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (n === 0) return null;
  if (!Number.isInteger(n) || n < 0 || n > 10000) {
    throw new Error('Invalid native_turn_limit: expected an integer from 0 to 10000 (0 disables the local cap)');
  }
  return n;
}

async function reserveNativeTurn($, options, agentId, turnId) {
  const limit = nativeTurnLimit(options);
  if (limit === null) return { allowed: true, limit: null, used: null, duplicate: false };
  const key = `${String(agentId)}\0${String(turnId)}`;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const { value, version } = await $.state.get(NATIVE_BUDGET_STATE);
    const current = value && typeof value === 'object' ? value : {};
    const keys = Array.isArray(current.keys) ? current.keys.filter((v) => typeof v === 'string') : [];
    if (keys.includes(key)) {
      return { allowed: true, limit, used: Math.min(keys.length, limit), duplicate: true };
    }
    const used = keys.length;
    if (used >= limit) return { allowed: false, limit, used, duplicate: false };
    const next = { limit, keys: [...keys, key] };
    const result = await $.state.set(NATIVE_BUDGET_STATE, next, { ifVersion: version });
    if (result?.isSet) return { allowed: true, limit, used: used + 1, duplicate: false };
  }
  // Contention must fail closed; do not launch a provider turn without a
  // reservation that can be accounted for locally.
  const { value } = await $.state.get(NATIVE_BUDGET_STATE);
  const keys = Array.isArray(value?.keys) ? value.keys : [];
  return { allowed: false, limit, used: keys.length, duplicate: false, contention: true };
}

const ROLE_BY_SUBAGENT = {
  'agy:general': 'general',
  'agy:worker': 'worker',
  'agy:reviewer': 'reviewer',
  'agy:researcher': 'researcher',
};

const AGY_SUBAGENT_TYPES = ['agy:general', 'agy:worker', 'agy:reviewer', 'agy:researcher'];

function isAutoRole(role) {
  return role === 'general' || role === 'worker';
}

const MODEL_HINT = 'If the request names an AGY model, start the Agent task prompt with "AGY model: <name>" on its own line, followed by the task. To run the task on another coding CLI, add a line "AGY provider: <codex|gemini|copilot|opencode>" in the same place. To continue an earlier AGY conversation, add a line "AGY resume: <conversation id>" there.';

// Provider CLIs the wrapper can drive; "agy" is the default.
const PROVIDER_IDS = ['agy', 'codex', 'gemini', 'copilot', 'opencode'];

// Leading "AGY model:", "AGY provider:" and "AGY resume:" lines, in any order.
const TASK_HEADER_RE = /^(?:[ \t]*\r?\n)*[ \t]*AGY (model|provider|resume):[ \t]*([^\r\n]+)(?:\r?\n|$)/i;

function parseTaskHeaders(task) {
  let rest = String(task ?? '');
  const found = { model: null, provider: null, resume: null };
  for (let i = 0; i < 3; i += 1) {
    const m = TASK_HEADER_RE.exec(rest);
    if (!m) break;
    const key = m[1].toLowerCase();
    if (found[key] !== null) break;
    const value = m[2].trim();
    found[key] = key === 'provider' ? value.toLowerCase() : value;
    rest = rest.slice(m[0].length);
  }
  return { model: found.model, provider: found.provider, resume: found.resume, rest };
}

function normalizeProvider(value) {
  const id = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return id && PROVIDER_IDS.includes(id) ? id : 'agy';
}

function runTitle(run) {
  const role = run.role || 'worker';
  return run.provider && run.provider !== 'agy' ? `AGY ${role} via ${run.provider}` : `AGY ${role}`;
}

// Steps whose next(e) already ran, so a later hook error must not run it twice.
const NEXTED_STEP_EVENTS = new WeakSet();

// A host may request another step after handback. Replay the answer without
// dispatching another AGY turn.
const FIRST_STEP_ANSWERS = new Map();

const AGY_COMMAND_NAMES = [
  'agy-doctor',
  'agy-models',
  'agy-quota',
  'agy-runs',
  'agy-agents',
  'agy-conversations',
  'agy-status',
  'agy-pane',
  'agy-stats',
];

const COMMAND_TO_SUBCOMMAND = {
  'agy-doctor': 'doctor',
  'agy-models': 'models',
  'agy-quota': 'quota',
  'agy-runs': 'runs',
  'agy-stats': 'stats',
  'agy-agents': 'agents',
  'agy-conversations': 'conversations',
};

const COMMAND_HELP = {
  'agy-doctor': 'Usage: /agy-doctor [--support] [--provider <id>] - run diagnostics or generate shareable support JSON; --provider checks codex, gemini, copilot or opencode.',
  'agy-models': 'Usage: /agy-models [--refresh] [--provider <id>] - list available AGY models, or the models of codex or opencode.',
  'agy-quota': 'Usage: /agy-quota - check AGY /usage, /credits, and /quota without spending quota.',
  'agy-runs': 'Usage: /agy-runs [--limit N] [--cwd <dir>] [--status <STATE>] - list the AGY run journal.',
  'agy-agents': 'Usage: /agy-agents - list native AGY agents.',
  'agy-conversations': 'Usage: /agy-conversations <list|compact|clean> [args] - manage AGY conversations.',
  'agy-status': 'Usage: /agy-status [cleanup] - show tracked Mod runs; cleanup aborts active runs.',
  'agy-pane': 'Usage: /agy-pane [off] - open the live AGY run pane; off closes it and keeps it closed for later runs in this session.',
  'agy-stats': 'Usage: /agy-stats [--since <7d|24h|...>] [--cwd <dir>] [--failures N] [--json] - summarize the AGY run journal: outcomes, durations, tokens, policy denials and recent failures.',
};

const OWNER_ORIGINS = new Set(['composer', 'bridge', 'sdk']);

// AGY's bypass flags and those of the other provider CLIs. The wrapper sets
// every safety flag itself; none of these is forwarded from a slash command.
// The Mod cannot import scripts/lib/providers/forbidden-flags.mjs, so this
// mirrors every long flag listed there.
const FORBIDDEN_ARG_FLAGS = new Set([
  '--dangerously-skip-permissions',
  '--yolo',
  '--settings',
  '--mode',
  '--dangerously-bypass-approvals-and-sandbox',
  '--full-auto',
  '--sandbox',
  '--ask-for-approval',
  '--config',
  '--profile',
  '--approval-mode',
  '--allowed-tools',
  '--policy',
  '--admin-policy',
  '--allow-all-tools',
  '--allow-all-paths',
  '--allow-all-urls',
  '--allow-all',
  '--allow-tool',
  '--available-tools',
  '--autopilot',
  '--auto',
  '--enable', '--disable', '--ignore-rules', '--oss', '--local-provider',
  '--remote', '--remote-auth-token-env', '--approve-for-me', '--dangerously-bypass-hook-trust',
  '--trust', '--worktree', '--cyber-access-program',
  '--allowed-mcp-server-names', '--extensions', '--raw-output', '--accept-raw-output-risk',
  '--include-directories',
  '--excluded-tools', '--assisted-approval', '--experimental', '--allow-all-mcp-server-instructions',
  '--enable-all-github-mcp-tools', '--add-github-mcp-toolset', '--add-github-mcp-tool',
  '--additional-mcp-config', '--enable-mcp-server', '--mcp-github-auth', '--plugin-dir',
  '--connect', '--share', '--share-gist',
  '--server',
]);

function joinPath(base, rel) {
  const b = String(base ?? '').replace(/[\\/]+$/, '');
  const r = String(rel ?? '').replace(/^[\\/]+/, '');
  const sep = b.includes('\\') && !b.includes('/') ? '\\' : '/';
  const normalizedRel = sep === '\\' ? r.replace(/\//g, '\\') : r.replace(/\\/g, '/');
  return b ? `${b}${sep}${normalizedRel}` : normalizedRel;
}

function sanitizeId(raw) {
  const cleaned = String(raw ?? 'id').replace(/[^A-Za-z0-9_-]/g, '_');
  return cleaned.slice(0, 48) || 'id';
}

function splitSimpleArgs(rawArgs) {
  const text = String(rawArgs ?? '').trim();
  if (!text) return [];
  const tokens = [];
  let current = '';
  /** @type {string | null} */
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function modelNamesEffort(model) {
  const value = String(model || '').trim().toLowerCase();
  if (!value) return false;
  return /(?:^|[-\s])(?:low|medium|high|xhigh|max)$/.test(value) || /\((?:low|medium|high|xhigh|max)\)$/.test(value);
}

// The configured default model belongs to AGY; another provider runs its own
// default unless the task names a model.
function runOptionsFor(pluginOptions, provider, requestedModel) {
  const base = { ...pluginOptions, provider };
  if (provider !== 'agy') return { ...base, default_model: requestedModel || '' };
  return requestedModel ? { ...base, default_model: requestedModel } : base;
}

function buildRunArgv(scriptPath, activeCwd, cancelPath, role, conversationId, options, answerDir = '') {
  const argv = [
    'node',
    scriptPath,
    'run',
    '--stdin',
    '--stream-progress',
    '--cancel-file',
    cancelPath,
  ];

  if (typeof activeCwd === 'string' && activeCwd.trim()) {
    argv.push('--cwd', activeCwd.trim());
  }

  if (role === 'reviewer') {
    argv.push('--read-only');
  } else if (role === 'researcher') {
    argv.push('--read-only', '--allow-url');
  }

  if (typeof conversationId === 'string' && conversationId.trim()) {
    argv.push('--resume', conversationId.trim());
  }

  const opts = options && typeof options === 'object' ? options : {};
  // Model, effort, agent, transport, answer files and the Auto route are AGY
  // settings; another provider gets only its requested model.
  const provider = normalizeProvider(opts.provider);
  const agy = provider === 'agy';
  if (!agy) {
    argv.push('--provider', provider);
  }
  // Containment wraps every provider's CLI; the wrapper refuses the run when
  // the host cannot provide it rather than running uncontained.
  if (opts.containment === 'bwrap') {
    argv.push('--contain', 'bwrap');
  }
  // Budgets: 0 or empty means none, and the wrapper refuses a budget it
  // cannot enforce for the chosen provider or transport.
  for (const [key, flag] of [['max_tokens', '--max-tokens'], ['max_cost', '--max-cost'], ['min_quota', '--min-quota']]) {
    const value = String(opts[key] ?? '').trim();
    if (value && Number(value) > 0) argv.push(flag, value);
  }

  const model = typeof opts.default_model === 'string' ? opts.default_model.trim() : '';
  if (model) {
    argv.push('--model', model);
  }
  const effort = agy && typeof opts.default_effort === 'string' ? opts.default_effort.trim() : '';
  if (effort && !modelNamesEffort(model)) {
    argv.push('--effort', effort);
  }
  // ACP cannot apply AGY's --settings policy, so read-only roles and any synced
  // permission policy pin stream-json, even when ACP is configured through
  // userConfig or CLAUDE_PLUGIN_OPTION_* (which the Mod cannot see here).
  // Client enforcement applies the Claude rules itself over ACP; the wrapper
  // picks the transport, and permission sync does not apply.
  const clientEnforced = isAutoRole(role) && opts.enforcement === 'client';
  const wantsSync = !clientEnforced && (opts.sync_claude_permissions === 'deny-ask' || opts.sync_claude_permissions === 'all');
  if (!isAutoRole(role)) {
    argv.push('--transport', 'stream-json');
  } else if (clientEnforced) {
    argv.push('--enforce', 'client');
  } else if (agy && opts.default_transport === 'acp') {
    argv.push('--transport', wantsSync ? 'stream-json' : 'acp');
  }
  if (agy && isAutoRole(role) && answerDir) {
    argv.push('--answer-dir', answerDir);
  }
  const answerTimeout = String(opts.permission_answer_timeout ?? '').trim();
  if (clientEnforced && answerTimeout && answerTimeout !== '120') {
    argv.push('--answer-timeout', answerTimeout);
  }
  if (agy && isAutoRole(role) && !clientEnforced && opts.auto_route === 'settings') {
    argv.push('--auto-route', 'settings');
  }
  if (agy && typeof opts.default_agent === 'string' && opts.default_agent.trim()) {
    argv.push('--agent', opts.default_agent.trim());
  }
  if (wantsSync) {
    argv.push('--sync-claude-permissions', opts.sync_claude_permissions);
  }
  if (typeof opts.timeout === 'string' && opts.timeout.trim()) {
    argv.push('--timeout', opts.timeout.trim());
  }
  if (
    (typeof opts.stall_timeout === 'string' && opts.stall_timeout.trim())
    || (typeof opts.stall_timeout === 'number' && Number.isFinite(opts.stall_timeout))
  ) {
    const stallStr = String(opts.stall_timeout).trim();
    if (stallStr && stallStr !== '900') {
      argv.push('--stall-timeout', stallStr);
    }
  }
  if (
    (typeof opts.digest_warn_chars === 'string' && opts.digest_warn_chars.trim())
    || (typeof opts.digest_warn_chars === 'number' && Number.isFinite(opts.digest_warn_chars))
  ) {
    const digestStr = String(opts.digest_warn_chars).trim();
    if (digestStr && digestStr !== '12000') {
      argv.push('--digest-warn-chars', digestStr);
    }
  }
  if (opts.default_redact === true) {
    argv.push('--redact');
  }
  if (opts.default_journal === false) {
    argv.push('--no-journal');
  }

  return argv;
}

function pathBasename(p) {
  const cleaned = String(p ?? '').trim().replace(/[\\/]+$/, '');
  if (!cleaned) return '';
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

function formatShortTimestamp(isoOrMs) {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(String(isoOrMs ?? ''));
  if (!Number.isFinite(ms)) return '';
  const iso = new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
  const diffSec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  let age;
  if (diffSec < 60) age = `${diffSec}s ago`;
  else if (diffSec < 3600) age = `${Math.round(diffSec / 60)}m ago`;
  else if (diffSec < 86400) age = `${Math.round(diffSec / 3600)}h ago`;
  else age = `${Math.round(diffSec / 86400)}d ago`;
  return `${iso} (${age})`;
}

function collectActiveNonDefaultOptions(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const active = [];
  if (typeof opts.default_model === 'string' && opts.default_model.trim()) {
    active.push(`default_model=${opts.default_model.trim()}`);
  }
  if (typeof opts.default_effort === 'string' && opts.default_effort.trim()) {
    active.push(`default_effort=${opts.default_effort.trim()}`);
  }
  if (opts.default_transport === 'acp') {
    active.push('default_transport=acp');
  }
  if (typeof opts.timeout === 'string' && opts.timeout.trim()) {
    active.push(`timeout=${opts.timeout.trim()}`);
  }
  if (
    (typeof opts.stall_timeout === 'string' && opts.stall_timeout.trim())
    || (typeof opts.stall_timeout === 'number' && Number.isFinite(opts.stall_timeout))
  ) {
    const stallStr = String(opts.stall_timeout).trim();
    if (stallStr && stallStr !== '900') {
      active.push(`stall_timeout=${stallStr}`);
    }
  }
  if (
    (typeof opts.digest_warn_chars === 'string' && opts.digest_warn_chars.trim())
    || (typeof opts.digest_warn_chars === 'number' && Number.isFinite(opts.digest_warn_chars))
  ) {
    const digestStr = String(opts.digest_warn_chars).trim();
    if (digestStr && digestStr !== '12000') {
      active.push(`digest_warn_chars=${digestStr}`);
    }
  }
  if (opts.default_redact === true) {
    active.push('default_redact=true');
  }
  if (opts.default_journal === false) {
    active.push('default_journal=false');
  }
  if (typeof opts.default_agent === 'string' && opts.default_agent.trim()) {
    active.push(`default_agent=${opts.default_agent.trim()}`);
  }
  if (opts.sync_claude_permissions === 'deny-ask' || opts.sync_claude_permissions === 'all') {
    active.push(`sync_claude_permissions=${opts.sync_claude_permissions}`);
  }
  for (const key of ['enforcement', 'auto_route', 'containment', 'default_provider']) {
    const value = typeof opts[key] === 'string' ? opts[key].trim() : '';
    if (value && !['agy', 'flag', 'off'].includes(value)) active.push(`${key}=${value}`);
  }
  for (const key of ['max_tokens', 'max_cost', 'min_quota']) {
    const value = String(opts[key] ?? '').trim();
    if (value && Number(value) > 0) active.push(`${key}=${value}`);
  }
  return active;
}

function stripProgressLines(rawStderr) {
  return String(rawStderr ?? '')
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('AGY_PROGRESS:'))
    .join('\n')
    .trim();
}

function formatEnvelopeAnswer(envelope, rawStdout, rawStderr, procExitCode = null, procSignal = null) {
  if (!envelope || typeof envelope !== 'object') {
    const cleanOut = String(rawStdout ?? '').trim();
    const cleanErr = stripProgressLines(rawStderr);
    const fallback = cleanOut || cleanErr;
    if (fallback) return fallback;
    if (procSignal) return `AGY delegation terminated by signal ${procSignal} without a JSON envelope.`;
    if (Number.isInteger(procExitCode)) return `AGY delegation failed (exit ${procExitCode}) without a JSON envelope.`;
    return 'AGY delegation failed without a JSON envelope.';
  }

  const parts = [];
  if (typeof envelope.response === 'string' && envelope.response.trim()) {
    parts.push(envelope.response.trim());
  } else if (envelope.structured_output != null) {
    parts.push(JSON.stringify(envelope.structured_output, null, 2));
  }

  if (!envelope.ok) {
    const codeLabel = envelope.exit_code ?? procExitCode ?? 'unknown';
    const header = `AGY ${envelope.status || 'ERROR'} (exit ${codeLabel})`;
    const errDetail = envelope.error ? `: ${envelope.error}` : '';
    parts.push(`${header}${errDetail}`);
  }

  if (Array.isArray(envelope.available_models) && envelope.available_models.length > 0) {
    parts.push(`Available models: ${envelope.available_models.join(', ')}`);
  }

  if (Array.isArray(envelope.denied_actions) && envelope.denied_actions.length > 0) {
    parts.push(`Denied actions: ${envelope.denied_actions.join(', ')}`);
  }

  const cf = envelope.changed_files;
  if (cf && (cf.is_git_repo || cf.isolated)) {
    const changes = [];
    const fileLines = [];
    if (Array.isArray(cf.added) && cf.added.length > 0) {
      changes.push(`+${cf.added.length} added`);
      for (const p of cf.added) fileLines.push(`+ ${p}`);
    }
    if (Array.isArray(cf.modified) && cf.modified.length > 0) {
      changes.push(`~${cf.modified.length} modified`);
      for (const p of cf.modified) fileLines.push(`~ ${p}`);
    }
    if (Array.isArray(cf.deleted) && cf.deleted.length > 0) {
      changes.push(`-${cf.deleted.length} deleted`);
      for (const p of cf.deleted) fileLines.push(`- ${p}`);
    }
    if (changes.length > 0) {
      const shown = fileLines.slice(0, 10);
      if (fileLines.length > 10) {
        shown.push(`...and ${fileLines.length - 10} more`);
      }
      parts.push(`[AGY changed_files: ${changes.join(', ')}]\n${shown.join('\n')}`);
    }
    if (cf.unexpected_in_readonly) {
      parts.push('WARNING: unexpected workspace changes detected during read-only AGY run.');
    }
  }

  if (typeof envelope.model === 'string' && envelope.model.trim()) {
    parts.push(`[AGY model: ${envelope.model.trim()}]`);
  }

  if (typeof envelope.conversation_id === 'string' && envelope.conversation_id.trim()) {
    parts.push(`[AGY conversation_id: ${envelope.conversation_id.trim()}]`);
  }

  if (Array.isArray(envelope.warnings) && envelope.warnings.length > 0) {
    parts.push(`Warnings:\n- ${envelope.warnings.join('\n- ')}`);
  }

  return parts.join('\n\n') || 'AGY delegation completed with no output.';
}

function formatQuotaBucket(item) {
  if (!item || typeof item !== 'object') return String(item);
  const name = item.model || item.modelGroup || item.model_group || item.name || item.label || item.window || item.id || 'bucket';
  const remFrac = item.remainingFraction ?? item.remaining_fraction;
  const remPct = item.remainingPct ?? item.remaining_pct ?? item.remainingPercent ?? item.remaining_percent;
  const reset = item.resetTime ?? item.reset_at ?? item.resetAt ?? item.reset_time;
  const bits = [];
  if (typeof remPct === 'number') {
    bits.push(`${remPct}% remaining`);
  } else if (typeof remFrac === 'number') {
    bits.push(`${Math.round(remFrac * 100)}% remaining`);
  }
  if (reset) bits.push(`reset ${reset}`);
  const skipped = new Set([
    'model', 'modelGroup', 'model_group', 'name', 'label', 'window', 'id',
    'remainingFraction', 'remaining_fraction', 'remainingPct', 'remaining_pct',
    'remainingPercent', 'remaining_percent', 'resetTime', 'reset_at', 'resetAt', 'reset_time',
  ]);
  for (const [k, v] of Object.entries(item)) {
    if (skipped.has(k) || v === undefined || v === null || v === '') continue;
    bits.push(`${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
  }
  return bits.length > 0 ? `${name}: ${bits.join(', ')}` : String(name);
}

function collectNestedQuotaBuckets(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 4) return { buckets: [], scalars: [] };
  const buckets = [];
  const scalars = [];
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'command' && typeof v === 'string') continue;
    if (v === null || v === undefined || v === '') continue;
    if (Array.isArray(v)) {
      for (const item of v) buckets.push(formatQuotaBucket(item));
    } else if (typeof v === 'object') {
      const sub = collectNestedQuotaBuckets(v, depth + 1);
      buckets.push(...sub.buckets);
      for (const s of sub.scalars) scalars.push(depth === 0 ? s : `${k}.${s}`);
    } else {
      scalars.push(`${k}=${v}`);
    }
  }
  return { buckets, scalars };
}

function formatQuotaProbeLines(label, probe) {
  if (!probe || typeof probe !== 'object') return [];
  const val = probe.parsed;
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    const { buckets, scalars } = collectNestedQuotaBuckets(val);
    const statusSuffix = probe.ok === false && probe.error ? ` [error: ${probe.error}]` : '';
    const summaryText = scalars.length > 0 ? scalars.join(', ') : (buckets.length > 0 ? `${buckets.length} bucket(s)` : 'ok');
    const out = [`- ${label}: ${summaryText}${statusSuffix}`];
    for (const b of buckets) out.push(`  - ${b}`);
    return out;
  }
  if (Array.isArray(val)) {
    const out = [`- ${label}: ${val.length} entry(s)`];
    for (const item of val) out.push(`  - ${formatQuotaBucket(item)}`);
    return out;
  }
  if (typeof probe.raw === 'string' && probe.raw.trim()) {
    return [`- ${label}: ${probe.raw.trim()}`];
  }
  if (probe.ok === false && probe.error) {
    return [`- ${label}: failed (${probe.error})`];
  }
  return [];
}

function formatCommandOutput(subcmd, stdout, stderr, exitCode, wantsJson = false) {
  const trimmed = String(stdout ?? '').trim();
  /** @type {any} */
  let parsed = null;
  if (trimmed) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {}
  }

  if (!parsed || typeof parsed !== 'object') {
    const fallback = trimmed || String(stderr ?? '').trim();
    return fallback || `agy ${subcmd} exited with code ${exitCode}`;
  }

  if (subcmd === 'stats' && parsed.ok) {
    return wantsJson ? JSON.stringify(parsed, null, 2) : formatStatsReport(parsed);
  }

  if (subcmd === 'models' && parsed.ok && Array.isArray(parsed.models)) {
    const lines = parsed.models.map((m) => (m.slug ? `- ${m.slug} (${m.name})` : `- ${m.name}`));
    const cachedNote = parsed.cached ? ' (cached - run /agy-models --refresh to update)' : '';
    const head = `AGY models (${parsed.models.length}):${cachedNote}`;
    return lines.length > 0 ? `${head}\n${lines.join('\n')}` : `${head} (none)`;
  }

  if (subcmd === 'agents' && parsed.ok && Array.isArray(parsed.agents)) {
    const lines = parsed.agents.map((a) => (a.description ? `- ${a.name}: ${a.description}` : `- ${a.name}`));
    const head = `AGY native agents (${parsed.agents.length}):`;
    return lines.length > 0 ? `${head}\n${lines.join('\n')}` : `${head} (none)`;
  }

  if (subcmd === 'runs' && parsed.ok && Array.isArray(parsed.runs)) {
    if (parsed.runs.length === 0) return 'AGY runs: no journal entries found.';
    const lines = parsed.runs.map((r) => {
      const id = r.conversation_id || r.run_id || 'unknown';
      const st = r.status || 'UNKNOWN';
      const meta = [r.mode || 'auto', r.model || 'default'];
      if (Number.isFinite(r.duration_ms)) meta.push(`${(r.duration_ms / 1000).toFixed(1)}s`);
      if (Number.isInteger(r.exit_code)) meta.push(`exit ${r.exit_code}`);
      const cwdBase = r.cwd ? pathBasename(r.cwd) : '';
      if (cwdBase) meta.push(cwdBase);
      const ts = formatShortTimestamp(r.updated_at || r.started_at);
      if (ts) meta.push(ts);
      const resumeHint = r.conversation_id ? ` --resume ${r.conversation_id}` : '';
      let errSuffix = '';
      if (typeof r.error === 'string' && r.error.trim()) {
        const cleanErr = r.error.trim();
        const shortErr = cleanErr.length > 120 ? `${cleanErr.slice(0, 117)}...` : cleanErr;
        errSuffix = ` - error: ${shortErr}`;
      }
      return `- ${id} [${st}] (${meta.join(', ')})${resumeHint}${errSuffix}`;
    });
    return `AGY recent runs (${parsed.runs.length}):\n${lines.join('\n')}`;
  }

  if (subcmd === 'conversations') {
    if (parsed.ok) {
      const body = String(parsed.stdout ?? '').trim();
      return body || `AGY conversations ${parsed.action || ''}: completed.`.trim();
    }
    return `AGY conversations ${parsed.action || ''} failed (${parsed.status || exitCode}): ${parsed.error || parsed.stderr || 'unknown error'}`;
  }

  if (subcmd === 'doctor' && parsed.support_report === true) return JSON.stringify(parsed, null, 2);

  if (subcmd === 'doctor') {
    const platformParts = [parsed.platform || 'unknown'];
    if (parsed.os_release) platformParts.push(parsed.os_release);
    if (parsed.is_wsl) platformParts.push(`WSL${parsed.wsl_version || ''}`);
    const versionParts = [];
    if (parsed.plugin_version) versionParts.push(`plugin ${parsed.plugin_version}`);
    if (parsed.node_version) versionParts.push(`Node ${parsed.node_version}`);
    if (parsed.version) versionParts.push(parsed.version);
    const activeCfg = collectActiveNonDefaultOptions(parsed.plugin_config?.resolved);

    const lines = [
      `AGY doctor: ${parsed.ok ? 'OK' : parsed.status || 'FAILED'} (exit ${parsed.exit_code})`,
      `Platform: ${platformParts.join(' | ')}`,
      versionParts.length > 0 ? `Versions: ${versionParts.join(' | ')}` : null,
      parsed.binary ? `Binary: ${parsed.binary}` : null,
      parsed.auto_support ? `Auto mode: ${parsed.auto_support.supported ? 'supported' : `unavailable (${parsed.auto_support.reason || 'unsupported'})`}` : null,
      parsed.auto_support?.note ? `Auto mode note: ${parsed.auto_support.note}` : null,
      parsed.help_flags
        ? `Help flags: ${parsed.help_flags.ok ? 'OK' : `missing [${(parsed.help_flags.missing || []).join(', ')}]${parsed.help_flags.error ? ` (${parsed.help_flags.error})` : ''}`}`
        : null,
      parsed.config_check
        ? `Config check: ${parsed.config_check.ok ? `OK (auto_available=${parsed.config_check.auto_available ?? 'unknown'}${parsed.config_check.agent_mode ? `, mode=${parsed.config_check.agent_mode}` : ''})` : `FAILED (${parsed.config_check.error || 'error'})`}`
        : null,
      parsed.git_check
        ? `Git check: ${parsed.git_check.ok ? `OK${parsed.git_check.version ? ` (${parsed.git_check.version})` : ''}` : `unavailable (${parsed.git_check.error || 'not found'})`}`
        : null,
      parsed.models_check ? `Models check: ${parsed.models_check.ok ? `${parsed.models_check.count} model(s)` : parsed.models_check.error}` : null,
      activeCfg.length > 0 ? `Plugin config: ${activeCfg.join(', ')}` : null,
      parsed.error ? `Error: ${parsed.error}` : null,
    ].filter(Boolean);
    if (Array.isArray(parsed.warnings) && parsed.warnings.length > 0) {
      lines.push(`Warnings:\n- ${parsed.warnings.join('\n- ')}`);
    }
    return lines.join('\n');
  }

  if (subcmd === 'quota') {
    const header = parsed.ok
      ? 'AGY quota: OK'
      : `AGY quota: ${parsed.status || 'FAILED'} (exit ${parsed.exit_code ?? exitCode})${parsed.error ? ` - ${parsed.error}` : ''}`;
    const lines = [
      header,
      ...formatQuotaProbeLines('usage', parsed.usage),
      ...formatQuotaProbeLines('credits', parsed.credits),
      ...formatQuotaProbeLines('quota', parsed.quota),
    ];
    if (Array.isArray(parsed.warnings) && parsed.warnings.length > 0) {
      lines.push(`Warnings:\n- ${parsed.warnings.join('\n- ')}`);
    }
    return lines.join('\n');
  }

  if (parsed.ok === false) {
    return `AGY ${subcmd} failed (${parsed.status || exitCode}): ${parsed.error || parsed.stderr || 'unknown error'}`;
  }
  return JSON.stringify(parsed, null, 2);
}

// Characters that render as nothing or as blank space without being
// whitespace: control and format characters (bidirectional marks, zero-width
// characters, the Arabic letter mark U+061C, tag characters U+E0000-E007F),
// line and paragraph separators, variation selectors, combining marks that
// show nothing, and the Hangul and Braille blanks. Characters above U+FFFF
// are matched as surrogate pairs.
const HIDDEN_CHAR_RE = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb]|\udb40[\udc00-\udc7f\udd00-\uddef]|\ud804[\udcbd\udccd]|\ud80d[\udc30-\udc3f]|\ud82f[\udca0-\udca3]|\ud834[\udd73-\udd7a]/g;
// Runs of more than three blanks are shown as a count, so a long run cannot
// push the rest of a command out of view.
const BLANK_RUN_RE = /[ \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]{4,}/g;

// Invisible characters become visible escapes and long blank runs a marked
// count, so a request cannot forge lines or hide text in the approval
// question.
function visibleText(text) {
  return String(text)
    .replace(/\r\n|\r|\n/g, ' \u23CE ')
    .replace(HIDDEN_CHAR_RE, (c) => {
      const cp = c.codePointAt(0) ?? 0;
      return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, '0')}`;
    })
    .replace(BLANK_RUN_RE, (run) => ` [${run.length} blanks] `);
}

function approvalTarget(approval) {
  const paths = Array.isArray(approval.paths) ? approval.paths.filter((p) => typeof p === 'string') : [];
  let target = approval.command || approval.url || '';
  if (!target && paths.length > 0) {
    const more = Number.isFinite(approval.path_count) && approval.path_count > paths.length ? ` and ${approval.path_count - paths.length} more` : '';
    target = `${paths.join(', ')}${more}`;
  }
  if (!target) target = approval.path || '';
  const tool = visibleText(approval.tool || 'tool');
  return target ? `${tool}: ${visibleText(target)}` : tool;
}

function buildToolUseBadge(run) {
  const parts = [runTitle(run)];
  if (run.mode) parts.push(run.mode);
  if (run.model) parts.push(run.model);
  if (Number.isFinite(run.steps) && run.steps > 0) parts.push(`${run.steps} step${run.steps === 1 ? '' : 's'}`);
  if (run.pendingApproval) {
    parts.push(`awaiting approval (${approvalTarget(run.pendingApproval)})`);
  } else if (run.activeTool) {
    parts.push(`running ${run.activeTool}`);
  } else if (run.status) {
    parts.push(run.status);
  }
  return parts.join(' | ');
}

function buildSpinnerMessage(run) {
  const title = runTitle(run);
  if (run.pendingApproval) {
    return `${title}: awaiting approval for ${approvalTarget(run.pendingApproval)}`;
  }
  if (run.activeTool) {
    const stepSuffix = Number.isFinite(run.steps) && run.steps > 0 ? ` (step ${run.steps})` : '';
    return `${title}: ${run.activeTool}${stepSuffix}`;
  }
  if (run.subagentActive > 0) {
    return `${title}: ${run.subagentActive}/${run.subagentCount} subagent(s)`;
  }
  if (run.model) {
    return `${title} [${run.model}]`;
  }
  return `${title}: working`;
}

function buildToolResultFooter(run) {
  const parts = [runTitle(run)];
  if (run.status === 'error') {
    parts.push(Number.isInteger(run.exitCode) ? `FAILED (exit ${run.exitCode})` : 'FAILED');
  } else if (run.status === 'aborted') {
    parts.push('ABORTED');
  } else if (run.status === 'orphaned') {
    parts.push('ORPHANED (child may still be running)');
  }
  if (run.mode) parts.push(run.mode);
  if (run.model) parts.push(run.model);
  if (run.transport) parts.push(run.transport);
  if (Number.isFinite(run.steps)) parts.push(`${run.steps} step${run.steps === 1 ? '' : 's'}`);
  if (Number.isFinite(run.durationMs) && run.durationMs > 0) {
    const secs = (run.durationMs / 1000).toFixed(1);
    parts.push(`${secs}s`);
  }
  if (run.conversationId) parts.push(`conv ${run.conversationId}`);
  return parts.join(' | ');
}

function pruneCompletedRuns(runs, maxEntries = MAX_TRACKED_RUNS) {
  const keys = Object.keys(runs);
  if (keys.length <= maxEntries) return runs;
  const completed = [];
  for (const key of keys) {
    const entry = runs[key];
    if (!entry || (entry.status !== 'running' && entry.status !== 'starting')) {
      completed.push({ key, ts: Number.isFinite(entry?.updatedAt) ? entry.updatedAt : 0 });
    }
  }
  const excess = keys.length - maxEntries;
  if (excess <= 0 || completed.length === 0) return runs;
  completed.sort((a, b) => a.ts - b.ts);
  const toDrop = new Set(completed.slice(0, excess).map((c) => c.key));
  const pruned = {};
  for (const key of keys) {
    if (!toDrop.has(key)) pruned[key] = runs[key];
  }
  return pruned;
}

async function readRuns($) {
  const { value } = await $.state.get(RUNS_STATE);
  return value && typeof value === 'object' ? value : {};
}

async function updateRuns($, mutator) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const { value, version } = await $.state.get(RUNS_STATE);
    const current = value && typeof value === 'object' ? value : {};
    const nextValue = pruneCompletedRuns(mutator(current));
    const { isSet } = await $.state.set(RUNS_STATE, nextValue, { ifVersion: version });
    if (isSet) return nextValue;
  }
  const { value } = await $.state.get(RUNS_STATE);
  const current = value && typeof value === 'object' ? value : {};
  const fallback = pruneCompletedRuns(mutator(current));
  await $.state.set(RUNS_STATE, fallback);
  return fallback;
}

async function getRunByAgentId($, agentId) {
  if (!agentId) return null;
  const runs = await readRuns($);
  return runs[agentId] || null;
}

async function getRunByToolUseId($, toolUseId) {
  if (!toolUseId) return null;
  const runs = await readRuns($);
  for (const key of Object.keys(runs)) {
    const entry = runs[key];
    if (entry && entry.toolUseId === toolUseId) return entry;
  }
  return null;
}

async function resolveTempDir($) {
  try {
    const winTemp = await $.env.get('TEMP');
    if (typeof winTemp === 'string' && winTemp.trim()) return winTemp.trim();
  } catch {}
  try {
    const posixTmpDir = await $.env.get('TMPDIR');
    if (typeof posixTmpDir === 'string' && posixTmpDir.trim()) return posixTmpDir.trim();
  } catch {}
  try {
    const fallbackTmp = await $.env.get('TMP');
    if (typeof fallbackTmp === 'string' && fallbackTmp.trim()) return fallbackTmp.trim();
  } catch {}
  try {
    const localAppData = await $.env.get('LOCALAPPDATA');
    if (typeof localAppData === 'string' && localAppData.trim()) {
      return joinPath(localAppData.trim(), 'Temp');
    }
  } catch {}
  const root = String($.plugin.root ?? '');
  if (/^[A-Za-z]:[\\/]/.test(root)) {
    return `${root.slice(0, 2)}\\Windows\\Temp`;
  }
  return '/tmp';
}

async function probeProcessSupport($) {
  try {
    const res = await $.process.run(['node', '-v'], { timeoutMs: 3000 });
    return Boolean(res && res.exitCode === 0);
  } catch {
    return false;
  }
}

async function registerAgyCapabilities($) {
  try {
    await $.agent.register({
      name: 'general',
      description: 'Default for open-ended or multi-step work delegated to AGY, Antigravity or Gemini. Use when the user asks for a general-purpose AGY subagent or a task combines investigation, implementation and verification. Runs in Auto mode and may edit the workspace. Use reviewer for read-only work and researcher for web research. ' + MODEL_HINT,
      prompt: 'Execution is delegated directly to Google Antigravity CLI (agy) in native Auto mode.',
      model: 'inherit',
      omitClaudeMd: true,
    });
  } catch {}
  try {
    await $.agent.register({
      name: 'worker',
      description: 'Use for implementation, refactoring or debugging delegated to AGY, Antigravity or Gemini. Runs in native Auto mode and may edit the workspace. ' + MODEL_HINT,
      prompt: 'Execution is delegated directly to Google Antigravity CLI (agy) in native Auto mode.',
      model: 'inherit',
      omitClaudeMd: true,
    });
  } catch {}
  try {
    await $.agent.register({
      name: 'reviewer',
      description: 'Use for an AGY, Antigravity or Gemini second opinion, code review, diff audit or codebase question. For "have Gemini Neon review our work as a subagent", select this read-only reviewer and put "AGY model: neon" on the first line of the task. ' + MODEL_HINT,
      prompt: 'Execution is delegated directly to Google Antigravity CLI (agy) in read-only mode.',
      model: 'inherit',
      omitClaudeMd: true,
    });
  } catch {}
  try {
    await $.agent.register({
      name: 'researcher',
      description: 'Use for web and documentation research delegated to AGY, Antigravity or Gemini. Runs read-only with URL access. ' + MODEL_HINT,
      prompt: 'Execution is delegated directly to Google Antigravity CLI (agy) in read-only URL-enabled mode.',
      model: 'inherit',
      omitClaudeMd: true,
    });
  } catch {}

  try {
    await $.command.register({
      name: 'agy-doctor',
      description: 'Run zero-quota AGY diagnostics and configuration audits',
    });
  } catch {}
  try {
    await $.command.register({
      name: 'agy-models',
      description: 'List available AGY models (24h local cache)',
      argumentHint: '[--refresh]',
    });
  } catch {}
  try {
    await $.command.register({
      name: 'agy-quota',
      description: 'Check AGY /usage, /credits, and /quota (zero-quota)',
    });
  } catch {}
  try {
    await $.command.register({
      name: 'agy-runs',
      description: 'List recent AGY delegation journal entries',
      argumentHint: '[--limit N]',
    });
  } catch {}
  try {
    await $.command.register({
      name: 'agy-agents',
      description: 'List native AGY agents',
    });
  } catch {}
  try {
    await $.command.register({
      name: 'agy-conversations',
      description: 'Manage AGY conversations (list, compact, clean)',
      argumentHint: 'list|compact|clean [args]',
    });
  } catch {}
  try {
    await $.command.register({
      name: 'agy-status',
      description: 'Show tracked Mod runs, including orphaned children',
      argumentHint: '[cleanup]',
    });
  } catch {}
  try {
    await $.command.register({
      name: 'agy-pane',
      description: 'Open or close the live AGY run pane',
      argumentHint: '[off]',
    });
  } catch {}
  try {
    await $.command.register({
      name: 'agy-stats',
      description: 'Summarize the AGY run journal: outcomes, durations, tokens and failures',
      argumentHint: '[--since 7d] [--json]',
    });
  } catch {}
}

// A pane the plugin opens on its own waits undrawn on narrow terminals; one the
// person asks for with /agy-pane is placed at any width. Returns whether the
// pane is open, so a failed open is retried on the next run.
async function ensureRunPane($) {
  if (await isPaneHidden($)) return true;
  let panes = [];
  try {
    panes = await $.ui.panes();
  } catch {}
  if (Array.isArray(panes) && panes.some((pane) => pane && pane.id === PANE_ID)) return true;
  try {
    const opened = await $.ui.open({ id: PANE_ID, title: PANE_TITLE });
    if (opened && opened.isPlaced === false) {
      $.ui.log(`AGY run pane is waiting (${opened.reason || 'not placed'}). Run /agy-pane to show it.`);
    }
    return true;
  } catch (err) {
    $.ui.log(`AGY run pane could not open: ${err?.message || String(err)}`, { to: 'debug' });
    return false;
  }
}

async function isPaneHidden($) {
  try {
    const { value } = await $.state.get(PANE_HIDDEN_STATE);
    return value === true;
  } catch {
    return false;
  }
}

async function setPaneHidden($, hidden) {
  try {
    await $.state.set(PANE_HIDDEN_STATE, hidden);
  } catch {}
}

async function handleAgyPaneCommand($, rawArgs) {
  const action = String(rawArgs || '').trim().toLowerCase();
  if (action === 'off' || action === 'close') {
    await setPaneHidden($, true);
    try {
      await $.ui.close({ id: PANE_ID });
    } catch (err) {
      return { text: `AGY run pane could not close: ${err?.message || String(err)}` };
    }
    return { text: 'AGY run pane closed. Later runs in this session leave it closed; /agy-pane opens it again.' };
  }
  if (action !== '' && action !== 'on' && action !== 'open') {
    return { text: COMMAND_HELP['agy-pane'] };
  }
  await setPaneHidden($, false);
  try {
    const opened = await $.ui.open({ id: PANE_ID, title: PANE_TITLE });
    if (opened && opened.isPlaced === false) {
      return { text: `AGY run pane is open but not drawn: ${opened.reason || 'no surface places it'}.` };
    }
    return { text: 'AGY run pane opened.' };
  } catch (err) {
    return { text: `AGY run pane could not open: ${err?.message || String(err)}` };
  }
}

function isActiveRun(run) {
  return run.status === 'running' || run.status === 'starting';
}

async function readSelectedRunId($) {
  try {
    const { value } = await $.state.get(PANE_SELECTED_STATE);
    return typeof value === 'string' && value ? value : null;
  } catch {
    return null;
  }
}

async function selectPaneRun($, agentId) {
  try {
    await $.state.set(PANE_SELECTED_STATE, agentId);
  } catch {}
}

// The first press asks the wrapper to stop through its cancel file, so the
// run ends as CANCELED with its envelope and journal entry.
async function cancelRunFromPane($, run) {
  if (!isActiveRun(run) || !run.cancelFile) {
    $.ui.toast(`${runTitle(run)} is not running.`);
    return;
  }
  const written = await writeCancelSignal($, run.cancelFile);
  if (!written) {
    $.ui.toast(`${runTitle(run)}: the cancel file could not be written. /agy-status cleanup stops every run.`);
    return;
  }
  const now = Date.now();
  await updateRuns($, (runs) => {
    const cur = runs[run.agentId];
    if (!cur) return runs;
    const transcript = [...(Array.isArray(cur.transcript) ? cur.transcript : []), '[AGY cancel] requested from the pane'];
    return {
      ...runs,
      [run.agentId]: { ...cur, cancelRequestedAt: now, transcript: transcript.slice(-RUN_TRANSCRIPT_LINES), updatedAt: now },
    };
  });
  $.ui.toast(`Cancel requested for ${runTitle(run)}.`);
}

// A second press, for a child that ignores the cancel file: the trusted
// kill-pids helper ends the tree, refusing a PID the OS has since reused.
async function forceStopRunFromPane($, run) {
  if (!isActiveRun(run)) {
    $.ui.toast(`${runTitle(run)} is not running.`);
    return;
  }
  const result = await cleanupAbortedRun($, run, 'aborted');
  $.ui.toast(result.confirmed
    ? `${runTitle(run)} stopped.`
    : `${runTitle(run)}: termination not confirmed; /agy-status cleanup retries it.`);
}

// A pane cannot start a turn with the person's follow-up in it, so resume
// writes the instruction into the prompt box for them to finish; where no
// box takes it, the instruction is copied or shown.
async function resumeRunFromPane($, run, surface) {
  const draft = resumeInstruction(run);
  if (!draft) {
    $.ui.toast(`${runTitle(run)} has no conversation id to resume.`);
    return;
  }
  try {
    const box = await $.prompt.read();
    const hasDraft = Boolean(box && typeof box.text === 'string' && box.text.trim());
    const filled = await $.prompt.fill(hasDraft ? { text: `\n${draft}`, mode: 'append' } : { text: draft, mode: 'replace' });
    if (filled && filled.isFilled) {
      $.ui.toast('Resume instruction is in the prompt: add the follow-up and press Enter.');
      return;
    }
  } catch {}
  try {
    const copied = await $.ui.copy(surface ? { text: draft, surface } : { text: draft });
    if (copied && copied.isCopied) {
      $.ui.toast('Resume instruction copied: paste it into the prompt and add the follow-up.');
      return;
    }
  } catch {}
  $.ui.toast(`To resume: ${draft}`, { timeoutMs: 15000 });
}

const PANE_ACTIONS = new Set(['agy-details', 'agy-cancel', 'agy-stop', 'agy-resume']);

// Returns whether the press was one of the run pane's own buttons.
async function handlePanePress($, e) {
  if (e.plugin && e.plugin !== $.plugin.name) return false;
  const element = String(e.element || '');
  if (element === 'agy-back') {
    await selectPaneRun($, null);
    return true;
  }
  const sep = element.indexOf(':');
  const action = sep === -1 ? '' : element.slice(0, sep);
  const agentId = sep === -1 ? '' : element.slice(sep + 1);
  if (!PANE_ACTIONS.has(action) || !agentId) return false;
  const run = await getRunByAgentId($, agentId);
  if (!run) {
    $.ui.toast('That AGY run is no longer tracked.');
    await selectPaneRun($, null);
    return true;
  }
  if (action === 'agy-details') await selectPaneRun($, agentId);
  else if (action === 'agy-cancel') await cancelRunFromPane($, run);
  else if (action === 'agy-stop') await forceStopRunFromPane($, run);
  else await resumeRunFromPane($, run, e.surface);
  return true;
}

// Active runs first in start order, so concurrent runs keep their places while
// they stream; finished runs follow, most recent first.
function selectPaneRuns(runsMap) {
  const runs = Object.values(runsMap || {}).filter((run) => run && typeof run === 'object');
  const active = runs
    .filter(isActiveRun)
    .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0) || String(a.agentId).localeCompare(String(b.agentId)));
  const finished = runs
    .filter((run) => !isActiveRun(run))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const ordered = [...active, ...finished];
  return { shown: ordered.slice(0, PANE_RUN_LIMIT), hidden: Math.max(0, ordered.length - PANE_RUN_LIMIT) };
}

// How wide pane lines may be and how buttons are laid out, from the body
// width the surface reports; a widget seat gets a glance with no controls.
function paneLayout(props) {
  const columns = Number.isFinite(props?.bodyColumns) && props.bodyColumns > 0 ? props.bodyColumns : null;
  const lineChars = columns === null
    ? PANE_LINE_CHARS
    : Math.max(PANE_MIN_LINE_CHARS, Math.min(PANE_LINE_CHARS, columns - 1));
  return {
    lineChars,
    narrow: columns !== null && columns < PANE_NARROW_COLUMNS,
    glance: props?.placement === 'widget',
  };
}

function paneLine(layout, value) {
  return cleanText(value, layout.lineChars);
}

function runHeaderText(run) {
  const model = run.model ? ` [${run.model}]` : '';
  const canceling = isActiveRun(run) && run.cancelRequestedAt ? ' (cancel requested)' : '';
  const activity = run.activeTool ? ` - ${run.activeTool}` : '';
  return `${runTitle(run)}${model} - ${run.status || 'starting'}${canceling}${activity}`;
}

// Steps, time, tokens and exit code on one line; never starts with "AGY" so
// it reads apart from the run's header.
function runFactsText(run) {
  const parts = [];
  if (Number.isFinite(run.steps) && run.steps > 0) parts.push(`${run.steps} step${run.steps === 1 ? '' : 's'}`);
  const time = formatDuration(isActiveRun(run) ? run.elapsedMs : run.durationMs);
  if (time) parts.push(time);
  const tokens = usageLine(run.detail?.usage)
    || (Number.isFinite(run.liveBudget?.used?.tokens) ? `${run.liveBudget.used.tokens} so far` : '');
  if (tokens) parts.push(`tokens ${tokens}`);
  if (Number.isInteger(run.exitCode)) parts.push(`exit ${run.exitCode}`);
  return parts.join(' | ');
}

function paneButtonPressed() {
  // Presses are handled by this plugin's ui.press hook, which can reach the
  // engine; the closure itself has nothing left to do.
}

// The actions a run offers: details always; cancel while it runs with a
// cancel file, then force stop once cancel was asked and its PID is known;
// resume once it finished with a conversation id.
function runButtons(elements, run, { includeDetails }) {
  if (typeof elements.Button !== 'function') return [];
  const id = String(run.agentId || '');
  if (!id) return [];
  const buttons = [];
  if (includeDetails) {
    buttons.push(elements.Button({ key: `agy-details:${id}`, label: 'Details', dimColor: true, onPress: paneButtonPressed }));
  }
  if (isActiveRun(run) && run.cancelFile) {
    if (!run.cancelRequestedAt) {
      buttons.push(elements.Button({ key: `agy-cancel:${id}`, label: 'Cancel', onPress: paneButtonPressed }));
    } else if (Number.isInteger(run.agyPid) && run.agyPid > 0) {
      buttons.push(elements.Button({ key: `agy-stop:${id}`, label: 'Force stop', onPress: paneButtonPressed }));
    }
  } else if (!isActiveRun(run) && resumeInstruction(run)) {
    buttons.push(elements.Button({ key: `agy-resume:${id}`, label: 'Resume', onPress: paneButtonPressed }));
  }
  return buttons;
}

function buttonRow(elements, layout, buttons) {
  return elements.Box(layout.narrow
    ? { flexDirection: 'column', children: buttons }
    : { flexDirection: 'row', columnGap: 1, children: buttons });
}

function renderPaneOverview(elements, runsMap, layout) {
  const { shown, hidden } = selectPaneRuns(runsMap);
  const children = [];
  if (shown.length === 0) {
    children.push(elements.Text({ dimColor: true, children: 'No tracked AGY runs.' }));
  }
  for (const run of shown) {
    children.push(elements.Text({ bold: true, children: paneLine(layout, runHeaderText(run)) }));
    if (layout.glance) continue;
    const facts = runFactsText(run);
    if (facts) children.push(elements.Text({ dimColor: true, children: paneLine(layout, facts) }));
    const lines = Array.isArray(run.transcript) ? run.transcript.slice(-PANE_TRANSCRIPT_LINES) : [];
    for (const line of lines) {
      children.push(elements.Text({ dimColor: true, children: paneLine(layout, line) }));
    }
    if (lines.length === 0 && isActiveRun(run)) {
      children.push(elements.Text({ dimColor: true, children: 'waiting for the first step...' }));
    }
    const buttons = runButtons(elements, run, { includeDetails: true });
    if (buttons.length > 0) children.push(buttonRow(elements, layout, buttons));
    children.push(elements.Text({ children: ' ' }));
  }
  if (hidden > 0) {
    children.push(elements.Text({ dimColor: true, children: `+${hidden} more (see /agy-status)` }));
  }
  return elements.Box({ flexDirection: 'column', paddingX: 1, children });
}

function detailSection(elements, layout, title, lines) {
  if (lines.length === 0) return [];
  return [
    elements.Text({ bold: true, children: paneLine(layout, title) }),
    ...lines.map((line) => elements.Text({ dimColor: true, children: paneLine(layout, line) })),
  ];
}

function moreLine(count) {
  return count > 0 ? [`...and ${count} more`] : [];
}

function quotaLines(run, detail) {
  const lines = [];
  const facts = [`provider ${run.provider || 'agy'}`, `model ${run.model || run.requestedModel || 'default'}`];
  if (run.mode) facts.push(`mode ${run.mode}`);
  if (run.transport) facts.push(`transport ${run.transport}`);
  lines.push(facts.join(' | '));
  const tokens = usageLine(detail?.usage);
  lines.push(tokens ? `tokens: ${tokens}` : (isActiveRun(run) ? 'tokens: reported when the run finishes' : 'tokens: not reported by the provider'));
  const budget = budgetLine(detail?.budget ?? run.liveBudget ?? null);
  if (budget) lines.push(`budget: ${budget}`);
  if (run.budget && Number.isFinite(run.budget.limit)) {
    lines.push(`session turn cap: ${run.budget.used}/${run.budget.limit} reserved, provider not launched`);
  }
  return lines;
}

function changedFileLines(changed) {
  if (!changed) return [];
  const lines = [
    ...changed.added.map((p) => `+ ${p}`),
    ...changed.modified.map((p) => `~ ${p}`),
    ...changed.deleted.map((p) => `- ${p}`),
  ];
  const listed = changed.added.length + changed.modified.length + changed.deleted.length;
  if (changed.total > listed) lines.push(`...and ${changed.total - listed} more`);
  if (changed.error) lines.push(`not collected: ${changed.error}`);
  return lines;
}

function renderDiff(elements, layout, detail) {
  const notes = [];
  if (detail.diffOmitted > 0) notes.push(`${detail.diffOmitted} file(s) left out: a policy refused them`);
  if (detail.diffTruncated) notes.push('diff shortened to fit the pane');
  const children = [];
  if (detail.diff) {
    children.push(elements.Text({ bold: true, children: `Diff (${detail.diffFiles} file${detail.diffFiles === 1 ? '' : 's'})` }));
    if (typeof elements.Code === 'function') {
      children.push(elements.Code({ source: detail.diff, format: 'diff', wrap: layout.narrow ? 'truncate-end' : 'wrap' }));
    } else {
      for (const line of detail.diff.split('\n')) children.push(elements.Text({ children: paneLine(layout, line) || ' ' }));
    }
  } else if (notes.length > 0) {
    children.push(elements.Text({ bold: true, children: 'Diff' }));
  }
  for (const note of notes) children.push(elements.Text({ dimColor: true, children: paneLine(layout, note) }));
  return children;
}

function renderRunDetail(elements, run, layout) {
  const detail = run.detail && typeof run.detail === 'object' ? run.detail : null;
  const children = [];
  const controls = [];
  if (typeof elements.Button === 'function') {
    controls.push(elements.Button({ key: 'agy-back', label: 'Back', onPress: paneButtonPressed }));
  }
  controls.push(...runButtons(elements, run, { includeDetails: false }));
  if (controls.length > 0) children.push(buttonRow(elements, layout, controls));
  children.push(elements.Text({ bold: true, children: paneLine(layout, runHeaderText(run)) }));
  const facts = runFactsText(run);
  if (facts) children.push(elements.Text({ dimColor: true, children: paneLine(layout, facts) }));
  if (run.conversationId) {
    children.push(elements.Text({ dimColor: true, children: paneLine(layout, `conversation ${run.conversationId}`) }));
  }
  if (detail?.error) {
    children.push(elements.Text({ color: 'red', children: paneLine(layout, `${detail.status || 'error'}: ${detail.error}`) }));
  }
  children.push(...detailSection(elements, layout, 'Quota and usage', quotaLines(run, detail)));
  const steps = Array.isArray(run.transcript) ? run.transcript : [];
  children.push(...detailSection(
    elements,
    layout,
    `Steps (${steps.length})`,
    steps.length > 0 ? steps : [isActiveRun(run) ? 'waiting for the first step...' : 'none recorded'],
  ));
  if (detail) {
    children.push(...detailSection(elements, layout, `Policy decisions (${detail.policyDecisions.length + detail.moreDecisions})`, [
      ...detail.policyDecisions.map((d) => `${d.decision} ${d.tool}${d.target ? `: ${d.target}` : ''}${d.source ? ` (${d.source}${d.rule ? `, ${d.rule}` : ''})` : ''}`),
      ...moreLine(detail.moreDecisions),
    ]));
    children.push(...detailSection(elements, layout, `Policy violations (${detail.policyViolations.length + detail.moreViolations})`, [
      ...detail.policyViolations.map((v) => `${v.decision} ${v.access || v.tool}${v.target ? `: ${v.target}` : ''}${v.reason ? ` - ${v.reason}` : ''}${v.reverted ? ' [reverted]' : ''}`),
      ...moreLine(detail.moreViolations),
    ]));
    children.push(...detailSection(elements, layout, 'Denied actions', [...detail.deniedActions, ...moreLine(detail.moreDeniedActions)]));
    children.push(...detailSection(elements, layout, 'Warnings', [...detail.warnings, ...moreLine(detail.moreWarnings)]));
    children.push(...detailSection(elements, layout, `Changed files (${detail.changedFiles?.total ?? 0})`, changedFileLines(detail.changedFiles)));
    children.push(...renderDiff(elements, layout, detail));
  } else if (!isActiveRun(run)) {
    children.push(elements.Text({ dimColor: true, children: 'No result details were recorded for this run.' }));
  }
  return elements.Box({ flexDirection: 'column', paddingX: 1, children });
}

async function resolvePromptForStep($, run, agentId) {
  if (typeof run.prompt === 'string' && run.prompt.trim()) {
    return run.prompt;
  }
  try {
    const msgs = await $.session.messages({ agentId });
    if (Array.isArray(msgs)) {
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        const msg = msgs[i];
        if (msg && msg.role === 'user' && typeof msg.text === 'string' && msg.text.trim()) {
          return msg.text;
        }
      }
    }
  } catch {}
  return '';
}

async function resolveActiveCwd($, run) {
  if (typeof run.cwd === 'string' && run.cwd.trim()) return run.cwd.trim();
  try {
    const liveCwd = await $.session.cwd();
    if (typeof liveCwd === 'string' && liveCwd.trim()) return liveCwd.trim();
  } catch {}
  return '';
}

// One permission question from a client-enforced run: the person answers in
// Claude Code's own dialog and the wrapper reads the answer file. The file
// holds the token the wrapper sent for that decision on its stderr, not a
// decision word, so a program the agent started that rewrites the file cannot
// turn a deny into an allow. A dismissed dialog, a -p session, a request
// without tokens or a failed write is a deny.
const ANSWER_TOKEN_RE = /^[0-9a-f]{32,128}$/;

async function answerPermissionRequest($, run, ev, answerDir) {
  if (!answerDir || typeof ev.id !== 'string' || !/^perm-[A-Za-z0-9-]{8,80}$/.test(ev.id)) return 'deny';
  const tokens = ev.answer_tokens && typeof ev.answer_tokens === 'object' ? ev.answer_tokens : {};
  const allowToken = typeof tokens.allow === 'string' && ANSWER_TOKEN_RE.test(tokens.allow) ? tokens.allow : '';
  const denyToken = typeof tokens.deny === 'string' && ANSWER_TOKEN_RE.test(tokens.deny) ? tokens.deny : '';
  if (!allowToken || !denyToken || allowToken === denyToken) return 'deny';
  const role = run.role || 'worker';
  const target = approvalTarget(ev);
  const rule = ev.rule ? ` Matched rule: ${visibleText(ev.rule)}.` : '';
  const reason = ev.reason ? ` (${visibleText(ev.reason)})` : '';
  const where = ev.sandbox_bypass === true ? ' outside the terminal sandbox, with full disk and network access' : '';
  const question = `AGY ${role} asks to use ${target}${where}${reason}.${rule} Allow it once?`;
  let decision = 'deny';
  try {
    const choice = await $.ui.ask(question, { options: ['Allow once', 'Deny'], header: 'AGY approve' });
    decision = choice === 'Allow once' ? 'allow' : 'deny';
  } catch {
    decision = 'deny';
  }
  try {
    await $.fs.write(joinPath(answerDir, `${ev.id}.answer`), `${decision === 'allow' ? allowToken : denyToken}\n`);
  } catch {
    return 'deny';
  }
  return decision;
}

// The wrapper polls the cancel file and ends the run as CANCELED with its
// envelope. Returns whether the file was written.
async function writeCancelSignal($, cancelPath) {
  if (!cancelPath) return false;
  try {
    await $.fs.write(cancelPath, 'aborted\n');
    return true;
  } catch {
    return false;
  }
}

// `<pid>@<start ms>` lets kill-pids refuse a PID the OS has since reused.
function killPidSpec(run) {
  const started = run.agyStartedAt;
  return Number.isSafeInteger(started) && started > 0 ? `${run.agyPid}@${started}` : String(run.agyPid);
}

// A recorded child that has exited, or whose PID now names another program,
// needs no further termination.
const KILL_GONE_REASONS = new Set(['not-running', 'pid-reused']);

async function killPidsConfirmed($, runs, timeoutMs) {
  if (runs.length === 0) return new Set();
  const scriptPath = joinPath($.plugin.root, 'scripts/agy.mjs');
  try {
    const result = await $.process.run(
      ['node', scriptPath, 'kill-pids', '--trusted', ...runs.map(killPidSpec)],
      { timeoutMs },
    );
    const stdout = typeof result?.stdout === 'string' ? result.stdout : '';
    const parsed = JSON.parse(stdout.trim());
    if (!Array.isArray(parsed?.killed)) return null;
    const confirmed = new Set(parsed.killed.map(Number));
    for (const item of parsed.skipped || []) {
      if (item && KILL_GONE_REASONS.has(item.reason)) confirmed.add(Number(item.pid));
    }
    return confirmed;
  } catch {
    return null;
  }
}

async function cleanupAbortedRun($, run, finalStatus = 'aborted') {
  if (!run) return { confirmed: true, agentId: run?.agentId, pid: null };
  await writeCancelSignal($, run.cancelFile);
  const hasPid = Number.isInteger(run.agyPid) && run.agyPid > 0;
  let confirmed = !hasPid;
  if (hasPid) {
    const confirmedPids = await killPidsConfirmed($, [run], KILL_TIMEOUT_MS);
    // A helper failure is not a confirmed stop: keep the PID so cleanup can
    // retry it after rechecking its identity as agy or node.
    confirmed = confirmedPids !== null && confirmedPids.has(run.agyPid);
  }
  const now = Date.now();
  await updateRuns($, (runs) => {
    const cur = runs[run.agentId];
    if (!cur) return runs;
    return {
      ...runs,
      [run.agentId]: {
        ...cur,
        status: confirmed ? finalStatus : 'orphaned',
        phase: confirmed ? (finalStatus === 'aborted' ? 'aborted' : 'done') : 'orphaned',
        activeTool: null,
        agyPid: confirmed ? null : cur.agyPid,
        agyStartedAt: confirmed ? null : (cur.agyStartedAt ?? null),
        updatedAt: now,
      },
    };
  });
  return { confirmed, agentId: run.agentId, pid: hasPid ? run.agyPid : null };
}

async function cleanupAllActiveRuns($, budgetMs = 1450) {
  const runs = await readRuns($);
  const active = Object.values(runs).filter(
    (run) => run && (run.status === 'running' || run.status === 'starting' || run.status === 'orphaned'),
  );
  if (active.length === 0) return { attempted: 0, stopped: 0, unresolved: [] };

  const withPid = [];
  for (const run of active) {
    await writeCancelSignal($, run.cancelFile);
    if (Number.isInteger(run.agyPid) && run.agyPid > 0) withPid.push(run);
  }

  const confirmed = withPid.length > 0 ? await killPidsConfirmed($, withPid, budgetMs) : new Set();

  // State keeps its PIDs unless termination was confirmed, so a failed batch
  // stays visible as orphaned and the next cleanup retries it. One CAS write
  // keeps the session.end budget from being spent on per-run contention.
  const now = Date.now();
  const killedByAgent = new Map();
  for (const run of active) {
    const hasPid = Number.isInteger(run.agyPid) && run.agyPid > 0;
    killedByAgent.set(run.agentId, !hasPid || (confirmed !== null && confirmed.has(run.agyPid)));
  }
  await updateRuns($, (all) => {
    const next = { ...all };
    for (const [agentId, killed] of killedByAgent) {
      const cur = next[agentId];
      if (!cur) continue;
      next[agentId] = {
        ...cur,
        status: killed ? 'aborted' : 'orphaned',
        phase: killed ? 'aborted' : 'orphaned',
        activeTool: null,
        agyPid: killed ? null : cur.agyPid,
        agyStartedAt: killed ? null : (cur.agyStartedAt ?? null),
        updatedAt: now,
      };
    }
    return next;
  });

  const stopped = [...killedByAgent.values()].filter(Boolean).length;
  const unresolved = active
    .filter((run) => !killedByAgent.get(run.agentId))
    .map((run) => ({ agentId: run.agentId, pid: run.agyPid }));
  return { attempted: active.length, stopped, unresolved };
}

function formatTrackedRunLine(run) {
  const id = run.agentId || run.toolUseId || 'unknown';
  const parts = [run.status || 'unknown'];
  if (run.role) parts.push(run.role);
  if (run.provider && run.provider !== 'agy') parts.push(run.provider);
  if (run.mode) parts.push(run.mode);
  if (run.model) parts.push(run.model);
  if (run.transport) parts.push(run.transport);
  if (Number.isFinite(run.steps) && run.steps > 0) parts.push(`${run.steps} step${run.steps === 1 ? '' : 's'}`);
  if (Number.isFinite(run.durationMs) && run.durationMs > 0) parts.push(`${(run.durationMs / 1000).toFixed(1)}s`);
  if (Number.isInteger(run.exitCode)) parts.push(`exit ${run.exitCode}`);
  if (run.conversationId) parts.push(`conv ${run.conversationId}`);
  if (run.cwd) parts.push(pathBasename(run.cwd));
  const ts = formatShortTimestamp(run.updatedAt);
  if (ts) parts.push(ts);
  return `- ${id} [${parts.join(' | ')}]`;
}

async function handleAgyStatusCommand($, rawArgs) {
  const args = splitSimpleArgs(rawArgs);
  const action = args[0] ? String(args[0]).toLowerCase() : 'list';
  if (args.length > 1 || (action !== 'list' && action !== 'cleanup')) {
    return { text: COMMAND_HELP['agy-status'] };
  }

  if (action === 'cleanup') {
    const summary = await cleanupAllActiveRuns($);
    const lines = [];
    if (summary.attempted === 0) {
      lines.push('AGY run cleanup: no active or orphaned runs.');
    } else {
      lines.push(`AGY run cleanup: stopped ${summary.stopped} of ${summary.attempted} tracked run(s).`);
    }
    if (summary.unresolved.length > 0) {
      const detail = summary.unresolved
        .map((run) => `${run.agentId}${Number.isInteger(run.pid) ? ` (pid ${run.pid})` : ''}`)
        .join(', ');
      lines.push(`Termination not confirmed for ${summary.unresolved.length} run(s): ${detail}. Their PIDs are retained; run cleanup again to retry.`);
    }
    return { text: lines.join('\n') };
  }

  const runs = await readRuns($);
  const entries = Object.values(runs)
    .filter((run) => run && typeof run === 'object')
    .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
  if (entries.length === 0) {
    return { text: 'AGY Mod runs: no tracked runs in this session.' };
  }
  const shown = entries.slice(0, 20).map(formatTrackedRunLine);
  if (entries.length > shown.length) {
    shown.push(`- ...and ${entries.length - shown.length} more tracked run(s)`);
  }
  const orphaned = entries.filter((run) => run.status === 'orphaned').length;
  const head = `AGY Mod runs (${entries.length})${orphaned > 0 ? `, ${orphaned} orphaned` : ''}:`;
  return { text: `${head}\n${shown.join('\n')}` };
}

async function runInstantCommand($, commandName, rawArgs, origin) {
  const originKind = origin && typeof origin.kind === 'string' ? origin.kind : '';
  if (!OWNER_ORIGINS.has(originKind)) {
    return { text: `Refused /${commandName} from non-owner origin "${originKind || 'unknown'}".` };
  }

  if (commandName === 'agy-status') {
    return handleAgyStatusCommand($, rawArgs);
  }
  if (commandName === 'agy-pane') {
    return handleAgyPaneCommand($, rawArgs);
  }

  const subcmd = COMMAND_TO_SUBCOMMAND[commandName];
  if (!subcmd) {
    return { text: `Unknown AGY command: /${commandName}` };
  }

  const parsedArgs = splitSimpleArgs(rawArgs);
  for (const arg of parsedArgs) {
    if (!arg.startsWith('-')) continue;
    const eq = arg.indexOf('=');
    const rawFlag = eq === -1 ? arg : arg.slice(0, eq);
    const flag = rawFlag.replace(/^-+/, '--').toLowerCase();
    if (FORBIDDEN_ARG_FLAGS.has(flag)) {
      return { text: `Refused forbidden flag "${rawFlag}" in /${commandName}.` };
    }
  }
  if (parsedArgs.some((arg) => arg === '--help' || arg === '-h')) {
    return { text: COMMAND_HELP[commandName] || `/${commandName}: no help available.` };
  }

  const finalSubArgs = subcmd === 'conversations' && parsedArgs.length === 0
    ? ['list']
    : parsedArgs;

  const scriptPath = joinPath($.plugin.root, 'scripts/agy.mjs');
  let cwd;
  try {
    const liveCwd = await $.session.cwd();
    if (typeof liveCwd === 'string' && liveCwd.trim()) cwd = liveCwd.trim();
  } catch {}

  let res;
  try {
    res = await $.process.run(
      ['node', scriptPath, subcmd, ...finalSubArgs],
      cwd ? { cwd, timeoutMs: 60000 } : { timeoutMs: 60000 },
    );
  } catch {
    return { text: `/${commandName} requires local CLI process access.` };
  }
  return {
    text: formatCommandOutput(subcmd, res.stdout, res.stderr, res.exitCode, parsedArgs.includes('--json')),
  };
}

function applyProgressEvent(currentRun, ev) {
  const next = { ...currentRun, updatedAt: Date.now() };
  const transcriptLine = progressEventToThinkingText(ev);
  if (transcriptLine) {
    next.transcript = [...(Array.isArray(currentRun.transcript) ? currentRun.transcript : []), transcriptLine.trim()]
      .slice(-RUN_TRANSCRIPT_LINES);
  }
  if (ev.event === 'child_pid' && Number.isInteger(ev.pid) && ev.pid > 0) {
    next.agyPid = ev.pid;
    next.agyStartedAt = Number.isSafeInteger(ev.started_at) && ev.started_at > 0 ? ev.started_at : null;
  } else if (ev.event === 'init') {
    next.phase = 'init';
    if (ev.model) next.model = ev.model;
    if (ev.conversation_id) next.conversationId = ev.conversation_id;
    if (ev.transport) next.transport = ev.transport;
    if (ev.mode) next.mode = ev.mode;
  } else if (ev.event === 'tool') {
    next.phase = 'tool';
    if (Number.isFinite(ev.step_index)) next.steps = Math.max(next.steps || 0, ev.step_index);
    next.lastTool = ev.name || next.lastTool || null;
    next.activeTool = ev.state === 'ACTIVE' ? (ev.name || 'tool') : null;
    if (typeof ev.preview === 'string' && ev.preview) next.lastPreview = ev.preview;
  } else if (ev.event === 'subagent') {
    next.phase = 'subagent';
    if (Number.isFinite(ev.count)) next.subagentCount = ev.count;
    if (Number.isFinite(ev.active)) next.subagentActive = ev.active;
  } else if (ev.event === 'budget') {
    next.liveBudget = summarizeBudget(ev);
  } else if (ev.event === 'heartbeat') {
    if (Number.isFinite(ev.elapsed_ms)) next.elapsedMs = ev.elapsed_ms;
    if (Number.isFinite(ev.steps)) next.steps = Math.max(next.steps || 0, ev.steps);
  } else if (ev.event === 'permission_request') {
    next.pendingApproval = {
      id: typeof ev.id === 'string' ? ev.id : '',
      tool: ev.tool || 'tool',
      command: typeof ev.command === 'string' ? ev.command : '',
      path: typeof ev.path === 'string' ? ev.path : '',
      url: typeof ev.url === 'string' ? ev.url : '',
    };
  } else if (ev.event === 'permission_resolved') {
    if (!next.pendingApproval || next.pendingApproval.id === ev.id) next.pendingApproval = null;
  } else if (ev.event === 'done') {
    next.phase = 'done';
    next.pendingApproval = null;
    next.activeTool = null;
    next.agyPid = null;
    next.agyStartedAt = null;
    next.status = ev.exit_code === 0 ? 'done' : 'error';
    if (Number.isFinite(ev.duration_ms)) next.durationMs = ev.duration_ms;
    if (Number.isInteger(ev.exit_code)) next.exitCode = ev.exit_code;
  }
  return next;
}

function progressEventToThinkingText(ev) {
  if (ev.event === 'init') {
    const mode = ev.mode || 'auto';
    const model = ev.model ? ` | ${ev.model}` : '';
    const transport = ev.transport ? ` | ${ev.transport}` : '';
    return `[AGY ${mode}${model}${transport}] session initialized\n`;
  }
  if (ev.event === 'tool') {
    const step = Number.isFinite(ev.step_index) ? `step ${ev.step_index}` : 'step';
    const preview = ev.preview ? `: ${ev.preview}` : '';
    return `[AGY ${step}] ${ev.name || 'tool'} (${ev.state || 'ACTIVE'})${preview}\n`;
  }
  if (ev.event === 'subagent') {
    return `[AGY subagents] ${ev.active ?? 0}/${ev.count ?? 0} active\n`;
  }
  if (ev.event === 'permission_request') {
    return `[AGY approval] waiting for the person: ${approvalTarget(ev)}\n`;
  }
  if (ev.event === 'permission_resolved') {
    return `[AGY approval] ${ev.decision === 'allow' ? 'allowed' : 'denied'} (${ev.source || 'person'})\n`;
  }
  return '';
}

function renderWrappedElement($, e, inner, footerText) {
  const elements = $.ui.resolve(e);
  if (!elements || typeof elements.Box !== 'function' || typeof elements.Text !== 'function') {
    return inner;
  }
  return elements.Box({
    flexDirection: 'column',
    children: [
      inner,
      elements.Text({ dimColor: true, children: footerText }),
    ],
  });
}

// The host delivers a foreground subagent report through SubagentHandback.
// Stream the call and its JSON input; the returned summary alone cannot run it.
async function* deliverReport(e, answer, usage, index = 0) {
  const key = `${e.agentId}\0${e.turnId}`;
  FIRST_STEP_ANSWERS.set(key, answer);
  while (FIRST_STEP_ANSWERS.size > 20) {
    FIRST_STEP_ANSWERS.delete(FIRST_STEP_ANSWERS.keys().next().value);
  }
  const name = 'SubagentHandback';
  const input = { message: answer };
  yield { kind: 'text', index, text: answer };
  yield { kind: 'tool', index: index + 1, id: `toolu_agy_${sanitizeId(e.turnId)}_${e.index}`, name };
  yield { kind: 'input', index: index + 1, json: JSON.stringify(input) };
  yield { kind: 'stop', stopReason: 'tool_use', usage };
  return { turnId: e.turnId, index: e.index, answer, toolUses: [{ name, input }], stopReason: 'tool_use', usage };
}

export function register(on, options) {
  const pluginOptions = options && typeof options === 'object' ? options : {};
  let paneRequested = false;

  // 1. Dynamic zero-token subagent + instant command registration
  on('session.start', async ($, e, next) => {
    const hasProcess = await probeProcessSupport($);
    if (hasProcess) {
      await registerAgyCapabilities($);
    }
    return next(e);
  });

  // 2. Zero-LLM-token instant slash commands
  on(
    'command.run',
    { command: AGY_COMMAND_NAMES },
    async ($, e) => runInstantCommand($, e.command, e.args, e.origin),
  ).catch((_$, e, next) => ({
    text: next?.error?.message ? `/${e.command} failed: ${next.error.message}` : `/${e.command} failed.`,
  }));

  // 3. Track spawned/resumed AGY subagents in reactive $.state
  on(
    'agent.spawn',
    { subagentType: AGY_SUBAGENT_TYPES },
    async ($, e, next) => {
      const started = await next(e);
      if (started && started.deny !== undefined) return started;
      const agentId = started?.agentId || e.resume?.agentId;
      if (!agentId) return started;
      const role = ROLE_BY_SUBAGENT[e.subagentType] || 'worker';
      try {
        const now = Date.now();
        await updateRuns($, (runs) => {
          const existing = runs[agentId];
          return {
            ...runs,
            [agentId]: {
              agentId,
              role,
              subagentType: e.subagentType,
              toolUseId: e.tool_use_id || existing?.toolUseId || '',
              prompt: typeof e.prompt === 'string' && e.prompt ? e.prompt : (existing?.prompt || ''),
              cwd: typeof e.cwd === 'string' && e.cwd ? e.cwd : (existing?.cwd || ''),
              status: 'starting',
              phase: 'init',
              model: existing?.model || null,
              requestedModel: existing?.requestedModel || null,
              provider: existing?.provider || null,
              transport: existing?.transport || null,
              mode: isAutoRole(role) ? 'auto' : 'read-only',
              conversationId: existing?.conversationId || null,
              agyPid: null,
              cancelFile: null,
              steps: 0,
              activeTool: null,
              lastTool: null,
              lastPreview: '',
              subagentCount: 0,
              subagentActive: 0,
              elapsedMs: 0,
              durationMs: 0,
              exitCode: null,
              updatedAt: now,
            },
          };
        });
      } catch {
        // The agent already started; state bookkeeping must not re-run next(e).
      }
      return started;
    },
  ).catch(() => undefined);

  // 4. Capture clean prompt text on turn.start (handles both initial turn and SendMessage follow-ups)
  on('turn.start', { agentId: /.+/ }, async ($, e, next) => {
    const existing = await getRunByAgentId($, e.agentId);
    if (existing) {
      const now = Date.now();
      await updateRuns($, (runs) => {
        const cur = runs[e.agentId];
        if (!cur) return runs;
        return {
          ...runs,
          [e.agentId]: {
            ...cur,
            turnId: e.turnId,
            prompt: typeof e.text === 'string' && e.text.trim() ? e.text : cur.prompt,
            status: 'running',
            phase: 'init',
            steps: 0,
            activeTool: null,
            subagentCount: 0,
            subagentActive: 0,
            cancelFile: null,
            cancelRequestedAt: null,
            detail: null,
            liveBudget: null,
            updatedAt: now,
          },
        };
      });
    }
    return next(e);
  });

  // 5. Capture backup cwd from classic.SubagentStart
  on('classic.SubagentStart', async ($, e, next) => {
    const agentId = e.agent_id;
    const isKnownType = Boolean(ROLE_BY_SUBAGENT[e.agent_type]);
    if (agentId) {
      const existing = await getRunByAgentId($, agentId);
      if (existing || isKnownType) {
        const now = Date.now();
        await updateRuns($, (runs) => {
          const cur = runs[agentId];
          if (cur) {
            return {
              ...runs,
              [agentId]: {
                ...cur,
                cwd: cur.cwd || e.cwd || '',
                updatedAt: now,
              },
            };
          }
          const role = ROLE_BY_SUBAGENT[e.agent_type] || 'worker';
          return {
            ...runs,
            [agentId]: {
              agentId,
              role,
              subagentType: e.agent_type,
              toolUseId: '',
              prompt: '',
              cwd: e.cwd || '',
              status: 'starting',
              phase: 'init',
              model: null,
              transport: null,
              mode: isAutoRole(role) ? 'auto' : 'read-only',
              conversationId: null,
              agyPid: null,
              cancelFile: null,
              steps: 0,
              activeTool: null,
              lastTool: null,
              lastPreview: '',
              subagentCount: 0,
              subagentActive: 0,
              elapsedMs: 0,
              durationMs: 0,
              exitCode: null,
              updatedAt: now,
            },
          };
        });
      }
    }
    return next(e);
  }).catch(() => undefined);

  // 6. Zero-Token turn.step interception for AGY subagents
  on('turn.step', { agentId: /.+/ }, async function* ($, e, next) {
    const run = await getRunByAgentId($, e.agentId);
    if (!run) {
      NEXTED_STEP_EVENTS.add(e);
      return yield* next(e);
    }

    if (next?.signal?.aborted) {
      await cleanupAbortedRun($, run, 'aborted').catch(() => {});
      yield { kind: 'stop', stopReason: null, usage: null };
      return {
        turnId: e.turnId,
        index: e.index,
        answer: 'AGY delegation aborted.',
        toolUses: [],
        stopReason: null,
        usage: null,
      };
    }

    const stepKey = `${e.agentId}\0${e.turnId}`;
    if (e.index > 0) {
      const priorAnswer = FIRST_STEP_ANSWERS.get(stepKey) ?? 'The earlier AGY result is unavailable. Check /agy-runs before retrying.';
      const zeroUsage = {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        model: e.model,
      };
      yield { kind: 'text', index: 0, text: priorAnswer };
      yield { kind: 'stop', stopReason: 'end_turn', usage: zeroUsage };
      return { turnId: e.turnId, index: e.index, answer: priorAnswer, toolUses: [], stopReason: 'end_turn', usage: zeroUsage };
    }

    const activeCwd = await resolveActiveCwd($, run);
    const task = await resolvePromptForStep($, run, e.agentId);
    const headers = parseTaskHeaders(task);
    const requestedModel = headers.model ?? run.requestedModel;
    const promptText = headers.rest;
    if (headers.provider !== null && !PROVIDER_IDS.includes(headers.provider)) {
      const answer = `AGY provider "${headers.provider}" is not supported; use one of ${PROVIDER_IDS.join(', ')}. No provider was launched.`;
      return yield* deliverReport(e, answer, null);
    }
    if (headers.resume !== null && !isConversationId(headers.resume)) {
      const answer = `AGY resume header "${cleanText(headers.resume, 80)}" is not a conversation id; copy one from /agy-runs. No provider was launched.`;
      return yield* deliverReport(e, answer, null);
    }
    const conversationId = headers.resume ?? run.conversationId;
    const provider = normalizeProvider(headers.provider ?? run.provider ?? pluginOptions.default_provider);
    if (!promptText.trim()) {
      const answer = 'AGY subagent received an empty prompt.';
      return yield* deliverReport(e, answer, null);
    }

    // Reserve one provider turn per logical (agent, turn) pair.  This happens
    // immediately before spawn, so concurrent agents cannot oversubscribe the
    // configured local session budget and replayed steps never consume twice.
    let reservation;
    try {
      reservation = await reserveNativeTurn($, pluginOptions, e.agentId, e.turnId);
    } catch (err) {
      const answer = `AGY native dispatch refused locally: provider was not launched because the session turn budget could not be reserved (${err?.message || 'state error'}). Provider quota status is unknown (check /agy-quota).`;
      return yield* deliverReport(e, answer, null);
    }
    if (reservation.duplicate) {
      // The original invocation owns the active run and its cancellation state.
      return yield* deliverReport(e, 'AGY native dispatch refused locally: this turn was already reserved; provider was not launched a second time.', null);
    }
    if (!reservation.allowed) {
      const answer = reservation.contention
        ? 'AGY native dispatch refused locally: concurrent reservations prevented this turn from being reserved. Provider was not launched.'
        : `AGY native dispatch capped locally: ${reservation.used}/${reservation.limit} provider turns reserved for this Claude session; provider was not launched. Provider quota status is unknown (check /agy-quota).`;
      await updateRuns($, (runs) => {
        const cur = runs[e.agentId] || run;
        return {
          ...runs,
          [e.agentId]: {
            ...cur,
            status: 'error',
            phase: 'budget_capped',
            exitCode: null,
            budget: { limit: reservation.limit, used: reservation.used, provider: 'not_launched' },
            updatedAt: Date.now(),
          },
        };
      });
      return yield* deliverReport(e, answer, null);
    }

    const tempDir = await resolveTempDir($);
    const cancelPath = joinPath(tempDir, `agy-cancel-${sanitizeId(e.agentId)}-${sanitizeId(e.turnId)}.flag`);
    const answerDir = joinPath(tempDir, `agy-answers-${sanitizeId(e.agentId)}-${sanitizeId(e.turnId)}`);
    const scriptPath = joinPath($.plugin.root, 'scripts/agy.mjs');
    const argv = buildRunArgv(
      scriptPath,
      activeCwd,
      cancelPath,
      run.role,
      conversationId,
      runOptionsFor(pluginOptions, provider, requestedModel),
      answerDir,
    );

    const startedNow = Date.now();
    await updateRuns($, (runs) => {
      const cur = runs[e.agentId] || run;
      return {
        ...runs,
        [e.agentId]: {
          ...cur,
          cwd: activeCwd,
          requestedModel: requestedModel || null,
          provider,
          cancelFile: cancelPath,
          status: 'running',
          phase: 'init',
          agyPid: null,
          activeTool: null,
          startedAt: startedNow,
          updatedAt: startedNow,
        },
      };
    });

    // Opened once per module load: a pane the person closed stays closed for
    // later runs until they reopen it with /agy-pane.
    if (!paneRequested) {
      paneRequested = await ensureRunPane($);
    }

    const spawnReq = { argv, input: promptText };
    if (activeCwd) {
      spawnReq.cwd = activeCwd;
    }

    let childStream;
    try {
      childStream = $.process.spawn(spawnReq);
    } catch {
      await cleanupAbortedRun($, run, 'error').catch(() => {});
      const answer = 'AGY subagent requires local CLI execution (subprocess spawn unavailable).';
      return yield* deliverReport(e, answer, null);
    }

    let stdoutText = '';
    let stderrText = '';
    let stderrBuf = '';
    let stdoutTruncated = false;
    let emittedThinking = false;
    /** @type {any} */
    let procResult = null;
    let wasAborted = false;

    const appendCapped = (current, text) => {
      const combined = current + text;
      return combined.length > MAX_STREAM_TEXT_CHARS
        ? combined.slice(combined.length - MAX_STREAM_TEXT_CHARS)
        : combined;
    };

    try {
      for await (const chunk of childStream) {
        if (next?.signal?.aborted) {
          wasAborted = true;
          await writeCancelSignal($, cancelPath);
          break;
        }
        if (!chunk || typeof chunk.text !== 'string') continue;
        if (chunk.stream === 'stdout') {
          if (stdoutText.length + chunk.text.length > MAX_STREAM_TEXT_CHARS) stdoutTruncated = true;
          if (!stdoutTruncated) stdoutText += chunk.text;
        } else if (chunk.stream === 'stderr') {
          stderrText = appendCapped(stderrText, chunk.text);
          stderrBuf = appendCapped(stderrBuf, chunk.text);
          const lines = stderrBuf.split('\n');
          stderrBuf = lines.pop() ?? '';
          if (stderrBuf.length > MAX_PROGRESS_LINE_CHARS) stderrBuf = '';
          for (const rawLine of lines) {
            const line = rawLine.replace(/\r$/, '').trim();
            if (!line.startsWith('AGY_PROGRESS:')) continue;
            const jsonText = line.slice('AGY_PROGRESS:'.length).trim();
            /** @type {any} */
            let ev = null;
            try {
              ev = JSON.parse(jsonText);
            } catch {}
            if (!ev || typeof ev !== 'object') continue;
            await updateRuns($, (runs) => {
              const cur = runs[e.agentId];
              if (!cur) return runs;
              return { ...runs, [e.agentId]: applyProgressEvent(cur, ev) };
            });
            const thinkingText = progressEventToThinkingText(ev);
            if (thinkingText) {
              emittedThinking = true;
              yield { kind: 'thinking', index: 0, text: thinkingText };
            }
            // AGY waits on the answer, so the stream holds here until the
            // person decides or the wrapper's own deadline denies it.
            if (ev.event === 'permission_request' && isAutoRole(run.role)) {
              await answerPermissionRequest($, run, ev, answerDir);
            }
          }
        }
      }

      // A canceled turn must not wait for a child that ignores the cancel file;
      // the finally block kills the whole tree instead.
      if (!wasAborted && childStream && childStream.result && typeof childStream.result.then === 'function') {
        procResult = await childStream.result.catch(() => null);
      }

      const trailing = stderrBuf.replace(/\r$/, '').trim();
      if (trailing.startsWith('AGY_PROGRESS:')) {
        try {
          const ev = JSON.parse(trailing.slice('AGY_PROGRESS:'.length).trim());
          if (ev && typeof ev === 'object') {
            await updateRuns($, (runs) => {
              const cur = runs[e.agentId];
              if (!cur) return runs;
              return { ...runs, [e.agentId]: applyProgressEvent(cur, ev) };
            });
          }
        } catch {}
      }
    } finally {
      if (wasAborted || next?.signal?.aborted) {
        wasAborted = true;
        const latestRun = await getRunByAgentId($, e.agentId).catch(() => run);
        await cleanupAbortedRun($, latestRun || run, 'aborted').catch(() => {});
      }
    }

    if (wasAborted) {
      yield { kind: 'stop', stopReason: null, usage: null };
      return {
        turnId: e.turnId,
        index: e.index,
        answer: 'AGY delegation aborted.',
        toolUses: [],
        stopReason: null,
        usage: null,
      };
    }

    const procExitCode = Number.isInteger(procResult?.exitCode)
      ? procResult.exitCode
      : (Number.isInteger(procResult?.code) ? procResult.code : null);
    const procSignal = typeof procResult?.signal === 'string' ? procResult.signal : null;

    /** @type {any} */
    let envelope = null;
    const trimmedOut = stdoutText.trim();
    if (trimmedOut && !stdoutTruncated) {
      try {
        envelope = JSON.parse(trimmedOut);
      } catch {}
    }

    const doneNow = Date.now();
    const detail = summarizeEnvelope(envelope);
    await updateRuns($, (runs) => {
      const cur = runs[e.agentId];
      if (!cur) return runs;
      return {
        ...runs,
        [e.agentId]: {
          ...cur,
          // A force stop from the pane already recorded the run as aborted.
          status: cur.status === 'aborted' ? 'aborted' : (envelope?.ok ? 'done' : 'error'),
          detail,
          phase: 'done',
          activeTool: null,
          agyPid: null,
          conversationId: envelope?.conversation_id || cur.conversationId || null,
          model: envelope?.model || cur.model || null,
          transport: envelope?.provenance?.transport || cur.transport || null,
          mode: envelope?.mode || cur.mode || null,
          durationMs: Number.isFinite(envelope?.duration_ms) ? envelope.duration_ms : cur.durationMs,
          exitCode: Number.isInteger(envelope?.exit_code)
            ? envelope.exit_code
            : (procExitCode ?? cur.exitCode),
          updatedAt: doneNow,
        },
      };
    });

    const answer = stdoutTruncated
      ? `AGY response exceeded the ${MAX_STREAM_TEXT_CHARS}-character Mod limit. The run finished without a deliverable report. Check /agy-runs before retrying with a smaller output scope.`
      : formatEnvelopeAnswer(envelope, stdoutText, stderrText, procExitCode, procSignal);
    // No Claude request was made; the turn costs zero Anthropic tokens, attributed
    // to the model the engine named for the step.
    const zeroUsage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      model: e.model,
    };
    return yield* deliverReport(e, answer, zeroUsage, emittedThinking ? 1 : 0);
  }).catch(async function* ($, e, next) {
    const run = await getRunByAgentId($, e.agentId).catch(() => null);
    if (!run) {
      // The step already ran next(e) for a non-AGY agent. Re-throw its error so
      // the engine's retry/abort handling sees the failure instead of a
      // fabricated end_turn answer.
      if (NEXTED_STEP_EVENTS.has(e)) {
        throw next?.error ?? new Error('Subagent step failed');
      }
      return yield* next(e);
    }
    const isAborted = Boolean(next?.signal?.aborted || next?.error?.kind === 'abort');
    await cleanupAbortedRun($, run, isAborted ? 'aborted' : 'error').catch(() => {});
    if (isAborted) {
      yield { kind: 'stop', stopReason: null, usage: null };
      return {
        turnId: e.turnId,
        index: e.index,
        answer: 'AGY delegation aborted.',
        toolUses: [],
        stopReason: null,
        usage: null,
      };
    }
    const msg = next?.error?.message || 'AGY delegation hook failed.';
    const answer = `AGY delegation error: ${msg}`;
    return yield* deliverReport(e, answer, null);
  });

  // 7. Live UI Observability: transcript pane, ToolUse, Spinner, ToolResult
  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE_ID) return next(e);
    const elements = $.ui.resolve(e);
    if (!elements || typeof elements.Box !== 'function' || typeof elements.Text !== 'function') return next(e);
    const layout = paneLayout(e.props);
    const runs = await readRuns($);
    const selected = layout.glance ? null : await readSelectedRunId($);
    const run = selected ? runs[selected] : null;
    if (run && typeof run === 'object') return renderRunDetail(elements, run, layout);
    return renderPaneOverview(elements, runs, layout);
  });

  // Buttons of the run pane: details, back, cancel, force stop and resume.
  on('ui.press', { requestId: PANE_ID }, async ($, e, next) => {
    const handled = await handlePanePress($, e);
    return handled ? { element: e.element } : next(e);
  }).catch(() => undefined);

  on('ui.render', { component: 'ToolUse', props: { tool: 'Agent' } }, async ($, e, next) => {
    const toolUseId = e.props?.tool_use_id || e.requestId;
    const run = await getRunByToolUseId($, toolUseId);
    if (!run) return next(e);
    const inner = await next(e);
    return renderWrappedElement($, e, inner, buildToolUseBadge(run));
  });

  on('ui.render', { component: 'Spinner' }, async ($, e, next) => {
    const run = await getRunByAgentId($, e.requestId);
    if (!run) return next(e);
    return next({
      ...e,
      props: {
        ...e.props,
        message: buildSpinnerMessage(run),
        suffix: '...',
      },
    });
  });

  on('ui.render', { component: 'ToolResult', props: { tool: 'Agent' } }, async ($, e, next) => {
    const toolUseId = e.props?.tool_use_id || e.requestId;
    const run = await getRunByToolUseId($, toolUseId);
    if (!run) return next(e);
    const inner = await next(e);
    return renderWrappedElement($, e, inner, buildToolResultFooter(run));
  });

  // 8. Zero-Orphan Windows Cleanup on turn abort & session end
  on('turn.complete', { agentId: /.+/ }, async ($, e, next) => {
    if (e.isAborted === true) {
      const run = await getRunByAgentId($, e.agentId);
      if (run) {
        await cleanupAbortedRun($, run, 'aborted');
      }
    }
    return next(e);
  });

  on('session.end', async ($, e, next) => {
    await cleanupAllActiveRuns($);
    return next(e);
  });
}
