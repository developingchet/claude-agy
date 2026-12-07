import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { EXIT } from '../scripts/agy.mjs';
import {
  readSpawnLog,
  runWrapperAsync,
  withTempDir,
  writePromptFile,
} from './helpers/agy-harness.mjs';

// ---------------------------------------------------------------------------
// 15. models and doctor subcommands
// ---------------------------------------------------------------------------
test('15a. models parses slug+display and display-only CRLF lines while skipping header', async () => {
  const modelsOutput = [
    'Fetching available models...',
    'gemini-3-pro  Gemini 3 Pro',
    'claude-sonnet-4-6\tClaude Sonnet 4.6',
    'Gemini 3 Flash Preview',
  ].join('\r\n') + '\r\n';

  const res = await runWrapperAsync(['models'], {
    env: { FAKE_AGY_MODELS_STDOUT: modelsOutput },
  });

  assert.equal(res.code, EXIT.SUCCESS);
  assert.equal(res.json?.ok, true);
  assert.equal(res.json?.status, 'SUCCESS');
  assert.deepEqual(res.json?.models, [
    { slug: 'gemini-3-pro', name: 'Gemini 3 Pro' },
    { slug: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
    { slug: null, name: 'Gemini 3 Flash Preview' },
  ]);
});

test('quota recognizes camel-case percentage buckets and exhaustion on stderr', async () => {
  const pct = JSON.stringify({ buckets: [{ remainingPct: 0 }] });
  const result = await runWrapperAsync(['quota'], { env: {
    FAKE_AGY_USAGE_STDOUT: pct, FAKE_AGY_QUOTA_STDOUT: pct,
  } });
  assert.equal(result.code, EXIT.QUOTA_EXHAUSTED);
  const env = {};
  for (const name of ['USAGE', 'QUOTA', 'CREDITS']) {
    env[`FAKE_AGY_${name}_EXIT`] = '1';
    env[`FAKE_AGY_${name}_STDERR`] = 'RESOURCE_EXHAUSTED';
  }
  assert.equal((await runWrapperAsync(['quota'], { env })).code, EXIT.QUOTA_EXHAUSTED);
});

// ---------------------------------------------------------------------------
// 24. models cache + --refresh + effort reconciliation + dynamic alias + hints
// ---------------------------------------------------------------------------
test('24. models 24h fingerprinted cache, --refresh bust, effort conflict guard, dynamic alias resolution, and Available models hints', async () => {
  await withTempDir(async (dir) => {
    const cacheDir = path.join(dir, 'cache');
    const fakeHome = path.join(dir, 'home');
    const agySettingsDir = path.join(fakeHome, '.gemini', 'antigravity-cli');
    fs.mkdirSync(agySettingsDir, { recursive: true });
    fs.writeFileSync(path.join(agySettingsDir, 'settings.json'), JSON.stringify({ theme: 'dark' }), 'utf8');

    const catalogText = [
      'Fetching available models...',
      'gemini-3-pro-high  Gemini 3 Pro (High)',
      'gemini-3-flash-high  Gemini 3 Flash (High)',
      'claude-sonnet-4-6  Claude Sonnet 4.6',
    ].join('\r\n') + '\r\n';

    const marker = path.join(dir, 'models-cache-marker.log');
    const sharedEnv = {
      CLAUDE_AGY_CACHE_DIR: cacheDir,
      CLAUDE_AGY_HOME: fakeHome,
      FAKE_AGY_MODELS_STDOUT: catalogText,
      FAKE_AGY_SPAWN_MARKER: marker,
    };

    // 24a. First models call populates cache (cached: false)
    const m1 = await runWrapperAsync(['models'], { env: sharedEnv });
    assert.equal(m1.code, EXIT.SUCCESS);
    assert.equal(m1.json?.cached, false);
    assert.equal(m1.json?.models?.length, 3);
    assert.equal(readSpawnLog(marker).length, 1);

    // 24b. Second models call hits 24h cache without spawning fake-agy (cached: true)
    const m2 = await runWrapperAsync(['models'], { env: sharedEnv });
    assert.equal(m2.code, EXIT.SUCCESS);
    assert.equal(m2.json?.cached, true);
    assert.deepEqual(m2.json?.models, m1.json?.models);
    assert.equal(readSpawnLog(marker).length, 1, 'Cache hit must not spawn agy');

    // 24c. --refresh busts cache and spawns fake-agy again
    const m3 = await runWrapperAsync(['models', '--refresh'], { env: sharedEnv });
    assert.equal(m3.code, EXIT.SUCCESS);
    assert.equal(m3.json?.cached, false);
    assert.equal(readSpawnLog(marker).length, 2, '--refresh must spawn agy');

    // 24d. Changing settings.json changes fingerprint and misses cache
    fs.writeFileSync(path.join(agySettingsDir, 'settings.json'), JSON.stringify({ theme: 'light' }), 'utf8');
    const m4 = await runWrapperAsync(['models'], { env: sharedEnv });
    assert.equal(m4.code, EXIT.SUCCESS);
    assert.equal(m4.json?.cached, false);
    assert.equal(readSpawnLog(marker).length, 3, 'Changed settings.json fingerprint must bust cache');

    const promptPath = writePromptFile(dir, 'Model resolution tests.');

    // 24e. Effort-suffix conflict guard: slug mismatch -> exit 1 without spawn
    const conflictMarker = path.join(dir, 'conflict-marker.log');
    const conflictRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--model', 'gemini-3-pro-high', '--effort', 'low'],
      { env: { ...sharedEnv, FAKE_AGY_SPAWN_MARKER: conflictMarker } },
    );
    assert.equal(conflictRes.code, EXIT.USAGE_ERROR);
    assert.equal(conflictRes.json?.status, 'USAGE_ERROR');
    assert.equal(fs.existsSync(conflictMarker), false);

    // 24f. Display-name effort rewrite -> succeeds with rewritten --model and no --effort
    const rewriteRec = path.join(dir, 'rewrite-record.json');
    const rewriteRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--model', 'Gemini 3.1 Pro (High)', '--effort', 'low'],
      { env: { ...sharedEnv, FAKE_AGY_RECORD_FILE: rewriteRec } },
    );
    assert.equal(rewriteRes.code, EXIT.SUCCESS);
    const rr = JSON.parse(fs.readFileSync(rewriteRec, 'utf8'));
    assert.equal(rr.argv[rr.argv.indexOf('--model') + 1], 'Gemini 3.1 Pro (Low)');
    assert.equal(rr.argv.includes('--effort'), false, 'Redundant --effort should be omitted after display-name rewrite');

    // 24g. Dynamic alias resolution ("flash" -> live cached catalog "gemini-3-flash-high")
    const aliasRec = path.join(dir, 'alias-record.json');
    const aliasRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--model', 'flash'],
      { env: { ...sharedEnv, FAKE_AGY_RECORD_FILE: aliasRec } },
    );
    assert.equal(aliasRes.code, EXIT.SUCCESS);
    const ar = JSON.parse(fs.readFileSync(aliasRec, 'utf8'));
    assert.equal(ar.argv[ar.argv.indexOf('--model') + 1], 'gemini-3-flash-high');
    assert.ok((aliasRes.json?.warnings ?? []).some((w) => /Resolved model "flash" -> "gemini-3-flash-high"/i.test(w)));

    const missingFamilyRecord = path.join(dir, 'missing-family.json');
    const missingFamily = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--read-only', '--model', 'Gemini Neon'],
      { env: { ...sharedEnv, FAKE_AGY_RECORD_FILE: missingFamilyRecord } },
    );
    assert.equal(missingFamily.code, EXIT.MODEL_UNAVAILABLE);
    assert.match(missingFamily.json.error, /Gemini Neon.*catalog/);
    assert.equal(fs.existsSync(missingFamilyRecord), false, 'Unavailable family must not start an AGY turn');

    // 24h. Explicit nonexistent version is NEVER silently downgraded
    const explicitRec = path.join(dir, 'explicit-record.json');
    const explicitRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--model', 'gemini-99-flash'],
      { env: { ...sharedEnv, FAKE_AGY_RECORD_FILE: explicitRec, FAKE_AGY_SCENARIO: 'model_unavailable_list' } },
    );
    assert.equal(explicitRes.code, EXIT.MODEL_UNAVAILABLE);
    assert.equal(explicitRes.json?.status, 'MODEL_UNAVAILABLE');
    const er = JSON.parse(fs.readFileSync(explicitRec, 'utf8'));
    assert.equal(er.argv[er.argv.indexOf('--model') + 1], 'gemini-99-flash', 'Explicit version must not be silently downgraded');
    assert.deepEqual(explicitRes.json?.available_models, ['gemini-4-neon-high', 'gemini-4-hydrogen-high']);
  });
});

