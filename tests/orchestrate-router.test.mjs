import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  classifyTask,
  decideRoute,
  ROUTER_CONFIG_FILE,
  loadRouterConfig,
  parseQuotaGroups,
} from '../scripts/lib/orchestrate/router.mjs';
import { initGitRepo, makeTempDir, removeTempDir, runWrapperAsync } from './helpers/agy-harness.mjs';

const config = loadRouterConfig();

function usageEnvelope(gemini, claude) {
  return {
    usage: {
      parsed: {
        command: {
          data: {
            groups: [
              { name: 'Gemini Models', buckets: [{ remaining_fraction: gemini }, { remaining_fraction: 0.99 }] },
              { name: 'Claude and GPT models', buckets: [{ remaining_fraction: claude }] },
            ],
          },
        },
      },
    },
  };
}

test('tasks are classified by keywords and flags', () => {
  const cases = [
    ['Review the auth changes for security problems', {}, 'review'],
    ['Fix the failing tests in parser.test.js', {}, 'test-fix'],
    ['Refactor the router into smaller modules', {}, 'refactor'],
    ['Update the README with the new flags', {}, 'docs'],
    ['Research which library handles OAuth best', {}, 'research'],
    ['Add a --limit flag to the runs command', {}, 'implement'],
    ['Something vague', {}, 'implement'],
    ['Add caching to the loader', { readOnly: true }, 'review'],
    ['Make it work', { hasVerify: true }, 'test-fix'],
  ];
  for (const [text, hints, type] of cases) assert.equal(classifyTask(text, hints).type, type, text);
});

test('quota groups come from the usage buckets, lowest window first', () => {
  assert.deepEqual(parseQuotaGroups(usageEnvelope(0.5, 0.1)), {
    gemini: { name: 'Gemini Models', remaining: 0.5 },
    claude: { name: 'Claude and GPT models', remaining: 0.1 },
  });
  assert.deepEqual(parseQuotaGroups({ usage: { parsed: { requests_used: 1 } } }), {});
});

test('the router prefers the first family with quota and lowers effort when quota is low', () => {
  const groups = (g, c) => ({ source: 'live', groups: parseQuotaGroups(usageEnvelope(g, c)) });
  const ok = decideRoute({ text: 'Review this change', quota: groups(0.9, 0.9), config });
  assert.equal(ok.family, 'neon');
  assert.equal(ok.model, 'gemini-4-neon-high');
  assert.equal(ok.mode, 'read-only');
  assert.deepEqual(ok.run_args, ['--model', 'gemini-4-neon-high', '--read-only']);

  const geminiLow = decideRoute({ text: 'Review this change', quota: groups(0.1, 0.9), config });
  assert.equal(geminiLow.family, 'sonnet');
  assert.equal(geminiLow.model, 'claude-sonnet-5-5-high');

  const allLow = decideRoute({ text: 'Review this change', quota: groups(0.1, 0.1), config });
  assert.equal(allLow.family, 'neon');
  assert.equal(allLow.effort, 'medium');
  assert.match(allLow.reasons.join('\n'), /effort is lowered/);

  const geminiOut = decideRoute({ text: 'Update the README', quota: groups(0, 0.9), config });
  assert.equal(geminiOut.quota_state, 'fallback');
  assert.equal(geminiOut.family, 'sonnet');

  const none = decideRoute({ text: 'Update the README', quota: groups(0, 0), config });
  assert.equal(none.ok, false);

  const unknown = decideRoute({ text: 'Fix the failing tests', quota: null, config });
  assert.equal(unknown.family, 'carbon');
  assert.equal(unknown.quota_state, 'unknown');

  const research = decideRoute({ text: 'Research the API', taskType: 'research', quota: null, config });
  assert.deepEqual(research.run_args, ['--model', 'gemini-4-hydrogen-medium', '--read-only', '--allow-url']);
});

test('a broken cost table is refused', () => {
  const dir = makeTempDir('claude-agy-router-');
  try {
    const file = path.join(dir, 'models.json');
    const broken = JSON.parse(JSON.stringify(config));
    broken.task_types.review.prefer = ['missing-family'];
    fs.writeFileSync(file, JSON.stringify(broken));
    assert.throws(() => loadRouterConfig(file), /unknown family missing-family/);
  } finally {
    removeTempDir(dir);
  }
});

