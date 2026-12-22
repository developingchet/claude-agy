import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { EXIT, classifyOutcome, killProcessTree, runAgyTurn } from '../scripts/agy.mjs';
import { runAgyAcpTurn } from '../scripts/lib/acp.mjs';
import {
  isPidAlive,
  runWrapperAsync,
  waitForCondition,
  withTempDir,
  writePromptFile,
} from './helpers/agy-harness.mjs';

// ---------------------------------------------------------------------------
// 10. Cancellation & Windows process-tree cleanup
// ---------------------------------------------------------------------------
test('10a. Stall-triggered termination kills both fake-agy child and its spawned Node grandchild', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Spawn grandchild and hang.');
    const childPidFile = path.join(dir, 'child.pid');
    const grandchildPidFile = path.join(dir, 'grandchild.pid');

    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--stall-timeout', '1'],
      {
        env: {
          FAKE_AGY_SCENARIO: 'spawn_grandchild_hang',
          FAKE_AGY_CHILD_PID_FILE: childPidFile,
          FAKE_AGY_GRANDCHILD_PID_FILE: grandchildPidFile,
        },
      },
    );

    assert.equal(res.code, EXIT.TIMEOUT);
    assert.equal(res.json?.conversation_id, 'conv-tree-789');
    assert.ok(fs.existsSync(childPidFile), 'child PID file must exist');
    assert.ok(fs.existsSync(grandchildPidFile), 'grandchild PID file must exist');

    const childPid = Number(fs.readFileSync(childPidFile, 'utf8').trim());
    const grandchildPid = Number(fs.readFileSync(grandchildPidFile, 'utf8').trim());
    assert.ok(Number.isInteger(childPid) && childPid > 0);
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);

    const bothDead = await waitForCondition(() => !isPidAlive(childPid) && !isPidAlive(grandchildPid), 5000);
    const childStillAlive = isPidAlive(childPid);
    const grandchildStillAlive = isPidAlive(grandchildPid);
    // Defensive cleanup if assertion is about to fail
    if (!bothDead) {
      try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
    assert.equal(bothDead, true, `Leaked process(es): child(${childPid})=${childStillAlive}, grandchild(${grandchildPid})=${grandchildStillAlive}`);
  });
});

