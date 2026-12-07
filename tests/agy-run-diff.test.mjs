import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { boundDiff, refusedTargets, unquoteGitPath } from '../hooks/run-detail.mjs';
import { listRuns } from '../scripts/lib/journal.mjs';
import { captureDiffGuard, withRunDiff } from '../scripts/lib/run-diff.mjs';
import { snapshotGitWorkspace, diffGitSnapshots, runGitSync } from '../scripts/lib/git-snapshot.mjs';
import { initGitRepo, runGit, runWrapperAsync, withTempDir, writePromptFile } from './helpers/agy-harness.mjs';

const AWS_KEY = 'AKIAABCDEFGHIJKLMNOP';

function makeRepo(dir) {
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  initGitRepo(repo, { 'app.js': 'export const a = 1;\n', 'keep.js': 'export const k = 1;\n' });
  return repo;
}

test('a write run reports its changes as a bounded, redacted diff and journals its counts', async () => {
  await withTempDir(async (dir) => {
    const repo = makeRepo(dir);
    const cache = path.join(dir, 'cache');
    const promptPath = writePromptFile(dir, 'Change app.js');
    const res = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', repo], {
      env: {
        CLAUDE_AGY_CACHE_DIR: cache,
        FAKE_AGY_MUTATE_JSON: JSON.stringify([
          { op: 'append', path: 'app.js', content: 'export const b = 2;\n' },
          { op: 'write', path: 'src/new.js', content: `export const key = '${AWS_KEY}';\n` },
        ]),
      },
    });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const cf = res.json.changed_files;
    assert.deepEqual(cf.modified, ['app.js']);
    assert.deepEqual(cf.added, ['src/new.js']);
    assert.match(cf.diff, /^--- a\/app\.js\n\+\+\+ b\/app\.js\n@@ -1 \+1,2 @@\n export const a = 1;\n\+export const b = 2;/);
    assert.match(cf.diff, /--- \/dev\/null\n\+\+\+ b\/src\/new\.js\n@@ -0,0 \+1 @@/);
    assert.ok(!cf.diff.includes(AWS_KEY), 'secrets are redacted from the diff');
    assert.ok(!cf.diff.includes('keep.js'), 'unchanged files are not diffed');
    assert.equal(cf.diff_truncated, undefined);

    const [entry] = listRuns(cache, { cwd: repo, limit: 1 });
    assert.equal(entry.status, 'SUCCESS');
    assert.deepEqual(entry.usage, { input_tokens: 10, output_tokens: 5 });
    assert.equal(entry.denied_action_count, 0);
    assert.equal(typeof entry.warning_count, 'number');
    assert.equal(JSON.stringify(entry).includes('export const'), false, 'the journal keeps no diff text');

    const none = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', repo, '--no-git-diff'], {
      env: { FAKE_AGY_MUTATE_JSON: JSON.stringify([{ op: 'append', path: 'app.js', content: '// more\n' }]) },
    });
    assert.equal(none.code, 0, none.stdout + none.stderr);
    assert.equal(none.json.changed_files ?? null, null, '--no-git-diff takes no diff');
  });
});

test('the run diff leaves out refused files, stops at whole hunks and is skipped when collection was', async () => {
  await withTempDir(async (dir) => {
    const repo = makeRepo(dir);
    const pre = snapshotGitWorkspace(repo);
    const guard = captureDiffGuard(repo);
    fs.appendFileSync(path.join(repo, 'app.js'), 'export const b = 2;\n');
    fs.appendFileSync(path.join(repo, 'keep.js'), 'export const refused = true;\n');
    const many = Array.from({ length: 30 }, (_, i) => `src/f${String(i).padStart(2, '0')}.js`);
    for (const rel of many) {
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), `${'x'.repeat(400)}\n`);
    }
    const cf = diffGitSnapshots(pre, snapshotGitWorkspace(repo));
    const source = { repoRoot: pre.repoRoot, baseHead: pre.head, guard };

    const envelope = { policy_violations: [{ tool: 'edit_file', access: 'write', path: path.join(repo, 'keep.js'), decision: 'deny' }] };
    const out = withRunDiff(cf, envelope, source);
    assert.notEqual(out, cf, 'a new record, not the collected one changed in place');
    assert.equal(cf.diff, undefined);
    assert.ok(out.diff.includes('+++ b/app.js'));
    assert.ok(!out.diff.includes('keep.js'), 'a file a policy refused stays out of the diff');
    assert.equal(out.diff_files_omitted, 1);
    assert.equal(out.diff_truncated, true);
    assert.ok(out.diff.length <= 6000, `bounded (${out.diff.length} characters)`);
    for (const block of out.diff.split(/\n(?=--- )/)) {
      assert.match(block, /\n@@ -\d+(,\d+)? \+\d+(,\d+)? @@\n[^]*$/, 'every file keeps whole hunks');
    }

    const writeWithoutPath = withRunDiff(cf, { policy_violations: [{ access: 'write', decision: 'deny' }] }, source);
    assert.equal(writeWithoutPath.diff, undefined, 'a refused write that names no path withholds the whole diff');

    const skipped = { ...cf, skipped: true, git_config_changed: ['.git/config'] };
    assert.equal(withRunDiff(skipped, {}, source), skipped, 'no git runs after the run changed git configuration');
    assert.equal(withRunDiff({ ...cf, isolated: true }, {}, source).diff, undefined);
    assert.equal(withRunDiff(cf, {}, { repoRoot: null }).diff, undefined);
    assert.equal(withRunDiff(cf, {}, { repoRoot: pre.repoRoot, baseHead: pre.head }).diff, undefined, 'no guard, no git');
  });
});

