import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { CliError, EXIT } from '../scripts/lib/cli.mjs';
import { applyBudgetOutcome, resolveBudgetPlan } from '../scripts/lib/budget/plan.mjs';
import { PRICE_BASIS_NOTE, familyForModel, loadCostTable, priceSourceProblem, ratesForFamily } from '../scripts/lib/budget/pricing.mjs';
import { parseQuotaGroups, readQuotaCache, writeQuotaCache as storeQuotaGroups } from '../scripts/lib/budget/quota.mjs';
import { createBudgetMeter, estimateCostUsd, normalizeUsage } from '../scripts/lib/budget/usage.mjs';
import { loadRouterConfig } from '../scripts/lib/orchestrate/router.mjs';
import { loadPluginUserConfig } from '../scripts/lib/plugin-config.mjs';
import {
  REPO_ROOT,
  isPidAlive,
  runWrapperAsync,
  waitForCondition,
  withTempDir,
  writePromptFile,
} from './helpers/agy-harness.mjs';

const NO_LIMITS = { tokens: null, cost_usd: null, min_quota_percent: null };

// Two agent steps as AGY stream-json reports them: 470 and 670 counted tokens.
const TWO_STEPS = JSON.stringify([
  { input_tokens: 400, output_tokens: 50, thinking_tokens: 20, cache_read_tokens: 0, total_tokens: 450 },
  { input_tokens: 600, output_tokens: 60, thinking_tokens: 10, cache_read_tokens: 3000, total_tokens: 660 },
]);

const SHIPPED_MODELS_FILE = path.join(REPO_ROOT, 'scripts', 'lib', 'orchestrate', 'models.json');

function readShippedTable() {
  return JSON.parse(fs.readFileSync(SHIPPED_MODELS_FILE, 'utf8'));
}

// A copy of the shipped cost table with round test prices for the hydrogen
// family and no price for the neon family.
function pricedModelsFile(dir) {
  const table = readShippedTable();
  const hydrogen = table.families.find((f) => f.id === 'hydrogen');
  hydrogen.price_usd_per_mtok = { input: 1, output: 10, cache_read: 0.1 };
  const neon = table.families.find((f) => f.id === 'neon');
  delete neon.price_usd_per_mtok;
  delete neon.price_source;
  const file = path.join(dir, 'models-priced.json');
  fs.writeFileSync(file, JSON.stringify(table));
  return file;
}

function writeQuotaCache(cacheDir, groups, fetchedAt = Date.now()) {
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, 'router-quota.json'), JSON.stringify({ fetched_at: fetchedAt, groups }));
}

function progressLines(stderr, event) {
  return stderr.split(/\r?\n/)
    .filter((l) => l.startsWith('AGY_PROGRESS: '))
    .map((l) => JSON.parse(l.slice('AGY_PROGRESS: '.length)))
    .filter((ev) => ev.event === event);
}

test('usage reports from stream-json and ACP normalise to input, output and thinking tokens', () => {
  assert.deepEqual(
    normalizeUsage({ input_tokens: 2296, output_tokens: 25, thinking_tokens: 21, cache_read_tokens: 30894, total_tokens: 2321 }),
    { input: 2296, output: 25, thinking: 21, cache_read: 30894, tokens: 2342 },
  );
  assert.deepEqual(
    normalizeUsage({ inputTokens: 10, outputTokens: 4, thoughtTokens: 2, cachedReadTokens: 7 }),
    { input: 10, output: 4, thinking: 2, cache_read: 7, tokens: 16 },
  );
  assert.deepEqual(
    normalizeUsage({ input: 300, output: 40, reasoning: 10, cache: { read: 200, write: 0 } }),
    { input: 300, output: 40, thinking: 10, cache_read: 200, tokens: 350 },
  );
  assert.equal(normalizeUsage({ total_tokens: 99 }).tokens, 99);
  assert.equal(normalizeUsage({ input_tokens: 0, total_tokens: 99 }).tokens, 99);
  assert.equal(normalizeUsage({ used: 5000, size: 1000000 }), null, 'a context-size update is not spend');
  assert.equal(normalizeUsage(null), null);
  assert.equal(normalizeUsage({ input_tokens: -5 }), null);
});

test('the meter counts each step once, keeps the larger of steps and totals, and passes a limit only above it', () => {
  const meter = createBudgetMeter({ limits: { ...NO_LIMITS, tokens: 1000 } });
  assert.equal(meter.observeStep(1, { input_tokens: 400, output_tokens: 100 }), null);
  assert.equal(meter.observeStep(1, { input_tokens: 400, output_tokens: 100 }), null, 'a repeated step replaces its figure');
  assert.equal(meter.snapshot().used.tokens, 500);
  assert.equal(meter.observeStep(3, { input_tokens: 450, output_tokens: 50 }), null, 'exactly at the limit is not over it');
  assert.equal(meter.snapshot().used.tokens, 1000);
  assert.equal(meter.observeTotal({ input_tokens: 800, output_tokens: 50 }, { final: true }), null, 'a smaller total does not lower usage');
  assert.equal(meter.observeStep(5, { output_tokens: 1 }), 'tokens');
  const snap = meter.snapshot();
  assert.equal(snap.exceeded, 'tokens');
  assert.equal(snap.used.tokens, 1001);
  assert.equal(snap.live, true);
  assert.equal(snap.used.cost_usd, null, 'no price, no cost');

  const finalOnly = createBudgetMeter({ limits: { ...NO_LIMITS, tokens: 10 } });
  assert.equal(finalOnly.observeTotal({ input_tokens: 20 }, { final: true }), 'tokens');
  assert.equal(finalOnly.snapshot().live, false, 'a final result is not live usage');
});

