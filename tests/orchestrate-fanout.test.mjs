import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { loadFanoutTasks } from '../scripts/lib/orchestrate/fanout.mjs';
import { captureRepoGuard } from '../scripts/lib/orchestrate/git-ops.mjs';
import { computeMergePlan } from '../scripts/lib/orchestrate/merge-plan.mjs';
import { initGitRepo, makeTempDir, removeTempDir, runGit, runWrapperAsync } from './helpers/agy-harness.mjs';

async function withFanoutRepo(fn) {
  const dir = makeTempDir('claude-agy-fanout-');
  try {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    initGitRepo(repo, { 'a.txt': 'line 1\nline 2\n', 'AGENTS.md': 'Be careful.\n' });
    const cache = path.join(dir, 'cache');
    return await fn({ dir, repo, cache });
  } finally {
    removeTempDir(dir);
  }
}

function writeTasks(dir, tasks) {
  const file = path.join(dir, 'tasks.json');
  fs.writeFileSync(file, JSON.stringify(tasks));
  return file;
}

test('fanout runs each task in its own worktree and commits it to its own branch', async () => {
  await withFanoutRepo(async ({ dir, repo, cache }) => {
    fs.writeFileSync(path.join(dir, 'two.md'), 'Second task from a file.');
    const tasks = writeTasks(dir, [
      { id: 'one', prompt: 'First task', verify: ['git --version'] },
      { id: 'two', prompt_file: 'two.md', model: 'gemini-4-hydrogen-low' },
    ]);
    const res = await runWrapperAsync(['fanout', '--tasks', tasks, '--cwd', repo, '--merge-plan', '--compact'], {
      env: {
        CLAUDE_AGY_CACHE_DIR: cache,
        FAKE_AGY_MUTATE_JSON: JSON.stringify([{ op: 'write', path: 'added.txt', content: 'from the agent\n' }]),
      },
      timeoutMs: 180000,
    });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const env = res.json;
    assert.equal(env.status, 'SUCCESS');
    assert.match(env.run_id, /^\d{14}-[0-9a-f]{6}$/);
    const head = runGit(repo, ['rev-parse', 'HEAD']).trim();
    assert.equal(env.base, head);
    for (const t of env.tasks) {
      assert.equal(t.ok, true, JSON.stringify(t));
      assert.equal(t.branch, `agy/fanout/${env.run_id}/${t.id}`);
      assert.match(t.commit, /^[0-9a-f]{40}$/);
      assert.deepEqual(t.changed_files, { added: ['added.txt'], modified: [], deleted: [] });
      assert.equal(t.worktree, null);
      assert.equal(runGit(repo, ['show', `${t.branch}:added.txt`]), 'from the agent\n');
    }
    assert.deepEqual(env.tasks.find((t) => t.id === 'one').verification, [{ command: 'git --version', ok: true, exit_code: 0 }]);
    assert.equal(runGit(repo, ['rev-parse', 'HEAD']).trim(), head, 'nothing was merged');
    assert.ok(!fs.existsSync(path.join(repo, 'added.txt')));
    assert.equal(runGit(repo, ['worktree', 'list', '--porcelain']).match(/^worktree /gm).length, 1);
    assert.deepEqual(env.merge_plan.order, ['one', 'two']);
    assert.equal(env.merge_plan.steps[0].merges_cleanly, true);
    assert.equal(env.review_request.branches.length, 2);
  });
});

