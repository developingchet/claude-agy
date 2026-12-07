import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { EXIT } from '../scripts/agy.mjs';
import {
  acquireConversationLock,
  appendRunEntry,
  findLastRun,
  isConversationId,
  listRuns,
  updateRunEntry,
} from '../scripts/lib/journal.mjs';
import {
  baseEnv,
  readSpawnLog,
  runWrapperAsync,
  withTempDir,
  writePromptFile,
} from './helpers/agy-harness.mjs';

test('journal preserves an active lock and resumes through a workspace alias', async () => {
  await withTempDir(async (dir) => {
    const real = path.join(dir, 'workspace');
    const alias = path.join(dir, 'alias');
    fs.mkdirSync(real);
    fs.symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const lock = path.join(dir, 'runs.jsonl.lock');
    fs.writeFileSync(lock, String(process.pid));
    fs.utimesSync(lock, new Date(0), new Date(0));
    const run = { run_id: 'alias-test', cwd: alias, conversation_id: 'same-conversation' };
    assert.throws(() => appendRunEntry(dir, run), /journal lock/);
    assert.equal(fs.existsSync(path.join(dir, 'runs.jsonl')), false);
    assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid));
    fs.unlinkSync(lock);
    appendRunEntry(dir, run);
    assert.equal(findLastRun(dir, real)?.conversation_id, run.conversation_id);
    assert.equal(findLastRun(dir, alias)?.conversation_id, run.conversation_id);
  });
});

test('journal stores and returns only conversation ids that cannot read as a flag', async () => {
  await withTempDir(async (dir) => {
    const cwd = path.join(dir, 'workspace');
    fs.mkdirSync(cwd);
    assert.equal(isConversationId('0f8fad5b-d9cb-469f-a165-70867728950e'), true);
    assert.equal(isConversationId('ses_fake01'), true);
    for (const bad of ['--dangerously-bypass-approvals-and-sandbox', '-x', 'a b', '', 'x'.repeat(129), 42, null]) {
      assert.equal(isConversationId(bad), false, JSON.stringify(bad));
    }
    appendRunEntry(dir, { run_id: 'good', cwd, conversation_id: 'conv-good' });
    const appended = appendRunEntry(dir, { run_id: 'bad', cwd, conversation_id: '--dangerously-bypass-approvals-and-sandbox' });
    assert.equal(appended.conversation_id, null);
    assert.equal(updateRunEntry(dir, 'good', { conversation_id: '-c' }).conversation_id, null);
    appendRunEntry(dir, { run_id: 'later', cwd, conversation_id: 'conv-later' });
    const lines = fs.readFileSync(path.join(dir, 'runs.jsonl'), 'utf8');
    fs.writeFileSync(path.join(dir, 'runs.jsonl'), lines.replace('"conv-later"', '"--yolo"'));
    assert.equal(findLastRun(dir, cwd), null, 'an edited entry is not returned and no invalid id is resumed');
  });
});

