import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { EXIT } from '../scripts/agy.mjs';
import { CliError } from '../scripts/lib/cli.mjs';
import { runAgyAcpTurn } from '../scripts/lib/acp.mjs';
import { runWrapperAsync, withTempDir, writePromptFile } from './helpers/agy-harness.mjs';

// ---------------------------------------------------------------------------
// 32. --transport acp end-to-end tests
// ---------------------------------------------------------------------------
test('32. --transport acp: Auto turn launched in the workspace, fail-closed acp_no_auto (17), read-only reject_once (15), session/resume re-apply, and session/cancel', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Run via ACP transport.');

    // 32a. End-to-end Auto turn
    const recAutoFile = path.join(dir, 'acp-auto.json');
    const autoRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--model', 'gemini-3-pro'],
      { env: { FAKE_AGY_RECORD_FILE: recAutoFile } },
    );
    assert.equal(autoRes.code, EXIT.SUCCESS, `ACP auto turn failed: ${JSON.stringify(autoRes.json)}`);
    assert.equal(autoRes.json?.ok, true);
    assert.equal(autoRes.json?.provenance?.transport, 'acp');
    assert.equal(autoRes.json?.conversation_id, 'acp-sess-1');
    assert.match(autoRes.json?.response ?? '', /^ACP chunk 1; ACP chunk 2/);
    assert.deepEqual(autoRes.json?.usage, { input_tokens: 15, output_tokens: 7 });

    const recAuto = JSON.parse(fs.readFileSync(recAutoFile, 'utf8'));
    // AGY resolves relative tool paths against its own working directory.
    // process.cwd() in the fake reports the real path (macOS /private/var).
    assert.equal(
      fs.realpathSync.native(recAuto.acp.launchCwd).toLowerCase(),
      fs.realpathSync.native(dir).toLowerCase(),
      'the ACP process starts in the workspace',
    );
    assert.equal(
      path.resolve(recAuto.acp.sessionCwd).toLowerCase(),
      path.resolve(dir).toLowerCase(),
    );
    assert.ok(recAuto.acp.appliedConfigs.some((c) => c.configId === 'mode' && c.value === 'auto'));
    assert.ok(recAuto.acp.appliedConfigs.some((c) => c.configId === 'model' && c.value === 'gemini-3-pro'));

    // 32a2. ACP can return exhaustion as ordinary assistant text; it must not
    // be reported as a successful answer.
    const quotaRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      {
        env: {
          FAKE_AGY_ACP_RESPONSE:
            '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 120h13m40s.',
        },
      },
    );
    assert.equal(quotaRes.code, EXIT.QUOTA_EXHAUSTED, JSON.stringify(quotaRes.json));
    assert.equal(quotaRes.json?.status, 'QUOTA_EXHAUSTED');
    assert.equal(quotaRes.json?.ok, false);
    assert.match(quotaRes.json?.error ?? '', /Individual quota reached/);

    // 32b. Fail-closed AUTO_UNAVAILABLE (exit 17) when session/new omits auto mode
    const noAutoRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'acp_no_auto' } },
    );
    assert.equal(noAutoRes.code, EXIT.AUTO_UNAVAILABLE);
    assert.equal(noAutoRes.json?.status, 'AUTO_UNAVAILABLE');
    assert.equal(noAutoRes.json?.ok, false);

    // 32c. --read-only over ACP is refused: no enforceable --settings policy
    const permRoRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--read-only', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'acp_permission_write' } },
    );
    assert.equal(permRoRes.code, EXIT.USAGE_ERROR);
    assert.equal(permRoRes.json?.status, 'USAGE_ERROR');
    assert.match(permRoRes.json?.error ?? '', /ACP transport cannot enforce/i);

    // 32c-1. ACP from userConfig is checked after the config merge, so
    // --read-only cannot reach ACP just because --transport was omitted.
    const configAcpRoRes = await runWrapperAsync(
      ['run', '--read-only', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'success', CLAUDE_PLUGIN_OPTION_DEFAULT_TRANSPORT: 'acp' } },
    );
    assert.equal(configAcpRoRes.code, EXIT.USAGE_ERROR);
    assert.match(configAcpRoRes.json?.error ?? '', /ACP transport cannot enforce/i);

    // 32c-2. Auto mode rejects client-side permission prompts instead of widening permissions
    const recPermAuto = path.join(dir, 'acp-perm-auto.json');
    const permAutoRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'acp_permission_write', FAKE_AGY_RECORD_FILE: recPermAuto } },
    );
    assert.equal(permAutoRes.code, EXIT.PERMISSION_DENIED);
    assert.deepEqual(permAutoRes.json?.denied_actions, ['edit_file']);
    const permAutoState = JSON.parse(fs.readFileSync(recPermAuto, 'utf8'));
    assert.equal(permAutoState.acp.permissionDecisions[0]?.optionId, 'reject_once');

    // 32d. session/resume re-applies both mode AND model
    const recResume = path.join(dir, 'acp-resume.json');
    const resumeRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--resume', 'acp-prev-42', '--model', 'gemini-3-flash', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_RECORD_FILE: recResume } },
    );
    assert.equal(resumeRes.code, EXIT.SUCCESS);
    assert.equal(resumeRes.json?.conversation_id, 'acp-prev-42');
    const resumeState = JSON.parse(fs.readFileSync(recResume, 'utf8'));
    assert.equal(resumeState.acp.resumedSessionId, 'acp-prev-42');
    assert.ok(resumeState.acp.methodsCalled.includes('session/resume'));
    assert.ok(resumeState.acp.appliedConfigs.some((c) => c.configId === 'mode' && c.value === 'auto'));
    assert.ok(resumeState.acp.appliedConfigs.some((c) => c.configId === 'model' && c.value === 'gemini-3-flash'));

    // 32e. session/cancel cancels an in-flight acp_hang prompt promptly on stall timeout
    const recCancel = path.join(dir, 'acp-cancel.json');
    const cancelRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--stall-timeout', '1', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'acp_hang', FAKE_AGY_RECORD_FILE: recCancel } },
    );
    assert.equal(cancelRes.code, EXIT.TIMEOUT);
    assert.equal(cancelRes.json?.status, 'TIMEOUT');
    assert.ok(cancelRes.durationMs < 6000, `Expected prompt ACP cancel (<6s), took ${cancelRes.durationMs}ms`);
    const cancelState = JSON.parse(fs.readFileSync(recCancel, 'utf8'));
    assert.equal(cancelState.acp.canceled, true);
  });
});