// ---------------------------------------------------------------------------
// 26. quota subcommand & deeper doctor audits
// ---------------------------------------------------------------------------
test('26a. quota subcommand runs /usage, /credits, /quota and handles partial failure and AUTH_REQUIRED', async () => {
  const okRes = await runWrapperAsync(['quota']);
  assert.equal(okRes.code, EXIT.SUCCESS);
  assert.equal(okRes.json?.ok, true);
  assert.equal(okRes.json?.status, 'SUCCESS');
  assert.equal(okRes.json?.usage?.ok, true);
  assert.equal(okRes.json?.usage?.parsed?.command, '/usage');
  assert.equal(okRes.json?.credits?.ok, true);
  assert.equal(okRes.json?.credits?.parsed?.command, '/credits');
  assert.equal(okRes.json?.quota?.ok, true);
  assert.equal(okRes.json?.quota?.parsed?.command, '/quota');
  assert.deepEqual(okRes.json?.warnings, []);

  // Partial failure succeeds with warning
  const partialRes = await runWrapperAsync(['quota'], {
    env: { FAKE_AGY_QUOTA_SCENARIO: 'partial_fail' },
  });
  assert.equal(partialRes.code, EXIT.SUCCESS);
  assert.equal(partialRes.json?.ok, true);
  assert.equal(partialRes.json?.credits?.ok, false);
  assert.ok((partialRes.json?.warnings ?? []).some((w) => /\/credits probe failed/i.test(w)));

  // Auth required returns exit 11
  const authRes = await runWrapperAsync(['quota'], {
    env: { FAKE_AGY_QUOTA_SCENARIO: 'auth_required' },
  });
  assert.equal(authRes.code, EXIT.AUTH_REQUIRED);
  assert.equal(authRes.json?.status, 'AUTH_REQUIRED');
  assert.equal(authRes.json?.ok, false);

  // All fail returns exit 2
  const allFailRes = await runWrapperAsync(['quota'], {
    env: { FAKE_AGY_QUOTA_SCENARIO: 'all_fail' },
  });
  assert.equal(allFailRes.code, EXIT.AGY_FAILED);
  assert.equal(allFailRes.json?.ok, false);

  // A zero remaining fraction or an explicit limit message means exhausted, even on exit 0
  const exhaustedOut = JSON.stringify({
    command: { data: { config: { groups: [{ buckets: [{ label: '5-hour', remaining_fraction: 0 }] }] } } },
    response: 'You have hit your 5-hour limit.',
  });
  const exhaustedRes = await runWrapperAsync(['quota'], {
    env: {
      FAKE_AGY_USAGE_STDOUT: exhaustedOut,
      FAKE_AGY_CREDITS_STDOUT: JSON.stringify({ remaining_credits: 0 }),
      FAKE_AGY_QUOTA_STDOUT: JSON.stringify({ command: { data: { groups: [{ buckets: [{ remaining_fraction: 0 }] }] } } }),
    },
  });
  assert.equal(exhaustedRes.code, EXIT.QUOTA_EXHAUSTED);
  assert.equal(exhaustedRes.json?.status, 'QUOTA_EXHAUSTED');
  assert.equal(exhaustedRes.json?.ok, false);
  assert.match(exhaustedRes.json?.error ?? '', /\/usage/);

  // A used-up window in one model group (Claude/GPT) must not exhaust an
  // account whose Gemini windows still have capacity, even with zero credits.
  const mixedOut = JSON.stringify({
    command: {
      data: {
        groups: [
          { name: 'Gemini Models', buckets: [{ remaining_fraction: 0.21 }, { remaining_fraction: 0.99 }] },
          { name: 'Claude and GPT models', buckets: [{ remaining_fraction: 0.5 }, { remaining_fraction: 0 }] },
        ],
      },
    },
    response: 'You have hit your 5-hour limit, it will refresh in 1 hour.',
  });
  const mixedRes = await runWrapperAsync(['quota'], {
    env: {
      FAKE_AGY_USAGE_STDOUT: mixedOut,
      FAKE_AGY_CREDITS_STDOUT: JSON.stringify({ remaining_credits: 0 }),
    },
  });
  assert.equal(mixedRes.code, EXIT.SUCCESS);
  assert.equal(mixedRes.json?.status, 'SUCCESS');
});

