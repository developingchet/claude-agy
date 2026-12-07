import fs from 'node:fs';
import { fail } from './cli.mjs';
import { assertNotPrivateFile } from './context/workspace-fs.mjs';
import { validateFilePath } from './host-env.mjs';
import {
  AUTO_ROUTE_LEVELS,
  EFFORT_LEVELS,
  ENFORCEMENT_LEVELS,
  MAX_TIMEOUT_SECONDS,
  SYNC_PERMISSIONS_LEVELS,
  TRANSPORT_LEVELS,
  normalizeTimeout,
  tighterBudget,
  validateAnswerTimeout,
  validateContainment,
  validateCostBudget,
  validateEnumOption,
  validateNonFlagString,
  validateNonNegInt,
  validateQuotaPercent,
  validateTokenBudget,
} from './plugin-config.mjs';
import { normPath } from './util.mjs';
import { PROVIDER_IDS, forbiddenFlagProviders } from './providers/forbidden-flags.mjs';

export const READ_ONLY_SETTINGS = JSON.stringify({
  agentMode: '',
  allowNonWorkspaceAccess: false,
  toolPermission: 'request-review',
  permissions: { allow: [], ask: ['write_file(*)', 'command(*)'] },
});

export const READ_ONLY_URL_SETTINGS = JSON.stringify({
  agentMode: '',
  allowNonWorkspaceAccess: false,
  toolPermission: 'request-review',
  permissions: { allow: ['read_url(*)'], ask: ['write_file(*)', 'command(*)'] },
});

const DEFAULT_DIFF_PROMPT = 'Review the attached repository diff for bugs, edge cases, and regressions.';
const DEFAULT_DIGEST_WARN_CHARS = 12000;
const DIFF_BASE_REF_RE = /^[A-Za-z0-9._/@~^-]+$/;

/**
 * Options of one `run`, from its flags; plugin defaults and the preflight
 * fill in what the flags leave open.
 *
 * @typedef {object} RunOptions
 * @property {string | null} prompt
 * @property {string | null} promptFile
 * @property {boolean} stdin
 * @property {string} cwd
 * @property {string[]} addDirs
 * @property {string | null} model
 * @property {string | null} effort
 * @property {string | null} agent
 * @property {string} syncClaudePermissions  off, deny-ask or all
 * @property {string | null} resume
 * @property {boolean} resumeLast
 * @property {boolean} readOnly
 * @property {boolean} explicitAuto
 * @property {boolean} allowUrl
 * @property {boolean} diff
 * @property {string | null} diffBaseRef
 * @property {boolean} isolated
 * @property {string | null} progressFile
 * @property {boolean} streamProgress
 * @property {string | null} cancelFile
 * @property {number} digestWarnChars
 * @property {boolean} redact
 * @property {boolean} nonceFence
 * @property {string} transport  stream-json or acp
 * @property {boolean} noJournal
 * @property {ReturnType<typeof normalizeTimeout> | null} timeout
 * @property {number} stallTimeout  seconds; 0 for none
 * @property {string | null} jsonSchema
 * @property {string | null} outputFile
 * @property {boolean} allowSlashCommands
 * @property {boolean} disableSlashCommands
 * @property {boolean} noGitDiff
 * @property {boolean} pretty
 * @property {string} enforce  agy or client
 * @property {string} autoRoute  flag or settings
 * @property {string | null} answerDir
 * @property {number} answerTimeout  seconds
 * @property {boolean} allowUnsandboxed
 * @property {string} provider
 * @property {string} contain  off or bwrap
 * @property {number | null} maxTokens
 * @property {number | null} maxCost
 * @property {number | null} minQuota
 * @property {boolean} requireQuota
 * @property {number} [salvageTimeoutMs]  Grace after a result event before the turn is salvaged.
 * @property {Record<string, boolean>} explicit  Options given on the command line, so defaults leave them alone.
 */

/**
 * @param {string[]} argv
 * @returns {RunOptions}
 */
