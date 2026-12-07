import path from 'node:path';
import { EXIT } from './cli.mjs';
import { makeEnvelope, redactAuthUrl, redactValueDeep } from './envelope.mjs';
import { diffGitSnapshots, snapshotGitWorkspace } from './git-snapshot.mjs';
import { isWsl, isWslWindowsMount } from './host-env.mjs';
import { appendRunEntry, atomicWriteFile, journalResultFields, updateRunEntry } from './journal.mjs';
import { extractAvailableModels } from './models.mjs';
import { redactSecrets, wrapWithNonce } from './review.mjs';

// Mode a run is recorded under: read-only, client (AGY's default mode with
// every permission request decided client-side), or auto.
export function runModeLabel(opts) {
  if (opts.readOnly) return 'read-only';
  return opts.enforce === 'client' ? 'client' : 'auto';
}

// Journal writer for one run. The entry is created once the conversation id is
// known and completed with the final status; journal failures never fail the run.
export function createRunJournal(journalCacheDir, runId, absCwd, opts) {
  let recorded = false;
  const recordInit = (cid) => {
    if (!journalCacheDir || recorded || !cid) return;
    recorded = true;
    try {
      appendRunEntry(journalCacheDir, {
        run_id: runId,
        provider: opts.provider ?? 'agy',
        conversation_id: cid,
        cwd: absCwd,
        mode: runModeLabel(opts),
        transport: opts.transport,
        model: opts.model,
        status: 'RUNNING',
      });
    } catch {}
  };
  const recordResult = (envelope, { finalConvId, finalModel, modeLabel, durationMs, dispatched }) => {
    if (!journalCacheDir) return;
    const journalError = typeof envelope.error === 'string' && envelope.error.trim()
      ? (envelope.error.length > 240 ? `${envelope.error.slice(0, 237)}...` : envelope.error)
      : null;
    try {
      if (recorded) {
        updateRunEntry(journalCacheDir, runId, {
          conversation_id: finalConvId,
          model: finalModel,
          status: envelope.status,
          exit_code: envelope.exit_code,
          duration_ms: durationMs,
          ...(journalError !== null ? { error: journalError } : {}),
          ...journalResultFields(envelope),
        });
      } else if (finalConvId || dispatched) {
        appendRunEntry(journalCacheDir, {
          run_id: runId,
          provider: opts.provider ?? 'agy',
          conversation_id: finalConvId,
          cwd: absCwd,
          mode: modeLabel,
          transport: opts.transport,
          model: finalModel,
          status: envelope.status,
          exit_code: envelope.exit_code,
          duration_ms: durationMs,
          ...(journalError !== null ? { error: journalError } : {}),
          ...journalResultFields(envelope),
        });
      }
    } catch {}
  };
  return { recordInit, recordResult };
}

// Under containment `git` carries the RepoGuard recorded before the run and
// the hardened runner: when the agent changed anything that can make git run
// a program, the post-run git calls are skipped; when the workspace was not
// a repository before the run, none are made.
/**
 * @param {any} isolatedSnap
 * @param {any} preGit
 * @param {string} absCwd
 * @param {boolean} readOnly
 * @param {{guard: any, runGit: any, changedControls: (guard: any) => string[]} | null} [git]
 */
export function collectChangedFiles(isolatedSnap, preGit, absCwd, readOnly, git = null) {
  if (isolatedSnap) {
    const isoDiff = isolatedSnap.diffAfter();
    return {
      is_git_repo: false,
      isolated: true,
      added: isoDiff.added,
      modified: isoDiff.modified,
      deleted: isoDiff.deleted,
      head_changed: false,
      unexpected_in_readonly: Boolean(isoDiff.added.length || isoDiff.modified.length || isoDiff.deleted.length),
      stripped_paths: isolatedSnap.strippedPaths,
    };
  }
  if (git) {
    if (!git.guard) return { is_git_repo: false };
    const changed = git.changedControls(git.guard);
    if (changed.length > 0) {
      return {
        is_git_repo: true,
        skipped: true,
        git_config_changed: changed,
        error: 'Changed files were not collected: the run changed git configuration, hooks or attributes, and running git here could execute a command it configured.',
        added: [], modified: [], deleted: [],
        head_changed: false,
        unexpected_in_readonly: Boolean(readOnly),
      };
    }
    const postGit = snapshotGitWorkspace(absCwd, process.env, { runGit: git.runGit });
    return diffGitSnapshots(preGit, postGit, readOnly, process.env, { runGit: git.runGit });
  }
  const postGit = snapshotGitWorkspace(absCwd);
  return diffGitSnapshots(preGit, postGit, readOnly);
}