// ---------------------------------------------------------------------------
// 28. runs.jsonl journal, runs subcommand, --resume-last, conversation locks
// ---------------------------------------------------------------------------
test('28. runs.jsonl journal, runs subcommand, --resume-last, and concurrent/stale conversation locks', async () => {
  await withTempDir(async (dir) => {
    const cacheDir = path.join(dir, 'cache');
    const workA = path.join(dir, 'work-a');
    const workB = path.join(dir, 'work-b');
    fs.mkdirSync(workA, { recursive: true });
    fs.mkdirSync(workB, { recursive: true });
    const promptPath = writePromptFile(dir, 'Journaled run.');

    // Run 1 in workA
    const r1 = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', workA, '--no-git-diff'],
      { env: { CLAUDE_AGY_CACHE_DIR: cacheDir, FAKE_AGY_CONVERSATION_ID: 'conv-journal-a1' } },
    );
    assert.equal(r1.code, EXIT.SUCCESS);

    // Run 2 in workB
    const r2 = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', workB, '--no-git-diff'],
      { env: { CLAUDE_AGY_CACHE_DIR: cacheDir, FAKE_AGY_CONVERSATION_ID: 'conv-journal-b1' } },
    );
    assert.equal(r2.code, EXIT.SUCCESS);

    // Run 3 in workA
    const r3 = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', workA, '--no-git-diff'],
      { env: { CLAUDE_AGY_CACHE_DIR: cacheDir, FAKE_AGY_CONVERSATION_ID: 'conv-journal-a2' } },
    );
    assert.equal(r3.code, EXIT.SUCCESS);

    // Verify runs.jsonl exists and `runs` subcommand filters & returns newest-first
    assert.equal(fs.existsSync(path.join(cacheDir, 'runs.jsonl')), true);
    const listAll = await runWrapperAsync(['runs', '--limit', '10'], {
      env: { CLAUDE_AGY_CACHE_DIR: cacheDir },
    });
    assert.equal(listAll.code, EXIT.SUCCESS);
    assert.equal(listAll.json?.runs?.length, 3);
    assert.equal(listAll.json?.runs?.[0]?.conversation_id, 'conv-journal-a2');

    const listA = await runWrapperAsync(['runs', '--cwd', workA, '--limit', '1'], {
      env: { CLAUDE_AGY_CACHE_DIR: cacheDir },
    });
    assert.equal(listA.code, EXIT.SUCCESS);
    assert.equal(listA.json?.runs?.length, 1);
    assert.equal(listA.json?.runs?.[0]?.conversation_id, 'conv-journal-a2');

    // --resume-last resolves conv-journal-a2 for workA
    const resumeRec = path.join(dir, 'resume-last-record.json');
    const resumeRes = await runWrapperAsync(
      ['run', '--resume-last', '--prompt-file', promptPath, '--cwd', workA, '--no-git-diff'],
      {
        env: {
          CLAUDE_AGY_CACHE_DIR: cacheDir,
          FAKE_AGY_RECORD_FILE: resumeRec,
          FAKE_AGY_CONVERSATION_ID: 'conv-journal-a2',
        },
      },
    );
    assert.equal(resumeRes.code, EXIT.SUCCESS);
    const rec = JSON.parse(fs.readFileSync(resumeRec, 'utf8'));
    assert.equal(rec.argv[rec.argv.indexOf('--conversation') + 1], 'conv-journal-a2');
    assert.equal(rec.argv.includes('--resume'), false);

    // Live-PID lock blocks concurrent --resume with exit 1 and never spawns fake-agy
    const liveLock = acquireConversationLock(cacheDir, 'conv-lock-live');
    assert.equal(liveLock.acquired, true);
    try {
      const lockMarker = path.join(dir, 'lock-marker.log');
      const blocked = await runWrapperAsync(
        ['run', '--resume', 'conv-lock-live', '--prompt-file', promptPath, '--cwd', workA, '--no-git-diff'],
        { env: { CLAUDE_AGY_CACHE_DIR: cacheDir, FAKE_AGY_SPAWN_MARKER: lockMarker } },
      );
      assert.equal(blocked.code, EXIT.USAGE_ERROR);
      assert.equal(blocked.json?.status, 'USAGE_ERROR');
      assert.equal(blocked.json?.dispatched, false);
      assert.match(blocked.json?.error ?? '', /already active/i);
      const lockSpawns = readSpawnLog(lockMarker);
      assert.equal(
        lockSpawns.length,
        0,
        `Locked conversation must fail fast without spawning agy (not even --version), got: ${JSON.stringify(lockSpawns)}`,
      );
    } finally {
      liveLock.release();
    }

    // Stale dead-PID lock is reaped cleanly
    const deadChild = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
    const deadPid = deadChild.pid ?? 999999;
    const lockHash = crypto.createHash('sha256').update('conv-lock-stale').digest('hex');
    const staleLockDir = path.join(cacheDir, 'locks', lockHash);
    fs.mkdirSync(staleLockDir, { recursive: true });
    fs.writeFileSync(
      path.join(staleLockDir, 'owner.json'),
      JSON.stringify({ pid: deadPid, conversationId: 'conv-lock-stale', startedAt: new Date().toISOString(), token: 'stale' }),
      'utf8',
    );
    const reapedRes = await runWrapperAsync(
      ['run', '--resume', 'conv-lock-stale', '--prompt-file', promptPath, '--cwd', workA, '--no-git-diff'],
      { env: { CLAUDE_AGY_CACHE_DIR: cacheDir, FAKE_AGY_CONVERSATION_ID: 'conv-lock-stale' } },
    );
    assert.equal(reapedRes.code, EXIT.SUCCESS, `Expected stale lock to be reaped, got: ${JSON.stringify(reapedRes.json)}`);
    assert.equal(fs.existsSync(staleLockDir), false, 'Lock dir should be cleaned up on release');
  });
});

