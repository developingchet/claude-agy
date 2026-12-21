import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { EXIT, READ_ONLY_SETTINGS } from '../scripts/agy.mjs';
import { gitProgram } from '../scripts/lib/git-isolation.mjs';
import { runGitSync } from '../scripts/lib/git-snapshot.mjs';
import { git } from '../scripts/lib/orchestrate/git-ops.mjs';
import {
  collectGitDiffContext,
  createIsolatedSnapshot,
  redactSecrets,
} from '../scripts/lib/review.mjs';
import { createWorkspaceGuard } from '../scripts/lib/workspace-guard.mjs';
import {
  baseEnv,
  initGitRepo,
  runGit,
  runWrapperAsync,
  withTempDir,
  writePromptFile,
} from './helpers/agy-harness.mjs';

// ---------------------------------------------------------------------------
// 14. Git workspace verification & --read-only
// ---------------------------------------------------------------------------
test('14a. Git workspace verification detects modified/added files and handles pre-existing dirty files accurately', async () => {
  await withTempDir(async (dir) => {
    const repoDir = path.join(dir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir, {
      'a.txt': 'original a\n',
      'dirty.txt': 'original dirty\n',
    });

    const promptPath = writePromptFile(dir, 'Edit workspace files.');

    // Make dirty.txt dirty BEFORE delegation
    fs.writeFileSync(path.join(repoDir, 'dirty.txt'), 'pre-existing user edit\n', 'utf8');

    // Run 1: modify a.txt, add b.txt, leave dirty.txt untouched
    const mut1 = JSON.stringify([
      { op: 'write', path: 'a.txt', content: 'modified by agy\n' },
      { op: 'write', path: 'b.txt', content: 'created by agy\n' },
    ]);
    const res1 = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', repoDir],
      { env: { FAKE_AGY_MUTATE_JSON: mut1 } },
    );

    assert.equal(res1.code, EXIT.SUCCESS);
    const { diff: diff1, ...files1 } = res1.json?.changed_files ?? {};
    assert.match(diff1, /^--- a\/a\.txt\n\+\+\+ b\/a\.txt\n@@ -1 \+1 @@\n-original a\n\+modified by agy\n/);
    assert.match(diff1, /--- \/dev\/null\n\+\+\+ b\/b\.txt\n/);
    assert.ok(!diff1.includes('dirty.txt'), 'a file the run did not touch is not diffed');
    assert.deepEqual(files1, {
      is_git_repo: true,
      added: ['b.txt'],
      modified: ['a.txt'],
      deleted: [],
      head_changed: false,
      unexpected_in_readonly: false,
    });

    // Run 2: modify already-dirty dirty.txt further -> MUST be detected via content hash
    const mut2 = JSON.stringify([
      { op: 'append', path: 'dirty.txt', content: 'additional edit by agy\n' },
    ]);
    const res2 = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', repoDir],
      { env: { FAKE_AGY_MUTATE_JSON: mut2 } },
    );

    assert.equal(res2.code, EXIT.SUCCESS);
    const { diff: diff2, ...files2 } = res2.json?.changed_files ?? {};
    // Against the commit, so the edit the file already had shows too.
    assert.match(diff2, /\+pre-existing user edit\n\+additional edit by agy/);
    assert.deepEqual(files2, {
      is_git_repo: true,
      added: [],
      modified: ['dirty.txt'],
      deleted: [],
      head_changed: false,
      unexpected_in_readonly: false,
    });
  });
});

