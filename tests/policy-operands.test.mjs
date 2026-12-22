// The files that operands of file commands name: other spellings of a file
// that Windows opens, volumes that ignore case, and shell wildcards.

import assert from 'node:assert/strict';
import test from 'node:test';
import { decideCommand } from '../scripts/lib/client-rules.mjs';
import { globsMayOverlap } from '../scripts/lib/policy/paths.mjs';

const WINDOWS = { cwd: 'C:\\work\\proj', home: 'C:\\Users\\u', platform: /** @type {const} */ ('win32'), hostPlatform: /** @type {const} */ ('win32') };
const LINUX = { cwd: '/work/proj', home: '/home/u', platform: /** @type {const} */ ('posix'), hostPlatform: /** @type {const} */ ('linux') };
const MACOS = { ...LINUX, hostPlatform: /** @type {const} */ ('darwin') };

/**
 * @param {string} line
 * @param {string[]} deny
 * @param {import('../scripts/lib/client-rules.mjs').PolicyContext} ctx
 */
function decision(line, deny, ctx) {
  const allow = ['Bash(cat:*)', 'Bash(gc:*)', 'Bash(Get-Content:*)', 'Bash(Set-Content:*)', 'Bash(cd:*)', 'Bash(sed:*)', 'Bash(echo:*)', 'Edit(./**)'];
  const groups = [{ source: 'settings.json', kind: /** @type {const} */ ('user'), settingsDir: ctx.home, allow, ask: [], deny }];
  return decideCommand(line, { groups, sources: [], warnings: [], errors: [], counts: { allow: allow.length, ask: 0, deny: deny.length } }, ctx).decision;
}

test('on Windows an operand is judged by the file it opens', () => {
  const deny = ['Read(./secret.txt)', 'Edit(./keep/**)'];
  for (const line of [
    'gc secret.txt.', "gc 'secret.txt. .'", "gc 'secret.txt::$DATA'", 'gc SECRET.TXT', 'gc C:secret.txt',
    'gc C:\\work\\proj\\secret.txt.', 'gc FileSystem::C:\\work\\proj\\secret.txt',
    'gc Microsoft.PowerShell.Core\\FileSystem::C:\\work\\proj\\secret.txt',
    'gc \\\\localhost\\c$\\work\\proj\\secret.txt', 'gc /cygdrive/c/work/proj/secret.txt', 'gc \\work\\proj\\secret.txt',
    'cd C:\\work && gc proj\\secret.txt.', "cd 'C:\\work.\\proj ' && gc secret.txt", 'cd \\work && gc proj\\secret.txt', "Set-Content 'keep. \\a.txt' x", 'echo x > keep\\a.txt.',
  ]) assert.equal(decision(line, deny, WINDOWS), 'deny', line);
  assert.equal(decision('gc secret.txt::$DATA', deny, WINDOWS), 'ask', 'PowerShell expands $DATA');
  assert.equal(decision("gc '~\\notes.txt'", ['Read(~/notes.txt)'], WINDOWS), 'deny', 'cmdlets resolve a quoted tilde');
});

test('on Windows an operand whose file cannot be told asks when a path rule restricts it', () => {
  const lines = ['gc SECRET~1.TXT', 'gc C:\\WORK~1\\proj\\secret.txt', 'gc D:other.txt', 'gc \\\\server\\share\\a.txt', "gc '\\\\.\\C:\\a.txt'", "gc '\\\\?\\C:\\a.txt'",
    'gc Temp:\\a.txt', 'cd SUB~1 && gc a.txt', 'cd D:sub && gc a.txt', 'cd \\\\server\\share && gc a.txt', 'gc FileSystem::C:\\elsewhere\\a.txt'];
  for (const line of lines) {
    assert.equal(decision(line, ['Read(./secret.txt)'], WINDOWS), 'ask', line);
    assert.equal(decision(line, [], WINDOWS), 'allow', `${line} without a path rule`);
    assert.equal(decision(line, ['Edit(./secret.txt)'], WINDOWS), 'allow', `${line} with a rule for another tool`);
  }
  assert.equal(decision('echo x > SECRET~1.TXT', ['Edit(./secret.txt)'], WINDOWS), 'ask');
});

test('ordinary operands on Windows stay allowed beside path rules', () => {
  const deny = ['Read(./secret.txt)', 'Read(./.env)', 'Read(~/.ssh/**)', 'Edit(./keep/**)'];
  for (const line of [
    'gc a.txt', 'cat C:\\work\\proj\\src\\a.txt', 'cat src\\a.txt', 'cat src\\*.js', 'cd src && gc a.txt', 'cd C:\\work\\proj\\src && gc a.txt', 'gc .\\src\\a.txt', 'gc ..\\other\\a.txt', 'gc C:\\work\\proj\\src\\a.txt', "gc 'C:\\work\\proj\\my file.txt'", 'gc D:\\data\\a.txt',
    'gc /c/work/proj/a.txt', 'gc ~\\notes.txt', 'gc Env:PATH', 'gc a~b.txt', 'gc *.md', 'gc src\\*.js', "gc 'src/*.js', README.md", 'gc C:\\work\\proj\\src\\*.js',
    'gc C:\\PROGRA~1\\tool\\readme.md', 'gc . -Tail 5', 'echo x > out.txt', 'echo x > src\\out.txt',
  ]) assert.equal(decision(line, deny, WINDOWS), 'allow', line);
  const short = { ...WINDOWS, cwd: 'C:\\Users\\RUNNER~1\\proj', home: 'C:\\Users\\RUNNER~1' };
  assert.equal(decision('gc C:\\Users\\RUNNER~1\\proj\\a.txt', ['Read(**/proj/*.pem)', 'Read(~/*/a.txt)'], short), 'deny');
  assert.equal(decision('gc C:\\Users\\RUNNER~1\\proj\\a.txt', ['Read(//c/Users/*/private/**)', 'Read(//c/Users/admin/**)'], short), 'allow', 'the short name of the working directory');
});

