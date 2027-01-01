// Hook bridge: AGY <-> Claude payload translation and response mapping.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  mapAgyToolCall,
  matchesClaudeMatcher,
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
  assert.deepEqual(
    mapAgyToolCall({
      name: 'edit_file',
      args: {
        Path: 'a.txt',
        Edits: [
          { Target: 'a', Replacement: 'b' },
          { Target: 'c', Replacement: 'd' },
        ],
      },
    }),
    {
      ok: true,
      toolName: 'MultiEdit',
      toolInput: {
        file_path: 'a.txt',
        edits: [
          { old_string: 'a', new_string: 'b' },
          { old_string: 'c', new_string: 'd' },
        ],
      },
    }
  );
  for (const badArgs of [
    { Path: 'a.txt', Edits: [] },
    { Path: 'a.txt', Edits: 'bad' },
    { Path: 'a.txt', Edits: [{ Target: 'a' }] },
    { Path: 'a.txt', Edits: [{ Target: 'a', Replacement: 'b' }], Target: 'a', Replacement: 'b' },
    { Path: 'a.txt', Edits: [{ Target: 'a', Replacement: 'b' }], Target: 'a' },
    { Path: 'a.txt', Edits: [{ Target: 'a', Replacement: 'b' }], Replacement: 'b' },
  ]) {
    const refused = mapAgyToolCall({ name: 'edit_file', args: badArgs });
    assert.equal(refused.ok, false, JSON.stringify(badArgs));
    assert.match(refused.reason, /unmapped AGY parameter edit_file\.Edits/);
  }
  const unknown = mapAgyToolCall({ name: 'unknown_custom_tool', args: { Query: 'x' } });
  assert.equal(unknown.ok, false);
  assert.match(unknown.reason, /unmapped AGY tool unknown_custom_tool/);
  const missing = mapAgyToolCall({ name: 'run_command', args: {} });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /unmapped AGY parameter run_command\.CommandLine/);
});

test('AGY search, web, directory, and subagent tools map to Claude tools and fail closed when required fields are missing', () => {
  assert.deepEqual(
    mapAgyToolCall({ name: 'search_web', args: { query: 'example domain' } }),
    { ok: true, toolName: 'WebSearch', toolInput: { query: 'example domain' } }
  );
  assert.deepEqual(
    mapAgyToolCall({ name: 'search_web', args: { Query: 'docs', domain: 'example.com' } }),
    { ok: true, toolName: 'WebSearch', toolInput: { query: 'docs', allowed_domains: ['example.com'] } }
  );
  assert.equal(mapAgyToolCall({ name: 'search_web', args: {} }).ok, false);

  assert.deepEqual(
    mapAgyToolCall({ name: 'invoke_subagent', args: { Prompt: 'Inspect alpha.txt', Role: 'File Helper', TypeName: 'research' } }),
    { ok: true, toolName: 'Agent', toolInput: { prompt: 'Inspect alpha.txt', description: 'File Helper', subagent_type: 'research' } }
  );
  assert.equal(mapAgyToolCall({ name: 'invoke_subagent', args: { Role: 'File Helper' } }).ok, false);

  assert.deepEqual(
    mapAgyToolCall({ name: 'grep_search', args: { Query: 'needle', SearchPath: '/repo' } }),
    { ok: true, toolName: 'Grep', toolInput: { pattern: 'needle', path: '/repo' } }
  );
  assert.equal(mapAgyToolCall({ name: 'grep_search', args: {} }).ok, false);

  assert.deepEqual(
    mapAgyToolCall({ name: 'find_by_name', args: { Pattern: '*.mjs', SearchDirectory: '/repo' } }),
    { ok: true, toolName: 'Glob', toolInput: { pattern: '*.mjs', path: '/repo' } }
  );
  assert.deepEqual(
    mapAgyToolCall({ name: 'find_by_name', args: { SearchDirectory: '/repo' } }),
    { ok: true, toolName: 'Glob', toolInput: { pattern: '*', path: '/repo' } }
  );
  assert.equal(mapAgyToolCall({ name: 'find_by_name', args: {} }).ok, false);

  assert.deepEqual(
    mapAgyToolCall({ name: 'list_dir', args: { DirectoryPath: '/repo' } }),
    { ok: true, toolName: 'LS', toolInput: { path: '/repo' } }
  );
  assert.equal(mapAgyToolCall({ name: 'list_dir', args: {} }).ok, false);

  assert.deepEqual(
    mapAgyToolCall({ name: 'read_url_content', args: { Url: 'https://example.com' } }),
    { ok: true, toolName: 'WebFetch', toolInput: { url: 'https://example.com' } }
  );
  assert.equal(mapAgyToolCall({ name: 'read_url_content', args: {} }).ok, false);
});

