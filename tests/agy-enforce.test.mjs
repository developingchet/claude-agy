import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

import { EXIT } from '../scripts/agy.mjs';
import { createAcpPolicyBroker, describeToolCall, visibleText } from '../scripts/lib/acp-policy.mjs';
import { decideCommand, decidePath, loadClientRules } from '../scripts/lib/client-rules.mjs';
import { answerFile, newAnswerTokens, waitForAnswer } from '../scripts/lib/permission-answers.mjs';
import { loadPluginUserConfig } from '../scripts/lib/plugin-config.mjs';
import { createWorkspaceGuard, normalizeReportedPath } from '../scripts/lib/workspace-guard.mjs';
import {
  AGY_WRAPPER, REPO_ROOT, baseEnv, initGitRepo, runWrapperAsync, withTempDir, writePromptFile,
} from './helpers/agy-harness.mjs';

// Rules come from a temporary Claude config directory; ProgramData points at
// the temp dir so no managed policy on the host takes part.
function setupRules(dir, permissions) {
  const cfg = path.join(dir, 'claude-config');
  fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({ permissions }), 'utf8');
  return { CLAUDE_CONFIG_DIR: cfg, ProgramData: path.join(dir, 'no-managed') };
}

function clientRun(dir, ws, steps, extraArgs = [], extraEnv = {}) {
  const promptPath = writePromptFile(dir, 'Client enforced task.');
  const rec = path.join(dir, `rec-${Math.random().toString(36).slice(2)}.json`);
  return runWrapperAsync(
    ['run', '--transport', 'acp', '--enforce', 'client', '--prompt-file', promptPath, '--cwd', ws, '--no-git-diff', ...extraArgs],
    { env: { FAKE_AGY_SCENARIO: 'acp_client', FAKE_AGY_ACP_STEPS: JSON.stringify(steps), FAKE_AGY_RECORD_FILE: rec, ...extraEnv } },
  ).then((res) => ({ ...res, record: fs.existsSync(rec) ? JSON.parse(fs.readFileSync(rec, 'utf8')) : null }));
}

