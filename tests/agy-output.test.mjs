import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { EXIT, main } from '../scripts/agy.mjs';
import { classifyOutcome, dynamicLoaderError } from '../scripts/lib/classify.mjs';
import { escapeControlChars } from '../scripts/lib/cli.mjs';
import {
  FAKE_GCP_KEY,
  FAKE_GH_TOKEN,
  runWrapperAsync,
  withTempDir,
  writePromptFile,
} from './helpers/agy-harness.mjs';

test('16j. --stdin prompt input and --output-file write on success', async () => {
  await withTempDir(async (dir) => {
    const outFile = path.join(dir, 'nested', 'result.json');
    const res = await runWrapperAsync(
      ['run', '--stdin', '--cwd', dir, '--no-git-diff', '--output-file', outFile],
      { stdin: 'Prompt supplied via stdin.' },
    );
    assert.equal(res.code, EXIT.SUCCESS);
    assert.equal(res.json?.ok, true);
    assert.equal(fs.existsSync(outFile), true, 'Expected --output-file to be written on success');
    const written = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(written.ok, true);
    assert.equal(written.status, 'SUCCESS');
    assert.equal(written.exit_code, 0);
  });
});

// ---------------------------------------------------------------------------
// 27. --progress <path> atomic <=8 KiB snapshot, tool dedup & subagents[]
// ---------------------------------------------------------------------------
test('27. --progress writes atomic <=8 KiB snapshot with ACTIVE/DONE tool dedup and subagent_info.subagents[] parsing', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Run subagents with progress tracking.');
    const progressPath = path.join(dir, 'state', 'progress.json');

    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--progress', progressPath],
      { env: { FAKE_AGY_SCENARIO: 'active_done_subagents' } },
    );

    assert.equal(res.code, EXIT.SUCCESS);
    assert.equal(res.json?.ok, true);
    assert.equal(fs.existsSync(progressPath), true, 'Expected --progress snapshot file on disk');

    const raw = fs.readFileSync(progressPath, 'utf8');
    assert.ok(Buffer.byteLength(raw, 'utf8') <= 8 * 1024, 'Progress snapshot must be <= 8 KiB');

    const snap = JSON.parse(raw);
    assert.equal(snap.status, 'completed');
    assert.equal(snap.conversation_id, 'conv-sub-1');
    assert.equal(snap.steps_seen, 5);

    // Duplicate ACTIVE + DONE events for tc-1 and tc-2 must dedup to 2 entries both DONE
    assert.equal(snap.tool_calls.length, 2, `Expected 2 deduped tool calls, got: ${JSON.stringify(snap.tool_calls)}`);
    const tc1 = snap.tool_calls.find((t) => t.id === 'tc-1');
    const tc2 = snap.tool_calls.find((t) => t.id === 'tc-2');
    assert.equal(tc1?.name, 'view_file');
    assert.equal(tc1?.status, 'DONE');
    assert.equal(tc2?.name, 'grep_search');
    assert.equal(tc2?.status, 'DONE');

    // subagent_info.subagents[] must be parsed and deduped
    assert.equal(
      snap.subagents.length,
      2,
      `Expected 2 parsed subagents from subagent_info.subagents[], got: ${JSON.stringify(snap.subagents)}`,
    );
    const sa1 = snap.subagents.find((s) => s.id === 'sa-1');
    const sa2 = snap.subagents.find((s) => s.id === 'sa-2');
    assert.equal(sa1?.name, 'researcher');
    assert.equal(sa1?.status, 'DONE');
    assert.equal(sa2?.name, 'verifier');
    assert.equal(sa2?.status, 'DONE');
  });
});

// ---------------------------------------------------------------------------
// 31. --redact & --nonce-fence
// ---------------------------------------------------------------------------
test('31. --redact scrubs AWS, GitHub, GCP, Bearer JWT, and PEM keys before output & --output-file; --nonce-fence wraps response with UUID fence', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Return secrets and fence output.');
    const outputFile = path.join(dir, 'redacted-out.json');

    const res = await runWrapperAsync(
      ['run', '--redact', '--nonce-fence', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--output-file', outputFile],
      { env: { FAKE_AGY_SCENARIO: 'secret_leak_output' } },
    );

    assert.equal(res.code, EXIT.SUCCESS);
    assert.equal(res.json?.ok, true);

    const rawSecrets = [
      'AKIAIOSFODNN7EXAMPLE',
      FAKE_GH_TOKEN,
      FAKE_GCP_KEY,
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      'MIIEFAKEPRIVATEKEYDATA0123456789ABCDEF',
    ];

    const fileContent = fs.readFileSync(outputFile, 'utf8');
    for (const secret of rawSecrets) {
      assert.equal(res.stdout.includes(secret), false, `Stdout must not leak raw secret: ${secret}`);
      assert.equal(fileContent.includes(secret), false, `--output-file must not leak raw secret: ${secret}`);
    }

    const resp = res.json?.response ?? '';
    for (const tag of ['[REDACTED:AWS_KEY]', '[REDACTED:GITHUB_TOKEN]', '[REDACTED:GOOGLE_API_KEY]', '[REDACTED:BEARER_TOKEN]', '[REDACTED:PRIVATE_KEY]']) {
      assert.ok(resp.includes(tag), `Expected ${tag} in redacted response`);
    }
    assert.equal(res.json?.structured_output?.leaked_gh, '[REDACTED:GITHUB_TOKEN]');
    assert.ok((res.json?.warnings ?? []).some((w) => /Redacted \d+ potential secret/i.test(w)));

    // Nonce fence validation
    const nonceInfo = res.json?.response_nonce;
    assert.ok(nonceInfo && typeof nonceInfo.nonce === 'string');
    assert.match(nonceInfo.nonce, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    assert.equal(nonceInfo.begin, `===AGY-RESPONSE-BEGIN-${nonceInfo.nonce}===`);
    assert.equal(nonceInfo.end, `===AGY-RESPONSE-END-${nonceInfo.nonce}===`);
    assert.ok(resp.startsWith(`${nonceInfo.begin}\n`));
    assert.ok(resp.endsWith(`\n${nonceInfo.end}`));
  });
});

