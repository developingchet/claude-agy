import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  AUTO_UNAVAILABLE_PATTERNS,
  EXIT,
  classifyOutcome,
  evaluateAutoSupport,
  isWsl,
  parseSemver,
  redactAuthUrl,
} from '../scripts/agy.mjs';
import { resolveModelAlias } from '../scripts/lib/models.mjs';
import {
  readSpawnLog,
  runWrapperAsync,
  withTempDir,
  writePromptFile,
} from './helpers/agy-harness.mjs';

// ---------------------------------------------------------------------------
// 3. Unsupported Auto preflight (exit 17, AUTO_UNAVAILABLE)
// ---------------------------------------------------------------------------
test('3. Unsupported Auto OS/CLI combinations fail preflight with exit 17', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Run in auto mode.');
    const cases = [
      {
        name: 'Windows 10 (build 19045)',
        env: { AGY_TEST_PLATFORM: 'win32', AGY_TEST_OS_RELEASE: '10.0.19045', FAKE_AGY_VERSION: '1.5.16' },
      },
      {
        name: 'Windows 11 23H2 (build 22631)',
        env: { AGY_TEST_PLATFORM: 'win32', AGY_TEST_OS_RELEASE: '10.0.22631', FAKE_AGY_VERSION: '1.5.16' },
      },
      {
        name: 'Windows 11 24H2 + old agy 1.3.9',
        env: { AGY_TEST_PLATFORM: 'win32', AGY_TEST_OS_RELEASE: '10.0.26100', FAKE_AGY_VERSION: '1.3.9' },
      },
      {
        name: 'Linux + old agy 1.3.4',
        env: { AGY_TEST_PLATFORM: 'linux', AGY_TEST_OS_RELEASE: '6.8.0', FAKE_AGY_VERSION: '1.3.4' },
      },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const marker = path.join(dir, `preflight-marker-${i}.log`);
      const res = await runWrapperAsync(
        ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
        { env: { ...cases[i].env, FAKE_AGY_SPAWN_MARKER: marker } },
      );
      assert.equal(res.code, EXIT.AUTO_UNAVAILABLE, `Expected exit 17 for ${cases[i].name}`);
      assert.equal(res.json?.status, 'AUTO_UNAVAILABLE');
      assert.equal(res.json?.ok, false);

      const spawns = readSpawnLog(marker);
      assert.equal(spawns.length, 1, `Only --version should run for ${cases[i].name}`);
      assert.deepEqual(spawns[0].argv, ['--version']);
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Unsupported Auto runtime stderr fallback kill-switch (exit 17)
// ---------------------------------------------------------------------------
test('4. Runtime stderr fallback warning before step_update kills child promptly and exits 17 without retry', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Trigger auto fallback.');
    const marker = path.join(dir, 'fallback-marker.log');

    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      {
        env: {
          FAKE_AGY_SCENARIO: 'auto_fallback_before_step',
          FAKE_AGY_SPAWN_MARKER: marker,
        },
      },
    );

    assert.equal(res.code, EXIT.AUTO_UNAVAILABLE);
    assert.equal(res.json?.status, 'AUTO_UNAVAILABLE');
    assert.equal(res.json?.ok, false);
    assert.ok(res.durationMs < 8000, `Expected prompt kill (<8s), took ${res.durationMs}ms`);

    const spawns = readSpawnLog(marker);
    assert.equal(spawns.length, 3, 'Should run --version, the /config Auto probe, and one stream-json attempt (no retries)');
    assert.deepEqual(spawns[0].argv, ['--version']);
    assert.ok(spawns[1].argv.includes('/config'));
    const runSpawn = spawns[2];
    assert.ok(runSpawn.argv.includes('--mode') && runSpawn.argv.includes('auto'));
    assert.ok(!runSpawn.argv.includes('--dangerously-skip-permissions'));
    assert.ok(!runSpawn.argv.includes('--yolo'));
  });
});

// ---------------------------------------------------------------------------
// 5. Post-step stderr false-positive guard (exit 0)
// ---------------------------------------------------------------------------
test('5. Stderr fallback substring emitted after step_update does not trigger false-positive abort', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Read documentation.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'post_step_stderr_false_positive' } },
    );

    assert.equal(res.code, EXIT.SUCCESS);
    assert.equal(res.json?.ok, true);
    assert.equal(res.json?.status, 'SUCCESS');
    assert.match(res.json?.response ?? '', /Completed after step_update/);
  });
});