test('AGY MCP calls map to Claude MCP tool names and refuse names that cannot be rebuilt', () => {
  assert.deepEqual(
    mapAgyToolCall({ name: 'call_mcp_tool', args: { ServerName: 'payments-api', ToolName: 'list_charges', Arguments: { limit: 10 } } }),
    { ok: true, toolName: 'mcp__payments-api__list_charges', toolInput: { limit: 10 } }
  );
  assert.deepEqual(
    mapAgyToolCall({ name: 'call_mcp_tool', args: { ServerName: 'billing', ToolName: 'execute' } }),
    { ok: true, toolName: 'mcp__billing__execute', toolInput: {} }
  );
  for (const args of [
    { ServerName: 'a__b', ToolName: 'x' },
    { ServerName: 'billing', ToolName: 'bad name' },
    { ServerName: '', ToolName: 'execute' },
    { ServerName: 'claude-user_', ToolName: 'execute' },
    { ToolName: 'execute' },
    { ServerName: 'billing', ToolName: 'execute', Arguments: ['not', 'an', 'object'] },
  ]) {
    const refused = mapAgyToolCall({ name: 'call_mcp_tool', args });
    assert.equal(refused.ok, false, JSON.stringify(args));
  }
  // Plugin-prefixed MCP server names normalize via DEFAULT_SERVER_PREFIX_MAP or caller map.
  assert.deepEqual(
    mapAgyToolCall({ name: 'call_mcp_tool', args: { ServerName: 'claude-user_billing', ToolName: 'execute', Arguments: {} } }),
    { ok: true, toolName: 'mcp__billing__execute', toolInput: {} }
  );
  assert.deepEqual(
    mapAgyToolCall({ name: 'call_mcp_tool', args: { ServerName: 'claude-user_payments-api', ToolName: 'charge', Arguments: {} } }),
    { ok: true, toolName: 'mcp__payments-api__charge', toolInput: {} }
  );
  assert.deepEqual(
    mapAgyToolCall(
      { name: 'call_mcp_tool', args: { ServerName: 'claude-billing-mkt_api', ToolName: 'post', Arguments: {} } },
      { serverPrefixMap: { 'claude-billing-mkt_': 'plugin_billing_' } }
    ),
    { ok: true, toolName: 'mcp__plugin_billing_api__post', toolInput: {} }
  );
  assert.deepEqual(
    mapAgyToolCall(
      { name: 'call_mcp_tool', args: { ServerName: 'claude-user_billing', ToolName: 'execute', Arguments: {} } },
      { serverPrefixMap: {} }
    ),
    { ok: true, toolName: 'mcp__claude-user_billing__execute', toolInput: {} }
  );
});

