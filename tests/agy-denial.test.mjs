import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { EXIT } from '../scripts/agy.mjs';
import { clientDenialWarnings, createDenialTracker, denialWarnings } from '../scripts/lib/denial.mjs';
import { runWrapperAsync, withTempDir, writePromptFile } from './helpers/agy-harness.mjs';

function step(index, fields) {
  return { event: 'step_update', step_index: index, step_type: 'tool', state: 'DONE', ...fields };
}

function track(events) {
  const tracker = createDenialTracker();
  for (const ev of events) tracker.observe(ev);
  return tracker.finish();
}

test('a refused run names the command and the synced ask rule and keeps the text of its steps', async () => {
  await withTempDir(async (dir) => {
    const outputFile = path.join(dir, 'out.json');
    const cacheDir = path.join(dir, 'cache');
    fs.mkdirSync(path.join(dir, '.claude'));
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({
      permissions: { ask: ['Bash(git push:*)'], deny: ['Bash(git reset:*)'] },
    }));
    const res = await runWrapperAsync([
      'run', '--prompt-file', writePromptFile(dir, 'Publish it.'), '--cwd', dir, '--no-git-diff',
      '--sync-claude-permissions', 'all', '--output-file', outputFile,
    ], { env: { FAKE_AGY_SCENARIO: 'denied_steps', CLAUDE_AGY_CACHE_DIR: cacheDir } });

    assert.equal(res.code, EXIT.PERMISSION_DENIED, res.stdout);
    assert.deepEqual(res.json.denied_actions, ['command']);
    assert.equal(res.json.response, 'First part.\n\nSecond part.');
    assert.equal(JSON.parse(fs.readFileSync(outputFile, 'utf8')).response, res.json.response);
    const refusals = res.json.warnings.filter((w) => w.startsWith('Refused: '));
    assert.equal(refusals.length, 1, JSON.stringify(res.json.warnings));
    assert.match(refusals[0], /^Refused: run_command "git push origin --token \[REDACTED\]"\. Likely cause: the synced Claude ask rule "Bash\(git push:\*\)" from .*settings\.json\.$/);
    assert.ok(res.json.warnings.some((w) => /ask rules act as deny rules in this run/.test(w)));
    assert.ok(res.json.warnings.some((w) => /the response holds the agent's text/.test(w)));
    assert.doesNotMatch(res.stdout, /hidden-value|private|other command/);
    assert.doesNotMatch(fs.readFileSync(path.join(cacheDir, 'runs.jsonl'), 'utf8'), /git push|First part/);
  });
});

test('a completed run names the target and rule AGY reports for a refused action', async () => {
  await withTempDir(async (dir) => {
    const res = await runWrapperAsync(
      ['run', '--prompt-file', writePromptFile(dir, 'Review.'), '--cwd', dir, '--no-git-diff'],
      {
        env: {
          FAKE_AGY_SCENARIO: 'permission_denied_actions',
          FAKE_AGY_DENIED_ACTIONS_JSON: JSON.stringify([{ action: 'command', target: 'git push origin', rule: 'command(git push)' }]),
        },
      },
    );
    assert.equal(res.code, EXIT.SUCCESS, res.stdout);
    assert.ok(
      res.json.warnings.includes('Refused: command "git push origin". AGY names the rule "command(git push)".'),
      JSON.stringify(res.json.warnings),
    );
  });
});

test('a run ended by a refusal AGY does not describe says so', () => {
  const none = { refused: [], reported: ['run_command'] };
  assert.match(denialWarnings({ ...none, ended: true }, null)[0], /did not name the target or the rule/);
  assert.deepEqual(denialWarnings({ ...none, ended: false }, null), []);
});

test('a refusal is joined to its own call, and a program\'s permission error is not one', () => {
  const { refused } = track([
    step(1, { state: 'ACTIVE', tool_name: 'run_command', tool_info: { id: 'a', parameters: { CommandLine: 'npm publish' } } }),
    step(1, { state: 'ACTIVE', tool_name: 'run_command', tool_info: { id: 'b', parameters: { CommandLine: 'npm test' } } }),
    step(1, { tool_info: { id: 'a', status: 'DENIED' } }),
    step(2, { tool_name: 'run_command', state: 'ERROR', tool_info: { id: 'c', parameters: { CommandLine: 'cat /etc/shadow' }, error: 'cat: /etc/shadow: Permission denied' } }),
    step(3, { tool_name: 'write_to_file', tool_info: { id: 'd', parameters: { TargetFile: '/w/a.txt', CodeContent: 'body' }, error: { message: 'auto-denied' } } }),
    step(4, { state: 'DENIED' }),
  ]);
  assert.deepEqual(refused, [
    { tool: 'run_command', kind: 'command', target: 'npm publish', rule: '' },
    { tool: 'write_to_file', kind: 'path', target: '/w/a.txt', rule: '' },
  ]);
});

test('file and URL refusals name the synced rule that covers them', () => {
  const cwd = process.platform === 'win32' ? 'C:\\w' : '/w';
  const synced = {
    rules: {
      groups: [{ source: 'settings.json', kind: 'project', settingsDir: cwd, allow: [], ask: ['WebFetch(domain:example.com)'], deny: ['Edit(secret/**)', 'Read(*.key)'] }],
      sources: [], warnings: [], errors: [], counts: { allow: 0, ask: 1, deny: 2 },
    },
    ctx: { cwd, home: cwd, platform: process.platform === 'win32' ? 'win32' : 'posix' },
  };
  const warn = (tool, kind, target) => denialWarnings({ refused: [{ tool, kind, target, rule: '' }], reported: [], ended: true }, synced)[0];
  assert.match(warn('write_to_file', 'path', path.join(cwd, 'secret', 'a.txt')), /deny rule "Edit\(secret\/\*\*\)" from settings\.json/);
  assert.match(warn('view_file', 'path', path.join(cwd, 'a.key')), /deny rule "Read\(\*\.key\)"/);
  assert.match(warn('read_url_content', 'url', 'https://example.com/x'), /ask rule "WebFetch\(domain:example\.com\)"/);
  assert.match(warn('view_file', 'path', path.join(cwd, 'a.txt')), /AGY did not name the rule/);
});

test('a refusal warning masks credentials, shows control characters and stays short', () => {
  const warn = (target) => denialWarnings({ refused: [{ tool: 'run_command', kind: 'command', target, rule: '' }], reported: [], ended: true }, null)[0];
  const masked = [
    'curl -H "Authorization: Basic c2VjcmV0dmFsdWU=" https://example.com',
    'API_TOKEN=c2VjcmV0dmFsdWU= deploy',
    'login --password c2VjcmV0dmFsdWU=',
    'login --client-secret="c2VjcmV0dmFsdWU="',
    'git clone https://user:c2VjcmV0dmFsdWU=@example.com/r.git',
  ];
  for (const command of masked) {
    assert.doesNotMatch(warn(command), /c2VjcmV0/, command);
    assert.match(warn(command), /\[REDACTED\]/, command);
  }
  assert.match(warn('cat token.txt'), /"cat token\.txt"/);
  assert.doesNotMatch(warn('echo a\nWarnings:\u001b[2K\u202e'), /[\n\u001b\u202e]/);
  assert.ok(warn('x'.repeat(100_000)).length < 500);
});

/** @param {string} target */
const warningFor = (target) => denialWarnings({ refused: [{ tool: 'run_command', kind: 'command', target, rule: '' }], reported: [], ended: true }, null)[0];

test('a refusal warning masks passwords given to -u, -p and authentication headers', () => {
  for (const command of [
    'curl -u alice:hunter2 https://h/', 'curl -ualice:hunter2 https://h/', 'curl -su alice:hunter2 https://h/', 'curl --user alice:hunter2 https://h/',
    'curl --user=alice:hunter2 https://h/', 'curl -u "alice:a hunter2" https://h/', "curl -u 'alice:a hunter2' https://h/",
    'curl -u alice:"a hunter2" https://h/', 'curl -u alice:a\\ hunter2 https://h/', 'curl --proxy-user alice:hunter2 https://h/',
    'mysql -uroot -phunter2 db', 'mysqldump -u root -p"a hunter2" db', "mysql -e 'a; b' '-phunter2'", 'mariadb-dump -phunter2 db',
    'sshpass -p hunter2 ssh h', 'sshpass -phunter2 ssh h', "sshpass -v -P 'pass word' -p 'a hunter2' ssh h",
    'curl -H "X-Auth: hunter2" https://h/', 'curl -H "X-Auth-Key: hunter2" https://h/', "curl -H 'x-myauth-id: hunter2' https://h/",
  ]) {
    assert.match(warningFor(command), /REDACTED/, command);
    assert.doesNotMatch(warningFor(command), /hunter2/, command);
  }
  assert.ok(warningFor('curl -u alice:hunter2 https://h/').includes('"curl -u alice:[REDACTED] https://h/"'));
  for (const command of ['git push -u origin main', 'curl -u https://h/a', 'mysql -p db', 'ssh -p 22 h', 'sshpass -e ssh -p 22 h', 'sudo -u alice ls']) {
    assert.ok(warningFor(command).includes(`"${command}"`), command);
  }
});

test('masking a long command stays fast', () => {
  for (const unit of ['-u ', ' -u "', ' -ua:', ' -u', ' ', 'auth-', '-auth', 'sshpass -v ', '-P a ', 'mysql -p" ', "-p'", '\\', 'a:', '"']) {
    const started = performance.now();
    warningFor(`sshpass -P ${unit.repeat(4096)}!`);
    assert.ok(performance.now() - started < 1000, unit);
  }
});

test('the kept text of a run is bounded', () => {
  const { text, truncated } = track([1, 2, 3].map((i) => ({ ...step(i), step_type: 'agent_response', text_delta: 'y'.repeat(40_000) })));
  assert.equal(text.length, 65536);
  assert.equal(truncated, true);
});

test('client enforcement warnings name the rule or the unanswered question', () => {
  const decision = { tool: 'run_command', target: 'git push', decision: 'deny' };
  assert.deepEqual(clientDenialWarnings([
    { ...decision, source: 'rule', rule: 'Bash(git push:*)' },
    { ...decision, target: 'npm publish', source: 'timeout', rule: null },
    { ...decision, target: 'ls', decision: 'allow', source: 'rule', rule: 'Bash(ls)' },
  ]), [
    'Refused: run_command "git push". Claude rule: "Bash(git push:*)".',
    'Refused: run_command "npm publish". Nobody answered the approval question in time.',
  ]);
});
