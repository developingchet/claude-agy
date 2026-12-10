import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  GitIntegrityError,
  captureRepoGuard,
  createSnapshot,
  git,
  guardChanges,
  headOf,
  pathInRepo,
  repoState,
  restoreSnapshot,
  touchedFiles,
  workTreeTree,
} from '../scripts/lib/orchestrate/git-ops.mjs';
import { runGitSync } from '../scripts/lib/git-snapshot.mjs';
import { collectGitDiffContext } from '../scripts/lib/review.mjs';
import { createWorkspaceGuard } from '../scripts/lib/workspace-guard.mjs';
import { initGitRepo, makeTempDir, removeTempDir, runGit, runWrapperAsync } from './helpers/agy-harness.mjs';
import { initRepoWithSubmodule, markerFilterCommand, plantSubmoduleFilter, submoduleFileToucher } from './helpers/git-submodule.mjs';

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
  // Git runs a hook only when it is executable.
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\n${trap('post-checkout')}\n`, { mode: 0o755 });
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
    // Git reports the worktree at its real location.
    assert.ok(guardChanges(guard).includes(path.join(fs.realpathSync.native(wt), '.git')));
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

test('wrapper git never enters a submodule, so a filter planted in one does not run and the guard reports it', () => {
  const dir = makeTempDir('claude-agy-gitguard-sub-');
  try {
    const { repo } = initRepoWithSubmodule(dir);
    const marker = path.join(dir, 'filter-ran');
    const guard = captureRepoGuard(repo);
    const head = headOf(guard);
    plantSubmoduleFilter(repo, markerFilterCommand(dir, marker));
    const touch = submoduleFileToucher(repo);

    touch();
    repoState(repo, { repo: guard });
    touch();
    git(repo, ['diff', 'HEAD', '--'], { repo: guard });
    touch();
    workTreeTree(guard.root, head);
    touch();
    runGitSync(repo, ['status', '--porcelain=v1', '-z', '-uall'], process.env);
    touch();
    runGitSync(repo, ['diff', 'HEAD', '--'], process.env);
    assert.equal(fs.existsSync(marker), false, 'no git call ran the planted filter');

    const changed = guardChanges(guard).map((p) => fwd(path.relative(guard.root, p)));
    assert.deepEqual(changed.sort(), ['.git/modules/sub/config', 'sub/.gitattributes']);
    assert.throws(() => workTreeTree(guard.root, head, { repo: guard }), GitIntegrityError);

    touch();
    plainGit(repo, ['status', '--porcelain']);
    assert.equal(fs.existsSync(marker), true, 'the planted filter runs under plain git status');
  } finally {
    removeTempDir(dir);
  }
});

test('review diff collection and the workspace copy never run a filter planted in a submodule', () => {
  const dir = makeTempDir('claude-agy-gitguard-sub-');
  try {
    const { repo } = initRepoWithSubmodule(dir);
    const marker = path.join(dir, 'filter-ran');
    plantSubmoduleFilter(repo, markerFilterCommand(dir, marker));
    const touch = submoduleFileToucher(repo);

    touch();
    collectGitDiffContext({ cwd: repo, gitEnv: process.env });
    touch();
    const copy = createWorkspaceGuard({ roots: [repo] });
    copy.cleanup();
    assert.equal(fs.existsSync(marker), false, 'no git call ran the planted filter');

    touch();
    plainGit(repo, ['status', '--porcelain']);
    assert.equal(fs.existsSync(marker), true, 'the planted filter runs under plain git status');
  } finally {
    removeTempDir(dir);
  }
});

test('the work-tree tree records the commit checked out in a submodule and a submodule that was removed', () => {
  const dir = makeTempDir('claude-agy-gitguard-sub-');
  try {
    const { repo, sub } = initRepoWithSubmodule(dir);
    fs.writeFileSync(path.join(sub, 't.txt'), 't\n');
    runGit(sub, ['add', '-A']);
    runGit(sub, ['commit', '-q', '-m', 'move the submodule']);
    const subHead = runGit(sub, ['rev-parse', 'HEAD']).trim();
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');

    const guard = captureRepoGuard(repo);
    const tree = workTreeTree(guard.root, headOf(guard), { repo: guard });
    const entries = runGit(repo, ['ls-tree', tree]);
    assert.match(entries, new RegExp(`^160000 commit ${subHead}\tsub$`, 'm'));
    assert.match(entries, /\tb\.txt$/m);

    fs.rmSync(sub, { recursive: true, force: true });
    const after = captureRepoGuard(repo);
    const removed = runGit(repo, ['ls-tree', workTreeTree(after.root, headOf(after), { repo: after })]);
    assert.doesNotMatch(removed, /\tsub$/m);
    assert.match(removed, /\tb\.txt$/m);
  } finally {
    removeTempDir(dir);
  }
});

test('a config file included through another included file is guarded', () => {
  const { dir, repo } = setup();
  try {
    const second = path.join(dir, 'second.gitconfig');
    const first = path.join(dir, 'first.gitconfig');
    fs.writeFileSync(second, '[user]\n\tname = x\n');
    fs.writeFileSync(first, `[include]\n\tpath = ${fwd(second)}\n`);
    runGit(repo, ['config', 'include.path', fwd(first)]);
    const guard = captureRepoGuard(repo);
    assert.deepEqual(guardChanges(guard), []);
    fs.appendFileSync(second, '[core]\n\tfsmonitor = true\n');
    assert.deepEqual(guardChanges(guard), [path.resolve(second)]);
  } finally {
    removeTempDir(dir);
  }
});

test('a hook added during a task is reported, with no hooks directory before and in a configured core.hooksPath', () => {
  const { dir, repo } = setup();
  try {
    // Git reports the repository at its real location.
    const realRepo = fs.realpathSync.native(repo);
    const hooks = path.join(realRepo, '.git', 'hooks');
    fs.rmSync(hooks, { recursive: true, force: true });
    const guard = captureRepoGuard(repo);
    assert.deepEqual(guard.hookDirs, [path.resolve(hooks)]);
    fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, 'pre-commit'), '#!/bin/sh\nexit 0\n');
    assert.deepEqual(guardChanges(guard), [path.resolve(hooks), path.resolve(hooks, 'pre-commit')]);

    const shared = path.join(realRepo, '.githooks');
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, 'pre-push'), '#!/bin/sh\nexit 0\n');
    runGit(repo, ['config', 'core.hooksPath', '.githooks']);
    const configured = captureRepoGuard(repo);
    assert.deepEqual(configured.hookDirs, [path.resolve(hooks), path.resolve(shared)]);
    assert.deepEqual(guardChanges(configured), []);
    fs.appendFileSync(path.join(shared, 'pre-push'), 'touch /tmp/x\n');
    fs.writeFileSync(path.join(shared, 'post-checkout'), '#!/bin/sh\nexit 0\n');
    assert.deepEqual(guardChanges(configured), [path.resolve(shared, 'post-checkout'), path.resolve(shared, 'pre-push')]);
  } finally {
    removeTempDir(dir);
  }
});

test('a directory reached through a linked path is placed in the repository at its real location', () => {
  const { dir, repo } = setup();
  try {
    // Git reports the root at its real location, as it does for macOS's
    // /var -> /private/var and Windows 8.3 short names.
    fs.mkdirSync(path.join(repo, 'sub'));
    fs.writeFileSync(path.join(repo, 'sub', 'new.txt'), 'new\n');
    fs.writeFileSync(path.join(repo, 'top.txt'), 'top\n');
    const via = path.join(dir, 'via');
    fs.symlinkSync(repo, via, process.platform === 'win32' ? 'junction' : 'dir');
    const { root } = /** @type {NonNullable<ReturnType<typeof repoState>>} */ (repoState(via));
    assert.equal(pathInRepo(root, path.join(via, 'sub')), 'sub');
    assert.equal(pathInRepo(root, via), '');
    assert.deepEqual(touchedFiles(path.join(via, 'sub')), ['new.txt']);
    assert.deepEqual(touchedFiles(via).sort(), ['sub/new.txt', 'top.txt']);
  } finally {
    removeTempDir(dir);
  }
});

test('diff-files consumes the source field of a staged rename', () => {
  const repo = makeTempDir();
  try {
    initGitRepo(repo, { 'old-name.txt': 'rename me', '-name.txt': 'unrelated' });
    runGit(repo, ['mv', 'old-name.txt', 'new-name.txt']);
    assert.deepEqual(touchedFiles(repo), ['new-name.txt']);
  } finally {
    removeTempDir(repo);
  }
});