// ---------------------------------------------------------------------------
// 5b. Documented nested stream-json envelope ({ event, <event>: payload })
// ---------------------------------------------------------------------------
test('5b. Nested stream-json envelope parses init, step_update and result payloads', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Use the documented envelope.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'nested_envelope' } },
    );

    assert.equal(res.code, EXIT.SUCCESS, res.stdout);
    assert.equal(res.json?.status, 'SUCCESS');
    assert.equal(res.json?.conversation_id, 'conv-nested-1');
    assert.equal(res.json?.model, 'gemini-3-pro');
    assert.equal(res.json?.response, 'Nested envelope works.');
    assert.equal(res.json?.usage?.output_tokens, 7);
  });
});

// ---------------------------------------------------------------------------
// 6. Permission denials: exit 15 when the run did not complete, a warning when it did
// ---------------------------------------------------------------------------
test('6a. A run that completes after a refused action succeeds with a warning and keeps denied_actions', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Run blocked action.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'permission_denied_actions' } },
    );

    assert.equal(res.code, EXIT.SUCCESS, res.stdout);
    assert.equal(res.json?.ok, true);
    assert.equal(res.json?.status, 'SUCCESS');
    assert.deepEqual(res.json?.denied_actions, ['run_command']);
    assert.equal(res.json?.response, 'Partial explanation before command was denied.');
    assert.ok(
      (res.json?.warnings ?? []).some((w) => /refused 1 action \(see denied_actions\); the run continued past the refusal and completed/.test(w)),
      `Expected the completed-run denial warning, got: ${JSON.stringify(res.json?.warnings)}`,
    );

    const readOnlyCompleted = classifyOutcome({
      readOnly: true,
      result: { status: 'SUCCESS', response: 'Read-only review.', denied_actions: ['run_command', 'write_file'] },
      stderr: '',
      childExitCode: 0,
    });
    assert.equal(readOnlyCompleted.status, 'SUCCESS');
    assert.equal(readOnlyCompleted.exitCode, EXIT.SUCCESS);
    assert.equal(readOnlyCompleted.error, null);
    assert.match(readOnlyCompleted.warning, /refused 2 actions/);
  });
});

test('6a2. A refusal still fails the run when the run did not complete', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Run blocked action.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'permission_denied_stopped' } },
    );
    assert.equal(res.code, EXIT.PERMISSION_DENIED, res.stdout);
    assert.equal(res.json?.ok, false);
    assert.equal(res.json?.status, 'PERMISSION_DENIED');
    assert.deepEqual(res.json?.denied_actions, ['run_command']);
    assert.equal(res.json?.response, 'Stopped when the command was denied.');
  });

  const denied = ['write_file'];
  const incomplete = [
    ['ERROR result', { result: { status: 'ERROR', response: 'Partial.', denied_actions: denied }, childExitCode: 0 }],
    ['non-zero exit without salvage', { result: { status: 'SUCCESS', response: 'Partial.', denied_actions: denied }, childExitCode: 1 }],
    ['no output', { result: { status: 'SUCCESS', response: '  ', denied_actions: denied }, childExitCode: 0 }],
    ['no result', { result: null, stderr: 'auto-denied: blocked by permissions.allow policy', childExitCode: 0 }],
    ['structured output failing --json-schema', {
      result: { status: 'SUCCESS', structured_output: { ok: 'yes' }, denied_actions: denied },
      childExitCode: 0,
      parsedSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
    }],
  ];
  for (const [label, ctx] of incomplete) {
    const outcome = classifyOutcome({ stderr: '', ...ctx });
    assert.equal(outcome.status, 'PERMISSION_DENIED', label);
    assert.equal(outcome.exitCode, EXIT.PERMISSION_DENIED, label);
    assert.equal(outcome.warning, undefined, label);
  }

  const readOnlyDenial = classifyOutcome({
    readOnly: true,
    result: { status: 'ERROR', response: 'Read-only attempt.', denied_actions: ['write_file'] },
    stderr: '',
    childExitCode: 0,
  });
  assert.equal(readOnlyDenial.status, 'PERMISSION_DENIED');
  assert.match(readOnlyDenial.error, /Narrow the request/);
  assert.match(readOnlyDenial.error, /Do not drop --read-only/);
});

test('6b. Soft-denied empty response on exit 0 yields exit 15 and does not write --output-file', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Run auto-denied tool.');
    const outputFile = path.join(dir, 'out', 'envelope.json');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--output-file', outputFile],
      { env: { FAKE_AGY_SCENARIO: 'permission_soft_denied_empty' } },
    );

    assert.equal(res.code, EXIT.PERMISSION_DENIED);
    assert.equal(res.json?.ok, false);
    assert.equal(res.json?.status, 'PERMISSION_DENIED');
    assert.equal(res.json?.response, null);
    assert.equal(fs.existsSync(outputFile), false, 'Must not write 0-byte or empty --output-file on empty soft-denial');
  });
});