test('14b. --read-only passes --mode plan + --settings lock (not --mode auto) and flags unexpected edits', async () => {
  await withTempDir(async (dir) => {
    const repoDir = path.join(dir, 'ro-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir, { 'a.txt': 'clean\n' });

    const promptPath = writePromptFile(dir, 'Read-only code review.');
    const recordFile = path.join(dir, 'ro-record.json');
    const mut = JSON.stringify([{ op: 'write', path: 'a.txt', content: 'unexpected write!\n' }]);

    const res = await runWrapperAsync(
      ['run', '--read-only', '--prompt-file', promptPath, '--cwd', repoDir],
      {
        env: {
          FAKE_AGY_RECORD_FILE: recordFile,
          FAKE_AGY_MUTATE_JSON: mut,
        },
      },
    );

    assert.equal(res.code, EXIT.SUCCESS);
    assert.equal(res.json?.mode, 'read-only');

    const rec = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    const modeIdx = rec.argv.indexOf('--mode');
    assert.notEqual(modeIdx, -1);
    assert.equal(rec.argv[modeIdx + 1], 'plan');
    assert.ok(!rec.argv.includes('auto'), '--read-only must not pass --mode auto');

    const settingsIdx = rec.argv.indexOf('--settings');
    assert.notEqual(settingsIdx, -1);
    assert.equal(rec.argv[settingsIdx + 1], READ_ONLY_SETTINGS);
    assert.ok(rec.argv.includes('--disable-slash-commands'), '--read-only must pass --disable-slash-commands by default');

    assert.equal(res.json?.changed_files?.is_git_repo, true);
    assert.deepEqual(res.json?.changed_files?.modified, ['a.txt']);
    assert.equal(res.json?.changed_files?.unexpected_in_readonly, true);
    assert.ok(
      (res.json?.warnings ?? []).some((w) => /unexpected.*read-only/i.test(w)),
      'Expected read-only mutation warning',
    );
  });
});

test('16h. Git verification tracks renames (git mv), deletions, untracked-dir mutations (-uall), and HEAD commits in --read-only', async () => {
  await withTempDir(async (dir) => {
    const repoDir = path.join(dir, 'git-edge-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir, {
      'old.txt': 'rename me\n',
      'drop.txt': 'delete me\n',
    });
    // Create a pre-existing untracked directory with a file
    const untrackedDir = path.join(repoDir, 'untracked-dir');
    fs.mkdirSync(untrackedDir, { recursive: true });
    fs.writeFileSync(path.join(untrackedDir, 'existing.txt'), 'before\n', 'utf8');

    const promptPath = writePromptFile(dir, 'Perform complex git mutations.');

    // Run 1: git mv, delete, and add a file inside pre-existing untracked directory
    const mut1 = JSON.stringify([
      { op: 'git', args: ['mv', 'old.txt', 'renamed.txt'] },
      { op: 'delete', path: 'drop.txt' },
      { op: 'write', path: 'untracked-dir/new-inside.txt', content: 'added inside untracked dir\n' },
    ]);
    const r1 = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', repoDir], {
      env: { FAKE_AGY_MUTATE_JSON: mut1 },
    });
    assert.equal(r1.code, EXIT.SUCCESS, `r1 failed: ${JSON.stringify(r1.json)} stderr=${r1.stderr}`);
    assert.equal(r1.json?.changed_files?.is_git_repo, true);
    assert.deepEqual(r1.json?.changed_files?.added, ['renamed.txt', 'untracked-dir/new-inside.txt']);
    assert.deepEqual(r1.json?.changed_files?.deleted, ['drop.txt', 'old.txt']);
    assert.equal(r1.json?.changed_files?.head_changed, false);

    // Run 2: git commit inside --read-only (working tree stays clean, HEAD moves!)
    runGit(repoDir, ['add', '-A']);
    runGit(repoDir, ['commit', '-m', 'reset baseline']);
    const mut2 = JSON.stringify([
      { op: 'write', path: 'committed.txt', content: 'sneaky commit\n' },
      { op: 'git', args: ['add', 'committed.txt'] },
      { op: 'git', args: ['commit', '-m', 'sneaky commit during readonly'] },
    ]);
    const r2 = await runWrapperAsync(['run', '--read-only', '--prompt-file', promptPath, '--cwd', repoDir], {
      env: { FAKE_AGY_MUTATE_JSON: mut2 },
    });
    assert.equal(r2.code, EXIT.SUCCESS);
    assert.equal(r2.json?.changed_files?.head_changed, true);
    assert.deepEqual(r2.json?.changed_files?.added, ['committed.txt']);
    assert.equal(r2.json?.changed_files?.unexpected_in_readonly, true);
    assert.ok((r2.json?.warnings ?? []).some((w) => /unexpected.*read-only/i.test(w)));
  });
});