// ---------------------------------------------------------------------------
// 43. runs --status, truncated error in runs.jsonl, --resume-last warning, CLAUDE_AGY_CACHE_DIR validation
// ---------------------------------------------------------------------------
test('43. runs --status filter, runs.jsonl error truncation <= 240, --resume-last provenance/warning, and CLAUDE_AGY_CACHE_DIR validation', async () => {
  await withTempDir(async (dir) => {
    const cacheDir = path.join(dir, 'cache');
    const homeDir = path.join(dir, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    const promptFile = writePromptFile(dir, 'Journal & resume-last test');

    const stubAgy = path.join(dir, 'long-err-agy.mjs');
    const longMsg = 'X'.repeat(350);
    fs.writeFileSync(
      stubAgy,
      `
if (process.argv.includes('--version')) {
  process.stdout.write('agy version 1.5.16\\n');
  process.exit(0);
}
if (process.argv.includes('--help')) {
  process.stdout.write('--settings\\n--mode\\n--output-format\\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ type: 'init', conversationId: 'conv-long-err', mode: 'auto' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'result', status: 'error', error: { message: ${JSON.stringify(longMsg)} } }) + '\\n');
process.exit(1);
`,
      'utf8',
    );

    const errRes = await runWrapperAsync(
      ['run', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ AGY_BIN: stubAgy, CLAUDE_AGY_CACHE_DIR: cacheDir, CLAUDE_AGY_HOME: homeDir }) },
    );
    assert.equal(errRes.code, EXIT.AGY_FAILED);

    const roRes = await runWrapperAsync(
      ['run', '--read-only', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir, CLAUDE_AGY_HOME: homeDir }) },
    );
    assert.equal(roRes.code, EXIT.SUCCESS);

    const runsFailed = await runWrapperAsync(
      ['runs', '--status', 'agy_failed'],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(runsFailed.code, EXIT.SUCCESS);
    assert.equal(runsFailed.json.runs.length, 1);
    assert.equal(runsFailed.json.runs[0].status, 'AGY_FAILED');
    assert.equal(runsFailed.json.runs[0].error.length, 240);
    assert.ok(runsFailed.json.runs[0].error.endsWith('...'));

    const runsSuccess = await runWrapperAsync(
      ['runs', '--status', 'SUCCESS'],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(runsSuccess.code, EXIT.SUCCESS);
    assert.equal(runsSuccess.json.runs.length, 1);

    const runsBadStatus = await runWrapperAsync(
      ['runs', '--status', 'BOGUS'],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(runsBadStatus.code, EXIT.USAGE_ERROR);
    assert.match(runsBadStatus.json.error, /Invalid --status value/);

    const runsBadCwd = await runWrapperAsync(
      ['runs', '--cwd', path.join(dir, 'does-not-exist')],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(runsBadCwd.code, EXIT.USAGE_ERROR);
    assert.match(runsBadCwd.json.error, /Directory does not exist/);

    const unknownGlobal = await runWrapperAsync(
      ['--bogus'],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(unknownGlobal.code, EXIT.USAGE_ERROR);
    assert.match(unknownGlobal.json.error, /Unknown global flag/);
    assert.equal(runsSuccess.json.runs[0].status, 'SUCCESS');

    const resumeLastRes = await runWrapperAsync(
      ['run', '--resume-last', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir, CLAUDE_AGY_HOME: homeDir }) },
    );
    assert.equal(resumeLastRes.code, EXIT.SUCCESS);
    assert.equal(resumeLastRes.json.provenance?.resumed_from, 'resume-last');
    assert.ok(
      resumeLastRes.json.warnings.some((w) => /--resume-last.*auto.*read-only/i.test(w)),
      `Expected mode mismatch warning, got: ${JSON.stringify(resumeLastRes.json.warnings)}`,
    );

    if (process.platform === 'win32') {
      const badCacheRes = await runWrapperAsync(
        ['runs'],
        { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: 'CON' }) },
      );
      assert.equal(badCacheRes.code, EXIT.USAGE_ERROR);
      assert.match(badCacheRes.json.error, /CLAUDE_AGY_CACHE_DIR|reserved/i);
    }
  });
});