// ---------------------------------------------------------------------------
// 6c. A headless denial notice in a run that completed is a warning
// ---------------------------------------------------------------------------
test('6c. A soft-denied action in a completed run keeps the response and reports a warning', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Read what you can.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'soft_denied_success' } },
    );
    assert.equal(res.code, EXIT.SUCCESS, res.stdout);
    assert.equal(res.json?.status, 'SUCCESS');
    assert.equal(res.json?.response, 'Completed the readable part.');
    assert.ok(
      (res.json?.warnings ?? []).some((w) => /AGY reported a refused action; the run continued past the refusal and completed/.test(w)),
      `Expected the completed-run denial warning, got: ${JSON.stringify(res.json?.warnings)}`,
    );
  });
});

// ---------------------------------------------------------------------------
// 7. CLI_FLAG_ERROR precedence (exit 16)
// ---------------------------------------------------------------------------
test('7. Usage of agy stderr with --dangerously-skip-permissions/--print-timeout classifies strictly as exit 16', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Test CLI flag error precedence.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'cli_flag_error' } },
    );

    assert.equal(res.code, EXIT.CLI_FLAG_ERROR);
    assert.equal(res.json?.status, 'CLI_FLAG_ERROR');
    assert.equal(res.json?.exit_code, 16);
  });
});

// ---------------------------------------------------------------------------
// 8. JSON & stream-json parsing + error taxonomy
// ---------------------------------------------------------------------------
test('8a. Chunked multi-byte UTF-8 NDJSON stream parses response, structured_output, and usage', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Return unicode JSON.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'chunked_utf8_stream' } },
    );

    assert.equal(res.code, EXIT.SUCCESS);
    assert.equal(res.json?.ok, true);
    assert.equal(res.json?.status, 'SUCCESS');
    assert.equal(res.json?.conversation_id, 'conv-utf8-1');
    assert.equal(res.json?.response, 'Done: 🚀 日本語 café — ∑');
    assert.deepEqual(res.json?.structured_output, { ok: true, greeting: 'こんにちは 🚀', count: 42 });
    assert.deepEqual(res.json?.usage, { input_tokens: 123, output_tokens: 45, total_tokens: 168 });
  });
});

test('8b. AGY_ERROR taxonomy (quota, auth, model), host sandbox denial, and empty response', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Test error mapping.');
    const cases = [
      { scenario: 'agy_error_quota', code: EXIT.QUOTA_EXHAUSTED, status: 'QUOTA_EXHAUSTED', agyReason: 'RESOURCE_EXHAUSTED' },
      { scenario: 'agy_error_auth', code: EXIT.AUTH_REQUIRED, status: 'AUTH_REQUIRED', agyReason: 'UNAUTHENTICATED' },
      { scenario: 'agy_error_model', code: EXIT.MODEL_UNAVAILABLE, status: 'MODEL_UNAVAILABLE', agyReason: 'MODEL_NOT_FOUND' },
      { scenario: 'invalid_model_selection', code: EXIT.MODEL_UNAVAILABLE, status: 'MODEL_UNAVAILABLE' },
      { scenario: 'host_sandbox_denied', code: EXIT.AGY_FAILED, status: 'AGY_FAILED', errMatch: /HOST_SANDBOX_DENIED/ },
      { scenario: 'empty_response', code: EXIT.EMPTY_RESPONSE, status: 'EMPTY_RESPONSE' },
    ];

    for (const tc of cases) {
      const res = await runWrapperAsync(
        ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
        { env: { FAKE_AGY_SCENARIO: tc.scenario } },
      );
      assert.equal(res.code, tc.code, `Unexpected exit code for ${tc.scenario}`);
      assert.equal(res.json?.status, tc.status, `Unexpected status for ${tc.scenario}`);
      if (tc.agyReason) {
        assert.equal(res.json?.agy_error?.reason, tc.agyReason);
      }
      if (tc.errMatch) {
        assert.match(res.json?.error ?? '', tc.errMatch);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 9. Timeouts & partial output (exit 12)
// ---------------------------------------------------------------------------
test('9a. print_timeout with exit 3 yields exit 12 and preserves conversation_id and partial response', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Do a long task.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--timeout', '30'],
      { env: { FAKE_AGY_SCENARIO: 'print_timeout' } },
    );

    assert.equal(res.code, EXIT.TIMEOUT);
    assert.equal(res.json?.status, 'TIMEOUT');
    assert.equal(res.json?.conversation_id, 'conv-timeout-123');
    assert.equal(res.json?.response, 'Partial progress before timeout.');
    assert.equal(res.json?.finished_reason, 'print_timeout');
  });
});

