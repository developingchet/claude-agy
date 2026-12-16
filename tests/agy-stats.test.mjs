import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { EXIT } from '../scripts/agy.mjs';
import { journalResultFields, readRecentRuns } from '../scripts/lib/journal.mjs';
import { computeRunStats, median, parseSince, percentile } from '../scripts/lib/run-stats.mjs';
import { runWrapperAsync, withTempDir } from './helpers/agy-harness.mjs';

const NOW = Date.parse('2026-12-07T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;

function iso(msAgo) {
  return new Date(NOW - msAgo).toISOString();
}

function writeJournal(cacheDir, entries) {
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, 'runs.jsonl'), entries.map((e) => `${JSON.stringify(e)}\n`).join(''));
}

test('stats: --since accepts relative windows and past ISO dates only', () => {
  assert.deepEqual(parseSince('7d', NOW), { sinceMs: NOW - 7 * 24 * HOUR, label: '7d' });
  assert.deepEqual(parseSince('90M', NOW), { sinceMs: NOW - 90 * 60 * 1000, label: '90m' });
  assert.equal(parseSince('2w', NOW)?.label, '2w');
  assert.equal(parseSince('2026-12-01', NOW)?.sinceMs, Date.parse('2026-12-01'));
  for (const bad of ['0d', '7', 'd', '-1d', '3651d', '7 days', 'yesterday', '2027-01-01', '2026-13-45', '', null]) {
    assert.equal(parseSince(bad, NOW), null, `refuses ${String(bad)}`);
  }
});

test('stats: median and nearest-rank p95', () => {
  assert.equal(median([]), null);
  assert.equal(median([5]), 5);
  assert.equal(median([1, 2, 3, 10]), 3);
  assert.equal(percentile([], 95), null);
  const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentile(hundred, 95), 95);
  assert.equal(percentile([10, 20], 95), 20);
});

test('stats: counts outcomes, durations, tokens and policy data inside the window', () => {
  // Entries written by older builds may carry a provider field; it is read
  // like any other entry and not counted.
  const entries = [
    { run_id: 'old', status: 'SUCCESS', exit_code: 0, duration_ms: 99999, started_at: iso(10 * 24 * HOUR) },
    { run_id: 'a', model: 'flash', mode: 'auto', transport: 'stream-json', status: 'SUCCESS', exit_code: 0, duration_ms: 1000, started_at: iso(5 * HOUR), usage: { input_tokens: 10, output_tokens: 5 } },
    { run_id: 'b', model: 'flash', mode: 'client', transport: 'acp', status: 'PERMISSION_DENIED', exit_code: 15, duration_ms: 4000, started_at: iso(4 * HOUR), error: 'refused', policy_denial_count: 2, policy_violation_count: 1, denied_action_count: 0 },
    { run_id: 'c', provider: 'codex', mode: 'read-only', transport: 'stream-json', status: 'TIMEOUT', exit_code: 12, duration_ms: 2000, started_at: iso(3 * HOUR), usage: { total_tokens: 70 } },
    { run_id: 'd', model: 'flash', mode: 'auto', transport: 'stream-json', status: 'RUNNING', started_at: iso(HOUR) },
    { run_id: 'no-time', status: 'SUCCESS' },
  ];
  const stats = computeRunStats(entries, { sinceMs: NOW - 7 * 24 * HOUR, now: NOW, failureLimit: 10 });
  assert.equal(stats.total, 4);
  assert.equal(stats.succeeded, 1);
  assert.equal(stats.failed, 2);
  assert.equal(stats.running, 1);
  assert.deepEqual(stats.by_status, { PERMISSION_DENIED: 1, RUNNING: 1, SUCCESS: 1, TIMEOUT: 1 });
  assert.deepEqual(stats.by_exit_code, { 0: 1, 12: 1, 15: 1 });
  assert.equal('by_provider' in stats, false);
  assert.deepEqual(stats.by_model, { flash: 3, '(default)': 1 });
  assert.deepEqual(stats.by_transport, { 'stream-json': 3, acp: 1 });
  assert.deepEqual(stats.duration_ms, { count: 3, median: 2000, p95: 4000, max: 4000 });
  assert.deepEqual(stats.tokens, { runs_with_usage: 2, input_tokens: 10, output_tokens: 5, total_tokens: 85 });
  assert.deepEqual(stats.policy, { runs_with_policy_data: 1, permission_denials: 2, policy_violations: 1, denied_actions: 0 });
  assert.deepEqual(stats.recent_failures.map((f) => f.run_id), ['c', 'b']);
  assert.equal('provider' in stats.recent_failures[0], false);
  assert.equal(stats.recent_failures[1].error, 'refused');
  assert.equal(stats.first_started_at, iso(5 * HOUR));

  const everything = computeRunStats(entries, { now: NOW });
  assert.equal(everything.total, 6, 'without a window, entries with no time count too');
  assert.equal(computeRunStats(entries, { sinceMs: NOW - 7 * 24 * HOUR, now: NOW, failureLimit: 1 }).recent_failures.length, 1);
});

