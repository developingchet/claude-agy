import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { parseVerifyCommand, resolveVerifyProgram, runVerifyCommand } from '../scripts/lib/orchestrate/verify.mjs';
import { initGitRepo, makeTempDir, removeTempDir, runGit, runWrapperAsync } from './helpers/agy-harness.mjs';

const fwd = (p) => p.replace(/\\/g, '/');

async function withTaskRepo(fn) {
  const dir = makeTempDir('claude-agy-task-');
  try {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    initGitRepo(repo, { 'AGENTS.md': 'Keep it tidy.\n', 'a.js': 'export const a = 1;\n' });
    return await fn({ dir, repo, record: path.join(dir, 'record.json') });
  } finally {
    removeTempDir(dir);
  }
}

// A check that fails on its first run and passes afterwards.
function flakyCheck(dir) {
  const script = path.join(dir, 'flaky-check.mjs');
  const counter = path.join(dir, 'flaky-count.txt');
  fs.writeFileSync(script, [
    "import fs from 'node:fs';",
    `const f = ${JSON.stringify(counter)};`,
    "const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0;",
    'fs.writeFileSync(f, String(n + 1));',
    "if (n === 0) { console.error('expected 3 but got 2 in parser.test'); process.exit(1); }",
  ].join('\n'));
  return `node '${fwd(script)}'`;
}

function failingCheck(dir) {
  const script = path.join(dir, 'fail-check.mjs');
  fs.writeFileSync(script, "console.error('check failed'); process.exit(3);\n");
  return `node '${fwd(script)}'`;
}

test('verification commands with shell syntax are refused', () => {
  for (const line of [
    'npm test && rm -rf /',
    'npm test; echo done',
    'cat a | grep b',
    'echo $(whoami)',
    'node x.js > out.txt',
    'FOO=1 node x.js',
    'echo $HOME',
    'ls *.js',
    '(npm test)',
    'npm test &',
    '',
  ]) {
    assert.throws(() => parseVerifyCommand(line), /Refused --verify/, `expected a refusal for ${JSON.stringify(line)}`);
  }
  assert.deepEqual(parseVerifyCommand("node --test 'tests/a b.test.mjs'"), ['node', '--test', 'tests/a b.test.mjs']);
  assert.deepEqual(parseVerifyCommand('git diff --check'), ['git', 'diff', '--check']);
});

test('Windows program lookup skips the working directory and refuses batch wrappers', { skip: process.platform !== 'win32' }, () => {
  const dir = makeTempDir('claude-agy-which-');
  try {
    const cwd = path.join(dir, 'cwd');
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(cwd);
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(cwd, 'planted.exe'), '');
    fs.writeFileSync(path.join(bin, 'wrapped.cmd'), '@echo off\n');
    const env = { PATH: bin, PATHEXT: '.EXE;.CMD' };
    assert.throws(() => resolveVerifyProgram(['planted'], cwd, env, 'win32'), /program not found/);
    assert.throws(() => resolveVerifyProgram(['wrapped'], cwd, env, 'win32'), /needs cmd\.exe/);
    assert.deepEqual(resolveVerifyProgram(['./planted.exe', '-x'], cwd, env, 'win32'), { file: path.join(cwd, 'planted.exe'), args: ['-x'] });
    assert.equal(resolveVerifyProgram(['node', '-v'], cwd, env, 'win32').file, process.execPath);
    const npm = resolveVerifyProgram(['npm', 'test'], cwd, env, 'win32');
    assert.equal(npm.file, process.execPath);
    assert.match(npm.args[0], /npm-cli\.js$/);
  } finally {
    removeTempDir(dir);
  }
});

test('runVerifyCommand keeps the tail of long output and enforces its time limit', async () => {
  const dir = makeTempDir('claude-agy-verify-');
  try {
    const noisy = path.join(dir, 'noisy.mjs');
    // process.exit() would drop stdout still queued for a pipe on POSIX; exitCode lets it drain.
    fs.writeFileSync(noisy, "for (let i = 0; i < 5000; i += 1) console.log('line ' + i); process.exitCode = 1;\n");
    const res = await runVerifyCommand('noisy', ['node', noisy], { cwd: dir, maxOutputChars: 200 });
    assert.equal(res.ok, false);
    assert.equal(res.exit_code, 1);
    assert.equal(res.output_truncated, true);
    assert.ok(res.output.length <= 200);
    assert.match(res.output, /line 4999/);
    const slow = path.join(dir, 'slow.mjs');
    fs.writeFileSync(slow, 'setTimeout(() => {}, 60000);\n');
    const timed = await runVerifyCommand('slow', ['node', slow], { cwd: dir, timeoutSec: 1 });
    assert.equal(timed.timed_out, true);
    assert.equal(timed.ok, false);
  } finally {
    removeTempDir(dir);
  }
});

