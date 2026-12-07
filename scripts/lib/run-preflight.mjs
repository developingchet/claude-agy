import {
  evaluateAutoSupport,
  loadAutoAvailability,
  loadCliCapabilities,
  readAgyVersion,
} from './binary.mjs';
import { DOCTOR_HINT, EXIT, fail } from './cli.mjs';
import { getModelCatalog } from './cmd-models.mjs';
import { acquireConversationLock, findLastRun } from './journal.mjs';
import { parseModelFamilyAlias, reconcileModelAndEffort, resolveModelAlias } from './models.mjs';
import { loadClaudePermissions } from './permissions.mjs';
import { collectGitDiffContext } from './review.mjs';
import { isTestIsolation } from './util.mjs';

// Fills every run option the command line left unset from the layered plugin
// configuration.
export function applyPluginDefaults(opts, pluginCfg, preWarnings) {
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
  if (!opts.explicit.syncClaudePermissions) {
    opts.syncClaudePermissions = pluginCfg.resolved.sync_claude_permissions;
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

export function loadSyncedPermissions(opts, absCwd, homeDir, preWarnings) {
  if (opts.syncClaudePermissions === 'off') return null;
  const effPlatform = (isTestIsolation(process.env) && process.env.AGY_TEST_PLATFORM)
    ? process.env.AGY_TEST_PLATFORM
    : process.platform;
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
  const lastEntry = cacheDir ? findLastRun(cacheDir, absCwd) : null;
  const lastId = lastEntry?.conversation_id ?? lastEntry?.conversationId ?? null;
  if (!lastId) {
    fail(
      `No previous conversation found for --resume-last in ${absCwd}. Hint: Run a task in this directory with journaling enabled first, or pass --resume <conversation_id>.`,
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
// version string for provenance.
export function checkAutoPreflight({ resolved, cleanEnv, cacheDir, homeDir }, preWarnings) {
  const { version, verRes, viaHelp } = readAgyVersion(resolved, cleanEnv, 10000);
  if (verRes.error?.code === 'ENOENT') fail(verRes.error.message, EXIT.AGY_MISSING, 'AGY_MISSING');
  if (!version) {
    const detail = (verRes.stderr || verRes.stdout || '').trim() || verRes.error?.message || verRes.status;
    fail(`agy --version failed: ${detail}. Hint: ${DOCTOR_HINT}`, EXIT.AUTO_UNAVAILABLE, 'AUTO_UNAVAILABLE');
  }
  if (viaHelp) preWarnings.push('agy --version was rejected; version read from agy --help');
  const support = evaluateAutoSupport(version);
  if (!support.supported) fail(support.reason, EXIT.AUTO_UNAVAILABLE, 'AUTO_UNAVAILABLE');
  const autoProbe = loadAutoAvailability(resolved, cleanEnv, cacheDir, homeDir);
  if (autoProbe && autoProbe.auto_available === false) {
    const reason = autoProbe.auto_reason || 'Auto mode reported unavailable by agy /config';
    fail(`${reason}. Hint: ${DOCTOR_HINT} Or use --read-only.`, EXIT.AUTO_UNAVAILABLE, 'AUTO_UNAVAILABLE');
  }
  return version.raw;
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
