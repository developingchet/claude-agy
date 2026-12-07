import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { EXIT } from '../scripts/lib/cli.mjs';
import { REPO_ROOT, runWrapperAsync, withTempDir, writePromptFile } from './helpers/agy-harness.mjs';

const FAKES = path.join(REPO_ROOT, 'tests', 'fakes');

function providerEnv(dir, extra = {}) {
  return {
    CODEX_BIN: path.join(FAKES, 'fake-codex.mjs'),
    GEMINI_BIN: path.join(FAKES, 'fake-gemini.mjs'),
    COPILOT_BIN: path.join(FAKES, 'fake-copilot.mjs'),
    OPENCODE_BIN: path.join(FAKES, 'fake-opencode.mjs'),
    CLAUDE_AGY_CACHE_DIR: path.join(dir, 'cache'),
    ...extra,
  };
}

async function runProvider(dir, provider, extraArgs, env = {}) {
  const promptPath = writePromptFile(dir, 'Reply with exactly: OK');
  return runWrapperAsync(
    ['run', '--provider', provider, '--read-only', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', ...extraArgs],
    { env: providerEnv(dir, env), cwd: dir },
  );
}

for (const provider of ['codex', 'gemini']) {
  test(`${provider} reports usage only at the end, so token and cost budgets are refused before launch`, async () => {
    await withTempDir(async (dir) => {
      const res = await runProvider(dir, provider, ['--max-tokens', '1000'], { FAKE_PROVIDER_SCENARIO: 'hang' });
      assert.equal(res.code, EXIT.USAGE_ERROR, res.stdout + res.stderr);
      assert.match(res.json.error, new RegExp(`Provider ${provider} reports token usage only after the turn has ended`));
      assert.equal(res.json.dispatched, false);

      const configured = await runProvider(dir, provider, [], { FAKE_PROVIDER_SCENARIO: 'hang', CLAUDE_PLUGIN_OPTION_MAX_TOKENS: '1000' });
      assert.equal(configured.code, EXIT.USAGE_ERROR, 'a configured budget is refused too, not dropped');

      const quotaOnly = await runProvider(dir, provider, ['--min-quota', '10']);
      assert.equal(quotaOnly.code, EXIT.BUDGET_EXCEEDED, 'provider models have no AGY quota group, so a quota minimum cannot be checked');
      assert.equal(quotaOnly.json.budget.quota.source, 'unknown');
      assert.equal(quotaOnly.json.dispatched, false);
    });
  });
}

const USAGE_CASES = {
  copilot: { limit: 500, used: 800, input: 700, output: 100, thinking: 0, cacheRead: 0 },
  opencode: { limit: 400, used: 810, input: 700, output: 100, thinking: 10, cacheRead: 200 },
};

for (const [provider, c] of Object.entries(USAGE_CASES)) {
  test(`${provider} is stopped when its per-request usage passes --max-tokens`, async () => {
    await withTempDir(async (dir) => {
      const res = await runProvider(dir, provider, ['--max-tokens', String(c.limit), '--stall-timeout', '30'], { FAKE_PROVIDER_SCENARIO: 'usage-hang' });
      assert.equal(res.code, EXIT.BUDGET_EXCEEDED, res.stdout + res.stderr);
      assert.ok(res.durationMs < 20000, `the budget ended the hang (${res.durationMs}ms)`);
      assert.equal(res.json.status, 'BUDGET_EXCEEDED');
      assert.equal(res.json.provider, provider);
      assert.equal(res.json.budget.exceeded, 'tokens');
      assert.equal(res.json.budget.live, true);
      assert.deepEqual(res.json.budget.used, {
        tokens: c.used,
        input_tokens: c.input,
        output_tokens: c.output,
        thinking_tokens: c.thinking,
        cache_read_tokens: c.cacheRead,
        cost_usd: null,
      });
    });
  });
}

test('a provider cost budget needs a priced model in the cost table', async () => {
  await withTempDir(async (dir) => {
    const res = await runProvider(dir, 'copilot', ['--max-cost', '1', '--model', 'claude-sonnet-4.5']);
    assert.equal(res.code, EXIT.USAGE_ERROR, res.stdout + res.stderr);
    assert.match(res.json.error, /model "claude-sonnet-4\.5" has none: it matches no family/);
  });
});
