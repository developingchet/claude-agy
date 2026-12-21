import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { resolveAgyBinary } from './binary.mjs';
import { applyBudgetOutcome, budgetReport, resolveBudgetPlan } from './budget/plan.mjs';
import { classifyOutcome } from './classify.mjs';
import { applyClientOutcome, prepareClientEnforcement } from './client-enforcement.mjs';
import { EXIT, emitJson, fail, readJsonFileSafe } from './cli.mjs';
import { clientDenialWarnings, createDenialTracker, denialWarnings, MAX_KEPT_TEXT } from './denial.mjs';
import {
  containmentPlatform,
  containmentProvenance,
  createSpawnWrapper,
  prepareContainment,
} from './containment/index.mjs';
import { captureRunRepoGuard, changedGitControls, gitHookDirs, gitProtectPaths, hardenedGitRunner } from './containment/git-guard.mjs';
import { quarantineCreatedConfig } from './containment/quarantine.mjs';
import { tryParseJsonFromResponse } from './envelope.mjs';
import { snapshotGitWorkspace } from './git-snapshot.mjs';
import {
  buildCleanEnv,
  getEffectiveHomeDir,
  resolveCacheDirForIo,
  validateDirectoryPath,
  validateFilePath,
} from './host-env.mjs';
import { loadAndValidateJsonSchema, loadPluginUserConfig } from './plugin-config.mjs';
import { killProcessTree } from './process-tree.mjs';
import { createProgressTracker, createStreamProgressEmitter } from './progress.mjs';
import { createIsolatedSnapshot } from './review.mjs';
import { buildAgyArgs, loadPromptText, parseRunArgs } from './run-args.mjs';
import { captureDiffGuard, withRunDiff } from './run-diff.mjs';
import {
  buildRunEnvelope,
  collectChangedFiles,
  createRunJournal,
  runModeLabel,
  finalizeResponseText,
  redactRunOutput,
  writeOutputFile,
} from './run-output.mjs';
import {
  acquireResumeLock,
  applyPluginDefaults,
  assertAcpTransportPolicy,
  assertBudgetTransport,
  buildDiffPrompt,
  checkAutoPreflight,
  checkSandboxCapability,
  checkSettingsCapability,
  loadSyncedPermissions,
  reconcileRequestedEffort,
  resolveEnforcement,
  resolveRequestedModel,
  resolveResumeLast,
} from './run-preflight.mjs';
import { externalizeLongSettings } from './settings-file.mjs';
import { runAgyTurn } from './turn.mjs';

async function runAcpTransport(ctx) {
  const { opts, resolved, execCwd, effectivePrompt, cleanEnv, absCancelFile, absAddDirs, parsedSchema } = ctx;
  const { preWarnings, progressTracker, streamProgress, journal } = ctx;
  const client = opts.enforce === 'client'
    ? prepareClientEnforcement({ opts, cwd: execCwd, addDirs: absAddDirs, homeDir: ctx.homeDir, env: process.env, preWarnings })
    : null;
  const acpSettings = client ? null : readJsonFileSafe(path.join(getEffectiveHomeDir(), '.gemini', 'antigravity-cli', 'settings.json'));
  const acpDenyAsk = (Array.isArray(acpSettings?.permissions?.deny) ? acpSettings.permissions.deny.length : 0)
    + (Array.isArray(acpSettings?.permissions?.ask) ? acpSettings.permissions.ask.length : 0);
  if (acpDenyAsk > 0) {
    preWarnings.push(`ACP did not apply ${acpDenyAsk} permissions.deny/ask rule(s) from settings.json in testing; use stream-json or --enforce client when those rules must block commands.`);
  }
  if (parsedSchema) {
    preWarnings.push('--json-schema is validated locally after ACP response');
  }
  if (absAddDirs.length > 0) {
    preWarnings.push('ACP transport passes --add-dir at launch; the session itself is created in --cwd');
  }
  const { runAgyAcpTurn } = await import('./acp.mjs');
  const turnArgs = {
    agyInvocation: resolved,
    cwd: execCwd,
    promptText: effectivePrompt,
    model: opts.model,
    effort: opts.effort,
    resumeId: opts.resume,
    timeoutMs: opts.timeout ? opts.timeout.outerWallMs : 0,
    stallTimeoutMs: opts.stallTimeout * 1000,
    env: cleanEnv,
    onChildPid: (pid, startedAtMs) => streamProgress?.emitChildPid(pid, startedAtMs),
    cancelFile: absCancelFile,
    addDirs: absAddDirs,
    agent: opts.agent,
    onProgress: (info) => {
      if (info?.sessionId) journal.recordInit(info.sessionId);
      progressTracker?.onAcpUpdate(info);
      streamProgress?.onAcpUpdate(info);
    },
    killProcessTree,
    policyBroker: client?.broker ?? null,
    sandbox: client ? ctx.sandbox : null,
    wrapSpawn: ctx.wrapSpawn,
    budget: ctx.budgetPlan?.meter ?? null,
  };
  /** @type {import('./acp.mjs').AcpTurnState | null} */
  let run = null;
  try {
    run = await runAgyAcpTurn(turnArgs);
  } finally {
    // Refused writes are reverted only after the process tree has stopped.
    const report = client?.finish() ?? null;
    if (run && report) run.clientPolicy = report;
  }
  if (
    parsedSchema
    && run.result
    && run.result.structured_output == null
    && typeof run.result.response === 'string'
    && run.result.response.trim().length > 0
  ) {
    const extracted = tryParseJsonFromResponse(run.result.response);
    if (extracted.ok) {
      run.result.structured_output = extracted.value;
    }
  }
  return run;
}

