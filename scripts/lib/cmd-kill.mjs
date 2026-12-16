import { spawnSync } from 'node:child_process';
import { EXIT, emitJson, fail, stripFormatFlags } from './cli.mjs';
import {
  KILL_PID_ALLOWED_NAME_RE,
  TASKKILL_EXE,
  checkRecordedStart,
  getProcessImageName,
  getProcessImageNamesBatch,
  getProcessStartTimes,
  killProcessTree,
  parseStartedAt,
} from './process-tree.mjs';

const BWRAP_NAME_RE = /^bwrap$/i;

/**
 * Whether stopping a process of this image name needs the start time the
 * run recorded: a contained run's child is bubblewrap, which other programs
 * also start.
 * @param {string} baseName
 * @returns {boolean}
 */
export function killNeedsStartTime(baseName) {
  return BWRAP_NAME_RE.test(baseName);
}

export async function cmdKillPid(rest = []) {
  const { args: rawArgs, pretty } = stripFormatFlags(rest, false);
  const args = [];
  /** @type {number | null} */
  let startedAt = null;
  for (let i = 0; i < rawArgs.length; i += 1) {
    if (rawArgs[i] === '--started-at') {
      if (i + 1 >= rawArgs.length) fail('Usage: node agy.mjs kill-pid <pid> [--started-at <epoch-ms>]');
      startedAt = parseStartedAt(rawArgs[i + 1], '--started-at');
      i += 1;
    } else {
      args.push(rawArgs[i]);
    }
  }
  if (args.length !== 1) fail('Usage: node agy.mjs kill-pid <pid> [--started-at <epoch-ms>]');
  const raw = String(args[0] ?? '').trim();
  if (!/^\d+$/.test(raw)) fail(`Invalid PID for kill-pid: ${args[0]}`);
  const pid = Number(raw);
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) {
    fail(`Invalid or unsafe PID for kill-pid: ${args[0]}`);
  }
  if (startedAt !== null) {
    const startReason = checkRecordedStart(pid, startedAt, getProcessStartTimes([pid]));
    if (startReason !== null) {
      fail(
        `Refused kill-pid for PID ${pid}: ${startReason === 'pid-reused' ? 'its start time does not match the recorded process, so the PID was reused' : 'could not verify its start time'}`,
        EXIT.PERMISSION_DENIED,
        'PERMISSION_DENIED',
      );
    }
  }
  const imageName = getProcessImageName(pid);
  if (imageName === null && process.env.CLAUDE_AGY_ALLOW_UNKNOWN_PID !== '1') {
    fail(`Refused kill-pid for PID ${pid}: could not verify process identity`, EXIT.PERMISSION_DENIED, 'PERMISSION_DENIED');
  }
  if (imageName !== null) {
    const baseName = imageName.replace(/^.*[\\/]/, '');
    if (!KILL_PID_ALLOWED_NAME_RE.test(baseName)) {
      fail(`Refused kill-pid for PID ${pid}: process "${baseName}" is not agy or node`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
    }
    // bwrap is also any other program's sandbox; only the recorded start
    // time ties a bwrap PID to the run that started it.
    if (killNeedsStartTime(baseName) && startedAt === null) {
      fail(`Refused kill-pid for PID ${pid}: a bwrap process is stopped only with --started-at <epoch-ms> from its run`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
    }
  }
  await killProcessTree({ pid, exitCode: null, signalCode: null, kill() {} });
  emitJson({ ok: true, status: 'KILLED', exit_code: EXIT.SUCCESS, pid }, pretty);
  return EXIT.SUCCESS;
}

export async function cmdKillPids(rest = []) {
  const { args: cleanArgs, pretty } = stripFormatFlags(rest, false);
  const usage = 'Usage: node agy.mjs kill-pids [--trusted] <pid[@started-at-ms]...>';
  if (cleanArgs.length === 0) fail(usage);
  const pids = [];
  const recordedStarts = new Map();
  let trusted = false;
  for (const raw of cleanArgs) {
    const value = String(raw ?? '').trim();
    if (value === '--trusted') {
      trusted = true;
      continue;
    }
    const match = /^(\d+)(?:@(.+))?$/.exec(value);
    if (!match) fail(`Invalid PID for kill-pids: ${raw}`);
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) {
      fail(`Invalid or unsafe PID for kill-pids: ${raw}`);
    }
    if (match[2] !== undefined) recordedStarts.set(pid, parseStartedAt(match[2], `start time for PID ${pid}`));
    pids.push(pid);
  }
  if (pids.length === 0) fail(usage);
  const killed = [];
  const skipped = [];
  // A stored PID alone cannot identify a live process after PID reuse; a
  // recorded start time, when the caller has one, is compared as well.
  const startTimes = new Map();
  const imageNames = getProcessImageNamesBatch(pids, process.platform, { snapshotOnly: trusted, startTimes });
  const needStart = [...recordedStarts.keys()].filter((pid) => !startTimes.has(pid) && imageNames.has(pid));
  if (needStart.length > 0) {
    for (const [pid, ms] of getProcessStartTimes(needStart)) startTimes.set(pid, ms);
  }
  const approved = [];
  for (const pid of pids) {
    if (trusted && !imageNames.has(pid)) {
      let reason = 'identity-unverified';
      try { process.kill(pid, 0); } catch (err) {
        if (err?.code === 'ESRCH') reason = 'not-running';
      }
      skipped.push({ pid, reason });
      continue;
    }
    const imageName = imageNames.get(pid) ?? null;
    if (imageName === null && process.env.CLAUDE_AGY_ALLOW_UNKNOWN_PID !== '1') {
      skipped.push({ pid, reason: 'identity-unverified' });
      continue;
    }
    if (imageName !== null) {
      const baseName = imageName.replace(/^.*[\\/]/, '');
      if (!KILL_PID_ALLOWED_NAME_RE.test(baseName)) {
        skipped.push({ pid, reason: `not-agy-or-node:${baseName}` });
        continue;
      }
      if (killNeedsStartTime(baseName) && !recordedStarts.has(pid)) {
        skipped.push({ pid, reason: 'bwrap-needs-start-time' });
        continue;
      }
    }
    const startReason = checkRecordedStart(pid, recordedStarts.get(pid), startTimes);
    if (startReason !== null) {
      skipped.push({ pid, reason: startReason });
      continue;
    }
    approved.push(pid);
  }

  // One taskkill invocation for the whole batch keeps the call inside the Mod's
  // session.end budget; per-PID tree kills would not finish. The timeout stays
  // below that budget so this process always prints its JSON.
  if (process.platform === 'win32' && approved.length > 0) {
    const args = ['/F', '/T'];
    for (const pid of approved) args.push('/PID', String(pid));
    const res = spawnSync(TASKKILL_EXE, args, {
      shell: false, windowsHide: true, encoding: 'utf8', timeout: 900,
    });
    if (res.status === 0) {
      killed.push(...approved);
    } else if (trusted) {
      // taskkill exits non-zero when any PID is already gone, though it still
      // kills the rest. Report only what is verifiably gone; the caller keeps
      // the rest as orphans instead of waiting on slow per-PID kills.
      // Never send a second termination signal to a PID from the old snapshot.
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      } catch {}
      for (const pid of approved) {
        let alive = false;
        try {
          process.kill(pid, 0);
          alive = true;
        } catch (err) {
          alive = err?.code === 'EPERM';
        }
        if (alive) skipped.push({ pid, reason: 'still-running' });
        else killed.push(pid);
      }
    } else {
      for (const pid of approved) {
        await killProcessTree({ pid, exitCode: null, signalCode: null, kill() {} });
        killed.push(pid);
      }
    }
  } else {
    const pending = new Set(approved);
    await Promise.all(approved.map(async (pid) => {
      await killProcessTree({ pid, exitCode: null, signalCode: null, kill() {} });
      // Sending a signal alone is not proof of exit. Never signal a second time
      // while polling, and keep a PID with ambiguous permissions unresolved.
      for (let attempt = 0; attempt < 6; attempt++) {
        try { process.kill(pid, 0); } catch (err) {
          if (err?.code === 'ESRCH') { pending.delete(pid); killed.push(pid); return; }
          break;
        }
        if (attempt < 5) await new Promise(resolve => setTimeout(resolve, 20));
      }
    }));
    // A parent synchronously waiting for this helper cannot reap a dead child
    // until we return. A zombie still has a PID but can no longer execute.
    if (pending.size) {
      const result = spawnSync('ps', ['-p', [...pending].join(','), '-o', 'pid=,stat='], {
        shell: false, timeout: 250, encoding: 'utf8', maxBuffer: 512 * 1024,
      });
      if (result.status === 0) {
        for (const row of result.stdout.split(/\r?\n/)) {
          const match = /^\s*(\d+)\s+Z/.exec(row);
          if (match && pending.delete(Number(match[1]))) killed.push(Number(match[1]));
        }
      }
      for (const pid of pending) skipped.push({ pid, reason: 'still-running' });
    }
  }
  emitJson({ ok: true, status: 'KILLED', exit_code: EXIT.SUCCESS, killed, skipped }, pretty);
  return EXIT.SUCCESS;
}