test('stats: labels are cleaned and each dimension is bounded', () => {
  const entries = Array.from({ length: 80 }, (_, i) => ({ model: `model-${i}`, status: 'SUCCESS', started_at: iso(HOUR) }));
  entries.push({ model: `evil\u001b[2J${'x'.repeat(200)}`, status: 'SUCCESS', started_at: iso(HOUR), prompt: 'never read' });
  const stats = computeRunStats(entries, { now: NOW });
  assert.equal(Object.keys(stats.by_model).length, 51);
  assert.equal(stats.by_model['(other)'], 31);
  assert.equal(JSON.stringify(stats).includes('never read'), false);
  const hostile = computeRunStats([{ model: `a\u0007b${'y'.repeat(200)}`, status: 'SUCCESS' }], { now: NOW });
  const [label] = Object.keys(hostile.by_model);
  assert.equal(label.length, 80);
  assert.equal(/[\u0000-\u001f]/.test(label), false);
});

test('stats: the journal tail read is bounded and skips the torn first line', async () => {
  await withTempDir(async (dir) => {
    const entries = Array.from({ length: 50 }, (_, i) => ({ run_id: `run-${i}`, status: 'SUCCESS' }));
    writeJournal(dir, entries);
    const whole = readRecentRuns(dir);
    assert.equal(whole.entries.length, 50);
    assert.equal(whole.truncated, false);

    const tail = readRecentRuns(dir, { maxBytes: 200 });
    assert.equal(tail.truncated, true);
    assert.ok(tail.entries.length > 0 && tail.entries.length < 50);
    assert.equal(tail.entries.at(-1).run_id, 'run-49');

    const capped = readRecentRuns(dir, { maxEntries: 5 });
    assert.deepEqual(capped.entries.map((e) => e.run_id), ['run-45', 'run-46', 'run-47', 'run-48', 'run-49']);
    assert.equal(capped.truncated, true);

    fs.appendFileSync(path.join(dir, 'runs.jsonl'), '{"run_id": "torn"\n[1,2]\n');
    assert.equal(readRecentRuns(dir).entries.length, 50, 'corrupt and non-object lines are skipped');
    assert.deepEqual(readRecentRuns(path.join(dir, 'missing')), { entries: [], truncated: false });
  });
});

test('stats: journal result fields keep counts and token numbers only', () => {
  const fields = journalResultFields({
    usage: { input_tokens: 12.4, output_tokens: 3, total_tokens: -1, note: 'text' },
    denied_actions: ['run_command'],
    policy_decisions: [{ decision: 'deny' }, { decision: 'allow' }, { decision: 'deny' }],
    policy_violations: [{ path: '/secret' }],
    warnings: ['a', 'b'],
    response: 'never kept',
  });
  assert.deepEqual(fields, {
    usage: { input_tokens: 12, output_tokens: 3 },
    denied_action_count: 1,
    policy_denial_count: 2,
    policy_violation_count: 1,
    warning_count: 2,
  });
  assert.deepEqual(journalResultFields({}), { denied_action_count: 0, warning_count: 0 });
});