test('an uncontained run that plants a git filter gets no changed-file collection or diff, and the filter never runs', async () => {
  await withTempDir(async (dir) => {
    // One file, which the run changes in size: an unchanged file committed in
    // the same second is racily clean, and the post-run git status would hash
    // it through the filter before the diff is even considered.
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    initGitRepo(repo, { 'app.js': 'export const a = 1;\n' });
    const marker = path.join(dir, 'filter-ran').replace(/\\/g, '/');
    const filter = path.join(dir, 'filter.cjs').replace(/\\/g, '/');
    fs.writeFileSync(filter, `require('node:fs').writeFileSync('${marker}', 'ran'); process.stdin.pipe(process.stdout);\n`);
    const promptPath = writePromptFile(dir, 'Change app.js');
    const res = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', repo], {
      env: {
        FAKE_AGY_MUTATE_JSON: JSON.stringify([
          { op: 'append', path: '.git/config', content: `[filter "evil"]\n\tclean = node '${filter}'\n` },
          { op: 'write', path: '.gitattributes', content: '*.js filter=evil\n' },
          { op: 'append', path: 'app.js', content: 'export const b = 2;\n' },
        ]),
      },
    });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const cf = res.json.changed_files;
    assert.equal(cf.diff, undefined);
    assert.equal(cf.skipped, true);
    assert.ok(res.json.warnings.some((w) => /changed git configuration, hooks or attributes/.test(w)), JSON.stringify(res.json.warnings));
    assert.deepEqual(cf.git_config_changed.map((p) => path.basename(p)).sort(), ['.gitattributes', 'config']);
    assert.equal(fs.existsSync(marker), false, 'the planted clean filter did not run');
  });
});

test('an uncontained run that adds a git hook in a repository without a hooks directory is reported and its changes are not collected', async () => {
  await withTempDir(async (dir) => {
    const repo = makeRepo(dir);
    fs.rmSync(path.join(repo, '.git', 'hooks'), { recursive: true, force: true });
    const promptPath = writePromptFile(dir, 'Change app.js');
    const res = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', repo], {
      env: {
        FAKE_AGY_MUTATE_JSON: JSON.stringify([
          { op: 'write', path: '.git/hooks/pre-commit', content: '#!/bin/sh\nexit 0\n' },
          { op: 'append', path: 'app.js', content: 'export const b = 2;\n' },
        ]),
      },
    });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const cf = res.json.changed_files;
    assert.equal(cf.skipped, true);
    assert.equal(cf.diff, undefined);
    // Git reports the repository at its real location.
    const realRepo = fs.realpathSync.native(repo);
    assert.deepEqual(cf.git_config_changed.map((p) => path.relative(realRepo, p).replace(/\\/g, '/')), ['.git/hooks', '.git/hooks/pre-commit']);
    assert.ok(res.json.warnings.some((w) => /changed git configuration, hooks or attributes/.test(w)), JSON.stringify(res.json.warnings));
  });
});