// ---------------------------------------------------------------------------
// 36. --agent, default_agent, agents subcommand, and conversations subcommand
// ---------------------------------------------------------------------------
test('36. --agent, userConfig.default_agent, agents subcommand, and conversations subcommand work and reject invalid/forbidden args', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Test agent and conversations.');

    // 36a. --agent forwarded to agy and recorded in provenance
    const recExplicit = path.join(dir, 'rec-agent.json');
    const agentRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--agent', 'reviewer'],
      { env: { FAKE_AGY_RECORD_FILE: recExplicit } },
    );
    assert.equal(agentRes.code, EXIT.SUCCESS);
    assert.equal(agentRes.json?.provenance?.agent, 'reviewer');
    const rec1 = JSON.parse(fs.readFileSync(recExplicit, 'utf8'));
    assert.equal(rec1.argv[rec1.argv.indexOf('--agent') + 1], 'reviewer');

    // 36b. default_agent from CLAUDE_PLUGIN_OPTION_DEFAULT_AGENT
    const recDefault = path.join(dir, 'rec-default-agent.json');
    const defAgentRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { CLAUDE_PLUGIN_OPTION_DEFAULT_AGENT: 'researcher', FAKE_AGY_RECORD_FILE: recDefault } },
    );
    assert.equal(defAgentRes.code, EXIT.SUCCESS);
    assert.equal(defAgentRes.json?.provenance?.agent, 'researcher');
    const rec2 = JSON.parse(fs.readFileSync(recDefault, 'utf8'));
    assert.equal(rec2.argv[rec2.argv.indexOf('--agent') + 1], 'researcher');

    // 36c. Invalid --agent rejected upfront
    const badAgent = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--agent', '--yolo'],
    );
    assert.equal(badAgent.code, EXIT.USAGE_ERROR);

    // 36d. agents subcommand parses list and rejects extra args
    const agentsRes = await runWrapperAsync(['agents']);
    assert.equal(agentsRes.code, EXIT.SUCCESS);
    assert.equal(agentsRes.json?.ok, true);
    assert.equal(agentsRes.json?.agents?.length, 3);
    assert.equal(agentsRes.json?.agents?.[1]?.name, 'reviewer');

    const badAgentsArgs = await runWrapperAsync(['agents', '--unexpected']);
    assert.equal(badAgentsArgs.code, EXIT.USAGE_ERROR);

    // 36e. conversations list / compact / clean work and reject invalid actions & forbidden flags
    for (const action of ['list', 'compact', 'clean']) {
      const convRes = await runWrapperAsync(['conversations', action]);
      assert.equal(convRes.code, EXIT.SUCCESS, `conversations ${action} failed`);
      assert.equal(convRes.json?.ok, true);
      assert.equal(convRes.json?.action, action);
      assert.ok(typeof convRes.json?.stdout === 'string' && convRes.json.stdout.length > 0);
    }

    const badAction = await runWrapperAsync(['conversations', 'delete-all']);
    assert.equal(badAction.code, EXIT.USAGE_ERROR);

    // Flags the installed CLI documents for each action are accepted
    for (const liveArgs of [
      ['conversations', 'list', '--limit', '5', '--sort', 'age'],
      ['conversations', 'compact', '--undo', '--yes'],
      ['conversations', 'clean', '--dry-run', '--older-than', '30d', '--min-size', '1MB'],
      ['conversations', 'clean', '-y', '--keep-recent', '3'],
    ]) {
      const r = await runWrapperAsync(liveArgs);
      assert.equal(r.code, EXIT.SUCCESS, `Expected success for ${liveArgs.join(' ')}, got ${r.stdout}`);
      assert.equal(r.json?.ok, true);
    }

    const badFlag = await runWrapperAsync(['conversations', 'list', '--dangerously-skip-permissions']);
    assert.equal(badFlag.code, EXIT.USAGE_ERROR);
    const badSettingsFlag = await runWrapperAsync(['conversations', 'clean', '--settings={}']);
    assert.equal(badSettingsFlag.code, EXIT.USAGE_ERROR);

    // Go single-dash forbidden flags and non-allowlisted flags rejected upfront
    for (const badConvArgs of [
      ['conversations', 'list', '-dangerously-skip-permissions'],
      ['conversations', 'clean', '-settings={}'],
      ['conversations', 'list', '-yolo'],
      ['conversations', 'list', '-mode=default'],
      ['conversations', 'list', '--evil-unlisted-flag'],
    ]) {
      const r = await runWrapperAsync(badConvArgs);
      assert.equal(r.code, EXIT.USAGE_ERROR, `Expected exit 1 for ${badConvArgs.join(' ')}`);
      assert.equal(r.json?.status, 'USAGE_ERROR');
    }
  });
});
