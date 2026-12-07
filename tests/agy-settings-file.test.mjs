import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { buildAgyArgs, parseRunArgs } from '../scripts/lib/run-args.mjs';
import { externalizeLongSettings, INLINE_SETTINGS_MAX_CHARS } from '../scripts/lib/settings-file.mjs';
import { withTempDir } from './helpers/agy-harness.mjs';

test('short settings stay inline and leave nothing on disk', async () => {
  await withTempDir(async (dir) => {
    const args = ['--mode', 'plan', '--settings', '{"agentMode":"auto"}', '--add-dir', dir];
    const out = externalizeLongSettings(args, { tmpRoot: dir });
    assert.deepEqual(out.args, args);
    assert.equal(out.settingsFile, null);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});

test('long settings move to a file whose path replaces the value, removed by cleanup', async () => {
  await withTempDir(async (dir) => {
    const deny = Array.from({ length: 2000 }, (_, i) => `command(rm -rf /data/${i})`);
    const opts = parseRunArgs(['--prompt', 'x', '--auto-route', 'settings']);
    const args = buildAgyArgs(opts, dir, [], null, { allow: [], ask: [], deny });
    const inline = args[args.indexOf('--settings') + 1];
    assert.ok(inline.length > INLINE_SETTINGS_MAX_CHARS);

    const out = externalizeLongSettings(args, { tmpRoot: dir });
    const file = out.args[out.args.indexOf('--settings') + 1];
    assert.equal(file, out.settingsFile);
    assert.ok(path.isAbsolute(file));
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), JSON.parse(inline));
    assert.equal(out.args.length, args.length);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(file).mode & 0o077, 0);
      assert.equal(fs.statSync(path.dirname(file)).mode & 0o077, 0);
    }
    assert.equal(args[args.indexOf('--settings') + 1], inline, 'the input list is not changed');
    out.cleanup();
    assert.equal(fs.existsSync(path.dirname(file)), false);
  });
});

test('a long value that is not JSON is refused instead of written', async () => {
  await withTempDir(async (dir) => {
    assert.throws(() => externalizeLongSettings(['--settings', 'x'.repeat(INLINE_SETTINGS_MAX_CHARS + 1)], { tmpRoot: dir }), SyntaxError);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});