export function parseRunArgs(argv) {
  /** @type {RunOptions} */
  const opts = {
    prompt: null, promptFile: null, stdin: false, cwd: process.cwd(), addDirs: [],
    model: null, effort: null, agent: null, syncClaudePermissions: 'off', resume: null, resumeLast: false,
    readOnly: false, explicitAuto: false, allowUrl: false,
    diff: false, diffBaseRef: null, isolated: false,
    progressFile: null, streamProgress: false, cancelFile: null, digestWarnChars: DEFAULT_DIGEST_WARN_CHARS,
    redact: false, nonceFence: false, transport: 'stream-json', noJournal: false,
    timeout: null, stallTimeout: 900, jsonSchema: null, outputFile: null,
    allowSlashCommands: false, disableSlashCommands: false, noGitDiff: false,
    pretty: false,
    enforce: 'agy', autoRoute: 'flag', answerDir: null, answerTimeout: 120, allowUnsandboxed: false,
    provider: 'agy', contain: 'off',
    maxTokens: null,
    maxCost: null,
    minQuota: null,
    requireQuota: false,
    explicit: {
      provider: false,
      model: false,
      effort: false,
      agent: false,
      syncClaudePermissions: false,
      transport: false,
      timeout: false,
      stallTimeout: false,
      digestWarnChars: false,
      redact: false,
      noJournal: false,
      enforce: false,
      autoRoute: false,
      answerTimeout: false,
      contain: false,
    },
  };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (!tok.startsWith('-')) {
      fail(`Unexpected positional argument: ${tok}. Hint: Pass your prompt with --prompt-file <path>, --stdin, or --prompt <text>.`);
    }
    const eq = tok.indexOf('=');
    const flag = eq === -1 ? tok : tok.slice(0, eq);
    const nextVal = () => {
      if (eq !== -1) return tok.slice(eq + 1);
      if (i + 1 >= argv.length) fail(`Missing value for ${flag}`);
      i += 1;
      return argv[i];
    };
    const noVal = () => { if (eq !== -1) fail(`Flag ${flag} does not accept a value`); };
    if (flag === '--dangerously-skip-permissions' || flag === '--yolo' || flag === '--settings') fail(`Forbidden flag: ${flag}`);
    const bypassOwners = forbiddenFlagProviders(flag);
    if (bypassOwners.length > 0) {
      fail(`Forbidden flag: ${flag} (bypasses the approvals or sandbox of ${bypassOwners.join(', ')}); the wrapper sets each provider's safety flags itself`);
    }
    if (flag === '--mode') {
      const m = nextVal();
      if (m !== 'auto') fail(`Forbidden --mode value "${m}"; only native auto or --read-only is allowed`);
      opts.explicitAuto = true;
      continue;
    }
    switch (flag) {
      case '--prompt': {
        if (opts.prompt !== null) fail('Duplicate --prompt flag');
        const val = nextVal();
        if (eq === -1 && val.startsWith('-')) {
          fail("--prompt value cannot start with '-'; use --prompt=<text> or --prompt-file instead");
        }
        opts.prompt = val;
        break;
      }
      case '--prompt-file': opts.promptFile = nextVal(); break;
      case '--provider': {
        opts.provider = validateEnumOption(nextVal(), '--provider', new Set(PROVIDER_IDS), {
          lowerCase: true,
          hint: `Hint: Expected one of ${PROVIDER_IDS.join(', ')}.`,
        });
        opts.explicit.provider = true;
        break;
      }
      case '--stdin': noVal(); opts.stdin = true; break;
      case '--cwd': opts.cwd = nextVal(); break;
      case '--add-dir': opts.addDirs.push(nextVal()); break;
      case '--model': {
        opts.model = validateNonFlagString(nextVal(), '--model');
        opts.explicit.model = true;
        break;
      }
      case '--effort': {
        opts.effort = validateEnumOption(nextVal(), '--effort', EFFORT_LEVELS, {
          hint: 'Hint: Allowed values are low, medium, high, xhigh, max.',
        });
        opts.explicit.effort = true;
        break;
      }
      case '--agent': {
        opts.agent = validateNonFlagString(nextVal(), '--agent');
        opts.explicit.agent = true;
        break;
      }
      case '--sync-claude-permissions': {
        opts.syncClaudePermissions = validateEnumOption(nextVal(), '--sync-claude-permissions', SYNC_PERMISSIONS_LEVELS, {
          lowerCase: true,
          hint: 'Hint: Expected "off", "deny-ask", or "all".',
        });
        opts.explicit.syncClaudePermissions = true;
        break;
      }
      case '--resume':
      case '--conversation': {
        const id = nextVal();
        if (!id || /\s/.test(id) || id.startsWith('-') || id.includes('\0')) fail(`Invalid conversation ID for ${flag}`);
        if (opts.resume && opts.resume !== id) fail('Conflicting --resume / --conversation IDs');
        opts.resume = id;
        break;
      }
      case '--resume-last': noVal(); opts.resumeLast = true; break;
      case '--read-only': noVal(); opts.readOnly = true; break;
      case '--allow-url': noVal(); opts.allowUrl = true; break;
      case '--diff': {
        if (eq !== -1) {
          const ref = tok.slice(eq + 1).trim();
          if (!ref || ref.startsWith('-') || !DIFF_BASE_REF_RE.test(ref)) {
            fail(`Invalid --diff base-ref: ${ref}`);
          }
          opts.diffBaseRef = ref;
        } else if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
          const ref = argv[i + 1].trim();
          if (!ref || ref.startsWith('-') || !DIFF_BASE_REF_RE.test(ref)) {
            fail(`Invalid --diff base-ref: ${argv[i + 1]}`);
          }
          opts.diffBaseRef = ref;
          i += 1;
        }
        opts.diff = true;
        opts.readOnly = true;
        break;
      }
      case '--isolated': noVal(); opts.isolated = true; opts.readOnly = true; break;
      case '--progress': opts.progressFile = nextVal(); break;
      case '--stream-progress': noVal(); opts.streamProgress = true; break;
      case '--cancel-file': opts.cancelFile = nextVal(); break;
      case '--digest-warn-chars': {
        opts.digestWarnChars = validateNonNegInt(nextVal(), '--digest-warn-chars', { rangeDesc: 'an integer >= 0' });
        opts.explicit.digestWarnChars = true;
        break;
      }
      case '--redact': noVal(); opts.redact = true; opts.explicit.redact = true; break;
      case '--no-redact': noVal(); opts.redact = false; opts.explicit.redact = true; break;
      case '--nonce-fence': noVal(); opts.nonceFence = true; break;
      case '--transport': {
        opts.transport = validateEnumOption(nextVal(), '--transport', TRANSPORT_LEVELS, {
          hint: 'Hint: Expected "stream-json" or "acp".',
        });
        opts.explicit.transport = true;
        break;
      }
      case '--no-journal': noVal(); opts.noJournal = true; opts.explicit.noJournal = true; break;
      case '--journal': noVal(); opts.noJournal = false; opts.explicit.noJournal = true; break;
      case '--timeout': {
        opts.timeout = normalizeTimeout(nextVal());
        opts.explicit.timeout = true;
        break;
      }
      case '--stall-timeout': {
        opts.stallTimeout = validateNonNegInt(nextVal(), '--stall-timeout', {
          max: MAX_TIMEOUT_SECONDS,
          rangeDesc: `an integer 0..${MAX_TIMEOUT_SECONDS} seconds`,
        });
        opts.explicit.stallTimeout = true;
        break;
      }
      case '--enforce': {
        opts.enforce = validateEnumOption(nextVal(), '--enforce', ENFORCEMENT_LEVELS, {
          lowerCase: true,
          hint: 'Hint: Expected "agy" or "client".',
        });
        opts.explicit.enforce = true;
        break;
      }
      case '--auto-route': {
        opts.autoRoute = validateEnumOption(nextVal(), '--auto-route', AUTO_ROUTE_LEVELS, {
          lowerCase: true,
          hint: 'Hint: Expected "flag" or "settings".',
        });
        opts.explicit.autoRoute = true;
        break;
      }
      case '--contain': {
        opts.contain = validateContainment(nextVal(), '--contain');
        opts.explicit.contain = true;
        break;
      }
      // A repeated budget flag keeps the tightest value, so a caller that
      // adds its own limit to forwarded flags can only narrow the run.
      case '--max-tokens':
        opts.maxTokens = tighterBudget(opts.maxTokens, validateTokenBudget(nextVal(), '--max-tokens'), 'min');
        break;
      case '--max-cost':
        opts.maxCost = tighterBudget(opts.maxCost, validateCostBudget(nextVal(), '--max-cost'), 'min');
        break;
      case '--min-quota':
        opts.minQuota = tighterBudget(opts.minQuota, validateQuotaPercent(nextVal(), '--min-quota'), 'max');
        break;
      case '--require-quota': noVal(); opts.requireQuota = true; break;
      case '--answer-dir': opts.answerDir = nextVal(); break;
      case '--allow-unsandboxed': opts.allowUnsandboxed = true; break;
      case '--answer-timeout': {
        opts.answerTimeout = validateAnswerTimeout(nextVal(), '--answer-timeout');
        opts.explicit.answerTimeout = true;
        break;
      }
      case '--json-schema': opts.jsonSchema = nextVal(); break;
      case '--output-file': opts.outputFile = nextVal(); break;
      case '--allow-slash-commands': noVal(); opts.allowSlashCommands = true; break;
      case '--disable-slash-commands': noVal(); opts.disableSlashCommands = true; break;
      case '--no-git-diff': noVal(); opts.noGitDiff = true; break;
      case '--pretty': noVal(); opts.pretty = true; break;
      case '--compact': noVal(); opts.pretty = false; break;
      default: fail(`Unknown flag: ${flag}. Hint: Run "agy.mjs run --help".`);
    }
  }
  const promptSources = Number(opts.prompt !== null) + Number(opts.promptFile !== null) + Number(opts.stdin);
  if (promptSources > 1) fail('Specify only one prompt source: --prompt-file, --stdin, or --prompt');
  if (promptSources === 0 && !opts.diff) {
    fail('Missing prompt input: specify --prompt-file <path>, --stdin, or --prompt <text>. Hint: Run "agy.mjs run --help" for usage.');
  }
  if (opts.prompt !== null) {
    const stripped = opts.prompt.replace(/^\uFEFF/, '');
    if (stripped.includes('\0')) fail('Prompt contains NUL (\\0) byte');
    if (!stripped.trim()) fail('Prompt is empty');
  }
  if (opts.promptFile !== null) assertNotPrivateFile(validateFilePath(opts.promptFile, '--prompt-file'), '--prompt-file');
  if (opts.explicitAuto && opts.readOnly) fail('Cannot combine --mode auto and --read-only');
  if (opts.isolated && opts.addDirs.length > 0) fail('Cannot combine --isolated with --add-dir');
  if (opts.allowUrl && !opts.readOnly) fail('--allow-url requires --read-only');
  if (opts.resumeLast && opts.resume) fail('Cannot combine --resume-last with --resume / --conversation');
  if (opts.allowSlashCommands && opts.disableSlashCommands) fail('Cannot combine --allow-slash-commands and --disable-slash-commands');
  if (opts.outputFile !== null) validateFilePath(opts.outputFile, '--output-file');
  if (opts.progressFile !== null) validateFilePath(opts.progressFile, '--progress');
  if (opts.cancelFile !== null) validateFilePath(opts.cancelFile, '--cancel-file');
  if (opts.answerDir !== null) validateFilePath(opts.answerDir, '--answer-dir');
  return opts;
}

