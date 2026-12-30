// Hook bridge: AGY <-> Claude payload translation and response mapping.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  mapAgyToolCall,
  preflight,
  selfTest,
  translateAgyToClaude,
  translateClaudeResult,
} from '../scripts/hook-bridge.mjs';
import {
  REPO_ROOT,
  buildSyntheticFixture,
  runMigrateCli,
  withTempDir,
  writeJson,
  writeText,
} from './helpers/migrate-fixtures.mjs';

const BRIDGE = path.join(REPO_ROOT, 'scripts', 'hook-bridge.mjs');

test('AGY tool calls map to Claude tools and unknown or incomplete calls are refused', () => {
  assert.deepEqual(mapAgyToolCall({ name: 'run_command', args: { CommandLine: 'npm test' } }), {
    ok: true,
    toolName: 'Bash',
    toolInput: { command: 'npm test' },
  });
  assert.deepEqual(mapAgyToolCall({ name: 'read_file', args: { Path: 'a.txt' } }), {
    ok: true,
    toolName: 'Read',
    toolInput: { file_path: 'a.txt' },
  });
  assert.deepEqual(
    mapAgyToolCall({ name: 'write_file', args: { Path: 'a.txt', Content: 'x' } }),
    { ok: true, toolName: 'Write', toolInput: { file_path: 'a.txt', content: 'x' } }
  );
  assert.deepEqual(
    mapAgyToolCall({ name: 'edit_file', args: { Path: 'a.txt', Target: 'x', Replacement: 'y' } }),
    { ok: true, toolName: 'Edit', toolInput: { file_path: 'a.txt', old_string: 'x', new_string: 'y' } }
  );
  const unknown = mapAgyToolCall({ name: 'search_web', args: { Query: 'x' } });
  assert.equal(unknown.ok, false);
  assert.match(unknown.reason, /unmapped AGY tool search_web/);
  const missing = mapAgyToolCall({ name: 'run_command', args: {} });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /unmapped AGY parameter run_command\.CommandLine/);
});

test('AGY payloads translate to Claude payloads without raw AGY fields', () => {
  const pre = translateAgyToClaude({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-1',
    transcriptPath: 'C:/t.jsonl',
    cwd: 'C:/work',
    workspacePaths: ['C:/work'],
    toolCall: { id: 'call-1', name: 'run_command', args: { CommandLine: 'echo hi', toolSummary: 'x' } },
  }, 'PreToolUse');
  assert.equal(pre.ok, true);
  assert.deepEqual(pre.payload, {
    session_id: 'conv-1',
    transcript_path: 'C:/t.jsonl',
    cwd: 'C:/work',
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'echo hi' },
    tool_use_id: 'call-1',
  });
  assert.equal('workspacePaths' in pre.payload, false);
  assert.equal('toolCall' in pre.payload, false);

  const post = translateAgyToClaude({
    hookEventName: 'PostToolUse',
    conversationId: 'c',
    cwd: 'C:/work',
    toolCall: { id: 't', name: 'read_file', args: { Path: 'a' } },
    result: 'ok',
  }, 'PostToolUse');
  assert.equal(post.payload.tool_response, 'ok');
  const mismatch = translateAgyToClaude({ hookEventName: 'PreToolUse' }, 'Stop');
  assert.equal(mismatch.ok, false);
  const prompt = translateAgyToClaude({ hookEventName: 'PreInvocation', lastUserInput: 'hello', cwd: 'C:/w' }, 'UserPromptSubmit');
  assert.equal(prompt.payload.prompt, 'hello');
  const stop = translateAgyToClaude({ hookEventName: 'Stop', continuationActive: true, cwd: 'C:/w' }, 'Stop');
  assert.equal(stop.payload.stop_hook_active, true);
});

