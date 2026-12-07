import crypto from 'node:crypto';
import path from 'node:path';
import { resolveAgyBinary } from './binary.mjs';
import { classifyOutcome } from './classify.mjs';
import { applyClientOutcome, prepareClientEnforcement } from './client-enforcement.mjs';
import { EXIT, emitJson, fail, readJsonFileSafe } from './cli.mjs';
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
  };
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

function runStreamJsonTransport(ctx) {
  const { opts, resolved, execCwd, effectivePrompt, cleanEnv, absCancelFile, absAddDirs, validatedSchema } = ctx;
  const { syncedPerms, progressTracker, streamProgress, journal } = ctx;
  const agyArgs = buildAgyArgs(opts, execCwd, absAddDirs, validatedSchema, syncedPerms);
  return runAgyTurn(resolved, agyArgs, effectivePrompt, opts, execCwd, cleanEnv, {
    cancelFile: absCancelFile,
    onChildPid: (pid, startedAtMs) => streamProgress?.emitChildPid(pid, startedAtMs),
    onInit: (cid) => journal.recordInit(cid),
    onEvent: (ev, stepsSeen) => {
      progressTracker?.onStreamEvent(ev, stepsSeen);
      streamProgress?.onStreamEvent(ev, stepsSeen);
    },
  });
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
function prepareRunOutput(run, outcome, opts, preWarnings) {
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
  const syncedPerms = loadSyncedPermissions(opts, absCwd, homeDir, preWarnings);
  reconcileRequestedEffort(opts, preWarnings);

  const promptText = await loadPromptText(opts);
  const cacheDir = resolveCacheDirForIo();
  const journalCacheDir = !opts.noJournal ? cacheDir : null;
  const resumedFrom = resolveResumeLast(opts, cacheDir, absCwd, preWarnings);
  const convLock = acquireResumeLock(opts.resume, cacheDir || journalCacheDir);
  const journal = createRunJournal(journalCacheDir, crypto.randomUUID(), absCwd, opts);

  let isolatedSnap = null;
  let progressTracker = null;
  let streamProgress = null;

  try {
    const resolved = resolveAgyBinary();
    const cleanEnv = buildCleanEnv();
    const absCancelFile = opts.cancelFile !== null ? validateFilePath(opts.cancelFile, '--cancel-file') : null;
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

    const { effectivePrompt, diffSummary } = opts.diff
      ? buildDiffPrompt(opts, absCwd, cleanEnv, promptText, preWarnings)
      : { effectivePrompt: promptText, diffSummary: null };

    let execCwd = absCwd;
    let preGit = null;
    if (opts.isolated) {
      isolatedSnap = createIsolatedSnapshot({ cwd: absCwd, gitEnv: cleanEnv });
      execCwd = isolatedSnap.snapshotDir;
    } else if (!opts.noGitDiff) {
      preGit = snapshotGitWorkspace(absCwd);
    }

    if (opts.progressFile !== null) {
      progressTracker = createProgressTracker(opts.progressFile, progressMeta(opts));
      progressTracker.start();
    }

    streamProgress = createStreamProgressEmitter(opts.streamProgress, progressMeta(opts), process.env);
    streamProgress.start();

    const turnCtx = {
      opts, resolved, execCwd, effectivePrompt, cleanEnv, absCancelFile, absAddDirs, parsedSchema, validatedSchema,
      syncedPerms, preWarnings, progressTracker, streamProgress, journal, homeDir, sandbox,
    };
    const run = opts.transport === 'acp'
      ? await runAcpTransport(turnCtx)
      : await runStreamJsonTransport(turnCtx);

    const changedFiles = opts.noGitDiff ? null : collectChangedFiles(isolatedSnap, preGit, absCwd, opts.readOnly);
    const outcome = applyClientOutcome(
      classifyOutcome({ ...run, parsedSchema, readOnly: opts.readOnly }),
      run.clientPolicy ?? null,
    );
    const { output, responseNonce } = prepareRunOutput(run, outcome, opts, preWarnings);

    const durationMs = Date.now() - startedAt;
    const finalConvId = run.result?.conversation_id ?? run.conversationId ?? null;
    const finalModel = run.result?.model ?? run.model ?? opts.model ?? null;
    const modeLabel = runModeLabel(opts);

    const envelope = buildRunEnvelope({
      opts, run, outcome, output, changedFiles, responseNonce, modeLabel, finalConvId, finalModel,
      agyVersion, resumedFrom, diffSummary, syncedPerms, absCwd, durationMs,
    });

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
    streamProgress?.stop();
    progressTracker?.stop();
    isolatedSnap?.cleanup();
    convLock?.release();
  }
}