test('9b. Stall watchdog (--stall-timeout 1) kills hung child and exits 12 preserving conversation_id', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Hang silently after init.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--stall-timeout', '1'],
      { env: { FAKE_AGY_SCENARIO: 'stall_hang' } },
    );

    assert.equal(res.code, EXIT.TIMEOUT);
    assert.equal(res.json?.status, 'TIMEOUT');
    assert.equal(res.json?.conversation_id, 'conv-stall-456');
    assert.ok(res.durationMs < 8000, `Stall watchdog took too long: ${res.durationMs}ms`);
  });
});

test('16c. Non-object NDJSON lines, missing trailing newline, structured-only output, and whitespace-only response', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Stream edge cases.');

    const r1 = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], {
      env: { FAKE_AGY_SCENARIO: 'non_object_and_no_trailing_nl' },
    });
    assert.equal(r1.code, EXIT.SUCCESS, `r1 failed: ${JSON.stringify(r1.json)} stderr=${r1.stderr}`);
    assert.equal(r1.json?.ok, true);
    assert.equal(r1.json?.response, 'Parsed final line without trailing newline.');

    const r2 = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], {
      env: { FAKE_AGY_SCENARIO: 'structured_only_empty_response' },
    });
    assert.equal(r2.code, EXIT.SUCCESS);
    assert.equal(r2.json?.ok, true);
    assert.equal(r2.json?.response, null);
    assert.deepEqual(r2.json?.structured_output, { answer: 42, ok: true });

    const r3 = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], {
      env: { FAKE_AGY_SCENARIO: 'whitespace_only_response' },
    });
    assert.equal(r3.code, EXIT.EMPTY_RESPONSE);
    assert.equal(r3.json?.status, 'EMPTY_RESPONSE');
    assert.equal(r3.json?.response, null);
  });
});

test('16d. CLI_FLAG_ERROR does not override a SUCCESS turn when tool stderr mentions unknown flag', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Run tool with noisy stderr.');
    const res = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], {
      env: { FAKE_AGY_SCENARIO: 'success_with_unknown_flag_stderr' },
    });
    assert.equal(res.code, EXIT.SUCCESS);
    assert.equal(res.json?.ok, true);
    assert.equal(res.json?.status, 'SUCCESS');
    assert.match(res.json?.response ?? '', /completed cleanly/i);
  });
});

test('16e. Post-SUCCESS exit hang is rescued by salvageTimer without stallTimer or softDenied overriding it', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Emit result then hang.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--stall-timeout', '1'],
      {
        env: {
          FAKE_AGY_SCENARIO: 'post_result_hang_salvage',
          AGY_TEST_SALVAGE_MS: '400',
        },
      },
    );
    assert.equal(res.code, EXIT.SUCCESS);
    assert.equal(res.json?.ok, true);
    assert.equal(res.json?.status, 'SUCCESS');
    assert.equal(res.json?.response, 'Completed before exit hang.');
    assert.ok(
      (res.json?.warnings ?? []).some((w) => /Salvaged SUCCESS result/i.test(w)),
      'Expected salvage warning in envelope.warnings',
    );
  });
});

test('16e2. A permission-denied result ends a hanging process without waiting for exit', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Emit denied result then hang.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--stall-timeout', '1'],
      {
        env: {
          FAKE_AGY_SCENARIO: 'post_result_hang_denied',
          AGY_TEST_SALVAGE_MS: '400',
        },
      },
    );
    // The SUCCESS result arrived before the hang, so the run completed.
    assert.equal(res.code, EXIT.SUCCESS, res.stdout);
    assert.equal(res.json?.status, 'SUCCESS');
    assert.equal(res.json?.response, 'Partial explanation before the command was denied.');
    assert.deepEqual(res.json?.denied_actions, ['run_command']);
    assert.ok(
      (res.json?.warnings ?? []).some((w) => /permission-denied result left the process running/i.test(w)),
      `Expected the denied-result exit warning, got: ${JSON.stringify(res.json?.warnings)}`,
    );
    assert.ok(
      (res.json?.warnings ?? []).some((w) => /the run continued past the refusal and completed/.test(w)),
      `Expected the completed-run denial warning, got: ${JSON.stringify(res.json?.warnings)}`,
    );
  });
});

