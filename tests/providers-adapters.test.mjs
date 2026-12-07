import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { classifyOutcome } from '../scripts/lib/classify.mjs';
import { CliError, EXIT } from '../scripts/lib/cli.mjs';
import { parseRunArgs } from '../scripts/lib/run-args.mjs';
import { classifyProviderOutcome } from '../scripts/lib/providers/classify.mjs';
import {
  buildProviderEnv,
  detectProviderAmbientEnv,
  dynamicLoaderError,
  resolveNpmPackageBin,
  resolveProviderBinary,
} from '../scripts/lib/providers/common.mjs';
import { PROVIDER_FORBIDDEN_FLAGS, forbiddenFlagProviders } from '../scripts/lib/providers/forbidden-flags.mjs';
import { getProvider, listProviders } from '../scripts/lib/providers/index.mjs';

/** @param {() => unknown} fn */
function cliErrorOf(fn) {
  try {
    fn();
  } catch (err) {
    if (err instanceof CliError) return err;
    throw err;
  }
  assert.fail('expected a CliError');
}

const baseInput = (overrides = {}) => ({
  mode: 'read-only',
  cwd: path.resolve('workspace'),
  addDirs: [],
  model: null,
  effort: null,
  resume: null,
  allowUrl: false,
  prompt: 'Reply with exactly: OK',
  scratchDir: fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-provider-')),
  ...overrides,
});

/** @param {string} id @param {Record<string, unknown>[]} lines @param {string[]} [texts] */
function parseAll(id, lines, texts = []) {
  const parser = getProvider(id).createStreamParser();
  const events = [];
  for (const line of lines) events.push(...parser.onLine(line));
  for (const text of texts) events.push(...(parser.onText?.(text) ?? []));
  return { events, summary: parser.summary() };
}

function runState(overrides = {}) {
  return {
    provider: 'codex', conversationId: 's1', model: null, stepsSeen: 0, toolActionsSeen: 0,
    result: { status: 'SUCCESS', response: 'OK', structured_output: null, conversation_id: 's1', model: null, usage: null, denied_actions: [], finished_reason: null, error: null },
    streamErrors: [], readOnlyViolation: null, resumeMismatch: null, guardTripped: null,
    canceled: false, timedOut: false, timeoutKind: null, stdoutCapped: false,
    dispatched: true, promptDispatched: true, childExitCode: 0, childSignal: null, spawnError: null,
    stderr: '', nonJsonStdout: '', warnings: [], agyError: null,
    ...overrides,
  };
}

test('the registry lists every provider and refuses unknown ids', () => {
  assert.deepEqual(listProviders().map((p) => p.id), ['agy', 'codex', 'gemini', 'copilot', 'opencode']);
  const err = cliErrorOf(() => getProvider('claude'));
  assert.equal(err.exitCode, EXIT.USAGE_ERROR);
});

test('every adapter cites its documentation and lists only long or short flags as forbidden', () => {
  for (const adapter of listProviders()) {
    assert.ok(adapter.docs.length > 0 || adapter.id === 'agy', `${adapter.id} has no docs`);
    for (const flag of adapter.forbiddenFlags) assert.match(flag, /^--?[a-z]/);
  }
});

test('provider bypass flags are refused with USAGE_ERROR on the wrapper command line', () => {
  const cases = [
    ['--dangerously-bypass-approvals-and-sandbox', 'codex'],
    ['--full-auto', 'codex'],
    ['--approval-mode', 'gemini'],
    ['--admin-policy', 'gemini'],
    ['--allow-all-tools', 'copilot'],
    ['--allow-tool', 'copilot'],
    ['--auto', 'opencode'],
    ['--yolo', 'opencode'],
  ];
  for (const [flag, owner] of cases) {
    assert.ok(forbiddenFlagProviders(flag).includes(owner), `${flag} not listed for ${owner}`);
    const err = cliErrorOf(() => parseRunArgs(['--prompt', 'x', flag]));
    assert.equal(err.exitCode, EXIT.USAGE_ERROR, flag);
    assert.match(err.message, /Forbidden flag/);
  }
});