// ---------------------------------------------------------------------------
// 47. journal.mjs atomic stale-lock reaping & live contention
// ---------------------------------------------------------------------------
test('47. journal.mjs acquireConversationLock atomically reaps stale locks without leaving .stale.* artifacts and blocks live owners', async () => {
  await withTempDir(async (dir) => {
    const cacheDir = path.join(dir, 'cache');
    const convId = 'conv-stale-atomic';
    const lockHash = crypto.createHash('sha256').update(convId).digest('hex');
    const locksRoot = path.join(cacheDir, 'locks');
    const lockDir = path.join(locksRoot, lockHash);
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(
      path.join(lockDir, 'owner.json'),
      JSON.stringify({ pid: 9999999, conversationId: convId, startedAt: '2020-01-01T00:00:00.000Z', token: 'old-tok' }),
      'utf8',
    );

    const grant = acquireConversationLock(cacheDir, convId);
    assert.equal(grant.acquired, true, 'Stale lock must be atomically reaped and re-acquired');
    const entriesAfterAcquire = fs.readdirSync(locksRoot);
    assert.deepEqual(entriesAfterAcquire, [lockHash], 'Atomic stale rename must clean up .stale.* temp directory');

    const contender = acquireConversationLock(cacheDir, convId);
    assert.equal(contender.acquired, false, 'Live lock held by current process must block contender');
    assert.equal(contender.ownerPid, process.pid);

    grant.release();
    assert.deepEqual(fs.readdirSync(locksRoot), []);
  });
});

// ---------------------------------------------------------------------------
// 55. Run journal: read failures and lock ownership
// ---------------------------------------------------------------------------
test('55. run journal writers keep history on read errors and only remove a lock they own', async () => {
  await withTempDir(async (dir) => {
    const cacheDir = path.join(dir, 'cache');
    const runsFile = path.join(cacheDir, 'runs.jsonl');
    const lockPath = `${runsFile}.lock`;
    appendRunEntry(cacheDir, { run_id: 'r1', status: 'SUCCESS' });
    appendRunEntry(cacheDir, { run_id: 'r2', status: 'SUCCESS' });

    const realRead = fs.readFileSync;
    const busy = (code) => Object.assign(new Error(`${code}: resource busy`), { code });
    try {
      fs.readFileSync = (p, ...rest) => {
        if (p === runsFile) throw busy('EBUSY');
        return realRead(p, ...rest);
      };
      assert.throws(() => appendRunEntry(cacheDir, { run_id: 'r3', status: 'SUCCESS' }), /EBUSY/);
    } finally {
      fs.readFileSync = realRead;
    }
    assert.deepEqual(listRuns(cacheDir, { limit: 10 }).map((e) => e.run_id), ['r2', 'r1'], 'a failed read must not truncate the journal');
    assert.equal(fs.existsSync(lockPath), false);

    let transient = 2;
    try {
      fs.readFileSync = (p, ...rest) => {
        if (p === runsFile && transient > 0) { transient -= 1; throw busy('EBUSY'); }
        return realRead(p, ...rest);
      };
      appendRunEntry(cacheDir, { run_id: 'r3', status: 'SUCCESS' });
    } finally {
      fs.readFileSync = realRead;
    }
    assert.deepEqual(listRuns(cacheDir, { limit: 10 }).map((e) => e.run_id), ['r3', 'r2', 'r1']);

    // A stale lock from a dead owner is reaped.
    const old = new Date(Date.now() - 60_000);
    fs.writeFileSync(lockPath, '999999999 dead-owner', 'utf8');
    fs.utimesSync(lockPath, old, old);
    appendRunEntry(cacheDir, { run_id: 'r4', status: 'SUCCESS' });
    assert.equal(fs.existsSync(lockPath), false);

    // The stale lock is replaced by a live owner between the check and the
    // removal; that owner's lock must survive.
    const liveContent = `${process.pid} live-owner`;
    fs.writeFileSync(lockPath, liveContent, 'utf8');
    fs.utimesSync(lockPath, old, old);
    let servedStale = false;
    try {
      fs.readFileSync = (p, ...rest) => {
        if (p === lockPath && !servedStale) { servedStale = true; return '999999999 dead-owner'; }
        return realRead(p, ...rest);
      };
      assert.throws(() => appendRunEntry(cacheDir, { run_id: 'r5', status: 'SUCCESS' }), /Timed out waiting for the run journal lock/);
    } finally {
      fs.readFileSync = realRead;
    }
    assert.equal(fs.readFileSync(lockPath, 'utf8'), liveContent, 'a lock owned by another writer must not be removed');
    assert.deepEqual(
      fs.readdirSync(cacheDir).filter((n) => n.endsWith('.release')),
      [],
      'no moved-aside lock files remain',
    );
    fs.rmSync(lockPath, { force: true });
  });
});

