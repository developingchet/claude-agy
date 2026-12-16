import { normalizeUsage } from './budget/usage.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normPath } from './util.mjs';

const MAX_RUN_ENTRIES = 200;
const RUN_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const LOCK_STALE_MS = 24 * 60 * 60 * 1000;
const ORPHAN_LOCK_DIR_GRACE_MS = 5000;
const RETRYABLE_WIN_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

// The ids a conversation can be resumed with: the same rule as the Mod's
// resume link (hooks/run-detail.mjs), which also satisfies `--resume` (no
// leading "-", no whitespace or NUL). An id is passed to agy as an argument,
// so one read back from runs.jsonl must never parse as a flag.
export const CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * @param {unknown} value
 * @returns {value is string}
 */
export function isConversationId(value) {
  return typeof value === 'string' && CONVERSATION_ID_RE.test(value);
}

// A conversation id that does not pass isConversationId is journaled as null,
// so a later --resume-last cannot pick it up.
function withCheckedConversationId(record) {
  if (!record || typeof record !== 'object') return record;
  const out = { ...record };
  for (const key of ['conversation_id', 'conversationId']) {
    if (Object.hasOwn(out, key) && out[key] !== null && !isConversationId(out[key])) out[key] = null;
  }
  return out;
}

const SLEEP_ARRAY = typeof SharedArrayBuffer === 'function'
  ? new Int32Array(new SharedArrayBuffer(4))
  : null;

function syncSleep(ms) {
  if (ms <= 0) return;
  if (SLEEP_ARRAY) {
    try {
      Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
      return;
    } catch {}
  }
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // busy fallback when SharedArrayBuffer is unavailable
  }
}