test('wrapper flags that share a spelling with a provider flag keep their wrapper meaning', () => {
  for (const flag of ['--model', '--add-dir', '--resume', '--allow-url']) {
    assert.deepEqual(forbiddenFlagProviders(flag), [], flag);
  }
  const opts = parseRunArgs(['--prompt', 'x', '--provider', 'Codex', '--model', 'gpt-5.4-mini']);
  assert.equal(opts.provider, 'codex');
  assert.equal(opts.model, 'gpt-5.4-mini');
  assert.equal(cliErrorOf(() => parseRunArgs(['--prompt', 'x', '--provider', 'claude'])).exitCode, EXIT.USAGE_ERROR);
});

test('the forbidden lists cover each provider\'s approval and sandbox bypasses', () => {
  assert.ok(PROVIDER_FORBIDDEN_FLAGS.codex.includes('--sandbox'));
  assert.ok(PROVIDER_FORBIDDEN_FLAGS.gemini.includes('--yolo'));
  assert.ok(PROVIDER_FORBIDDEN_FLAGS.copilot.includes('--allow-all'));
  assert.ok(PROVIDER_FORBIDDEN_FLAGS.opencode.includes('--dangerously-skip-permissions'));
});

test('codex read-only runs use the read-only sandbox and never an approval bypass', () => {
  const built = getProvider('codex').buildArgs(baseInput({ model: 'gpt-5.4-mini' }));
  const { args } = built;
  assert.deepEqual(args.slice(0, 7), ['exec', '--json', '--skip-git-repo-check', '--color', 'never', '--sandbox', 'read-only']);
  assert.equal(args.at(-1), '-');
  assert.equal(built.stdin, 'Reply with exactly: OK');
  assert.ok(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(!args.includes('--full-auto'));
  assert.deepEqual(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2), ['--model', 'gpt-5.4-mini']);
});

test('codex write runs use workspace-write without network and keep exec flags before resume', () => {
  const { args, expectConversationId } = getProvider('codex').buildArgs(baseInput({
    mode: 'workspace-write', resume: 'thread-1', addDirs: [path.resolve('extra')], effort: 'high',
  }));
  assert.equal(args[args.indexOf('--sandbox') + 1], 'workspace-write');
  assert.ok(args.includes('sandbox_workspace_write.network_access=false'));
  assert.ok(args.includes('model_reasoning_effort="high"'));
  assert.ok(args.indexOf('--add-dir') < args.indexOf('resume'));
  assert.ok(args.indexOf('--sandbox') < args.indexOf('resume'));
  assert.deepEqual(args.slice(-3), ['--', 'thread-1', '-']);
  assert.ok(args.indexOf('--model') === -1 || args.indexOf('--model') < args.indexOf('--'));
  assert.ok(!args.includes('--ignore-rules'), 'write runs keep the user\'s exec-policy rules');
  assert.equal(expectConversationId, 'thread-1');
  if (process.platform === 'win32') assert.ok(args.includes('windows.sandbox="unelevated"'));
  const err = cliErrorOf(() => getProvider('codex').buildArgs(baseInput({ effort: 'max' })));
  assert.equal(err.exitCode, EXIT.USAGE_ERROR);
});

test('codex read-only runs ignore exec-policy rules and ask for the Windows sandbox on native Windows', () => {
  const { args } = getProvider('codex').buildArgs(baseInput());
  assert.ok(args.includes('--ignore-rules'));
  assert.ok(args.indexOf('--ignore-rules') < args.lastIndexOf('-'));
  assert.equal(args.includes('windows.sandbox="unelevated"'), process.platform === 'win32');
  assert.deepEqual(getProvider('codex').requiredHelpFlagsByMode?.['read-only'], ['--ignore-rules']);
});