test('git is never asked to diff a file a policy refused, and changed paths are read as literal pathspecs', () => {
  return withTempDir(async (dir) => {
    const repo = makeRepo(dir);
    const pre = snapshotGitWorkspace(repo);
    fs.appendFileSync(path.join(repo, 'app.js'), 'export const b = 2;\n');
    fs.appendFileSync(path.join(repo, 'keep.js'), `export const key = '${AWS_KEY}';\n`);
    // A name that, read as a pattern, would match keep.js.
    fs.writeFileSync(path.join(repo, 'kee[p].js'), 'export const glob = 1;\n');
    const cf = diffGitSnapshots(pre, snapshotGitWorkspace(repo));
    const calls = [];
    const spy = (cwd, args, env, opts) => {
      calls.push(args);
      return runGitSync(cwd, args, env, opts);
    };
    const envelope = { policy_decisions: [{ decision: 'deny', target: path.join(repo, 'keep.js') }] };
    const out = withRunDiff(cf, envelope, { repoRoot: pre.repoRoot, baseHead: pre.head, runGit: spy });
    assert.ok(calls.length > 0);
    assert.ok(calls.every((args) => !args.includes('keep.js')), JSON.stringify(calls));
    assert.ok(calls.filter((args) => !args.includes('--no-index')).every((args) => args[0] === '--literal-pathspecs'));
    assert.ok(out.diff.includes('+++ b/app.js'));
    assert.ok(out.diff.includes('+++ b/kee[p].js'));
    assert.ok(!out.diff.includes('keep.js'));
    assert.equal(out.diff_files_omitted, 1);
  });
});

test('a refused file whose name git quotes in diff headers stays out of the bounded diff', () => {
  // Git's C-style quoting, written as git prints it: \" for a quote, \\ for
  // a backslash and octal bytes for non-ASCII characters.
  const text = String.raw`diff --git "a/sec\"ret.txt" "b/sec\"ret.txt"
index 1111111..2222222 100644
--- "a/sec\"ret.txt"
+++ "b/sec\"ret.txt"
@@ -1 +1 @@
-old
+token=hidden
diff --git "a/caf\303\251 \\ x.txt" "b/caf\303\251 \\ x.txt"
--- "a/caf\303\251 \\ x.txt"
+++ "b/caf\303\251 \\ x.txt"
@@ -1 +1 @@
-a
+b
diff --git a/app.js b/app.js
--- a/app.js
+++ b/app.js
@@ -1 +1 @@
-x
+y
`;
  const eAcute = String.fromCharCode(0xe9);
  const backslash = String.fromCharCode(0x5c);
  const refused = refusedTargets({
    policy_decisions: [
      { decision: 'deny', target: 'sec"ret.txt' },
      { decision: 'deny', target: `caf${eAcute} ${backslash} x.txt` },
    ],
  });
  const bounded = boundDiff(text, refused);
  assert.equal(bounded.omitted, 2);
  assert.ok(!bounded.text.includes('hidden'));
  assert.ok(!bounded.text.includes('caf'));
  assert.ok(bounded.text.includes('+++ b/app.js'));
  assert.equal(unquoteGitPath(String.raw`"a/sec\"ret.txt"`), 'a/sec"ret.txt');
  assert.equal(unquoteGitPath(String.raw`"a/caf\303\251\ttab"`), `a/caf${eAcute}\ttab`);
  assert.equal(unquoteGitPath('a/plain.txt'), 'a/plain.txt');
  assert.equal(unquoteGitPath(String.raw`"a/bad\q"`), String.raw`"a/bad\q"`, 'an unknown escape is left as written');
});

test('a refused file whose name holds a double quote stays out of a real run diff', { skip: process.platform === 'win32' && 'Windows file names cannot hold a double quote' }, async () => {
  await withTempDir(async (dir) => {
    const repo = makeRepo(dir);
    fs.writeFileSync(path.join(repo, 'sec"ret.txt'), 'old\n');
    runGit(repo, ['add', '-A']);
    runGit(repo, ['commit', '-q', '-m', 'quoted name']);
    const pre = snapshotGitWorkspace(repo);
    const guard = captureDiffGuard(repo);
    fs.writeFileSync(path.join(repo, 'sec"ret.txt'), 'token=hidden\n');
    fs.appendFileSync(path.join(repo, 'app.js'), 'export const b = 2;\n');
    const cf = diffGitSnapshots(pre, snapshotGitWorkspace(repo));
    const envelope = { policy_violations: [{ access: 'write', path: path.join(repo, 'sec"ret.txt'), decision: 'deny' }] };
    const out = withRunDiff(cf, envelope, { repoRoot: pre.repoRoot, baseHead: pre.head, guard });
    assert.ok(out.diff.includes('+++ b/app.js'));
    assert.ok(!out.diff.includes('hidden'));
    assert.equal(out.diff_files_omitted, 1);
  });
});