test('cost is estimated per million tokens and a cost limit stops the meter', () => {
  const rates = { input: 1, output: 10, thinking: 10, cache_read: 0.1 };
  assert.equal(estimateCostUsd({ input: 1_000_000, output: 0, thinking: 0, cache_read: 0, tokens: 0 }, rates), 1);
  assert.equal(estimateCostUsd({ input: 400, output: 50, thinking: 20, cache_read: 3000, tokens: 470 }, rates), 0.0014);
  const meter = createBudgetMeter({ limits: { ...NO_LIMITS, cost_usd: 0.001 }, rates });
  assert.equal(meter.observeStep(1, { input_tokens: 400, output_tokens: 50 }), null);
  assert.equal(meter.observeStep(2, { thinking_tokens: 20 }), 'cost');
  assert.equal(meter.snapshot().used.cost_usd, 0.0011);
});

test('models map to cost-table families by slug and effort; missing rates fall back to output and input', () => {
  const config = loadRouterConfig();
  assert.equal(familyForModel(config, 'gemini-4-hydrogen-low')?.id, 'hydrogen');
  assert.equal(familyForModel(config, 'GEMINI-4-NEON-XHIGH')?.id, 'neon');
  assert.equal(familyForModel(config, 'carbon')?.id, 'carbon');
  assert.equal(familyForModel(config, 'gemini-4-carbon-xhigh'), null, 'an effort the family lacks does not match');
  assert.equal(familyForModel(config, null), null);
  assert.deepEqual(
    ratesForFamily({ id: 'x', quota_group: 'g', cost_tier: 1, slug: 'x', efforts: ['low'], price_usd_per_mtok: { input: 2, output: 8 } }),
    { input: 2, output: 8, thinking: 8, cache_read: 2 },
  );
  assert.equal(ratesForFamily(null), null);
});

test('the cost table refuses malformed prices', async () => {
  await withTempDir(async (dir) => {
    const table = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'lib', 'orchestrate', 'models.json'), 'utf8'));
    for (const price of [{ input: -1, output: 2 }, { input: 1 }, { input: 1, output: 2, surcharge: 3 }, 'free']) {
      table.families[0].price_usd_per_mtok = price;
      const file = path.join(dir, 'models.json');
      fs.writeFileSync(file, JSON.stringify(table));
      assert.throws(() => loadRouterConfig(file), /price/, JSON.stringify(price));
    }
    assert.throws(
      () => loadCostTable({ CLAUDE_AGY_TEST_ISOLATED: '1', AGY_TEST_MODELS_FILE: path.join(dir, 'models.json') }),
      /price/,
      'the test override is honoured under isolation',
    );
  });
});

test('every shipped price names its vendor page, API model and the date it was read', () => {
  const config = loadCostTable({});
  const priced = config.families.filter((f) => f.price_usd_per_mtok !== undefined);
  assert.deepEqual(priced.map((f) => f.id).sort(), ['carbon', 'hydrogen', 'neon', 'opus', 'sonnet']);
  const officialHosts = new Set(['aistudio.google.com', 'platform.claude.com']);
  for (const family of priced) {
    assert.equal(priceSourceProblem(family), null, family.id);
    const source = family.price_source;
    assert.ok(officialHosts.has(new URL(source.url).hostname), `${family.id}: ${source.url}`);
    assert.ok(family.slug.startsWith(`${source.api_model}-`), `${family.id}: the AGY slug is the API model with an effort suffix`);
    assert.ok(Date.parse(source.checked) <= Date.now(), `${family.id}: checked ${source.checked} is not in the future`);
    const p = family.price_usd_per_mtok;
    assert.equal(p.thinking, p.output, `${family.id}: thinking is billed as output`);
    assert.ok(p.cache_read < p.input, `${family.id}: cached input is cheaper than input`);
  }
});

test('a price without a complete source is refused with the whole table', async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'models.json');
    const env = { CLAUDE_AGY_TEST_ISOLATED: '1', AGY_TEST_MODELS_FILE: file };
    const cases = [
      [(s) => undefined, /needs a price_source/],
      [(s) => ({ ...s, url: 'http://aistudio.google.com/docs/pricing' }), /https URL/],
      [(s) => ({ ...s, url: 'pricing page' }), /https URL/],
      [(s) => ({ ...s, checked: '2026-02-30' }), /YYYY-MM-DD/],
      [(s) => ({ ...s, checked: 'December 2026' }), /YYYY-MM-DD/],
      [(s) => ({ ...s, api_model: ' ' }), /api_model/],
      [(s) => { const { tier, ...rest } = s; return rest; }, /tier/],
    ];
    for (const [edit, re] of cases) {
      const table = readShippedTable();
      const hydrogen = table.families.find((f) => f.id === 'hydrogen');
      const source = edit(hydrogen.price_source);
      if (source === undefined) delete hydrogen.price_source;
      else hydrogen.price_source = source;
      fs.writeFileSync(file, JSON.stringify(table));
      assert.throws(() => loadCostTable(env), (err) => err instanceof CliError && /family hydrogen/.test(err.message) && re.test(err.message), String(re));
    }
    const unpriced = readShippedTable();
    for (const family of unpriced.families) {
      delete family.price_usd_per_mtok;
      delete family.price_source;
    }
    fs.writeFileSync(file, JSON.stringify(unpriced));
    assert.equal(loadCostTable(env).families.length, unpriced.families.length, 'an unpriced family needs no source');
  });
});