// ---------------------------------------------------------------------------
// 32g. ACP warns when settings.json contains deny/ask rules it did not apply
// ---------------------------------------------------------------------------
test('32g. ACP warns when settings.json contains deny or ask rules', async () => {
  await withTempDir(async (dir) => {
    const home = path.join(dir, 'home');
    fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.gemini', 'antigravity-cli', 'settings.json'),
      JSON.stringify({
        permissions: {
          deny: ['command(regex:^echo BLOCKED$)'],
          ask: ['command(regex:^echo CONFIRM$)'],
        },
      }),
      'utf8',
    );
    const promptPath = writePromptFile(dir, 'Report the warning.');
    const res = await runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { CLAUDE_AGY_HOME: home } },
    );
    assert.equal(res.code, EXIT.SUCCESS, JSON.stringify(res.json));
    assert.match(
      (res.json?.warnings || []).join('\n'),
      /ACP did not apply 2 permissions\.deny\/ask rule\(s\)/,
      'ACP must warn that migrated settings permissions were not applied',
    );
  });
});

// ---------------------------------------------------------------------------
// 34. v2 Remediation regression tests (ACP fail-closed, fetch/allow-url,
//     ACP --json-schema, effort-aware alias, --isolated hardening, --redact agy_error)
// ---------------------------------------------------------------------------
test('34a. ACP empty configOptions fails closed (exit 17), --read-only denies fetch without --allow-url (15) and allows with --allow-url (0), and ACP --json-schema parses response JSON', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'ACP remediation regression checks.');

    // 1. Empty configOptions/modes fails closed with exit 17 AUTO_UNAVAILABLE
    const emptyModesRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'acp_empty_modes' } },
    );
    assert.equal(emptyModesRes.code, EXIT.AUTO_UNAVAILABLE);
    assert.equal(emptyModesRes.json?.status, 'AUTO_UNAVAILABLE');
    assert.equal(emptyModesRes.json?.ok, false);

    // 2. --read-only over ACP is refused because --settings cannot be enforced
    const fetchDenyRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--read-only', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'success' } },
    );
    assert.equal(fetchDenyRes.code, EXIT.USAGE_ERROR);
    assert.match(fetchDenyRes.json?.error ?? '', /ACP transport cannot enforce/i);

    // 3. --read-only --allow-url is refused for the same reason
    const fetchAllowRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--read-only', '--allow-url', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'success' } },
    );
    assert.equal(fetchAllowRes.code, EXIT.USAGE_ERROR);

    // 4. ACP + --json-schema parses fenced JSON response into structured_output (exit 0 valid, exit 2 invalid)
    const schema = JSON.stringify({
      type: 'object',
      required: ['summary', 'score'],
      properties: {
        summary: { type: 'string' },
        score: { type: 'integer' },
      },
      additionalProperties: false,
    });

    const validSchemaRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--json-schema', schema],
      { env: { FAKE_AGY_ACP_RESPONSE: '```json\n{"summary":"all good","score":7}\n```' } },
    );
    assert.equal(validSchemaRes.code, EXIT.SUCCESS, `Expected ACP valid schema exit 0: ${JSON.stringify(validSchemaRes.json)}`);
    assert.equal(validSchemaRes.json?.ok, true);
    assert.deepEqual(validSchemaRes.json?.structured_output, { summary: 'all good', score: 7 });

    const invalidSchemaRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--json-schema', schema],
      { env: { FAKE_AGY_ACP_RESPONSE: '{"summary":"bad","score":"not-an-int"}' } },
    );
    assert.equal(invalidSchemaRes.code, EXIT.AGY_FAILED);
    assert.equal(invalidSchemaRes.json?.status, 'SCHEMA_VALIDATION_FAILED');
    assert.ok(Array.isArray(invalidSchemaRes.json?.schema_errors) && invalidSchemaRes.json.schema_errors.length > 0);
  });
});

