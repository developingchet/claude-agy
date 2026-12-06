import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import {
  AGY_STATE_DIR_RE,
  AUTH_RE,
  AUTH_URL_RE,
  AUTO_UNAVAILABLE_PATTERNS,
  HOST_SANDBOX_RE,
  MAX_LINE_BYTES,
  MAX_STDERR_HEAD_BYTES,
  MAX_STDERR_TAIL_BYTES,
  MAX_STDOUT_BYTES,
} from './util.mjs';

const CANCEL_GRACE_MS = 2000;
const POST_PROMPT_EXIT_GRACE_MS = 500;

function readPluginVersion() {
  try {
    const manifestPath = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      '.claude-plugin',
      'plugin.json'
    );
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return typeof parsed.version === 'string' && parsed.version ? parsed.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const PLUGIN_VERSION = readPluginVersion();

function defaultKillProcessTree(child) {
  const pid = child?.pid;
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve();
  try {
    if (process.platform !== 'win32') {
      try { process.kill(-pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
    } else {
      try { child.kill('SIGKILL'); } catch {}
    }
  } catch {}
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const t = setTimeout(() => {
      try {
        if (process.platform !== 'win32') {
          try { process.kill(-pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
        } else {
          try { child.kill('SIGKILL'); } catch {}
        }
      } catch {}
      resolve();
    }, 500);
    t.unref?.();
    child.once('exit', () => { clearTimeout(t); resolve(); });
  });
}

function flattenConfigOptionValues(options) {
  if (!Array.isArray(options)) return [];
  const values = [];
  for (const item of options) {
    if (typeof item === 'string') {
      values.push(item);
    } else if (item && typeof item === 'object') {
      if (Array.isArray(item.options)) {
        values.push(...flattenConfigOptionValues(item.options));
      } else {
        const val = item.value ?? item.id ?? item.modeId ?? item.name;
        if (typeof val === 'string' && val.trim()) values.push(val.trim());
      }
    }
  }
  return values;
}

function extractModeConfig(sessionRes) {
  const configOptions = Array.isArray(sessionRes?.configOptions) ? sessionRes.configOptions : [];
  const modeOpt = configOptions.find(
    (opt) => opt && typeof opt === 'object'
      && ((opt.id ?? opt.configId) === 'mode' || opt.category === 'mode'),
  );
  const configModeValues = modeOpt ? flattenConfigOptionValues(modeOpt.options) : [];

  const availableModesRaw = Array.isArray(sessionRes?.modes?.availableModes)
    ? sessionRes.modes.availableModes
    : (Array.isArray(sessionRes?.availableModes) ? sessionRes.availableModes : []);
  const legacyModeValues = flattenConfigOptionValues(availableModesRaw);

  const advertisedSet = new Set();
  for (const v of [...configModeValues, ...legacyModeValues]) {
    advertisedSet.add(v);
  }

  return {
    hasConfigMode: Boolean(modeOpt),
    modeConfigId: modeOpt ? (modeOpt.id ?? modeOpt.configId ?? 'mode') : 'mode',
    hasLegacyModes: Boolean(sessionRes?.modes) || legacyModeValues.length > 0,
    advertisedModes: [...advertisedSet],
  };
}

function findConfigOptionId(sessionRes, targetIds, fallbackId) {
  const configOptions = Array.isArray(sessionRes?.configOptions) ? sessionRes.configOptions : [];
  for (const opt of configOptions) {
    if (!opt || typeof opt !== 'object') continue;
    const id = String(opt.id ?? opt.configId ?? '').trim();
    const cat = String(opt.category ?? '').trim().toLowerCase();
    if (targetIds.includes(id.toLowerCase()) || targetIds.includes(cat)) {
      return id || fallbackId;
    }
  }
  return fallbackId;
}

function extractReportedMode(res, modeConfigId = 'mode') {
  if (!res || typeof res !== 'object') return null;
  if (Array.isArray(res.configOptions)) {
    const modeOpt = res.configOptions.find(
      (opt) => opt && typeof opt === 'object'
        && ((opt.id ?? opt.configId) === modeConfigId || (opt.id ?? opt.configId) === 'mode' || opt.category === 'mode'),
    );
    if (modeOpt) {
      const optVal = modeOpt.currentValue ?? modeOpt.value ?? modeOpt.currentModeId ?? modeOpt.modeId;
      if (typeof optVal === 'string' && optVal.trim()) return optVal.trim();
    }
  }
  const direct = res.currentModeId ?? res.modeId ?? res.currentValue ?? res.mode ?? res.modes?.currentModeId;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  return null;
}

function extractChunkText(update) {
  if (!update || typeof update !== 'object') return '';
  if (typeof update.text === 'string') return update.text;
  const content = update.content;
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    if (content.type === 'text' || content.type === undefined) {
      return typeof content.text === 'string' ? content.text : '';
    }
    return '';
  }
  if (Array.isArray(content)) {
    return content
      .filter((c) => c && typeof c === 'object' && (c.type === 'text' || c.type === undefined) && typeof c.text === 'string')
      .map((c) => c.text)
      .join('');
  }
  return '';
}

function extractAuthDetails(errObj, stderrText) {
  const parts = [];
  if (errObj) {
    if (typeof errObj.message === 'string') parts.push(errObj.message);
    if (errObj.data && typeof errObj.data === 'object') {
      if (typeof errObj.data.authUrl === 'string') return { authRequired: true, authUrl: errObj.data.authUrl };
      if (typeof errObj.data.loginUrl === 'string') return { authRequired: true, authUrl: errObj.data.loginUrl };
      if (typeof errObj.data.url === 'string' && AUTH_RE.test(JSON.stringify(errObj))) {
        return { authRequired: true, authUrl: errObj.data.url };
      }
      parts.push(JSON.stringify(errObj.data));
    }
  }
  if (stderrText) parts.push(stderrText);
  const combined = parts.join('\n');
  const isAuthCode = errObj?.code === -32000 && /auth/i.test(String(errObj?.message || ''));
  const authRequired = isAuthCode || AUTH_RE.test(combined);
  if (!authRequired) return { authRequired: false, authUrl: null };
  const urlMatch = AUTH_URL_RE.exec(combined);
  return { authRequired: true, authUrl: urlMatch ? urlMatch[0] : null };
}

/**
 * Execute a single fail-closed Auto-mode delegation turn over `agy acp`.
 * Launches `agy acp` in an empty temporary directory and refuses any
 * client-side permission prompts instead of widening permissions.
 */
export async function runAgyAcpTurn({
  agyInvocation,
  cwd,
  promptText,
  model = null,
  effort = null,
  resumeId = null,
  timeoutMs = 0,
  stallTimeoutMs = 900_000,
  env = process.env,
  onProgress = null,
  onChildPid = null,
  cancelFile = null,
  killProcessTree = null,
  addDirs = [],
  agent = null,
} = {}) {
  const startedAt = Date.now();
  const killFn = typeof killProcessTree === 'function' ? killProcessTree : defaultKillProcessTree;
  const emptyLaunchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-acp-'));

  const warnings = [];
  const deniedActions = [];
  const responseParts = [];
  const seenToolCalls = new Set();

  const st = {
    conversationId: resumeId || null,
    model: model || null,
    result: null,
    agyError: null,
    stderr: '',
    childExitCode: null,
    stepsSeen: 0,
    autoUnavailable: false,
    autoUnavailableReason: null,
    timedOut: false,
    timeoutKind: null,
    canceled: false,
    dispatched: false,
    promptDispatched: false,
    toolActionsSeen: 0,
    hostSandboxDenied: false,
    authRequired: false,
    authUrl: null,
    salvaged: false,
    spawnError: null,
    warnings,
    durationMs: 0,
  };

  let child = null;
  let nextRpcId = 1;
  const pending = new Map();
  let sessionId = null;
  let latestUsage = null;
  let stdoutBytes = 0;
  let stdoutCapped = false;
  let outBuf = '';
  let outLineBytes = 0;
  let dropLine = false;
  let errBuf = '';
  let stderrHead = '';
  let stderrTail = '';
  let stderrTruncated = false;
  const outDec = new StringDecoder('utf8');
  const errDec = new StringDecoder('utf8');

  let wallTimer = null;
  let stallTimer = null;
  let cancelKillTimer = null;
  let drainTimer = null;
  let cancelPollTimer = null;
  let canceling = false;
  let closed = false;
  let killPromise = null;
  let exitResolve = null;
  const exitPromise = new Promise((resolve) => { exitResolve = resolve; });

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

  const getStderrSnapshot = () => (
    stderrTruncated ? `${stderrHead}\n...[stderr truncated]...\n${stderrTail}` : stderrHead
  );

  const clearTimers = () => {
    for (const t of [wallTimer, stallTimer, cancelKillTimer, drainTimer]) {
      if (t) clearTimeout(t);
    }
    if (cancelPollTimer) {
      clearInterval(cancelPollTimer);
      cancelPollTimer = null;
    }
    wallTimer = null;
    stallTimer = null;
    cancelKillTimer = null;
    drainTimer = null;
  };

  const writeMessage = (obj) => {
    if (!child?.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
    try {
      child.stdin.write(`${JSON.stringify(obj)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const rejectAllPending = (err) => {
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.reject(err);
    }
  };

  const finishClosed = (reasonMsg) => {
    if (closed) return;
    closed = true;
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
    flushDecoders();
    rejectAllPending(new Error(reasonMsg));
    try { child?.stdin?.destroy(); } catch {}
    try { child?.stdout?.destroy(); } catch {}
    try { child?.stderr?.destroy(); } catch {}
    exitResolve();
  };

  const armDrainTimer = () => {
    if (!closed && !drainTimer) {
      drainTimer = setTimeout(() => {
        finishClosed(`ACP process exited with code ${st.childExitCode}`);
      }, 500);
      drainTimer.unref?.();
    }
  };

  const triggerKill = () => {
    if (!child) return Promise.resolve();
    if (!killPromise) {
      killPromise = Promise.resolve(killFn(child)).catch(() => {}).finally(() => armDrainTimer());
    }
    return killPromise;
  };

  const triggerCancel = (kind) => {
    if (canceling || closed) return;
    canceling = true;
    if (kind === 'signal') {
      st.canceled = true;
    } else {
      st.timedOut = true;
      st.timeoutKind = kind;
    }
    if (wallTimer) { clearTimeout(wallTimer); wallTimer = null; }
    if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
    if (cancelPollTimer) { clearInterval(cancelPollTimer); cancelPollTimer = null; }

    if (sessionId) {
      writeMessage({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
      cancelKillTimer = setTimeout(() => {
        void triggerKill();
      }, CANCEL_GRACE_MS);
      cancelKillTimer.unref?.();
    } else {
      void triggerKill();
    }
  };

  const resetStallTimer = () => {
    if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
    if (stallTimeoutMs > 0 && !canceling && !closed) {
      stallTimer = setTimeout(() => {
        triggerCancel('stall');
      }, stallTimeoutMs);
      stallTimer.unref?.();
    }
  };

  const sendRequest = (method, params) => new Promise((resolve, reject) => {
    if (closed) {
      reject(new Error(`ACP process already closed before ${method}`));
      return;
    }
    const id = nextRpcId;
    nextRpcId += 1;
    pending.set(id, { method, resolve, reject });
    const ok = writeMessage({ jsonrpc: '2.0', id, method, params });
    if (!ok) {
      pending.delete(id);
      reject(new Error(`Failed to write ACP request ${method} to stdin`));
    }
  });

  // Auto mode over ACP cannot reproduce native Auto's approval policy from the
  // client side, and approving prompts client-side would widen permissions.
  const handlePermissionRequest = (id, params) => {
    const toolCall = params?.toolCall && typeof params.toolCall === 'object' ? params.toolCall : {};
    const toolName = String(toolCall.title || toolCall.name || toolCall.kind || params?.tool || 'unknown_tool');
    const options = Array.isArray(params?.options) ? params.options : [];
    const rejectOnce = options.find((o) => o && (o.kind === 'reject_once' || o.optionId === 'reject_once'));

    deniedActions.push(toolName);
    if (rejectOnce) {
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: { outcome: { outcome: 'selected', optionId: rejectOnce.optionId ?? 'reject_once' } },
      });
    } else {
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: { outcome: { outcome: 'cancelled' } },
      });
    }
  };

  const handleSessionUpdate = (params) => {
    const update = (params?.update && typeof params.update === 'object') ? params.update : params;
    if (!update || typeof update !== 'object') return;
    const kind = update.sessionUpdate ?? update.type ?? null;
    resetStallTimer();

    if (kind === 'agent_message_chunk') {
      const chunk = extractChunkText(update);
      if (chunk) responseParts.push(chunk);
    } else if (kind === 'tool_call') {
      const callId = update.toolCallId ?? update.id;
      if (!callId || !seenToolCalls.has(callId)) {
        if (callId) seenToolCalls.add(callId);
        st.stepsSeen += 1;
        st.toolActionsSeen += 1;
      }
    } else if (kind === 'tool_call_update') {
      const callId = update.toolCallId ?? update.id;
      if (callId && !seenToolCalls.has(callId)) {
        seenToolCalls.add(callId);
        st.stepsSeen += 1;
        st.toolActionsSeen += 1;
      }
    } else if (kind === 'usage_update') {
      latestUsage = update.usage ?? update;
    } else if (kind === 'current_mode_update') {
      const updatedMode = update.currentModeId ?? update.modeId ?? update.mode ?? update.value ?? update.currentValue;
      if (
        st.stepsSeen === 0
        && !st.autoUnavailable
        && typeof updatedMode === 'string'
        && updatedMode.trim()
        && updatedMode.trim().toLowerCase() !== 'auto'
      ) {
        st.autoUnavailable = true;
        st.autoUnavailableReason = `ACP session switched to mode "${updatedMode.trim()}" instead of "auto" before step 1`;
        void triggerKill();
      }
    }

    if (typeof onProgress === 'function') {
      try {
        onProgress({ type: kind, update, stepsSeen: st.stepsSeen, sessionId });
      } catch {}
    }
  };

  // Single ordered dispatcher: processes every NDJSON message strictly in arrival order
  const handleStdoutLine = (line) => {
    const trimmed = line.replace(/\r$/, '').trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;

    const hasMethod = typeof msg.method === 'string';
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;

    // 1. Server-to-client request (method + id)
    if (hasMethod && hasId) {
      if (msg.method === 'session/request_permission') {
        handlePermissionRequest(msg.id, msg.params);
      } else {
        writeMessage({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        });
      }
      return;
    }

    // 2. Notification (method, no id) — handled synchronously before any later response
    if (hasMethod && !hasId) {
      if (msg.method === 'session/update') {
        handleSessionUpdate(msg.params);
      }
      return;
    }

    // 3. Response to client request (id + result/error)
    if (hasId && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error !== undefined && msg.error !== null) {
        const rpcErr = new Error(
          typeof msg.error?.message === 'string'
            ? msg.error.message
            : `ACP RPC error for ${entry.method}`,
        );
        rpcErr.rpcError = msg.error;
        entry.reject(rpcErr);
      } else {
        entry.resolve(msg.result);
      }
    }
  };

  const inspectStderrLine = (line) => {
    const m = /AGY_ERROR:\s*(\{.*\})/.exec(line);
    if (m) {
      try { st.agyError = JSON.parse(m[1]); } catch {}
    }
    if (HOST_SANDBOX_RE.test(line) && AGY_STATE_DIR_RE.test(line)) {
      st.hostSandboxDenied = true;
    }
    if (st.stepsSeen === 0 && !st.autoUnavailable && AUTO_UNAVAILABLE_PATTERNS.some((re) => re.test(line))) {
      st.autoUnavailable = true;
      st.autoUnavailableReason = line.trim();
      void triggerKill();
    }
  };

  const flushDecoders = () => {
    const tailErr = errDec.end();
    if (tailErr) {
      appendStderr(tailErr);
      errBuf += tailErr;
    }
    if (errBuf) {
      for (const line of errBuf.split('\n')) {
        if (line) inspectStderrLine(line);
      }
      errBuf = '';
    }
    const tailOut = outDec.end();
    if (tailOut && !stdoutCapped && !dropLine) outBuf += tailOut;
    if (outBuf && !stdoutCapped && !dropLine) handleStdoutLine(outBuf);
    outBuf = '';
  };

  const onSignal = () => {
    triggerCancel('signal');
  };

  try {
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    const acpLaunchArgs = ['acp'];
    for (const dir of addDirs) acpLaunchArgs.push('--add-dir', dir);
    if (agent) acpLaunchArgs.push('--agent', agent);

    child = spawn(
      agyInvocation.command,
      [...(agyInvocation.prefixArgs || []), ...acpLaunchArgs],
      {
        cwd: emptyLaunchDir,
        env,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      },
    );

    if (typeof child.pid === 'number' && child.pid > 0 && typeof onChildPid === 'function') {
      try { onChildPid(child.pid, Date.now()); } catch {}
    }

    child.stdin.on('error', () => {});

    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        if (!stdoutCapped) {
          stdoutCapped = true;
          outBuf = '';
          dropLine = true;
          st.agyError = {
            code: 'STDOUT_CAPPED',
            message: `ACP stdout exceeded the ${MAX_STDOUT_BYTES}-byte cap; run aborted`,
          };
          warnings.push(`ACP stdout exceeded ${MAX_STDOUT_BYTES} bytes; further output ignored and the run was terminated`);
          // Keeping the process alive here would only burn its quota: the
          // completion message has been dropped and cannot arrive.
          void triggerKill();
        }
        return;
      }
      resetStallTimer();
      const str = outDec.write(chunk);
      let start = 0;
      for (let idx = str.indexOf('\n'); idx !== -1; idx = str.indexOf('\n', start)) {
        const piece = str.slice(start, idx);
        if (!dropLine) {
          outLineBytes += Buffer.byteLength(piece, 'utf8');
          if (outLineBytes > MAX_LINE_BYTES) {
            warnings.push('Skipped ACP NDJSON line exceeding 8 MiB limit');
          } else {
            handleStdoutLine(outBuf + piece);
          }
          outBuf = '';
        }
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
          warnings.push('Skipped ACP NDJSON line exceeding 8 MiB limit');
        } else {
          outBuf += rem;
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      resetStallTimer();
      const str = errDec.write(chunk);
      appendStderr(str);
      errBuf += str;
      const lines = errBuf.split('\n');
      errBuf = lines.pop() ?? '';
      if (errBuf.length > MAX_STDERR_TAIL_BYTES) errBuf = errBuf.slice(-4096);
      for (const line of lines) inspectStderrLine(line);
      if (errBuf && st.stepsSeen === 0 && !st.autoUnavailable) inspectStderrLine(errBuf);
    });

    child.on('error', (err) => {
      st.spawnError = err;
      if (!closed) {
        closed = true;
        if (drainTimer) {
          clearTimeout(drainTimer);
          drainTimer = null;
        }
        rejectAllPending(err);
        exitResolve();
      }
    });

    child.on('exit', (code) => {
      if (st.childExitCode === null) st.childExitCode = code;
      armDrainTimer();
    });

    child.on('close', (code) => {
      if (st.childExitCode === null) st.childExitCode = code;
      finishClosed(`ACP process exited with code ${code}`);
    });

    resetStallTimer();
    if (timeoutMs > 0) {
      wallTimer = setTimeout(() => {
        triggerCancel('wall');
      }, timeoutMs);
      wallTimer.unref?.();
    }
    if (cancelFile) {
      const checkCancelFile = () => {
        if (canceling || closed) return;
        try {
          if (fs.existsSync(cancelFile)) triggerCancel('signal');
        } catch {}
      };
      checkCancelFile();
      cancelPollTimer = setInterval(checkCancelFile, 250);
      cancelPollTimer.unref?.();
    }

    // 1. Initialize handshake
    const initRes = await sendRequest('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: 'claude-agy', version: PLUGIN_VERSION },
    });

    if (initRes?.protocolVersion !== 1) {
      st.agyError = {
        code: 'PROTOCOL_MISMATCH',
        message: `Unsupported ACP protocolVersion: ${JSON.stringify(initRes?.protocolVersion)}`,
      };
      await triggerKill();
      await exitPromise;
      return finalizeResult();
    }

    // 2. Open or resume session
    const sessionRes = resumeId
      ? await sendRequest('session/resume', { sessionId: resumeId, cwd })
      : await sendRequest('session/new', { cwd, mcpServers: [] });

    sessionId = sessionRes?.sessionId || resumeId || null;
    st.conversationId = sessionId;

    if (!sessionId) {
      st.agyError = { code: 'NO_SESSION_ID', message: 'ACP session handshake did not return a sessionId' };
      await triggerKill();
      await exitPromise;
      return finalizeResult();
    }

    // 3. Structural Auto verification (fail closed)
    const modeInfo = extractModeConfig(sessionRes);
    const hasAuto = modeInfo.advertisedModes.some((m) => m.toLowerCase() === 'auto');
    if (modeInfo.advertisedModes.length === 0 || !hasAuto) {
      st.autoUnavailable = true;
      st.autoUnavailableReason = modeInfo.advertisedModes.length === 0
        ? 'ACP session did not advertise available modes; failing closed for auto mode'
        : 'ACP session does not advertise auto mode';
      await triggerKill();
      await exitPromise;
      return finalizeResult();
    }

    // 4. Configure Auto mode
    const targetMode = 'auto';
    let modeSetRes = null;
    try {
      if (modeInfo.hasConfigMode || !modeInfo.hasLegacyModes) {
        try {
          modeSetRes = await sendRequest('session/set_config_option', {
            sessionId,
            configId: modeInfo.modeConfigId,
            value: targetMode,
          });
        } catch (err) {
          if (err?.rpcError?.code === -32601 && modeInfo.hasLegacyModes) {
            modeSetRes = await sendRequest('session/set_mode', { sessionId, modeId: targetMode });
          } else {
            throw err;
          }
        }
      } else {
        modeSetRes = await sendRequest('session/set_mode', { sessionId, modeId: targetMode });
      }
    } catch (err) {
      const msg = err?.rpcError?.message || err?.message || '';
      if (
        err?.rpcError
        || st.autoUnavailable
        || AUTO_UNAVAILABLE_PATTERNS.some((re) => re.test(msg))
        || /mode.*auto|auto.*not.*(?:available|supported)/i.test(msg)
      ) {
        st.autoUnavailable = true;
        st.autoUnavailableReason = st.autoUnavailableReason || msg || 'ACP session rejected auto mode';
        await triggerKill();
        await exitPromise;
        return finalizeResult();
      }
      throw err;
    }

    // The ACP set_mode response is empty by specification and AGY's
    // set_config_option reply is not known to echo the mode, so an unreported
    // mode is accepted here; a reported non-auto mode, a current_mode_update
    // notification, or a stderr fallback still stop the run.
    const markReportedNonAuto = (res) => {
      const reported = extractReportedMode(res, modeInfo.modeConfigId);
      if (reported && reported.toLowerCase() !== 'auto' && !st.autoUnavailable) {
        st.autoUnavailable = true;
        st.autoUnavailableReason = `ACP session reported mode "${reported}" instead of "auto"`;
      }
    };
    markReportedNonAuto(modeSetRes);
    if (st.autoUnavailable) {
      await triggerKill();
      await exitPromise;
      return finalizeResult();
    }

    // 5. Configure model / effort (ALWAYS re-applied on session/resume too)
    if (model) {
      const modelConfigId = findConfigOptionId(sessionRes, ['model'], 'model');
      markReportedNonAuto(await sendRequest('session/set_config_option', {
        sessionId,
        configId: modelConfigId,
        value: model,
      }));
      st.model = model;
    }
    if (effort) {
      const effortConfigId = findConfigOptionId(sessionRes, ['effort', 'reasoning_effort', 'thought_level'], 'effort');
      markReportedNonAuto(await sendRequest('session/set_config_option', {
        sessionId,
        configId: effortConfigId,
        value: effort,
      }));
    }

    // A fallback notification, a stderr warning, a cancel, a timeout or a
    // kill can land while the configuration requests are in flight; none of
    // them may be followed by the task.
    if (st.autoUnavailable || st.canceled || st.timedOut || canceling || closed || killPromise) {
      if (!closed) {
        await triggerKill();
        await exitPromise;
      }
      return finalizeResult();
    }

    if (typeof onProgress === 'function') {
      try {
        onProgress({
          type: 'init',
          sessionId,
          model: st.model,
          mode: 'auto',
          stepsSeen: st.stepsSeen,
        });
      } catch {}
    }

    // 6. Execute turn
    st.dispatched = true;
    st.promptDispatched = true;
    const promptRes = await sendRequest('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: promptText }],
    });

    if (cancelKillTimer) {
      clearTimeout(cancelKillTimer);
      cancelKillTimer = null;
    }

    const responseText = responseParts.join('');
    const stopReason = promptRes?.stopReason ?? promptRes?.stop_reason ?? null;
    const failedStopReason = typeof stopReason === 'string'
      && /^(?:error|cancelled|canceled|refusal)$/i.test(stopReason);
    const okStatus = !st.canceled && !st.timedOut && !st.autoUnavailable && !failedStopReason && deniedActions.length === 0;
    st.result = {
      event: 'result',
      status: okStatus ? 'SUCCESS' : 'ERROR',
      conversation_id: st.conversationId,
      model: st.model,
      response: responseText,
      structured_output: promptRes?.structured_output ?? null,
      denied_actions: [...deniedActions],
      finished_reason: stopReason,
      usage: promptRes?.usage ?? latestUsage,
    };

    // Close stdin cleanly and allow ACP stdio process brief grace period to exit
    clearTimers();
    try { child.stdin.end(); } catch {}
    if (!closed) {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, POST_PROMPT_EXIT_GRACE_MS);
        t.unref?.();
        exitPromise.then(() => { clearTimeout(t); resolve(); });
      });
    }
    if (!closed) {
      const hasOut = responseText.trim().length > 0 || st.result.structured_output != null;
      if (st.result.status === 'SUCCESS' && hasOut && deniedActions.length === 0) {
        st.salvaged = true;
      }
      await triggerKill();
      await exitPromise;
    }
  } catch (err) {
    if (err?.rpcError) {
      st.agyError = err.rpcError;
    } else if (!st.agyError && !st.spawnError && !st.canceled && !st.timedOut && !st.autoUnavailable) {
      st.agyError = { message: err?.message || String(err) };
    }
    if (deniedActions.length > 0 && !st.result) {
      st.result = {
        event: 'result',
        status: 'ERROR',
        conversation_id: st.conversationId,
        model: st.model,
        response: responseParts.join(''),
        structured_output: null,
        denied_actions: [...deniedActions],
        finished_reason: 'permission_denied',
        usage: latestUsage,
      };
    }
    clearTimers();
    try { child?.stdin?.end(); } catch {}
    if (!closed) {
      await triggerKill();
      await exitPromise;
    }
  } finally {
    clearTimers();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    try { child?.stdin?.destroy(); } catch {}
    try { child?.stdout?.destroy(); } catch {}
    try { child?.stderr?.destroy(); } catch {}
    try { fs.rmSync(emptyLaunchDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }

  return finalizeResult();

  function finalizeResult() {
    st.stderr = getStderrSnapshot();
    const authInfo = extractAuthDetails(st.agyError, st.stderr);
    if (authInfo.authRequired) {
      st.authRequired = true;
      st.authUrl = authInfo.authUrl;
    }
    st.durationMs = Date.now() - startedAt;
    return st;
  }
}
