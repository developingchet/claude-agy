import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { killProcessTree } from '../process-tree.mjs';
import {
  MAX_LINE_BYTES,
  MAX_STDERR_HEAD_BYTES,
  MAX_STDERR_TAIL_BYTES,
  MAX_STDOUT_BYTES,
} from '../util.mjs';

const CANCEL_POLL_INTERVAL_MS = 250;
const DRAIN_AFTER_EXIT_MS = 500;

/**
 * @typedef {object} ProviderTurnHooks
 * @property {string | null} [cancelFile]
 * @property {(pid: number, startedAtMs: number) => void} [onChildPid]
 * @property {(conversationId: string) => void} [onInit]
 * @property {(ev: Record<string, unknown>, stepsSeen: number) => void} [onEvent]
 * @property {import('../budget/usage.mjs').BudgetMeter | null} [budget]  Token budget; passing a limit stops the tree.
 */

/**
 * @typedef {object} ProviderTurnState
 * @property {string} provider
 * @property {string | null} conversationId
 * @property {string | null} model
 * @property {number} stepsSeen
 * @property {number} toolActionsSeen
 * @property {{ status: string, response: string | null, structured_output: unknown, conversation_id: string | null, model: string | null, usage: Record<string, unknown> | null, denied_actions: string[], finished_reason: string | null, error: string | null } | null} result
 * @property {string[]} streamErrors
 * @property {{ tool: string } | null} readOnlyViolation
 * @property {{ expected: string, actual: string } | null} resumeMismatch
 * @property {string | null} guardTripped  Stderr text that showed a safety control did not apply.
 * @property {string | null} loginPrompt  Output that showed the CLI started an interactive sign-in.
 * @property {boolean} canceled
 * @property {boolean} timedOut
 * @property {'stall' | 'wall' | null} timeoutKind
 * @property {boolean} stdoutCapped
 * @property {boolean} budgetStopped  The run passed a token or cost budget and was stopped.
 * @property {boolean} dispatched
 * @property {boolean} promptDispatched
 * @property {number | null} childExitCode
 * @property {string | null} childSignal
 * @property {Error | null} spawnError
 * @property {string} stderr
 * @property {string} nonJsonStdout
 * @property {string[]} warnings
 * @property {unknown} agyError
 */

/**
 * Runs one headless turn of a provider CLI and folds its event stream into
 * the state the shared classifier and envelope read. Every stop (cancel file,
 * signal, stall or wall timeout, stdout cap, a write tool in a read-only run,
 * a passed token or cost budget) kills the whole process tree.
 *
 * @param {object} input
 * @param {import('./interface.mjs').ProviderAdapter} input.adapter
 * @param {import('./interface.mjs').ResolvedBinary} input.resolved
 * @param {import('./interface.mjs').BuiltInvocation} input.invocation
 * @param {string} input.cwd
 * @param {Record<string, string>} input.env
 * @param {{ readOnly: boolean, stallTimeout: number, timeout: { outerWallMs: number } | null }} input.opts
 * @param {import('../containment/index.mjs').SpawnWrapper | null} [input.wrapSpawn]  Contains the spawn (`run --contain`).
 * @param {string[]} [input.readOnlyPaths]  Generated files the CLI reads inside containment.
 * @param {ProviderTurnHooks} [hooks]
 * @returns {Promise<ProviderTurnState>}
 */
