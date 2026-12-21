// Time limits of the `task` verification commands.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { runVerifyCommand } from '../scripts/lib/orchestrate/verify.mjs';
import { makeTempDir, removeTempDir } from './helpers/agy-harness.mjs';

// A check that starts a long-lived process holding its output open, then does
// what `after` says. The process ends itself, so a failing test leaves nothing.
function checkWithBackgroundProcess(dir, name, after) {
  const file = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(file, `import { spawn } from 'node:child_process';
console.log('checked');
spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 'inherit', 'inherit'] }).unref();
${after}
`);
  return ['node', file];
}

test('runVerifyCommand returns once the command exits, even when a process it left behind holds the output open', async () => {
  const dir = makeTempDir('claude-agy-verify-');
  try {
    const argv = checkWithBackgroundProcess(dir, 'leaves', 'process.exitCode = 0;');
    const res = await runVerifyCommand('leaves', argv, { cwd: dir, timeoutSec: 60 });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.timed_out, false);
    assert.match(res.output, /checked/);
    assert.ok(res.duration_ms < 20000, `took ${res.duration_ms} ms`);
  } finally {
    removeTempDir(dir);
  }
});

test('the verification time limit ends a command that keeps running beside a background process', async () => {
  const dir = makeTempDir('claude-agy-verify-');
  try {
    const argv = checkWithBackgroundProcess(dir, 'hangs', 'setTimeout(() => {}, 30000);');
    const res = await runVerifyCommand('hangs', argv, { cwd: dir, timeoutSec: 2 });
    assert.equal(res.ok, false);
    assert.equal(res.timed_out, true);
    assert.ok(res.duration_ms < 20000, `took ${res.duration_ms} ms`);
  } finally {
    removeTempDir(dir);
  }
});