test('a resume id that looks like a flag never reaches provider argv', () => {
  for (const id of ['codex', 'gemini', 'copilot', 'opencode']) {
    for (const resume of ['--dangerously-bypass-approvals-and-sandbox', '-x', 'a b', '']) {
      const err = cliErrorOf(() => getProvider(id).buildArgs(baseInput({ resume: resume || ' ' })));
      assert.equal(err.exitCode, EXIT.USAGE_ERROR, `${id} refuses ${JSON.stringify(resume)}`);
    }
  }
});

test('resume ids are passed after -- or in --flag=value form', () => {
  const resume = '0f8fad5b-d9cb-469f-a165-70867728950e';
  assert.deepEqual(getProvider('codex').buildArgs(baseInput({ resume })).args.slice(-3), ['--', resume, '-']);
  const gemini = getProvider('gemini').buildArgs(baseInput({ resume })).args;
  assert.ok(gemini.includes(`--resume=${resume}`));
  assert.ok(!gemini.includes('--resume'));
  assert.ok(getProvider('copilot').buildArgs(baseInput({ resume })).args.includes(`--resume=${resume}`));
  const opencode = getProvider('opencode').buildArgs(baseInput({ resume })).args;
  assert.ok(opencode.includes(`--session=${resume}`));
  assert.ok(!opencode.includes('--session'));
});

test('gemini read-only runs write an admin-tier policy that allows only read tools', () => {
  const input = baseInput();
  const { args, env, stdin } = getProvider('gemini').buildArgs(input);
  assert.equal(args[args.indexOf('--approval-mode') + 1], 'default');
  const policyDir = args[args.indexOf('--admin-policy') + 1];
  const policy = fs.readFileSync(path.join(policyDir, 'read-only.toml'), 'utf8');
  assert.match(policy, /toolName = "\*"\ndecision = "deny"/);
  assert.match(policy, /"read_file"/);
  assert.doesNotMatch(policy, /write_file|run_shell_command|web_fetch/);
  assert.ok(!args.includes('plan'), 'plan mode is not used');
  assert.equal(env.GEMINI_SANDBOX, 'false');
  assert.equal(env.GEMINI_API_KEY, '');
  assert.equal(stdin, input.prompt);
  const withUrl = getProvider('gemini').buildArgs(baseInput({ allowUrl: true }));
  const urlPolicy = fs.readFileSync(path.join(withUrl.args[withUrl.args.indexOf('--admin-policy') + 1], 'read-only.toml'), 'utf8');
  assert.match(urlPolicy, /"web_fetch"/);
});

test('every provider removes loader, git, ripgrep, shell start-up and sandbox variables from the child environment', () => {
  const ambient = {
    PATH: process.env.PATH ?? '',
    LD_PRELOAD: '/tmp/x.so', LD_LIBRARY_PATH: '/tmp', DYLD_INSERT_LIBRARIES: '/tmp/x.dylib',
    RIPGREP_CONFIG_PATH: '/tmp/rgrc', GIT_DIR: '/tmp/git', GIT_CONFIG_GLOBAL: '/tmp/gitconfig', GIT_SSH_COMMAND: 'x',
    BASH_ENV: '/tmp/bashrc', ENV: '/tmp/shrc', SANDBOX: '1', SANDBOX_FLAGS: '-v /:/host', SEATBELT_PROFILE: 'permissive-open',
    APP_MODE: 'dev',
  };
  for (const id of ['codex', 'gemini', 'copilot', 'opencode']) {
    const env = buildProviderEnv(getProvider(id).scrubEnvKeys, ambient);
    for (const key of Object.keys(ambient).filter((k) => k !== 'PATH' && k !== 'APP_MODE')) {
      assert.ok(!(key in env), `${id} keeps ${key}`);
    }
    assert.equal(env.APP_MODE, 'dev');
  }
  const gemini = buildProviderEnv(getProvider('gemini').scrubEnvKeys, { BUILD_SANDBOX: '1', GEMINI_SANDBOX_PROXY_COMMAND: 'x', GEMINI_SANDBOX_IMAGE: 'y' });
  assert.deepEqual(Object.keys(gemini).filter((k) => /SANDBOX/.test(k)), []);
});