test('list prices turn reported usage into a cost for Gemini and Claude families alike', () => {
  const config = loadCostTable({});
  // One AGY step: 400 input, 50 output and 20 thinking tokens, then a step with 3000 cached input tokens.
  const steps = JSON.parse(TWO_STEPS);
  const expected = { hydrogen: 0.002775, neon: 0.00555, carbon: 0.0074, sonnet: 0.0037, opus: 0.0074 };
  for (const [id, cost] of Object.entries(expected)) {
    const family = config.families.find((f) => f.id === id);
    const meter = createBudgetMeter({ limits: { ...NO_LIMITS, cost_usd: 1 }, rates: ratesForFamily(family) });
    steps.forEach((step, i) => meter.observeStep(i + 1, step));
    assert.equal(meter.snapshot().used.cost_usd, cost, id);
  }
  const sonnet = resolveBudgetPlan({ opts: { maxTokens: null, maxCost: 1, minQuota: null, model: 'claude-sonnet-5-5-high' }, env: {}, warnings: [] });
  assert.equal(sonnet.price.api_model, 'claude-sonnet-5-5');
  assert.equal(sonnet.price.price_url, 'https://platform.claude.com/docs/en/about-claude/pricing');
  assert.deepEqual(sonnet.price.usd_per_mtok, { input: 2, output: 10, thinking: 10, cache_read: 0.1 });
});

test('configured budgets can be tightened by later layers but never loosened or cleared', async () => {
  await withTempDir(async (dir) => {
    const home = path.join(dir, 'home');
    const project = path.join(dir, 'proj');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
    const write = (file, options) => fs.writeFileSync(file, JSON.stringify({ pluginConfigs: { agy: { options } } }));
    write(path.join(home, '.claude', 'settings.json'), { max_tokens: 5000, max_cost: 2, min_quota: 10 });
    write(path.join(project, '.claude', 'settings.json'), { max_tokens: 9000, max_cost: 0, min_quota: 30 });
    write(path.join(project, '.claude', 'settings.local.json'), { max_tokens: 3000 });
    const env = { CLAUDE_AGY_TEST_ISOLATED: '1', CLAUDE_AGY_HOME: home, CLAUDE_PLUGIN_OPTION_MAX_COST: '5', CLAUDE_PLUGIN_OPTION_MIN_QUOTA: '20' };
    const cfg = loadPluginUserConfig({ cwd: project, env, homeDir: home });
    assert.equal(cfg.parsed.max_tokens, 3000, 'project-local settings tighten');
    assert.equal(cfg.parsed.max_cost, 2, 'neither 0 from a project nor a larger value from the environment loosens it');
    assert.equal(cfg.parsed.min_quota, 30, 'a quota floor can only rise');
    assert.equal(cfg.resolved.max_tokens, '3000');
    assert.ok(cfg.warnings.some((w) => /"max_tokens": 9000 .* looser than 5000/.test(w)), JSON.stringify(cfg.warnings));
    assert.ok(cfg.warnings.some((w) => /"max_cost" clearing the budget/.test(w)));
    assert.ok(cfg.warnings.some((w) => /"max_cost": 5 \(env\) is looser than 2/.test(w)));
    assert.ok(cfg.warnings.some((w) => /"min_quota": 20 \(env\) is looser than 30/.test(w)));

    assert.throws(
      () => loadPluginUserConfig({ cwd: project, env: { CLAUDE_AGY_TEST_ISOLATED: '1', CLAUDE_AGY_HOME: home, CLAUDE_PLUGIN_OPTION_MIN_QUOTA: '120' }, homeDir: home }),
      /min_quota/,
    );
  });
});