async function runStreamJsonTransport(ctx) {
  const { opts, resolved, execCwd, effectivePrompt, cleanEnv, absCancelFile, absAddDirs, validatedSchema } = ctx;
  const { syncedPerms, progressTracker, streamProgress, journal } = ctx;
  const denials = createDenialTracker();
  const settings = externalizeLongSettings(buildAgyArgs(opts, execCwd, absAddDirs, validatedSchema, syncedPerms));
  try {
    const run = await runAgyTurn(resolved, settings.args, effectivePrompt, opts, execCwd, cleanEnv, {
      cancelFile: absCancelFile,
      wrapSpawn: ctx.wrapSpawn,
      budget: ctx.budgetPlan?.meter ?? null,
      readOnlyPaths: settings.settingsFile ? [path.dirname(settings.settingsFile)] : [],
      onChildPid: (pid, startedAtMs) => streamProgress?.emitChildPid(pid, startedAtMs),
      onInit: (cid) => journal.recordInit(cid),
      onEvent: (ev, stepsSeen) => {
        if ((ev.event ?? ev.type) === 'step_update') denials.observe(ev);
        progressTracker?.onStreamEvent(ev, stepsSeen);
        streamProgress?.onStreamEvent(ev, stepsSeen);
      },
    });
    return { ...run, denial: denials.finish() };
  } finally {
    settings.cleanup();
  }
}

/**
 * Warnings for configuration a contained run created.
 * @param {ReturnType<typeof quarantineCreatedConfig>} quarantine
 * @returns {string[]}
 */
function quarantineWarnings(quarantine) {
  const out = [];
  if (quarantine.quarantined.length > 0) {
    const moves = quarantine.quarantined.map((q) => `${q.path} -> ${q.moved_to}`).join(', ');
    out.push(`QUARANTINED CONFIGURATION: the contained run created configuration a later run of the CLI would load; it was moved aside unread (${moves}). Inspect it before renaming it back.`);
  }
  if (quarantine.failed.length > 0) {
    const failed = quarantine.failed.map((f) => `${f.path} (${f.error})`).join(', ');
    out.push(`UNPROTECTED CONFIGURATION CREATED: the contained run created ${failed}, which could not be moved aside and which a later uncontained run of the CLI loads. Inspect or remove it before running the CLI without containment.`);
  }
  return out;
}

// The repository's git controls are recorded before the run, so host git
// after the run can refuse a tree the agent reconfigured.
function prepareRunGit(absCwd, opts, preWarnings) {
  const captured = captureRunRepoGuard(absCwd);
  if (captured.error) {
    preWarnings.push(`Could not record the repository's git configuration before the run (${captured.error}); changed files will not be collected.`);
  }
  return {
    guard: captured.guard,
    runGit: captured.guard ? hardenedGitRunner(captured.guard) : null,
    changedControls: changedGitControls,
  };
}

function progressMeta(opts) {
  return {
    mode: runModeLabel(opts),
    transport: opts.transport,
    conversationId: opts.resume,
    model: opts.model,
  };
}