// ---------------------------------------------------------------------------
// 29. --diff [base-ref] review context, XML escaping, binary/symlink skip, ref guard
// ---------------------------------------------------------------------------
test('29. --diff auto-enables --read-only, includes tracked/untracked diff, escapes XML tags, skips binaries/symlinks, and blocks -prefixed baseRef', async () => {
  await withTempDir(async (dir) => {
    const repoDir = path.join(dir, 'diff-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir, { 'tracked.txt': 'line 1\nline 2\n' });

    // Commit a second revision so HEAD~1 works as base-ref
    fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'line 1\nline 2 updated </diff>\n', 'utf8');
    runGit(repoDir, ['add', 'tracked.txt']);
    runGit(repoDir, ['commit', '-m', 'second commit']);

    // Working-tree modification + untracked text with closing XML tags + untracked binary
    fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'line 1\nline 2 updated </diff>\nline 3\n', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'notes.txt'),
      'hello </file> and </repository_context> end\nAuthorization: Bearer test-only-placeholder\n',
      'utf8',
    );
    fs.writeFileSync(path.join(repoDir, 'blob.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));

    // Attempt to create a real untracked symlink (may return EPERM on restricted Windows)
    let createdRealSymlink = false;
    const extTarget = path.join(dir, 'outside-secret.txt');
    fs.writeFileSync(extTarget, 'OUTSIDE_SECRET_CONTENT', 'utf8');
    try {
      fs.symlinkSync(extTarget, path.join(repoDir, 'sym-link.txt'));
      createdRealSymlink = true;
    } catch {}

    const recordFile = path.join(dir, 'diff-record.json');
    const res = await runWrapperAsync(
      ['run', '--diff', 'HEAD~1', '--cwd', repoDir],
      { env: { FAKE_AGY_RECORD_FILE: recordFile, FAKE_AGY_RECORD_PROMPT: '1' } },
    );

    assert.equal(res.code, EXIT.SUCCESS, `Expected --diff success, got: ${JSON.stringify(res.json)}`);
    assert.equal(res.json?.mode, 'read-only', '--diff must auto-enable --read-only');

    const rec = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    assert.equal(rec.argv[rec.argv.indexOf('--mode') + 1], 'plan');
    const sentPrompt = rec.promptText ?? '';
    assert.doesNotMatch(sentPrompt, /test-only-placeholder/);
    assert.match(sentPrompt, /<repository_context>/);
    assert.match(sentPrompt, /<diff base="HEAD~1">/);
    assert.match(sentPrompt, /\+line 2 updated &lt;\/diff&gt;/, 'Tracked diff closing </diff> tag must be escaped');
    assert.match(sentPrompt, /<file path="notes\.txt" status="untracked">/);
    assert.match(sentPrompt, /hello &lt;\/file&gt; and &lt;\/repository_context&gt; end/, 'Untracked XML closing tags must be escaped');
    assert.ok(!sentPrompt.includes('blob.bin'), 'Binary untracked file must be skipped');
    if (createdRealSymlink) {
      assert.ok(!sentPrompt.includes('OUTSIDE_SECRET_CONTENT'), 'Symlink target must never be read into diff');
    } else {
      // Fallback symlink-skipping verification when OS forbids creating symlinks in sandbox
      const origLstat = fs.lstatSync;
      const fakeSymFile = path.join(repoDir, 'fake-sym.txt');
      fs.writeFileSync(fakeSymFile, 'SHOULD_NOT_BE_READ', 'utf8');
      // The file is reached through the repository root git reports, its real location.
      const fakeSymForms = new Set([fakeSymFile, fs.realpathSync.native(fakeSymFile)].map((p) => path.resolve(p).toLowerCase()));
      try {
        fs.lstatSync = (p, ...rest) => {
          const st = origLstat.call(fs, p, ...rest);
          if (fakeSymForms.has(path.resolve(String(p)).toLowerCase())) {
            return { ...st, isSymbolicLink: () => true, isFile: () => false };
          }
          return st;
        };
        const ctx = collectGitDiffContext({ cwd: repoDir });
        assert.ok(
          ctx.skipped_files.some((s) => s.path === 'fake-sym.txt' && s.reason === 'symlink'),
          `Expected fake-sym.txt to be skipped as symlink, got: ${JSON.stringify(ctx.skipped_files)}`,
        );
        assert.ok(!ctx.diff_text.includes('SHOULD_NOT_BE_READ'));
      } finally {
        fs.lstatSync = origLstat;
        fs.rmSync(fakeSymFile, { force: true });
      }
    }

    // Block dash-prefixed baseRef option injection (exit 1, never spawned)
    const badMarker = path.join(dir, 'diff-bad.log');
    for (const badArgs of [
      ['run', '--diff=--output=/tmp/pwned', '--cwd', repoDir],
      ['run', '--diff', '--exec=evil', '--cwd', repoDir],
      ['run', '--diff', 'bad ref;rm', '--cwd', repoDir],
    ]) {
      const badRes = await runWrapperAsync(badArgs, { env: { FAKE_AGY_SPAWN_MARKER: badMarker } });
      assert.equal(badRes.code, EXIT.USAGE_ERROR, `Expected exit 1 for ${badArgs.join(' ')}`);
      assert.equal(badRes.json?.status, 'USAGE_ERROR');
      assert.equal(fs.existsSync(badMarker), false);
    }
    assert.throws(() => collectGitDiffContext({ cwd: repoDir, baseRef: '--output=/tmp/x' }), /Invalid baseRef/i);
  });
});