test('server_prefix_map normalizes plugin-prefixed MCP calls in CLI and validates config', async () => {
  await withTempDir(async (dir) => {
    const marker = path.join(dir, 'guard.log');
    const hookPath = path.join(dir, 'guard.mjs');
    writeText(hookPath, [
      "import fs from 'node:fs';",
      "let b = '';",
      "process.stdin.on('data', (d) => b += d);",
      "process.stdin.on('end', () => {",
      '  const payload = JSON.parse(b);',
      `  fs.appendFileSync(${JSON.stringify(marker)}, payload.tool_name + '\\n');`,
      "  process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'ask', permissionDecisionReason: 'guarded' } }));",
      '});',
    ].join('\n'));
    const configPath = path.join(dir, 'hook-bridge.json');
    writeJson(configPath, {
      version: 1,
      server_prefix_map: {
        'claude-user_': '',
        'claude-payments-mkt_': 'plugin_payments_',
      },
      hooks: {
        'mcp-write-guard': {
          event: 'PreToolUse',
          matcher: '^mcp__(?:plugin_)?(?:payments|billing|dns-admin).*$',
          command: `"${process.execPath}" "${hookPath}"`,
          timeout: 10,
        },
      },
    });
    assert.equal(preflight(configPath).ok, true);

    const invoke = (server, tool) => {
      const res = spawnSync(process.execPath, [BRIDGE, '--config', configPath, '--id', 'mcp-write-guard'], {
        input: JSON.stringify({
          hookEventName: 'PreToolUse',
          conversationId: 'c',
          cwd: dir,
          toolCall: { id: '1', name: 'call_mcp_tool', args: { ServerName: server, ToolName: tool, Arguments: {} } },
        }),
        encoding: 'utf8',
        shell: false,
        timeout: 15000,
      });
      assert.equal(res.status, 0, res.stderr);
      return JSON.parse(res.stdout);
    };

    assert.deepEqual(invoke('claude-user_github', 'list_issues'), {});
    assert.equal(fs.existsSync(marker), false);
    assert.equal(invoke('claude-user_billing', 'execute').decision, 'ask');
    assert.equal(invoke('claude-payments-mkt_api', 'charge').decision, 'ask');
    assert.deepEqual(fs.readFileSync(marker, 'utf8').trim().split(/\r?\n/), [
      'mcp__billing__execute',
      'mcp__plugin_payments_api__charge',
    ]);

    for (const badMap of [
      ['not-an-object'],
      { 'missing-underscore': '' },
      { bad__prefix_: '' },
      { 'claude-user_': 'bad-replacement' },
    ]) {
      const badCfg = path.join(dir, 'bad-prefix.json');
      writeJson(badCfg, {
        version: 1,
        server_prefix_map: badMap,
        hooks: { h: { event: 'PreToolUse', command: 'echo x' } },
      });
      const check = preflight(badCfg);
      assert.equal(check.ok, false, JSON.stringify(badMap));
      assert.match(check.error, /server_prefix_map/);
    }
  });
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
  assert.equal(allow.decision, undefined, 'allow leaves the decision to AGY rules');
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
      input: JSON.stringify({ ...agyPayload, toolCall: { id: 't2', name: 'unknown_custom_tool', args: { Query: 'x' } } }),
      encoding: 'utf8',
      shell: false,
      timeout: 15000,
    });
    assert.equal(unmapped.status, 0, unmapped.stderr);
    const unmappedOut = JSON.parse(unmapped.stdout);
    assert.equal(unmappedOut.decision, 'deny');
    assert.match(unmappedOut.reason, /unmapped AGY tool unknown_custom_tool/);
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