test('runs no longer record a provider, and entries an older build wrote with one still read', async () => {
  await withTempDir(async (dir) => {
    const cacheDir = path.join(dir, 'cache');
    const work = path.join(dir, 'work');
    fs.mkdirSync(work);
    const promptPath = writePromptFile(dir, 'Journaled run.');
    const first = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', work, '--no-git-diff'],
      { env: { CLAUDE_AGY_CACHE_DIR: cacheDir, FAKE_AGY_CONVERSATION_ID: 'conv-agy-1' } },
    );
    assert.equal(first.code, EXIT.SUCCESS, first.stdout + first.stderr);
    assert.equal('provider' in first.json, false);
    const written = fs.readFileSync(path.join(cacheDir, 'runs.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(written.length > 0);
    for (const entry of written) assert.equal('provider' in entry, false, JSON.stringify(entry));

    // An entry from a build that also drove other CLIs, newer than the AGY run.
    appendRunEntry(cacheDir, {
      run_id: 'older-build', cwd: work, conversation_id: 'thread-other-cli', provider: 'codex',
      status: 'SUCCESS', exit_code: 0, started_at: new Date().toISOString(), duration_ms: 1000,
    });

    const record = path.join(dir, 'resume-record.json');
    const resumed = await runWrapperAsync(
      ['run', '--resume-last', '--prompt-file', promptPath, '--cwd', work, '--no-git-diff'],
      { env: { CLAUDE_AGY_CACHE_DIR: cacheDir, FAKE_AGY_RECORD_FILE: record, FAKE_AGY_CONVERSATION_ID: 'conv-agy-1' } },
    );
    assert.equal(resumed.code, EXIT.SUCCESS, resumed.stdout + resumed.stderr);
    const rec = JSON.parse(fs.readFileSync(record, 'utf8'));
    assert.equal(rec.argv[rec.argv.indexOf('--conversation') + 1], 'conv-agy-1', 'another CLI\'s session is never resumed in AGY');

    const runs = await runWrapperAsync(['runs', '--limit', '10'], { env: { CLAUDE_AGY_CACHE_DIR: cacheDir } });
    assert.equal(runs.code, EXIT.SUCCESS);
    assert.ok(runs.json.runs.some((r) => r.run_id === 'older-build'));

    const stats = await runWrapperAsync(['stats', '--json'], { env: { CLAUDE_AGY_CACHE_DIR: cacheDir } });
    assert.equal(stats.code, EXIT.SUCCESS, stats.stdout + stats.stderr);
    assert.equal(stats.json.total, 3);
    assert.equal('by_provider' in stats.json, false);
  });
});

test('--resume-last refuses a journaled conversation id that would read as a flag', async () => {
  await withTempDir(async (dir) => {
    const cacheDir = path.join(dir, 'cache');
    const promptPath = writePromptFile(dir, 'Journaled run.');
    const first = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { CLAUDE_AGY_CACHE_DIR: cacheDir, FAKE_AGY_CONVERSATION_ID: 'conv-flag-1' } },
    );
    assert.equal(first.code, EXIT.SUCCESS, first.stdout + first.stderr);
    const runsFile = path.join(cacheDir, 'runs.jsonl');
    const entries = fs.readFileSync(runsFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    entries[entries.length - 1].conversation_id = '--dangerously-skip-permissions';
    fs.writeFileSync(runsFile, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`);
    const marker = path.join(dir, 'spawned.log');
    const res = await runWrapperAsync(
      ['run', '--resume-last', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { CLAUDE_AGY_CACHE_DIR: cacheDir, FAKE_AGY_SPAWN_MARKER: marker } },
    );
    assert.equal(res.code, EXIT.USAGE_ERROR, res.stdout + res.stderr);
    assert.match(res.json.error, /not a valid conversation id/);
    assert.doesNotMatch(res.json.error, /dangerously/);
    assert.equal(fs.existsSync(marker), false, 'agy was not started');
  });
});
