import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { parseSemver } from './binary.mjs';
import { killProcessTree } from './process-tree.mjs';
import { normalizeStreamEvent, reportedAgentMode } from './progress.mjs';
import {
  AGY_STATE_DIR_RE,
  AUTH_URL_RE,
  AUTO_UNAVAILABLE_PATTERNS,
  HOST_SANDBOX_RE,
  MAX_LINE_BYTES,
  MAX_STDERR_HEAD_BYTES,
  MAX_STDERR_TAIL_BYTES,
  MAX_STDOUT_BYTES,
  isTestIsolation,
} from './util.mjs';

const CANCEL_POLL_INTERVAL_MS = 250;
const LIVE_AUTH_REQUIRED_RE = /Authentication required/i;

/**
 * What one stream-json turn observed; the run's outcome is classified from it.
 *
 * @typedef {object} StreamTurnState
 * @property {string | null} conversationId
 * @property {string | null} model
 * @property {string | null} agyVersion
 * @property {number} stepsSeen
 * @property {Record<string, any> | null} result  The CLI's result event (untyped JSON).
 * @property {any} agyError  AGY's error object (untyped JSON), or null.
 * @property {boolean} hostSandboxDenied
 * @property {boolean} autoUnavailable
 * @property {string | null} autoUnavailableReason
 * @property {boolean} initSeen
 * @property {string | null} initMode
 * @property {boolean} initMissing
 * @property {boolean} promptDispatched
 * @property {number} toolActionsSeen
 * @property {boolean} authRequired
 * @property {string | null} authUrl
 * @property {boolean} dispatched
 * @property {boolean} canceled
 * @property {boolean} timedOut
 * @property {'wall' | 'stall' | null} timeoutKind
 * @property {boolean} salvaged
 * @property {boolean} budgetStopped
 * @property {number | null} childExitCode
 * @property {NodeJS.Signals | null} childSignal
 * @property {Error | null} spawnError
 * @property {string} stderr
 * @property {string[]} warnings
 */

/**
 * @typedef {object} StreamTurnHooks
 * @property {string | null} [cancelFile]
 * @property {import('./containment/index.mjs').SpawnWrapper | null} [wrapSpawn]
 * @property {import('./budget/usage.mjs').BudgetMeter | null} [budget]
 * @property {string[]} [readOnlyPaths]
 * @property {(pid: number, startedAtMs: number) => void} [onChildPid]
 * @property {(child: import('node:child_process').ChildProcess) => Promise<void>} [killProcessTree]
 * @property {(conversationId: string, initEvent?: any) => void} [onInit]
 * @property {(ev: any, stepsSeen: number) => void} [onEvent]
 */

/**
 * @param {{ command: string, prefixArgs: string[] }} resolved
 * @param {string[]} agyArgs
 * @param {string} promptText
 * @param {{ readOnly?: boolean, salvageTimeoutMs?: number, stallTimeout: number, timeout: { outerWallMs: number } | null }} opts
 * @param {string} absCwd
 * @param {Record<string, string | undefined>} cleanEnv
 * @param {StreamTurnHooks} [hooks]
 * @returns {Promise<StreamTurnState>}
 */
