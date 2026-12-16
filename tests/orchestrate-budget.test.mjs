import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { EXIT } from '../scripts/lib/cli.mjs';
import { childUsage, createSharedBudget } from '../scripts/lib/orchestrate/budget.mjs';
import { initGitRepo, makeTempDir, removeTempDir, runWrapperAsync } from './helpers/agy-harness.mjs';

// Every run of the fake reports one agent step of 600 counted tokens.
const STEP_600 = JSON.stringify([{ input_tokens: 500, output_tokens: 100 }]);

async function withRepo(fn) {
  const dir = makeTempDir('claude-agy-budget-');
  try {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    initGitRepo(repo, { 'AGENTS.md': 'Keep it tidy.\n', 'a.js': 'export const a = 1;\n' });
    return await fn({ dir, repo, cache: path.join(dir, 'cache') });
  } finally {
    removeTempDir(dir);
  }
}

function failingCheck(dir) {
  const script = path.join(dir, 'fail-check.mjs');
  fs.writeFileSync(script, "console.error('check failed'); process.exit(3);\n");
  return `node '${script.replace(/\\/g, '/')}'`;
}

test('children that start together split what is left, and unused shares return to the pool', () => {
  const budget = createSharedBudget({ budgetTokens: 1000, budgetCost: null });
  assert.equal(budget.active, true);
  const a = budget.reserve(2);
  const b = budget.reserve(1);
  assert.equal(a.tokens, 500);
  assert.equal(b.tokens, 500);
  assert.equal(budget.reserve(1), null, 'nothing is left while both run');
  budget.settle(a, { budget: { used: { tokens: 200, cost_usd: null } } });
  const c = budget.reserve(1);
  assert.equal(c.tokens, 300, 'what the first child left over is available again');
  assert.deepEqual(budget.runArgs(c), ['--max-tokens', '300']);
  assert.deepEqual(budget.taskArgs(c), ['--budget-tokens', '300']);
  budget.settle(b, { exit_code: EXIT.BUDGET_EXCEEDED, budget: { used: { tokens: 520, cost_usd: null } } });
  budget.settle(c, { usage: { input_tokens: 250, output_tokens: 60 } });
  const report = budget.report();
  assert.deepEqual(report.limits, { tokens: 1000, cost_usd: null });
  assert.deepEqual(report.used, { tokens: 1030, cost_usd: null });
  assert.deepEqual(report.remaining, { tokens: 0, cost_usd: null });
  assert.equal(report.exhausted, true);
  assert.equal(report.children_stopped, 1);
  assert.equal(budget.limited, true);

  const cost = createSharedBudget({ budgetTokens: null, budgetCost: '0.03' });
  const x = cost.reserve(3);
  assert.equal(x.cost_usd, 0.01);
  assert.deepEqual(cost.runArgs(x), ['--max-cost', '0.01']);
  cost.settle(x, { budget: { used: { tokens: 10, cost_usd: 0.004 } } });
  assert.equal(cost.report().used.cost_usd, 0.004);

  const none = createSharedBudget({ budgetTokens: null, budgetCost: null });
  assert.equal(none.active, false);
  assert.deepEqual(none.runArgs(none.reserve(4)), []);
  assert.equal(none.report(), null);
  assert.throws(() => createSharedBudget({ budgetTokens: null, budgetCost: 'lots' }), /--budget-cost/);
  assert.deepEqual(childUsage(null), { tokens: null, cost_usd: null });
  for (const bad of [-1, NaN, Infinity]) {
    assert.deepEqual(childUsage({ budget: { used: { tokens: bad, cost_usd: bad } } }), { tokens: null, cost_usd: null });
  }
});

test('a child whose usage cannot be read is counted as having spent its whole share', () => {
  const budget = createSharedBudget({ budgetTokens: 1000, budgetCost: '0.04' });
  const crashed = budget.reserve(2);
  assert.deepEqual([crashed.tokens, crashed.cost_usd], [500, 0.02]);
  budget.settle(crashed, null);
  const killed = budget.reserve(1);
  assert.deepEqual([killed.tokens, killed.cost_usd], [500, 0.02], 'the crashed child kept its share');
  budget.settle(killed, { ok: false, status: 'AGY_FAILED', exit_code: 3 });
  assert.equal(budget.reserve(1), null, 'retries of failing children cannot each spend a share');
  const report = budget.report();
  assert.deepEqual(report.used, { tokens: 1000, cost_usd: 0.04 });
  assert.equal(report.usage_incomplete, true);
  assert.equal(report.cost_incomplete, true);
  assert.equal(report.exhausted, true);

  const reported = createSharedBudget({ budgetTokens: 1000, budgetCost: null });
  reported.settle(reported.reserve(1), { budget: { used: { tokens: 0, cost_usd: null } } });
  assert.equal(reported.report().used.tokens, 0, 'a child that reported no usage spent nothing');
  assert.equal(reported.report().usage_incomplete, undefined);
});