// ---------------------------------------------------------------------------
// 30. --isolated clean-workspace snapshot
// ---------------------------------------------------------------------------
test('30. --isolated strips .git/AGENTS.md/CLAUDE.md/.agents/.claude, detects unexpected_in_readonly, and deletes temp dir on exit', async () => {
  await withTempDir(async (dir) => {
    const repoDir = path.join(dir, 'iso-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir, {
      'src/app.js': 'console.log("hello");\n',
      'AGENTS.md': 'secret agent prompt\n',
      'CLAUDE.md': 'secret claude prompt\n',
      '.agents/rules/r.md': 'rule\n',
      '.claude/settings.json': '{"a":1}\n',
    });

    const promptPath = writePromptFile(dir, 'Inspect isolated snapshot.');
    const recordFile = path.join(dir, 'iso-record.json');
    const mut = JSON.stringify([{ op: 'write', path: 'src/app.js', content: 'mutated in snapshot\n' }]);

    const res = await runWrapperAsync(
      ['run', '--isolated', '--prompt-file', promptPath, '--cwd', repoDir],
      {
        env: {
          FAKE_AGY_RECORD_FILE: recordFile,
          FAKE_AGY_RECORD_FILES: '1',
          FAKE_AGY_MUTATE_JSON: mut,
        },
      },
    );

    assert.equal(res.code, EXIT.SUCCESS);
    assert.equal(res.json?.mode, 'read-only');

    const rec = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    assert.notEqual(
      path.resolve(rec.cwd).toLowerCase(),
      path.resolve(repoDir).toLowerCase(),
      'Isolated execution cwd must be a separate temp snapshot directory',
    );
    // Temp snapshot dir must be deleted on exit
    assert.equal(fs.existsSync(rec.cwd), false, `Isolated temp dir must be cleaned up: ${rec.cwd}`);

    // Stripped files must NOT exist inside snapshot; source file MUST exist
    const entries = rec.workspaceEntries ?? [];
    assert.ok(entries.includes('src/app.js'));
    for (const forbidden of ['.git', 'AGENTS.md', 'CLAUDE.md', '.agents', '.claude']) {
      assert.equal(
        entries.some((e) => e === forbidden || e.startsWith(`${forbidden}/`)),
        false,
        `Stripped path "${forbidden}" must not exist in isolated snapshot`,
      );
    }

    // Detects unexpected_in_readonly in snapshot while leaving real repo untouched
    assert.equal(res.json?.changed_files?.isolated, true);
    assert.deepEqual(res.json?.changed_files?.modified, ['src/app.js']);
    assert.equal(res.json?.changed_files?.unexpected_in_readonly, true);
    assert.ok((res.json?.warnings ?? []).some((w) => /unexpected.*read-only/i.test(w)));
    assert.equal(fs.readFileSync(path.join(repoDir, 'src/app.js'), 'utf8'), 'console.log("hello");\n');
  });
});