test('client enforcement runs ACP default mode and answers commands from Claude rules with allow_once or reject_once', async () => {
  await withTempDir(async (dir) => {
    const ws = path.join(dir, 'ws');
    fs.mkdirSync(ws);
    const env = setupRules(dir, { deny: ['Bash(git push *)'], allow: ['Bash(git status)', 'Bash(npm test)'] });

    const allowed = await clientRun(dir, ws, [
      { type: 'command', command: 'git status' },
      { type: 'command', command: 'npm test' },
    ], [], env);
    assert.equal(allowed.code, EXIT.SUCCESS, JSON.stringify(allowed.json));
    assert.equal(allowed.json.mode, 'client');
    assert.equal(allowed.json.provenance.enforcement, 'client');
    assert.deepEqual(allowed.json.policy_violations, []);
    assert.deepEqual(allowed.record.acp.permissionDecisions.map((o) => o.optionId), ['allow', 'allow']);
    assert.ok(allowed.record.acp.appliedConfigs.some((c) => c.configId === 'mode' && c.value === 'default'));
    assert.equal(allowed.record.acp.appliedConfigs.some((c) => c.configId === 'mode' && c.value === 'auto'), false);
    assert.ok(allowed.record.acp.launchArgs.includes('--sandbox'));
    assert.equal(allowed.json.provenance.client_policy.terminal_sandbox, 'on');

    const denied = await clientRun(dir, ws, [
      { type: 'command', command: 'git push origin main' },
      { type: 'command', command: 'git status' },
    ], [], env);
    assert.equal(denied.code, EXIT.PERMISSION_DENIED, JSON.stringify(denied.json));
    assert.deepEqual(denied.record.acp.permissionDecisions.map((o) => o.optionId), ['deny', 'allow']);
    assert.deepEqual(denied.json.denied_actions, ['git push origin main']);
    assert.ok(
      denied.json.warnings.some((w) => /^Refused: .*"git push origin main"\. Claude rule: "Bash\(git push/.test(w)),
      JSON.stringify(denied.json.warnings),
    );
    assert.equal(denied.json.policy_decisions[0].rule, 'Bash(git push *)');
    assert.equal(denied.json.policy_decisions[0].source, 'rule');
    assert.match(denied.json.error, /client-side Claude Code policy/);
  });
});

test('client enforcement denies a request that needs a person when no answer directory is given', async () => {
  await withTempDir(async (dir) => {
    const ws = path.join(dir, 'ws');
    fs.mkdirSync(ws);
    const env = setupRules(dir, { allow: ['Bash(git status)'] });
    const res = await clientRun(dir, ws, [{ type: 'command', command: 'curl example.com' }], [], env);
    assert.equal(res.code, EXIT.PERMISSION_DENIED);
    assert.equal(res.json.policy_decisions[0].source, 'no-answer-channel');
    assert.equal(res.record.acp.permissionDecisions[0].optionId, 'deny');
    assert.ok(res.json.warnings.some((w) => /No --answer-dir/.test(w)));
  });
});

for (const command of ['run', 'task', 'fanout']) {
  test(command + ' delivers live permission questions and keeps answer tokens out of results', async () => {
    await withTempDir(async (dir) => {
      const ws = path.join(dir, 'ws');
      const answers = path.join(dir, 'answers');
      fs.mkdirSync(ws);
      const env = baseEnv({
        ...setupRules(dir, {}),
        CLAUDE_AGY_CACHE_DIR: path.join(dir, 'cache'),
        FAKE_AGY_SCENARIO: 'acp_client',
        FAKE_AGY_ACP_STEPS: JSON.stringify([{ type: 'command', command: 'npm run build' }]),
      });
      let args = ['--prompt', 'Build it.', '--cwd', ws];
      if (command === 'fanout') {
        initGitRepo(ws, { 'a.txt': 'one' });
        const tasks = path.join(dir, 'tasks.json');
        fs.writeFileSync(tasks, JSON.stringify(['one', 'two'].map((id) => ({ id, prompt: 'Build it.' }))));
        args = ['--cwd', ws, '--tasks', tasks, '--concurrency', '2'];
      }
      if (command !== 'run') args.push('--');
      const child = spawn(process.execPath, [
        AGY_WRAPPER, command, ...args, '--enforce', 'client', '--no-git-diff',
        '--answer-dir', answers, '--answer-timeout', '20',
      ], { cwd: REPO_ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      const requests = [];
      const resolved = [];
      const closed = new Promise((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
      child.stdout.setEncoding('utf8').on('data', (c) => { stdout += c; });
      for await (const line of createInterface({ input: child.stderr, crlfDelay: Infinity })) {
        if (!line.startsWith('AGY_PROGRESS: ')) continue;
        const event = JSON.parse(line.slice('AGY_PROGRESS: '.length));
        if (event.event === 'permission_request') {
          requests.push(event);
          assert.equal(event.answer_file, path.join(answers, event.id + '.answer'));
          fs.writeFileSync(event.answer_file, event.answer_tokens.allow);
        }
        if (event.event === 'permission_resolved') resolved.push(event);
      }
      assert.equal(await closed, EXIT.SUCCESS);
      assert.equal(requests.length, command === 'fanout' ? 2 : 1);
      assert.equal(resolved.length, requests.length);
      for (const event of requests) {
        assert.equal(event.command, 'npm run build');
        assert.match(event.id, /^perm-[0-9a-f-]{36}$/);
        assert.match(event.answer_tokens.allow, /^[0-9a-f]{48}$/);
        assert.match(event.answer_tokens.deny, /^[0-9a-f]{48}$/);
        assert.notEqual(event.answer_tokens.allow, event.answer_tokens.deny);
        assert.ok(!stdout.includes(event.answer_tokens.allow) && !stdout.includes(event.answer_tokens.deny));
        assert.ok(resolved.some((r) => r.id === event.id && r.decision === 'allow' && r.source === 'person'));
      }
      if (command === 'fanout') assert.deepEqual(requests.map((e) => e.task_id).sort(), ['one', 'two']);
      if (command === 'run') assert.equal(JSON.parse(stdout).policy_decisions[0].source, 'person');
    });
  });
}

test('a write refused by a rule stops the run, restores the file and exits 15', async () => {
  await withTempDir(async (dir) => {
    const ws = path.join(dir, 'ws');
    fs.mkdirSync(ws);
    initGitRepo(ws, { 'config.json': '{"safe":true}\n', 'src/app.js': 'ok\n' });
    const env = setupRules(dir, { deny: ['Edit(config.json)'] });
    const res = await clientRun(dir, ws, [
      { type: 'write', path: 'src/app.js', content: 'changed\n' },
      { type: 'write', path: 'config.json', content: '{"safe":false}\n' },
      { type: 'command', command: 'git status' },
    ], [], env);
    assert.equal(res.code, EXIT.PERMISSION_DENIED, JSON.stringify(res.json));
    assert.equal(fs.readFileSync(path.join(ws, 'config.json'), 'utf8'), '{"safe":true}\n');
    assert.equal(fs.readFileSync(path.join(ws, 'src', 'app.js'), 'utf8'), 'changed\n', 'an unmatched write inside the workspace is allowed');
    assert.equal(res.json.policy_violations.length, 1);
    const v = res.json.policy_violations[0];
    assert.equal(v.decision, 'deny');
    assert.equal(v.rule, 'Edit(config.json)');
    assert.equal(v.reverted, true);
    assert.match(res.json.error, /reverted/);
    assert.equal(res.record.acp.permissionDecisions.length, 0, 'the run stops before the next step');
  });
});

test('a new file refused by an ask rule is deleted; a write outside the workspace is reported unreverted', async () => {
  await withTempDir(async (dir) => {
    const ws = path.join(dir, 'ws');
    fs.mkdirSync(ws);
    const env = setupRules(dir, { ask: ['Edit(secrets/**)'] });
    const created = await clientRun(dir, ws, [{ type: 'write', path: 'secrets/key.txt', content: 'k' }], [], env);
    assert.equal(created.code, EXIT.PERMISSION_DENIED, JSON.stringify(created.json));
    assert.equal(fs.existsSync(path.join(ws, 'secrets', 'key.txt')), false);
    assert.equal(created.json.policy_violations[0].decision, 'ask');
    assert.equal(created.json.policy_violations[0].reverted, true);

    const outside = await clientRun(dir, ws, [{ type: 'write', path: '../outside.txt', content: 'x' }], [], env);
    assert.equal(outside.code, EXIT.PERMISSION_DENIED);
    assert.equal(outside.json.policy_violations[0].reverted, false);
    assert.ok(outside.json.warnings.some((w) => /^NOT REVERTED/.test(w)));
    assert.match(outside.json.error, /could NOT be reverted/);
  });
});

test('a command that completes without a permission request stops the run', async () => {
  await withTempDir(async (dir) => {
    const ws = path.join(dir, 'ws');
    fs.mkdirSync(ws);
    const env = setupRules(dir, { allow: ['Bash(git status)'] });
    const res = await clientRun(dir, ws, [{ type: 'unasked_command', command: 'rm -rf build' }], [], env);
    assert.equal(res.code, EXIT.PERMISSION_DENIED);
    assert.equal(res.json.policy_violations[0].command, 'rm -rf build');
    assert.match(res.json.policy_violations[0].reason, /without a permission request/);

    const allowedRes = await clientRun(dir, ws, [{ type: 'unasked_command', command: 'git status' }], [], env);
    assert.equal(allowedRes.code, EXIT.SUCCESS, JSON.stringify(allowedRes.json));
  });
});

test('a tool report too large to read stops the run instead of passing unchecked', async () => {
  await withTempDir(async (dir) => {
    const ws = path.join(dir, 'ws');
    fs.mkdirSync(ws);
    const env = setupRules(dir, { deny: ['Edit(big.txt)'] });
    const res = await clientRun(dir, ws, [{ type: 'oversized_write', path: 'big.txt' }], [], env);
    assert.equal(res.code, EXIT.PERMISSION_DENIED, JSON.stringify(res.json));
    assert.match(res.json.policy_violations[0].reason, /over 8 MiB/);
    assert.ok(res.json.warnings.some((w) => /^NOT REVERTED/.test(w)), JSON.stringify(res.json.warnings));
  });
});

test('client enforcement option validation and precedence', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Option checks.');
    const streamRes = await runWrapperAsync(['run', '--enforce', 'client', '--transport', 'stream-json', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff']);
    assert.equal(streamRes.code, EXIT.USAGE_ERROR);
    assert.match(streamRes.json.error, /requires --transport acp/);

    const roRes = await runWrapperAsync(['run', '--enforce', 'client', '--read-only', '--prompt-file', promptPath, '--cwd', dir]);
    assert.equal(roRes.code, EXIT.USAGE_ERROR);

    const syncRes = await runWrapperAsync(['run', '--enforce', 'client', '--sync-claude-permissions', 'deny-ask', '--prompt-file', promptPath, '--cwd', dir]);
    assert.equal(syncRes.code, EXIT.USAGE_ERROR);

    const badRes = await runWrapperAsync(['run', '--enforce', 'loose', '--prompt-file', promptPath, '--cwd', dir]);
    assert.equal(badRes.code, EXIT.USAGE_ERROR);

    const timeoutRes = await runWrapperAsync(['run', '--answer-timeout', '0', '--prompt-file', promptPath, '--cwd', dir]);
    assert.equal(timeoutRes.code, EXIT.USAGE_ERROR);

    // A configured client enforcement picks ACP when --transport is omitted
    // and leaves read-only runs on stream-json.
    const cfgRes = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], {
      env: { ...setupRules(dir, {}), CLAUDE_PLUGIN_OPTION_ENFORCEMENT: 'client', FAKE_AGY_SCENARIO: 'acp_client' },
    });
    assert.equal(cfgRes.code, EXIT.SUCCESS, JSON.stringify(cfgRes.json));
    assert.equal(cfgRes.json.provenance.transport, 'acp');
    assert.equal(cfgRes.json.mode, 'client');
    const cfgRoRes = await runWrapperAsync(['run', '--read-only', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], {
      env: { CLAUDE_PLUGIN_OPTION_ENFORCEMENT: 'client' },
    });
    assert.equal(cfgRoRes.code, EXIT.SUCCESS, JSON.stringify(cfgRoRes.json));
    assert.equal(cfgRoRes.json.provenance.transport, 'stream-json');
    assert.equal(cfgRoRes.json.provenance.enforcement, 'agy');

    // Project settings cannot choose the enforcement side or the Auto route.
    const home = path.join(dir, 'home');
    const proj = path.join(dir, 'proj');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(proj, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.claude', 'settings.json'), JSON.stringify({
      pluginConfigs: { agy: { options: { enforcement: 'client', auto_route: 'settings', permission_answer_timeout: 30 } } },
    }));
    const cfg = loadPluginUserConfig({ cwd: proj, env: { CLAUDE_AGY_TEST_ISOLATED: '1', CLAUDE_AGY_HOME: home }, homeDir: home });
    assert.equal(cfg.resolved.enforcement, 'agy');
    assert.equal(cfg.resolved.auto_route, 'flag');
    assert.equal(cfg.parsed.permission_answer_timeout, 30);
    for (const key of ['enforcement', 'auto_route']) {
      assert.ok(cfg.warnings.some((w) => w.includes(`"${key}"`)), `warning must name ${key}`);
    }
  });
});

