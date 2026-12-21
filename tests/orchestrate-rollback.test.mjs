// Rollbacks in repositories whose state a snapshot commit alone does not
// hold: links, hidden index marks, repositories inside the repository, a
// sparse checkout, converted line endings and open operations.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { workTreeTree } from '../scripts/lib/orchestrate/git-ops.mjs';
import { createSnapshot, openOperation, restoreSnapshot } from '../scripts/lib/orchestrate/snapshot.mjs';
import { initGitRepo, makeTempDir, removeTempDir, runGit, runWrapperAsync } from './helpers/agy-harness.mjs';
import { initRepoWithSubmodule } from './helpers/git-submodule.mjs';

const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';
const pause = () => new Promise((resolve) => { setTimeout(resolve, 30); });

async function withRepo(files, fn) {
  const dir = makeTempDir('claude-agy-rollback-');
  try {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    initGitRepo(repo, files);
    const file = (rel) => path.join(repo, ...rel.split('/'));
    const write = (rel, content) => {
      fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
      fs.writeFileSync(file(rel), content);
    };
    await fn({ dir, repo, file, write, read: (rel) => fs.readFileSync(file(rel), 'utf8') });
  } finally {
    removeTempDir(dir);
  }
}

const paths = (res) => (res.unrestored || []).map((item) => item.path).sort();

for (const dirty of [false, true]) {
  test(`restore replaces a link the task put over a tracked directory, in a ${dirty ? 'dirty' : 'clean'} work tree`, async () => {
    await withRepo({ 'data/a.txt': 'mine\n', 'b.txt': 'b\n' }, async ({ dir, repo, file, write, read }) => {
      const outside = path.join(dir, 'outside');
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 'a.txt'), 'theirs\n');
      if (dirty) write('u.txt', 'u\n');
      const before = runGit(repo, ['status', '--porcelain']);
      const snap = createSnapshot(repo);
      await pause();
      fs.rmSync(file('data'), { recursive: true });
      fs.symlinkSync(outside, file('data'), LINK_TYPE);
      const res = restoreSnapshot(snap);
      assert.equal(res.ok, true, res.error);
      assert.ok(fs.lstatSync(file('data')).isDirectory());
      assert.equal(read('data/a.txt'), 'mine\n');
      assert.equal(fs.readFileSync(path.join(outside, 'a.txt'), 'utf8'), 'theirs\n');
      assert.equal(runGit(repo, ['status', '--porcelain']), before);
    });
  });
}

for (const mark of ['--assume-unchanged', '--skip-worktree']) {
  test(`restore brings back a local edit hidden by ${mark}, and the mark`, async () => {
    await withRepo({ 'app.cfg': 'committed\n', 'a.txt': 'a\n' }, async ({ repo, write, read }) => {
      runGit(repo, ['update-index', mark, 'app.cfg']);
      write('app.cfg', 'local\n');
      const marks = runGit(repo, ['ls-files', '-v']);
      const snap = createSnapshot(repo);
      assert.equal(snap.dirty, true);
      await pause();
      write('app.cfg', 'task\n');
      write('a.txt', 'task\n');
      const res = restoreSnapshot(snap);
      assert.equal(res.ok, true, res.error);
      assert.equal(read('app.cfg'), 'local\n');
      assert.equal(read('a.txt'), 'a\n');
      assert.equal(runGit(repo, ['ls-files', '-v']), marks);
    });
  });
}

test('restore keeps a sparse checkout sparse, and its missing files are no deletions', async () => {
  await withRepo({ 'in/a.txt': 'a\n', 'out/b.txt': 'b\n' }, async ({ repo, file, write, read }) => {
    runGit(repo, ['sparse-checkout', 'set', 'in']);
    assert.equal(fs.existsSync(file('out')), false);
    const marks = runGit(repo, ['ls-files', '-v']);
    const snap = createSnapshot(repo);
    assert.equal(snap.workTree, runGit(repo, ['rev-parse', 'HEAD^{tree}']).trim());
    assert.equal(snap.dirty, false);
    await pause();
    write('in/a.txt', 'task\n');
    // Windows gives a name reused within seconds its old creation time, so
    // the file would not count as new there.
    if (process.platform !== 'win32') write('out/b.txt', 'task\n');
    const res = restoreSnapshot(snap);
    assert.equal(res.ok, true, res.error);
    assert.equal(read('in/a.txt'), 'a\n');
    assert.equal(fs.existsSync(file('out')), false);
    assert.equal(runGit(repo, ['ls-files', '-v']), marks);
    assert.equal(runGit(repo, ['status', '--porcelain']), '');
  });
});