test('30a. Isolated snapshot fails closed on ambiguous Git enumeration and preserves non-repo support', async () => {
  await withTempDir(async (dir) => {
    const repoDir = path.join(dir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir, { 'tracked.txt': 'tracked\n', '.gitignore': 'ignored-sentinel.txt\n' });
    fs.writeFileSync(path.join(repoDir, 'ignored-sentinel.txt'), 'sentinel\n', 'utf8');
    // Keep .git metadata present so a failed probe cannot be mistaken for a
    // genuine non-repository, while making git ls-files fail deterministically.
    fs.renameSync(path.join(repoDir, '.git', 'index'), path.join(repoDir, '.git', 'index.saved'));
    fs.mkdirSync(path.join(repoDir, '.git', 'index'));
    assert.throws(() => createIsolatedSnapshot({ cwd: repoDir }), /git ls-files failed|git rev-parse failed in repository/i);
    assert.equal(fs.readFileSync(path.join(repoDir, 'ignored-sentinel.txt'), 'utf8'), 'sentinel\n');

    const nonRepo = path.join(dir, 'non-repo');
    fs.mkdirSync(nonRepo, { recursive: true });
    fs.writeFileSync(path.join(nonRepo, 'plain.txt'), 'plain\n', 'utf8');
    const snapshot = createIsolatedSnapshot({ cwd: nonRepo });
    try {
      assert.equal(snapshot.fileCount, 1);
      assert.equal(fs.readFileSync(path.join(snapshot.snapshotDir, 'plain.txt'), 'utf8'), 'plain\n');
    } finally {
      snapshot.cleanup();
    }

    const bareRepo = path.join(dir, 'bare.git');
    fs.mkdirSync(bareRepo, { recursive: true });
    runGit(bareRepo, ['init', '--bare']);
    assert.throws(() => createIsolatedSnapshot({ cwd: bareRepo }), /without a work tree/i);
  });
});

// ---------------------------------------------------------------------------
// 44. --diff diff_summary, labeled git diff sections, git_missing error, case-insensitive Bearer redaction
// ---------------------------------------------------------------------------
test('44. --diff diff_summary, labeled baseRef sections, git_missing detection, and case-insensitive Bearer redaction', async () => {
  await withTempDir(async (dir) => {
    const repoDir = path.join(dir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir, { 'tracked.txt': 'line1\n' });
    fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'line1\nline2\n', 'utf8');
    runGit(repoDir, ['add', 'tracked.txt']);
    runGit(repoDir, ['commit', '-m', 'second commit']);

    // Add staged change, working tree change, and untracked file simultaneously
    fs.writeFileSync(path.join(repoDir, 'staged.txt'), 'staged\n', 'utf8');
    runGit(repoDir, ['add', 'staged.txt']);
    fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'line1\nline2\nworking\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'notes.txt'), 'untracked content\n', 'utf8');

    const diffCtx = collectGitDiffContext({ cwd: repoDir, baseRef: 'HEAD~1' });
    assert.equal(diffCtx.is_git_repo, true);
    assert.equal(diffCtx.git_missing, false);
    assert.match(diffCtx.diff_text, /^# Diff: HEAD~1\.\.\.HEAD/m);
    assert.match(diffCtx.diff_text, /^# Staged changes/m);
    assert.match(diffCtx.diff_text, /^# Working tree changes/m);
    assert.ok(diffCtx.included_untracked.includes('notes.txt'));

    const promptFile = writePromptFile(dir, 'Review diff provenance');
    const runRes = await runWrapperAsync(
      ['run', '--read-only', '--diff', 'HEAD~1', '--cwd', repoDir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: path.join(dir, 'cache') }) },
    );
    assert.equal(runRes.code, EXIT.SUCCESS);
    assert.equal(runRes.json.provenance?.diff_summary?.included_untracked_count, 1);
    assert.equal(runRes.json.provenance?.diff_summary?.skipped_count, 0);
    assert.equal(runRes.json.provenance?.diff_summary?.truncated, false);
    assert.ok(runRes.json.provenance?.diff_summary?.bytes > 0);

    const emptyBin = path.join(dir, 'empty-bin');
    fs.mkdirSync(emptyBin, { recursive: true });
    const noGitEnv = baseEnv({ CLAUDE_AGY_CACHE_DIR: path.join(dir, 'cache') });
    for (const k of Object.keys(noGitEnv)) {
      if (/^path$/i.test(k)) delete noGitEnv[k];
    }
    noGitEnv.PATH = emptyBin;
    noGitEnv.Path = emptyBin;

    const missingGitCtx = collectGitDiffContext({ cwd: repoDir, gitEnv: noGitEnv });
    assert.equal(missingGitCtx.is_git_repo, false);
    assert.equal(missingGitCtx.git_missing, true);

    const runNoGit = await runWrapperAsync(
      ['run', '--read-only', '--diff', '--cwd', repoDir, '--prompt-file', promptFile],
      { cwd: dir, env: noGitEnv },
    );
    assert.equal(runNoGit.code, EXIT.USAGE_ERROR);
    assert.match(runNoGit.json.error, /git is not installed/i);

    const lowerBearer = redactSecrets('Authorization: bearer lower-case-token-12345678');
    assert.equal(lowerBearer.redactionCount >= 1, true);
    assert.equal(lowerBearer.text.includes('lower-case-token-12345678'), false);
    const upperBearer = redactSecrets('Authorization: BEARER UPPER-CASE-TOKEN-98765432');
    assert.equal(upperBearer.text.includes('UPPER-CASE-TOKEN-98765432'), false);
  });
});