test('task passes the remaining budget to each attempt and starts none once it is spent', async () => {
  await withRepo(async ({ dir, repo }) => {
    const res = await runWrapperAsync([
      'task', '--prompt', 'Fix it', '--cwd', repo, '--verify', failingCheck(dir), '--retries', '3', '--budget-tokens', '1200', '--compact',
    ], { env: { FAKE_AGY_STEP_USAGE_JSON: STEP_600, FAKE_AGY_CONVERSATION_ID: 'conv-budget-task' }, timeoutMs: 120000 });
    assert.equal(res.code, EXIT.BUDGET_EXCEEDED, res.stdout + res.stderr);
    const env = res.json;
    assert.equal(env.status, 'BUDGET_EXCEEDED');
    assert.equal(env.attempts.length, 2, 'the third attempt had no budget left');
    assert.deepEqual(env.attempts.map((a) => a.run.budget.limits.tokens), [1200, 600]);
    assert.deepEqual(env.attempts.map((a) => a.run.budget.used.tokens), [600, 600]);
    assert.equal(env.attempts[1].resumed, true);
    assert.deepEqual(env.budget.used, { tokens: 1200, cost_usd: null });
    assert.deepEqual(env.budget.skipped, ['attempt-3']);
    assert.equal(env.budget.exhausted, true);
    assert.ok(env.warnings.some((w) => /budget was spent after 2 attempt\(s\)/.test(w)));
  });
});

test('a task attempt stopped by its share ends the task with exit 18', async () => {
  await withRepo(async ({ dir, repo }) => {
    const res = await runWrapperAsync([
      'task', '--prompt', 'Fix it', '--cwd', repo, '--verify', failingCheck(dir), '--retries', '3', '--budget-tokens', '1000', '--compact',
    ], { env: { FAKE_AGY_STEP_USAGE_JSON: STEP_600 }, timeoutMs: 120000 });
    assert.equal(res.code, EXIT.BUDGET_EXCEEDED, res.stdout + res.stderr);
    assert.equal(res.json.attempts.length, 2);
    assert.equal(res.json.attempts[1].run.status, 'BUDGET_EXCEEDED');
    assert.equal(res.json.attempts[1].run.budget.limits.tokens, 400);
    assert.equal(res.json.budget.children_stopped, 1);
  });
});

test('budget flags after "--" and budgets with --context-mcp are refused for orchestration commands', async () => {
  await withRepo(async ({ repo }) => {
    const res = await runWrapperAsync(['task', '--prompt', 'x', '--cwd', repo, '--compact', '--', '--budget-tokens', '10'], { timeoutMs: 30000 });
    assert.equal(res.code, EXIT.USAGE_ERROR);
    assert.match(res.json.error, /belong before "--"/);

    const contextMcp = await runWrapperAsync(['task', '--prompt', 'x', '--cwd', repo, '--context-mcp', '--budget-tokens', '10', '--compact'], { timeoutMs: 30000 });
    assert.equal(contextMcp.code, EXIT.USAGE_ERROR);
    assert.match(contextMcp.json.error, /cannot be combined with --context-mcp/);
  });
});

test('fanout shares one budget across tasks and leaves the rest unstarted once it is spent', async () => {
  await withRepo(async ({ dir, repo, cache }) => {
    const tasks = path.join(dir, 'tasks.json');
    fs.writeFileSync(tasks, JSON.stringify({
      tasks: [
        { id: 'one', prompt: 'First change' },
        { id: 'two', prompt: 'Second change' },
        { id: 'three', prompt: 'Third change' },
      ],
    }));
    const res = await runWrapperAsync(['fanout', '--tasks', tasks, '--cwd', repo, '--concurrency', '1', '--budget-tokens', '1000', '--compact'], {
      env: {
        CLAUDE_AGY_CACHE_DIR: cache,
        FAKE_AGY_STEP_USAGE_JSON: STEP_600,
        FAKE_AGY_MUTATE_JSON: JSON.stringify([{ op: 'append', path: 'a.js', content: '// more\n' }]),
      },
      timeoutMs: 180000,
    });
    assert.equal(res.code, EXIT.BUDGET_EXCEEDED, res.stdout + res.stderr);
    const byId = Object.fromEntries(res.json.tasks.map((t) => [t.id, t]));
    assert.equal(byId.one.status, 'SUCCESS');
    assert.deepEqual(byId.one.budget.limits, { tokens: 1000, cost_usd: null });
    assert.equal(byId.two.status, 'BUDGET_EXCEEDED');
    assert.equal(byId.two.budget.limits.tokens, 400);
    assert.equal(byId.three.status, 'NOT_STARTED');
    assert.equal(byId.three.branch, null);
    assert.deepEqual(res.json.budget.skipped, ['three']);
    assert.equal(res.json.budget.used.tokens, 1200);
    assert.equal(res.json.status, 'PARTIAL');
  });
});