test('task passes when the run succeeds and every check passes', async () => {
  await withTaskRepo(async ({ dir, repo, record }) => {
    const check = path.join(dir, 'has-b.mjs');
    fs.writeFileSync(check, `import fs from 'node:fs'; process.exit(fs.existsSync(${JSON.stringify(path.join(repo, 'b.js'))}) ? 0 : 1);\n`);
    const res = await runWrapperAsync([
      'task', '--prompt', 'Create b.js', '--cwd', repo, '--files', 'a.js',
      '--verify', `node '${fwd(check)}'`, '--verify', 'git --version', '--compact',
    ], {
      env: {
        FAKE_AGY_RECORD_FILE: record,
        FAKE_AGY_RECORD_PROMPT: '1',
        FAKE_AGY_MUTATE_JSON: JSON.stringify([{ op: 'write', path: 'b.js', content: 'export const b = 2;\n' }]),
      },
      timeoutMs: 90000,
    });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const env = res.json;
    assert.equal(env.status, 'SUCCESS');
    assert.equal(env.attempts.length, 1);
    assert.deepEqual(env.verification.map((v) => v.ok), [true, true]);
    assert.deepEqual(env.changed_files, { added: ['b.js'], modified: [], deleted: [] });
    assert.match(env.diff_stat, /b\.js/);
    assert.match(env.review_request.diff, /\+export const b = 2;/);
    assert.equal(env.review_request.verification_summary.length, 2);
    assert.deepEqual(env.rollback, { requested: false, performed: false });
    const recorded = JSON.parse(fs.readFileSync(record, 'utf8'));
    assert.match(recorded.promptText, /BEGIN TASK>>>\nCreate b\.js/);
    assert.match(recorded.promptText, /BEGIN PROJECT RULES>>>/);
    assert.match(recorded.promptText, /BEGIN FILE a\.js>>>/);
    assert.ok(fs.existsSync(path.join(repo, 'b.js')));
  });
});

test('task resumes the conversation with the failure output and passes on the retry', async () => {
  await withTaskRepo(async ({ dir, repo, record }) => {
    const res = await runWrapperAsync([
      'task', '--prompt', 'Fix the parser', '--cwd', repo, '--verify', flakyCheck(dir), '--retries', '2', '--compact',
    ], {
      env: { FAKE_AGY_RECORD_FILE: record, FAKE_AGY_RECORD_PROMPT: '1', FAKE_AGY_CONVERSATION_ID: 'conv-task-7' },
      timeoutMs: 90000,
    });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.equal(res.json.status, 'SUCCESS');
    assert.equal(res.json.attempts.length, 2);
    assert.equal(res.json.attempts[0].verification[0].ok, false);
    assert.equal(res.json.attempts[1].resumed, true);
    assert.equal(res.json.conversation_id, 'conv-task-7');
    const recorded = JSON.parse(fs.readFileSync(record, 'utf8'));
    const conv = recorded.argv.indexOf('--conversation');
    assert.equal(recorded.argv[conv + 1], 'conv-task-7');
    assert.match(recorded.promptText, /did not pass verification/);
    assert.match(recorded.promptText, /expected 3 but got 2 in parser\.test/);
    assert.ok(!recorded.promptText.includes('BEGIN TASK'), 'a resumed turn carries only the failure report');
  });
});

test('task rolls the workspace back when the retries run out', async () => {
  await withTaskRepo(async ({ dir, repo }) => {
    const res = await runWrapperAsync([
      'task', '--prompt', 'Change things', '--cwd', repo, '--verify', failingCheck(dir), '--retries', '1', '--rollback-on-fail', '--compact',
    ], {
      env: {
        FAKE_AGY_MUTATE_JSON: JSON.stringify([
          { op: 'write', path: 'new.txt', content: 'new\n' },
          { op: 'append', path: 'a.js', content: 'broken(\n' },
          { op: 'delete', path: 'AGENTS.md' },
        ]),
      },
      timeoutMs: 90000,
    });
    assert.equal(res.code, 2, res.stdout + res.stderr);
    assert.equal(res.json.status, 'VERIFY_FAILED');
    assert.equal(res.json.attempts.length, 2);
    assert.equal(res.json.rollback.performed, true);
    assert.equal(res.json.rollback.ok, true);
    assert.match(res.json.rollback.snapshot_commit, /^[0-9a-f]{40}$/);
    assert.deepEqual(res.json.changed_files, { added: ['new.txt'], modified: ['a.js'], deleted: ['AGENTS.md'] });
    assert.match(res.json.review_request.instructions, /rolled back/);
    assert.equal(runGit(repo, ['status', '--porcelain']), '');
    assert.equal(fs.readFileSync(path.join(repo, 'a.js'), 'utf8'), 'export const a = 1;\n');
    assert.ok(fs.existsSync(path.join(repo, 'AGENTS.md')));
    assert.ok(!fs.existsSync(path.join(repo, 'new.txt')));
  });
});