test('operands ignore case where the volume does', () => {
  const deny = ['Read(./Secret.txt)'];
  for (const line of ['cat SECRET.TXT', 'cat /WORK/proj/secret.txt', 'cat < secret.TXT']) {
    assert.equal(decision(line, deny, MACOS), 'deny', line);
    assert.notEqual(decision(line, deny, LINUX), 'deny', line);
  }
  assert.equal(decision('cat SEC*', deny, MACOS), 'ask');
  assert.equal(decision('cat SEC*', deny, LINUX), 'allow');
  assert.equal(decision('cat SECRET.TXT', deny, { ...LINUX, cwd: '/mnt/c/proj' }), 'deny', 'a Windows drive under WSL');
  assert.equal(decision('cat secret.txt', ['Read(./secret.txt)'], LINUX), 'deny');
});

test('names with a meaning on Windows only are plain names elsewhere', () => {
  const deny = ['Read(./secret.txt)'];
  for (const line of ['cat secret.txt.', 'cat C:secret.txt', 'cat SECRET~1.TXT', "cat 'secret.txt::$DATA'", 'cat a:b']) assert.equal(decision(line, deny, LINUX), 'allow', line);
});

test('brackets in a directory name do not hide the segments after them', () => {
  assert.equal(decision("cat 'a[1]/../.env'", ['Read(./.env)'], LINUX), 'deny');
  assert.equal(decision('cat .env', ['Read(./.env)'], { ...LINUX, cwd: '/work/[x]/../proj' }), 'deny');
});

test('a wildcard asks only when it can match a file a rule covers', () => {
  const env = ['Read(./.env)'];
  for (const line of ['cat src/*.js', 'cat *.md', 'cat ~/notes/*', 'cat docs/**/*.md', 'cd src && cat *.js', 'cat [ab].txt', 'cat *.env.example']) {
    assert.equal(decision(line, env, LINUX), 'allow', line);
  }
  for (const line of ['cat *', 'cat .e*', 'cat *v', 'cat ./*', 'cat ../proj/.en?', 'cat .[[:alpha:]]nv', 'cat ../*/.env', '(cd src); cat *', 'cat src/*/../../.env',
    'cat "$D"/*.js', 'cat {a,.env}*', 'cat *".env"', 'cat .\\e*', 'cd "$D" && cat *.js']) {
    assert.equal(decision(line, env, LINUX), 'ask', line);
  }
  assert.equal(decision('cat src/*.js', ['Read(**/*.js)'], LINUX), 'ask');
  assert.equal(decision('cat src/*.js', ['Read(./src/private*)'], LINUX), 'ask');
  assert.equal(decision('cat src/*/a.js', ['Read(./src/private/**)'], LINUX), 'ask');
  assert.equal(decision('cat lib/*.js', ['Read(./src/private/**)'], LINUX), 'allow');
  assert.equal(decision('sed -i s/a/b/ src/*.js', ['Edit(./src/gen*)'], LINUX), 'ask');
  assert.equal(decision('sed -i s/a/b/ src/*.js', ['Edit(./.git/**)'], LINUX), 'allow');
  assert.equal(decision('gc *', env, WINDOWS), 'ask');
  assert.equal(decision('gc src\\..\\.e*', env, WINDOWS), 'ask');
  assert.equal(decision("gc 'SEC*~1.TXT'", ['Read(./secret-notes.txt)'], WINDOWS), 'ask');
});

test('comparing two globs looks at their literal ends', () => {
  for (const [rule, wildcard, expected] of /** @type {Array<[string, string, boolean]>} */ ([
    ['/a/b', '/a/*', true],
    ['/a/b/c', '/a/*', false],
    ['/a', '/a/*/c', true],
    ['/**/x', '/a/b/x*', true],
    ['/**/x', '/a/b/y*', false],
    ['/a/**/x', '/**', true],
    ['/a/x*y', '/a/*z', false],
    ['/a/x\\*', '/a/x?', true],
    ['/a/abab', '/a/abab*bab', false],
    ['/a/[x]y', '/a/?y', true],
    ['/a/B', '/a/b*', false],
  ])) assert.equal(globsMayOverlap(rule, wildcard, false), expected, `${rule} and ${wildcard}`);
  assert.equal(globsMayOverlap('/a/B', '/a/b*', true), true);
});