test('review splits the budget between reviewers and skips those it cannot fund', async () => {
  await withRepo(async ({ repo }) => {
    fs.appendFileSync(path.join(repo, 'a.js'), 'export const b = a / 0;\n');
    const res = await runWrapperAsync([
      'review', '--diff', 'HEAD', '--cwd', repo, '--concurrency', '1', '--budget-tokens', '1200',
      '--reviewers', 'gemini-4-hydrogen-low,gemini-4-carbon-low,gemini-4-neon-low', '--compact',
    ], {
      env: {
        FAKE_AGY_STEP_USAGE_JSON: STEP_600,
        FAKE_AGY_STRUCTURED_JSON: JSON.stringify({ findings: [{ file: 'a.js', line: 2, severity: 'high', summary: 'Division by zero' }] }),
      },
      timeoutMs: 120000,
    });
    assert.equal(res.code, EXIT.SUCCESS, res.stdout + res.stderr);
    assert.equal(res.json.status, 'PARTIAL');
    assert.deepEqual(res.json.reviewers.map((r) => r.status), ['SUCCESS', 'SUCCESS', 'NOT_STARTED']);
    assert.deepEqual(res.json.reviewers.slice(0, 2).map((r) => r.budget.limits.tokens), [1200, 600]);
    assert.deepEqual(res.json.budget.skipped, ['gemini-4-neon-low']);
    assert.equal(res.json.similar_findings.length, 1);
    assert.ok(res.json.warnings.some((w) => /review budget stopped a reviewer or kept one from starting/.test(w)));
  });
});

import { createBudgetMeter } from '../scripts/lib/budget/usage.mjs';
import { budgetReport } from '../scripts/lib/budget/plan.mjs';

test('missing measurements consume their reservation through nested tasks, explicit zero does not', () => {
  for (const kind of ['unknown', 'zero', 'not_started', 'total']) {
    const limits = { tokens: 1000, cost_usd: 0.01, min_quota_percent: null };
    const meter = createBudgetMeter({ limits, rates: { input: 1, output: 10, thinking: 10, cache_read: 0.1 } });
    if (kind === 'zero') meter.observeTotal({ input_tokens: 0 }, { final: true });
    if (kind === 'total') meter.observeTotal({ total_tokens: 500 }, { final: true });
    const inner = createSharedBudget({ budgetTokens: 1000, budgetCost: '0.01' });
    const outer = createSharedBudget({ budgetTokens: 1000, budgetCost: '0.01' });
    inner.settle(inner.reserve(), { budget: budgetReport({ limits, meter }, kind !== 'not_started') });
    outer.settle(outer.reserve(), { budget: inner.report() });
    assert.equal(Boolean(outer.report().usage_incomplete), kind === 'unknown');
    assert.equal(Boolean(outer.report().cost_incomplete), ['unknown', 'total'].includes(kind));
    assert.equal(outer.report().remaining.tokens, kind === 'total' ? 500 : kind === 'unknown' ? 0 : 1000);
    assert.equal(Boolean(outer.reserve()), ['zero', 'not_started'].includes(kind));
  }
});

test('a successful wrapper result without telemetry cannot fund another attempt', async () => {
  await withRepo(async ({ dir, repo, cache }) => {
    const prompt = path.join(dir, 'prompt.md');
    fs.writeFileSync(prompt, 'Small task');
    const pool = createSharedBudget({ budgetTokens: 1000 });
    const reservation = pool.reserve();
    const result = await runWrapperAsync(
      ['run', '--prompt-file', prompt, '--cwd', repo, '--no-git-diff', ...pool.runArgs(reservation)],
      { env: { FAKE_AGY_NO_USAGE: '1', CLAUDE_AGY_CACHE_DIR: cache } },
    );
    assert.equal(result.json.status, 'SUCCESS');
    assert.equal(result.json.budget.measurement, 'unknown');
    assert.equal(result.json.budget.used.tokens, null);
    pool.settle(reservation, result.json);
    assert.equal(pool.report().usage_incomplete, true);
    assert.equal(pool.reserve(), null);
  });
});

test('a final output counter combines with step input before any retry', async () => {
  await withRepo(async ({ dir, repo }) => {
    const res = await runWrapperAsync(['task', '--prompt', 'Check', '--cwd', repo, '--verify', failingCheck(dir),
      '--retries', '1', '--budget-tokens', '1000', '--compact'], { env: {
      FAKE_AGY_STEP_USAGE_JSON: '[{"input_tokens":600}]', FAKE_AGY_FINAL_USAGE_JSON: '{"output_tokens":550}',
    } });
    assert.equal(res.code, EXIT.BUDGET_EXCEEDED);
    assert.equal(res.json.attempts.length, 1);
    assert.equal(res.json.budget.used.tokens, 1150);
    assert.equal(res.json.budget.remaining.tokens, 0);
  });
});

test('a step without a final measurement retains its share once, even when nested', () => {
  const limits = { tokens: 500, cost_usd: null, min_quota_percent: null };
  const meter = createBudgetMeter({ limits });
  meter.observeStep(1, { input_tokens: 30 });
  const inner = createSharedBudget({ budgetTokens: 500 });
  const outer = createSharedBudget({ budgetTokens: 1000 });
  inner.settle(inner.reserve(), { budget: budgetReport({ limits, meter }) });
  outer.settle(outer.reserve(2), { budget: inner.report() });
  assert.equal(inner.reserve(), null);
  assert.equal(outer.report().usage_incomplete, true);
  assert.equal(outer.reserve().tokens, 500);
});