test('16f. init event reporting mode: "default" triggers AUTO_UNAVAILABLE (exit 17) promptly', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Verify init mode enforcement.');
    const res = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], {
      env: { FAKE_AGY_SCENARIO: 'init_default_mode' },
    });
    assert.equal(res.code, EXIT.AUTO_UNAVAILABLE);
    assert.equal(res.json?.status, 'AUTO_UNAVAILABLE');
    assert.match(res.json?.error ?? '', /reported mode "default"/i);
    assert.ok(res.durationMs < 8000, `Expected prompt kill (<8s), took ${res.durationMs}ms`);
  });
});

test('16f2. Auto fallback before init never receives the task, even when a tool event follows', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Do not run this task.');
    const record = path.join(dir, 'fallback-record.json');
    const res = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], {
      env: { FAKE_AGY_SCENARIO: 'auto_fallback_then_tool', FAKE_AGY_RECORD_FILE: record },
    });
    assert.equal(res.code, EXIT.AUTO_UNAVAILABLE);
    assert.equal(res.json?.status, 'AUTO_UNAVAILABLE');
    assert.equal(res.json?.prompt_dispatched, false, 'the task must not be sent before Auto is confirmed');
    assert.deepEqual(res.json?.actions_before_kill, { prompt_dispatched: false, tool_events: 0 });
    assert.ok(res.durationMs < 8000, `Expected prompt kill (<8s), took ${res.durationMs}ms`);
    const recorded = JSON.parse(fs.readFileSync(record, 'utf8'));
    assert.equal(recorded.promptReceived, false);
    assert.equal(recorded.promptLength, 0);
  });
});

test('16f3. A fallback or mode change after the prompt still kills and reports prior tool events', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Run a task that changes mode mid-stream.');
    for (const scenario of ['auto_fallback_after_prompt', 'mode_change_after_prompt']) {
      const res = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], {
        env: { FAKE_AGY_SCENARIO: scenario },
      });
      assert.equal(res.code, EXIT.AUTO_UNAVAILABLE, `${scenario} must fail closed`);
      assert.equal(res.json?.status, 'AUTO_UNAVAILABLE');
      assert.equal(res.json?.prompt_dispatched, true, `${scenario} had already dispatched the task`);
      assert.deepEqual(res.json?.actions_before_kill, { prompt_dispatched: true, tool_events: 1 }, `${scenario} must report the tool event`);
      assert.ok(res.durationMs < 8000, `${scenario} took ${res.durationMs}ms`);
    }
  });
});

// ---------------------------------------------------------------------------
// 17. Cross-platform Linux, WSL, macOS, and Windows offline portability tests
// ---------------------------------------------------------------------------
test('17a. evaluateAutoSupport, parseSemver anchoring, and isWsl across linux, darwin, WSL, and win32', () => {
  // Anchored semver ignores 4-part strings like 1.2.3.4 or embedded numbers
  assert.equal(parseSemver('build 10.0.26100.1234'), null);
  assert.deepEqual(parseSemver('agy version 1.5.16'), { major: 1, minor: 5, patch: 16, raw: '1.5.16' });

  // Linux
  assert.equal(evaluateAutoSupport('1.3.4', { platform: 'linux', release: '6.8.0', env: {} }).supported, false);
  const linOk = evaluateAutoSupport('1.3.5', { platform: 'linux', release: '6.8.0', env: {} });
  assert.equal(linOk.supported, true);
  assert.equal(linOk.is_wsl, false);
  assert.match(linOk.note ?? '', /user namespaces/i);

  // macOS
  assert.equal(evaluateAutoSupport('1.3.4', { platform: 'darwin', release: '24.0.0', env: {} }).supported, false);
  assert.equal(evaluateAutoSupport('1.3.5', { platform: 'darwin', release: '24.0.0', env: {} }).supported, true);

  // WSL detection via WSL_DISTRO_NAME and via kernel release string
  assert.equal(isWsl({ platform: 'linux', release: '6.8.0', env: { WSL_DISTRO_NAME: 'Ubuntu' } }), true);
  assert.equal(isWsl({ platform: 'linux', release: '5.15.153.1-microsoft-standard-WSL2', env: {} }), true);
  assert.equal(isWsl({ platform: 'win32', release: '10.0.26100', env: { WSL_DISTRO_NAME: 'Ubuntu' } }), false);
  const wslOk = evaluateAutoSupport('1.5.16', {
    platform: 'linux',
    release: '5.15.153.1-microsoft-standard-WSL2',
    env: { WSL_DISTRO_NAME: 'Ubuntu' },
  });
  assert.equal(wslOk.supported, true);
  assert.equal(wslOk.is_wsl, true);
  assert.match(wslOk.note ?? '', /WSL2/i);

  // Windows build gating
  assert.equal(evaluateAutoSupport('1.5.16', { platform: 'win32', release: '10.0.19045', env: {} }).supported, false);
  assert.equal(evaluateAutoSupport('1.5.16', { platform: 'win32', release: '10.0.22631', env: {} }).supported, false);
  assert.equal(evaluateAutoSupport('1.4.4', { platform: 'win32', release: '10.0.26100', env: {} }).supported, true);

  // AGY_TEST_PLATFORM must NOT be honored when AGY_BIN is unset
  const realPlatformRes = evaluateAutoSupport('1.5.16', {
    env: { AGY_TEST_PLATFORM: 'bogus-os', AGY_TEST_OS_RELEASE: '0.0.0' },
  });
  assert.equal(realPlatformRes.platform, process.platform);
});

