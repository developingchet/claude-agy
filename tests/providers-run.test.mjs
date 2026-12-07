import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { EXIT } from '../scripts/lib/cli.mjs';
import { REPO_ROOT, baseEnv, runWrapperAsync, withTempDir, writePromptFile } from './helpers/agy-harness.mjs';

const FAKES = path.join(REPO_ROOT, 'tests', 'fakes');
const BIN_VARS = { codex: 'CODEX_BIN', gemini: 'GEMINI_BIN', copilot: 'COPILOT_BIN', opencode: 'OPENCODE_BIN' };

function providerEnv(dir, extra = {}) {
  return {
    CODEX_BIN: path.join(FAKES, 'fake-codex.mjs'),
    GEMINI_BIN: path.join(FAKES, 'fake-gemini.mjs'),
    COPILOT_BIN: path.join(FAKES, 'fake-copilot.mjs'),
    OPENCODE_BIN: path.join(FAKES, 'fake-opencode.mjs'),
    FAKE_PROVIDER_LOG: path.join(dir, 'provider-log.jsonl'),
    CLAUDE_AGY_CACHE_DIR: path.join(dir, 'cache'),
    ...extra,
  };
}

function readLog(dir) {
  const file = path.join(dir, 'provider-log.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

async function runProvider(dir, provider, extraArgs = [], env = {}) {
  const promptPath = writePromptFile(dir, 'Reply with exactly: OK');
  return runWrapperAsync(
    ['run', '--provider', provider, '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', ...extraArgs],
    { env: providerEnv(dir, env), cwd: dir },
  );
}

for (const provider of ['codex', 'gemini', 'copilot', 'opencode']) {
  test(`${provider} read-only run returns the reply and records the provider`, async () => {
    await withTempDir(async (dir) => {
      const res = await runProvider(dir, provider, ['--read-only', '--stream-progress']);
      assert.equal(res.code, EXIT.SUCCESS, res.stdout + res.stderr);
      assert.equal(res.json.provider, provider);
      assert.equal(res.json.response, 'OK');
      assert.equal(res.json.provenance.provider, provider);
      assert.equal(res.json.provenance.enforcement, 'provider');
      assert.ok(res.json.provenance.mode_enforcement, 'mode enforcement is reported');
      assert.ok(res.json.conversation_id, 'session id is reported');
      assert.match(res.stderr, /AGY_PROGRESS: .*"event":"init".*"provider":"/);
      assert.match(res.stderr, /AGY_PROGRESS: .*"event":"tool"/);
      const calls = readLog(dir);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].env.NO_COLOR, '1');
    });
  });

  test(`${provider} read-only run is killed when the agent calls a write tool`, async () => {
    await withTempDir(async (dir) => {
      const res = await runProvider(dir, provider, ['--read-only'], { FAKE_PROVIDER_SCENARIO: 'write-tool' });
      assert.equal(res.code, EXIT.PERMISSION_DENIED, res.stdout + res.stderr);
    });
  });

  test(`${provider} sign-in errors classify as AUTH_REQUIRED`, async () => {
    await withTempDir(async (dir) => {
      const res = await runProvider(dir, provider, ['--read-only'], { FAKE_PROVIDER_SCENARIO: 'auth' });
      assert.equal(res.code, EXIT.AUTH_REQUIRED, res.stdout + res.stderr);
      assert.match(res.json.error, /Hint: Run "/);
    });
  });

  test(`${provider} usage-limit errors classify as QUOTA_EXHAUSTED`, async () => {
    await withTempDir(async (dir) => {
      const res = await runProvider(dir, provider, ['--read-only'], { FAKE_PROVIDER_SCENARIO: 'quota' });
      assert.equal(res.code, EXIT.QUOTA_EXHAUSTED, res.stdout + res.stderr);
    });
  });

  test(`${provider} tool calls its own policy denied report PERMISSION_DENIED`, async () => {
    await withTempDir(async (dir) => {
      const res = await runProvider(dir, provider, ['--read-only'], { FAKE_PROVIDER_SCENARIO: 'denied' });
      assert.equal(res.code, EXIT.PERMISSION_DENIED, res.stdout + res.stderr);
      assert.ok(res.json.denied_actions?.length > 0 || /denied/i.test(res.json.error ?? ''), JSON.stringify(res.json));
    });
  });

  test(`${provider} resume that lands in a different session is stopped`, async () => {
    await withTempDir(async (dir) => {
      const requested = provider === 'opencode' ? 'ses_requested' : '11111111-2222-4333-8444-555555555555';
      const res = await runProvider(dir, provider, ['--read-only', '--resume', requested], { FAKE_PROVIDER_SCENARIO: 'new-session' });
      assert.equal(res.code, EXIT.USAGE_ERROR, res.stdout + res.stderr);
    });
  });
}

test('opencode workspace-write runs are refused before the CLI starts', async () => {
  await withTempDir(async (dir) => {
    const res = await runProvider(dir, 'opencode');
    assert.equal(res.code, EXIT.AUTO_UNAVAILABLE, res.stdout + res.stderr);
    assert.equal(readLog(dir).length, 0);
  });
});

test('copilot workspace-write runs are refused when the build has no --sandbox flag', async () => {
  await withTempDir(async (dir) => {
    const res = await runProvider(dir, 'copilot', [], { FAKE_PROVIDER_HELP_OMIT: '--sandbox' });
    assert.equal(res.code, EXIT.AUTO_UNAVAILABLE, res.stdout + res.stderr);
    assert.match(res.json.error, /--sandbox/);
    assert.equal(readLog(dir).length, 0);
  });
});

test('a provider build missing a flag the read-only mode needs fails with CLI_FLAG_ERROR', async () => {
  await withTempDir(async (dir) => {
    const res = await runProvider(dir, 'gemini', ['--read-only'], { FAKE_PROVIDER_HELP_OMIT: '--admin-policy' });
    assert.equal(res.code, EXIT.CLI_FLAG_ERROR, res.stdout + res.stderr);
    assert.equal(readLog(dir).length, 0);
  });
});

test('gemini runs stop when the CLI reports it ignored the admin policy', async () => {
  await withTempDir(async (dir) => {
    const res = await runProvider(dir, 'gemini', ['--read-only'], { FAKE_PROVIDER_SCENARIO: 'guard' });
    assert.equal(res.code, EXIT.AUTO_UNAVAILABLE, res.stdout + res.stderr);
  });
});

test('gemini runs that reach an interactive sign-in are stopped as AUTH_REQUIRED', async () => {
  await withTempDir(async (dir) => {
    const res = await runProvider(dir, 'gemini', ['--read-only'], { FAKE_PROVIDER_SCENARIO: 'login' });
    assert.equal(res.code, EXIT.AUTH_REQUIRED, res.stdout + res.stderr);
    assert.match(res.json.error, /interactive sign-in/);
    assert.equal(readLog(dir)[0].env.NO_BROWSER, 'true');
  });
});

test('codex and gemini write runs pass their sandbox flags', async () => {
  await withTempDir(async (dir) => {
    const codex = await runProvider(dir, 'codex');
    assert.equal(codex.code, EXIT.SUCCESS, codex.stdout + codex.stderr);
    const gemini = await runProvider(dir, 'gemini');
    assert.equal(gemini.code, EXIT.SUCCESS, gemini.stdout + gemini.stderr);
    const [codexCall, geminiCall] = readLog(dir);
    assert.equal(codexCall.argv[codexCall.argv.indexOf('--sandbox') + 1], 'workspace-write');
    assert.ok(geminiCall.argv.includes('--sandbox'));
    assert.equal(geminiCall.env.GEMINI_SANDBOX, 'true');
  });
});

test('ambient API keys never reach the provider CLI', async () => {
  await withTempDir(async (dir) => {
    const secrets = {
      OPENAI_API_KEY: 'sk-test', CODEX_API_KEY: 'k', GEMINI_API_KEY: 'g', GOOGLE_API_KEY: 'g',
      GH_TOKEN: 't', GITHUB_TOKEN: 't', COPILOT_GITHUB_TOKEN: 't', COPILOT_ALLOW_ALL: 'true', OPENCODE_PERMISSION: '{"*":"allow"}',
    };
    for (const provider of ['codex', 'gemini', 'copilot', 'opencode']) {
      const res = await runProvider(dir, provider, ['--read-only'], secrets);
      assert.equal(res.code, EXIT.SUCCESS, `${provider}: ${res.stdout}${res.stderr}`);
    }
    // Each provider loses its own credentials and bypass switches; the Gemini
    // and Anthropic keys are removed for every provider.
    const own = {
      codex: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
      gemini: ['GOOGLE_API_KEY'],
      copilot: ['GH_TOKEN', 'GITHUB_TOKEN', 'COPILOT_GITHUB_TOKEN', 'COPILOT_ALLOW_ALL'],
      opencode: ['OPENAI_API_KEY', 'GH_TOKEN', 'GITHUB_TOKEN', 'OPENCODE_PERMISSION'],
    };
    const calls = readLog(dir);
    assert.equal(calls.length, 4);
    for (const call of calls) {
      for (const key of own[call.provider]) assert.ok(!call.env[key], `${call.provider} received ${key}`);
      assert.ok(!call.env.GEMINI_API_KEY, `${call.provider} received GEMINI_API_KEY`);
    }
  });
});

test('AGY-only options are refused for other providers rather than dropped', async () => {
  await withTempDir(async (dir) => {
    const sync = await runProvider(dir, 'codex', ['--sync-claude-permissions', 'deny-ask']);
    assert.equal(sync.code, EXIT.USAGE_ERROR, sync.stdout);
    const client = await runProvider(dir, 'codex', ['--enforce', 'client']);
    assert.equal(client.code, EXIT.USAGE_ERROR, client.stdout);
    const acp = await runProvider(dir, 'gemini', ['--transport', 'acp']);
    assert.equal(acp.code, EXIT.USAGE_ERROR, acp.stdout);
    const agent = await runProvider(dir, 'copilot', ['--agent', 'reviewer']);
    assert.equal(agent.code, EXIT.USAGE_ERROR, agent.stdout);
    assert.equal(readLog(dir).length, 0);
  });
});

test('--resume-last only resumes sessions of the same provider', async () => {
  await withTempDir(async (dir) => {
    const first = await runProvider(dir, 'codex', ['--read-only']);
    assert.equal(first.code, EXIT.SUCCESS, first.stdout);
    const other = await runProvider(dir, 'gemini', ['--read-only', '--resume-last']);
    assert.equal(other.code, EXIT.USAGE_ERROR, other.stdout + other.stderr);
    assert.match(other.json.error, /No previous conversation/);
    const again = await runProvider(dir, 'codex', ['--read-only', '--resume-last']);
    assert.equal(again.code, EXIT.SUCCESS, again.stdout + again.stderr);
    const calls = readLog(dir);
    assert.deepEqual(calls.map((c) => c.provider), ['codex', 'codex']);
    assert.deepEqual(calls[1].argv.slice(-3), ['--', first.json.conversation_id, '-']);
  });
});

test('--resume-last refuses a journaled conversation id that would read as a flag', async () => {
  await withTempDir(async (dir) => {
    const first = await runProvider(dir, 'codex', ['--read-only']);
    assert.equal(first.code, EXIT.SUCCESS, first.stdout);
    const runsFile = path.join(dir, 'cache', 'runs.jsonl');
    const entries = fs.readFileSync(runsFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    entries[entries.length - 1].conversation_id = '--dangerously-bypass-approvals-and-sandbox';
    fs.writeFileSync(runsFile, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`);
    const res = await runProvider(dir, 'codex', ['--read-only', '--resume-last']);
    assert.equal(res.code, EXIT.USAGE_ERROR, res.stdout + res.stderr);
    assert.match(res.json.error, /not a valid conversation id/);
    assert.doesNotMatch(res.json.error, /dangerously/);
    assert.equal(readLog(dir).length, 1, 'the CLI was not started again');
  });
});

test('project settings cannot choose the provider', async () => {
  await withTempDir(async (dir) => {
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({
      pluginConfigs: { 'agy@claude-agy': { options: { default_provider: 'codex' } } },
    }));
    const promptPath = writePromptFile(dir, 'Reply with exactly: OK');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--read-only'],
      { env: providerEnv(dir), cwd: dir },
    );
    assert.equal(res.code, EXIT.SUCCESS, res.stdout + res.stderr);
    assert.equal(res.json.provider, 'agy');
    assert.equal(readLog(dir).length, 0);
  });
});

test('CLAUDE_PLUGIN_OPTION_DEFAULT_PROVIDER selects the provider when --provider is absent', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Reply with exactly: OK');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--read-only'],
      { env: providerEnv(dir, { CLAUDE_PLUGIN_OPTION_DEFAULT_PROVIDER: 'gemini' }), cwd: dir },
    );
    assert.equal(res.code, EXIT.SUCCESS, res.stdout + res.stderr);
    assert.equal(res.json.provider, 'gemini');
  });
});

test('doctor --provider checks the CLI without running a turn', async () => {
  await withTempDir(async (dir) => {
    for (const provider of Object.keys(BIN_VARS)) {
      const res = await runWrapperAsync(['doctor', '--provider', provider], { env: providerEnv(dir, { FAKE_PROVIDER_HELP_OMIT: provider === 'copilot' ? '--sandbox' : '' }), cwd: dir });
      assert.equal(res.code, EXIT.SUCCESS, res.stdout + res.stderr);
      assert.equal(res.json.provider, provider);
      assert.ok(res.json.version, `${provider} version`);
      assert.equal(res.json.modes['read-only'].usable, true);
    }
    const copilot = await runWrapperAsync(['doctor', '--provider', 'copilot'], { env: providerEnv(dir, { FAKE_PROVIDER_HELP_OMIT: '--sandbox' }), cwd: dir });
    assert.equal(copilot.json.modes['workspace-write'].usable, false);
    assert.deepEqual(copilot.json.modes['workspace-write'].missing_flags, ['--sandbox']);
    assert.equal(readLog(dir).length, 0);
  });
});

test('models --provider lists models where the CLI can and refuses where it cannot', async () => {
  await withTempDir(async (dir) => {
    const codex = await runWrapperAsync(['models', '--provider', 'codex'], { env: providerEnv(dir), cwd: dir });
    assert.equal(codex.code, EXIT.SUCCESS, codex.stdout + codex.stderr);
    assert.deepEqual(codex.json.models.map((m) => m.slug), ['gpt-5.4', 'gpt-5.4-mini']);
    const opencode = await runWrapperAsync(['models', '--provider', 'opencode'], { env: providerEnv(dir), cwd: dir });
    assert.ok(opencode.json.models.some((m) => m.slug === 'opencode/big-pickle'));
    const gemini = await runWrapperAsync(['models', '--provider', 'gemini'], { env: providerEnv(dir), cwd: dir });
    assert.equal(gemini.code, EXIT.USAGE_ERROR);
  });
});

test('models --provider codex says the catalog is not checked against the signed-in account', async () => {
  await withTempDir(async (dir) => {
    const codex = await runWrapperAsync(['models', '--provider', 'codex'], { env: providerEnv(dir), cwd: dir });
    assert.equal(codex.code, EXIT.SUCCESS, codex.stdout + codex.stderr);
    assert.deepEqual(codex.json.catalog, { source: 'codex debug models', account_checked: false });
    assert.ok(codex.json.warnings.some((w) => /not checked against the models the signed-in account/.test(w)));
    assert.ok(codex.json.warnings.some((w) => /model_not_in_accessible_catalog/.test(w)));
    assert.ok(!codex.json.models.some((m) => m.slug === 'codex-auto-review'), 'hidden catalog entries are not listed');
  });
});

test('a provider CLI the dynamic loader cannot start is reported with the dropped variables', async () => {
  await withTempDir(async (dir) => {
    const env = { FAKE_PROVIDER_LOADER_ERROR: '1', LD_LIBRARY_PATH: path.join(dir, 'lib') };
    const checks = [
      await runProvider(dir, 'codex', ['--read-only'], env),
      await runWrapperAsync(['doctor', '--provider', 'codex'], { env: providerEnv(dir, env), cwd: dir }),
      await runWrapperAsync(['models', '--provider', 'codex'], { env: providerEnv(dir, env), cwd: dir }),
    ];
    for (const res of checks) {
      assert.equal(res.code, EXIT.AGY_MISSING, res.stdout + res.stderr);
      assert.equal(res.json.status, 'AGY_MISSING');
      assert.match(res.json.error, /dynamic loader did not find one of its shared libraries \(codex: error while loading shared libraries: libfake\.so\.3/);
      assert.match(res.json.error, /LD_\*, DYLD_\*/);
      assert.match(res.json.error, /must start without LD_LIBRARY_PATH/);
      assert.match(res.json.error, /Hint: Fix the CLI's installation/);
    }
    assert.equal(readLog(dir).length, 0, 'no turn started');
  });
});

test('a cancel file stops a provider run', async () => {
  await withTempDir(async (dir) => {
    const cancel = path.join(dir, 'cancel.flag');
    fs.writeFileSync(cancel, '');
    const res = await runProvider(dir, 'codex', ['--read-only', '--cancel-file', cancel], { FAKE_PROVIDER_SCENARIO: 'hang' });
    assert.equal(res.code, EXIT.CANCELED, res.stdout + res.stderr);
  });
});

test('the default provider stays agy', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Reply with exactly: OK');
    const res = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], { env: baseEnv(providerEnv(dir)), cwd: dir });
    assert.equal(res.code, EXIT.SUCCESS, res.stdout + res.stderr);
    assert.equal(res.json.provider, 'agy');
    assert.ok(res.json.provenance.agy_version !== undefined);
  });
});
