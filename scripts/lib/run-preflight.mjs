import fs from 'node:fs';
import path from 'node:path';
import {
  evaluateAutoSupport,
  loadAutoAvailability,
  loadCliCapabilities,
  readAgyVersion,
} from './binary.mjs';
import { DOCTOR_HINT, EXIT, fail } from './cli.mjs';
import { getModelCatalog } from './cmd-models.mjs';
import { CREDENTIAL_PATHS } from './containment/state-dirs.mjs';
import { validateDirectoryPath, validateFilePath } from './host-env.mjs';
import { acquireConversationLock, isConversationId, listRuns } from './journal.mjs';
import { parseModelFamilyAlias, reconcileModelAndEffort, resolveModelAlias } from './models.mjs';
import { loadClaudePermissions } from './permissions.mjs';
import { syncLooserThan, tighterBudget } from './plugin-config.mjs';
import { collectGitDiffContext, redactSecrets } from './review.mjs';
import { isTestIsolation } from './util.mjs';

// Fills every run option the command line left unset from the layered plugin
// configuration.
export function applyPluginDefaults(opts, pluginCfg, preWarnings) {
  applyContainmentDefault(opts, pluginCfg);
  applyBudgetDefaults(opts, pluginCfg, preWarnings);
  applyPolicyFloors(opts, pluginCfg);
  if (!opts.explicit.model && pluginCfg.resolved.default_model) {
    opts.model = pluginCfg.resolved.default_model;
  }
  if (!opts.explicit.effort && pluginCfg.resolved.default_effort) {
    // An explicit model may already name its effort. The configured default
    // applies only when the model leaves effort open; a model that encodes a
    // different level wins over the default, while an explicit --effort still
    // conflicts.
    const defaultRec = opts.model
      ? reconcileModelAndEffort(opts.model, pluginCfg.resolved.default_effort)
      : { conflict: false };
    if (defaultRec.conflict) {
      preWarnings.push(
        `Ignored default_effort "${pluginCfg.resolved.default_effort}" because model "${opts.model}" encodes a different effort`,
      );
    } else {
      opts.effort = pluginCfg.resolved.default_effort;
    }
  }
  if (!opts.explicit.transport) {
    opts.transport = pluginCfg.resolved.default_transport;
  }
  if (!opts.explicit.timeout && pluginCfg.parsed.timeout) {
    opts.timeout = pluginCfg.parsed.timeout;
  }
  if (!opts.explicit.stallTimeout) {
    opts.stallTimeout = pluginCfg.parsed.stall_timeout;
  }
  if (!opts.explicit.digestWarnChars) {
    opts.digestWarnChars = pluginCfg.parsed.digest_warn_chars;
  }
  if (!opts.explicit.redact) {
    opts.redact = pluginCfg.resolved.default_redact;
  }
  if (!opts.explicit.noJournal) {
    opts.noJournal = !pluginCfg.resolved.default_journal;
  }
  if (!opts.explicit.agent && pluginCfg.resolved.default_agent) {
    opts.agent = pluginCfg.resolved.default_agent;
  }
  if (!opts.explicit.autoRoute) {
    opts.autoRoute = pluginCfg.resolved.auto_route ?? 'flag';
  }
  if (!opts.explicit.answerTimeout && Number.isInteger(pluginCfg.parsed.permission_answer_timeout)) {
    opts.answerTimeout = pluginCfg.parsed.permission_answer_timeout;
  }
}

// Containment configured in user settings or CLAUDE_PLUGIN_OPTION_CONTAINMENT
// applies to every run. A caller's --contain bwrap adds it; --contain
// off cannot remove it, so a configured boundary is never dropped by the
// agent that starts the run.
function applyContainmentDefault(opts, pluginCfg) {
  const configured = pluginCfg.resolved.containment ?? 'off';
  if (!opts.explicit.contain) {
    opts.contain = configured;
  } else if (opts.contain === 'off' && configured !== 'off') {
    fail(
      `--contain off cannot lower containment "${configured}" set in the plugin configuration. Hint: Change containment in user settings or CLAUDE_PLUGIN_OPTION_CONTAINMENT.`,
      EXIT.USAGE_ERROR,
      'USAGE_ERROR',
    );
  }
}