test('gemini write runs use auto_edit inside the CLI sandbox', () => {
  const { args, env } = getProvider('gemini').buildArgs(baseInput({ mode: 'workspace-write' }));
  assert.equal(args[args.indexOf('--approval-mode') + 1], 'auto_edit');
  assert.ok(args.includes('--sandbox'));
  assert.ok(!args.includes('yolo'));
  assert.equal(env.GEMINI_SANDBOX, 'true');
});

test('copilot read-only runs expose only read tools and deny write, shell and memory', () => {
  const built = getProvider('copilot').buildArgs(baseInput());
  assert.ok(built.args.includes('--available-tools=view,grep,glob'));
  assert.ok(built.args.includes('--deny-tool=write,shell,memory'));
  assert.ok(built.args.includes('--no-ask-user'));
  assert.ok(!built.args.some((a) => a.startsWith('--allow-all')));
  assert.ok(built.args.some((a) => a.startsWith('--session-id=')));
  assert.equal(built.presetConversationId, built.args.find((a) => a.startsWith('--session-id=')).slice('--session-id='.length));
  assert.equal(built.env.COPILOT_ALLOW_ALL, '');
  const write = getProvider('copilot').buildArgs(baseInput({ mode: 'workspace-write' }));
  assert.ok(write.args.includes('--sandbox'));
  assert.ok(write.args.includes('--allow-tool=write,shell'));
  const long = cliErrorOf(() => getProvider('copilot').buildArgs(baseInput({ prompt: 'x'.repeat(30000) })));
  assert.equal(long.exitCode, EXIT.USAGE_ERROR);
});

test('opencode refuses workspace-write and runs read-only with deny-by-default policies', () => {
  const adapter = getProvider('opencode');
  assert.equal(adapter.modes['workspace-write'].supported, false);
  const err = cliErrorOf(() => adapter.buildArgs(baseInput({ mode: 'workspace-write' })));
  assert.equal(err.exitCode, EXIT.AUTO_UNAVAILABLE);
  const { args, env } = adapter.buildArgs(baseInput({ prompt: '--help me' }));
  assert.deepEqual(args.slice(0, 4), ['run', '--standalone', '--format', 'json']);
  assert.equal(args.at(-1), ' --help me');
  assert.ok(!args.includes('--auto'));
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  assert.deepEqual(config.policies[0], { action: 'tool.use', resource: '*', effect: 'deny' });
  assert.deepEqual(config.policies.slice(1).map((p) => p.resource), ['read:*', 'glob:*', 'grep:*']);
  assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
});

test('codex stream events map to init, tool, text and result', () => {
  const { events, summary } = parseAll('codex', [
    { type: 'thread.started', thread_id: 't-1' },
    { type: 'item.started', item: { id: 'i0', type: 'command_execution', command: 'ls', status: 'in_progress' } },
    { type: 'item.completed', item: { id: 'i0', type: 'command_execution', command: 'ls', status: 'completed' } },
    { type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: 'rm x', status: 'declined' } },
    { type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: 'OK' } },
    { type: 'turn.completed', usage: { input_tokens: 1 } },
  ]);
  assert.deepEqual(events.map((e) => e.kind), ['init', 'tool', 'tool', 'tool', 'text', 'result']);
  assert.equal(events[1].state, 'ACTIVE');
  assert.equal(events[2].state, 'DONE');
  assert.equal(events[3].state, 'DENIED');
  assert.equal(summary.conversationId, 't-1');
  assert.equal(summary.response, 'OK');
  assert.equal(summary.resultOk, true);
  assert.equal(summary.deniedActions.length, 1);
  assert.equal(getProvider('codex').isMutatingTool('file_change'), true);
  assert.equal(getProvider('codex').isMutatingTool('command_execution'), false);
});