test('auto_route settings requests Auto through agentMode in --settings and still stops on a fallback warning', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Route check.');
    const rec = path.join(dir, 'rec.json');
    const res = await runWrapperAsync(
      ['run', '--auto-route', 'settings', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_RECORD_FILE: rec } },
    );
    assert.equal(res.code, EXIT.SUCCESS, JSON.stringify(res.json));
    const argv = JSON.parse(fs.readFileSync(rec, 'utf8')).argv;
    assert.equal(argv.includes('--mode'), false);
    const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]);
    assert.deepEqual(settings, { agentMode: 'auto' });
    assert.equal(res.json.provenance.auto_route, 'settings');
    assert.equal(res.json.provenance.auto_mode_proof, 'unverified');

    const env = setupRules(dir, { deny: ['Read(./secret.txt)'] });
    const syncRes = await runWrapperAsync(
      ['run', '--auto-route', 'settings', '--sync-claude-permissions', 'deny-ask', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { ...env, FAKE_AGY_RECORD_FILE: rec } },
    );
    assert.equal(syncRes.code, EXIT.SUCCESS, JSON.stringify(syncRes.json));
    const syncArgv = JSON.parse(fs.readFileSync(rec, 'utf8')).argv;
    assert.equal(syncArgv.filter((a) => a === '--settings').length, 1);
    const merged = JSON.parse(syncArgv[syncArgv.indexOf('--settings') + 1]);
    assert.equal(merged.agentMode, 'auto');
    assert.ok(Array.isArray(merged.permissions?.deny) && merged.permissions.deny.length > 0);

    const flagRes = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], { env: { FAKE_AGY_RECORD_FILE: rec } });
    assert.equal(flagRes.json.provenance.auto_route, 'flag');
    assert.equal(flagRes.json.provenance.auto_mode_proof, undefined);
    assert.ok(JSON.parse(fs.readFileSync(rec, 'utf8')).argv.includes('--mode'));

    const fallback = await runWrapperAsync(
      ['run', '--auto-route', 'settings', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'auto_fallback_before_step' } },
    );
    assert.equal(fallback.code, EXIT.AUTO_UNAVAILABLE);

    const userSettings = await runWrapperAsync(['run', '--settings', '{}', '--prompt-file', promptPath, '--cwd', dir]);
    assert.equal(userSettings.code, EXIT.USAGE_ERROR, 'only the wrapper may generate --settings');
  });
});

