import { DOCTOR_HINT, EXIT, QUOTA_HINT } from './cli.mjs';
import { validateJsonSchema } from './schema-validate.mjs';
import { AUTH_RE, AUTH_URL_RE } from './util.mjs';

// What the dynamic loader prints when a program cannot load a shared library
// it links against: glibc's and musl's ld.so on Linux, dyld on macOS.
export const DYNAMIC_LOADER_ERROR_RE = /(?:error while loading shared libraries|cannot open shared object file|Error loading shared library|\bdyld(?:\[\d+\])?:[^\n]*(?:Library not loaded|image not found|Symbol not found)|Library not loaded: )/i;

/**
 * The message for agy when it did not start because the dynamic loader could
 * not find its libraries, or null when `text` shows no loader error. Runs
 * under --contain bwrap drop the loader variables on purpose and there is no
 * option to pass them through, so the hint points at the installation.
 *
 * @param {string} text  agy's stderr.
 * @returns {string | null}
 */
export function dynamicLoaderError(text) {
  const source = String(text || '');
  if (!DYNAMIC_LOADER_ERROR_RE.test(source)) return null;
  const line = source.split(/\r?\n/).find((l) => DYNAMIC_LOADER_ERROR_RE.test(l))?.trim() ?? '';
  const shown = line.length > 300 ? `${line.slice(0, 297)}...` : line;
  return `agy could not start because the dynamic loader did not find one of its shared libraries (${shown}). Runs under --contain bwrap start agy with an allowlisted environment that has no LD_* or DYLD_* variables, so the CLI must start without LD_LIBRARY_PATH, DYLD_LIBRARY_PATH or LD_PRELOAD. Hint: Fix the CLI's installation so it finds its libraries on its own (an rpath, the system library directories or ldconfig), then check it with doctor.`;
}