test('17b. POSIX HOST_SANDBOX_RE (permission denied, operation not permitted, EROFS) returns exit 2 HOST_SANDBOX_DENIED, not exit 15', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Test POSIX host sandbox errors.');
    const posixErrors = [
      'Error: open /home/user/.gemini/antigravity-cli/state.db: permission denied',
      'Error: mkdir /home/user/.gemini/antigravity-cli/cache: operation not permitted',
      'Error: open /home/user/.gemini/antigravity-cli/config.json: EROFS: read-only file system',
    ];
    for (const errLine of posixErrors) {
      const res = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], {
        env: {
          FAKE_AGY_SCENARIO: 'posix_host_sandbox_denied',
          FAKE_AGY_POSIX_SANDBOX_ERR: errLine,
        },
      });
      assert.equal(res.code, EXIT.AGY_FAILED, `Expected exit 2 (not 15) for: ${errLine}`);
      assert.equal(res.json?.status, 'AGY_FAILED');
      assert.match(res.json?.error ?? '', /HOST_SANDBOX_DENIED/);
    }
  });
});

// ---------------------------------------------------------------------------
// 20. External-kill / OOM exit 137 discriminator
// ---------------------------------------------------------------------------
test('20. Exit 137 classifies as EXTERNAL_KILL_OR_OOM (exit 2), not TIMEOUT', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Trigger OOM exit 137.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'exit_137_oom' } },
    );
    assert.equal(res.code, EXIT.AGY_FAILED);
    assert.equal(res.json?.ok, false);
    assert.equal(res.json?.status, 'EXTERNAL_KILL_OR_OOM');
    assert.notEqual(res.json?.status, 'TIMEOUT');
    assert.equal(res.json?.exit_code, EXIT.AGY_FAILED);
    assert.equal(res.json?.dispatched, true);
    assert.match(res.json?.error ?? '', /137|SIGKILL|out-of-memory/i);
  });
});

// ---------------------------------------------------------------------------
// 21. Live "Authentication required" instant fail-fast
// ---------------------------------------------------------------------------
test('21. Live "Authentication required" output kills hung child promptly (<5s) and exits 11 AUTH_REQUIRED with auth_url', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Trigger interactive auth hang.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'auth_prompt' } },
    );
    assert.equal(res.code, EXIT.AUTH_REQUIRED);
    assert.equal(res.json?.ok, false);
    assert.equal(res.json?.status, 'AUTH_REQUIRED');
    assert.equal(res.json?.exit_code, EXIT.AUTH_REQUIRED);
    assert.ok(res.durationMs < 5000, `Expected instant auth fail-fast (<5s), took ${res.durationMs}ms`);
    assert.equal(
      res.json?.auth_url,
      'https://accounts.google.com/o/oauth2/auth?fake=1',
      'Expected auth_url field in JSON envelope for AUTH_REQUIRED',
    );
    assert.match(res.json?.error ?? '', /https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?fake=1/);
  });
});

test('an answer or a tool error that quotes "Authentication required" does not end the run', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Review the login code.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'auth_text_in_events' } },
    );
    assert.equal(res.code, EXIT.SUCCESS, res.stdout + res.stderr);
    assert.equal(res.json.response, 'login.js answers "Authentication required" without a token.');
  });
});