/** @typedef {{ allow?: string[], ask?: string[], deny?: string[] }} PermissionLists */

/**
 * @param {RunOptions} opts
 * @param {string} absCwd
 * @param {string[]} absAddDirs
 * @param {string | null} validatedSchema
 * @param {PermissionLists | null} [syncedPerms]
 * @returns {string[]}
 */
export function buildAgyArgs(opts, absCwd, absAddDirs, validatedSchema, syncedPerms = null) {
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
  if (opts.readOnly) {
    const roSettings = JSON.parse(opts.allowUrl ? READ_ONLY_URL_SETTINGS : READ_ONLY_SETTINGS);
    if (syncedPerms) {
      const mergedAsk = [...new Set([...(roSettings.permissions?.ask || []), ...(syncedPerms.ask || [])])];
      roSettings.permissions = {
        ...(roSettings.permissions || {}),
        allow: roSettings.permissions?.allow || [],
        ask: mergedAsk,
      };
      if (Array.isArray(syncedPerms.deny) && syncedPerms.deny.length > 0) {
        roSettings.permissions.deny = [...new Set(syncedPerms.deny)];
      }
    }
    const settingsStr = syncedPerms && ((syncedPerms.deny?.length || 0) > 0 || (syncedPerms.ask?.length || 0) > 0)
      ? JSON.stringify(roSettings)
      : (opts.allowUrl ? READ_ONLY_URL_SETTINGS : READ_ONLY_SETTINGS);
    args.push('--mode', 'plan', '--settings', settingsStr);
  } else {
    // The settings route asks for Auto through agentMode inside --settings,
    // the documented way around a false --mode auto fallback warning.
    const settingsRoute = opts.autoRoute === 'settings';
    if (!settingsRoute) args.push('--mode', 'auto');
    /** @type {Record<string, unknown>} */
    const settingsObj = settingsRoute ? { agentMode: 'auto' } : {};
    if (syncedPerms) {
      /** @type {PermissionLists} */
      const permObj = {};
      if (Array.isArray(syncedPerms.allow) && syncedPerms.allow.length > 0) {
        permObj.allow = [...new Set(syncedPerms.allow)];
      }
      if (Array.isArray(syncedPerms.ask) && syncedPerms.ask.length > 0) {
        permObj.ask = [...new Set(syncedPerms.ask)];
      }
      if (Array.isArray(syncedPerms.deny) && syncedPerms.deny.length > 0) {
        permObj.deny = [...new Set(syncedPerms.deny)];
      }
      if (Object.keys(permObj).length > 0) settingsObj.permissions = permObj;
    }
    if (Object.keys(settingsObj).length > 0) args.push('--settings', JSON.stringify(settingsObj));
  }
  if (!opts.allowSlashCommands) args.push('--disable-slash-commands');
  const seen = new Set();
  for (const dir of [absCwd, ...absAddDirs]) {
    const k = normPath(dir);
    if (!seen.has(k)) { seen.add(k); args.push('--add-dir', dir); }
  }
  if (opts.model) args.push('--model', opts.model);
  if (opts.effort) args.push('--effort', opts.effort);
  if (opts.agent) args.push('--agent', opts.agent);
  if (opts.resume) args.push('--conversation', opts.resume);
  if (opts.timeout) args.push('--print-timeout', opts.timeout.goDuration);
  if (validatedSchema) args.push('--json-schema', validatedSchema);
  return args;
}

export async function loadPromptText(opts) {
  let raw;
  if (opts.prompt !== null) {
    raw = opts.prompt;
  } else if (opts.promptFile !== null) {
    const absPrompt = assertNotPrivateFile(validateFilePath(opts.promptFile, '--prompt-file'), '--prompt-file');
    try { raw = fs.readFileSync(absPrompt, 'utf8'); }
    catch (err) { fail(`Failed to read --prompt-file: ${err.message}`); }
  } else if (opts.stdin) {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(typeof c === 'string' ? Buffer.from(c, 'utf8') : c);
    raw = Buffer.concat(chunks).toString('utf8');
  } else if (opts.diff) {
    return DEFAULT_DIFF_PROMPT;
  } else {
    fail('Missing prompt input: specify --prompt-file <path>, --stdin, or --prompt <text>');
  }
  const text = raw.replace(/^\uFEFF/, '');
  if (text.includes('\0')) fail('Prompt contains NUL (\\0) byte');
  if (!text.trim()) fail('Prompt is empty');
  return text;
}