test('a quota minimum is checked against the cached quota of the model\'s group', async () => {
  await withTempDir(async (dir) => {
    const cacheDir = path.join(dir, 'cache');
    const env = { CLAUDE_AGY_TEST_ISOLATED: '1', CLAUDE_AGY_CACHE_DIR: cacheDir };
    const opts = (extra) => ({ model: 'gemini-4-hydrogen-low', maxTokens: null, maxCost: null, minQuota: 25, ...extra });

    assert.throws(() => resolveBudgetPlan({ opts: opts(), env, warnings: [] }), (err) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.exitCode, EXIT.BUDGET_EXCEEDED);
      assert.equal(err.details.budget.exceeded, 'min_quota');
      assert.equal(err.details.budget.quota.source, 'unknown');
      assert.match(err.message, /Quota is unknown \(no quota has been cached yet\)/);
      assert.match(err.message, /agy\.mjs quota/);
      assert.match(err.message, /clear min_quota/);
      return true;
    }, 'unknown quota refuses the run');

    writeQuotaCache(cacheDir, { gemini: { name: 'Gemini Models', remaining: 0.1 }, claude: { name: 'Claude', remaining: 0.9 } });
    assert.throws(() => resolveBudgetPlan({ opts: opts(), env, warnings: [] }), (err) => {
      assert.equal(err.exitCode, EXIT.BUDGET_EXCEEDED);
      assert.match(err.message, /gemini quota has 10% left, below the --min-quota minimum of 25%/);
      assert.equal(err.details.budget.quota.remaining_percent, 10);
      return true;
    });
    const claude = resolveBudgetPlan({ opts: opts({ model: 'claude-opus-5-5-high' }), env, warnings: [] });
    assert.deepEqual({ ...claude.quota, age_seconds: 0 }, { group: 'claude', remaining_percent: 90, source: 'cache', age_seconds: 0 });

    writeQuotaCache(cacheDir, { gemini: { name: 'Gemini Models', remaining: 0.1 } }, Date.now() - 2 * 3600 * 1000);
    assert.throws(() => resolveBudgetPlan({ opts: opts(), env, warnings: [] }), /cached quota is 120 minutes old/);
  });
});

test('without a model a quota minimum covers every quota group the default model could use', async () => {
  await withTempDir(async (dir) => {
    const cacheDir = path.join(dir, 'cache');
    const env = { CLAUDE_AGY_TEST_ISOLATED: '1', CLAUDE_AGY_CACHE_DIR: cacheDir };
    const opts = { model: null, maxTokens: null, maxCost: null, minQuota: 25 };

    writeQuotaCache(cacheDir, { gemini: { name: 'Gemini Models', remaining: 0.6 } });
    assert.throws(() => resolveBudgetPlan({ opts, env, warnings: [] }), (err) => {
      assert.equal(err.exitCode, EXIT.BUDGET_EXCEEDED);
      assert.match(err.message, /no figure for the claude group/);
      assert.match(err.message, /pass --model with a model of a known quota group/);
      assert.deepEqual(err.details.budget.quota.groups_checked, ['gemini', 'claude']);
      return true;
    });

    writeQuotaCache(cacheDir, { gemini: { name: 'Gemini Models', remaining: 0.6 }, claude: { name: 'Claude', remaining: 0.1 } });
    assert.throws(() => resolveBudgetPlan({ opts, env, warnings: [] }), (err) => {
      assert.match(err.message, /The claude quota has 10% left, below the --min-quota minimum of 25%/);
      assert.match(err.message, /every quota group in the cost table was checked/);
      return true;
    });

    writeQuotaCache(cacheDir, { gemini: { name: 'Gemini Models', remaining: 0.6 }, claude: { name: 'Claude', remaining: 0.4 } });
    const plan = resolveBudgetPlan({ opts, env, warnings: [] });
    assert.deepEqual({ ...plan.quota, age_seconds: 0 }, { group: 'claude', remaining_percent: 40, source: 'cache', age_seconds: 0, groups_checked: ['gemini', 'claude'] });
  });
});

test('a cost budget needs a priced model and is not guessed', async () => {
  await withTempDir(async (dir) => {
    const env = { CLAUDE_AGY_TEST_ISOLATED: '1', AGY_TEST_MODELS_FILE: pricedModelsFile(dir) };
    const base = { maxTokens: null, maxCost: 0.5, minQuota: null };
    assert.throws(() => resolveBudgetPlan({ opts: { ...base, model: null }, env, warnings: [] }), /the default model .* has none/);
    assert.throws(() => resolveBudgetPlan({ opts: { ...base, model: 'gemini-4-neon-high' }, env, warnings: [] }), /family "neon" has no price_usd_per_mtok/);
    assert.throws(() => resolveBudgetPlan({ opts: { ...base, model: 'mystery-model' }, env, warnings: [] }), /matches no family/);
    const warnings = [];
    const plan = resolveBudgetPlan({ opts: { ...base, model: 'gemini-4-hydrogen-low' }, env, warnings });
    assert.equal(plan.quota, null, 'a cost budget alone checks no quota');
    assert.deepEqual(warnings, []);
    assert.deepEqual(plan.price, {
      model: 'gemini-4-hydrogen-low',
      family: 'hydrogen',
      usd_per_mtok: { input: 1, output: 10, thinking: 10, cache_read: 0.1 },
      source: 'models.json',
      basis: 'api_list_price',
      api_model: 'gemini-4-hydrogen',
      price_url: 'https://aistudio.google.com/docs/pricing',
      price_checked: '2026-12-07',
      note: PRICE_BASIS_NOTE,
    });
    assert.equal(resolveBudgetPlan({ opts: { ...base, maxCost: null }, env, warnings: [] }), null);
  });
});