export function atomicWriteFile(filePath, content, opts = {}) {
  const absPath = path.resolve(filePath);
  const dir = path.dirname(absPath);
  const encoding = opts.encoding ?? 'utf8';
  const mode = opts.mode;

  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(absPath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );

  const writeOpts = { encoding };
  if (process.platform !== 'win32' && mode !== undefined) {
    writeOpts.mode = mode;
  }

  try {
    fs.writeFileSync(tmpPath, content, writeOpts);
    if (process.platform !== 'win32' && mode !== undefined) {
      try { fs.chmodSync(tmpPath, mode); } catch {}
    }

    const maxAttempts = 6;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        fs.renameSync(tmpPath, absPath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (!RETRYABLE_WIN_CODES.has(err?.code) || attempt === maxAttempts) {
          throw err;
        }
        syncSleep(15 * attempt);
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

function normalizeCwd(p, platform = process.platform) {
  if (typeof p !== 'string' || !p.trim()) return '';
  try { return normPath(fs.realpathSync.native(p), platform); }
  catch { return normPath(p, platform); }
}

function parseEntryTimestamp(entry) {
  const raw = entry?.updated_at ?? entry?.updatedAt ?? entry?.started_at ?? entry?.startedAt ?? entry?.timestamp;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

const READ_RETRY_ATTEMPTS = 5;
const TRANSIENT_READ_CODES = new Set([...RETRYABLE_WIN_CODES, 'EMFILE', 'ENFILE', 'EAGAIN']);

// A missing journal is empty. In strict mode (the locked writers) any other
// read failure is retried and then thrown: treating a transiently locked file
// as empty would rewrite the journal with only the new entry.
function readRunsFile(runsFile, { strict = false } = {}) {
  let raw;
  for (let attempt = 1; ; attempt += 1) {
    try {
      raw = fs.readFileSync(runsFile, 'utf8');
      break;
    } catch (err) {
      if (err?.code === 'ENOENT') return [];
      if (!strict) return [];
      if (!TRANSIENT_READ_CODES.has(err?.code) || attempt >= READ_RETRY_ATTEMPTS) throw err;
      syncSleep(20 * attempt);
    }
  }
  const stripped = raw.replace(/^\uFEFF/, '');
  const entries = [];
  for (const line of stripped.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        entries.push(parsed);
      }
    } catch {
      // Skip corrupt JSONL lines gracefully
    }
  }
  return entries;
}

function pruneAndCapRuns(entries, now = Date.now()) {
  const cutoff = now - RUN_RETENTION_MS;
  const kept = entries.filter((entry) => {
    const ts = parseEntryTimestamp(entry);
    return ts === null || ts >= cutoff;
  });
  if (kept.length > MAX_RUN_ENTRIES) {
    return kept.slice(kept.length - MAX_RUN_ENTRIES);
  }
  return kept;
}

function writeRunsFile(runsFile, entries) {
  const pruned = pruneAndCapRuns(entries);
  const body = pruned.length > 0
    ? `${pruned.map((e) => JSON.stringify(e)).join('\n')}\n`
    : '';
  atomicWriteFile(runsFile, body, { mode: 0o600 });
}

const RUNS_LOCK_STALE_MS = 10000;

// Moves the lock aside and deletes it only if it still holds `expected`. A
// plain read-then-unlink could delete a lock another writer created in
// between; after the rename the file can no longer change under us. A lock
// that turns out to belong to someone else is linked back into place.
function removeLockIfContent(lockPath, expected) {
  const asidePath = `${lockPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.release`;
  try {
    fs.renameSync(lockPath, asidePath);
  } catch {
    return false;
  }
  /** @type {string | null} */
  let content = null;
  try { content = fs.readFileSync(asidePath, 'utf8'); } catch {}
  if (content === expected) {
    try { fs.unlinkSync(asidePath); } catch {}
    return true;
  }
  try { fs.linkSync(asidePath, lockPath); } catch {}
  try { fs.unlinkSync(asidePath); } catch {}
  return false;
}

function lockOwnerPid(content) {
  const pid = Number(String(content ?? '').trim().split(/\s+/)[0]);
  return Number.isInteger(pid) ? pid : NaN;
}

// Read-modify-write against runs.jsonl would lose entries when two delegations
// finish together, so writers serialize on a sibling lock file holding
// "<pid> <token>".
function withRunsLock(runsFile, fn) {
  const lockPath = `${runsFile}.lock`;
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  } catch {}
  const ownContent = `${process.pid} ${crypto.randomUUID()}`;
  const deadline = Date.now() + 2000;
  /** @type {number | null} */
  let fd = null;
  while (Date.now() < deadline) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      try { fs.writeFileSync(fd, ownContent, 'utf8'); } catch {}
      break;
    } catch (err) {
      // EPERM/EACCES on Windows can be a delete-pending lock; retry until the
      // deadline instead of writing without the lock.
      if (err?.code !== 'EEXIST' && err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > RUNS_LOCK_STALE_MS) {
          const staleContent = fs.readFileSync(lockPath, 'utf8');
          if (!isPidAlive(lockOwnerPid(staleContent)) && removeLockIfContent(lockPath, staleContent)) {
            continue;
          }
        }
      } catch {
        // The lock vanished or cannot be statted; back off before retrying.
      }
      syncSleep(25);
    }
  }
  if (fd === null) throw new Error('Timed out waiting for the run journal lock');
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    removeLockIfContent(lockPath, ownContent);
  }
}

export function appendRunEntry(cacheDir, entry) {
  const runsFile = path.join(cacheDir, 'runs.jsonl');
  return withRunsLock(runsFile, () => {
    const entries = readRunsFile(runsFile, { strict: true });
    const record = withCheckedConversationId({
      started_at: new Date().toISOString(),
      ...entry,
      ...(entry.cwd ? { cwd: normalizeCwd(entry.cwd) } : {}),
    });
    entries.push(record);
    writeRunsFile(runsFile, entries);
    return record;
  });
}

export function updateRunEntry(cacheDir, runId, patch) {
  if (!runId) return null;
  const runsFile = path.join(cacheDir, 'runs.jsonl');
  return withRunsLock(runsFile, () => {
    const entries = readRunsFile(runsFile, { strict: true });
    let idx = -1;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const e = entries[i];
      if (e.run_id === runId || e.runId === runId || e.id === runId) {
        idx = i;
        break;
      }
    }
    if (idx === -1) return null;
    const updated = withCheckedConversationId({
      ...entries[idx],
      ...patch,
      updated_at: patch?.updated_at ?? new Date().toISOString(),
    });
    entries[idx] = updated;
    writeRunsFile(runsFile, entries);
    return updated;
  });
}

/**
 * @param {string} cacheDir
 * @param {{ cwd?: string | null, limit?: number, status?: string | null }} [options]
 */