export const QUOTA_RE = /(?:RESOURCE_EXHAUSTED|\b(?:http\s*429|status["']?[\s:=]+429|code["']?[\s:=]+429|429\s+too\s+many)\b|prepaid balance|spend cap|quota exceeded|(?:weekly|5-hour|daily|hourly)\s+limit\s+(?:reached|exhausted|exceeded)|you(?:'ve| have)\s+(?:hit|reached)\s+your|credits?\s+(?:exhausted|depleted|used up))/i;

// ACP and stream-json can report exhaustion as an ordinary assistant message
// instead of an error event. Only short messages qualify, so a review that
// quotes the phrase is not misclassified.
const QUOTA_RESPONSE_RE = /(?:individual\s+)?quota\s+(?:reached|exceeded|exhausted)|upgrade your subscription|resets?\s+in\s+\d+\s*h/i;
const MODEL_UNAVAILABLE_RE = /(?:model[^\n]*not found|model[^\n]*unavailable|invalid model selection|Available models:)/i;
export const CLI_FLAG_ERROR_RE = /(?:Usage of agy|flag provided but not defined|unknown flag|invalid value\b[^\n]*\bfor flag)/i;

/**
 * The warning for a run that completed after AGY refused one or more of its
 * actions. The refused actions themselves stay in `denied_actions`.
 *
 * @param {number} count  Entries in `denied_actions`; 0 when only a headless denial notice was seen.
 * @returns {string}
 */
function completedDenialWarning(count) {
  const plural = count > 1 ? 's' : '';
  const refused = count > 0
    ? `AGY refused ${count} action${plural} (see denied_actions)`
    : 'AGY reported a refused action';
  return `${refused}; the run continued past the refusal and completed. The response may lack what the refused action${plural} would have provided.`;
}

export function classifyOutcome(ctx) {
  const {
    canceled, autoUnavailable, autoUnavailableReason, initMissing, timedOut, timeoutKind,
    result, agyError, stderr, childExitCode, hostSandboxDenied, spawnError, salvaged,
    authRequired, authUrl, parsedSchema, readOnly = false,
    promptDispatched = false, toolActionsSeen = 0,
  } = ctx;
  const hasResponse = typeof result?.response === 'string' && result.response.trim().length > 0;
  const structuredOutput = result?.structured_output != null ? result.structured_output : null;
  const hasOutput = hasResponse || structuredOutput !== null;
  const quotaLikeResponse = hasResponse && structuredOutput === null
    && result.response.trim().length <= 500
    && QUOTA_RESPONSE_RE.test(result.response);
  const deniedActions = Array.isArray(result?.denied_actions) ? result.denied_actions : [];
  const stderrText = String(stderr || '');
  const resultErrorStr = result?.error == null
    ? ''
    : (typeof result.error === 'string' ? result.error : JSON.stringify(result.error));
  const diagText = [
    stderrText,
    agyError ? JSON.stringify(agyError) : '',
    result?.status !== 'SUCCESS' && resultErrorStr ? resultErrorStr : '',
  ].filter(Boolean).join('\n');
  const failedOrIncomplete = childExitCode !== 0 || !hasOutput || result?.status !== 'SUCCESS';

  if (canceled) return { status: 'CANCELED', exitCode: EXIT.CANCELED, error: 'Delegation canceled by signal' };
  // agy never started: the loader could not find its libraries.
  const loaderError = failedOrIncomplete && !hasOutput && toolActionsSeen === 0
    ? dynamicLoaderError(stderrText)
    : null;
  if (loaderError) return { status: 'AGY_MISSING', exitCode: EXIT.AGY_MISSING, error: loaderError };
  if (quotaLikeResponse) {
    return {
      status: 'QUOTA_EXHAUSTED',
      exitCode: EXIT.QUOTA_EXHAUSTED,
      error: `${result.response.trim()} Hint: ${QUOTA_HINT} Then switch models or wait for the reset.`,
    };
  }
  const dispatchNote = promptDispatched
    ? ` The task had already been sent (${toolActionsSeen} tool event(s) seen before the stop); check the workspace for changes.`
    : ' No task was sent.';
  if (initMissing) {
    return {
      status: 'AUTO_UNAVAILABLE',
      exitCode: EXIT.AUTO_UNAVAILABLE,
      error: `agy did not report a session init event, so Auto mode could not be confirmed.${dispatchNote} Hint: ${DOCTOR_HINT} Or use --read-only.`,
      actionsBeforeKill: { prompt_dispatched: promptDispatched, tool_events: toolActionsSeen },
    };
  }
  if (autoUnavailable) {
    const knownFalseReport = /--mode auto is not available/i.test(String(autoUnavailableReason || ''));
    return {
      status: 'AUTO_UNAVAILABLE',
      exitCode: EXIT.AUTO_UNAVAILABLE,
      error: `${autoUnavailableReason || 'Native Auto mode is unavailable'}.${dispatchNote} Hint: ${DOCTOR_HINT} Or use --read-only.${knownFalseReport ? ' Upstream issue #1787: headless --mode auto can report this before sign-in even when Auto works interactively; the run is stopped rather than continued in the default mode.' : ''}`,
      actionsBeforeKill: { prompt_dispatched: promptDispatched, tool_events: toolActionsSeen },
    };
  }
  if (!salvaged && failedOrIncomplete && CLI_FLAG_ERROR_RE.test(stderrText)) {
    return { status: 'CLI_FLAG_ERROR', exitCode: EXIT.CLI_FLAG_ERROR, error: stderrText.trim() || 'agy CLI flag error' };
  }
  if (
    result?.finished_reason === 'print_timeout'
    || agyError?.reason === 'print_timeout'
    || (!salvaged && failedOrIncomplete && /\[agy\]\s+print\s+timeout/i.test(stderrText))
    || timedOut
  ) {
    return {
      status: 'TIMEOUT',
      exitCode: EXIT.TIMEOUT,
      error: `${timeoutKind === 'stall' ? 'Stall watchdog timeout' : timeoutKind === 'wall' ? 'Outer wall-clock timeout' : 'agy print timeout'}. Hint: Re-run with --resume <conversation_id> to continue, or increase --timeout.`,
    };
  }
  if (hostSandboxDenied && (!hasOutput || result?.status !== 'SUCCESS' || (childExitCode !== 0 && !salvaged))) {
    return { status: 'AGY_FAILED', exitCode: EXIT.AGY_FAILED, error: 'HOST_SANDBOX_DENIED: host blocked access to Antigravity CLI state directory' };
  }
  if (authRequired) {
    const baseMsg = agyError?.message || 'Authentication required';
    const foundUrl = authUrl || AUTH_URL_RE.exec(diagText)?.[0] || null;
    const urlPart = foundUrl && !baseMsg.includes(foundUrl) ? ` (${foundUrl})` : '';
    return {
      status: 'AUTH_REQUIRED',
      exitCode: EXIT.AUTH_REQUIRED,
      error: `${baseMsg}${urlPart}. Hint: Run "agy login" in an interactive terminal to authenticate.`,
      authUrl: foundUrl,
    };
  }
  const strongDenialNotice = /(?:auto-denied|permissions\.allow|headless[^\n]*denied|permission[^\n]*auto-denied)/i.test(stderrText);
  const softDenied = strongDenialNotice
    || (((!salvaged && childExitCode !== 0) || !hasOutput) && /permission[^\n]*denied/i.test(stderrText));
  if (deniedActions.length > 0 || softDenied) {
    // A refused tool call does not end an AGY turn: the model can keep going
    // and finish. Such a run is reported as a success with a warning; a
    // refusal only fails the run when the run did not complete.
    const completed = result?.status === 'SUCCESS' && hasOutput && (childExitCode === 0 || salvaged)
      && (!parsedSchema || validateJsonSchema(structuredOutput, parsedSchema).valid);
    if (completed) {
      return { status: 'SUCCESS', exitCode: EXIT.SUCCESS, error: null, refused: true, warning: completedDenialWarning(deniedActions.length) };
    }
    const permError = readOnly
      ? 'Action denied by AGY read-only policy. Hint: Narrow the request, retry without tools when the task can be answered from the prompt, or add --allow-url only when the task needs a URL fetch. Do not drop --read-only to retry the same action.'
      : 'Action denied by AGY permission policy. Hint: Check ~/.gemini/antigravity-cli/settings.json, admin_settings.json, or --sync-claude-permissions rules for blocking deny/ask entries.';
    return { status: 'PERMISSION_DENIED', exitCode: EXIT.PERMISSION_DENIED, refused: true, error: permError };
  }
  // antigravity-cli#848 salvage: valid structured_output present on ERROR result without quota/auth/model/denial failure
  if (
    result?.status === 'ERROR'
    && structuredOutput !== null
    && typeof structuredOutput === 'object'
    && !QUOTA_RE.test(diagText)
    && !AUTH_RE.test(diagText)
    && !MODEL_UNAVAILABLE_RE.test(diagText)
  ) {
    if (parsedSchema) {
      const check = validateJsonSchema(structuredOutput, parsedSchema);
      if (check.valid) {
        return {
          status: 'SUCCESS',
          exitCode: EXIT.SUCCESS,
          error: null,
          warning: 'Salvaged valid structured_output from ERROR result (antigravity-cli#848 workaround)',
        };
      }
      return {
        status: 'SCHEMA_VALIDATION_FAILED',
        exitCode: EXIT.AGY_FAILED,
        error: `Structured output failed local --json-schema validation: ${check.errors.join('; ')}`,
        schemaErrors: check.errors,
      };
    }
    return {
      status: 'SUCCESS',
      exitCode: EXIT.SUCCESS,
      error: null,
      warning: 'Salvaged valid structured_output from ERROR result (antigravity-cli#848 workaround)',
    };
  }
  if (result?.status !== 'SUCCESS' || agyError != null || !hasOutput) {
    if (QUOTA_RE.test(diagText)) {
      return {
        status: 'QUOTA_EXHAUSTED',
        exitCode: EXIT.QUOTA_EXHAUSTED,
        error: `${agyError?.message || 'Quota or spend cap exhausted'}. Hint: ${QUOTA_HINT} Then switch models or wait for the reset.`,
      };
    }
    if (AUTH_RE.test(diagText)) {
      const baseMsg = agyError?.message || 'Authentication required';
      const foundUrl = authUrl || AUTH_URL_RE.exec(diagText)?.[0] || null;
      const urlPart = foundUrl && !baseMsg.includes(foundUrl) ? ` (${foundUrl})` : '';
      return {
        status: 'AUTH_REQUIRED',
        exitCode: EXIT.AUTH_REQUIRED,
        error: `${baseMsg}${urlPart}. Hint: Run "agy login" in an interactive terminal to authenticate.`,
        authUrl: foundUrl,
      };
    }
    if (MODEL_UNAVAILABLE_RE.test(diagText)) {
      return { status: 'MODEL_UNAVAILABLE', exitCode: EXIT.MODEL_UNAVAILABLE, error: agyError?.message || 'Requested model unavailable' };
    }
  }
  if (childExitCode === 0 && !hasOutput && result?.status !== 'ERROR') {
    return { status: 'EMPTY_RESPONSE', exitCode: EXIT.EMPTY_RESPONSE, error: 'agy exited 0 without response or structured output. Hint: Retry, narrow the prompt, or run /agy-doctor.' };
  }
  if (result?.status === 'SUCCESS' && hasOutput && (childExitCode === 0 || salvaged)) {
    if (parsedSchema) {
      const check = validateJsonSchema(structuredOutput, parsedSchema);
      if (!check.valid) {
        return {
          status: 'SCHEMA_VALIDATION_FAILED',
          exitCode: EXIT.AGY_FAILED,
          error: `Structured output failed local --json-schema validation: ${check.errors.join('; ')}`,
          schemaErrors: check.errors,
        };
      }
    }
    return { status: 'SUCCESS', exitCode: EXIT.SUCCESS, error: null };
  }
  if (spawnError?.code === 'ENOENT') return { status: 'AGY_MISSING', exitCode: EXIT.AGY_MISSING, error: spawnError.message };
  if (hostSandboxDenied) {
    return { status: 'AGY_FAILED', exitCode: EXIT.AGY_FAILED, error: 'HOST_SANDBOX_DENIED: host blocked access to Antigravity CLI state directory' };
  }
  if (childExitCode === 137 && !timeoutKind && !timedOut && !canceled && !autoUnavailable && !salvaged) {
    return {
      status: 'EXTERNAL_KILL_OR_OOM',
      exitCode: EXIT.AGY_FAILED,
      error: 'agy process terminated with exit code 137 (SIGKILL — external kill or out-of-memory killer)',
    };
  }
  if (parsedSchema && structuredOutput !== null) {
    const check = validateJsonSchema(structuredOutput, parsedSchema);
    if (!check.valid) {
      return {
        status: 'SCHEMA_VALIDATION_FAILED',
        exitCode: EXIT.AGY_FAILED,
        error: `Structured output failed local --json-schema validation: ${check.errors.join('; ')}`,
        schemaErrors: check.errors,
      };
    }
  }
  return {
    status: 'AGY_FAILED',
    exitCode: EXIT.AGY_FAILED,
    error: agyError?.message || resultErrorStr || spawnError?.message || stderrText.trim() || `agy exited with code ${childExitCode}. Hint: ${DOCTOR_HINT}`,
  };
}