// Masks secrets in every user-visible field of a run result. Returns new
// field values; a summary warning is appended when anything was masked.
export function redactRunOutput(fields) {
  let { responseText, structuredOutput, errorText, agyError, schemaErrors, deniedActions, authUrl, warnings } = fields;
  const stats = { count: 0, kinds: new Set() };
  if (authUrl) {
    const masked = redactAuthUrl(authUrl);
    if (masked !== authUrl) {
      stats.count += 1;
      stats.kinds.add('AUTH_URL_QUERY');
      if (errorText !== null) errorText = errorText.split(authUrl).join(masked);
      authUrl = masked;
    }
  }
  deniedActions = redactValueDeep(deniedActions, stats);
  warnings = redactValueDeep(warnings, stats);
  if (responseText !== null) {
    const r = redactSecrets(responseText);
    responseText = r.text;
    stats.count += r.redactionCount;
    for (const k of r.kinds) stats.kinds.add(k);
  }
  if (errorText !== null) {
    const r = redactSecrets(errorText);
    errorText = r.text;
    stats.count += r.redactionCount;
    for (const k of r.kinds) stats.kinds.add(k);
  }
  if (structuredOutput !== null) {
    structuredOutput = redactValueDeep(structuredOutput, stats);
  }
  if (agyError != null) {
    agyError = redactValueDeep(agyError, stats);
  }
  if (schemaErrors != null) {
    schemaErrors = redactValueDeep(schemaErrors, stats);
  }
  if (stats.count > 0) {
    warnings.push(`Redacted ${stats.count} potential secret(s) (${[...stats.kinds].sort().join(', ')}) from output`);
  }
  return { responseText, structuredOutput, errorText, agyError, schemaErrors, deniedActions, authUrl, warnings };
}

// Applies the digest-size warning and the optional nonce fence to the response.
export function finalizeResponseText(responseText, opts, warnings) {
  if (opts.digestWarnChars > 0 && responseText !== null && responseText.length > opts.digestWarnChars) {
    warnings.push(
      `Response length (${responseText.length} chars) exceeds --digest-warn-chars threshold (${opts.digestWarnChars}); consider summarizing or writing output to a file`,
    );
  }
  if (!opts.nonceFence || responseText === null) return { responseText, responseNonce: null };
  const fenced = wrapWithNonce(responseText);
  return {
    responseText: fenced.wrapped,
    responseNonce: { nonce: fenced.nonce, begin: fenced.beginMarker, end: fenced.endMarker },
  };
}

function buildProvenance(ctx) {
  const { opts, run, agyVersion, modeLabel, finalModel, resumedFrom, diffSummary, syncedPerms, absCwd, durationMs } = ctx;
  const provider = opts.provider ?? 'agy';
  return {
    provider,
    ...(provider !== 'agy' ? { provider_version: ctx.providerVersion ?? null } : {}),
    agy_version: provider === 'agy' ? (agyVersion ?? run.agyVersion ?? null) : null,
    platform: process.platform,
    is_wsl: isWsl(),
    transport: opts.transport,
    mode: modeLabel,
    model: finalModel,
    ...(opts.agent ? { agent: opts.agent } : {}),
    ...(provider === 'agy' && opts.transport !== 'acp' && !opts.readOnly ? { init_mode: run.initMode ?? null } : {}),
    ...(provider === 'agy' && opts.transport !== 'acp' && !opts.readOnly
      ? {
        auto_route: opts.autoRoute === 'settings' ? 'settings' : 'flag',
        // The stream's init reports permission_mode "request-review" whichever
        // route is used, so the applied mode cannot be shown from the stream.
        ...(opts.autoRoute === 'settings' ? { auto_mode_proof: 'unverified' } : {}),
      }
      : {}),
    enforcement: provider !== 'agy' ? 'provider' : (opts.enforce === 'client' ? 'client' : 'agy'),
    ...(ctx.providerModeEnforcement ? { mode_enforcement: ctx.providerModeEnforcement } : {}),
    containment: ctx.containment ?? { mode: 'off' },
    ...(run.clientPolicy
      ? { client_policy: { ...run.clientPolicy.provenance, terminal_sandbox: run.terminalSandbox ?? 'unverified' } }
      : {}),
    ...(resumedFrom ? { resumed_from: resumedFrom } : {}),
    ...(diffSummary ? { diff_summary: diffSummary } : {}),
    ...(syncedPerms
      ? {
        claude_permissions_synced: {
          mode: syncedPerms.mode,
          allow_count: syncedPerms.allow.length,
          ask_count: syncedPerms.ask.length,
          deny_count: syncedPerms.deny.length,
          sources: syncedPerms.sources,
        },
      }
      : {}),
    cwd: absCwd,
    duration_ms: durationMs,
  };
}