// Client enforcement and permission sync configured in user settings or
// CLAUDE_PLUGIN_OPTION_* are floors for every run: a flag may tighten them
// but not lower them, so neither the caller nor flags passed through an
// orchestration command can drop a policy the user set. A lower flag is
// kept only where it loosens nothing: --enforce agy on a read-only run,
// which is enforced through AGY --settings and never runs under client
// enforcement; and --sync-claude-permissions off under client enforcement,
// which applies the Claude Code rules itself.
function applyPolicyFloors(opts, pluginCfg) {
  const usage = (/** @type {string} */ msg) => fail(msg, EXIT.USAGE_ERROR, 'USAGE_ERROR');
  const enforcement = pluginCfg.resolved.enforcement ?? 'agy';
  if (!opts.explicit.enforce) {
    opts.enforce = enforcement;
  } else if (opts.enforce !== 'client' && enforcement === 'client' && !opts.readOnly) {
    usage(`--enforce ${opts.enforce} cannot lower enforcement "client" set in the plugin configuration. Hint: Drop --enforce, or change enforcement in user settings or CLAUDE_PLUGIN_OPTION_ENFORCEMENT.`);
  }
  const sync = pluginCfg.resolved.sync_claude_permissions ?? 'off';
  if (!opts.explicit.syncClaudePermissions) {
    opts.syncClaudePermissions = sync;
  } else if (syncLooserThan(opts.syncClaudePermissions, sync)) {
    const offAllowed = opts.syncClaudePermissions === 'off' && opts.enforce === 'client' && !opts.readOnly;
    if (!offAllowed) {
      usage(`--sync-claude-permissions ${opts.syncClaudePermissions} cannot lower sync_claude_permissions "${sync}" set in the plugin configuration. Hint: Drop the flag, or change sync_claude_permissions in user settings or CLAUDE_PLUGIN_OPTION_SYNC_CLAUDE_PERMISSIONS.`);
    }
  }
}

// Configured budgets are ceilings (max_tokens, max_cost) and a floor
// (min_quota) for every run. A flag can tighten them but not loosen
// them, so the agent that starts a run cannot raise a budget the user set.
function applyBudgetDefaults(opts, pluginCfg, preWarnings) {
  /** @type {Array<[string, string, string, 'min' | 'max']>} */
  const pairs = [
    ['maxTokens', 'max_tokens', '--max-tokens', 'min'],
    ['maxCost', 'max_cost', '--max-cost', 'min'],
    ['minQuota', 'min_quota', '--min-quota', 'max'],
  ];
  for (const [optKey, cfgKey, flag, direction] of pairs) {
    const configured = pluginCfg.parsed?.[cfgKey] ?? null;
    const requested = opts[optKey];
    const effective = tighterBudget(requested, configured, direction);
    if (requested !== null && configured !== null && effective !== requested) {
      preWarnings.push(`${flag} ${requested} is looser than the configured ${cfgKey} ${configured}; the configured budget applies`);
    }
    opts[optKey] = effective;
  }
}

