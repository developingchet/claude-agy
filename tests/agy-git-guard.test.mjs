import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { captureRunRepoGuard, gitProtectPaths, watchGitControls } from '../scripts/lib/containment/git-guard.mjs';
import { quarantineCreatedConfig, quarantineWarnings } from '../scripts/lib/containment/quarantine.mjs';
import { initGitRepo, makeTempDir, removeTempDir, runGit } from './helpers/agy-harness.mjs';
import { initRepoWithSubmodule } from './helpers/git-submodule.mjs';

function withTempDirSync(fn) {
  const dir = makeTempDir();
  try { fn(dir); } finally { removeTempDir(dir); }
}

const fwd = (p) => p.replace(/\\/g, '/');

function guardOf(dir) {
  const { guard, error } = captureRunRepoGuard(dir);
  assert.equal(error, null);
  assert.ok(guard);
  return guard;
}

// The quarantine joins paths the way Linux, where containment runs, does.
function posixScope({ watchedFiles, stateMounts }) {
  return { watchedFiles: watchedFiles.map(fwd), stateMounts: stateMounts.map((m) => ({ dest: fwd(m.dest) })) };
}

test('commondir, config.worktree and included configuration are protected in every git directory of a repository', () => {
  withTempDirSync((dir) => {
    const { repo } = initRepoWithSubmodule(dir);
    runGit(repo, ['worktree', 'add', '-q', '../wt']);
    fs.writeFileSync(path.join(repo, 'team.gitconfig'), '[alias]\n\tst = status\n');
    runGit(repo, ['config', '--add', 'include.path', '../team.gitconfig']);
    runGit(repo, ['config', '--add', 'include.path', '../local.gitconfig']);

    const guard = guardOf(repo);
    const protect = gitProtectPaths(guard).map((p) => fwd(path.relative(guard.root, p)));
    for (const gitDir of ['.git', '.git/worktrees/wt', '.git/modules/sub']) {
      assert.ok(protect.includes(`${gitDir}/commondir`), `${gitDir}/commondir`);
      assert.ok(protect.includes(`${gitDir}/config.worktree`), `${gitDir}/config.worktree`);
    }
    assert.ok(protect.includes('team.gitconfig'));

    const watched = watchGitControls(guard, [repo]).watchedFiles.map((p) => fwd(path.relative(guard.root, p)));
    assert.deepEqual(watched.sort(), [
      '.git/commondir',
      '.git/config.worktree',
      '.git/modules/sub/commondir',
      '.git/modules/sub/config.worktree',
      '.git/worktrees/wt/config.worktree',
      'local.gitconfig',
    ], 'the files that exist are mounted read-only and are not watched');
  });
});

test('a commondir file that a run creates is moved aside, so git reads the repository\'s own configuration again', () => {
  withTempDirSync((dir) => {
    // Git reports full names, also where TEMP holds an 8.3 name.
    const repo = path.join(fs.realpathSync.native(dir), 'repo');
    const planted = path.join(repo, 'planted');
    fs.mkdirSync(repo);
    initGitRepo(repo, { 'a.txt': 'a\n' });
    const scope = posixScope(watchGitControls(guardOf(repo), [repo]));

    fs.cpSync(path.join(repo, '.git'), planted, { recursive: true });
    fs.writeFileSync(path.join(repo, '.git', 'commondir'), '../planted\n');
    const commonDir = () => path.basename(runGit(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim());
    assert.equal(commonDir(), 'planted', 'git follows the planted file');

    const moved = quarantineCreatedConfig(scope);
    assert.deepEqual(moved.failed, []);
    assert.deepEqual(moved.quarantined.map((q) => path.posix.basename(q.path)), ['commondir']);
    assert.equal(commonDir(), '.git');
    assert.match(quarantineWarnings(moved)[0], /^QUARANTINED CONFIGURATION: .*git on the host/);
  });
});

test('a directory that is not a repository has no git control files to watch', () => {
  withTempDirSync((dir) => {
    const { guard } = captureRunRepoGuard(dir);
    assert.deepEqual(watchGitControls(guard, [dir]), { watchedFiles: [], stateMounts: [] });
  });
});