// ---------------------------------------------------------------------------
// 22. antigravity-cli#848 salvage + local --json-schema post-response validation
// ---------------------------------------------------------------------------
test('22. antigravity-cli#848 structured_output salvage (exit 0 + warning) and local --json-schema validation', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Return structured output.');
    const schema = JSON.stringify({
      type: 'object',
      required: ['summary', 'items'],
      properties: {
        summary: { type: 'string' },
        items: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    });

    // 22a. ERROR result with valid structured_output is salvaged (exit 0 + warning)
    const salvageRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--json-schema', schema],
      { env: { FAKE_AGY_SCENARIO: 'error_848_salvage' } },
    );
    assert.equal(salvageRes.code, EXIT.SUCCESS);
    assert.equal(salvageRes.json?.ok, true);
    assert.equal(salvageRes.json?.status, 'SUCCESS');
    assert.deepEqual(salvageRes.json?.structured_output, { summary: 'ok', items: ['a'] });
    assert.ok(
      (salvageRes.json?.warnings ?? []).some((w) => /#848|Salvaged valid structured_output/i.test(w)),
      `Expected #848 salvage warning, got: ${JSON.stringify(salvageRes.json?.warnings)}`,
    );

    // 22b. Valid structured_output against --json-schema on SUCCESS -> exit 0
    const validRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--json-schema', schema],
      { env: { FAKE_AGY_STRUCTURED_JSON: JSON.stringify({ summary: 'good', items: ['x', 'y'] }) } },
    );
    assert.equal(validRes.code, EXIT.SUCCESS);
    assert.equal(validRes.json?.ok, true);
    assert.deepEqual(validRes.json?.structured_output, { summary: 'good', items: ['x', 'y'] });

    // 22c. Missing required field -> SCHEMA_VALIDATION_FAILED (exit 2) with schema_errors
    const missingFieldRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--json-schema', schema],
      { env: { FAKE_AGY_STRUCTURED_JSON: JSON.stringify({ summary: 'missing items' }) } },
    );
    assert.equal(missingFieldRes.code, EXIT.AGY_FAILED);
    assert.equal(missingFieldRes.json?.ok, false);
    assert.equal(missingFieldRes.json?.status, 'SCHEMA_VALIDATION_FAILED');
    assert.ok(Array.isArray(missingFieldRes.json?.schema_errors) && missingFieldRes.json.schema_errors.length > 0);
    assert.ok(missingFieldRes.json.schema_errors.some((e) => /items.*missing required/i.test(e)));

    // 22d. Wrong property type -> SCHEMA_VALIDATION_FAILED (exit 2) with schema_errors
    const wrongTypeRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--json-schema', schema],
      { env: { FAKE_AGY_STRUCTURED_JSON: JSON.stringify({ summary: 12345, items: ['a'] }) } },
    );
    assert.equal(wrongTypeRes.code, EXIT.AGY_FAILED);
    assert.equal(wrongTypeRes.json?.ok, false);
    assert.equal(wrongTypeRes.json?.status, 'SCHEMA_VALIDATION_FAILED');
    assert.ok(Array.isArray(wrongTypeRes.json?.schema_errors) && wrongTypeRes.json.schema_errors.length > 0);
    assert.ok(wrongTypeRes.json.schema_errors.some((e) => /summary.*expected type string/i.test(e)));
  });
});

// ---------------------------------------------------------------------------
// 23. --digest-warn-chars warning & silent disable at 0
// ---------------------------------------------------------------------------
test('23. --digest-warn-chars warns when response exceeds limit and stays silent when set to 0', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Return verbose output.');
    const longResp = 'A'.repeat(250);

    const warnRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--digest-warn-chars', '100'],
      { env: { FAKE_AGY_RESPONSE: longResp } },
    );
    assert.equal(warnRes.code, EXIT.SUCCESS);
    assert.ok(
      (warnRes.json?.warnings ?? []).some((w) => /exceeds --digest-warn-chars threshold \(100\)/i.test(w)),
      `Expected digest warning, got: ${JSON.stringify(warnRes.json?.warnings)}`,
    );

    const silentRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--digest-warn-chars', '0'],
      { env: { FAKE_AGY_RESPONSE: longResp } },
    );
    assert.equal(silentRes.code, EXIT.SUCCESS);
    assert.equal(
      (silentRes.json?.warnings ?? []).some((w) => /digest-warn-chars/i.test(w)),
      false,
      'Expected no digest warning when --digest-warn-chars is 0',
    );
  });
});