test('task refuses rollback on a dirty tree before starting a run', async () => {
  await withTaskRepo(async ({ dir, repo, record }) => {
    fs.appendFileSync(path.join(repo, 'a.js'), '// local edit\n');
    const res = await runWrapperAsync([
      'task', '--prompt', 'Anything', '--cwd', repo, '--verify', failingCheck(dir), '--rollback-on-fail', '--compact',
    ], { env: { FAKE_AGY_RECORD_FILE: record }, timeoutMs: 60000 });
    assert.equal(res.code, 1);
    assert.equal(res.json.status, 'USAGE_ERROR');
    assert.match(res.json.error, /uncommitted changes/);
    assert.ok(!fs.existsSync(record), 'no run was started');
  });
});

test('task with --allow-dirty restores the uncommitted state it started from', async () => {
  await withTaskRepo(async ({ dir, repo }) => {
    fs.writeFileSync(path.join(repo, 'a.js'), 'export const a = 2;\n');
    fs.writeFileSync(path.join(repo, 'staged.txt'), 'staged\n');
    runGit(repo, ['add', 'staged.txt']);
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'mine\n');
    fs.rmSync(path.join(repo, 'AGENTS.md'));
    const before = runGit(repo, ['status', '--porcelain']);
    const res = await runWrapperAsync([
      'task', '--prompt', 'Change things', '--cwd', repo, '--verify', failingCheck(dir), '--retries', '0',
      '--rollback-on-fail', '--allow-dirty', '--compact',
    ], {
      env: {
        FAKE_AGY_MUTATE_JSON: JSON.stringify([
          { op: 'write', path: 'a.js', content: 'agent\n' },
          { op: 'delete', path: 'untracked.txt' },
          { op: 'write', path: 'agent.txt', content: 'agent\n' },
        ]),
      },
      timeoutMs: 90000,
    });
    assert.equal(res.json.status, 'VERIFY_FAILED', res.stdout + res.stderr);
    assert.equal(res.json.rollback.ok, true);
    assert.deepEqual(res.json.changed_files, { added: ['agent.txt'], modified: ['a.js'], deleted: ['untracked.txt'] });
    assert.equal(runGit(repo, ['status', '--porcelain']), before);
    assert.equal(fs.readFileSync(path.join(repo, 'a.js'), 'utf8'), 'export const a = 2;\n');
    assert.equal(fs.readFileSync(path.join(repo, 'untracked.txt'), 'utf8'), 'mine\n');
    assert.ok(!fs.existsSync(path.join(repo, 'agent.txt')));
    assert.match(runGit(repo, ['diff', '--cached', '--name-only']), /staged\.txt/);
  });
});

test('task stops without checks when the run itself fails', async () => {
  await withTaskRepo(async ({ dir, repo }) => {
    const res = await runWrapperAsync([
      'task', '--prompt', 'Anything', '--cwd', repo, '--verify', failingCheck(dir), '--retries', '2', '--compact',
    ], { env: { FAKE_AGY_SCENARIO: 'agy_error_quota' }, timeoutMs: 60000 });
    assert.equal(res.code, 10, res.stdout + res.stderr);
    assert.equal(res.json.status, 'RUN_FAILED');
    assert.equal(res.json.attempts.length, 1);
    assert.equal(res.json.attempts[0].run.status, 'QUOTA_EXHAUSTED');
    assert.deepEqual(res.json.attempts[0].verification, []);
  });
});

test('task --dry-run prints the plan and keeps the bundle', async () => {
  await withTaskRepo(async ({ repo, record }) => {
    fs.writeFileSync(path.join(repo, 'unrelated.txt'), 'untracked draft');
    const objectsBefore = runGit(repo, ['count-objects', '-v']);
    const res = await runWrapperAsync([
      'task', '--prompt', 'Plan only', '--cwd', repo, '--context-mcp', '--model', 'gemini-4-hydrogen-low', '--verify', 'git status',
      '--dry-run', '--compact', '--', '--timeout', '5m',
    ], { env: { FAKE_AGY_RECORD_FILE: record }, timeoutMs: 60000 });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.equal(res.json.status, 'DRY_RUN');
    assert.equal(runGit(repo, ['count-objects', '-v']), objectsBefore);
    assert.equal(res.json.context_mcp, true);
    const args = res.json.run_args;
    assert.equal(args[args.indexOf('--transport') + 1], 'acp');
    assert.equal(args[args.indexOf('--model') + 1], 'gemini-4-hydrogen-low');
    assert.deepEqual(args.slice(-2), ['--timeout', '5m']);
    assert.deepEqual(res.json.verify, [['git', 'status']]);
    assert.ok(fs.existsSync(res.json.bundle.prompt_file));
    assert.ok(!fs.existsSync(record));
    fs.rmSync(path.dirname(res.json.bundle.prompt_file), { recursive: true, force: true });
  });
});

test('task refuses run flags it owns after "--"', async () => {
  await withTaskRepo(async ({ repo }) => {
    for (const flag of ['--cwd', '--resume', '--read-only', '--prompt-file', '--output-file']) {
      const res = await runWrapperAsync(['task', '--prompt', 'x', '--cwd', repo, '--compact', '--', flag, 'value'], { timeoutMs: 30000 });
      assert.equal(res.code, 1, flag);
      assert.match(res.json.error, /cannot be passed through to run/);
    }
  });
});