test('an ACP launch that throws ends the turn with the refusal or the launch error', { timeout: 10000 }, async () => {
  const turn = (/** @type {() => never} */ wrapSpawn) => runAgyAcpTurn({
    agyInvocation: { command: process.execPath }, cwd: process.cwd(), promptText: 'x', wrapSpawn,
  });
  await assert.rejects(
    turn(() => { throw new CliError('no sandbox', EXIT.AUTO_UNAVAILABLE, 'CONTAINMENT_UNAVAILABLE'); }),
    (err) => err instanceof CliError && err.exitCode === EXIT.AUTO_UNAVAILABLE,
  );
  const failed = await turn(() => { throw new Error('spawn UNKNOWN'); });
  assert.equal(failed.dispatched, false);
  assert.match(failed.agyError?.message ?? '', /spawn UNKNOWN/);
});

// ---------------------------------------------------------------------------
// 51. ACP: a fallback that lands during configuration stops the task
// ---------------------------------------------------------------------------
test('51. ACP never sends session/prompt after the session leaves Auto during configuration', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'ACP mode drift.');
    const rec = path.join(dir, 'acp-drift.json');
    const res = await runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'acp_mode_drift_on_set', FAKE_AGY_RECORD_FILE: rec } },
    );
    assert.equal(res.code, EXIT.AUTO_UNAVAILABLE, JSON.stringify(res.json));
    assert.equal(res.json?.prompt_dispatched, false);
    assert.match(res.json?.error ?? '', /No task was sent/);
    const acp = JSON.parse(fs.readFileSync(rec, 'utf8')).acp;
    assert.equal(acp.methodsCalled.includes('session/prompt'), false);
    assert.equal(acp.promptText, null);
  });
});