// ---------------------------------------------------------------------------
// 25. dispatched boolean & provenance block
// ---------------------------------------------------------------------------
test('25. dispatched is false on preflight failure and true on spawned turn, with full provenance block', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Check provenance.');

    // Preflight failure (usage error) -> dispatched: false
    const preFail = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--yolo'],
    );
    assert.equal(preFail.code, EXIT.USAGE_ERROR);
    assert.equal(preFail.json?.dispatched, false);

    // Preflight failure (Auto OS unsupported) -> dispatched: false
    const autoFail = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { AGY_TEST_PLATFORM: 'win32', AGY_TEST_OS_RELEASE: '10.0.19045' } },
    );
    assert.equal(autoFail.code, EXIT.AUTO_UNAVAILABLE);
    assert.equal(autoFail.json?.dispatched, false);

    // Spawned turn -> dispatched: true + full provenance block
    const okRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--model', 'gemini-3-pro'],
    );
    assert.equal(okRes.code, EXIT.SUCCESS);
    assert.equal(okRes.json?.dispatched, true);
    const prov = okRes.json?.provenance;
    assert.ok(prov && typeof prov === 'object', 'Expected provenance object in envelope');
    assert.equal(prov.agy_version, '1.5.16');
    assert.equal(prov.platform, process.platform);
    assert.equal(typeof prov.is_wsl, 'boolean');
    assert.equal(prov.transport, 'stream-json');
    assert.equal(prov.mode, 'auto');
    assert.equal(prov.model, 'gemini-3-pro');
    assert.equal(path.resolve(prov.cwd).toLowerCase(), path.resolve(dir).toLowerCase());
    assert.equal(typeof prov.duration_ms, 'number');
    assert.ok(prov.duration_ms >= 0);
  });
});

test('40. AUTO_UNAVAILABLE_PATTERNS catches every fallback wording', () => {
  const matches = (text) => AUTO_UNAVAILABLE_PATTERNS.some((re) => re.test(text));
  for (const text of [
    '--mode auto is not available for this account',
    'auto mode is not available for this account',
    'continuing in the default mode',
    'falls back to the default mode',
    'falling back to default mode',
    'runs the CLI in default mode',
    'agentMode: auto is unavailable',
  ]) {
    assert.equal(matches(text), true, `must match: ${text}`);
  }
  assert.equal(matches('Auto mode completed successfully'), false);
});

// ---------------------------------------------------------------------------
// 52. stream-json: a late init during a stop never dispatches the task
// ---------------------------------------------------------------------------
test('52. an init event read while a stop is in flight does not send the task, and --redact masks the sign-in URL query', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Late init.');
    const res = await runWrapperAsync(
      ['run', '--redact', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'auth_line_then_init', AGY_TEST_PROMPT_GATE_MS: '0' } },
    );
    assert.equal(res.code, EXIT.AUTH_REQUIRED, JSON.stringify(res.json));
    assert.equal(res.json?.prompt_dispatched, false, 'the task must not follow a stop');
    assert.equal(res.json?.auth_url, 'https://accounts.google.com/o/oauth2/auth?[REDACTED]');
    assert.equal(JSON.stringify(res.json).includes('s3cr3t'), false, 'OAuth state must not appear in redacted output');
  });

  const missingSent = classifyOutcome({ initMissing: true, promptDispatched: true, toolActionsSeen: 2 });
  assert.equal(missingSent.exitCode, EXIT.AUTO_UNAVAILABLE);
  assert.match(missingSent.error, /already been sent \(2 tool event/);
  assert.doesNotMatch(missingSent.error, /No task was sent/);
  const fallbackUnsent = classifyOutcome({ autoUnavailable: true, autoUnavailableReason: 'fallback', promptDispatched: false });
  assert.match(fallbackUnsent.error, /No task was sent/);

  assert.equal(redactAuthUrl('https://accounts.google.com/o/oauth2/auth'), 'https://accounts.google.com/o/oauth2/auth');
  assert.equal(redactAuthUrl('https://accounts.google.com/o/oauth2/auth?state=x#frag'), 'https://accounts.google.com/o/oauth2/auth?[REDACTED]');
  assert.equal(redactAuthUrl('not a url'), '[REDACTED:AUTH_URL]');
});

// ---------------------------------------------------------------------------
// 56. Model alias ranking ignores release-date suffixes
// ---------------------------------------------------------------------------
test('56. a preview release date is not read as a model version', () => {
  assert.equal(resolveModelAlias('pro', ['gemini-2.5-pro-preview-05-06', 'gemini-3-pro-high']).id, 'gemini-3-pro-high');
  assert.equal(resolveModelAlias('pro', ['gemini-2.5-pro-preview-2025-05-06', 'gemini-3-pro']).id, 'gemini-3-pro');
  assert.equal(resolveModelAlias('sonnet', ['claude-sonnet-4-5', 'claude-sonnet-4-6']).id, 'claude-sonnet-4-6');
});
