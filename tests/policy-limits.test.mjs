import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

import { evaluate } from '../scripts/lib/policy/index.mjs';

const POSIX = { cwd: '/home/u/proj', home: '/home/u', settingsDir: '/home/u/proj', platform: /** @type {const} */ ('posix') };
/** Below the length at which the tokenizers give up. */
const LENGTH = 9000;
/** Far above what a slow machine needs, far below what backtracking takes. */
const LIMIT_MS = 5000;

test('go linker flags are split into words, and only the known ones pass', () => {
  const rules = { allow: ['Bash(go build:*)'] };
  for (const flags of [
    "'-s -w'", "'-s -w -X main.version=1.2 -X=main.commit=abc'", "'all=-s -w'", '"-X \'main.name=a b\' -s"', "'-H windowsgui'", '-H=windowsgui', "'-buildid= -s'", "''",
  ]) assert.equal(evaluate(`go build -ldflags ${flags} .`, rules, POSIX).decision, 'allow', flags);
  for (const flags of [
    "'-s -extld ./x'", "'-X a=b -extld=./x'", '"-X \'a=b\' -linkmode external"', "'-extldflags=-fplugin=./x'", "'all=-extld=./x'", '"-X \'a=b"', "'-X=a -X=a x'", "'--extld=./x'", "'-w=1 x'",
  ]) assert.equal(evaluate(`go build -ldflags ${flags} .`, rules, POSIX).decision, 'ask', flags);
});

test('a long command is decided without backtracking', () => {
  const programs = ['go build -ldflags=', 'sed ', 'sed -n s/', 'tar -', 'ssh -o', 'scp -', 'sqlite3 a.db ', 'make ', 'git config ', 'git fetch --', 'gdb -', 'zip -', 'cat ', 'time -'];
  const units = ['-X=a', '\\\\a', '\\', '[', '[[:', ':a;', '{,', ',', '*', '**/', '../', '. ', '~1', 'edit ', 'edit', 'a=', '--no-', 'o', 'T', 'branch.', '|', 'a '];
  const rules = {
    allow: [...programs.map((p) => `Bash(${p.split(' ')[0]}:*)`), 'Bash(a:*)'],
    ask: ['Read(drafts/**)'],
    deny: ['Read(./secret.txt)', 'Edit(./keep/**)', 'Read(**/*.pem)'],
  };
  for (const program of programs) {
    for (const unit of units) {
      const line = `${program}'${unit.repeat(Math.ceil(LENGTH / unit.length))} x'`;
      const bare = `${program}${unit.repeat(Math.ceil(LENGTH / unit.length))} x`;
      const start = performance.now();
      evaluate(line, rules, POSIX);
      evaluate(bare, rules, POSIX);
      const ms = performance.now() - start;
      assert.ok(ms < LIMIT_MS, `${program}${unit}...: ${Math.round(ms)} ms`);
    }
  }
});