test('a passed budget overrides the outcome except a cancel, a refused Auto mode or a policy stop', () => {
  const plan = resolveBudgetPlan({ opts: { maxTokens: 10, maxCost: null, minQuota: null }, warnings: [] });
  plan.meter.observeStep(1, { input_tokens: 11 });
  const success = { status: 'SUCCESS', exitCode: EXIT.SUCCESS, error: null };
  const out = applyBudgetOutcome(success, plan, { budgetStopped: true, conversationId: 'c-1' });
  assert.equal(out.status, 'BUDGET_EXCEEDED');
  assert.equal(out.exitCode, EXIT.BUDGET_EXCEEDED);
  assert.match(out.error, /11 tokens .* --max-tokens 10\. The process tree was stopped/);
  assert.match(out.error, /--resume c-1/);
  for (const status of ['CANCELED', 'AUTO_UNAVAILABLE', 'PERMISSION_DENIED']) {
    const kept = { status, exitCode: 99, error: 'x' };
    assert.equal(applyBudgetOutcome(kept, plan, { budgetStopped: true }), kept);
  }
  assert.equal(applyBudgetOutcome(success, null, {}), success);
});

test('a stream-json run that passes --max-tokens is stopped with its process tree and reports the budget', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Do a long task');
    const progressFile = path.join(dir, 'progress.json');
    const childPidFile = path.join(dir, 'child.pid');
    const grandchildPidFile = path.join(dir, 'grandchild.pid');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--max-tokens', '800', '--stream-progress', '--progress', progressFile],
      {
        env: {
          FAKE_AGY_SCENARIO: 'usage_steps_hang',
          FAKE_AGY_STEP_USAGE_JSON: TWO_STEPS,
          FAKE_AGY_CHILD_PID_FILE: childPidFile,
          FAKE_AGY_GRANDCHILD_PID_FILE: grandchildPidFile,
        },
      },
    );
    assert.equal(res.code, EXIT.BUDGET_EXCEEDED, res.stdout + res.stderr);
    assert.ok(res.durationMs < 20000, `the budget, not the fake's hang, ended the run (${res.durationMs}ms)`);
    const env = res.json;
    assert.equal(env.status, 'BUDGET_EXCEEDED');
    assert.equal(env.ok, false);
    assert.equal(env.conversation_id, 'conv-usage-1');
    assert.deepEqual(env.budget.limits, { tokens: 800, cost_usd: null, min_quota_percent: null });
    assert.deepEqual(env.budget.used, {
      tokens: 1140, input_tokens: 1000, output_tokens: 110, thinking_tokens: 30, cache_read_tokens: 3000, cost_usd: null,
    });
    assert.equal(env.budget.exceeded, 'tokens');
    assert.equal(env.budget.live, true);
    assert.match(env.error, /1140 tokens .* --max-tokens 800\. The process tree was stopped/);

    const childPid = Number(fs.readFileSync(childPidFile, 'utf8'));
    const grandchildPid = Number(fs.readFileSync(grandchildPidFile, 'utf8'));
    const dead = await waitForCondition(() => !isPidAlive(childPid) && !isPidAlive(grandchildPid), 5000);
    if (!dead) {
      try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
    assert.equal(dead, true, 'the CLI and its grandchild are gone');

    const budgetEvents = progressLines(res.stderr, 'budget');
    assert.equal(budgetEvents[0].used.tokens, 0, 'the limits are announced before any usage');
    const last = budgetEvents[budgetEvents.length - 1];
    assert.equal(last.exceeded, 'tokens');
    assert.equal(last.used.tokens, 1140);
    const done = progressLines(res.stderr, 'done')[0];
    assert.equal(done.exit_code, EXIT.BUDGET_EXCEEDED);
    const progress = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
    assert.equal(progress.budget.exceeded, 'tokens');
    assert.equal(progress.budget.limits.tokens, 800);
  });
});

test('a run within its budget succeeds and still reports usage per step', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Small task');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--max-tokens', '5000'],
      { env: { FAKE_AGY_STEP_USAGE_JSON: TWO_STEPS } },
    );
    assert.equal(res.code, EXIT.SUCCESS, res.stdout + res.stderr);
    assert.equal(res.json.budget.used.tokens, 1140);
    assert.equal(res.json.budget.exceeded, null);
    assert.equal(res.json.budget.live, true);
    assert.equal(res.json.warnings.some((w) => /reported no usage/.test(w)), false);

    const noBudget = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], {});
    assert.equal(noBudget.code, EXIT.SUCCESS);
    assert.equal('budget' in noBudget.json, false, 'an envelope without limits has no budget block');
  });
});

test('ACP runs refuse token and cost budgets, which AGY could only check after the turn', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'ACP task');
    const acp = ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'];

    const flag = await runWrapperAsync([...acp, '--max-tokens', '500']);
    assert.equal(flag.code, EXIT.USAGE_ERROR, flag.stdout + flag.stderr);
    assert.match(flag.json.error, /--max-tokens 500 could not stop the run/);
    assert.match(flag.json.error, /--transport stream-json/);
    assert.equal(flag.json.dispatched, false);

    const client = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { CLAUDE_PLUGIN_OPTION_ENFORCEMENT: 'client', CLAUDE_PLUGIN_OPTION_MAX_COST: '1' } },
    );
    assert.equal(client.code, EXIT.USAGE_ERROR, client.stdout + client.stderr);
    assert.match(client.json.error, /Client enforcement runs over ACP/);

    const cacheDir = path.join(dir, 'cache');
    writeQuotaCache(cacheDir, { gemini: { name: 'Gemini Models', remaining: 0.5 }, claude: { name: 'Claude', remaining: 0.5 } });
    const quotaOnly = await runWrapperAsync([...acp, '--min-quota', '10'], { env: { CLAUDE_AGY_CACHE_DIR: cacheDir } });
    assert.equal(quotaOnly.code, EXIT.SUCCESS, quotaOnly.stdout + quotaOnly.stderr);
    assert.equal(quotaOnly.json.budget.used.tokens, 22, 'the final ACP usage is still reported');
    assert.equal(quotaOnly.json.budget.quota.source, 'cache');
  });
});