// Client enforcement runs AGY's ACP `default` mode and decides every request
// AGY raises, so it needs ACP and does not combine with read-only modes or
// permission sync. A configured value yields to an explicit flag; two
// explicit flags that disagree are a usage error.
export function resolveEnforcement(opts, preWarnings) {
  if (opts.enforce === 'client') {
    if (opts.readOnly) {
      if (opts.explicit.enforce) {
        fail('--enforce client cannot be combined with --read-only, --isolated or --diff; read-only runs are enforced through AGY --settings.', EXIT.USAGE_ERROR, 'USAGE_ERROR');
      }
      opts.enforce = 'agy';
    } else {
      if (opts.transport !== 'acp') {
        if (opts.explicit.transport) {
          fail('--enforce client requires --transport acp: only ACP lets the client answer AGY permission requests.', EXIT.USAGE_ERROR, 'USAGE_ERROR');
        }
        opts.transport = 'acp';
      }
      if (opts.syncClaudePermissions !== 'off') {
        if (opts.explicit.syncClaudePermissions) {
          fail('--enforce client cannot be combined with --sync-claude-permissions; client enforcement applies the Claude Code rules itself.', EXIT.USAGE_ERROR, 'USAGE_ERROR');
        }
        preWarnings.push('Ignored sync_claude_permissions: client enforcement applies the Claude Code rules itself');
        opts.syncClaudePermissions = 'off';
      }
    }
  }
  if (opts.allowUnsandboxed && opts.enforce !== 'client') {
    preWarnings.push('--allow-unsandboxed applies only to --enforce client and was ignored');
    opts.allowUnsandboxed = false;
  }
  if (opts.autoRoute === 'settings' && (opts.transport === 'acp' || opts.readOnly) && opts.explicit.autoRoute) {
    preWarnings.push('--auto-route settings applies only to stream-json Auto runs and was ignored');
  }
}

// Checked after config merges so --transport acp from userConfig/settings
// cannot carry read-only, isolated, diff, or permission-sync into a transport
// that cannot apply AGY's --settings policy.
export function assertAcpTransportPolicy(opts) {
  if (opts.transport === 'acp' && (opts.readOnly || opts.syncClaudePermissions !== 'off')) {
    const acpSource = opts.explicit.transport
      ? 'explicit --transport acp flag'
      : 'userConfig / CLAUDE_PLUGIN_OPTION_DEFAULT_TRANSPORT';
    fail(
      `ACP transport cannot enforce the --settings-based read-only or permission-sync policy (transport set via ${acpSource}). Hint: Pass --transport stream-json for --read-only, --isolated, --diff, or --sync-claude-permissions.`,
      EXIT.USAGE_ERROR,
      'USAGE_ERROR',
    );
  }
}

// AGY's ACP session reports token usage only in the prompt result, after
// the turn has ended (agy 1.5.25 sent no usage update during the turn), so
// a token or cost budget could not stop an ACP run. Checked once the
// transport is final, so a configured default_transport or client
// enforcement cannot carry a budget into ACP.
export function assertBudgetTransport(opts) {
  if (opts.transport !== 'acp' || (opts.maxTokens === null && opts.maxCost === null)) return;
  const which = [opts.maxTokens !== null ? `--max-tokens ${opts.maxTokens}` : null, opts.maxCost !== null ? `--max-cost ${opts.maxCost}` : null].filter(Boolean).join(' and ');
  const hint = opts.enforce === 'client'
    ? 'Client enforcement runs over ACP, so it cannot be combined with a token or cost budget; clear max_tokens and max_cost, or use enforcement agy for budgeted runs.'
    : 'Hint: Use --transport stream-json, which reports usage after every step.';
  fail(
    `AGY reports ACP token usage only when the turn has ended, so ${which} could not stop the run; it was refused rather than run without the budget. ${hint}`,
    EXIT.USAGE_ERROR,
    'USAGE_ERROR',
  );
}