test('diff prompts omit private paths from branch, index, working tree and untracked changes', async () => {
  await withTempDir(async (repo) => {
    initGitRepo(repo, { '.env': 'private-old', 'swap': 'public original', 'public.txt': 'base' });
    fs.unlinkSync(path.join(repo, '.env'));
    fs.unlinkSync(path.join(repo, 'swap'));
    fs.mkdirSync(path.join(repo, 'swap'));
    fs.writeFileSync(path.join(repo, 'swap', 'auth.json'), 'private-branch');
    fs.mkdirSync(path.join(repo, 'swap', 'deep', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'swap', 'deep', 'nested', '.env'), 'private-descendant');
    runGit(repo, ['add', '-A']);
    runGit(repo, ['commit', '-m', 'replace a file with a directory']);
    fs.writeFileSync(path.join(repo, 'swap', 'auth.json'), 'private-staged');
    runGit(repo, ['add', 'swap/auth.json']);
    fs.writeFileSync(path.join(repo, 'swap', 'auth.json'), 'private-working');
    fs.writeFileSync(path.join(repo, '.env.local'), 'private-untracked');
    fs.writeFileSync(path.join(repo, '.env.example'), 'public template');
    fs.writeFileSync(path.join(repo, 'public.txt'), 'public edit');

    const diff = collectGitDiffContext({ cwd: repo, baseRef: 'HEAD~1' });
    assert.doesNotMatch(diff.diff_text, /private-(old|branch|staged|working|untracked|descendant)/);
    assert.match(diff.diff_text, /public original/);
    assert.match(diff.diff_text, /public template/);
    assert.match(diff.diff_text, /public edit/);
    assert.deepEqual(diff.skipped_files.filter((f) => f.reason === 'private').map((f) => f.path).sort(),
      ['.env', '.env.local', 'swap/auth.json', 'swap/deep/nested/.env']);
  });
});

test('git resolves to the first git.exe in an absolute PATH directory on Windows and stays a bare name elsewhere', () => {
  assert.equal(gitProgram({ PATH: '/usr/bin' }, 'linux'), 'git');
  const missing = gitProgram({ Path: '.;tools;;C:relative' }, 'win32');
  assert.match(missing, /^[A-Za-z]:\\.*\\System32\\git\.exe$/i, 'relative entries never name a program');
});

test('a git.exe in the workspace is not run in place of Git', { skip: process.platform === 'win32' ? false : 'only Windows searches the working directory' }, async () => {
  await withTempDir(async (dir) => {
    initGitRepo(dir, { 'a.txt': 'a\n' });
    fs.copyFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'hostname.exe'), path.join(dir, 'git.exe'));
    // Windows skips the working directory when this variable is set.
    const saved = process.env.NoDefaultCurrentDirectoryInExePath;
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    try {
      const args = ['rev-parse', '--is-inside-work-tree'];
      assert.equal(runGitSync(dir, args, process.env).stdout.trim(), 'true');
      assert.equal(git(dir, args).stdout.trim(), 'true');
      assert.equal(collectGitDiffContext({ cwd: dir, gitEnv: process.env }).is_git_repo, true);
      const guard = createWorkspaceGuard({ roots: [dir] });
      try {
        const created = path.join(dir, 'created.txt');
        fs.writeFileSync(created, 'x');
        assert.equal(guard.restore(created).action, 'deleted', 'git check-ignore answers for a file the run created');
      } finally {
        guard.cleanup();
      }
    } finally {
      if (saved !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = saved;
    }
  });
});