test('Claude hook results translate to AGY decisions and fail closed on errors', () => {
  const allow = translateClaudeResult('PreToolUse', {
    status: 0,
    stdout: JSON.stringify({ hookSpecificOutput: { permissionDecision: 'allow' } }),
  });
  assert.equal(allow.decision, 'auto_approve');
  const deny = translateClaudeResult('PreToolUse', {
    status: 0,
    stdout: JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'no' } }),
  });
  assert.deepEqual(deny, { decision: 'deny', reason: 'no' });
  assert.equal(translateClaudeResult('PreToolUse', {
    status: 0,
    stdout: JSON.stringify({ hookSpecificOutput: { permissionDecision: 'ask' } }),
  }).decision, 'ask');
  assert.equal(translateClaudeResult('PreToolUse', {
    status: 0,
    stdout: JSON.stringify({ decision: 'block', reason: 'stop' }),
  }).decision, 'deny');
  assert.equal(translateClaudeResult('PreToolUse', { status: 2, stderr: 'blocked' }).decision, 'deny');
  assert.equal(translateClaudeResult('PreToolUse', { status: 0, stdout: '{bad' }).decision, 'deny');
  assert.equal(translateClaudeResult('PreToolUse', { status: 0, stdout: '{"hookSpecificOutput":{"permissionDecision":"weird"}}' }).decision, 'deny');
  assert.equal(translateClaudeResult('Stop', { status: 0, stdout: JSON.stringify({ decision: 'block', reason: 'more' }) }).decision, 'continue');
  const terminated = translateClaudeResult('UserPromptSubmit', { status: 2, stderr: 'blocked' });
  assert.equal(terminated.terminationBehavior, 'terminate');
  assert.deepEqual(translateClaudeResult('PostToolUse', { status: 0, stdout: '{bad' }), {});
  const inject = translateClaudeResult('SessionStart', {
    status: 0,
    stdout: JSON.stringify({ hookSpecificOutput: { additionalContext: 'ctx' } }),
  });
  assert.equal(inject.injectSteps[0].systemMessage.systemMessage, 'ctx');
  const plainSession = translateClaudeResult('SessionStart', { status: 0, stdout: 'remember the workspace rules' });
  assert.deepEqual(plainSession, { injectSteps: [{ systemMessage: { systemMessage: 'remember the workspace rules' } }] });
  const plainPrompt = translateClaudeResult('UserPromptSubmit', { status: 0, stdout: 'extra prompt context' });
  assert.deepEqual(plainPrompt, { injectSteps: [{ systemMessage: { systemMessage: 'extra prompt context' } }] });
  assert.equal(translateClaudeResult('PreToolUse', { status: 0, stdout: 'plain text is invalid here' }).decision, 'deny');
});

test('the bridge CLI translates stdin, runs the Claude hook and always exits 0 with JSON', async () => {
  await withTempDir(async (dir) => {
    const captured = path.join(dir, 'captured.json');
    const hookPath = path.join(dir, 'hook.mjs');
    writeText(hookPath, [
      "import fs from 'node:fs';",
      "let b = '';",
      "process.stdin.on('data', (d) => b += d);",
      "process.stdin.on('end', () => {",
      `  fs.writeFileSync(${JSON.stringify(captured)}, b);`,
      "  process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'blocked by claude' } }));",
      '});',
    ].join('\n'));
    const configPath = path.join(dir, 'hook-bridge.json');
    writeJson(configPath, {
      version: 1,
      hooks: {
        'hook-1': { event: 'PreToolUse', command: `"${process.execPath}" "${hookPath}"`, timeout: 10 },
      },
    });
    const agyPayload = {
      hookEventName: 'PreToolUse',
      conversationId: 'conv',
      transcriptPath: 'C:/t.jsonl',
      cwd: dir,
      workspacePaths: [dir],
      toolCall: { id: 't1', name: 'read_file', args: { Path: path.join(dir, 'x.txt') } },
    };
    const res = spawnSync(process.execPath, [BRIDGE, '--config', configPath, '--id', 'hook-1'], {
      input: JSON.stringify(agyPayload),
      encoding: 'utf8',
      shell: false,
      timeout: 15000,
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.decision, 'deny');
    assert.match(out.reason, /blocked by claude/);
    const claudePayload = JSON.parse(fs.readFileSync(captured, 'utf8'));
    assert.equal(claudePayload.tool_name, 'Read');
    assert.equal(claudePayload.tool_input.file_path, path.join(dir, 'x.txt'));
    assert.equal('toolCall' in claudePayload, false);

    fs.rmSync(captured);
    const unmapped = spawnSync(process.execPath, [BRIDGE, '--config', configPath, '--id', 'hook-1'], {
      input: JSON.stringify({ ...agyPayload, toolCall: { id: 't2', name: 'search_web', args: { Query: 'x' } } }),
      encoding: 'utf8',
      shell: false,
      timeout: 15000,
    });
    assert.equal(unmapped.status, 0, unmapped.stderr);
    const unmappedOut = JSON.parse(unmapped.stdout);
    assert.equal(unmappedOut.decision, 'deny');
    assert.match(unmappedOut.reason, /unmapped AGY tool search_web/);
    assert.equal(fs.existsSync(captured), false, 'the Claude hook must not run for an unmapped tool');

    const missing = spawnSync(process.execPath, [BRIDGE, '--config', configPath, '--id', 'missing'], {
      input: JSON.stringify(agyPayload),
      encoding: 'utf8',
      shell: false,
      timeout: 10000,
    });
    assert.equal(missing.status, 0);
    assert.equal(JSON.parse(missing.stdout).decision, 'deny');
  });
});

test('self-test and preflight report bridge health without running hook commands', async () => {
  assert.equal(selfTest().ok, true);
  const cli = spawnSync(process.execPath, [BRIDGE, '--self-test', '--json'], { encoding: 'utf8', shell: false, timeout: 15000 });
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.equal(JSON.parse(cli.stdout).ok, true);

  await withTempDir(async (dir) => {
    const configPath = path.join(dir, 'hook-bridge.json');
    writeJson(configPath, {
      version: 1,
      hooks: { 'hook-1': { event: 'PreToolUse', command: 'definitely-not-run', timeout: 5 } },
    });
    const good = preflight(configPath);
    assert.equal(good.ok, true);
    assert.equal(good.hooks, 1);
    const badPath = path.join(dir, 'bad.json');
    writeJson(badPath, { version: 1, hooks: { x: { event: 'Bogus', command: 'echo' } } });
    assert.equal(preflight(badPath).ok, false);
    const multilinePath = path.join(dir, 'multiline.json');
    writeJson(multilinePath, { version: 1, hooks: { x: { event: 'PreToolUse', command: 'echo one\necho two' } } });
    const multiline = preflight(multilinePath);
    assert.equal(multiline.ok, false);
    assert.match(multiline.error, /must not contain line breaks/);
  });
});

test('migration stages the bridge beside proposed hooks and doctor reports bridge health', async () => {
  await withTempDir(async (dir) => {
    const fx = buildSyntheticFixture(dir);
    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, dry.stdout);
    const applied = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);
    const userPlugin = path.join(fx.geminiConfigDir, 'plugins', 'claude-user');
    const bridgePath = path.join(userPlugin, 'hook-bridge.mjs');
    const configPath = path.join(userPlugin, 'hook-bridge.json');
    assert.equal(fs.existsSync(bridgePath), true);
    assert.equal(fs.readFileSync(bridgePath, 'utf8'), fs.readFileSync(BRIDGE, 'utf8'));
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.ok(Object.values(config.hooks).some((entry) => entry.command === 'echo pre' && entry.event === 'PreToolUse'));
    const proposed = JSON.parse(fs.readFileSync(path.join(userPlugin, 'hooks.proposed.json'), 'utf8'));
    assert.equal(proposed['claude-user'].enabled, false);
    assert.match(proposed['claude-user'].PreToolUse[0].hooks[0].command, /hook-bridge\.mjs --config \.\/hook-bridge\.json --id hook-1/);
    const preflightRes = spawnSync(process.execPath, [BRIDGE, '--preflight', '--config', configPath, '--json'], {
      encoding: 'utf8', shell: false, timeout: 15000,
    });
    assert.equal(preflightRes.status, 0, preflightRes.stdout + preflightRes.stderr);
    assert.equal(JSON.parse(preflightRes.stdout).ok, true);
  });
});

