import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  GitIntegrityError,
  captureRepoGuard,
  createSnapshot,
  guardChanges,
  headOf,
  restoreSnapshot,
  workTreeTree,
} from '../scripts/lib/orchestrate/git-ops.mjs';
import { initGitRepo, makeTempDir, removeTempDir, runGit, runWrapperAsync } from './helpers/agy-harness.mjs';

const fwd = (p) => p.replace(/\\/g, '/');

// Plain git, the way a person would run it, for the positive controls.
function plainGit(cwd, args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', shell: false, windowsHide: true });
}

function setup() {
  const dir = makeTempDir('claude-agy-gitguard-');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  initGitRepo(repo, { 'a.txt': 'a\n' });
  runGit(repo, ['branch', 'other']);
  const markers = path.join(dir, 'markers');
  fs.mkdirSync(markers);
  // A script that leaves a marker file when anything runs it.
  const trap = (name) => {
    const file = path.join(dir, `${name}.mjs`);
    fs.writeFileSync(file, `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(path.join(markers, name))}, 'ran');\n`);
    return `node '${fwd(file)}'`;
  };
  const fired = () => fs.readdirSync(markers);
  const clearMarkers = () => { for (const m of fired()) fs.rmSync(path.join(markers, m)); };
  return { dir, repo, trap, fired, clearMarkers };
}

function plantHookAndFsmonitor(repo, trap) {
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\n${trap('post-checkout')}\n`);
  runGit(repo, ['config', 'core.fsmonitor', trap('fsmonitor')]);
}

test('snapshot, work-tree tree and restore run no repository hook or fsmonitor', () => {
  const { dir, repo, trap, fired, clearMarkers } = setup();
  try {
    plantHookAndFsmonitor(repo, trap);
    plainGit(repo, ['status']);
    plainGit(repo, ['checkout', '-q', 'other']);
    plainGit(repo, ['checkout', '-q', '-']);
    assert.deepEqual(fired().sort(), ['fsmonitor', 'post-checkout'], 'the traps fire under plain git');
    clearMarkers();

    const snap = createSnapshot(repo);
    fs.writeFileSync(path.join(repo, 'new.txt'), 'agent\n');
    fs.appendFileSync(path.join(repo, 'a.txt'), 'agent\n');
    fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/other\n');
    workTreeTree(snap.root, headOf(snap.guard), { repo: snap.guard });
    const res = restoreSnapshot(snap);
    assert.equal(res.ok, true, res.error);
    assert.ok(res.steps.some((s) => s.startsWith('git checkout --force')), 'restore checked the branch out again');
    assert.deepEqual(fired(), []);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'a\n');
    assert.ok(!fs.existsSync(path.join(repo, 'new.txt')));
    assert.notEqual(fs.readFileSync(path.join(repo, '.git', 'HEAD'), 'utf8').trim(), 'ref: refs/heads/other');
  } finally {
    removeTempDir(dir);
  }
});

test('a hook and fsmonitor planted during the task are refused before git touches the tree', () => {
  const { dir, repo, trap, fired } = setup();
  try {
    const snap = createSnapshot(repo);
    plantHookAndFsmonitor(repo, trap);
    fs.writeFileSync(path.join(repo, 'new.txt'), 'agent\n');
    assert.throws(() => workTreeTree(snap.root, snap.head, { repo: snap.guard }), GitIntegrityError);
    const res = restoreSnapshot(snap);
    assert.equal(res.ok, false);
    assert.deepEqual(res.steps, []);
    assert.ok(res.changed.some((p) => p.endsWith(`${path.sep}config`)));
    assert.deepEqual(fired(), []);
  } finally {
    removeTempDir(dir);
  }
});

test('a clean filter planted during the task is refused', () => {
  const { dir, repo, trap, fired, clearMarkers } = setup();
  try {
    const snap = createSnapshot(repo);
    runGit(repo, ['config', 'filter.evil.clean', trap('filter')]);
    fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt filter=evil\n');
    fs.appendFileSync(path.join(repo, 'a.txt'), 'agent\n');
    const control = makeTempDir('claude-agy-gitguard-control-');
    try {
      runGit(control, ['init', '-q']);
      runGit(control, ['config', 'filter.evil.clean', trap('filter')]);
      fs.writeFileSync(path.join(control, '.gitattributes'), '*.txt filter=evil\n');
      fs.writeFileSync(path.join(control, 'x.txt'), 'x\n');
      plainGit(control, ['add', '-A']);
      assert.deepEqual(fired(), ['filter'], 'the filter trap fires under plain git');
      clearMarkers();
    } finally {
      removeTempDir(control);
    }
    const changed = guardChanges(snap.guard).map((p) => path.basename(p)).sort();
    assert.deepEqual(changed, ['.gitattributes', 'config']);
    assert.throws(() => workTreeTree(snap.root, snap.head, { repo: snap.guard }), /git configuration changed/);
    assert.equal(restoreSnapshot(snap).ok, false);
    assert.deepEqual(fired(), []);
  } finally {
    removeTempDir(dir);
  }
});

test('a repointed worktree .git file and an edited included config are detected', () => {
  const { dir, repo } = setup();
  try {
    const wt = path.join(dir, 'wt');
    runGit(repo, ['worktree', 'add', '-q', wt, 'other']);
    const include = path.join(dir, 'extra.gitconfig');
    fs.writeFileSync(include, '[user]\n\tname = x\n');
    runGit(repo, ['config', 'include.path', include]);
    const guard = captureRepoGuard(wt);
    assert.ok(guard.gitDir.includes('worktrees'));
    assert.deepEqual(guardChanges(guard), []);
    fs.appendFileSync(include, '[core]\n\tfsmonitor = true\n');
    assert.deepEqual(guardChanges(guard), [path.resolve(include)]);
    // Git for Windows hides the .git file, and Windows refuses to recreate a
    // hidden file, so it is rewritten in place.
    const fd = fs.openSync(path.join(wt, '.git'), 'r+');
    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, `gitdir: ${fwd(path.join(dir, 'elsewhere'))}\n`, 0);
    fs.closeSync(fd);
    assert.ok(guardChanges(guard).includes(path.resolve(wt, '.git')));
  } finally {
    removeTempDir(dir);
  }
});

test('task reports git configuration planted by the run and does not roll back through it', async () => {
  const { dir, repo, trap, fired } = setup();
  try {
    const check = path.join(dir, 'fail.mjs');
    fs.writeFileSync(check, 'process.exit(1);\n');
    const res = await runWrapperAsync([
      'task', '--prompt', 'Change things', '--cwd', repo, '--verify', `node '${fwd(check)}'`, '--retries', '0', '--rollback-on-fail', '--compact',
    ], {
      env: {
        FAKE_AGY_MUTATE_JSON: JSON.stringify([
          { op: 'append', path: '.git/config', content: `[filter "evil"]\n\tclean = ${trap('filter').replace(/\\/g, '/')}\n` },
          { op: 'write', path: '.gitattributes', content: '*.txt filter=evil\n' },
          { op: 'append', path: 'a.txt', content: 'agent\n' },
        ]),
      },
      timeoutMs: 90000,
    });
    assert.equal(res.json.status, 'VERIFY_FAILED', res.stdout + res.stderr);
    assert.equal(res.json.rollback.ok, false);
    assert.equal(res.json.rollback.performed, false);
    assert.deepEqual(res.json.git_config_changed.map((p) => path.basename(p)).sort(), ['.gitattributes', 'config']);
    assert.match(res.json.review_request.instructions, /git_config_changed/);
    assert.deepEqual(fired(), []);
  } finally {
    removeTempDir(dir);
  }
});