export function listRuns(cacheDir, { cwd, limit = 20, status = null } = {}) {
  const runsFile = path.join(cacheDir, 'runs.jsonl');
  const entries = readRunsFile(runsFile);
  const targetCwd = cwd ? normalizeCwd(cwd) : null;
  const targetStatus = typeof status === 'string' && status.trim() ? status.trim().toUpperCase() : null;
  const filtered = entries.filter((e) => {
    if (targetCwd && (typeof e.cwd !== 'string' || normalizeCwd(e.cwd) !== targetCwd)) return false;
    if (targetStatus && String(e.status || '').trim().toUpperCase() !== targetStatus) return false;
    return true;
  });

  const newestFirst = [...filtered].reverse();
  if (Number.isFinite(limit) && limit >= 0) {
    return newestFirst.slice(0, limit);
  }
  return newestFirst;
}

export function journalCwdMatches(entryCwd, targetCwd) {
  if (!targetCwd) return true;
  return typeof entryCwd === 'string' && normalizeCwd(entryCwd) === normalizeCwd(targetCwd);
}

const RECENT_READ_MAX_BYTES = 4 * 1024 * 1024;
const RECENT_READ_MAX_ENTRIES = 5000;

/**
 * Oldest-first journal entries from the end of runs.jsonl, read without the
 * lock. At most `maxBytes` are read from the tail of the file and at most
 * `maxEntries` entries kept, so a journal written by another build or edited
 * by hand cannot make a summary unbounded; `truncated` says older entries
 * were left out.
 * @param {string} cacheDir
 * @param {{maxBytes?: number, maxEntries?: number}} [opts]
 * @returns {{entries: Record<string, unknown>[], truncated: boolean}}
 */
export function readRecentRuns(cacheDir, { maxBytes = RECENT_READ_MAX_BYTES, maxEntries = RECENT_READ_MAX_ENTRIES } = {}) {
  const runsFile = path.join(cacheDir, 'runs.jsonl');
  let fd;
  try {
    fd = fs.openSync(runsFile, 'r');
  } catch {
    return { entries: [], truncated: false };
  }
  let text = '';
  let truncated = false;
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const start = size - length;
    const buf = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = fs.readSync(fd, buf, read, length - read, start + read);
      if (n <= 0) break;
      read += n;
    }
    text = buf.subarray(0, read).toString('utf8');
    if (start > 0) {
      truncated = true;
      const firstBreak = text.indexOf('\n');
      text = firstBreak === -1 ? '' : text.slice(firstBreak + 1);
    }
  } catch {
    return { entries: [], truncated: false };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
  const entries = [];
  for (const line of text.replace(/^\ufeff/, '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) entries.push(parsed);
    } catch {
      // A torn or corrupt line is skipped, as readRunsFile does.
    }
  }
  if (entries.length > maxEntries) {
    return { entries: entries.slice(entries.length - maxEntries), truncated: true };
  }
  return { entries, truncated };
}

const USAGE_TOKEN_KEYS = ['input_tokens', 'output_tokens', 'total_tokens', 'cached_input_tokens', 'reasoning_tokens'];

function countOf(value) {
  return Array.isArray(value) ? value.length : 0;
}

/**
 * Counts a run's journal entry keeps from its envelope: token usage when
 * agy reported it, permission denials, policy violations and warnings.
 * Only numbers are kept, never response, prompt or path text, so the journal
 * stays free of workspace content.
 * @param {any} envelope
 * @returns {Record<string, unknown>}
 */
export function journalResultFields(envelope) {
  const env = envelope && typeof envelope === 'object' ? envelope : {};
  const fields = {};
  const measured = env.budget?.used;
  const usage = measured && Number.isFinite(measured.tokens)
    ? { ...measured, total_tokens: measured.tokens } : env.usage;
  const cost = env.budget?.used?.cost_usd;
  if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) fields.estimated_cost_usd = cost;
  if (env.budget?.usage_incomplete === true) fields.usage_incomplete = true;
  if (env.budget?.cost_incomplete === true) fields.cost_incomplete = true;
  if (usage) {
    const kept = {};
    for (const key of USAGE_TOKEN_KEYS) {
      const n = usage[key];
      if (typeof n === 'number' && Number.isFinite(n) && n >= 0) kept[key] = Math.round(n);
    }
    const normalized = normalizeUsage(usage);
    if (normalized) {
      if (normalized.input) kept.input_tokens ??= Math.round(normalized.input);
      if (normalized.output) kept.output_tokens ??= Math.round(normalized.output);
      if (normalized.thinking) kept.reasoning_tokens ??= Math.round(normalized.thinking);
      if (normalized.cache_read) kept.cached_input_tokens ??= Math.round(normalized.cache_read);
      if (kept.total_tokens !== undefined || !Object.keys(kept).length || normalized.tokens > normalized.input + normalized.output || typeof usage.totalTokens === 'number') {
        kept.total_tokens = Math.round(normalized.tokens);
      }
    }
    if (Object.keys(kept).length > 0) fields.usage = kept;
  }
  fields.denied_action_count = countOf(env.denied_actions);
  if (Array.isArray(env.policy_decisions)) {
    fields.policy_denial_count = env.policy_decisions.filter((d) => d && d.decision === 'deny').length;
  }
  if (Array.isArray(env.policy_violations)) {
    fields.policy_violation_count = env.policy_violations.length;
  }
  fields.warning_count = countOf(env.warnings);
  return fields;
}