test('--max-cost estimates from the cost table and is refused for an unpriced model', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Priced task');
    // AGY lists the orchestrator, but no vendor publishes an API price for it.
    const unpriced = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--max-cost', '0.5', '--model', 'gemini-pro-orchestrator'],
      { env: { FAKE_AGY_SCENARIO: 'usage_steps_hang', FAKE_AGY_STEP_USAGE_JSON: TWO_STEPS } },
    );
    assert.equal(unpriced.code, EXIT.USAGE_ERROR, unpriced.stdout);
    assert.match(unpriced.json.error, /--max-cost needs a price .*models\.json/);

    const priced = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--max-cost', '0.001', '--model', 'gemini-4-hydrogen-low'],
      {
        env: {
          FAKE_AGY_SCENARIO: 'usage_steps_hang',
          FAKE_AGY_STEP_USAGE_JSON: TWO_STEPS,
          // Long enough for the stop to land before the second step.
          FAKE_AGY_STEP_GAP_MS: '3000',
          AGY_TEST_MODELS_FILE: pricedModelsFile(dir),
        },
      },
    );
    assert.equal(priced.code, EXIT.BUDGET_EXCEEDED, priced.stdout + priced.stderr);
    assert.equal(priced.json.budget.exceeded, 'cost');
    assert.equal(priced.json.budget.used.cost_usd, 0.0011, 'stopped after the first step');
    assert.equal(priced.json.budget.price.family, 'hydrogen');
    assert.match(priced.json.error, /Cost budget exceeded: an estimated \$0\.0011 .* --max-cost \$0\.001/);
    assert.match(priced.json.error, /API list prices .* not the amount charged/);
  });
});

test('a model priced in the shipped table runs under --max-cost and reports its list-price estimate', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Priced task');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--max-cost', '1', '--model', 'gemini-4-hydrogen-low'],
      { env: { FAKE_AGY_STEP_USAGE_JSON: TWO_STEPS } },
    );
    assert.equal(res.code, EXIT.SUCCESS, res.stdout + res.stderr);
    const budget = res.json.budget;
    assert.equal(budget.exceeded, null);
    // Gemini 4 Hydrogen: $1.50 input, $7.50 output and thinking, $0.075 cached input per million tokens.
    // (1000 * 1.5 + 140 * 7.5 + 3000 * 0.075) / 1e6
    assert.equal(budget.used.cost_usd, 0.002775);
    assert.equal(budget.price.family, 'hydrogen');
    assert.equal(budget.price.api_model, 'gemini-4-hydrogen');
    assert.equal(budget.price.basis, 'api_list_price');
    assert.match(budget.price.note, /not the amount charged/);
  });
});

test('a flag cannot raise a configured budget', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Task');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--max-tokens', '100000'],
      { env: { CLAUDE_PLUGIN_OPTION_MAX_TOKENS: '800', FAKE_AGY_SCENARIO: 'usage_steps_hang', FAKE_AGY_STEP_USAGE_JSON: TWO_STEPS } },
    );
    assert.equal(res.code, EXIT.BUDGET_EXCEEDED, res.stdout + res.stderr);
    assert.equal(res.json.budget.limits.tokens, 800);
    assert.ok(res.json.warnings.some((w) => /--max-tokens 100000 is looser than the configured max_tokens 800/.test(w)));

    const tighter = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--max-tokens', '3000', '--max-tokens', '600'],
      { env: { CLAUDE_PLUGIN_OPTION_MAX_TOKENS: '800', FAKE_AGY_STEP_USAGE_JSON: TWO_STEPS } },
    );
    assert.equal(tighter.json.budget.limits.tokens, 600, 'the tightest of repeated flags and configuration applies');

    for (const bad of [['--max-tokens', '0'], ['--max-tokens', '1.5'], ['--max-cost', '-1'], ['--min-quota', '101'], ['--require-quota']]) {
      const refused = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', ...bad], {});
      assert.equal(refused.code, EXIT.USAGE_ERROR, `${bad.join(' ')}: ${refused.stdout}`);
    }
  });
});