test('a task cannot hide a deletion from its diff with --skip-worktree', async () => {
  await withRepo({ 'a.txt': 'a\n', 'b.txt': 'b\n' }, async ({ repo, file }) => {
    const snap = createSnapshot(repo, { rollback: false });
    runGit(repo, ['update-index', '--skip-worktree', 'a.txt']);
    fs.rmSync(file('a.txt'));
    const tree = workTreeTree(snap.root, snap.head, { repo: snap.guard });
    assert.equal(runGit(repo, ['ls-tree', '--name-only', tree]).trim(), 'b.txt');
  });
});

test('restore reports an embedded repository that was deleted or moved to another commit', async () => {
  await withRepo({ 'a.txt': 'a\n' }, async ({ repo, file }) => {
    for (const name of ['gone', 'moved', 'same']) {
      fs.mkdirSync(file(name));
      initGitRepo(file(name), { 'n.txt': 'n\n' });
    }
    const snap = createSnapshot(repo);
    await pause();
    fs.rmSync(file('gone'), { recursive: true, force: true });
    runGit(file('moved'), ['commit', '-q', '--allow-empty', '-m', 'more']);
    const res = restoreSnapshot(snap);
    assert.equal(res.performed, true, res.error);
    assert.equal(res.ok, false);
    assert.deepEqual(paths(res), ['gone', 'moved']);
    assert.ok(fs.existsSync(file('same/n.txt')));
  });
});

test('restore reports a submodule at another commit', async () => {
  const dir = makeTempDir('claude-agy-rollback-sub-');
  try {
    const { repo, sub } = initRepoWithSubmodule(dir);
    const snap = createSnapshot(repo);
    runGit(sub, ['commit', '-q', '--allow-empty', '-m', 'more']);
    const res = restoreSnapshot(snap);
    assert.equal(res.ok, false);
    assert.deepEqual(paths(res), ['sub']);
  } finally {
    removeTempDir(dir);
  }
});

test('restore gives files back byte for byte where git would convert their line endings', async () => {
  await withRepo({ 'tracked.sh': 'echo a\n', 'a.txt': 'a\n' }, async ({ repo, write, read }) => {
    runGit(repo, ['config', 'core.autocrlf', 'true']);
    write('new.sh', '#!/bin/sh\necho hi\n');
    write('mixed.txt', 'one\r\ntwo\n');
    const snap = createSnapshot(repo);
    await pause();
    for (const rel of ['tracked.sh', 'new.sh', 'mixed.txt']) write(rel, 'task\n');
    const res = restoreSnapshot(snap);
    assert.equal(res.ok, true, res.error);
    assert.equal(read('tracked.sh'), 'echo a\n');
    assert.equal(read('new.sh'), '#!/bin/sh\necho hi\n');
    assert.equal(read('mixed.txt'), 'one\r\ntwo\n');
  });
});

test('restore puts back names that changed only by case', async () => {
  await withRepo({ 'Dir/x.txt': 'x\n' }, async ({ repo, file, write }) => {
    write('Notes.txt', 'n\n');
    write('Loose/y.txt', 'y\n');
    const snap = createSnapshot(repo);
    await pause();
    fs.renameSync(file('Notes.txt'), file('notes.txt'));
    fs.renameSync(file('Dir'), file('dir'));
    fs.renameSync(file('Loose'), file('loose'));
    write('loose/new.txt', 'new\n');
    const res = restoreSnapshot(snap);
    const names = fs.readdirSync(repo);
    for (const name of ['Dir', 'Loose', 'Notes.txt']) assert.ok(names.includes(name), `${name} in ${names}`);
    assert.deepEqual(fs.readdirSync(file('Loose')), ['y.txt']);
    if (fs.existsSync(file('NOTES.TXT'))) assert.equal(res.ok, true, res.error);
  });
});