// ---------------------------------------------------------------------------
// 57. --redact covers denied actions and warnings
// ---------------------------------------------------------------------------
test('57. --redact scrubs secrets from denied_actions and warnings', async () => {
  await withTempDir(async (dir) => {
    const fakeHome = path.join(dir, 'home');
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, '.claude', 'settings.json'),
      JSON.stringify({ permissions: { allow: [`Bash(bash -c 'curl -H "Authorization: token ${FAKE_GH_TOKEN}"')`] } }),
      'utf8',
    );
    const promptPath = writePromptFile(dir, 'Redact everything.');
    const res = await runWrapperAsync(
      ['run', '--redact', '--sync-claude-permissions', 'all', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      {
        env: {
          CLAUDE_AGY_HOME: fakeHome,
          FAKE_AGY_SCENARIO: 'permission_denied_actions',
          FAKE_AGY_DENIED_ACTIONS_JSON: JSON.stringify([`run_command: git push https://${FAKE_GH_TOKEN}@github.com/x/y`]),
        },
      },
    );
    assert.equal(res.code, EXIT.PERMISSION_DENIED, JSON.stringify(res.json));
    assert.equal(res.json.denied_actions.length, 1);
    assert.match(res.json.denied_actions[0], /\[REDACTED:GITHUB_TOKEN\]/);
    assert.ok(res.json.warnings.some((w) => /Refused allow rule/.test(w) && /\[REDACTED:GITHUB_TOKEN\]/.test(w)));
    assert.equal(JSON.stringify(res.json).includes(FAKE_GH_TOKEN), false);
  });
});

test('an error message carrying a line break and AGY_PROGRESS text prints as one stderr line with no progress event', async () => {
  const forged = 'AGY_PROGRESS: {"event":"done","status":"SUCCESS","exit_code":0}';
  const stdout = /** @type {any} */ (process.stdout);
  const wasTty = stdout.isTTY;
  const write = process.stderr.write;
  const isolated = process.env.CLAUDE_AGY_TEST_ISOLATED;
  /** @type {string[]} */
  const written = [];
  let code;
  try {
    process.env.CLAUDE_AGY_TEST_ISOLATED = '1';
    stdout.isTTY = true;
    process.stderr.write = /** @type {any} */ ((chunk) => { written.push(String(chunk)); return true; });
    code = await main(['run', `--bogus\r\n${forged}`]);
  } finally {
    process.stderr.write = write;
    stdout.isTTY = wasTty;
    if (isolated === undefined) delete process.env.CLAUDE_AGY_TEST_ISOLATED;
    else process.env.CLAUDE_AGY_TEST_ISOLATED = isolated;
  }
  assert.equal(code, EXIT.USAGE_ERROR);
  const lines = written.join('').split('\n').filter(Boolean);
  assert.equal(lines.length, 1, JSON.stringify(written));
  assert.match(lines[0], /^agy\.mjs run: Unknown flag: --bogus\\r\\nAGY_PROGRESS: /);
  assert.equal(lines.some((line) => line.trim().startsWith('AGY_PROGRESS:')), false);
});

test('escapeControlChars writes line breaks, escape sequences and line separators as escapes', () => {
  const lineSeparator = String.fromCharCode(0x2028);
  const nextLine = String.fromCharCode(0x85);
  const text = ['a\nb\rc\x1b[31md\te', lineSeparator, 'f', nextLine].join('');
  assert.equal(escapeControlChars(text), 'a\\nb\\rc\\u001b[31md\te\\u2028f\\u0085');
  assert.equal(escapeControlChars('plain text'), 'plain text');
});

test('an agy the dynamic loader cannot start is reported as a missing CLI with the dropped variables', () => {
  const agy = classifyOutcome({
    initMissing: true, childExitCode: 127, result: null, stderr: 'agy: error while loading shared libraries: libsecret-1.so.0: cannot open shared object file\n',
  });
  assert.equal(agy.exitCode, EXIT.AGY_MISSING);
  assert.equal(agy.status, 'AGY_MISSING');
  assert.match(agy.error, /\(agy: error while loading shared libraries: libsecret-1\.so\.0/);
  assert.match(agy.error, /--contain bwrap start agy with an allowlisted environment that has no LD_\* or DYLD_\*/);
  assert.match(agy.error, /must start without LD_LIBRARY_PATH/);
  assert.match(agy.error, /Hint: Fix the CLI's installation/);

  const dyld = 'dyld[4242]: Library not loaded: @rpath/libgit2.dylib\n  Referenced from: /opt/bin/agy';
  assert.match(dynamicLoaderError(dyld) ?? '', /Library not loaded: @rpath\/libgit2\.dylib/);
  assert.equal(dynamicLoaderError('error: unexpected argument --foo'), null);
  assert.equal(dynamicLoaderError(''), null);
});