test('strict fixture mode exits nonzero on bridge failures and keep normal mode exit 0', async () => {
  await withTempDir(async (dir) => {
    const failing = path.join(dir, 'fail.mjs');
    writeText(failing, 'process.exit(1);\n');
    const blocking = path.join(dir, 'block.mjs');
    writeText(blocking, "process.stderr.write('legitimate block'); process.exit(2);\n");
    const configPath = path.join(dir, 'hook-bridge.json');
    writeJson(configPath, {
      version: 1,
      hooks: {
        post: { event: 'PostToolUse', command: `"${process.execPath}" "${failing}"`, timeout: 10 },
        prompt: { event: 'UserPromptSubmit', command: `"${process.execPath}" "${failing}"`, timeout: 10 },
        blocked: { event: 'UserPromptSubmit', command: `"${process.execPath}" "${blocking}"`, timeout: 10 },
      },
    });
    const postPayload = JSON.stringify({
      hookEventName: 'PostToolUse',
      conversationId: 'c',
      cwd: dir,
      workspacePaths: [dir],
      toolCall: { id: 't1', name: 'read_file', args: { Path: path.join(dir, 'x.txt') } },
      result: 'ok',
    });
    const promptPayload = JSON.stringify({
      hookEventName: 'PreInvocation',
      conversationId: 'c',
      cwd: dir,
      workspacePaths: [dir],
      lastUserInput: 'hello',
    });
    const run = (id, input, strict) => spawnSync(process.execPath, [BRIDGE, '--config', configPath, '--id', id, ...(strict ? ['--strict-fixture'] : [])], {
      input,
      encoding: 'utf8',
      shell: false,
      timeout: 15000,
    });
    const normal = run('post', postPayload, false);
    assert.equal(normal.status, 0);
    assert.deepEqual(JSON.parse(normal.stdout), {});
    const strictPost = run('post', postPayload, true);
    assert.equal(strictPost.status, 1);
    assert.deepEqual(JSON.parse(strictPost.stdout), {});
    const strictPrompt = run('prompt', promptPayload, true);
    assert.equal(strictPrompt.status, 1);
    const promptOut = JSON.parse(strictPrompt.stdout);
    assert.match(promptOut.injectSteps[0].errorMessage.userMessage, /^hook-bridge: hook exited 1/);
    const legitimate = run('blocked', promptPayload, true);
    assert.equal(legitimate.status, 0);
    const blockOut = JSON.parse(legitimate.stdout);
    assert.equal(blockOut.terminationBehavior, 'terminate');
    assert.equal(blockOut.injectSteps[0].errorMessage.userMessage, 'legitimate block');
  });
});