test('matcher gating skips non-matching MCP and built-in calls and exports plugin_root', async () => {
  const guardMatcher = '^mcp__(?:plugin_)?(?:payments|billing|dns-admin).*$';
  assert.equal(matchesClaudeMatcher(guardMatcher, 'mcp__billing__execute'), true);
  assert.equal(matchesClaudeMatcher(guardMatcher, 'mcp__payments-api__charge'), true);
  assert.equal(matchesClaudeMatcher(guardMatcher, 'mcp__dns-admin__execute'), true);
  assert.equal(matchesClaudeMatcher(guardMatcher, 'mcp__github__list_issues'), false);
  assert.equal(matchesClaudeMatcher(guardMatcher, 'mcp__search__web_search'), false);
  assert.equal(matchesClaudeMatcher('*', 'Read'), true);
  assert.equal(matchesClaudeMatcher('', 'Read'), true);

  await withTempDir(async (dir) => {
    const marker = path.join(dir, 'ran.log');
    const hookPath = path.join(dir, 'guard.mjs');
    writeText(hookPath, [
      "import fs from 'node:fs';",
      "let b = '';",
      "process.stdin.on('data', (d) => b += d);",
      "process.stdin.on('end', () => {",
      '  const payload = JSON.parse(b);',
      `  fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify({ tool: payload.tool_name, root: process.env.CLAUDE_PLUGIN_ROOT, agyRoot: process.env.PLUGIN_ROOT }) + '\\n');`,
      "  process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'ask', permissionDecisionReason: 'guard check' } }));",
      '});',
    ].join('\n'));
    const pluginRoot = path.join(dir, 'my-plugin').replace(/\\/g, '/');
    const configPath = path.join(dir, 'hook-bridge.json');
    writeJson(configPath, {
      version: 1,
      hooks: {
        'mcp-write-guard': {
          event: 'PreToolUse',
          matcher: guardMatcher,
          plugin_root: pluginRoot,
          command: `"${process.execPath}" "${hookPath}"`,
          timeout: 10,
        },
        'bash-only': {
          event: 'PreToolUse',
          matcher: 'Bash',
          command: `"${process.execPath}" "${hookPath}"`,
          timeout: 10,
        },
      },
    });
    assert.equal(preflight(configPath).ok, true);

    const invoke = (id, toolCall) => {
      const res = spawnSync(process.execPath, [BRIDGE, '--config', configPath, '--id', id], {
        input: JSON.stringify({ hookEventName: 'PreToolUse', conversationId: 'c', cwd: dir, toolCall }),
        encoding: 'utf8',
        shell: false,
        timeout: 15000,
      });
      assert.equal(res.status, 0, res.stderr);
      return JSON.parse(res.stdout);
    };

    // Non-matching MCP calls skip the hook script completely.
    assert.deepEqual(invoke('mcp-write-guard', { id: '1', name: 'call_mcp_tool', args: { ServerName: 'github', ToolName: 'list_issues' } }), {});
    assert.deepEqual(invoke('mcp-write-guard', { id: '2', name: 'call_mcp_tool', args: { ServerName: 'search', ToolName: 'web_search' } }), {});
    assert.equal(fs.existsSync(marker), false, 'non-matching MCP calls must not run the hook');

    // Matching MCP calls execute the hook and export plugin_root.
    for (const [server, tool] of [['billing', 'execute'], ['payments-api', 'charge'], ['dns-admin', 'execute']]) {
      const out = invoke('mcp-write-guard', { id: server, name: 'call_mcp_tool', args: { ServerName: server, ToolName: tool } });
      assert.equal(out.decision, 'ask');
    }
    const logged = fs.readFileSync(marker, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.deepEqual(logged.map((l) => l.tool), [
      'mcp__billing__execute',
      'mcp__payments-api__charge',
      'mcp__dns-admin__execute',
    ]);
    assert.equal(logged[0].root, pluginRoot);
    assert.equal(logged[0].agyRoot, pluginRoot);

    // Non-MCP matcher skips read_file and runs run_command.
    fs.rmSync(marker);
    assert.deepEqual(invoke('bash-only', { id: 'r', name: 'read_file', args: { Path: 'a.txt' } }), {});
    assert.equal(fs.existsSync(marker), false);
    assert.equal(invoke('bash-only', { id: 'b', name: 'run_command', args: { CommandLine: 'echo hi' } }).decision, 'ask');
    assert.equal(fs.existsSync(marker), true);

    // Invalid regex in hook-bridge.json fails preflight and denies on invocation.
    const badConfig = path.join(dir, 'bad-matcher.json');
    writeJson(badConfig, {
      version: 1,
      hooks: {
        broken: { event: 'PreToolUse', matcher: '[unclosed', command: 'echo x', timeout: 10 },
      },
    });
    assert.equal(preflight(badConfig).ok, false);
    assert.match(preflight(badConfig).error, /invalid matcher regex/);
    const badInvoke = spawnSync(process.execPath, [BRIDGE, '--config', badConfig, '--id', 'broken'], {
      input: JSON.stringify({ hookEventName: 'PreToolUse', conversationId: 'c', cwd: dir, toolCall: { id: '1', name: 'read_file', args: { Path: 'a.txt' } } }),
      encoding: 'utf8',
      shell: false,
      timeout: 15000,
    });
    assert.equal(badInvoke.status, 0);
    assert.equal(JSON.parse(badInvoke.stdout).decision, 'deny');
  });
});

test('hook-bridge executes command + args directly with shell:false and validates args', async () => {
  await withTempDir(async (dir) => {
    const scriptDir = path.join(dir, 'dir with spaces');
    fs.mkdirSync(scriptDir, { recursive: true });
    const hookScript = path.join(scriptDir, 'echo-args.mjs');
    writeText(hookScript, [
      "const arg = process.argv[2] || '';",
      "process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'arg:' + arg } }));",
    ].join('\n'));
    const cfgPath = path.join(dir, 'hook-bridge.json');
    writeJson(cfgPath, {
      version: 1,
      hooks: {
        withArgs: {
          event: 'PreToolUse',
          command: process.execPath,
          args: [hookScript, 'hello world'],
          matcher: 'Read',
          timeout: 10,
        },
      },
    });
    assert.equal(preflight(cfgPath).ok, true);
    const res = spawnSync(process.execPath, [BRIDGE, '--config', cfgPath, '--id', 'withArgs'], {
      input: JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: 'c',
        cwd: dir,
        toolCall: { id: '1', name: 'read_file', args: { Path: path.join(dir, 'a.txt') } },
      }),
      encoding: 'utf8',
      shell: false,
      timeout: 15000,
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.decision, 'deny');
    assert.equal(out.reason, 'arg:hello world');

    const badArgsCfg = path.join(dir, 'bad-args.json');
    writeJson(badArgsCfg, {
      version: 1,
      hooks: {
        bad: { event: 'PreToolUse', command: process.execPath, args: ['ok', 'bad\narg'] },
      },
    });
    assert.equal(preflight(badArgsCfg).ok, false);
    assert.match(preflight(badArgsCfg).error, /args must contain strings/);

    const nonArrayCfg = path.join(dir, 'non-array-args.json');
    writeJson(nonArrayCfg, {
      version: 1,
      hooks: {
        bad: { event: 'PreToolUse', command: process.execPath, args: 'nope' },
      },
    });
    assert.equal(preflight(nonArrayCfg).ok, false);
    assert.match(preflight(nonArrayCfg).error, /args must be an array/);
  });
});

test('hook-bridge maps notebook_edit to NotebookEdit and fails closed when path is missing', () => {
  const mapped = mapAgyToolCall({
    name: 'notebook_edit',
    args: { Path: '/work/analysis.ipynb', NewSource: 'print(1)', CellId: 'c1', EditMode: 'replace' },
  });
  assert.deepEqual(mapped, {
    ok: true,
    toolName: 'NotebookEdit',
    toolInput: {
      notebook_path: '/work/analysis.ipynb',
      new_source: 'print(1)',
      cell_id: 'c1',
      edit_mode: 'replace',
    },
  });

  const missing = mapAgyToolCall({ name: 'notebook_edit', args: { NewSource: 'x' } });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /notebook_edit\.Path/);
});