export function runProviderTurn({ adapter, resolved, invocation, cwd, env, opts, wrapSpawn = null, readOnlyPaths = [] }, hooks = {}) {
  return new Promise((resolve) => {
    /** @type {ProviderTurnState} */
    const st = {
      provider: adapter.id,
      conversationId: null, model: null, stepsSeen: 0, toolActionsSeen: 0, result: null,
      streamErrors: [], readOnlyViolation: null, resumeMismatch: null, guardTripped: null, loginPrompt: null,
      canceled: false, timedOut: false, timeoutKind: null, stdoutCapped: false, budgetStopped: false,
      dispatched: false, promptDispatched: false,
      childExitCode: null, childSignal: null, spawnError: null,
      stderr: '', nonJsonStdout: '', warnings: [], agyError: null,
    };
    const parser = adapter.createStreamParser();
    let finished = false;
    /** @type {Promise<void> | null} */
    let killPromise = null;
    let stdoutBytes = 0;
    let outBuf = '';
    let outLineBytes = 0;
    let dropLine = false;
    let stderrHead = '';
    let stderrTail = '';
    let stderrTruncated = false;
    let initNotified = false;
    const outDec = new StringDecoder('utf8');
    const errDec = new StringDecoder('utf8');
    /** @type {NodeJS.Timeout | null} */ let stallTimer = null;
    /** @type {NodeJS.Timeout | null} */ let wallTimer = null;
    /** @type {NodeJS.Timeout | null} */ let drainTimer = null;
    /** @type {NodeJS.Timeout | null} */ let cancelPollTimer = null;

    const appendStderr = (/** @type {string} */ str) => {
      if (!str) return;
      if (!stderrTruncated && stderrHead.length + str.length <= MAX_STDERR_HEAD_BYTES) {
        stderrHead += str;
        return;
      }
      if (!stderrTruncated) {
        const take = MAX_STDERR_HEAD_BYTES - stderrHead.length;
        stderrHead += str.slice(0, take);
        stderrTruncated = true;
        str = str.slice(take);
      }
      stderrTail = `${stderrTail}${str}`.slice(-MAX_STDERR_TAIL_BYTES);
    };

    // The adapter's generated variables (policy and settings paths) survive
    // the contained environment's allowlist.
    const launch = wrapSpawn
      ? wrapSpawn({
        command: resolved.command, prefixArgs: resolved.prefixArgs, args: invocation.args, cwd, env,
        keepEnv: Object.keys(invocation.env ?? {}), readOnlyPaths,
      })
      : { command: resolved.command, args: [...resolved.prefixArgs, ...invocation.args], env };
    const child = spawn(launch.command, launch.args, {
      cwd, env: launch.env ?? env, shell: false, windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32',
    });
    if (typeof child.pid === 'number' && child.pid > 0) {
      st.dispatched = true;
      try { hooks.onChildPid?.(child.pid, Date.now()); } catch {}
    }
    const presetId = invocation.presetConversationId ?? null;

    const finalize = () => {
      if (finished) return;
      finished = true;
      for (const t of [stallTimer, wallTimer, drainTimer]) if (t) clearTimeout(t);
      if (cancelPollTimer) clearInterval(cancelPollTimer);
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      const errTail = errDec.end();
      appendStderr(errTail);
      inspectStderr(`${errTail}\n`);
      st.stderr = stderrTruncated ? `${stderrHead}\n...[stderr truncated]...\n${stderrTail}` : stderrHead;
      const tailOut = outDec.end();
      if (!st.stdoutCapped && !dropLine) handleLine(outBuf + tailOut);
      outBuf = '';
      const summary = parser.summary();
      st.conversationId = summary.conversationId ?? st.conversationId;
      st.model = summary.model ?? st.model;
      const response = summary.response.trim() ? summary.response : null;
      const ok = summary.resultSeen ? summary.resultOk : (st.childExitCode === 0 && response !== null);
      st.result = {
        status: ok ? 'SUCCESS' : 'ERROR',
        response,
        structured_output: null,
        conversation_id: st.conversationId,
        model: st.model,
        usage: summary.usage,
        denied_actions: summary.deniedActions,
        finished_reason: null,
        error: summary.errors.length > 0 ? summary.errors.join('\n') : null,
      };
      st.streamErrors = summary.errors;
      try { child.stdin?.destroy(); } catch {}
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      resolve(st);
    };

    const armDrain = () => {
      if (!finished && !drainTimer) {
        drainTimer = setTimeout(finalize, DRAIN_AFTER_EXIT_MS);
        drainTimer.unref?.();
      }
    };

    const triggerKill = () => {
      if (!killPromise) killPromise = killProcessTree(child).finally(armDrain);
      return killPromise;
    };

    const resetStall = () => {
      if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
      if (opts.stallTimeout > 0 && !finished) {
        stallTimer = setTimeout(() => { st.timedOut = true; st.timeoutKind = 'stall'; void triggerKill(); }, opts.stallTimeout * 1000);
        stallTimer.unref?.();
      }
    };

    /** @param {import('./interface.mjs').StreamEvent} ev */
    const forward = (ev) => {
      if (ev.kind === 'usage') {
        if (hooks.budget?.observeDelta(ev.usage) && !st.budgetStopped) {
          st.budgetStopped = true;
          void triggerKill();
        }
        return;
      }
      if (ev.kind === 'init') {
        // A CLI that cannot find the session to resume may start a new one
        // instead; that run is stopped before the task can act.
        const expected = invocation.expectConversationId ?? null;
        if (expected && ev.conversationId && ev.conversationId !== expected) {
          st.resumeMismatch ??= { expected, actual: ev.conversationId };
          void triggerKill();
          return;
        }
        if (ev.conversationId) st.conversationId = ev.conversationId;
        if (ev.model) st.model = ev.model;
        if (st.conversationId && !initNotified) {
          initNotified = true;
          try { hooks.onInit?.(st.conversationId); } catch {}
        }
        try {
          hooks.onEvent?.({ event: 'init', conversation_id: st.conversationId, model: st.model }, st.stepsSeen);
        } catch {}
        return;
      }
      if (ev.kind === 'tool') {
        if (ev.state === 'ACTIVE') {
          st.stepsSeen += 1;
          st.toolActionsSeen += 1;
        }
        if (opts.readOnly && !st.readOnlyViolation && adapter.isMutatingTool(ev.name)) {
          st.readOnlyViolation = { tool: ev.name };
          void triggerKill();
        }
        try {
          hooks.onEvent?.({
            event: 'step_update',
            step_type: 'tool',
            tool_call_id: ev.id,
            tool_name: ev.name,
            state: ev.state,
            step_index: st.stepsSeen,
            detail: ev.preview,
          }, st.stepsSeen);
        } catch {}
      }
    };

    /** @param {string} line */
    function handleLine(line) {
      const trimmed = line.replace(/\r$/, '').trim();
      if (!trimmed) return;
      let parsed;
      try { parsed = JSON.parse(trimmed); } catch { parsed = null; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        if (st.nonJsonStdout.length < 64 * 1024) st.nonJsonStdout += `${trimmed}\n`;
        handleText(trimmed);
        return;
      }
      let events = [];
      try { events = parser.onLine(/** @type {Record<string, unknown>} */ (parsed)); } catch {}
      for (const ev of events) forward(ev);
    }

    /** @param {string} text */
    function handleText(text) {
      // A sign-in prompt reads its answer from stdin, where the task prompt
      // is; the run is stopped before anything can answer it.
      if (adapter.loginPromptGuard && !st.loginPrompt && adapter.loginPromptGuard.test(text)) {
        st.loginPrompt = text.slice(0, 400);
        void triggerKill();
      }
      if (typeof parser.onText !== 'function') return;
      let events = [];
      try { events = parser.onText(text); } catch {}
      for (const ev of events) forward(ev);
    }

    let errLineBuf = '';
    /** @param {string} str */
    function inspectStderr(str) {
      errLineBuf += str;
      const lines = errLineBuf.split('\n');
      errLineBuf = (lines.pop() ?? '').slice(-8192);
      for (const raw of lines) {
        const line = raw.replace(/\r$/, '').trim();
        if (!line) continue;
        if (adapter.stderrGuard && !st.guardTripped && adapter.stderrGuard.test(line)) {
          st.guardTripped = line.slice(0, 400);
          void triggerKill();
        }
        handleText(line);
      }
    }

    const onSignal = () => {
      st.canceled = true;
      void triggerKill();
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    if (hooks.cancelFile) {
      const cancelFile = hooks.cancelFile;
      const check = () => {
        if (finished || st.canceled) return;
        try { if (fs.existsSync(cancelFile)) onSignal(); } catch {}
      };
      check();
      cancelPollTimer = setInterval(check, CANCEL_POLL_INTERVAL_MS);
      cancelPollTimer.unref?.();
    }

    if (presetId && st.dispatched) forward({ kind: 'init', conversationId: presetId, model: null });
    resetStall();
    if (opts.timeout && opts.timeout.outerWallMs > 0) {
      wallTimer = setTimeout(() => { st.timedOut = true; st.timeoutKind = 'wall'; void triggerKill(); }, opts.timeout.outerWallMs);
      wallTimer.unref?.();
    }

    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        if (!st.stdoutCapped) {
          st.stdoutCapped = true;
          outBuf = '';
          dropLine = true;
          st.warnings.push(`stdout exceeded ${MAX_STDOUT_BYTES} bytes; further output ignored and the run was terminated`);
          void triggerKill();
        }
        return;
      }
      resetStall();
      const str = outDec.write(chunk);
      let start = 0;
      for (let idx = str.indexOf('\n'); idx !== -1; idx = str.indexOf('\n', start)) {
        const piece = str.slice(start, idx);
        if (!dropLine) {
          outLineBytes += Buffer.byteLength(piece, 'utf8');
          if (outLineBytes > MAX_LINE_BYTES) st.warnings.push('Skipped a JSON line exceeding 8 MiB');
          else handleLine(outBuf + piece);
        }
        outBuf = '';
        outLineBytes = 0;
        dropLine = false;
        start = idx + 1;
      }
      const rem = str.slice(start);
      if (rem && !dropLine) {
        outLineBytes += Buffer.byteLength(rem, 'utf8');
        if (outLineBytes > MAX_LINE_BYTES) {
          dropLine = true;
          outBuf = '';
          st.warnings.push('Skipped a JSON line exceeding 8 MiB');
        } else {
          outBuf += rem;
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      resetStall();
      const str = errDec.write(chunk);
      appendStderr(str);
      inspectStderr(str);
    });

    child.on('error', (err) => { st.spawnError = err; finalize(); });
    child.on('exit', (code, signal) => {
      st.childExitCode = code;
      st.childSignal = signal;
      armDrain();
    });
    child.on('close', (code, signal) => {
      if (st.childExitCode === null) st.childExitCode = code;
      if (st.childSignal === null) st.childSignal = signal;
      finalize();
    });

    child.stdin.on('error', () => {});
    if (st.canceled) {
      child.stdin.end();
      return;
    }
    st.promptDispatched = true;
    if (invocation.stdin !== null) child.stdin.write(invocation.stdin);
    child.stdin.end();
  });
}