test('gemini stream events join deltas and record policy denials', () => {
  const { events, summary } = parseAll('gemini', [
    { type: 'init', session_id: 's-1', model: 'flash-lite' },
    { type: 'tool_use', tool_name: 'run_shell_command', tool_id: 'c1', parameters: { command: 'rm x' } },
    { type: 'tool_result', tool_id: 'c1', status: 'error', error: { type: 'policy_violation', message: 'Tool execution denied by policy.' } },
    { type: 'message', role: 'assistant', content: 'O', delta: true },
    { type: 'message', role: 'assistant', content: 'K', delta: true },
    { type: 'result', status: 'success', stats: { total_tokens: 3 } },
  ]);
  assert.equal(events[0].kind, 'init');
  assert.equal(events[2].state, 'DENIED');
  assert.equal(summary.response, 'OK');
  assert.deepEqual(summary.deniedActions, ['run_shell_command']);
  assert.equal(summary.model, 'flash-lite');
  assert.equal(getProvider('gemini').isMutatingTool('exit_plan_mode'), true);
  assert.equal(getProvider('gemini').stderrGuard.test('Warning: Ignoring --admin-policy because system policies exist'), true);
});

test('copilot stream events follow the session event names', () => {
  const { events, summary } = parseAll('copilot', [
    { type: 'session.start', data: { sessionId: 'c-1', selectedModel: 'gpt-5-mini' } },
    { type: 'tool.execution_start', data: { toolCallId: 'k1', toolName: 'bash', arguments: { command: 'rm x' } } },
    { type: 'tool.execution_complete', data: { toolCallId: 'k1', success: false, error: { message: 'Permission denied and could not request permission from user' } } },
    { type: 'assistant.message', data: { content: 'OK' } },
  ]);
  assert.deepEqual(events.map((e) => e.kind), ['init', 'tool', 'tool', 'text']);
  assert.equal(events[2].state, 'DENIED');
  assert.equal(summary.response, 'OK');
  assert.equal(summary.model, 'gpt-5-mini');
  assert.deepEqual(summary.deniedActions, ['bash']);
});

test('opencode JSON parts and the auto-reject notice are parsed', () => {
  const { events, summary } = parseAll('opencode', [
    { type: 'step_start', sessionID: 'ses_1', part: {} },
    { type: 'tool_use', sessionID: 'ses_1', part: { id: 'p1', tool: 'read', state: { status: 'completed', input: { filePath: 'a' } } } },
    { type: 'text', sessionID: 'ses_1', part: { text: 'OK' } },
    { type: 'step_finish', sessionID: 'ses_1', part: { tokens: { input: 1 }, cost: 0 } },
  ], ['permission requested: bash (rm x); auto-rejecting']);
  assert.equal(events[0].kind, 'init');
  assert.equal(events[1].state, 'DONE');
  assert.equal(summary.response, 'OK');
  assert.deepEqual(summary.deniedActions, ['bash']);
  assert.equal(summary.resultSeen, false);
});