export function loadSyncedPermissions(opts, absCwd, homeDir, preWarnings) {
  if (opts.syncClaudePermissions === 'off') return null;
  const effPlatform = /** @type {NodeJS.Platform} */ ((isTestIsolation(process.env) && process.env.AGY_TEST_PLATFORM)
    ? process.env.AGY_TEST_PLATFORM
    : process.platform);
  const syncedPerms = loadClaudePermissions({
    cwd: absCwd,
    env: process.env,
    homeDir,
    mode: opts.syncClaudePermissions,
    readOnly: opts.readOnly,
    includeProjectSettings: !opts.isolated,
    platform: effPlatform,
    expandRoots: [absCwd, ...opts.addDirs],
  });
  // A user or managed settings file that exists but cannot be read may hold
  // deny rules; the run does not start without them.
  if (syncedPerms.errors.length > 0) {
    fail(`${syncedPerms.errors.join('; ')}. Permission sync does not run without these rules. Hint: Fix or remove the file.`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
  }
  if (syncedPerms.warnings.length > 0) {
    preWarnings.push(...syncedPerms.warnings);
  }
  if (syncedPerms.ask.length > 0 && !opts.readOnly) {
    preWarnings.push('Synced Claude ask rules act as deny rules in this run: headless Auto has nobody to approve the action. Use --enforce client to be asked.');
  }
  return syncedPerms;
}

export function reconcileRequestedEffort(opts, preWarnings) {
  if (!opts.model) return;
  const rec = reconcileModelAndEffort(opts.model, opts.effort);
  if (rec.conflict) fail(rec.error, EXIT.USAGE_ERROR, 'USAGE_ERROR');
  opts.model = rec.model;
  opts.effort = rec.effort;
  if (rec.note) preWarnings.push(rec.note);
}

// Points --resume-last at the last journaled conversation for the workspace.
// Returns the provenance label for the envelope, or null when not requested.
export function resolveResumeLast(opts, cacheDir, absCwd, preWarnings) {
  if (!opts.resumeLast) return null;
  // A session id only means something to the CLI that created it, so an
  // entry whose provider field names another CLI is skipped. Entries without
  // the field are AGY runs.
  const lastEntry = cacheDir
    ? listRuns(cacheDir, { cwd: absCwd, limit: Infinity }).find((e) => {
      const cid = e.conversation_id ?? e.conversationId;
      return (e.provider ?? 'agy') === 'agy' && typeof cid === 'string' && cid.trim().length > 0;
    }) ?? null
    : null;
  const lastId = lastEntry?.conversation_id ?? lastEntry?.conversationId ?? null;
  if (!lastId) {
    fail(
      `No previous conversation found for --resume-last in ${absCwd}. Hint: Run a task in this directory with journaling enabled first, or pass --resume <conversation_id>.`,
      EXIT.USAGE_ERROR,
      'USAGE_ERROR',
    );
  }
  // The id is passed to the CLI as an argument; a journal entry that was
  // edited or written by another build is refused rather than skipped, so an
  // older conversation is never resumed in its place.
  if (!isConversationId(lastId)) {
    fail(
      `The last journaled conversation for --resume-last in ${absCwd} has an id that is not a valid conversation id, so it was not resumed. Hint: Pass --resume <conversation_id>.`,
      EXIT.USAGE_ERROR,
      'USAGE_ERROR',
    );
  }
  opts.resume = lastId;
  const currentMode = opts.readOnly ? 'read-only' : 'auto';
  if (lastEntry?.mode && lastEntry.mode !== currentMode) {
    preWarnings.push(
      `--resume-last is resuming conversation "${lastId}" in "${currentMode}" mode, whereas the prior run used "${lastEntry.mode}" mode`,
    );
  }
  return 'resume-last';
}

export function acquireResumeLock(resumeId, lockDir) {
  if (!resumeId || !lockDir) return null;
  const convLock = acquireConversationLock(lockDir, resumeId);
  if (!convLock.acquired) {
    fail(
      `Conversation "${resumeId}" is already active (PID ${convLock.ownerPid ?? 'unknown'}, started ${convLock.startedAt ?? 'unknown'})`,
      EXIT.USAGE_ERROR,
      'USAGE_ERROR',
    );
  }
  return convLock;
}

// Resolves a model alias or family name against the model catalog.
export function resolveRequestedModel(opts, { resolved, cleanEnv, cacheDir, homeDir }, preWarnings) {
  const familyRequest = parseModelFamilyAlias(opts.model);
  const catalog = getModelCatalog(resolved, cleanEnv, cacheDir, homeDir, {
    cacheOnly: !familyRequest,
  });
  if (catalog && !catalog.ok) fail(catalog.error, catalog.exit_code, catalog.status);
  if (!catalog) return;
  const aliasRes = resolveModelAlias(opts.model, catalog.models, { effort: opts.effort });
  if (familyRequest && !aliasRes.matched) {
    fail(`AGY model family "${opts.model}" was not found in the model catalog. Run /agy-models --refresh to see available models.`, EXIT.MODEL_UNAVAILABLE, 'MODEL_UNAVAILABLE');
  }
  if (!aliasRes.matched) return;
  const resolvedName = aliasRes.id || aliasRes.name;
  if (!resolvedName || resolvedName === opts.model) return;
  preWarnings.push(`Resolved model "${opts.model}" -> "${resolvedName}" (${aliasRes.matchType})`);
  opts.model = resolvedName;
  if (opts.effort) {
    const rec2 = reconcileModelAndEffort(opts.model, opts.effort);
    if (rec2.conflict) fail(rec2.error, EXIT.USAGE_ERROR, 'USAGE_ERROR');
    opts.model = rec2.model;
    opts.effort = rec2.effort;
    if (rec2.note) preWarnings.push(rec2.note);
  }
}

// Refuses a CLI build or host that cannot hold Auto mode. Returns the raw
// version string for provenance. Client enforcement runs AGY's default mode
// with its terminal sandbox, which needs the same host support as Auto; with
// `sandbox: 'optional'` (--allow-unsandboxed) a missing sandbox is a warning.
/**
 * @param {{ resolved: { command: string, prefixArgs: string[], displayPath: string }, cleanEnv: NodeJS.ProcessEnv, cacheDir: string | null, homeDir: string }} probeCtx
 * @param {string[]} preWarnings
 * @param {{ sandbox?: 'optional' | 'required' | null }} [options]
 * @returns {string | null}
 */
export function checkAutoPreflight({ resolved, cleanEnv, cacheDir, homeDir }, preWarnings, { sandbox = null } = {}) {
  const refuse = (/** @type {string} */ reason) => {
    if (sandbox === 'optional') {
      preWarnings.push(`AGY's terminal sandbox is unavailable, so commands run unsandboxed (--allow-unsandboxed): ${reason}`);
      return;
    }
    const text = sandbox === 'required'
      ? `Client enforcement needs AGY's terminal sandbox, which this host or CLI cannot provide: ${reason} Hint: Pass --allow-unsandboxed to run commands unsandboxed under the client policy.`
      : reason;
    fail(text, EXIT.AUTO_UNAVAILABLE, 'AUTO_UNAVAILABLE');
  };
  const { version, verRes, viaHelp } = readAgyVersion(resolved, cleanEnv, 10000);
  if (verRes.error?.code === 'ENOENT') fail(verRes.error.message, EXIT.AGY_MISSING, 'AGY_MISSING');
  if (!version) {
    const detail = (verRes.stderr || verRes.stdout || '').trim() || verRes.error?.message || verRes.status;
    fail(`agy --version failed: ${detail}. Hint: ${DOCTOR_HINT}`, EXIT.AUTO_UNAVAILABLE, 'AUTO_UNAVAILABLE');
  }
  if (viaHelp) preWarnings.push('agy --version was rejected; version read from agy --help');
  const support = evaluateAutoSupport(version);
  if (!support.supported) refuse(support.reason);
  const autoProbe = loadAutoAvailability(resolved, cleanEnv, cacheDir, homeDir);
  if (autoProbe && autoProbe.auto_available === false) {
    const reason = autoProbe.auto_reason || 'Auto mode reported unavailable by agy /config';
    refuse(`${reason}. Hint: ${DOCTOR_HINT} Or use --read-only.`);
  }
  return version.raw;
}

// Whether `agy acp` can be launched with --sandbox for client enforcement.
// A build without the flag fails closed unless the sandbox is optional
// (--allow-unsandboxed); a skipped capability probe launches with the flag.
export function checkSandboxCapability({ resolved, cleanEnv, cacheDir, homeDir }, sandbox, preWarnings) {
  const capabilities = loadCliCapabilities(resolved, cleanEnv, cacheDir, homeDir);
  if (!capabilities || capabilities.has_sandbox !== false) return true;
  if (sandbox === 'optional') {
    preWarnings.push('This agy build does not expose --sandbox, so commands run unsandboxed (--allow-unsandboxed)');
    return false;
  }
  fail(
    "Client enforcement needs AGY's terminal sandbox, but this agy build does not expose --sandbox. Hint: Upgrade agy, or pass --allow-unsandboxed to run commands unsandboxed under the client policy.",
    EXIT.AUTO_UNAVAILABLE,
    'AUTO_UNAVAILABLE',
  );
  return false;
}

export function checkSettingsCapability({ resolved, cleanEnv, cacheDir, homeDir }) {
  const capabilities = loadCliCapabilities(resolved, cleanEnv, cacheDir, homeDir);
  if (capabilities && !capabilities.help_ok) {
    fail(
      'Could not read `agy --help`, so --settings support cannot be confirmed for read-only or permission-sync mode. Fix the CLI installation, or set CLAUDE_AGY_SKIP_CAPABILITY_PROBE=1 if this build is known to support --settings.',
      EXIT.CLI_FLAG_ERROR,
      'CLI_FLAG_ERROR',
    );
  }
  if (capabilities && !capabilities.has_settings) {
    fail(
      'This agy build does not expose --settings; read-only and permission-sync modes require it to set write/command gating. Upgrade agy or run without those modes.',
      EXIT.CLI_FLAG_ERROR,
      'CLI_FLAG_ERROR',
    );
  }
}

// Prefixes the prompt with the repository diff for --diff and summarizes what
// the diff context contains.
export function buildDiffPrompt(opts, absCwd, cleanEnv, promptText, preWarnings) {
  let diffCtx;
  try {
    diffCtx = collectGitDiffContext({ cwd: absCwd, baseRef: opts.diffBaseRef, gitEnv: cleanEnv });
  } catch (err) {
    fail(err?.message || String(err), EXIT.USAGE_ERROR, 'USAGE_ERROR');
  }
  if (diffCtx.git_missing) {
    fail('git is not installed or not found on PATH (--diff requires git)', EXIT.USAGE_ERROR, 'USAGE_ERROR');
  }
  if (!diffCtx.is_git_repo) {
    fail(`--diff requires --cwd to be inside a git repository: ${absCwd}`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
  }
  const diffSummary = {
    included_untracked_count: diffCtx.included_untracked.length,
    skipped_count: diffCtx.skipped_files.length,
    truncated: Boolean(diffCtx.truncated),
    bytes: diffCtx.bytes,
  };
  if (!diffCtx.diff_text && !diffCtx.skipped_files.length) {
    preWarnings.push('No git diff changes detected');
  }
  if (diffCtx.truncated) {
    preWarnings.push('Repository diff context was truncated to fit byte budget');
  }
  if (diffCtx.skipped_files.length > 0) {
    preWarnings.push(`Skipped ${diffCtx.skipped_files.length} file(s) while building --diff context`);
  }
  const diffTag = diffCtx.base_ref ? `<diff base="${diffCtx.base_ref}">` : '<diff>';
  const diffBlock = [
    '<repository_context>',
    diffTag,
    redactSecrets(diffCtx.diff_text).text || (diffCtx.skipped_files.length ? '(all changed files were skipped)' : '(no changes detected)'),
    '</diff>',
    '</repository_context>',
  ].join('\n');
  return { effectivePrompt: `${diffBlock}\n\n${promptText}`, diffSummary };
}

const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

function isInsideCredentialDir(realFilePath, homeDir) {
  if (!homeDir) return false;
  const norm = (p) => (process.platform === 'win32' ? p.replace(/\\/g, '/').toLowerCase() : p.replace(/\\/g, '/')).replace(/\/+$/, '');
  const target = norm(realFilePath);
  const resolvedHome = path.resolve(homeDir);
  const homes = new Set([resolvedHome]);
  try {
    homes.add(fs.realpathSync(resolvedHome));
  } catch {
    // homeDir may not exist in synthetic calls.
  }
  const candidates = new Set();
  for (const base of homes) {
    for (const rel of CREDENTIAL_PATHS) {
      const joined = path.resolve(base, rel);
      candidates.add(norm(joined));
      try {
        candidates.add(norm(fs.realpathSync(joined)));
      } catch {
        // Missing credential path; lexical check still applies.
      }
    }
  }
  for (const credPath of candidates) {
    if (!credPath) continue;
    if (target === credPath || target.startsWith(`${credPath}/`)) return true;
  }
  return false;
}

/**
 * Validate `--image <path>` attachments, ensure out-of-workspace parent dirs
 * are granted via `absAddDirs` (refused under `--isolated`), and return the
 * `@path` prompt prefix AGY print mode understands.
 * @param {string[]} images
 * @param {string} absCwd
 * @param {string[]} absAddDirs
 * @param {{ isolated?: boolean }} opts
 * @param {string} homeDir
 * @param {string[]} preWarnings
 */
export function prepareImageAttachments(images, absCwd, absAddDirs, opts, homeDir, preWarnings) {
  if (!Array.isArray(images) || images.length === 0) {
    return { promptPrefix: '', attachments: [] };
  }
  const cwdReal = (() => {
    try { return fs.realpathSync(absCwd); } catch { return path.resolve(absCwd); }
  })();
  const normCmp = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const cwdNorm = normCmp(cwdReal);
  const seenAddDirs = new Set(absAddDirs.map((d) => normCmp(d)));
  const refs = [];
  const attachments = [];

  for (const raw of images) {
    if (typeof raw !== 'string' || !raw.trim() || /[\r\n\0]/.test(raw)) {
      fail('Invalid --image path: must be a non-empty single-line path.', EXIT.USAGE_ERROR, 'USAGE_ERROR');
    }
    const candidate = path.isAbsolute(raw.trim()) ? raw.trim() : path.resolve(absCwd, raw.trim());
    const absPath = validateFilePath(candidate, '--image');
    const ext = path.extname(absPath).toLowerCase();
    if (!ALLOWED_IMAGE_EXTS.has(ext)) {
      fail(`Unsupported --image extension "${ext || '(none)'}": expected one of ${[...ALLOWED_IMAGE_EXTS].join(', ')}.`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
    }
    let stat;
    try {
      stat = fs.lstatSync(absPath);
    } catch {
      fail(`--image file does not exist: ${absPath}`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
    }
    let realPath;
    try {
      realPath = fs.realpathSync(absPath);
    } catch {
      fail(`--image path cannot be resolved: ${absPath}`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
    }
    if (stat.isDirectory()) {
      fail(`--image path is a directory, not a file: ${absPath}`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
    }
    let realStat;
    try {
      realStat = fs.statSync(realPath);
    } catch {
      fail(`--image file cannot be read: ${absPath}`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
    }
    if (!realStat.isFile()) {
      fail(`--image path is not a regular file: ${absPath}`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
    }
    if (realStat.size > MAX_IMAGE_BYTES) {
      fail(`--image file exceeds 20 MiB limit (${realStat.size} bytes): ${absPath}`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
    }
    if (isInsideCredentialDir(realPath, homeDir)) {
      fail(`Refusing --image inside credential location: ${realPath}`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
    }

    const rel = path.relative(cwdReal, realPath);
    const insideCwd = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    if (opts.isolated && !insideCwd) {
      fail(`--image must lie inside --cwd when --isolated is set: ${absPath}`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
    }

    let ref;
    if (insideCwd) {
      ref = `@${rel.replace(/\\/g, '/')}`;
    } else {
      const parentDir = validateDirectoryPath(path.dirname(realPath), '--image parent directory');
      const parentNorm = normCmp(parentDir);
      if (parentNorm !== cwdNorm && !seenAddDirs.has(parentNorm)) {
        absAddDirs.push(parentDir);
        seenAddDirs.add(parentNorm);
        preWarnings.push(`Added --image parent directory via --add-dir: ${parentDir}`);
      }
      ref = `@${realPath.replace(/\\/g, '/')}`;
    }
    refs.push(ref);
    attachments.push({ path: realPath, ref, bytes: realStat.size });
  }

  return { promptPrefix: `${refs.join(' ')}\n\n`, attachments };
}