test('--min-quota refuses to start below the cached quota and when quota is unknown', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Task');
    const cacheDir = path.join(dir, 'cache');
    const record = path.join(dir, 'record.json');
    const args = ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--min-quota', '25'];
    const env = { CLAUDE_AGY_CACHE_DIR: cacheDir, FAKE_AGY_RECORD_FILE: record };

    writeQuotaCache(cacheDir, { gemini: { name: 'Gemini Models', remaining: 0.1 } });
    const low = await runWrapperAsync([...args, '--model', 'gemini-4-hydrogen-low'], { env });
    assert.equal(low.code, EXIT.BUDGET_EXCEEDED, low.stdout + low.stderr);
    assert.equal(low.json.status, 'BUDGET_EXCEEDED');
    assert.equal(low.json.budget.exceeded, 'min_quota');
    assert.equal(low.json.budget.quota.remaining_percent, 10);
    assert.equal(fs.existsSync(record), false, 'the CLI never received the task');

    writeQuotaCache(cacheDir, { gemini: { name: 'Gemini Models', remaining: 0.6 } });
    const ok = await runWrapperAsync([...args, '--model', 'gemini-4-hydrogen-low'], { env });
    assert.equal(ok.code, EXIT.SUCCESS, ok.stdout);
    assert.deepEqual({ ...ok.json.budget.quota, age_seconds: 0 }, { group: 'gemini', remaining_percent: 60, source: 'cache', age_seconds: 0 });

    fs.rmSync(record, { force: true });
    const unknown = await runWrapperAsync(args, { env });
    assert.equal(unknown.code, EXIT.BUDGET_EXCEEDED, unknown.stdout);
    assert.equal(unknown.json.budget.quota.source, 'unknown');
    assert.match(unknown.json.error, /Quota is unknown \(the cached quota has no figure for the claude group\)/);
    assert.equal(fs.existsSync(record), false, 'the CLI never received the task');

    const configured = await runWrapperAsync(args.filter((a) => a !== '--min-quota' && a !== '25'), { env: { ...env, CLAUDE_PLUGIN_OPTION_MIN_QUOTA: '25' } });
    assert.equal(configured.code, EXIT.BUDGET_EXCEEDED, 'a configured minimum refuses unknown quota too');

    const removedFlag = await runWrapperAsync([...args, '--require-quota'], { env });
    assert.equal(removedFlag.code, EXIT.USAGE_ERROR, '--require-quota is rejected as an unknown flag');
  });
});

test('every usage counter name a CLI reports is read', () => {
  const cases = [
    [['input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens', 'promptTokenCount', 'input'], 'input'],
    [['output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens', 'candidatesTokenCount', 'output'], 'output'],
    [['thinking_tokens', 'thinkingTokens', 'thought_tokens', 'thoughtTokens', 'thoughtsTokenCount', 'reasoning_tokens', 'reasoningTokens', 'reasoning_output_tokens', 'reasoning'], 'thinking'],
  ];
  for (const [keys, field] of cases) {
    for (const key of keys) assert.equal(normalizeUsage({ [key]: 7 })?.[field], 7, key);
  }
  for (const key of ['cache_read_tokens', 'cacheReadTokens', 'cached_input_tokens', 'cachedInputTokens', 'cachedReadTokens', 'cache_read_input_tokens', 'cachedContentTokenCount']) {
    assert.equal(normalizeUsage({ input_tokens: 1, [key]: 7 })?.cache_read, 7, key);
  }
  for (const key of ['total_tokens', 'totalTokens', 'totalTokenCount', 'total']) {
    assert.equal(normalizeUsage({ [key]: 7 })?.tokens, 7, key);
  }
});

test('the meter marks usage live only when it arrives during the turn', () => {
  const meter = createBudgetMeter({ limits: { ...NO_LIMITS, tokens: 100 } });
  let changes = 0;
  meter.onChange(() => { changes += 1; });
  assert.equal(meter.observeStep('s1', { used: 10, size: 100 }), null);
  assert.equal(changes, 0, 'a report without token counters changes nothing');
  assert.equal(meter.snapshot().live, false);
  meter.observeTotal({ input_tokens: 5 }, { final: true });
  assert.equal(meter.snapshot().live, false, 'a final total arrives after the turn');
  meter.observeTotal({ input_tokens: 6 });
  assert.equal(meter.snapshot().live, true);
  assert.equal(changes, 2);
});

test('cost-table families match model names literally', () => {
  const config = {
    families: [
      { id: 'dotted', slug: 'model-1.5-{effort}', efforts: ['low', 'high'] },
      { id: 'fixed', slug: 'fixed-model', efforts: ['low'] },
    ],
  };
  assert.equal(familyForModel(config, 'model-1.5-high')?.id, 'dotted');
  assert.equal(familyForModel(config, 'model-1x5-high'), null, 'a dot in a slug is not a wildcard');
  assert.equal(familyForModel(config, 'fixed-model')?.id, 'fixed');
  assert.equal(familyForModel(config, 'fixed-modellow'), null);
});

test('quota groups keep the smallest remaining fraction of each group', () => {
  const envelope = (groups) => ({ usage: { parsed: { command: { data: { groups } } } } });
  assert.deepEqual(parseQuotaGroups({}), {});
  assert.deepEqual(parseQuotaGroups(envelope([
    { name: 'Gemini Models', buckets: [{ remaining_fraction: 0.7 }] },
    { name: 'Claude Models', buckets: [{ remaining_fraction: 0.5 }, { remaining_fraction: 0.2 }, { reset: 'soon' }] },
    { name: 'GPT Models', buckets: [{ remaining_fraction: 0.2 }] },
    { name: 'Other', buckets: [{ remaining_fraction: 0.1 }] },
    { name: 'Gemini Flash', buckets: 'none' },
    { name: 'Gemini Pro', buckets: [{ reset: 'soon' }] },
  ])), {
    gemini: { name: 'Gemini Models', remaining: 0.7 },
    claude: { name: 'Claude Models', remaining: 0.2 },
  });
});