export async function runAgyTurn(resolved, agyArgs, promptText, opts, absCwd, cleanEnv, hooks = {}) {
  return new Promise((resolve) => {
    /** @type {string[]} */
    const warnings = [];
    /** @type {StreamTurnState} */
    const st = {
      conversationId: null, model: null, agyVersion: null, stepsSeen: 0, result: null, agyError: null,
      hostSandboxDenied: false, autoUnavailable: false, autoUnavailableReason: null,
      initSeen: false, initMode: null, initMissing: false, promptDispatched: false, toolActionsSeen: 0,
      authRequired: false, authUrl: null, dispatched: false,
      canceled: false, timedOut: false, timeoutKind: null, salvaged: false, budgetStopped: false,
      childExitCode: null, childSignal: null, spawnError: null, stderr: '', warnings,
    };
    let finished = false, stdoutBytes = 0, stdoutCapped = false;
    /** @type {Promise<void> | null} */
    let killPromise = null;
    let outBuf = '', outLineBytes = 0, dropLine = false, errBuf = '';
    let stderrHead = '', stderrTail = '', stderrTruncated = false;
    let initNotified = false;
    const outDec = new StringDecoder('utf8'), errDec = new StringDecoder('utf8');
    /** @type {NodeJS.Timeout | null} */
    let stallTimer = null;
    /** @type {NodeJS.Timeout | null} */
    let wallTimer = null;
    /** @type {NodeJS.Timeout | null} */
    let drainTimer = null;
    /** @type {NodeJS.Timeout | null} */
    let salvageTimer = null;
    /** @type {NodeJS.Timeout | null} */
    let deniedExitTimer = null;
    /** @type {NodeJS.Timeout | null} */
    let cancelPollTimer = null;
    /** @type {NodeJS.Timeout | null} */
    let promptGateTimer = null;
    /** @type {NodeJS.Timeout | null} */
    let initTimer = null;

    const envSalvage = isTestIsolation(cleanEnv) && cleanEnv.AGY_TEST_SALVAGE_MS ? Number(cleanEnv.AGY_TEST_SALVAGE_MS) : NaN;
    const salvageMs = Number.isFinite(opts.salvageTimeoutMs)
      ? opts.salvageTimeoutMs
      : (Number.isFinite(envSalvage) && envSalvage > 0 ? envSalvage : 5000);

    const appendStderr = (str) => {
      if (!str) return;
      if (!stderrTruncated) {
        if (stderrHead.length + str.length <= MAX_STDERR_HEAD_BYTES) {
          stderrHead += str;
          return;
        }
        const take = MAX_STDERR_HEAD_BYTES - stderrHead.length;
        stderrHead += str.slice(0, take);
        stderrTruncated = true;
        const rest = str.slice(take);
        stderrTail = rest.length > MAX_STDERR_TAIL_BYTES ? rest.slice(-MAX_STDERR_TAIL_BYTES) : rest;
      } else {
        stderrTail += str;
        if (stderrTail.length > MAX_STDERR_TAIL_BYTES) {
          stderrTail = stderrTail.slice(-MAX_STDERR_TAIL_BYTES);
        }
      }
    };

    // Under containment the child is bubblewrap; its PID and process group
    // stand for the CLI, and killing it ends the sandbox's PID namespace.
    const launch = typeof hooks.wrapSpawn === 'function'
      ? hooks.wrapSpawn({ command: resolved.command, prefixArgs: resolved.prefixArgs, args: agyArgs, cwd: absCwd, env: cleanEnv, readOnlyPaths: hooks.readOnlyPaths ?? [] })
      : { command: resolved.command, args: [...resolved.prefixArgs, ...agyArgs], env: cleanEnv };
    const child = spawn(launch.command, launch.args, {
      cwd: absCwd, env: launch.env ?? cleanEnv, shell: false, windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32',
    });

    if (typeof child.pid === 'number' && child.pid > 0 && typeof hooks.onChildPid === 'function') {
      try { hooks.onChildPid(child.pid, Date.now()); } catch {}
    }

    const armDrainTimer = () => {
      if (!finished && !drainTimer) {
        drainTimer = setTimeout(finalize, 500);
        drainTimer.unref?.();
      }
    };

    const triggerKill = () => {
      if (!killPromise) {
        if (promptGateTimer) { clearTimeout(promptGateTimer); promptGateTimer = null; }
        killPromise = (hooks.killProcessTree ?? killProcessTree)(child).catch(() => {}).finally(() => armDrainTimer());
      }
      return killPromise;
    };

    // Auto runs are gated on the stream's init event. AGY reports an
    // unavailable Auto mode on stderr and then an init event; the task is not
    // sent until init proves the session started in Auto, so a fallback cannot
    // complete a tool action first. A brief settle window catches a fallback
    // warning written just before init on a separate file descriptor.
    const envGate = isTestIsolation(cleanEnv) ? Number(cleanEnv.AGY_TEST_PROMPT_GATE_MS ?? 0) : NaN;
    const promptGateMs = Number.isFinite(envGate) && envGate >= 0 ? envGate : 300;
    const initTimeoutMs = isTestIsolation(cleanEnv) && cleanEnv.AGY_TEST_INIT_TIMEOUT_MS
      ? Number(cleanEnv.AGY_TEST_INIT_TIMEOUT_MS) : 30000;

    // Once any stop has begun (init timeout, Auto fallback, cancel, stall or
    // wall timeout, auth prompt, stdout cap, budget) the task must never be
    // sent, even if a late init event arrives while the kill is still running.
    const stopRequested = () => Boolean(
      killPromise || finished || st.autoUnavailable || st.canceled || st.initMissing || st.timedOut || st.authRequired
      || st.budgetStopped,
    );

    // AGY reports each agent step's own usage on its step_update; a step
    // reported again replaces its earlier figure. The result carries the
    // turn's total, which arrives after the work is done and stops nothing.
    const budget = hooks.budget ?? null;
    const observeBudget = (ev, kind) => {
      if (!budget || !ev.usage) return;
      if (kind === 'result') {
        budget.observeTotal(ev.usage, { final: true });
        return;
      }
      const key = ev.step_index ?? ev.step ?? `event-${st.stepsSeen}`;
      if (budget.observeStep(key, ev.usage) && !st.budgetStopped) {
        st.budgetStopped = true;
        if (promptGateTimer) { clearTimeout(promptGateTimer); promptGateTimer = null; }
        void triggerKill();
      }
    };

    const sendPrompt = () => {
      if (st.promptDispatched || stopRequested()) return;
      st.promptDispatched = true;
      child.stdin.write(`${JSON.stringify({ event: 'user', message: { content: promptText } })}\n`);
      child.stdin.end();
    };

    const gatePromptAfterInit = () => {
      if (opts.readOnly || st.promptDispatched || promptGateTimer || stopRequested()) return;
      promptGateTimer = setTimeout(() => {
        promptGateTimer = null;
        sendPrompt();
      }, promptGateMs);
      promptGateTimer.unref?.();
    };

    if (!opts.readOnly) {
      initTimer = setTimeout(() => {
        initTimer = null;
        if (!st.initSeen && !finished && !st.autoUnavailable) {
          st.initMissing = true;
          void triggerKill();
        }
      }, initTimeoutMs);
      initTimer.unref?.();
    }

    const checkLiveAuthRequired = (text) => {
      if (!text || st.result?.status === 'SUCCESS') return;
      if (st.authRequired) {
        if (!st.authUrl) {
          const urlMatch = AUTH_URL_RE.exec(text);
          if (urlMatch) st.authUrl = urlMatch[0];
        }
        return;
      }
      if (LIVE_AUTH_REQUIRED_RE.test(text)) {
        st.authRequired = true;
        const urlMatch = AUTH_URL_RE.exec(text) || AUTH_URL_RE.exec(stderrTail || stderrHead);
        if (urlMatch) st.authUrl = urlMatch[0];
        void triggerKill();
      }
    };

    const resetStall = () => {
      if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
      if (opts.stallTimeout > 0 && !finished && !salvageTimer && !deniedExitTimer) {
        stallTimer = setTimeout(() => { st.timedOut = true; st.timeoutKind = 'stall'; void triggerKill(); }, opts.stallTimeout * 1000);
        stallTimer.unref?.();
      }
    };

    const handleStdoutLine = (line) => {
      const trimmed = line.replace(/\r$/, '').trim();
      if (!trimmed) return;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        checkLiveAuthRequired(trimmed);
        return;
      }
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return;
      ev = normalizeStreamEvent(ev);
      const kind = ev.event ?? ev.type;
      if (ev.conversation_id || ev.conversationId) st.conversationId = ev.conversation_id || ev.conversationId;
      if (ev.model) st.model = ev.model;
      if (typeof ev.agy_version === 'string' || typeof ev.version === 'string') {
        const parsed = parseSemver(ev.agy_version || ev.version);
        if (parsed) st.agyVersion = parsed.raw;
      }
      if (kind === 'init' && st.conversationId && !initNotified) {
        initNotified = true;
        if (typeof hooks.onInit === 'function') {
          try { hooks.onInit(st.conversationId, ev); } catch {}
        }
      }
      const mode = reportedAgentMode(ev);
      if (kind === 'init') {
        // The documented stream-json init payload carries no mode field, so a
        // mode-less init is accepted; a reported mode other than auto is not.
        // The first reported value is kept for provenance.
        if (!st.initSeen || (st.initMode === null && mode)) st.initMode = mode;
        st.initSeen = true;
        if (initTimer) { clearTimeout(initTimer); initTimer = null; }
      }
      if (!opts.readOnly && kind === 'init' && mode && mode.toLowerCase() !== 'auto') {
        st.autoUnavailable = true;
        st.autoUnavailableReason = `agy init reported mode "${mode}" instead of "auto"`;
        if (promptGateTimer) { clearTimeout(promptGateTimer); promptGateTimer = null; }
        void triggerKill();
        return;
      }
      if (!opts.readOnly && kind === 'init') gatePromptAfterInit();
      if (kind === 'step_update') {
        st.stepsSeen += 1;
        const stepType = String(ev.step_type ?? ev.step_update?.step_type ?? '').toLowerCase();
        if (stepType === 'tool' || ev.tool_name || ev.step_update?.tool_name) st.toolActionsSeen += 1;
      }
      if (kind === 'step_update' || kind === 'result') observeBudget(ev, kind);
      if (typeof hooks.onEvent === 'function') {
        try { hooks.onEvent(ev, st.stepsSeen); } catch {}
      }
      if (kind === 'result') {
        st.result = ev;
        const hasOut = (typeof ev.response === 'string' && ev.response.trim().length > 0) || ev.structured_output != null;
        const denied = Array.isArray(ev.denied_actions) && ev.denied_actions.length > 0;
        if (ev.status === 'SUCCESS' && hasOut && !denied && !salvageTimer && !finished) {
          if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
          if (wallTimer) { clearTimeout(wallTimer); wallTimer = null; }
          salvageTimer = setTimeout(() => {
            if (!finished) {
              st.salvaged = true;
              warnings.push('Salvaged SUCCESS result after post-result process exit hang');
              void triggerKill();
            }
          }, salvageMs);
          salvageTimer.unref?.();
        } else if (denied && !deniedExitTimer && !finished) {
          // A denied result is final for classification; do not wait on a
          // process that may stay alive after reporting it.
          if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
          if (wallTimer) { clearTimeout(wallTimer); wallTimer = null; }
          deniedExitTimer = setTimeout(() => {
            if (!finished) {
              st.salvaged = true;
              warnings.push('Ended the run after a permission-denied result left the process running');
              void triggerKill();
            }
          }, salvageMs);
          deniedExitTimer.unref?.();
        }
        if (ev.status !== 'SUCCESS') {
          const evText = [
            typeof ev.error === 'string' ? ev.error : '',
            typeof ev.message === 'string' ? ev.message : '',
          ].filter(Boolean).join('\n');
          if (evText) checkLiveAuthRequired(evText);
        }
      } else if (ev.status !== 'SUCCESS' && kind !== 'step_update') {
        // A step carries the text of a tool or the model, which can name the
        // phrase without AGY itself asking for a sign-in.
        const evText = [
          typeof ev.error === 'string' ? ev.error : '',
          typeof ev.message === 'string' ? ev.message : '',
        ].filter(Boolean).join('\n');
        if (evText) checkLiveAuthRequired(evText);
      }
    };

    const inspectStderr = (line) => {
      const m = /AGY_ERROR:\s*(\{.*\})/.exec(line);
      if (m) { try { st.agyError = JSON.parse(m[1]); } catch {} }
      if (HOST_SANDBOX_RE.test(line) && AGY_STATE_DIR_RE.test(line)) st.hostSandboxDenied = true;
      // Before any step, any fallback wording is fatal. After work has started,
      // only an explicit warning line is trusted; a tool's own output may
      // mention the same words without meaning the session changed mode.
      const explicitWarning = /^\s*warning:\s*(?:--mode[\s=]+auto\s+is\s+not\s+available|.*(?:continues?|continuing|falls?\s+back|falling\s+back)\s+.*default\s+mode)/i.test(line);
      const fallback = AUTO_UNAVAILABLE_PATTERNS.some((re) => re.test(line));
      if (!opts.readOnly && !st.autoUnavailable && (st.stepsSeen === 0 ? fallback : explicitWarning)) {
        st.autoUnavailable = true;
        st.autoUnavailableReason = line.trim();
        if (promptGateTimer) { clearTimeout(promptGateTimer); promptGateTimer = null; }
        void triggerKill();
      }
      checkLiveAuthRequired(line);
    };

    const finalize = () => {
      if (finished) return;
      finished = true;
      for (const t of [stallTimer, wallTimer, drainTimer, salvageTimer, deniedExitTimer, promptGateTimer, initTimer]) if (t) clearTimeout(t);
      if (cancelPollTimer) { clearInterval(cancelPollTimer); cancelPollTimer = null; }
      stallTimer = wallTimer = drainTimer = salvageTimer = deniedExitTimer = null;
      promptGateTimer = initTimer = null;
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);

      // Flush stderr BEFORE stdout so trailing stderr diagnostics are inspected before final stdout events
      const tailErr = errDec.end();
      if (tailErr) {
        appendStderr(tailErr);
        errBuf += tailErr;
      }
      if (errBuf) {
        for (const line of errBuf.split('\n')) if (line) inspectStderr(line);
        errBuf = '';
      }
      st.stderr = stderrTruncated ? `${stderrHead}\n...[stderr truncated]...\n${stderrTail}` : stderrHead;

      const tailOut = outDec.end();
      if (tailOut && !stdoutCapped && !dropLine) outBuf += tailOut;
      if (outBuf && !stdoutCapped && !dropLine) handleStdoutLine(outBuf);
      outBuf = '';

      if (st.authRequired && !st.authUrl) {
        const urlMatch = AUTH_URL_RE.exec(st.stderr);
        if (urlMatch) st.authUrl = urlMatch[0];
      }

      try { child.stdin?.destroy(); } catch {}
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      // The CLI's exit ends its streams, but the rest of its process group may
      // still be writing until the kill has finished.
      void Promise.resolve(killPromise).then(() => resolve(st));
    };

    const onSignal = () => {
      if (cancelPollTimer) { clearInterval(cancelPollTimer); cancelPollTimer = null; }
      st.canceled = true;
      void triggerKill();
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    const cancelFile = hooks.cancelFile || null;
    if (cancelFile) {
      const checkCancelFile = () => {
        if (finished || st.canceled) return;
        try {
          if (fs.existsSync(cancelFile)) onSignal();
        } catch {}
      };
      checkCancelFile();
      cancelPollTimer = setInterval(checkCancelFile, CANCEL_POLL_INTERVAL_MS);
      cancelPollTimer.unref?.();
    }

    resetStall();
    if (opts.timeout && opts.timeout.outerWallMs > 0) {
      wallTimer = setTimeout(() => { st.timedOut = true; st.timeoutKind = 'wall'; void triggerKill(); }, opts.timeout.outerWallMs);
      wallTimer.unref?.();
    }

    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        if (!stdoutCapped) {
          stdoutCapped = true;
          outBuf = '';
          dropLine = true;
          st.agyError = {
            code: 'STDOUT_CAPPED',
            message: `agy stdout exceeded the ${MAX_STDOUT_BYTES}-byte cap; run aborted`,
          };
          warnings.push(`stdout exceeded ${MAX_STDOUT_BYTES} bytes; further output ignored and the run was terminated`);
          // The completion line is gone; letting the child keep spending
          // quota cannot produce a result.
          void triggerKill();
        }
        return;
      }
      resetStall();
      const str = outDec.write(chunk);
      if (st.authRequired && !st.authUrl) {
        const urlMatch = AUTH_URL_RE.exec(str);
        if (urlMatch) st.authUrl = urlMatch[0];
      }
      let start = 0;
      for (let idx = str.indexOf('\n'); idx !== -1; idx = str.indexOf('\n', start)) {
        const piece = str.slice(start, idx);
        if (!dropLine) {
          outLineBytes += Buffer.byteLength(piece, 'utf8');
          if (outLineBytes > MAX_LINE_BYTES) warnings.push('Skipped NDJSON line exceeding 8 MiB limit');
          else handleStdoutLine(outBuf + piece);
          outBuf = '';
        }
        outLineBytes = 0; dropLine = false; start = idx + 1;
      }
      const rem = str.slice(start);
      if (rem && !dropLine) {
        outLineBytes += Buffer.byteLength(rem, 'utf8');
        if (outLineBytes > MAX_LINE_BYTES) { dropLine = true; outBuf = ''; warnings.push('Skipped NDJSON line exceeding 8 MiB limit'); }
        else outBuf += rem;
      }
      // A sign-in prompt may end without a newline. An unfinished JSON event
      // may hold the model's answer and is judged once it is complete.
      if (outBuf && !dropLine && !outBuf.trimStart().startsWith('{')) checkLiveAuthRequired(outBuf);
    });

    child.stderr.on('data', (chunk) => {
      resetStall();
      const str = errDec.write(chunk);
      appendStderr(str);
      if (st.authRequired && !st.authUrl) {
        const urlMatch = AUTH_URL_RE.exec(str);
        if (urlMatch) st.authUrl = urlMatch[0];
      }
      errBuf += str;
      const lines = errBuf.split('\n');
      errBuf = lines.pop() ?? '';
      if (errBuf.length > MAX_STDERR_TAIL_BYTES) errBuf = errBuf.slice(-4096);
      for (const line of lines) inspectStderr(line);
      if (errBuf) {
        if (!opts.readOnly && st.stepsSeen === 0 && !st.autoUnavailable) inspectStderr(errBuf);
        else checkLiveAuthRequired(errBuf);
      }
    });

    child.on('spawn', () => { st.dispatched = true; });
    child.on('error', (err) => { st.spawnError = err; finalize(); });
    child.on('exit', (code, signal) => {
      st.childExitCode = code; st.childSignal = signal;
      armDrainTimer();
    });
    child.on('close', (code, signal) => {
      if (st.childExitCode === null) st.childExitCode = code;
      if (st.childSignal === null) st.childSignal = signal;
      finalize();
    });

    child.stdin.on('error', () => {});
    if (typeof child.pid === 'number' && child.pid > 0) {
      st.dispatched = true;
    }
    if (opts.readOnly) sendPrompt();
  });
}
