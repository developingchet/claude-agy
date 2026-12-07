import { DOCTOR_HINT, EXIT } from '../cli.mjs';
import { validateJsonSchema } from '../schema-validate.mjs';
import { AUTH_URL_RE } from '../util.mjs';
import { ACCOUNT_MODEL_RE, COMMON_AUTH_RE, COMMON_MODEL_RE, COMMON_QUOTA_RE, dynamicLoaderError } from './common.mjs';

/**
 * @typedef {object} ProviderOutcome
 * @property {string} status
 * @property {number} exitCode
 * @property {string | null} error
 * @property {string} [warning]
 * @property {string[]} [schemaErrors]
 * @property {string | null} [authUrl]
 * @property {{ prompt_dispatched: boolean, tool_events: number }} [actionsBeforeKill]
 */

/**
 * @param {string} text
 * @param {number} max
 */
function clip(text, max = 600) {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 3)}...` : trimmed;
}

/**
 * Maps a finished provider turn onto the wrapper's exit codes. Stops the
 * wrapper made itself (cancel, read-only violation, timeouts) win over
 * anything the CLI reported; provider text is consulted only for a turn that
 * did not succeed, so a response that quotes an error is not misread.
 *
 * @param {import('./interface.mjs').ProviderAdapter} adapter
 * @param {import('./turn.mjs').ProviderTurnState} run
 * @param {{ parsedSchema?: Record<string, unknown> | null, readOnly?: boolean }} [ctx]
 * @returns {ProviderOutcome}
 */
export function classifyProviderOutcome(adapter, run, { parsedSchema = null, readOnly = false } = {}) {
  const name = adapter.displayName;
  const result = run.result;
  const response = typeof result?.response === 'string' && result.response.trim() ? result.response : null;
  const structured = result?.structured_output ?? null;
  const hasOutput = response !== null || structured !== null;
  const denied = Array.isArray(result?.denied_actions) ? result.denied_actions : [];
  const diagText = [run.stderr, run.nonJsonStdout, result?.error ?? '', ...run.streamErrors].filter(Boolean).join('\n');
  const succeeded = result?.status === 'SUCCESS' && hasOutput && run.childExitCode === 0;

  if (run.canceled) return { status: 'CANCELED', exitCode: EXIT.CANCELED, error: 'Delegation canceled by signal' };
  if (run.readOnlyViolation) {
    return {
      status: 'PERMISSION_DENIED',
      exitCode: EXIT.PERMISSION_DENIED,
      error: `${name} started the write-capable tool "${run.readOnlyViolation.tool}" during a read-only run, so the run was stopped. Check the workspace for changes before continuing.`,
      actionsBeforeKill: { prompt_dispatched: run.promptDispatched, tool_events: run.toolActionsSeen },
    };
  }
  if (run.guardTripped) {
    return {
      status: 'AUTO_UNAVAILABLE',
      exitCode: EXIT.AUTO_UNAVAILABLE,
      error: `${name} reported that a safety control the wrapper set did not apply (${clip(run.guardTripped, 300)}), so the run was stopped.`,
      actionsBeforeKill: { prompt_dispatched: run.promptDispatched, tool_events: run.toolActionsSeen },
    };
  }
  if (run.resumeMismatch) {
    return {
      status: 'USAGE_ERROR',
      exitCode: EXIT.USAGE_ERROR,
      error: `${name} did not resume session "${run.resumeMismatch.expected}" and started "${run.resumeMismatch.actual}" instead, so the run was stopped. Hint: Check the id with the provider's session list.`,
    };
  }
  if (run.timedOut) {
    return {
      status: 'TIMEOUT',
      exitCode: EXIT.TIMEOUT,
      error: `${run.timeoutKind === 'stall' ? 'Stall watchdog timeout' : 'Outer wall-clock timeout'}. Hint: Re-run with --resume <conversation_id> to continue, or increase --timeout.`,
    };
  }
  if (/** @type {NodeJS.ErrnoException | null} */ (run.spawnError)?.code === 'ENOENT') {
    return { status: 'AGY_MISSING', exitCode: EXIT.AGY_MISSING, error: run.spawnError?.message ?? `${name} CLI not found` };
  }
  if (run.stdoutCapped) {
    return { status: 'AGY_FAILED', exitCode: EXIT.AGY_FAILED, error: `${name} output exceeded the stdout cap; run aborted` };
  }

  // A CLI the loader could not start printed nothing but the loader's error.
  const loaderError = !succeeded && !hasOutput && run.toolActionsSeen === 0
    ? dynamicLoaderError(name, `${run.stderr || ''}\n${run.nonJsonStdout || ''}`)
    : null;
  if (loaderError) return { status: 'AGY_MISSING', exitCode: EXIT.AGY_MISSING, error: loaderError };

  if (run.loginPrompt) {
    return {
      status: 'AUTH_REQUIRED',
      exitCode: EXIT.AUTH_REQUIRED,
      error: `${name} is not signed in and started an interactive sign-in, so the run was stopped. Hint: Run "${adapter.loginHint}" in an interactive terminal; ambient API keys are not passed to delegated runs.`,
    };
  }

  if (!succeeded) {
    // The CLI's own error events decide first; stderr can carry unrelated
    // noise (an MCP server's 401, a stale-token warning).
    const reported = [result?.error ?? '', ...run.streamErrors].filter(Boolean).join('\n');
    /** @param {string} text */
    const kindOf = (text) => (text ? adapter.classifyError(text)
      ?? (COMMON_AUTH_RE.test(text) ? 'auth' : null)
      ?? (COMMON_QUOTA_RE.test(text) ? 'quota' : null)
      ?? (COMMON_MODEL_RE.test(text) ? 'model' : null) : null);
    const kind = kindOf(reported) ?? kindOf(diagText);
    const detail = clip(result?.error || run.stderr || run.nonJsonStdout || '');
    if (kind === 'auth') {
      const authUrl = AUTH_URL_RE.exec(diagText)?.[0] ?? null;
      return {
        status: 'AUTH_REQUIRED',
        exitCode: EXIT.AUTH_REQUIRED,
        error: `${name} is not signed in${detail ? ` (${detail})` : ''}. Hint: Run "${adapter.loginHint}" in an interactive terminal; ambient API keys are not passed to delegated runs.`,
        authUrl,
      };
    }
    if (kind === 'quota') {
      return { status: 'QUOTA_EXHAUSTED', exitCode: EXIT.QUOTA_EXHAUSTED, error: `${name} quota or rate limit reached${detail ? `: ${detail}` : ''}. Hint: Switch models or wait for the reset.` };
    }
    if (kind === 'model') {
      const hint = ACCOUNT_MODEL_RE.test(diagText)
        ? ` Hint: The signed-in ${name} account cannot use this model. Pick another with --model; \`models --provider ${adapter.id}\` lists the CLI's catalog, which is not checked against the account.`
        : '';
      return { status: 'MODEL_UNAVAILABLE', exitCode: EXIT.MODEL_UNAVAILABLE, error: `${name} rejected the requested model${detail ? `: ${detail}` : ''}${hint}` };
    }
    if (kind === 'usage') {
      return { status: 'CLI_FLAG_ERROR', exitCode: EXIT.CLI_FLAG_ERROR, error: `${name} rejected the generated arguments${detail ? `: ${detail}` : ''}. Hint: ${DOCTOR_HINT}` };
    }
    if (kind === 'sandbox') {
      return {
        status: 'AUTO_UNAVAILABLE',
        exitCode: EXIT.AUTO_UNAVAILABLE,
        error: `${name} could not start its sandbox, so the run was not continued without it${detail ? `: ${detail}` : ''}. Hint: ${readOnly ? 'Set up the provider\'s sandbox, or use another provider.' : 'Use --read-only, or set up the provider\'s sandbox.'}`,
      };
    }
  }

  if (denied.length > 0) {
    return {
      status: 'PERMISSION_DENIED',
      exitCode: EXIT.PERMISSION_DENIED,
      error: readOnly
        ? `Action denied by the ${name} read-only policy. Hint: Writes and commands are blocked under --read-only.`
        : `Action denied by the ${name} permission policy or sandbox.`,
    };
  }
  if (succeeded) {
    if (parsedSchema) {
      if (structured === null) {
        return {
          status: 'SCHEMA_VALIDATION_FAILED',
          exitCode: EXIT.AGY_FAILED,
          error: 'The response did not contain a JSON object to validate against --json-schema',
          schemaErrors: ['response is not JSON'],
        };
      }
      const check = validateJsonSchema(structured, parsedSchema);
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
  if (run.childExitCode === 0 && !hasOutput && result?.status !== 'ERROR') {
    return { status: 'EMPTY_RESPONSE', exitCode: EXIT.EMPTY_RESPONSE, error: `${name} exited 0 without a response. Hint: Retry or narrow the prompt.` };
  }
  return {
    status: 'AGY_FAILED',
    exitCode: EXIT.AGY_FAILED,
    error: clip(result?.error || run.stderr || run.nonJsonStdout || '') || `${name} exited with code ${run.childExitCode}. Hint: ${DOCTOR_HINT}`,
  };
}