// Collects the user-visible fields of a finished turn, redacted when requested.
function prepareRunOutput(run, outcome, opts, preWarnings, syncedPerms) {
  const warnings = [...preWarnings, ...(run.warnings || [])];
  if (outcome.warning) warnings.push(outcome.warning);
  const fields = {
    responseText: typeof run.result?.response === 'string' && run.result.response.trim().length > 0
      ? run.result.response
      : null,
    structuredOutput: run.result?.structured_output != null ? run.result.structured_output : null,
    errorText: outcome.error,
    agyError: run.agyError,
    schemaErrors: outcome.schemaErrors ?? null,
    deniedActions: Array.isArray(run.result?.denied_actions) ? run.result.denied_actions : [],
    authUrl: outcome.authUrl ?? null,
    warnings,
  };
  if (run.clientPolicy) warnings.push(...clientDenialWarnings(run.clientPolicy.decisions));
  if (outcome.refused && run.denial) {
    const ended = outcome.exitCode === EXIT.PERMISSION_DENIED;
    warnings.push(...denialWarnings({ refused: run.denial.refused, reported: fields.deniedActions, ended }, syncedPerms?.synced ?? null));
    if (ended && fields.responseText === null && run.denial.text.trim()) {
      fields.responseText = run.denial.text;
      warnings.push(`The result had no response; the response holds the agent's text from the run's steps${run.denial.truncated ? `, cut to its first ${MAX_KEPT_TEXT} characters` : ''}.`);
    }
  }
  const redacted = opts.redact ? redactRunOutput(fields) : fields;
  const { responseText, responseNonce } = finalizeResponseText(redacted.responseText, opts, redacted.warnings);
  return { output: { ...redacted, responseText }, responseNonce };
}