test('provider outcomes classify into the shared exit codes', () => {
  const codex = getProvider('codex');
  assert.equal(classifyProviderOutcome(codex, runState(), { parsedSchema: null, readOnly: true }).exitCode, EXIT.SUCCESS);
  const failed = (msg) => runState({
    childExitCode: 1,
    result: { ...runState().result, status: 'ERROR', response: null, error: msg },
    streamErrors: [msg],
  });
  assert.equal(classifyProviderOutcome(codex, failed('unexpected status 401 Unauthorized'), { parsedSchema: null, readOnly: true }).exitCode, EXIT.AUTH_REQUIRED);
  assert.equal(classifyProviderOutcome(codex, failed("You've hit your usage limit."), { parsedSchema: null, readOnly: true }).exitCode, EXIT.QUOTA_EXHAUSTED);
  assert.equal(classifyProviderOutcome(codex, runState({ readOnlyViolation: { tool: 'file_change' } }), { parsedSchema: null, readOnly: true }).exitCode, EXIT.PERMISSION_DENIED);
  assert.equal(classifyProviderOutcome(codex, runState({ resumeMismatch: { expected: 'a', actual: 'b' } }), { parsedSchema: null, readOnly: true }).exitCode, EXIT.USAGE_ERROR);
  assert.equal(classifyProviderOutcome(codex, runState({ guardTripped: 'Ignoring --admin-policy' }), { parsedSchema: null, readOnly: true }).exitCode, EXIT.AUTO_UNAVAILABLE);
  assert.equal(classifyProviderOutcome(codex, runState({ canceled: true }), { parsedSchema: null, readOnly: true }).exitCode, EXIT.CANCELED);
  assert.equal(classifyProviderOutcome(codex, runState({ timedOut: true, timeoutKind: 'stall' }), { parsedSchema: null, readOnly: true }).exitCode, EXIT.TIMEOUT);
  const empty = runState({ result: { ...runState().result, response: null } });
  assert.equal(classifyProviderOutcome(codex, empty, { parsedSchema: null, readOnly: true }).exitCode, EXIT.EMPTY_RESPONSE);
  const denied = runState({ result: { ...runState().result, denied_actions: ['bash: rm x'] } });
  assert.equal(classifyProviderOutcome(codex, denied, { parsedSchema: null, readOnly: true }).exitCode, EXIT.PERMISSION_DENIED);
  const gemini = getProvider('gemini');
  assert.equal(classifyProviderOutcome(gemini, failed('FatalSandboxError: Missing sandbox command'), { parsedSchema: null, readOnly: false }).exitCode, EXIT.AUTO_UNAVAILABLE);
  assert.equal(classifyProviderOutcome(gemini, runState({ loginPrompt: 'Enter the authorization code:' }), { parsedSchema: null, readOnly: true }).exitCode, EXIT.AUTH_REQUIRED);
  // The CLI's reported error decides before unrelated stderr lines.
  const modelWithNoise = {
    ...failed("The 'gpt-5.4-mini' model is not supported when using Codex with a ChatGPT account. code: model_not_found"),
    stderr: 'mcp server docs: unexpected status 401 Unauthorized',
  };
  assert.equal(classifyProviderOutcome(codex, modelWithNoise, { parsedSchema: null, readOnly: true }).exitCode, EXIT.MODEL_UNAVAILABLE);
});

test('provider environments drop ambient credentials and bypass switches', () => {
  const ambient = {
    PATH: process.env.PATH ?? '',
    OPENAI_API_KEY: 'k', CODEX_API_KEY: 'k', GEMINI_API_KEY: 'k', GH_TOKEN: 't',
    COPILOT_ALLOW_ALL: '1', COPILOT_PROVIDER_BASE_URL: 'http://x', OPENCODE_PERMISSION: '{"*":"allow"}',
    KEEP_ME: '1',
  };
  for (const id of ['codex', 'gemini', 'copilot', 'opencode']) {
    const adapter = getProvider(id);
    const env = buildProviderEnv(adapter.scrubEnvKeys, ambient);
    assert.equal(env.KEEP_ME, '1');
    assert.equal(env.GEMINI_API_KEY, undefined, `${id} keeps GEMINI_API_KEY`);
    assert.ok(detectProviderAmbientEnv(adapter.scrubEnvKeys, ambient).length > 0);
  }
  assert.equal(buildProviderEnv(getProvider('codex').scrubEnvKeys, ambient).OPENAI_API_KEY, undefined);
  const copilotEnv = buildProviderEnv(getProvider('copilot').scrubEnvKeys, ambient);
  assert.equal(copilotEnv.GH_TOKEN, undefined);
  assert.equal(copilotEnv.COPILOT_ALLOW_ALL, undefined);
  assert.equal(copilotEnv.COPILOT_PROVIDER_BASE_URL, undefined);
  assert.equal(buildProviderEnv(getProvider('opencode').scrubEnvKeys, ambient).OPENCODE_PERMISSION, undefined);
});

