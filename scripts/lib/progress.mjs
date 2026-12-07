import { EXIT } from './cli.mjs';
import { validateFilePath } from './host-env.mjs';
import { atomicWriteFile } from './journal.mjs';
import { isTestIsolation } from './util.mjs';

const MAX_PROGRESS_BYTES = 8 * 1024;
const DEFAULT_PROGRESS_HEARTBEAT_MS = 30_000;
const DEFAULT_STREAM_PROGRESS_HEARTBEAT_MS = 15_000;
const MAX_STREAM_PREVIEW_CHARS = 160;

/**
 * A tool call read from an untyped stream-json event.
 *
 * @typedef {{ id: unknown, name: unknown, status: unknown, stepIndex: unknown, preview: unknown, hasToolMeta: boolean }} StreamToolCall
 */

/**
 * @param {any} ev stream-json event (untyped JSON)
 * @param {number | null} fallbackStepIndex
 */
function extractStreamProgressDetails(ev, fallbackStepIndex) {
  const kind = ev.event ?? ev.type ?? '';
  /** @type {StreamToolCall | null} */
  let toolCall = null;
  if (kind === 'step_update') {
    const tc = ev.tool_call && typeof ev.tool_call === 'object' ? ev.tool_call : null;
    const ti = ev.tool_info && typeof ev.tool_info === 'object' ? ev.tool_info : null;
    const stepIndex = Number.isFinite(ev.step_index)
      ? ev.step_index
      : (Number.isFinite(ev.step) ? ev.step : fallbackStepIndex);
    const callId = ev.tool_call_id ?? ev.toolCallId ?? tc?.id ?? ti?.id ?? ti?.toolCallId
      ?? ev.step_id ?? ev.stepId ?? ev.id ?? (stepIndex != null ? `step-${stepIndex}` : null);
    const explicitName = ev.tool_name ?? ev.toolName ?? tc?.name ?? ti?.name ?? ti?.title
      ?? ev.tool ?? ev.name ?? ev.title ?? (ev.step_type ? String(ev.step_type) : null);
    const hasToolMeta = Boolean(explicitName || ev.state || ev.status || tc || ti);
    if (callId !== null) {
      toolCall = {
        id: callId,
        name: explicitName,
        status: ev.state ?? ev.status ?? tc?.status ?? ti?.status ?? 'ACTIVE',
        stepIndex,
        preview: ev.text_delta ?? ev.detail ?? ev.summary ?? ev.message
          ?? ti?.title ?? ti?.summary ?? tc?.title ?? tc?.summary ?? '',
        hasToolMeta,
      };
    }
  }
  const subagents = [];
  if (Array.isArray(ev.subagents)) subagents.push(...ev.subagents);
  if (Array.isArray(ev.subagent_info?.subagents)) subagents.push(...ev.subagent_info.subagents);
  if (ev.subagent && typeof ev.subagent === 'object') subagents.push(ev.subagent);
  if (kind === 'subagent_update' || ev.type === 'subagent') subagents.push(ev);
  return { kind, toolCall, subagents };
}

function extractAcpProgressDetails(type, update, fallbackStepIndex) {
  const toolCall = (type === 'tool_call' || type === 'tool_call_update')
    ? {
      id: update?.toolCallId ?? update?.id ?? `step-${fallbackStepIndex}`,
      name: update?.title ?? update?.name ?? update?.kind ?? 'tool',
      status: update?.status ?? (type === 'tool_call' ? 'ACTIVE' : 'DONE'),
      stepIndex: fallbackStepIndex,
      preview: update?.detail ?? update?.summary ?? update?.title ?? '',
    }
    : null;
  const subagents = Array.isArray(update?.subagents) ? update.subagents : [];
  return { toolCall, subagents };
}

