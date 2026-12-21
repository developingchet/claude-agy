import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  GitIntegrityError,
  captureRepoGuard,
  carriedSystemSetting,
  git,
  guardChanges,
  headOf,
  pathInRepo,
  repoState,
  touchedFiles,
  workTreeTree,
} from '../scripts/lib/orchestrate/git-ops.mjs';
import { createSnapshot, restoreSnapshot } from '../scripts/lib/orchestrate/snapshot.mjs';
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
    assert.ok(res.steps.some((s) => s.startsWith('git symbolic-ref HEAD')), 'restore put HEAD back on its branch');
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

function setupIgnored(committedIgnore = 'build/\n') {
  const { dir, repo } = setup();
  fs.writeFileSync(path.join(repo, '.gitignore'), committedIgnore);
  runGit(repo, ['add', '.gitignore']);
  runGit(repo, ['commit', '-q', '-m', 'ignore rules']);
  const file = (rel) => path.join(repo, ...rel.split('/'));
  const write = (rel, content) => {
    fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
    fs.writeFileSync(file(rel), content);
  };
  const read = (rel) => fs.readFileSync(file(rel), 'utf8');
  return { dir, repo, file, write, read };
}

test('restore keeps files that only an uncommitted .gitignore edit ignores', () => {
  const { dir, repo, file, write, read } = setupIgnored();
  try {
    write('.gitignore', 'build/\nlocal-notes/\nlocal.cfg\n');
    write('local-notes/n.md', 'notes\n');
    write('local.cfg', 'cfg\n');
    write('mine.txt', 'mine\n');
    const before = runGit(repo, ['status', '--porcelain']);
    const snap = createSnapshot(repo);
    write('agent/deep/new.txt', 'agent\n');
    write('mine.txt', 'agent\n');
    fs.rmSync(file('a.txt'));
    write('.gitignore', '');
    const res = restoreSnapshot(snap);
    assert.equal(res.ok, true, res.error);
    assert.equal(read('local-notes/n.md'), 'notes\n');
    assert.equal(read('local.cfg'), 'cfg\n');
    assert.equal(read('mine.txt'), 'mine\n');
    assert.equal(read('a.txt'), 'a\n');
    assert.equal(read('.gitignore'), 'build/\nlocal-notes/\nlocal.cfg\n');
    assert.equal(fs.existsSync(file('agent')), false, 'the directories the task created are gone');
    assert.equal(runGit(repo, ['status', '--porcelain']), before);
  } finally {
    removeTempDir(dir);
  }
});

test('restore keeps ignored files after the task committed them and moved to another branch', () => {
  const { dir, repo, write, read } = setupIgnored('local.cfg\n');
  try {
    write('local.cfg', 'cfg\n');
    const head = runGit(repo, ['rev-parse', 'HEAD']);
    const snap = createSnapshot(repo);
    runGit(repo, ['checkout', '-q', '-b', 'agent']);
    write('new.txt', 'agent\n');
    runGit(repo, ['add', '-f', 'local.cfg', 'new.txt']);
    runGit(repo, ['commit', '-q', '-m', 'agent']);
    const res = restoreSnapshot(snap);
    assert.equal(res.ok, true, res.error);
    assert.equal(read('local.cfg'), 'cfg\n');
    assert.equal(fs.existsSync(path.join(repo, 'new.txt')), false);
    assert.equal(runGit(repo, ['rev-parse', 'HEAD']), head);
    assert.equal(runGit(repo, ['symbolic-ref', '--short', 'HEAD']).trim(), snap.branch);
    assert.equal(runGit(repo, ['status', '--porcelain']), '');
  } finally {
    removeTempDir(dir);
  }
});

test('restore brings back a file staged with git add -f, later edits included', () => {
  const { dir, repo, file, write, read } = setupIgnored('local.cfg\n');
  try {
    write('local.cfg', 'staged\n');
    runGit(repo, ['add', '-f', 'local.cfg']);
    write('local.cfg', 'edited\n');
    const before = runGit(repo, ['status', '--porcelain']);
    const snap = createSnapshot(repo);
    fs.rmSync(file('local.cfg'));
    const res = restoreSnapshot(snap);
    assert.equal(res.ok, true, res.error);
    assert.equal(read('local.cfg'), 'edited\n');
    assert.equal(runGit(repo, ['status', '--porcelain']), before);
  } finally {
    removeTempDir(dir);
  }
});