test('binary resolution never runs a .cmd shim and follows the npm package entry instead', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-shim-'));
  try {
    const spec = { id: 'codex', displayName: 'Codex CLI', binEnvVar: 'CODEX_BIN', binName: 'codex', packageName: '@openai/codex' };
    fs.writeFileSync(path.join(dir, 'codex.cmd'), '@echo off\r\n');
    const shimOnly = cliErrorOf(() => resolveProviderBinary(spec, { env: { PATH: dir }, platform: 'win32' }));
    assert.equal(shimOnly.exitCode, EXIT.AGY_MISSING);
    const pkgDir = path.join(dir, 'node_modules', '@openai', 'codex');
    fs.mkdirSync(path.join(pkgDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@openai/codex', bin: { codex: 'bin/codex.js' } }));
    fs.writeFileSync(path.join(pkgDir, 'bin', 'codex.js'), '');
    const resolved = resolveProviderBinary(spec, { env: { PATH: dir }, platform: 'win32' });
    assert.equal(resolved.command, process.execPath);
    assert.equal(path.basename(resolved.prefixArgs[0]), 'codex.js');
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@openai/codex', bin: { codex: '../../../outside.js' } }));
    assert.equal(resolveNpmPackageBin(dir, '@openai/codex', 'codex', 'win32'), null);
    const viaEnv = cliErrorOf(() => resolveProviderBinary(spec, { env: { CODEX_BIN: path.join(dir, 'codex.cmd') }, platform: 'win32' }));
    assert.match(viaEnv.message, /cannot be a \.cmd/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('codex approval-review, hook-trust, project-trust, worktree and access-program flags are refused', () => {
  const added = ['--approve-for-me', '--dangerously-bypass-hook-trust', '--trust', '--worktree', '--cyber-access-program'];
  for (const flag of [...added, '--full-auto']) {
    assert.ok(forbiddenFlagProviders(flag).includes('codex'), `${flag} not listed for codex`);
    const err = cliErrorOf(() => parseRunArgs(['--prompt', 'x', '--provider', 'codex', flag]));
    assert.equal(err.exitCode, EXIT.USAGE_ERROR, flag);
    assert.match(err.message, /Forbidden flag/);
  }
  for (const mode of ['read-only', 'workspace-write']) {
    const { args } = getProvider('codex').buildArgs(baseInput({ mode, model: 'gpt-5.4-mini', resume: '0f8fad5b-d9cb-469f-a165-70867728950e' }));
    for (const flag of [...added, '--full-auto', '--dangerously-bypass-approvals-and-sandbox']) {
      assert.ok(!args.includes(flag), `${mode} run passes ${flag}`);
    }
  }
});

test('the Mod refuses every long flag the provider forbidden lists name', () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'register.mjs'), 'utf8');
  const block = /const FORBIDDEN_ARG_FLAGS = new Set\(\[([\s\S]*?)\]\);/.exec(src)?.[1] ?? '';
  const modFlags = new Set([...block.matchAll(/'(--[^']+)'/g)].map((m) => m[1]));
  const listed = Object.values(PROVIDER_FORBIDDEN_FLAGS).flat()
    .filter((flag) => flag.startsWith('--') && forbiddenFlagProviders(flag).length > 0);
  assert.deepEqual(listed.filter((flag) => !modFlags.has(flag)), []);
});

test('a dynamic loader error is classified as a CLI that could not start', () => {
  const loaderText = 'codex: error while loading shared libraries: libssl.so.3: cannot open shared object file: No such file or directory';
  const notStarted = runState({ childExitCode: 127, result: null, conversationId: null, stderr: `${loaderText}\n` });
  const outcome = classifyProviderOutcome(getProvider('codex'), notStarted, { parsedSchema: null, readOnly: true });
  assert.equal(outcome.exitCode, EXIT.AGY_MISSING);
  assert.equal(outcome.status, 'AGY_MISSING');
  assert.match(outcome.error, /libssl\.so\.3/);
  assert.match(outcome.error, /LD_\*, DYLD_\*, RIPGREP_\*, GIT_\*/);
  assert.match(outcome.error, /Hint: Fix the CLI's installation/);
  const dyld = 'dyld[4242]: Library not loaded: @rpath/libgit2.dylib\n  Referenced from: /opt/bin/opencode';
  assert.match(dynamicLoaderError('opencode', dyld) ?? '', /Library not loaded: @rpath\/libgit2\.dylib/);
  assert.equal(dynamicLoaderError('codex', 'error: unexpected argument --foo'), null);
  // A tool the agent ran printing the loader's error does not change a finished turn.
  const toolNoise = runState({ stderr: `${loaderText}\n`, toolActionsSeen: 2 });
  assert.equal(classifyProviderOutcome(getProvider('codex'), toolNoise, { parsedSchema: null, readOnly: true }).exitCode, EXIT.SUCCESS);

  const agy = classifyOutcome({
    initMissing: true, childExitCode: 127, result: null, stderr: 'agy: error while loading shared libraries: libsecret-1.so.0: cannot open shared object file\n',
  });
  assert.equal(agy.exitCode, EXIT.AGY_MISSING);
  assert.match(agy.error, /--contain bwrap start agy with an allowlisted environment that has no LD_\* or DYLD_\*/);
  assert.match(agy.error, /must start without LD_LIBRARY_PATH/);
});

test('codex model_not_in_accessible_catalog is MODEL_UNAVAILABLE with an account hint', () => {
  const codex = getProvider('codex');
  const msg = "unexpected status 400 Bad Request: {\"detail\":\"The 'gpt-5.4' model is not available for this account.\",\"code\":\"model_not_in_accessible_catalog\"}";
  const failed = runState({ childExitCode: 1, result: { ...runState().result, status: 'ERROR', response: null, error: msg }, streamErrors: [msg] });
  const outcome = classifyProviderOutcome(codex, failed, { parsedSchema: null, readOnly: true });
  assert.equal(outcome.exitCode, EXIT.MODEL_UNAVAILABLE);
  assert.match(outcome.error, /Hint: The signed-in Codex account cannot use this model/);
  assert.match(outcome.error, /models --provider codex/);
  assert.equal(codex.classifyError('{"code":"model_not_in_accessible_catalog"}'), 'model');
});

test('codex model listing keeps the catalog entries its picker shows', () => {
  const raw = JSON.stringify({ models: [
    { slug: 'gpt-6-sol', visibility: 'list' },
    { slug: 'codex-auto-review', visibility: 'hide' },
    { slug: 'gpt-6-luna' },
  ] });
  assert.deepEqual(getProvider('codex').parseModels?.(raw), ['gpt-6-sol', 'gpt-6-luna']);
  assert.equal(getProvider('codex').modelsCatalog?.accountChecked, false);
});

test('a standalone codex reached through a linked bin directory on PATH resolves as a native executable', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-standalone-')));
  try {
    const exeName = process.platform === 'win32' ? 'codex.exe' : 'codex';
    const release = path.join(dir, 'home', '.codex', 'packages', 'standalone', 'releases', '0.174.0', 'bin');
    fs.mkdirSync(release, { recursive: true });
    fs.writeFileSync(path.join(release, exeName), '');
    fs.chmodSync(path.join(release, exeName), 0o755);
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const current = path.join(dir, 'home', '.codex', 'packages', 'standalone', 'current');
    fs.symlinkSync(path.dirname(release), current, linkType);
    const programs = path.join(dir, 'Programs', 'OpenAI', 'Codex');
    fs.mkdirSync(programs, { recursive: true });
    const linkedBin = path.join(programs, 'bin');
    fs.symlinkSync(path.join(current, 'bin'), linkedBin, linkType);
    // An npm shim later on PATH is never reached.
    const npmDir = path.join(dir, 'npm');
    fs.mkdirSync(npmDir);
    fs.writeFileSync(path.join(npmDir, 'codex.cmd'), '@echo off\r\n');
    const delim = process.platform === 'win32' ? ';' : ':';
    const resolved = resolveProviderBinary(
      { id: 'codex', displayName: 'Codex', binEnvVar: 'CODEX_BIN', binName: 'codex', packageName: '@openai/codex' },
      { env: { PATH: [linkedBin, npmDir].join(delim) } },
    );
    assert.deepEqual(resolved.prefixArgs, []);
    assert.equal(path.basename(resolved.command), exeName);
    assert.equal(fs.realpathSync(resolved.command), fs.realpathSync(path.join(release, exeName)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