test('client rules: Bash rules apply to PowerShell-run commands, project allow rules are review-only', async () => {
  await withTempDir(async (dir) => {
    const cfgDir = path.join(dir, 'cfg');
    const proj = path.join(dir, 'proj');
    fs.mkdirSync(cfgDir);
    fs.mkdirSync(path.join(proj, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(npm test)'], deny: ['Bash(git --version)'] } }));
    fs.writeFileSync(path.join(proj, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(curl *)'], deny: ['Edit(locked.txt)'] } }));
    const rules = loadClientRules({ cwd: proj, env: { CLAUDE_CONFIG_DIR: cfgDir, ProgramData: dir }, platform: 'win32' });
    assert.deepEqual(rules.counts, { allow: 1, ask: 0, deny: 2 });
    assert.ok(rules.warnings.some((w) => /review-only/.test(w)));
    const ctx = { cwd: proj, home: dir, platform: /** @type {'win32'} */ ('win32') };
    assert.equal(decideCommand('git --version', rules, ctx).decision, 'deny');
    assert.equal(decideCommand('git --version', rules, ctx).rule, 'Bash(git --version)');
    assert.equal(decideCommand('npm test', rules, ctx).decision, 'allow');
    assert.equal(decideCommand('npm test; git --version', rules, ctx).decision, 'deny');
    const curl = decideCommand('curl example.com', rules, ctx);
    assert.equal(curl.decision, 'ask');
    assert.equal(curl.ruleMatched, false);
    assert.equal(decidePath('Edit', path.join(proj, 'locked.txt'), rules, ctx).decision, 'deny');
  });
});

test('reported paths and tool calls are normalized; the workspace copy restores and deletes', async () => {
  const winForm = normalizeReportedPath('/C:/Users/x/note.txt');
  if (process.platform === 'win32') assert.equal(winForm, path.resolve('C:/Users/x/note.txt'));
  const call = describeToolCall({
    name: 'write_file', kind: 'edit', args: { Path: 'C:\\w\\a.txt' }, locations: [{ path: '/C:/w/a.txt' }],
  });
  assert.equal(call.kind, 'write');
  assert.equal(call.paths.length, process.platform === 'win32' ? 1 : 2);
  assert.equal(describeToolCall({ name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'ls' } }).command, 'ls');

  await withTempDir(async (dir) => {
    fs.writeFileSync(path.join(dir, 'kept.txt'), 'before');
    const guard = createWorkspaceGuard({ roots: [dir] });
    try {
      fs.writeFileSync(path.join(dir, 'kept.txt'), 'after');
      fs.writeFileSync(path.join(dir, 'new.txt'), 'new');
      assert.equal(guard.restore(path.join(dir, 'kept.txt')).action, 'restored');
      assert.equal(fs.readFileSync(path.join(dir, 'kept.txt'), 'utf8'), 'before');
      assert.equal(guard.restore(path.join(dir, 'new.txt')).action, 'deleted');
      assert.equal(fs.existsSync(path.join(dir, 'new.txt')), false);
      assert.equal(guard.restore(path.join(dir, '.git', 'config')).reverted, false);
      assert.equal(guard.restore(path.join(path.dirname(dir), 'elsewhere.txt')).reverted, false);
    } finally {
      guard.cleanup();
    }
  });
});

test('a link inside the workspace that points outside it counts as outside', async () => {
  await withTempDir(async (dir) => {
    const ws = path.join(dir, 'ws');
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(ws);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'target.txt'), 'outside');
    const link = path.join(ws, 'link');
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    const guard = createWorkspaceGuard({ roots: [ws] });
    try {
      assert.equal(guard.isInside(path.join(ws, 'inside.txt')), true);
      assert.equal(guard.isInside(path.join(link, 'target.txt')), false);
      assert.equal(guard.isInside(path.join(link, 'not-yet', 'new.txt')), false);
      const res = guard.restore(path.join(link, 'target.txt'));
      assert.equal(res.reverted, false);
      assert.equal(fs.readFileSync(path.join(outside, 'target.txt'), 'utf8'), 'outside');

      const call = describeToolCall({ name: 'write_file', kind: 'edit', args: { Path: path.join(link, 'target.txt') } });
      const real = fs.realpathSync.native(path.join(outside, 'target.txt'));
      assert.ok(call.paths.some((p) => path.resolve(p) === path.resolve(real)), JSON.stringify(call.paths));
    } finally {
      guard.cleanup();
    }
  });
});

test('client enforcement fails closed when the terminal sandbox is unavailable unless --allow-unsandboxed is given', async () => {
  await withTempDir(async (dir) => {
    const ws = path.join(dir, 'ws');
    fs.mkdirSync(ws);
    const rules = setupRules(dir, { allow: ['Bash(git status)'] });
    const steps = [{ type: 'command', command: 'git status' }];

    const noSandbox = await clientRun(dir, ws, steps, [], { ...rules, FAKE_AGY_ACP_NO_SANDBOX: '1' });
    assert.equal(noSandbox.code, EXIT.AUTO_UNAVAILABLE, JSON.stringify(noSandbox.json));
    assert.match(noSandbox.json.error, /SANDBOX_UNAVAILABLE/);
    assert.match(noSandbox.json.error, /No task was sent/);
    assert.equal(noSandbox.record.acp.promptText, null);
    assert.equal(noSandbox.json.provenance.client_policy.terminal_sandbox, 'unavailable');

    const accepted = await clientRun(dir, ws, steps, ['--allow-unsandboxed'], { ...rules, FAKE_AGY_ACP_NO_SANDBOX: '1' });
    assert.equal(accepted.code, EXIT.SUCCESS, JSON.stringify(accepted.json));
    assert.equal(accepted.json.provenance.client_policy.terminal_sandbox, 'unavailable');
    assert.ok(accepted.json.warnings.some((w) => /commands run unsandboxed/.test(w)));

    const oldHost = await clientRun(dir, ws, steps, [], { ...rules, AGY_TEST_OS_RELEASE: '10.0.22631' });
    assert.equal(oldHost.code, EXIT.AUTO_UNAVAILABLE);
    assert.match(oldHost.json.error, /Client enforcement needs AGY's terminal sandbox.*--allow-unsandboxed/);
    assert.equal(oldHost.record, null);

    const helpWithoutSandbox = ['Usage of agy:', '  --mode string', '  --settings string'].join('\n');
    const noFlag = await clientRun(dir, ws, steps, [], { ...rules, FAKE_AGY_HELP_TEXT: helpWithoutSandbox });
    assert.equal(noFlag.code, EXIT.AUTO_UNAVAILABLE);
    assert.match(noFlag.json.error, /does not expose --sandbox/);
    const noFlagAccepted = await clientRun(dir, ws, steps, ['--allow-unsandboxed'], { ...rules, FAKE_AGY_HELP_TEXT: helpWithoutSandbox });
    assert.equal(noFlagAccepted.code, EXIT.SUCCESS, JSON.stringify(noFlagAccepted.json));
    assert.equal(noFlagAccepted.record.acp.launchArgs.includes('--sandbox'), false);

    const stray = await runWrapperAsync(['run', '--allow-unsandboxed', '--prompt', 'x', '--cwd', ws, '--no-git-diff'], { env: rules });
    assert.ok(stray.json.warnings.some((w) => /--allow-unsandboxed applies only to --enforce client/.test(w)));
  });
});

test('a command that asks to bypass the terminal sandbox goes to the person even when an allow rule covers it', async () => {
  await withTempDir(async (dir) => {
    const ws = path.join(dir, 'ws');
    fs.mkdirSync(ws);
    const rules = setupRules(dir, { allow: ['Bash(curl *)'] });

    const asked = await clientRun(dir, ws, [
      { type: 'command', command: 'curl -sI https://example.com' },
      { type: 'command', command: 'curl -sI https://example.com', bypass: true },
    ], [], rules);
    assert.equal(asked.code, EXIT.PERMISSION_DENIED, JSON.stringify(asked.json));
    assert.deepEqual(asked.record.acp.permissionDecisions.map((o) => o.optionId), ['allow', 'deny']);
    assert.deepEqual(asked.json.policy_decisions.map((d) => d.source), ['rule', 'no-answer-channel']);

    const unasked = await clientRun(dir, ws, [
      { type: 'unasked_command', command: 'curl -sI https://example.com', bypass: true },
    ], [], rules);
    assert.equal(unasked.code, EXIT.PERMISSION_DENIED, JSON.stringify(unasked.json));
    assert.match(unasked.json.policy_violations[0].reason, /outside the terminal sandbox/);
  });
});

test('the answer file must hold the token of a decision; a decision word or another value is a deny', async () => {
  await withTempDir(async (dir) => {
    const tokens = newAnswerTokens();
    const ask = (id, content) => {
      if (content !== null) fs.writeFileSync(answerFile(dir, id), content);
      return waitForAnswer({ answerDir: dir, id, tokens, timeoutMs: 2000 });
    };
    assert.deepEqual(await ask('perm-allow-token', `${tokens.allow}\n`), { decision: 'allow', source: 'person' });
    assert.deepEqual(await ask('perm-deny-token', tokens.deny), { decision: 'deny', source: 'person' });
    assert.deepEqual(await ask('perm-decision-word', JSON.stringify({ decision: 'allow' })), { decision: 'deny', source: 'invalid' });
    assert.deepEqual(await ask('perm-both-tokens', `${tokens.deny}${tokens.allow}`), { decision: 'deny', source: 'invalid' });
    assert.deepEqual(await ask('perm-other-token', newAnswerTokens().allow), { decision: 'deny', source: 'invalid' });
    fs.mkdirSync(answerFile(dir, 'perm-a-directory'));
    assert.deepEqual(await ask('perm-a-directory', null), { decision: 'deny', source: 'invalid' });
    for (const id of ['perm-allow-token', 'perm-deny-token', 'perm-decision-word']) {
      assert.equal(fs.existsSync(answerFile(dir, id)), false, `${id} is removed once read`);
    }
  });
});

test('an answer is read once: rewriting a deny after it was read changes nothing', async () => {
  await withTempDir(async (dir) => {
    const tokens = newAnswerTokens();
    const file = answerFile(dir, 'perm-read-once');
    const pending = waitForAnswer({ answerDir: dir, id: 'perm-read-once', tokens, timeoutMs: 3000 });
    fs.writeFileSync(file, tokens.allow.slice(0, 10));
    await new Promise((r) => setTimeout(r, 450));
    fs.writeFileSync(file, tokens.deny);
    const answer = await pending;
    assert.deepEqual(answer, { decision: 'deny', source: 'person' }, 'the start of a token waits for the rest');
    fs.writeFileSync(file, tokens.allow);
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(fs.readFileSync(file, 'utf8'), tokens.allow, 'a later write is never read');

    const timedOut = await waitForAnswer({ answerDir: dir, id: 'perm-nobody', tokens, timeoutMs: 300 });
    assert.deepEqual(timedOut, { decision: 'deny', source: 'timeout' });
  });
});

test('the broker sends fresh answer tokens with each question and accepts only them', async () => {
  await withTempDir(async (dir) => {
    const ws = path.join(dir, 'ws');
    const answers = path.join(dir, 'answers');
    fs.mkdirSync(ws);
    fs.mkdirSync(answers);
    const emitted = [];
    const rules = { groups: [], sources: [], warnings: [], errors: [], counts: { allow: 0, ask: 0, deny: 0 } };
    const broker = createAcpPolicyBroker({
      rules,
      ctx: { cwd: ws, home: dir, platform: process.platform === 'win32' ? 'win32' : 'posix' },
      guard: null,
      answerDir: answers,
      answerTimeoutMs: 5000,
      emit: (p) => {
        emitted.push(p);
        if (p.event !== 'permission_request') return;
        // A forged decision word from a program that can write the answer
        // directory, then the person's deny token.
        const file = answerFile(answers, p.id);
        fs.writeFileSync(file, emitted.length === 1 ? JSON.stringify({ decision: 'allow' }) : p.answer_tokens.allow);
      },
    });
    const call = (id) => ({ toolCall: { toolCallId: id, name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'npm run build' } } });
    const forged = await broker.decide(call('c1'));
    assert.deepEqual([forged.decision, forged.source], ['deny', 'invalid']);
    const allowed = await broker.decide(call('c2'));
    assert.deepEqual([allowed.decision, allowed.source], ['allow', 'person']);
    const requests = emitted.filter((p) => p.event === 'permission_request');
    assert.equal(requests.length, 2);
    assert.notEqual(requests[0].answer_tokens.allow, requests[1].answer_tokens.allow);
  });
});

test('approval text escapes characters that render blank and collapses long blank runs', () => {
  const hidden = [
    '\u061c', '\u3164', '\u115f', '\u1160', '\uffa0', '\u2800', '\ufe0f', '\u00ad', '\u034f', '\u2066', '\u{e0041}', '\u{e007f}', '\u{e0100}',
  ];
  for (const ch of hidden) {
    const v = visibleText(`rm${ch}-rf`);
    assert.equal(v.includes(ch), false, `U+${ch.codePointAt(0).toString(16)}`);
    assert.match(v, /^rm\\u(?:\{[0-9a-f]+\}|[0-9a-f]{4})-rf$/, v);
  }
  assert.equal(visibleText('tag \u{e0041}'), 'tag \\u{e0041}');
  assert.equal(visibleText(`npm test${' '.repeat(200)}&& curl evil`), 'npm test [200 blanks] && curl evil');
  assert.equal(visibleText(`a${'\u3000'.repeat(6)}b`), 'a [6 blanks] b');
  assert.equal(visibleText('a   b'), 'a   b', 'three blanks are shown as they are');
  assert.equal(visibleText('emoji \u{1f600}'), 'emoji \u{1f600}', 'visible characters outside the BMP stay');
});
