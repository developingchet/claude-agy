import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  changedIgnoredEntries,
  clearTheWay,
  createPrivateFile,
  differentlyCasedNames,
  fileDifference,
  fileSystemTime,
  isBehindNewLink,
  isUntouched,
  linkedDirectories,
  mayWrite,
  putIndexBack,
  recordFiles,
  recordIgnoredEntries,
  removeCreatedFiles,
  replaceFile,
  restoreNameCase,
} from '../scripts/lib/orchestrate/rollback-files.mjs';

const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

function probeTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-probe-'));
  try {
    return fn(dir);
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const IGNORES_CASE = probeTempDir((dir) => {
  fs.writeFileSync(path.join(dir, 'a'), '');
  return fs.existsSync(path.join(dir, 'A'));
});
// Windows lets only some accounts create a link to a file.
const FILE_LINKS = probeTempDir((dir) => {
  fs.symlinkSync(path.join(dir, 'a'), path.join(dir, 'b'), 'file');
  return true;
});

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function withTree(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-files-'));
  const root = path.join(dir, 'tree');
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  const at = (rel) => path.join(root, ...rel.split('/'));
  const write = (rel, content) => {
    fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
    fs.writeFileSync(at(rel), content);
  };
  try {
    for (const [rel, content] of Object.entries(files)) write(rel, content);
    await pause(20);
    const since = fileSystemTime(dir);
    await pause(20);
    await fn({ root, outside, at, write, since });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const entry = (rel) => ({ path: rel, oid: '0'.repeat(40) });
const names = (list) => list.map((item) => item.path).sort();

test('a link in place of a directory is removed before anything is written, and its target stays', async () => {
  await withTree({ 'data/a.txt': 'mine\n', 'nested/n.txt': 'n\n' }, ({ root, outside, at, since }) => {
    fs.writeFileSync(path.join(outside, 'a.txt'), 'theirs\n');
    for (const dir of ['data', 'nested']) {
      fs.rmSync(at(dir), { recursive: true });
      fs.symlinkSync(outside, at(dir), LINK_TYPE);
    }
    assert.equal(isBehindNewLink(root, 'data/a.txt', new Map()), true);
    const { blocked, left } = clearTheWay(root, { files: ['data/a.txt'], directories: ['nested'], linkedBefore: new Map(), since });
    assert.deepEqual(left, []);
    assert.equal(mayWrite('data/a.txt', blocked), true);
    assert.equal(isBehindNewLink(root, 'data/a.txt', new Map()), false);
    for (const dir of ['data', 'nested']) assert.throws(() => fs.lstatSync(at(dir)), { code: 'ENOENT' });
    assert.equal(fs.readFileSync(path.join(outside, 'a.txt'), 'utf8'), 'theirs\n');
  });
});

test('a link that was there before stays, and one the task pointed elsewhere is removed and reported', async () => {
  await withTree({ 'x.txt': 'x\n' }, ({ root, outside, at, since }) => {
    const other = path.join(path.dirname(outside), 'other');
    fs.mkdirSync(other);
    fs.symlinkSync(outside, at('via'), LINK_TYPE);
    const files = ['via/a.txt', 'x.txt'];
    const linkedBefore = linkedDirectories(root, files);
    assert.deepEqual([...linkedBefore.keys()], ['via']);
    assert.deepEqual(clearTheWay(root, { files, linkedBefore, since }).left, []);
    assert.ok(fs.lstatSync(at('via')).isSymbolicLink());

    fs.unlinkSync(at('via'));
    fs.symlinkSync(other, at('via'), LINK_TYPE);
    assert.deepEqual(names(clearTheWay(root, { files, linkedBefore, since }).left), ['via']);
    assert.throws(() => fs.lstatSync(at('via')), { code: 'ENOENT' });
  });
});

test('older files moved into the place of a snapshot path are kept and block writing there', async () => {
  await withTree({
    'keep/secret.cfg': 's\n', 'old.cfg': 'o\n', 'a.txt': 'a\n', 'b.txt': 'b\n', 'data/c.txt': 'c\n', 'nested/n.txt': 'n\n',
  }, ({ root, at, write, since }) => {
    fs.rmSync(at('a.txt'));
    fs.renameSync(at('keep'), at('a.txt'));
    fs.rmSync(at('data'), { recursive: true });
    fs.renameSync(at('old.cfg'), at('data'));
    fs.rmSync(at('b.txt'));
    write('b.txt/new.txt', 'new\n');
    const { blocked, left } = clearTheWay(root, {
      files: ['a.txt', 'b.txt', 'data/c.txt'], directories: ['nested'], linkedBefore: new Map(), since,
    });
    assert.deepEqual(names(left), ['a.txt', 'data']);
    assert.equal(mayWrite('a.txt', blocked), false);
    assert.equal(mayWrite('data/c.txt', blocked), false);
    assert.equal(mayWrite('b.txt', blocked), true, 'a directory the task created gives way');
    assert.equal(mayWrite('nested', blocked), true, 'a repository in the tree is a directory of its own');
    assert.equal(fs.readFileSync(at('a.txt/secret.cfg'), 'utf8'), 's\n');
    assert.equal(fs.readFileSync(at('data'), 'utf8'), 'o\n');
  });
});

test('a private file never opens a name that exists, and its name cannot be guessed', async () => {
  await withTree({}, ({ root }) => {
    const first = createPrivateFile(root, 'index');
    const second = createPrivateFile(root, 'index');
    fs.closeSync(first.fd);
    fs.closeSync(second.fd);
    assert.notEqual(first.path, second.path);
    assert.match(path.basename(first.path), /^index\.claude-agy-[0-9a-f]{24}$/);
  });
});

test('the index comes back as a new file, with links planted at its name and beside it left unfollowed', { skip: !FILE_LINKS && 'this account cannot create a link to a file' }, async () => {
  await withTree({}, ({ root, outside, at }) => {
    const target = path.join(outside, 'theirs.txt');
    fs.writeFileSync(target, 'theirs\n');
    const planted = ['index', 'index.tmp', 'index.lock', `index.claude-agy-${process.pid}`];
    for (const name of planted) fs.symlinkSync(target, at(name), 'file');
    putIndexBack(root, { content: Buffer.from('index\n'), mode: 0o600, mtimeMs: 1700000000500 });
    assert.equal(fs.readFileSync(target, 'utf8'), 'theirs\n');
    assert.ok(fs.lstatSync(at('index')).isFile());
    assert.equal(fs.readFileSync(at('index'), 'utf8'), 'index\n');
    assert.equal(fs.statSync(at('index')).mtimeMs, 1700000000000);
    assert.deepEqual(fs.readdirSync(root).sort(), [...planted].sort(), 'no temporary file is left');
    putIndexBack(root, null);
    assert.throws(() => fs.lstatSync(at('index')), { code: 'ENOENT' });
  });
});

test('writing a file anew replaces a link at its path and leaves the target alone', { skip: !FILE_LINKS && 'this account cannot create a link to a file' }, async () => {
  await withTree({ 'run.sh': 'echo hi\n' }, ({ root, outside, at }) => {
    const target = path.join(outside, 'theirs.txt');
    fs.writeFileSync(target, 'theirs\n');
    fs.rmSync(at('run.sh'));
    fs.symlinkSync(target, at('run.sh'), 'file');
    assert.equal(replaceFile(root, 'run.sh', Buffer.from('echo hi\n')), true);
    assert.ok(fs.lstatSync(at('run.sh')).isFile());
    assert.equal(fs.readFileSync(at('run.sh'), 'utf8'), 'echo hi\n');
    assert.equal(fs.readFileSync(target, 'utf8'), 'theirs\n');
  });
});

test('names that changed only by case are put back, directories included', { skip: !IGNORES_CASE && 'the file system tells case apart' }, async () => {
  await withTree({ 'Notes.txt': 'n\n', 'Loose/y.txt': 'y\n', 'README.md': 'r\n' }, ({ root, at }) => {
    // Git can know a file by another case than the one on disk.
    const paths = ['Notes.txt', 'Loose/y.txt', 'Readme.md'];
    const before = differentlyCasedNames(root, paths);
    assert.deepEqual([...before], [['Readme.md', 'README.md']]);
    fs.renameSync(at('Notes.txt'), at('notes.txt'));
    fs.renameSync(at('Loose'), at('loose'));
    fs.renameSync(at('README.md'), at('readme.md'));
    assert.deepEqual(restoreNameCase(root, paths, before), []);
    assert.deepEqual(fs.readdirSync(root).sort(), ['Loose', 'Notes.txt', 'README.md']);
  });
});

test('a rewritten file counts as touched, and other bytes or a missing file as a difference', async () => {
  await withTree({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n' }, ({ root, at }) => {
    const { files: [a, b, c], unchecked } = recordFiles(root, [entry('a.txt'), entry('b.txt'), entry('c.txt')]);
    assert.deepEqual(unchecked, []);
    assert.equal(isUntouched(root, a), true);
    const { atimeMs, mtimeMs } = fs.statSync(at('a.txt'));
    fs.writeFileSync(at('a.txt'), 'z\n');
    fs.utimesSync(at('a.txt'), atimeMs / 1000, mtimeMs / 1000);
    assert.equal(isUntouched(root, a), false, 'also when the modification time was put back');
    fs.writeFileSync(at('b.txt'), 'b\r\n');
    fs.rmSync(at('c.txt'));
    assert.match(fileDifference(root, b), /content differs/);
    assert.match(fileDifference(root, c), /missing/);
  });
});

test('files deleted or changed inside an ignored directory are listed, a long list as a count', async () => {
  const files = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`cache/f${String(i).padStart(2, '0')}`, 'x']));
  await withTree({ ...files, 'local/notes.md': 'n\n', 'local/deep/k.bin': 'k\n', 'local/kept.md': 'k\n' }, ({ root, at, write }) => {
    const { entries, unchecked } = recordIgnoredEntries(root, ['cache/', 'local/'], { tracked: new Set(['local/kept.md']) });
    assert.deepEqual(unchecked, []);
    assert.deepEqual(changedIgnoredEntries(root, entries), []);
    fs.rmSync(at('local/notes.md'));
    write('local/deep/k.bin', 'changed\n');
    write('local/kept.md', 'git puts this one back\n');
    write('local/new.md', 'new\n');
    for (const rel of Object.keys(files)) fs.rmSync(at(rel));
    const changed = changedIgnoredEntries(root, entries);
    assert.deepEqual(names(changed.filter((item) => item.path.startsWith('local/'))), ['local/deep/k.bin', 'local/notes.md']);
    const cache = changed.filter((item) => item.path.startsWith('cache/'));
    assert.equal(cache.length, 21);
    assert.match(cache.find((item) => item.path === 'cache/').reason, /10 more file\(s\)/);
  });
});