export function findLastRun(cacheDir, cwd) {
  const runs = listRuns(cacheDir, { cwd, limit: Infinity });
  for (const entry of runs) {
    if (isConversationId(entry.conversation_id ?? entry.conversationId)) return entry;
  }
  return null;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readOwnerFile(ownerFile) {
  try {
    const parsed = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function isLockStale(lockDir, owner) {
  const now = Date.now();
  if (!owner) {
    try {
      const st = fs.statSync(lockDir);
      return (now - st.mtimeMs) >= ORPHAN_LOCK_DIR_GRACE_MS;
    } catch {
      return true;
    }
  }
  const startedMs = typeof owner.startedAt === 'string' ? Date.parse(owner.startedAt) : Number(owner.startedAt);
  if (Number.isFinite(startedMs) && (now - startedMs) >= LOCK_STALE_MS) {
    return true;
  }
  if (!isPidAlive(Number(owner.pid))) {
    return true;
  }
  return false;
}

export function acquireConversationLock(cacheDir, conversationId) {
  const lockHash = crypto.createHash('sha256').update(String(conversationId)).digest('hex');
  const locksRoot = path.join(cacheDir, 'locks');
  const lockDir = path.join(locksRoot, lockHash);
  const ownerFile = path.join(lockDir, 'owner.json');

  fs.mkdirSync(locksRoot, { recursive: true });

  const makeGrant = (token) => {
    let released = false;
    return {
      acquired: true,
      release() {
        if (released) return;
        released = true;
        try {
          const cur = readOwnerFile(ownerFile);
          if (cur && cur.token && cur.token !== token) return;
          fs.rmSync(lockDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        } catch {}
      },
    };
  };

  const tryCreate = () => {
    fs.mkdirSync(lockDir);
    const token = crypto.randomUUID();
    const payload = {
      pid: process.pid,
      conversationId: String(conversationId),
      startedAt: new Date().toISOString(),
      token,
    };
    try {
      atomicWriteFile(ownerFile, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    } catch (err) {
      try { fs.rmSync(lockDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
      throw err;
    }
    return makeGrant(token);
  };

  try {
    return tryCreate();
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }

  let owner = readOwnerFile(ownerFile);
  if (!owner) {
    syncSleep(25);
    owner = readOwnerFile(ownerFile);
  }

  if (isLockStale(lockDir, owner)) {
    const curOwner = readOwnerFile(ownerFile);
    const stillStale = !curOwner
      || (owner && curOwner.token === owner.token)
      || isLockStale(lockDir, curOwner);
    if (stillStale) {
      const staleDir = `${lockDir}.stale.${crypto.randomUUID()}`;
      let renamed = false;
      try {
        fs.renameSync(lockDir, staleDir);
        renamed = true;
      } catch (renameErr) {
        // ENOENT means another contender already reaped or released lockDir.
        if (renameErr?.code !== 'ENOENT') {
          syncSleep(25);
        }
      }
      if (renamed) {
        try {
          fs.rmSync(staleDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        } catch {}
      }
    }
    try {
      return tryCreate();
    } catch (retryErr) {
      if (retryErr?.code !== 'EEXIST') throw retryErr;
      owner = readOwnerFile(ownerFile);
    }
  }

  return {
    acquired: false,
    ownerPid: Number.isInteger(Number(owner?.pid)) ? Number(owner.pid) : null,
    startedAt: typeof owner?.startedAt === 'string' ? owner.startedAt : null,
  };
}