test('fanout keeps the worktree of a failed task and with --keep', async () => {
  await withFanoutRepo(async ({ dir, repo, cache }) => {
    const fail = path.join(dir, 'fail.mjs');
    fs.writeFileSync(fail, 'process.exit(1);\n');
    const tasks = writeTasks(dir, [
      { id: 'bad', prompt: 'Will fail', verify: [`node '${fail.replace(/\\/g, '/')}'`], retries: 0 },
      { id: 'good', prompt: 'Will pass' },
    ]);
    const res = await runWrapperAsync(['fanout', '--tasks', tasks, '--cwd', repo, '--concurrency', '1', '--keep', '--compact'], {
      env: { CLAUDE_AGY_CACHE_DIR: cache, FAKE_AGY_MUTATE_JSON: JSON.stringify([{ op: 'append', path: 'a.txt', content: 'more\n' }]) },
      timeoutMs: 180000,
    });
    assert.equal(res.code, 2, res.stdout + res.stderr);
    assert.equal(res.json.status, 'PARTIAL');
    const bad = res.json.tasks.find((t) => t.id === 'bad');
    const good = res.json.tasks.find((t) => t.id === 'good');
    assert.equal(bad.status, 'VERIFY_FAILED');
    assert.ok(fs.existsSync(bad.worktree));
    assert.ok(fs.existsSync(good.worktree));
    assert.ok(good.worktree.startsWith(path.join(cache, 'fanout', res.json.run_id)));
  });
});

test('the merge plan reports pairwise conflicts and skips a conflicting step', async () => {
  await withFanoutRepo(async ({ repo }) => {
    const base = runGit(repo, ['rev-parse', 'HEAD']).trim();
    const branch = (name, file, content) => {
      runGit(repo, ['checkout', '-q', '-b', name, base]);
      fs.writeFileSync(path.join(repo, file), content);
      runGit(repo, ['add', '-A']);
      runGit(repo, ['commit', '-qm', name]);
    };
    branch('b-one', 'a.txt', 'one\nline 2\n');
    branch('b-two', 'a.txt', 'two\nline 2\n');
    branch('b-three', 'c.txt', 'three\n');
    runGit(repo, ['checkout', '-q', base]);
    const before = runGit(repo, ['for-each-ref']);
    const plan = computeMergePlan(repo, base, [
      { id: 'one', ref: 'b-one', changed: 1 },
      { id: 'two', ref: 'b-two', changed: 1 },
      { id: 'three', ref: 'b-three', changed: 1 },
    ], { repo: captureRepoGuard(repo) });
    assert.deepEqual(plan.order, ['one', 'three', 'two']);
    assert.deepEqual(plan.pairwise_conflicts, [{ a: 'one', b: 'two', conflicts: ['a.txt'] }]);
    assert.deepEqual(plan.steps.map((s) => [s.id, s.merges_cleanly]), [['one', true], ['three', true], ['two', false]]);
    assert.deepEqual(plan.steps[2].conflicts, ['a.txt']);
    assert.equal(plan.all_merge_cleanly, false);
    assert.deepEqual(plan.suggested_commands, ['git merge --no-ff b-one', 'git merge --no-ff b-three']);
    assert.equal(runGit(repo, ['for-each-ref']), before, 'no ref changed');
  });
});

test('the tasks file is validated before any worktree is made', () => {
  const dir = makeTempDir('claude-agy-fanout-tasks-');
  try {
    const bad = (tasks, pattern) => assert.throws(() => loadFanoutTasks(writeTasks(dir, tasks)), pattern);
    bad([], /non-empty array/);
    bad([{ id: 'a', prompt: 'x' }, { id: 'A', prompt: 'y' }], /duplicate task id/);
    bad([{ id: '../escape', prompt: 'x' }], /id must match/);
    bad([{ id: 'a', prompt: 'x', prompt_file: 'p.md' }], /exactly one of prompt and prompt_file/);
    bad([{ id: 'a', prompt: 'x', verify: ['npm test && rm -rf /'] }], /Refused --verify/);
    bad([{ id: 'a', prompt: 'x', retries: 9 }], /retries/);
    bad([{ id: 'a', prompt: 'x', provider: 'codex' }], /task a: "provider" is not supported: this plugin delegates only to AGY/);
    bad([{ id: 'a', prompt_file: '.ssh/id_ed25519' }], /Refused task a: prompt_file .*credential store or private file/);
    bad(Array.from({ length: 17 }, (_, i) => ({ id: `t${i}`, prompt: 'x' })), /more than 16/);
    const ok = loadFanoutTasks(writeTasks(dir, { tasks: [{ id: 'a', prompt_file: 'p.md', files: ['x.js'] }] }));
    assert.equal(ok.tasks[0].promptFile, path.join(dir, 'p.md'));
    assert.deepEqual(ok.tasks[0].files, ['x.js']);
  } finally {
    removeTempDir(dir);
  }
});