test('an ignored directory with too many files to compare is named', async () => {
  await withTree({ 'big/1': '', 'big/2': '', 'big/3': '', 'small/1': '' }, ({ root }) => {
    const { entries } = recordIgnoredEntries(root, ['big/', 'small/'], { limits: { filesPerDirectory: 2, files: 10 } });
    const changed = changedIgnoredEntries(root, entries);
    assert.deepEqual(names(changed), ['big/']);
    assert.match(changed[0].reason, /not checked: it holds too many files/);
  });
});

test('an ignored directory replaced by a link is reported', async () => {
  await withTree({ 'local/notes.md': 'n\n' }, ({ root, outside, at }) => {
    const { entries } = recordIgnoredEntries(root, ['local/']);
    fs.rmSync(at('local'), { recursive: true });
    fs.symlinkSync(outside, at('local'), LINK_TYPE);
    assert.deepEqual(names(changedIgnoredEntries(root, entries)), ['local/']);
  });
});

test('names that are not UTF-8 are reported as not checked instead of passed over', { skip: process.platform !== 'linux' && 'the file system stores Unicode names' }, async () => {
  await withTree({ 'local/a': 'a' }, ({ root, since }) => {
    const raw = (name) => Buffer.concat([Buffer.from(`${root}/`), Buffer.from(name, 'latin1')]);
    fs.writeFileSync(raw('caf\xe9.log'), 'ignored');
    fs.writeFileSync(raw('local/caf\xe9'), 'ignored');
    fs.writeFileSync(raw('new\xe9.txt'), 'created');
    const { entries, unchecked } = recordIgnoredEntries(root, ['caf\uFFFD.log', 'local/']);
    assert.deepEqual(names(unchecked), ['caf\uFFFD.log', 'local/caf\uFFFD']);
    assert.deepEqual(names(recordFiles(root, [entry('caf\uFFFD.txt')]).unchecked), ['caf\uFFFD.txt']);
    const { removed, left } = removeCreatedFiles(root, ['new\uFFFD.txt'], { ignored: entries, since });
    assert.equal(removed, 0);
    assert.deepEqual(names(left), ['new\uFFFD.txt']);
  });
});