test('10b. Direct killProcessTree terminates child and grandchild with zero leaks and CANCELED maps to exit 130', async () => {
  const canceledOutcome = classifyOutcome({ canceled: true });
  assert.equal(canceledOutcome.exitCode, EXIT.CANCELED);
  assert.equal(canceledOutcome.status, 'CANCELED');

  await withTempDir(async (dir) => {
    const grandchildPidFile = path.join(dir, 'direct-grandchild.pid');
    const spawnerScript = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore', windowsHide: true });
      fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid), 'utf8');
      setInterval(() => {}, 1000);
    `;
    const child = spawn(process.execPath, ['-e', spawnerScript], {
      stdio: 'ignore',
      windowsHide: true,
      detached: process.platform !== 'win32',
    });

    let grandchildPid = null;
    try {
      const ready = await waitForCondition(() => {
        if (!fs.existsSync(grandchildPidFile)) return false;
        try {
          return /^\d+$/.test(fs.readFileSync(grandchildPidFile, 'utf8').trim());
        } catch {
          return false;
        }
      }, 5000);
      assert.equal(ready, true, 'Grandchild PID file with valid integer PID was not written in time');
      grandchildPid = Number(fs.readFileSync(grandchildPidFile, 'utf8').trim());
      assert.equal(isPidAlive(child.pid), true, 'Child should be alive before killProcessTree');
      assert.equal(isPidAlive(grandchildPid), true, 'Grandchild should be alive before killProcessTree');

      await killProcessTree(child);

      const bothDead = await waitForCondition(() => !isPidAlive(child.pid) && !isPidAlive(grandchildPid), 5000);
      const childStillAlive = isPidAlive(child.pid);
      const grandchildStillAlive = isPidAlive(grandchildPid);
      assert.equal(bothDead, true, `killProcessTree leaked process(es): child(${child.pid})=${childStillAlive}, grandchild(${grandchildPid})=${grandchildStillAlive}`);
    } finally {
      if (grandchildPid && isPidAlive(grandchildPid)) {
        try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
      }
      if (child.pid && isPidAlive(child.pid)) {
        try { process.kill(child.pid, 'SIGKILL'); } catch {}
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 13. Environment hygiene
// ---------------------------------------------------------------------------
test('13. Delegated auth/API env vars are scrubbed and MSYS2_ARG_CONV_EXCL is set to *', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Inspect child env.');
    const expectedKeys = [
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'GOOGLE_GEMINI_BASE_URL',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'GOOGLE_GENAI_USE_VERTEXAI',
      'AGY_ADC_AUTH',
      'GOOGLE_GENAI_USE_ENTERPRISE',
      'ANTIGRAVITY_PROJECT_ID',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'CLAUDE_CODE_OAUTH_TOKEN',
    ];
    const injected = {};
    for (const k of expectedKeys) injected[k] = `secret-${k}`;

    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { ...injected, FAKE_AGY_SCENARIO: 'inspect_env' } },
    );

    assert.equal(res.code, EXIT.SUCCESS);
    assert.deepEqual(res.json?.structured_output?.presentScrubbed, []);
    assert.equal(res.json?.structured_output?.msys2ArgConvExcl, '*');
  });
});

// ---------------------------------------------------------------------------
// 35. --stream-progress, --cancel-file (stream-json & acp), and kill-pid
// ---------------------------------------------------------------------------
test('35. --stream-progress emits AGY_PROGRESS NDJSON, --cancel-file aborts cleanly with exit 130, and kill-pid terminates process trees', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Run with stream-progress and cancel-file tests.');

    // 35a. --stream-progress emits child_pid, init, tool, subagent, done
    const streamRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--stream-progress'],
      { env: { FAKE_AGY_SCENARIO: 'active_done_subagents' } },
    );
    assert.equal(streamRes.code, EXIT.SUCCESS, `35a failed: ${JSON.stringify(streamRes.json)}`);
    const progressEvents = streamRes.stderr
      .split(/\r?\n/)
      .filter((l) => l.startsWith('AGY_PROGRESS:'))
      .map((l) => JSON.parse(l.slice('AGY_PROGRESS:'.length).trim()));
    assert.ok(progressEvents.some((e) => e.event === 'child_pid' && Number.isInteger(e.pid) && e.pid > 0));
    assert.ok(
      progressEvents.some((e) => e.event === 'child_pid' && Number.isSafeInteger(e.started_at) && Math.abs(Date.now() - e.started_at) < 120000),
      'child_pid carries the spawn time for later PID-reuse checks',
    );
    assert.ok(progressEvents.some((e) => e.event === 'init' && e.conversation_id === 'conv-sub-1'));
    assert.ok(progressEvents.some((e) => e.event === 'tool' && e.name === 'view_file' && e.state === 'ACTIVE'));
    assert.ok(progressEvents.some((e) => e.event === 'tool' && e.name === 'view_file' && e.state === 'DONE'));
    assert.ok(progressEvents.some((e) => e.event === 'subagent' && e.count === 2));
    assert.ok(progressEvents.some((e) => e.event === 'done' && e.status === 'SUCCESS' && e.exit_code === 0));

    // 35b. --cancel-file aborts hung stream-json run promptly with exit 130
    const cancelStream = path.join(dir, 'cancel-stream.flag');
    const streamHangPromise = runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--cancel-file', cancelStream, '--stall-timeout', '30'],
      { env: { FAKE_AGY_SCENARIO: 'stall_hang' } },
    );
    await new Promise((r) => setTimeout(r, 350));
    fs.writeFileSync(cancelStream, 'cancel\n', 'utf8');
    const canceledStreamRes = await streamHangPromise;
    assert.equal(canceledStreamRes.code, EXIT.CANCELED);
    assert.equal(canceledStreamRes.json?.status, 'CANCELED');
    assert.ok(canceledStreamRes.durationMs < 8000, `Expected prompt stream cancel, took ${canceledStreamRes.durationMs}ms`);

    // 35c. --cancel-file aborts hung ACP run promptly with exit 130
    const cancelAcp = path.join(dir, 'cancel-acp.flag');
    const acpHangPromise = runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--cancel-file', cancelAcp, '--stall-timeout', '30'],
      { env: { FAKE_AGY_SCENARIO: 'acp_hang' } },
    );
    await new Promise((r) => setTimeout(r, 350));
    fs.writeFileSync(cancelAcp, 'cancel\n', 'utf8');
    const canceledAcpRes = await acpHangPromise;
    assert.equal(canceledAcpRes.code, EXIT.CANCELED);
    assert.equal(canceledAcpRes.json?.status, 'CANCELED');
    assert.ok(canceledAcpRes.durationMs < 8000, `Expected prompt ACP cancel, took ${canceledAcpRes.durationMs}ms`);

    // 35d. kill-pid rejects invalid PIDs and kills a real child + grandchild process tree
    const badPidRes = await runWrapperAsync(['kill-pid', 'not-a-pid']);
    assert.equal(badPidRes.code, EXIT.USAGE_ERROR);
    const lowPidRes = await runWrapperAsync(['kill-pid', '1']);
    assert.equal(lowPidRes.code, EXIT.USAGE_ERROR);

    const gcPidFile = path.join(dir, 'killpid-gc.pid');
    const spawner = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore', windowsHide: true });
      fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid), 'utf8');
      setInterval(() => {}, 1000);
    `;
    const victim = spawn(process.execPath, ['-e', spawner], {
      stdio: 'ignore',
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    let gcPid = null;
    try {
      const ready = await waitForCondition(() => fs.existsSync(gcPidFile) && /^\d+$/.test(fs.readFileSync(gcPidFile, 'utf8').trim()), 5000);
      assert.equal(ready, true);
      gcPid = Number(fs.readFileSync(gcPidFile, 'utf8').trim());
      assert.equal(isPidAlive(victim.pid), true);
      assert.equal(isPidAlive(gcPid), true);

      const killRes = await runWrapperAsync(['kill-pid', String(victim.pid)]);
      assert.equal(killRes.code, EXIT.SUCCESS);
      assert.equal(killRes.json?.status, 'KILLED');
      assert.equal(killRes.json?.pid, victim.pid);

      const dead = await waitForCondition(() => !isPidAlive(victim.pid) && !isPidAlive(gcPid), 5000);
      assert.equal(dead, true, 'kill-pid must terminate child and grandchild with zero leaks');
    } finally {
      if (gcPid && isPidAlive(gcPid)) { try { process.kill(gcPid, 'SIGKILL'); } catch {} }
      if (victim.pid && isPidAlive(victim.pid)) { try { process.kill(victim.pid, 'SIGKILL'); } catch {} }
    }
  });
});