test('fanout refuses a directory outside git', async () => {
  const dir = makeTempDir('claude-agy-fanout-nogit-');
  try {
    const tasks = writeTasks(dir, [{ id: 'a', prompt: 'x' }]);
    const plain = path.join(dir, 'plain');
    fs.mkdirSync(plain);
    const res = await runWrapperAsync(['fanout', '--tasks', tasks, '--cwd', plain, '--compact'], { timeoutMs: 30000 });
    assert.equal(res.code, 1);
    assert.match(res.json.error, /git repository/);
  } finally {
    removeTempDir(dir);
  }
});

test('fanout refuses a cache directory inside the repository, also when a link leads there', async () => {
  await withFanoutRepo(async ({ dir, repo }) => {
    const tasks = writeTasks(dir, [{ id: 'a', prompt: 'x' }]);
    const via = path.join(dir, 'via');
    fs.symlinkSync(repo, via, process.platform === 'win32' ? 'junction' : 'dir');
    for (const cache of [path.join(repo, '.cache'), path.join(via, '.cache')]) {
      const res = await runWrapperAsync(['fanout', '--tasks', tasks, '--cwd', repo, '--compact'], { env: { CLAUDE_AGY_CACHE_DIR: cache } });
      assert.equal(res.code, 1, res.stdout + res.stderr);
      assert.match(res.json.error, /cache directory is inside the repository/);
      assert.equal(fs.existsSync(path.join(repo, '.cache')), false, 'nothing is written into the repository');
    }
  });
});

test('fanout includes the assigned branch tip when a worker commits its changes', async () => {
  await withFanoutRepo(async ({ dir, repo, cache }) => {
    const tasks = writeTasks(dir, [{ id: 'one', prompt: 'Update and commit a.txt' }]);
    const res = await runWrapperAsync(['fanout', '--cwd', repo, '--tasks', tasks, '--merge-plan'], {
      env: { CLAUDE_AGY_CACHE_DIR: cache, FAKE_AGY_MUTATE_JSON: JSON.stringify([
        { op: 'append', path: 'a.txt', content: 'done\n' }, { op: 'git', args: ['commit', '-am', 'worker commit'] },
      ]) }, timeoutMs: 90000,
    });
    assert.equal(res.code, 0, res.stdout);
    const [task] = res.json.tasks;
    assert.equal(task.commit, runGit(repo, ['rev-parse', task.branch]).trim());
    assert.equal(runGit(repo, ['log', '-1', '--format=%s', task.commit]).trim(), 'worker commit');
    assert.deepEqual(res.json.merge_plan.order, ['one']);
    assert.equal(res.json.review_request.branches[0].branch, task.branch);
  });
});

test('fanout reports a failed commit and retains the edited worktree for recovery', async () => {
  await withFanoutRepo(async ({ dir, repo, cache }) => {
    runGit(repo, ['config', 'user.name', '']);
    const tasks = writeTasks(dir, [{ id: 'one', prompt: 'Update a.txt' }]);
    const res = await runWrapperAsync(['fanout', '--cwd', repo, '--tasks', tasks, '--merge-plan'], {
      env: { CLAUDE_AGY_CACHE_DIR: cache, GIT_AUTHOR_NAME: '', GIT_COMMITTER_NAME: '',
        FAKE_AGY_MUTATE_JSON: JSON.stringify([{ op: 'write', path: 'a.txt', content: 'recover me' }]) },
      timeoutMs: 90000,
    });
    assert.equal(res.code, 2, res.stdout);
    assert.equal(res.json.status, 'FAILED');
    const [task] = res.json.tasks;
    assert.equal(task.ok, false);
    assert.equal(task.status, 'COMMIT_FAILED');
    assert.equal(task.exit_code, 2);
    assert.match(task.commit_error, /commit-tree/);
    assert.ok(task.error.includes(task.worktree));
    assert.equal(fs.readFileSync(path.join(task.worktree, 'a.txt'), 'utf8'), 'recover me');
    assert.deepEqual(res.json.merge_plan.excluded, ['one']);
  });
});