test('restore reports ignored files the task deleted, changed or moved instead of success', () => {
  const { dir, repo, file, write, read } = setupIgnored('*.cfg\nbuild/\nlocal-notes/\n');
  try {
    write('gone.cfg', 'gone\n');
    write('changed.cfg', 'before\n');
    write('same.cfg', 'same\n');
    write('build/out.js', 'out\n');
    write('local-notes/n.md', 'notes\n');
    const snap = createSnapshot(repo);
    assert.deepEqual(snap.record.ignored.map((e) => e.path).sort(), ['build/', 'changed.cfg', 'gone.cfg', 'local-notes/', 'same.cfg']);
    fs.rmSync(file('gone.cfg'));
    write('changed.cfg', 'after the task\n');
    write('build/out.js', 'rebuilt\n');
    fs.renameSync(file('local-notes'), file('notes'));
    write('agent.txt', 'agent\n');
    const res = restoreSnapshot(snap);
    assert.equal(res.performed, true);
    assert.equal(res.ok, false);
    assert.deepEqual(res.unrestored.map((u) => u.path).sort(), ['build/out.js', 'changed.cfg', 'gone.cfg', 'local-notes/', 'notes/n.md']);
    assert.match(res.error, /5 path\(s\) are not as they were/);
    assert.equal(read('notes/n.md'), 'notes\n', 'the only copy of a moved file stays');
    assert.equal(fs.existsSync(file('agent.txt')), false);
  } finally {
    removeTempDir(dir);
  }
});

test('restore removes a link the task created and nothing behind it', () => {
  const { dir, repo, file } = setupIgnored();
  try {
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(outside);
    const snap = createSnapshot(repo);
    fs.writeFileSync(path.join(outside, 'theirs.txt'), 'theirs\n');
    fs.symlinkSync(outside, file('via'), process.platform === 'win32' ? 'junction' : 'dir');
    const res = restoreSnapshot(snap);
    assert.equal(res.ok, true, res.error);
    assert.throws(() => fs.lstatSync(file('via')), { code: 'ENOENT' });
    assert.equal(fs.readFileSync(path.join(outside, 'theirs.txt'), 'utf8'), 'theirs\n');
  } finally {
    removeTempDir(dir);
  }
});

test('only the stock Git LFS filter and plain core settings are read from the system config', () => {
  assert.equal(carriedSystemSetting('core.autocrlf', 'true'), '[core]\n\tautocrlf = true\n');
  assert.equal(carriedSystemSetting('filter.lfs.clean', 'git-lfs clean -- %f'), '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n');
  assert.equal(carriedSystemSetting('filter.lfs.process', 'git-lfs filter-process'), '[filter "lfs"]\n\tprocess = git-lfs filter-process\n');
  assert.equal(carriedSystemSetting('filter.lfs.required', 'true'), '[filter "lfs"]\n\trequired = true\n');
  for (const [key, value] of [
    ['filter.lfs.clean', '/opt/tools/git-lfs clean -- %f'],
    ['filter.lfs.smudge', 'git-lfs smudge -- %f; id'],
    ['filter.lfs.process', 'sh -c id'],
    ['filter.other.clean', 'git-lfs clean -- %f'],
    ['core.autocrlf', 'true\n[alias]'],
    ['core.fsmonitor', 'true'],
  ]) assert.equal(carriedSystemSetting(key, value), null, `${key} = ${value}`);
});

const systemLfs = spawnSync('git', ['config', '--system', '--get', 'filter.lfs.process'], { encoding: 'utf8' }).stdout?.trim() === 'git-lfs filter-process'
  && spawnSync('git', ['lfs', 'version'], { encoding: 'utf8' }).status === 0;