export async function cmdRun(argv) {
  const startedAt = Date.now();
  const opts = parseRunArgs(argv);
  const absCwd = validateDirectoryPath(opts.cwd, '--cwd');
  if (opts.isolated && opts.diff) {
    fail(
      '--diff cannot be combined with --isolated: the diff is built from the original repository and can include instruction files the isolated snapshot strips.',
      EXIT.USAGE_ERROR,
      'USAGE_ERROR',
    );
  }
  const absAddDirs = opts.addDirs.map((d) => validateDirectoryPath(d, '--add-dir'));
  const validatedSchema = opts.jsonSchema !== null ? loadAndValidateJsonSchema(opts.jsonSchema) : null;
  const parsedSchema = validatedSchema !== null ? JSON.parse(validatedSchema) : null;

  const preWarnings = [];
  const homeDir = getEffectiveHomeDir();
  const pluginCfg = loadPluginUserConfig({
    cwd: absCwd,
    env: process.env,
    homeDir,
    includeProjectSettings: !opts.isolated,
  });
  if (pluginCfg.warnings.length > 0) {
    preWarnings.push(...pluginCfg.warnings);
  }
  applyPluginDefaults(opts, pluginCfg, preWarnings);
  resolveEnforcement(opts, preWarnings);
  assertAcpTransportPolicy(opts);
  assertBudgetTransport(opts);
  const syncedPerms = loadSyncedPermissions(opts, absCwd, homeDir, preWarnings);
  reconcileRequestedEffort(opts, preWarnings);

  const promptText = await loadPromptText(opts);
  const cacheDir = resolveCacheDirForIo();
  const journalCacheDir = !opts.noJournal ? cacheDir : null;
  const resumedFrom = resolveResumeLast(opts, cacheDir, absCwd, preWarnings);
  const convLock = acquireResumeLock(opts.resume, cacheDir || journalCacheDir);
  const journal = createRunJournal(journalCacheDir, crypto.randomUUID(), absCwd, opts);

  /** @type {ReturnType<typeof createIsolatedSnapshot> | null} */
  let isolatedSnap = null;
  /** @type {ReturnType<typeof createProgressTracker> | null} */
  let progressTracker = null;
  /** @type {ReturnType<typeof createStreamProgressEmitter> | null} */
  let streamProgress = null;
  // Set once a contained CLI may have run, cleared once its configuration
  // was checked; the finally block checks it when the run ends by an error.
  /** @type {import('./containment/index.mjs').ContainmentPlan | null} */
  let pendingQuarantine = null;

  try {
    const absCancelFile = opts.cancelFile !== null ? validateFilePath(opts.cancelFile, '--cancel-file') : null;
    const resolved = resolveAgyBinary();
    const cleanEnv = buildCleanEnv();
    const probeCtx = { resolved, cleanEnv, cacheDir, homeDir };
    if (opts.model) resolveRequestedModel(opts, probeCtx, preWarnings);
    const sandboxNeed = opts.enforce === 'client' ? (opts.allowUnsandboxed ? 'optional' : 'required') : null;
    const agyVersion = opts.readOnly ? null : checkAutoPreflight(probeCtx, preWarnings, { sandbox: sandboxNeed });
    const sandbox = sandboxNeed
      ? { flag: checkSandboxCapability(probeCtx, sandboxNeed, preWarnings), required: sandboxNeed === 'required' }
      : null;
    const generatesSettings = opts.readOnly || opts.syncClaudePermissions !== 'off'
      || (opts.transport !== 'acp' && opts.autoRoute === 'settings');
    if (generatesSettings) checkSettingsCapability(probeCtx);
    // Settled once the model is resolved and before anything is launched: a
    // cost budget needs a priced model, and a quota below --min-quota
    // refuses the run (exit 18).
    const budgetPlan = resolveBudgetPlan({ opts, env: process.env, warnings: preWarnings });
    // Decided before any turn starts: a host that cannot contain the run
    // refuses it (exit 17) instead of running the CLI uncontained.
    const containPlan = prepareContainment({
      mode: opts.contain ?? 'off',
      profile: 'agy',
      env: cleanEnv,
      homeDir: typeof cleanEnv.HOME === 'string' && cleanEnv.HOME.trim() ? cleanEnv.HOME.trim() : os.homedir(),
      platform: containmentPlatform(process.env),
    });

    const { effectivePrompt, diffSummary } = opts.diff
      ? buildDiffPrompt(opts, absCwd, cleanEnv, promptText, preWarnings)
      : { effectivePrompt: promptText, diffSummary: null };

    let execCwd = absCwd;
    /** @type {import('./git-snapshot.mjs').GitSnapshot | null} */
    let preGit = null;
    /** @type {ReturnType<typeof prepareRunGit> | null} */
    let gitCtx = null;
    if (opts.isolated) {
      isolatedSnap = createIsolatedSnapshot({ cwd: absCwd, gitEnv: cleanEnv });
      execCwd = isolatedSnap.snapshotDir;
    } else if (containPlan || !opts.noGitDiff) {
      // Every run that leaves the workspace writable may plant git filters,
      // hooks or config; recording the guard first lets the post-run git
      // calls refuse a reconfigured tree instead of running what it names.
      gitCtx = prepareRunGit(absCwd, opts, preWarnings);
      if (gitCtx.guard && gitCtx.runGit && !opts.noGitDiff) preGit = snapshotGitWorkspace(absCwd, process.env, { runGit: gitCtx.runGit });
    }
    const diffGuard = preGit?.isGitRepo && !gitCtx ? captureDiffGuard(absCwd) : null;

    if (opts.progressFile !== null) {
      progressTracker = createProgressTracker(opts.progressFile, progressMeta(opts));
      progressTracker.start();
    }

    streamProgress = createStreamProgressEmitter(opts.streamProgress, progressMeta(opts), process.env);
    streamProgress.start();
    if (budgetPlan) {
      budgetPlan.meter.onChange((snap) => {
        progressTracker?.onBudget(snap);
        streamProgress?.onBudget(snap);
      });
      progressTracker?.onBudget(budgetPlan.meter.snapshot());
      streamProgress?.onBudget(budgetPlan.meter.snapshot());
    }

    const wrapSpawn = createSpawnWrapper(containPlan, [execCwd, ...absAddDirs], {
      gitProtectPaths: gitCtx?.guard ? gitProtectPaths(gitCtx.guard) : [],
      gitHookDirs: gitCtx?.guard ? gitHookDirs(gitCtx.guard) : [],
    });
    pendingQuarantine = containPlan;
    const turnCtx = {
      opts, resolved, execCwd, effectivePrompt, cleanEnv, absCancelFile, absAddDirs, parsedSchema, validatedSchema,
      syncedPerms, preWarnings, progressTracker, streamProgress, journal, homeDir, sandbox, wrapSpawn, budgetPlan,
    };
    const run = opts.transport === 'acp'
      ? await runAcpTransport(turnCtx)
      : await runStreamJsonTransport(turnCtx);

    const changedFiles = opts.noGitDiff ? null : collectChangedFiles(isolatedSnap, preGit, absCwd, opts.readOnly, gitCtx);
    if (changedFiles?.git_config_changed) {
      preWarnings.push(`The run changed git configuration, hooks or attributes (${changedFiles.git_config_changed.join(', ')}); changed files were not collected. Inspect these files before running git in this workspace.`);
    }
    pendingQuarantine = null;
    const quarantine = quarantineCreatedConfig(containPlan);
    preWarnings.push(...quarantineWarnings(quarantine));
    const createdConfigFiles = quarantine.failed.map((f) => f.path);
    const baseOutcome = applyClientOutcome(
      classifyOutcome({ ...run, parsedSchema, readOnly: opts.readOnly }),
      'clientPolicy' in run ? run.clientPolicy ?? null : null,
    );
    const outcome = applyBudgetOutcome(baseOutcome, budgetPlan, {
      budgetStopped: 'budgetStopped' in run && run.budgetStopped,
      conversationId: run.result?.conversation_id ?? run.conversationId ?? null,
    });
    const budget = budgetPlan ? budgetReport(budgetPlan, Boolean(run.promptDispatched)) : null;
    if (budget?.usage_incomplete) {
      preWarnings.push(budget.measurement === 'unknown'
        ? 'No usage was reported. Shared budgets count the entire reservation as spent.'
        : 'Only live usage was reported. Shared budgets retain at least the entire reservation.');
    } else if (budget?.cost_incomplete) {
      preWarnings.push('Usage has no price breakdown. Shared cost budgets count the entire reservation as spent.');
    } else if (budget && (budget.limits.tokens !== null || budget.limits.cost_usd !== null) && run.promptDispatched && !budget.live) {
      preWarnings.push('The CLI reported no usage while the turn ran, so the token or cost budget was checked only against the final result.');
    }
    const { output, responseNonce } = prepareRunOutput(run, outcome, opts, preWarnings, syncedPerms);

    const durationMs = Date.now() - startedAt;
    const finalConvId = run.result?.conversation_id ?? run.conversationId ?? null;
    const finalModel = run.result?.model ?? run.model ?? opts.model ?? null;
    const modeLabel = runModeLabel(opts);

    const builtEnvelope = buildRunEnvelope({
      opts, run, outcome, output, changedFiles, responseNonce, modeLabel, finalConvId, finalModel,
      agyVersion, resumedFrom, diffSummary, syncedPerms, absCwd, durationMs,
      containment: containmentProvenance(containPlan, { createdConfigFiles, quarantinedConfigFiles: quarantine.quarantined }),
      budget,
    });
    // The diff is taken once the envelope names what a policy refused, so
    // refused files stay out of it.
    const envelope = changedFiles
      ? {
        ...builtEnvelope,
        changed_files: withRunDiff(builtEnvelope.changed_files, builtEnvelope, {
          repoRoot: preGit?.isGitRepo ? preGit.repoRoot : null,
          baseHead: preGit?.isGitRepo ? preGit.head : null,
          runGit: gitCtx?.runGit ?? null,
          guard: diffGuard,
        }),
      }
      : builtEnvelope;

    journal.recordResult(envelope, { finalConvId, finalModel, modeLabel, durationMs, dispatched: run.dispatched });

    progressTracker?.finish(envelope.ok ? 'completed' : 'failed', {
      conversation_id: finalConvId,
      model: finalModel,
      last_event: envelope.status,
    });

    writeOutputFile(opts.outputFile, envelope);

    streamProgress?.emitDone({
      status: envelope.status,
      exit_code: envelope.exit_code,
      duration_ms: durationMs,
    });

    emitJson(envelope, opts.pretty);
    return outcome.exitCode;
  } finally {
    if (pendingQuarantine) {
      for (const warning of quarantineWarnings(quarantineCreatedConfig(pendingQuarantine))) process.stderr.write(`${warning}\n`);
    }
    streamProgress?.stop();
    progressTracker?.stop();
    isolatedSnap?.cleanup();
    convLock?.release();
  }
}