test('stats subcommand: window, workspace filter, JSON output and refused flags', async () => {
  await withTempDir(async (dir) => {
    const cacheDir = path.join(dir, 'cache');
    const workA = path.join(dir, 'work-a');
    const workB = path.join(dir, 'work-b');
    fs.mkdirSync(workA);
    fs.mkdirSync(workB);
    const now = Date.now();
    writeJournal(cacheDir, [
      { run_id: 'a1', cwd: workA, status: 'SUCCESS', exit_code: 0, duration_ms: 1000, started_at: new Date(now - HOUR).toISOString() },
      { run_id: 'a2', cwd: workA, status: 'TIMEOUT', exit_code: 12, duration_ms: 9000, started_at: new Date(now - 2 * HOUR).toISOString() },
      { run_id: 'b1', cwd: workB, status: 'SUCCESS', exit_code: 0, duration_ms: 3000, started_at: new Date(now - 3 * 24 * HOUR).toISOString() },
    ]);
    const env = { CLAUDE_AGY_CACHE_DIR: cacheDir };

    const all = await runWrapperAsync(['stats', '--json'], { env });
    assert.equal(all.code, EXIT.SUCCESS);
    assert.equal(all.json.total, 3);
    assert.equal(all.json.window.label, 'all');
    assert.deepEqual(all.json.journal, { entries_read: 3, truncated: false, journaled: true });

    const day = await runWrapperAsync(['stats', '--since', '1d', '--compact'], { env });
    assert.equal(day.json.total, 2);
    assert.equal(day.json.recent_failures[0].run_id, 'a2');

    const scoped = await runWrapperAsync(['stats', `--cwd=${workB}`, '--failures', '0'], { env });
    assert.equal(scoped.json.total, 1);
    assert.deepEqual(scoped.json.recent_failures, []);

    for (const args of [['stats', '--since', 'soon'], ['stats', '--failures', '51'], ['stats', '--prompts'], ['stats', 'extra'], ['stats', '--json=yes']]) {
      const refused = await runWrapperAsync(args, { env });
      assert.equal(refused.code, EXIT.USAGE_ERROR, args.join(' '));
      assert.equal(refused.json.status, 'USAGE_ERROR');
    }

    const isolated = await runWrapperAsync(['stats']);
    assert.equal(isolated.json.journal.journaled, false, 'test isolation reads no host journal');
    assert.equal(isolated.json.total, 0);

    const help = await runWrapperAsync(['stats', '--help']);
    assert.match(help.stdout, /^Usage: node agy\.mjs stats/);
  });
});

test('stats keep camelCase counters without arbitrary payloads', () => {
  assert.deepEqual(journalResultFields({ usage: { inputTokens: 120, outputTokens: 30, note: 'private' } }).usage,
    { input_tokens: 120, output_tokens: 30 });
});

test('journal retains estimated cost and missing-usage coverage without keeping text', () => {
  const usage = journalResultFields({ budget: { used: { tokens: 45, cost_usd: 0.002, text: 'private' } } });
  assert.equal(usage.estimated_cost_usd, 0.002);
  assert.equal(JSON.stringify(usage).includes('private'), false);
  assert.equal(journalResultFields({ budget: { usage_incomplete: true } }).usage_incomplete, true);
});

test('runs inspects by exact ID and finds interruptions before limiting results', async () => {
  await withTempDir(async dir => {
    const env = { CLAUDE_AGY_CACHE_DIR: dir };
    writeJournal(dir, [
      { run_id: 'old', status: 'RUNNING', conversation_id: '--bad' },
      { run_id: 'stop', status: 'ORPHANED', conversation_id: 'valid.1' },
      { run_id: 'done', status: 'SUCCESS', duration_ms: 33 },
    ]);
    const pending = await runWrapperAsync(['runs', '--incomplete', '--limit', '1'], { env });
    assert.deepEqual(pending.json.runs.map(r => r.run_id), ['stop']);
    assert.match(pending.json.runs[0].recovery, /Once stopped/);
    const one = await runWrapperAsync(['runs', '--id', 'old'], { env });
    assert.equal(one.json.runs[0].conversation_id, null);
    assert.match(one.json.runs[0].recovery, /No resume ID/);
    const done = await runWrapperAsync(['runs', '--id=done'], { env });
    assert.equal(done.json.runs[0].duration_ms, 33);
    assert.equal(done.json.runs[0].recovery, null);
  });
});
