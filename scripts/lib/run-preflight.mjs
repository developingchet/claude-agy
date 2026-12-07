import {
  evaluateAutoSupport,
  loadAutoAvailability,
  loadCliCapabilities,
  readAgyVersion,
} from './binary.mjs';
import { DOCTOR_HINT, EXIT, fail } from './cli.mjs';
import { getModelCatalog } from './cmd-models.mjs';
import { acquireConversationLock, isConversationId, listRuns } from './journal.mjs';
import { parseModelFamilyAlias, reconcileModelAndEffort, resolveModelAlias } from './models.mjs';
import { loadClaudePermissions } from './permissions.mjs';
import { syncLooserThan, tighterBudget } from './plugin-config.mjs';
import { collectGitDiffContext } from './review.mjs';
import { isTestIsolation } from './util.mjs';

// Fills every run option the command line left unset from the layered plugin
// configuration.
export function applyPluginDefaults(opts, pluginCfg, preWarnings) {
  if (!opts.explicit.provider && pluginCfg.resolved.default_provider) {
    opts.provider = pluginCfg.resolved.default_provider;
  }
  applyContainmentDefault(opts, pluginCfg);
  applyBudgetDefaults(opts, pluginCfg, preWarnings);
  applyPolicyFloors(opts, pluginCfg);
  if (opts.provider !== 'agy') {
    applyNonAgyDefaults(opts, pluginCfg);
    return;
  }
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
// applies to every provider. A caller's --contain bwrap adds it; --contain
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
// enforcement; --sync-claude-permissions off for another provider, which
// cannot apply synced rules (applyProviderPolicy refuses them); and
// --sync-claude-permissions off under client enforcement, which applies the
// Claude Code rules itself.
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
    const offAllowed = opts.syncClaudePermissions === 'off' && (opts.provider !== 'agy' || (opts.enforce === 'client' && !opts.readOnly));
    if (!offAllowed) {
      usage(`--sync-claude-permissions ${opts.syncClaudePermissions} cannot lower sync_claude_permissions "${sync}" set in the plugin configuration. Hint: Drop the flag, or change sync_claude_permissions in user settings or CLAUDE_PLUGIN_OPTION_SYNC_CLAUDE_PERMISSIONS; another provider's run takes --sync-claude-permissions off.`);
    }
  }
}

// Configured budgets are ceilings (max_tokens, max_cost) and a floor
// (min_quota) for every provider. A flag can tighten them but not loosen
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
  if (opts.requireQuota && opts.minQuota === null) {
    fail('--require-quota needs a quota minimum: pass --min-quota <percent> or set min_quota in the plugin configuration.', EXIT.USAGE_ERROR, 'USAGE_ERROR');
  }
}

// default_model, default_effort, default_agent and default_transport name AGY
// models, agents and transports, so they configure AGY runs only. The policy
// floors still apply, so that a configured permission sync or client
// enforcement is refused by applyProviderPolicy instead of silently dropped.
function applyNonAgyDefaults(opts, pluginCfg) {
  if (!opts.explicit.timeout && pluginCfg.parsed.timeout) opts.timeout = pluginCfg.parsed.timeout;
  if (!opts.explicit.stallTimeout) opts.stallTimeout = pluginCfg.parsed.stall_timeout;
  if (!opts.explicit.digestWarnChars) opts.digestWarnChars = pluginCfg.parsed.digest_warn_chars;
  if (!opts.explicit.redact) opts.redact = pluginCfg.resolved.default_redact;
  if (!opts.explicit.noJournal) opts.noJournal = !pluginCfg.resolved.default_journal;
}