export function buildRunEnvelope(ctx) {
  const { opts, run, outcome, output, changedFiles, responseNonce, modeLabel, finalConvId, finalModel, absCwd, durationMs } = ctx;
  const envelope = makeEnvelope({
    ok: outcome.exitCode === EXIT.SUCCESS,
    status: outcome.status,
    exit_code: outcome.exitCode,
    provider: opts.provider ?? 'agy',
    mode: modeLabel,
    conversation_id: finalConvId,
    model: finalModel,
    response: output.responseText,
    structured_output: output.structuredOutput,
    denied_actions: output.deniedActions,
    finished_reason: run.result?.finished_reason ?? null,
    usage: run.result?.usage ?? null,
    ...(ctx.budget ? { budget: ctx.budget } : {}),
    duration_ms: durationMs,
    dispatched: Boolean(run.dispatched),
    prompt_dispatched: Boolean(run.promptDispatched),
    ...(outcome.actionsBeforeKill ? { actions_before_kill: outcome.actionsBeforeKill } : {}),
    changed_files: changedFiles,
    error: output.errorText,
    agy_error: output.agyError,
    warnings: output.warnings,
    provenance: buildProvenance(ctx),
  });

  if (output.schemaErrors) {
    envelope.schema_errors = output.schemaErrors;
  }
  if (run.clientPolicy) {
    const stats = { count: 0, kinds: new Set() };
    const mask = (value) => (opts.redact ? redactValueDeep(value, stats) : value);
    envelope.policy_violations = mask(run.clientPolicy.violations);
    envelope.policy_decisions = mask(run.clientPolicy.decisions);
    const unreverted = run.clientPolicy.violations.filter((v) => !v.reverted);
    if (unreverted.length > 0) {
      envelope.warnings.push(mask(
        `NOT REVERTED: ${unreverted.length} change(s) refused by the client policy remain in place (${unreverted.map((v) => v.path ?? v.command).join(', ')}); inspect them before continuing.`,
      ));
    }
  }
  if (output.authUrl) {
    envelope.auth_url = output.authUrl;
  }
  if (outcome.exitCode === EXIT.MODEL_UNAVAILABLE) {
    const availText = [run.stderr || '', outcome.error || '', run.agyError?.message || ''].join('\n');
    envelope.available_models = extractAvailableModels(availText);
  }
  if (opts.nonceFence) {
    envelope.response_nonce = responseNonce;
  }

  if (isWsl() && isWslWindowsMount(absCwd)) {
    envelope.warnings.push('Workspace is on a WSL /mnt/* Windows mount (9p bridge); expect slow I/O and permission caveats. Prefer a Linux-native path such as ~/...');
  }
  if (changedFiles?.error) {
    envelope.warnings.push(`Git workspace verification failed: ${changedFiles.error}`);
  }
  if (changedFiles?.unexpected_in_readonly) {
    envelope.warnings.push('Unexpected workspace file changes detected during --read-only run');
  }
  return envelope;
}

// Writes the envelope to --output-file when it carries a result worth keeping.
export function writeOutputFile(outputFile, envelope) {
  if (outputFile === null || !(envelope.ok || envelope.response !== null || envelope.structured_output !== null)) return;
  const outPath = path.resolve(outputFile);
  try {
    atomicWriteFile(outPath, `${JSON.stringify(envelope, null, 2)}\n`);
  } catch (err) {
    envelope.warnings.push(`Failed to write --output-file (${outPath}): ${err.message}`);
  }
}