test('restore leaves a link at the place of a file and what it points to apart', { skip: process.platform === 'win32' && 'links to files need a privilege' }, async () => {
  await withRepo({ 'a.txt': 'a\n' }, async ({ dir, repo, file, read }) => {
    const target = path.join(dir, 'theirs.txt');
    fs.writeFileSync(target, 'theirs\n');
    const snap = createSnapshot(repo);
    await pause();
    fs.rmSync(file('a.txt'));
    fs.symlinkSync(target, file('a.txt'));
    const res = restoreSnapshot(snap);
    assert.equal(res.ok, true, res.error);
    assert.ok(fs.lstatSync(file('a.txt')).isFile());
    assert.equal(read('a.txt'), 'a\n');
    assert.equal(fs.readFileSync(target, 'utf8'), 'theirs\n');
  });
});

test('restore puts file permissions back', { skip: process.platform === 'win32' && 'Windows has no permission bits' }, async () => {
  await withRepo({ 'a.txt': 'a\n' }, async ({ repo, file, write }) => {
    write('key.txt', 'k\n');
    fs.chmodSync(file('key.txt'), 0o600);
    const snap = createSnapshot(repo);
    await pause();
    fs.rmSync(file('key.txt'));
    const res = restoreSnapshot(snap);
    assert.equal(res.ok, true, res.error);
    assert.equal(fs.statSync(file('key.txt')).mode & 0o777, 0o600);
  });
});

test('restore reports a file git could not write back, also when its size is the same', { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'needs a directory this account may not write to' }, async () => {
  await withRepo({ 'data/a.txt': 'mine\n', 'data/b.txt': 'b\n' }, async ({ repo, file, write, read }) => {
    const snap = createSnapshot(repo);
    await pause();
    write('data/a.txt', 'task\n');
    fs.chmodSync(file('data'), 0o555);
    try {
      const res = restoreSnapshot(snap);
      assert.equal(read('data/a.txt'), 'task\n');
      assert.equal(res.ok, false);
      assert.deepEqual(paths(res), ['data/a.txt']);
    } finally {
      fs.chmodSync(file('data'), 0o755);
    }
  });
});

test('a rollback is refused while a merge, cherry-pick, revert or rebase is open', async () => {
  await withRepo({ 'a.txt': 'a\n' }, async ({ dir, repo, file, write }) => {
    const main = runGit(repo, ['symbolic-ref', '--short', 'HEAD']).trim();
    runGit(repo, ['checkout', '-q', '-b', 'side']);
    write('b.txt', 'b\n');
    runGit(repo, ['add', '-A']);
    runGit(repo, ['commit', '-q', '-m', 'side']);
    runGit(repo, ['checkout', '-q', main]);
    assert.equal(openOperation(repo), null);
    runGit(repo, ['merge', '-q', '--no-commit', '--no-ff', 'side']);
    assert.equal(openOperation(repo), 'merge');
    const snap = createSnapshot(repo);
    const res = restoreSnapshot(snap);
    assert.equal(res.performed, false);
    assert.match(res.error, /a merge was open/);
    assert.ok(fs.existsSync(file('.git/MERGE_HEAD')));

    const check = path.join(dir, 'ok.mjs');
    fs.writeFileSync(check, '');
    const refused = await runWrapperAsync([
      'task', '--prompt', 'Change things', '--cwd', repo, '--verify', `node '${check.replace(/\\/g, '/')}'`, '--rollback-on-fail', '--allow-dirty', '--compact',
    ], { timeoutMs: 60000 });
    assert.notEqual(refused.code, 0);
    assert.match(refused.stdout + refused.stderr, /open merge/);

    runGit(repo, ['merge', '--abort']);
    for (const [name, operation] of [['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase']]) {
      fs.writeFileSync(file(`.git/${name}`), '');
      assert.equal(openOperation(repo), operation);
      fs.rmSync(file(`.git/${name}`));
    }
  });
});