// ---------------------------------------------------------------------------
// 53. Process cleanup after exit and PID reuse
// ---------------------------------------------------------------------------
test('53. killProcessTree leaves an exited child alone, and kill-pid/kill-pids refuse a PID whose start time differs', async () => {
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore', windowsHide: true });
  const startedAt = Date.now();
  const staleStart = startedAt - 3_600_000;
  try {
    assert.equal(await waitForCondition(() => isPidAlive(sleeper.pid), 5000), true);

    // A record whose process already exited must not reach a live PID.
    await killProcessTree({ pid: sleeper.pid, exitCode: 0, signalCode: null, kill() {} });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(isPidAlive(sleeper.pid), true, 'an exited child record must not kill the PID');

    const badStart = await runWrapperAsync(['kill-pid', String(sleeper.pid), '--started-at', 'yesterday']);
    assert.equal(badStart.code, EXIT.USAGE_ERROR);

    const reused = await runWrapperAsync(['kill-pid', String(sleeper.pid), '--started-at', String(staleStart)]);
    assert.equal(reused.code, EXIT.PERMISSION_DENIED, JSON.stringify(reused.json));
    assert.match(reused.json?.error ?? '', /PID was reused/);
    assert.equal(isPidAlive(sleeper.pid), true);

    const batchReused = await runWrapperAsync(['kill-pids', '--trusted', [sleeper.pid, staleStart].join('@')]);
    assert.equal(batchReused.code, EXIT.SUCCESS);
    assert.deepEqual(batchReused.json?.killed, []);
    assert.deepEqual(batchReused.json?.skipped, [{ pid: sleeper.pid, reason: 'pid-reused' }]);
    assert.equal(isPidAlive(sleeper.pid), true);

    const batchOk = await runWrapperAsync(['kill-pids', '--trusted', [sleeper.pid, startedAt].join('@')]);
    assert.equal(batchOk.code, EXIT.SUCCESS);
    assert.deepEqual(batchOk.json?.killed, [sleeper.pid], JSON.stringify(batchOk.json));
    assert.equal(await waitForCondition(() => !isPidAlive(sleeper.pid), 5000), true);
  } finally {
    if (isPidAlive(sleeper.pid)) { try { process.kill(sleeper.pid, 'SIGKILL'); } catch {} }
  }
});

