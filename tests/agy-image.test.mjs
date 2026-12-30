// Image attachment validation (`--image <path>`) and `@path` prompt prefixing.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { EXIT } from '../scripts/lib/cli.mjs';
import { prepareImageAttachments } from '../scripts/lib/run-preflight.mjs';
import { runWrapperAsync, withTempDir, writePromptFile } from './helpers/agy-harness.mjs';

const PNG_STUB = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test('prepareImageAttachments resolves workspace-relative and external images safely', async () => {
  await withTempDir(async (dir) => {
    const cwd = path.join(dir, 'repo');
    const ext = path.join(dir, 'shots');
    const home = path.join(dir, 'home');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(ext, { recursive: true });
    fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });

    const inside = path.join(cwd, 'ui.png');
    const outside = path.join(ext, 'dialog.webp');
    const inCreds = path.join(home, '.ssh', 'leak.png');
    fs.writeFileSync(inside, PNG_STUB);
    fs.writeFileSync(outside, PNG_STUB);
    fs.writeFileSync(inCreds, PNG_STUB);

    const addDirs = [];
    const warnings = [];
    const res = prepareImageAttachments([inside, outside], cwd, addDirs, {}, home, warnings);
    assert.equal(res.attachments.length, 2);
    assert.equal(res.attachments[0].ref, '@ui.png');
    assert.match(res.attachments[1].ref, /^@.+dialog\.webp$/);
    assert.equal(addDirs.length, 1);
    assert.equal(fs.realpathSync(addDirs[0]), fs.realpathSync(ext));
    assert.ok(warnings.some((w) => /--add-dir/.test(w)));

    assert.throws(
      () => prepareImageAttachments([outside], cwd, [], { isolated: true }, home, []),
      /inside --cwd/,
    );
    assert.throws(
      () => prepareImageAttachments([inCreds], cwd, [], {}, home, []),
      /credential/,
    );
    const badExt = path.join(cwd, 'notes.txt');
    fs.writeFileSync(badExt, 'hello');
    assert.throws(
      () => prepareImageAttachments([badExt], cwd, [], {}, home, []),
      /Unsupported --image extension/,
    );
  });
});

test('agy run --image passes @path prefix and records provenance.images', async () => {
  await withTempDir(async (dir) => {
    const img = path.join(dir, 'screen.png');
    fs.writeFileSync(img, PNG_STUB);
    const promptPath = writePromptFile(dir, 'Describe the dialog.');
    const recordFile = path.join(dir, 'record.json');
    const res = await runWrapperAsync(
      ['run', '--read-only', '--cwd', dir, '--no-git-diff', '--image', img, '--prompt-file', promptPath],
      { env: { FAKE_AGY_RECORD_FILE: recordFile, FAKE_AGY_RECORD_PROMPT: '1' } },
    );
    assert.equal(res.code, EXIT.SUCCESS, res.stdout + res.stderr);
    assert.equal(res.json.provenance.images.length, 1);
    assert.equal(res.json.provenance.images[0].ref, '@screen.png');
    const recorded = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    assert.match(JSON.stringify(recorded), /@screen\.png/);
  });
});