// Refuses every option a non-AGY provider cannot honour. Options that would
// tighten a run (permission sync, client enforcement) are refused rather than
// dropped, whether they came from a flag or from configuration, because
// running without them would widen what the delegated agent may do.
export function applyProviderPolicy(opts, adapter, preWarnings) {
  if (adapter.id === 'agy') return;
  const name = adapter.displayName;
  const usage = (/** @type {string} */ msg) => fail(msg, EXIT.USAGE_ERROR, 'USAGE_ERROR');
  if (!adapter.transports.includes(opts.transport)) {
    usage(`Provider ${adapter.id} supports only the ${adapter.transports.join(', ')} transport; --transport ${opts.transport} is not available for it.`);
  }
  if (opts.syncClaudePermissions !== 'off') {
    usage(`Provider ${adapter.id} cannot apply synced Claude Code permission rules, and running without them would widen the run. Hint: Set sync_claude_permissions to off for ${name} runs, or use --provider agy.`);
  }
  if (opts.enforce === 'client') {
    if (!opts.readOnly) {
      usage(`Provider ${adapter.id} cannot run under client enforcement (it needs AGY's ACP permission requests). Hint: Set enforcement to agy for ${name} runs, or use --provider agy.`);
    }
    opts.enforce = 'agy';
  }
  if ((opts.maxTokens !== null || opts.maxCost !== null) && !adapter.liveUsage) {
    const which = [opts.maxTokens !== null ? `--max-tokens ${opts.maxTokens}` : null, opts.maxCost !== null ? `--max-cost ${opts.maxCost}` : null].filter(Boolean).join(' and ');
    usage(`Provider ${adapter.id} reports token usage only after the turn has ended, so ${which} could not stop the run; it was refused rather than run without the budget. Hint: Run it without a token or cost budget (clear max_tokens and max_cost in the plugin configuration if they are set there), or use --provider agy, copilot or opencode.`);
  }
  if (opts.agent && !adapter.features.agent) usage(`Provider ${adapter.id} does not support --agent.`);
  if (opts.effort && !adapter.features.effort) usage(`Provider ${adapter.id} does not support --effort.`);
  if (opts.addDirs.length > 0 && !adapter.features.addDir) usage(`Provider ${adapter.id} does not support --add-dir.`);
  if (opts.allowUrl && !adapter.features.allowUrl) usage(`Provider ${adapter.id} cannot allow URL fetches in read-only mode; drop --allow-url.`);
  if ((opts.resume || opts.resumeLast) && !adapter.features.resume) usage(`Provider ${adapter.id} does not support resuming a session.`);
  const mode = opts.readOnly ? 'read-only' : 'workspace-write';
  const support = adapter.modes[mode];
  if (!support.supported) {
    fail(
      `Provider ${adapter.id} cannot enforce ${mode} mode: ${support.enforcement}. The run was refused rather than started without that protection.`,
      mode === 'read-only' ? EXIT.USAGE_ERROR : EXIT.AUTO_UNAVAILABLE,
      mode === 'read-only' ? 'USAGE_ERROR' : 'AUTO_UNAVAILABLE',
    );
  }
  if (opts.allowUnsandboxed) {
    preWarnings.push('--allow-unsandboxed applies only to AGY client enforcement and was ignored');
    opts.allowUnsandboxed = false;
  }
  if (opts.explicit.autoRoute) preWarnings.push(`--auto-route applies only to AGY and was ignored for ${adapter.id}`);
  if (opts.answerDir !== null) opts.answerDir = null;
  if (opts.allowSlashCommands) {
    preWarnings.push(`--allow-slash-commands applies only to AGY and was ignored for ${adapter.id}`);
    opts.allowSlashCommands = false;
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
  });
  if (syncedPerms.warnings.length > 0) {
    preWarnings.push(...syncedPerms.warnings);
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
  const provider = opts.provider ?? 'agy';
  // A session id only means something to the CLI that created it; entries
  // written before providers existed are AGY runs.
  const lastEntry = cacheDir
    ? listRuns(cacheDir, { cwd: absCwd, limit: Infinity }).find((e) => {
      const cid = e.conversation_id ?? e.conversationId;
      return (e.provider ?? 'agy') === provider && typeof cid === 'string' && cid.trim().length > 0;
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
  if (!diffCtx.diff_text) {
    preWarnings.push('No git diff changes detected');
  }
  if (diffCtx.truncated) {
    preWarnings.push('Repository diff context was truncated to fit byte budget');
  }
  if (diffCtx.skipped_files.length > 0) {
    preWarnings.push(`Skipped ${diffCtx.skipped_files.length} untracked file(s) while building --diff context`);
  }
  const diffTag = diffCtx.base_ref ? `<diff base="${diffCtx.base_ref}">` : '<diff>';
  const diffBlock = [
    '<repository_context>',
    diffTag,
    diffCtx.diff_text || '(no changes detected)',
    '</diff>',
    '</repository_context>',
  ].join('\n');
  return { effectivePrompt: `${diffBlock}\n\n${promptText}`, diffSummary };
}