test('a stopped turn ends only after the kill of its process group has finished', { timeout: 20000 }, async () => {
  let ended = false;
  const slowKill = async (/** @type {import('node:child_process').ChildProcess} */ child) => {
    child.kill('SIGKILL');
    await new Promise((resolve) => { child.once('close', resolve); });
    await new Promise((resolve) => { setTimeout(resolve, 700); });
    ended = true;
  };
  const hang = ['-e', 'setInterval(() => {}, 1000)'];

  const acp = await runAgyAcpTurn({
    agyInvocation: { command: process.execPath, prefixArgs: hang }, cwd: process.cwd(), promptText: 'x', timeoutMs: 200, killProcessTree: slowKill,
  });
  assert.equal(acp.timedOut, true);
  assert.equal(ended, true, 'ACP');

  ended = false;
  const stream = await runAgyTurn(
    { command: process.execPath, prefixArgs: hang }, [], 'x',
    { readOnly: true, stallTimeout: 0, timeout: { outerWallMs: 200 } }, process.cwd(), process.env, { killProcessTree: slowKill },
  );
  assert.equal(stream.timedOut, true);
  assert.equal(ended, true, 'stream-json');
});

// Stands in for a POSIX process group whose leader ends on SIGTERM and whose
// other member may ignore it, so the signals are checked on every host.
function fakeGroup({ memberIgnoresTerm }) {
  const child = { pid: 4242, exitCode: null, signalCode: null, kill() {} };
  const signals = [];
  let member = true;
  const kill = (pid, signal) => {
    if (pid !== -child.pid) throw new Error(`unexpected signal ${signal} to ${pid}`);
    if (child.signalCode !== null && !member) throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    if (signal === 0) return true;
    signals.push(signal);
    if (signal === 'SIGKILL' || !memberIgnoresTerm) member = false;
    child.signalCode ??= signal;
    return true;
  };
  return { child, signals, kill };
}

test('a stop on Linux or macOS kills a group member that ignores SIGTERM after the leader has exited', async (t) => {
  const group = fakeGroup({ memberIgnoresTerm: true });
  const mocked = t.mock.method(process, 'kill', group.kill);
  await killProcessTree(group.child, 'linux');
  assert.deepEqual(group.signals, ['SIGTERM', 'SIGKILL']);

  const clean = fakeGroup({ memberIgnoresTerm: false });
  mocked.mock.mockImplementation(clean.kill);
  await killProcessTree(clean.child, 'linux');
  assert.deepEqual(clean.signals, ['SIGTERM'], 'a group that ended gets no second signal');
});

test('a descendant that ignores SIGTERM does not outlive a stop', { skip: process.platform === 'win32' && 'needs POSIX signals' }, async () => {
  const member = "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000);";
  const leader = `const c = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(member)}], { stdio: ['ignore', 'pipe', 'ignore'] });
    c.stdout.once('data', () => process.stdout.write(String(c.pid)));`;
  const child = spawn(process.execPath, ['-e', leader], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const pid = Number(await new Promise((resolve) => { child.stdout.once('data', resolve); }));
  try {
    assert.equal(isPidAlive(pid), true);
    await killProcessTree(child);
    assert.equal(await waitForCondition(() => !isPidAlive(pid), 5000), true);
  } finally {
    if (isPidAlive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  }
});

test('only definitive absence confirms a stopped PID', async () => {
  const { confirmedGone } = await import('../scripts/lib/cmd-kill.mjs');
  for (const code of ['ESRCH', 'EPERM', 'EACCES', 'EINVAL', 'UNKNOWN']) {
    assert.equal(confirmedGone(42, () => { throw Object.assign(new Error(), { code }); }), code === 'ESRCH');
  }
  assert.equal(confirmedGone(42, () => true), false);
});