test('the quota cache keeps valid groups and reports its age', async () => {
  await withTempDir(async (dir) => {
    const cacheDir = path.join(dir, 'cache');
    const env = { CLAUDE_AGY_TEST_ISOLATED: '1', CLAUDE_AGY_CACHE_DIR: cacheDir };
    assert.equal(readQuotaCache(env), null);
    storeQuotaGroups({}, env);
    assert.equal(readQuotaCache(env), null, 'an empty result writes nothing');
    storeQuotaGroups({ gemini: { name: 'Gemini Models', remaining: 0.4 } }, env);
    assert.deepEqual(readQuotaCache(env)?.groups, { gemini: { name: 'Gemini Models', remaining: 0.4 } });

    writeQuotaCache(cacheDir, { a: null, b: { remaining: 0.5 }, c: { name: 'C', remaining: 'x' }, d: 5 }, 1_000_000);
    assert.deepEqual(readQuotaCache(env, 1_500_500), { groups: { b: { name: 'b', remaining: 0.5 } }, fetchedAt: 1_000_000, ageSeconds: 501 });
    assert.equal(readQuotaCache(env, 900_000)?.ageSeconds, 0, 'a fetch time in the future is age zero');
    fs.writeFileSync(path.join(cacheDir, 'router-quota.json'), JSON.stringify({ groups: { b: { remaining: 0.5 } } }));
    assert.equal(readQuotaCache(env), null, 'a cache without its fetch time is unreadable');
  });
});

test('a quota exactly at the minimum, or a cache exactly at its age limit, still passes', async () => {
  await withTempDir(async (dir) => {
    const cacheDir = path.join(dir, 'cache');
    const env = { CLAUDE_AGY_TEST_ISOLATED: '1', CLAUDE_AGY_CACHE_DIR: cacheDir };
    const maxAge = loadRouterConfig().quota.budget_cache_seconds;
    writeQuotaCache(cacheDir, { gemini: { name: 'Gemini Models', remaining: 0.25 } }, Date.now() - maxAge * 1000);
    const plan = resolveBudgetPlan({
      opts: { model: 'gemini-4-hydrogen-low', maxTokens: null, maxCost: null, minQuota: 25 },
      env,
      warnings: [],
    });
    assert.equal(plan.quota.source, 'cache');
    assert.equal(plan.quota.remaining_percent, 25);
  });
});

test('wrapper, hook and history share aliases and lower bounds', async () => {
  const { sessionTotals, summarizeEnvelope } = await import('../hooks/run-detail.mjs');
  const { journalResultFields } = await import('../scripts/lib/journal.mjs');
  const { normalizeUsage } = await import('../scripts/lib/budget/usage.mjs');
  for (const usage of [{ promptTokenCount: 6, candidatesTokenCount: 4, totalTokenCount: 10 },
    { input_tokens: 6, output_tokens: 4, total_tokens: 7 }, { total: 10 }]) {
    assert.equal(sessionTotals([{ detail: summarizeEnvelope({ usage }) }]).tokens, 10);
    assert.equal(normalizeUsage(journalResultFields({ usage }).usage).tokens, 10);
    assert.equal(normalizeUsage(usage).tokens, 10);
  }
});

test('a lower final sum cannot hide an increase in one counter', () => {
  const meter = createBudgetMeter({ limits: { ...NO_LIMITS, tokens: 1000 } });
  meter.observeStep(1, { input_tokens: 850, output_tokens: 150 });
  assert.equal(meter.observeTotal({ input_tokens: 900, output_tokens: 50 }, { final: true }), 'tokens');
  assert.equal(meter.snapshot().used.tokens, 1050);
});

test('user pricing overrides merge custom families and fail closed on invalid entries', async () => {
  await withTempDir(async (dir) => {
    const overrideFile = path.join(dir, 'models-pricing.json');
    fs.writeFileSync(overrideFile, JSON.stringify({
      families: [
        {
          id: 'custom-fast',
          quota_group: 'gemini',
          slug: 'custom-fast-{effort}',
          efforts: ['low', 'medium'],
          price_usd_per_mtok: { input: 0.5, output: 1.5 },
          price_source: {
            model: 'Custom Fast',
            api_model: 'custom-fast',
            tier: 'Standard',
            url: 'https://example.com/pricing',
            checked: '2026-12-30',
          },
        },
      ],
    }));
    const env = { CLAUDE_AGY_TEST_ISOLATED: '1', AGY_MODELS_PRICING_FILE: overrideFile };
    const table = loadCostTable(env);
    const custom = table.families.find((f) => f.id === 'custom-fast');
    assert.ok(custom);
    assert.equal(custom.cost_tier, 1, 'cheaper custom family ranks first');

    fs.writeFileSync(overrideFile, '{invalid json');
    assert.throws(() => loadCostTable(env), /Cannot read user pricing override/);

    fs.writeFileSync(overrideFile, JSON.stringify({
      families: [{ id: 'bad', quota_group: 'gemini', slug: 'bad-{effort}', efforts: ['low'], price_usd_per_mtok: { input: 1, output: 2 } }],
    }));
    assert.throws(() => loadCostTable(env), /price_source/);
  });
});