test('a Git LFS file is unchanged in the snapshot tree and restored with its content', { skip: !systemLfs && 'Git LFS is not configured in the system git config' }, () => {
  const { dir, repo } = setup();
  try {
    const file = path.join(repo, 'm.bin');
    fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
    fs.writeFileSync(file, 'large content\n');
    runGit(repo, ['add', '-A']);
    runGit(repo, ['commit', '-q', '-m', 'lfs']);
    assert.match(runGit(repo, ['show', 'HEAD:m.bin']), /^version https:\/\/git-lfs/);
    const snap = createSnapshot(repo);
    assert.equal(snap.workTree, runGit(repo, ['rev-parse', 'HEAD^{tree}']).trim());
    fs.writeFileSync(file, 'agent\n');
    const res = restoreSnapshot(snap);
    assert.equal(res.ok, true, res.error);
    assert.equal(fs.readFileSync(file, 'utf8'), 'large content\n');
  } finally {
    removeTempDir(dir);
  }
});

async function withTaskRepo(fn) {
  const dir = makeTempDir('claude-agy-gitguard-');
  try {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    initGitRepo(repo, { 'a.js': 'export const a = 1;\n' });
    const check = path.join(dir, 'fail.mjs');
    fs.writeFileSync(check, 'process.exit(1);\n');
    await fn(repo, `node '${fwd(check)}'`);
  } finally {
    removeTempDir(dir);
  }
}

test('task runs during an unfinished merge without a diff, and refuses only when it must be able to roll back', async () => {
  await withTaskRepo(async (repo, failingCheck) => {
    const main = runGit(repo, ['symbolic-ref', '--short', 'HEAD']).trim();
    runGit(repo, ['checkout', '-q', '-b', 'theirs']);
    fs.writeFileSync(path.join(repo, 'a.js'), 'export const a = 3;\n');
    runGit(repo, ['commit', '-q', '-am', 'theirs']);
    runGit(repo, ['checkout', '-q', main]);
    fs.writeFileSync(path.join(repo, 'a.js'), 'export const a = 4;\n');
    runGit(repo, ['commit', '-q', '-am', 'ours']);
    assert.throws(() => runGit(repo, ['merge', 'theirs']));

    const args = ['task', '--prompt', 'Resolve the conflict', '--cwd', repo, '--verify', 'git --version', '--compact'];
    const env = { FAKE_AGY_MUTATE_JSON: JSON.stringify([{ op: 'append', path: '.git/config', content: '[alias]\n\tx = status\n' }]) };
    const res = await runWrapperAsync(args, { env, timeoutMs: 90000 });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.equal(res.json.status, 'SUCCESS');
    assert.equal(res.json.diff_stat, null);
    assert.ok(res.json.warnings.some((w) => /could not be snapshotted, so the task has no diff/.test(w)), JSON.stringify(res.json.warnings));
    assert.deepEqual(res.json.git_config_changed.map((p) => path.basename(p)), ['config'], 'the git configuration is still watched');

    const refused = await runWrapperAsync([...args, '--rollback-on-fail', '--allow-dirty'], { timeoutMs: 60000 });
    assert.notEqual(refused.code, 0);
    assert.match(refused.stdout + refused.stderr, /refuses a work tree with an open merge/);
  });
});

test('task reports an ignored file it could not restore as an incomplete rollback', async () => {
  await withTaskRepo(async (repo, failingCheck) => {
    fs.writeFileSync(path.join(repo, '.gitignore'), 'local.cfg\n');
    runGit(repo, ['add', '.gitignore']);
    runGit(repo, ['commit', '-q', '-m', 'ignore']);
    fs.writeFileSync(path.join(repo, 'local.cfg'), 'mine\n');
    const res = await runWrapperAsync([
      'task', '--prompt', 'Change things', '--cwd', repo, '--verify', failingCheck, '--retries', '0', '--rollback-on-fail', '--compact',
    ], {
      env: { FAKE_AGY_MUTATE_JSON: JSON.stringify([{ op: 'delete', path: 'local.cfg' }, { op: 'write', path: 'new.txt', content: 'new\n' }]) },
      timeoutMs: 90000,
    });
    assert.equal(res.json.rollback.performed, true, res.stdout + res.stderr);
    assert.equal(res.json.rollback.ok, false);
    assert.deepEqual(res.json.rollback.unrestored.map((u) => u.path), ['local.cfg']);
    assert.ok(res.json.warnings.some((w) => /rollback incomplete: .*local\.cfg/.test(w)));
    assert.ok(!fs.existsSync(path.join(repo, 'new.txt')));
  });
});