export function createProgressTracker(progressPath, meta, env = process.env) {
  const absPath = validateFilePath(progressPath, '--progress');
  const startedAt = Date.now();
  const envHeartbeat = isTestIsolation(env) && env?.AGY_TEST_HEARTBEAT_MS ? Number(env.AGY_TEST_HEARTBEAT_MS) : NaN;
  const heartbeatMs = Number.isFinite(envHeartbeat) && envHeartbeat > 0
    ? envHeartbeat
    : DEFAULT_PROGRESS_HEARTBEAT_MS;

  const toolCalls = new Map();
  const subagents = new Map();
  const state = {
    status: 'running',
    ...(meta.provider && meta.provider !== 'agy' ? { provider: meta.provider } : {}),
    mode: meta.mode,
    transport: meta.transport,
    conversation_id: meta.conversationId ?? null,
    model: meta.model ?? null,
    started_at: new Date(startedAt).toISOString(),
    updated_at: new Date(startedAt).toISOString(),
    elapsed_ms: 0,
    heartbeat_count: 0,
    steps_seen: 0,
    last_event: 'start',
  };

  let stopped = false;
  /** @type {NodeJS.Timeout | null} */
  let heartbeatTimer = null;

  const upsertToolCall = (id, name, status) => {
    const key = String(id);
    const existing = toolCalls.get(key);
    const next = {
      id: key,
      name: name || existing?.name || 'tool',
      status: status || existing?.status || 'ACTIVE',
      updated_at: new Date().toISOString(),
    };
    toolCalls.delete(key);
    toolCalls.set(key, next);
    while (toolCalls.size > 30) {
      const oldest = toolCalls.keys().next().value;
      toolCalls.delete(oldest);
    }
  };

  const upsertSubagent = (entry, fallbackIdx = 0) => {
    if (!entry || typeof entry !== 'object') return;
    const id = String(entry.id ?? entry.conversation_id ?? entry.conversationId ?? entry.name ?? entry.role ?? `subagent-${fallbackIdx}`);
    const existing = subagents.get(id);
    const next = {
      id,
      name: entry.name ?? entry.role ?? existing?.name ?? id,
      status: entry.status ?? entry.state ?? existing?.status ?? 'ACTIVE',
      updated_at: new Date().toISOString(),
    };
    subagents.delete(id);
    subagents.set(id, next);
    while (subagents.size > 20) {
      const oldest = subagents.keys().next().value;
      subagents.delete(oldest);
    }
  };

  const buildBoundedJson = () => {
    const now = Date.now();
    state.updated_at = new Date(now).toISOString();
    state.elapsed_ms = now - startedAt;

    let tcList = [...toolCalls.values()];
    let saList = [...subagents.values()];
    let lastEv = typeof state.last_event === 'string' ? state.last_event : String(state.last_event ?? '');

    const serialize = () => `${JSON.stringify({
      ...state,
      last_event: lastEv,
      tool_calls: tcList,
      subagents: saList,
    })}\n`;

    let json = serialize();
    while (Buffer.byteLength(json, 'utf8') > MAX_PROGRESS_BYTES && tcList.length > 0) {
      tcList = tcList.slice(Math.max(1, Math.floor(tcList.length / 2)));
      json = serialize();
    }
    while (Buffer.byteLength(json, 'utf8') > MAX_PROGRESS_BYTES && saList.length > 0) {
      saList = saList.slice(Math.max(1, Math.floor(saList.length / 2)));
      json = serialize();
    }
    if (Buffer.byteLength(json, 'utf8') > MAX_PROGRESS_BYTES) {
      lastEv = lastEv.slice(0, 128);
      json = serialize();
    }
    if (Buffer.byteLength(json, 'utf8') > MAX_PROGRESS_BYTES) {
      tcList = [];
      saList = [];
      lastEv = '';
      json = serialize();
    }
    return json;
  };

  const flush = () => {
    try {
      atomicWriteFile(absPath, buildBoundedJson());
    } catch {}
  };

  const start = () => {
    flush();
    heartbeatTimer = setInterval(() => {
      if (stopped) return;
      state.heartbeat_count += 1;
      flush();
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  };

  const onStreamEvent = (ev, stepsSeen) => {
    if (stopped || !ev || typeof ev !== 'object') return;
    const { kind, toolCall, subagents: extractedSubs } = extractStreamProgressDetails(
      ev,
      Number.isFinite(stepsSeen) ? stepsSeen : null,
    );
    if (ev.conversation_id || ev.conversationId) state.conversation_id = ev.conversation_id || ev.conversationId;
    if (ev.model) state.model = ev.model;
    if (Number.isFinite(stepsSeen)) state.steps_seen = stepsSeen;
    state.last_event = String(kind || 'event');
    if (toolCall && toolCall.hasToolMeta) {
      upsertToolCall(toolCall.id, toolCall.name, String(toolCall.status));
    }
    extractedSubs.forEach((sa, idx) => upsertSubagent(sa, idx));
    flush();
  };

  const onAcpUpdate = (info) => {
    if (stopped || !info || typeof info !== 'object') return;
    const { type, update, stepsSeen, sessionId } = info;
    if (sessionId) state.conversation_id = sessionId;
    if (Number.isFinite(stepsSeen)) state.steps_seen = stepsSeen;
    state.last_event = String(type || 'session_update');
    const { toolCall, subagents: extractedSubs } = extractAcpProgressDetails(type, update, stepsSeen);
    if (toolCall) upsertToolCall(toolCall.id, toolCall.name, String(toolCall.status));
    extractedSubs.forEach((sa, idx) => upsertSubagent(sa, idx));
    flush();
  };

  // The run's budget: limits, usage so far and the limit passed, if any.
  const onBudget = (snapshot) => {
    if (stopped || !snapshot || typeof snapshot !== 'object') return;
    /** @type {any} */ (state).budget = { limits: snapshot.limits, used: snapshot.used, exceeded: snapshot.exceeded ?? null };
    flush();
  };

  const finish = (finalStatus, extra = {}) => {
    if (stopped) return;
    stopped = true;
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    state.status = finalStatus;
    if (extra.conversation_id) state.conversation_id = extra.conversation_id;
    if (extra.model) state.model = extra.model;
    if (extra.last_event) state.last_event = extra.last_event;
    flush();
  };

  const stop = () => {
    stopped = true;
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  };

  return { start, onStreamEvent, onAcpUpdate, onBudget, finish, stop };
}

function sanitizePreview(raw) {
  if (typeof raw !== 'string') return '';
  const collapsed = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (collapsed.length <= MAX_STREAM_PREVIEW_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_STREAM_PREVIEW_CHARS - 1)}…`;
}

// First-party stream-json documents each line as { event, <event>: payload }.
// Older/other builds emit the payload flat on the line. Accept both.
export function normalizeStreamEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const kind = raw.event ?? raw.type;
  if (typeof kind !== 'string' || !raw[kind] || typeof raw[kind] !== 'object' || Array.isArray(raw[kind])) {
    return raw;
  }
  return {
    ...raw[kind],
    event: kind,
    conversation_id: raw[kind].conversation_id ?? raw.conversation_id,
  };
}

export function reportedAgentMode(ev) {
  const value = ev?.mode
    ?? ev?.agent_mode
    ?? ev?.agentMode
    ?? ev?.execution_mode;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizeToolState(rawState, fallback = 'ACTIVE') {
  const s = String(rawState || fallback).trim().toUpperCase();
  if (s === 'COMPLETED' || s === 'FINISHED' || s === 'SUCCESS' || s === 'SUCCEEDED' || s === 'DONE') return 'DONE';
  if (s === 'ERROR' || s === 'FAILED' || s === 'DENIED') return s;
  if (s === 'RUNNING' || s === 'IN_PROGRESS' || s === 'PENDING' || s === 'ACTIVE' || s === 'STARTED') return 'ACTIVE';
  return s || fallback;
}

// One `AGY_PROGRESS:` line on stderr. Permission questions use it even
// without --stream-progress: a person can only answer what they can see.
export function writeProgressLine(payload) {
  try {
    let json = JSON.stringify(payload);
    if (Buffer.byteLength(json, 'utf8') > 2048 && typeof payload.preview === 'string') {
      json = JSON.stringify({ ...payload, preview: payload.preview.slice(0, 64) });
    }
    process.stderr.write(`AGY_PROGRESS: ${json}\n`);
  } catch {}
}

export function createStreamProgressEmitter(enabled, meta, env = process.env) {
  if (!enabled) {
    const noop = () => {};
    return {
      start: noop, emitChildPid: noop, emitInit: noop, onStreamEvent: noop, onAcpUpdate: noop, onBudget: noop, emitDone: noop, stop: noop,
    };
  }

  const startedAt = Date.now();
  const envHeartbeat = isTestIsolation(env) && env?.AGY_TEST_STREAM_HEARTBEAT_MS ? Number(env.AGY_TEST_STREAM_HEARTBEAT_MS) : NaN;
  const heartbeatMs = Number.isFinite(envHeartbeat) && envHeartbeat > 0
    ? envHeartbeat
    : DEFAULT_STREAM_PROGRESS_HEARTBEAT_MS;

  let stopped = false;
  let initEmitted = false;
  let steps = 0;
  /** @type {NodeJS.Timeout | null} */
  let heartbeatTimer = null;
  const toolStates = new Map();
  const subagentStates = new Map();
  let lastSubagentSig = '';

  const emitLine = writeProgressLine;

  // started_at lets a later kill-pids call (`<pid>@<started_at>`) tell this
  // process from an unrelated one that reused its PID.
  const emitChildPid = (/** @type {number} */ pid, /** @type {number | null} */ startedAtMs = null) => {
    if (stopped || !Number.isInteger(pid) || pid <= 0) return;
    emitLine({
      event: 'child_pid',
      pid,
      ...(typeof startedAtMs === 'number' && Number.isSafeInteger(startedAtMs) && startedAtMs > 0 ? { started_at: startedAtMs } : {}),
    });
  };

  const emitInit = ({ model = null, conversation_id = null, transport = meta.transport, mode = meta.mode } = {}) => {
    if (stopped || initEmitted) return;
    // A probe init without a conversation id is not the session's real init;
    // wait for the one that identifies it.
    if (!(conversation_id ?? meta.conversationId)) return;
    initEmitted = true;
    emitLine({
      event: 'init',
      ...(meta.provider && meta.provider !== 'agy' ? { provider: meta.provider } : {}),
      model: model ?? meta.model ?? null,
      conversation_id: conversation_id ?? meta.conversationId ?? null,
      transport: transport ?? meta.transport ?? null,
      mode: mode ?? meta.mode ?? null,
    });
  };

  const recordTool = (callId, name, rawState, stepIndex, preview) => {
    const state = normalizeToolState(rawState, 'ACTIVE');
    const key = String(callId);
    if (toolStates.get(key) === state) return;
    toolStates.set(key, state);
    while (toolStates.size > 200) {
      const oldest = toolStates.keys().next().value;
      toolStates.delete(oldest);
    }
    emitLine({
      event: 'tool',
      name: String(name || 'tool').slice(0, 64),
      state,
      step_index: Number.isFinite(stepIndex) ? stepIndex : steps,
      preview: sanitizePreview(preview),
    });
  };

  const recordSubagents = (list) => {
    if (!Array.isArray(list) || list.length === 0) return;
    for (let idx = 0; idx < list.length; idx += 1) {
      const entry = list[idx];
      if (!entry || typeof entry !== 'object') continue;
      const id = String(entry.id ?? entry.conversation_id ?? entry.conversationId ?? entry.name ?? entry.role ?? `subagent-${idx}`);
      const st = normalizeToolState(entry.status ?? entry.state, 'ACTIVE');
      subagentStates.set(id, st);
    }
    const count = subagentStates.size;
    let active = 0;
    for (const v of subagentStates.values()) {
      if (v === 'ACTIVE') active += 1;
    }
    const sig = `${count}:${active}`;
    if (sig !== lastSubagentSig) {
      lastSubagentSig = sig;
      emitLine({ event: 'subagent', count, active });
    }
  };

  const start = () => {
    if (stopped || heartbeatTimer) return;
    heartbeatTimer = setInterval(() => {
      if (stopped) return;
      emitLine({ event: 'heartbeat', elapsed_ms: Date.now() - startedAt, steps });
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  };

  const onStreamEvent = (ev, stepsSeen) => {
    if (stopped || !ev || typeof ev !== 'object') return;
    if (Number.isFinite(stepsSeen)) steps = stepsSeen;
    const { kind, toolCall, subagents: extractedSubs } = extractStreamProgressDetails(ev, steps);
    if (kind === 'init') {
      emitInit({
        model: ev.model ?? meta.model ?? null,
        conversation_id: ev.conversation_id ?? ev.conversationId ?? meta.conversationId ?? null,
        transport: meta.transport,
        mode: reportedAgentMode(ev) ?? meta.mode,
      });
      return;
    }
    if (toolCall) {
      recordTool(toolCall.id, toolCall.name ?? 'step', toolCall.status, toolCall.stepIndex, toolCall.preview);
    }
    if (extractedSubs.length > 0) recordSubagents(extractedSubs);
  };

  const onAcpUpdate = (info) => {
    if (stopped || !info || typeof info !== 'object') return;
    const { type, update, stepsSeen, sessionId } = info;
    if (Number.isFinite(stepsSeen)) steps = stepsSeen;
    if (type === 'init') {
      emitInit({
        model: info.model ?? meta.model ?? null,
        conversation_id: sessionId ?? meta.conversationId ?? null,
        transport: meta.transport,
        mode: info.mode ?? meta.mode,
      });
      return;
    }
    const { toolCall, subagents: extractedSubs } = extractAcpProgressDetails(type, update, steps);
    if (toolCall) recordTool(toolCall.id, toolCall.name, toolCall.status, toolCall.stepIndex, toolCall.preview);
    if (extractedSubs.length > 0) recordSubagents(extractedSubs);
  };

  // One `budget` line per change of the counted usage or of the limit passed.
  let lastBudgetSig = '';
  const onBudget = (snapshot) => {
    if (stopped || !snapshot || typeof snapshot !== 'object') return;
    const sig = `${snapshot.used?.tokens}:${snapshot.used?.cost_usd}:${snapshot.exceeded}`;
    if (sig === lastBudgetSig) return;
    lastBudgetSig = sig;
    emitLine({ event: 'budget', limits: snapshot.limits, used: snapshot.used, exceeded: snapshot.exceeded ?? null });
  };

  const stop = () => {
    stopped = true;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const emitDone = ({ status, exit_code, duration_ms }) => {
    if (stopped) return;
    stop();
    emitLine({
      event: 'done',
      status: status ?? 'AGY_FAILED',
      exit_code: Number.isInteger(exit_code) ? exit_code : EXIT.AGY_FAILED,
      duration_ms: Number.isFinite(duration_ms) ? duration_ms : (Date.now() - startedAt),
    });
  };

  return { start, emitChildPid, emitInit, onStreamEvent, onAcpUpdate, onBudget, emitDone, stop };
}