test('route reads quota through the quota command and caches it', async () => {
  const dir = makeTempDir('claude-agy-route-');
  try {
    const env = {
      CLAUDE_AGY_CACHE_DIR: dir,
      FAKE_AGY_USAGE_STDOUT: JSON.stringify({ command: { name: 'usage', data: usageEnvelope(0.05, 0.8).usage.parsed.command.data } }),
    };
    const first = await runWrapperAsync(['route', '--task', 'Refactor the parser', '--json', '--compact'], { env, timeoutMs: 60000 });
    assert.equal(first.code, 0, first.stdout + first.stderr);
    assert.equal(first.json.quota.source, 'live');
    assert.equal(first.json.task_type, 'refactor');
    assert.equal(first.json.family, 'sonnet');
    const second = await runWrapperAsync(['route', '--task', 'Refactor the parser', '--json', '--compact'], { env, timeoutMs: 60000 });
    assert.equal(second.json.quota.source, 'cache');
    const skipped = await runWrapperAsync(['route', '--task', 'Refactor the parser', '--no-quota', '--json', '--compact'], { env, timeoutMs: 60000 });
    assert.equal(skipped.json.quota.source, 'skipped');
    assert.equal(skipped.json.family, 'neon');
  } finally {
    removeTempDir(dir);
  }
});

test('task --route auto applies the routed model unless one is given', async () => {
  const dir = makeTempDir('claude-agy-route-task-');
  try {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    initGitRepo(repo, { 'a.txt': 'a\n' });
    const env = { CLAUDE_AGY_CACHE_DIR: dir };
    const routed = await runWrapperAsync(['task', '--prompt', 'Update the README', '--cwd', repo, '--route', 'auto', '--dry-run', '--compact'], { env, timeoutMs: 60000 });
    assert.equal(routed.code, 0, routed.stdout + routed.stderr);
    assert.equal(routed.json.route.task_type, 'docs');
    const args = routed.json.run_args;
    assert.equal(args[args.indexOf('--model') + 1], routed.json.route.model);
    const explicit = await runWrapperAsync(['task', '--prompt', 'Update the README', '--cwd', repo, '--route', 'auto', '--dry-run', '--compact', '--', '--model', 'gemini-4-hydrogen-low'], { env, timeoutMs: 60000 });
    const eargs = explicit.json.run_args;
    assert.equal(eargs.filter((a) => a === '--model').length, 1);
    assert.equal(eargs[eargs.indexOf('--model') + 1], 'gemini-4-hydrogen-low');
    for (const r of [routed, explicit]) fs.rmSync(path.dirname(r.json.bundle.prompt_file), { recursive: true, force: true });
  } finally {
    removeTempDir(dir);
  }
});

test('cost tiers follow list prices, so hydrogen is cheaper than neon and neon cheaper than carbon', () => {
  const config = loadRouterConfig();
  const tier = Object.fromEntries(config.families.map((f) => [f.id, f.cost_tier]));
  assert.ok(tier.hydrogen < tier.neon, JSON.stringify(tier));
  assert.ok(tier.neon < tier.carbon, JSON.stringify(tier));
  assert.ok(tier.sonnet < tier.opus, JSON.stringify(tier));
});

test('a cost tier written in the table is ignored, and a family without a price ranks after every priced one', () => {
  const dir = makeTempDir();
  try {
    const shipped = JSON.parse(fs.readFileSync(ROUTER_CONFIG_FILE, 'utf8'));
    const families = shipped.families.map((f) => (f.id === 'carbon' ? { ...f, cost_tier: 0 } : f));
    families.push({ id: 'unpriced', quota_group: 'gemini', slug: 'unpriced-{effort}', efforts: ['low'] });
    const file = path.join(dir, 'models.json');
    fs.writeFileSync(file, JSON.stringify({ ...shipped, families }));
    const tier = Object.fromEntries(loadRouterConfig(file).families.map((f) => [f.id, f.cost_tier]));
    assert.ok(tier.carbon > tier.hydrogen, JSON.stringify(tier));
    assert.equal(tier.unpriced, Math.max(...Object.values(tier)));
    assert.ok(tier.unpriced > tier.carbon && tier.unpriced > tier.opus, JSON.stringify(tier));
  } finally {
    removeTempDir(dir);
  }
});

test('decideRoute adapts effort and family to cached availableModels', () => {
  const config = loadRouterConfig();
  const res = decideRoute({
    text: 'Review the authentication middleware for bugs',
    config,
    availableModels: ['gemini-4-neon-medium', 'gemini-4-hydrogen-low'],
  });
  assert.equal(res.ok, true);
  assert.equal(res.family, 'neon');
  assert.equal(res.model, 'gemini-4-neon-medium');
  assert.ok(res.reasons.some((r) => /cached agy models/.test(r)));

  const fallback = decideRoute({
    text: 'Review the authentication middleware for bugs',
    config,
    availableModels: ['gemini-4-hydrogen-low'],
  });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.model, 'gemini-4-hydrogen-low');
});
