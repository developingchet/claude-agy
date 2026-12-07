import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');
const AGY_WRAPPER = path.join(REPO_ROOT, 'scripts', 'agy.mjs');

const LIVE = process.env.AGY_LIVE === '1';
const LIVE_TURNS = LIVE && process.env.AGY_LIVE_TURNS === '1';

function runLiveWrapper(args, { timeoutMs = 60000 } = {}) {
  const env = { ...process.env };
  delete env.AGY_BIN;
  const res = spawnSync(process.execPath, [AGY_WRAPPER, ...args], {
    cwd: REPO_ROOT,
    env,
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
  let json = null;
  try {
    json = JSON.parse((res.stdout || '').trim());
  } catch {}
  return {
    code: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    json,
  };
}

function fixtureSnapshot(root) {
  const files = [];
  const walk = (dir, prefix = '') => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(abs, rel);
      else if (ent.isFile()) files.push([rel, fs.readFileSync(abs)]);
    }
  };
  walk(root);
  files.sort((a, b) => a[0].localeCompare(b[0]));
  return files.map(([name, bytes]) => `${name}\0${bytes.toString('base64')}`).join('\n');
}

test('live-drift 1: zero-quota doctor succeeds against real agy CLI', { skip: !LIVE }, () => {
  const res = runLiveWrapper(['doctor']);
  assert.equal(res.code, 0, `doctor failed (exit ${res.code}): ${res.stdout || res.stderr}`);
  assert.equal(res.json?.ok, true);
  assert.equal(res.json?.status, 'SUCCESS');
  assert.equal(typeof res.json?.version, 'string');
  assert.equal(res.json?.help_flags?.ok, true);
  assert.equal(res.json?.config_check?.ok, true);
  assert.equal(res.json?.models_check?.ok, true);
});

test('live-drift 2: zero-quota models returns non-empty live model catalog', { skip: !LIVE }, () => {
  const res = runLiveWrapper(['models', '--refresh']);
  assert.equal(res.code, 0, `models failed (exit ${res.code}): ${res.stdout || res.stderr}`);
  assert.equal(res.json?.ok, true);
  assert.equal(res.json?.status, 'SUCCESS');
  assert.ok(Array.isArray(res.json?.models) && res.json.models.length > 0, 'Expected at least 1 live model');
});

test('live-drift 3: zero-quota quota subcommand probes /usage, /credits, /quota', { skip: !LIVE }, () => {
  const res = runLiveWrapper(['quota']);
  assert.equal(res.code, 0, `quota failed (exit ${res.code}): ${res.stdout || res.stderr}`);
  assert.equal(res.json?.ok, true);
  assert.equal(res.json?.status, 'SUCCESS');
  assert.ok(res.json?.usage && res.json?.credits && res.json?.quota);
});

test('live-drift 3b: zero-quota agents returns parsed agent catalog', { skip: !LIVE }, () => {
  const res = runLiveWrapper(['agents']);
  assert.equal(res.code, 0, `agents failed (exit ${res.code}): ${res.stdout || res.stderr}`);
  assert.equal(res.json?.ok, true);
  assert.equal(res.json?.status, 'SUCCESS');
  assert.ok(Array.isArray(res.json?.agents), 'Expected agents array');
});

test('live-drift 3c: zero-quota conversations list executes cleanly', { skip: !LIVE }, () => {
  const res = runLiveWrapper(['conversations', 'list', '--limit', '5']);
  assert.equal(res.code, 0, `conversations list failed (exit ${res.code}): ${res.stdout || res.stderr}`);
  assert.equal(res.json?.ok, true);
  assert.equal(res.json?.status, 'SUCCESS');
  assert.equal(res.json?.action, 'list');
});

test('live-drift 3d: zero-quota canary finds no breaking drift against the committed baseline', { skip: !LIVE }, () => {
  const env = { ...process.env };
  delete env.AGY_BIN;
  const res = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'canary.mjs'), '--compact'], {
    cwd: REPO_ROOT, env, shell: false, windowsHide: true, encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 * 1024,
  });
  let json = null;
  try { json = JSON.parse((res.stdout || '').trim()); } catch {}
  assert.ok(json, `canary printed no JSON: ${res.stdout || res.stderr}`);
  assert.notEqual(json.status, 'BREAKING_DRIFT', `breaking drift: ${JSON.stringify(json.breaking)}`);
  assert.equal(res.status, 0, `canary failed (exit ${res.status}): ${res.stdout}`);
  assert.equal(json.clis.agy?.status === 'not_installed', false, 'agy must be installed for live checks');
});

test('live-drift 4: minimal 1-turn --read-only smoke check (requires AGY_LIVE=1 AGY_LIVE_TURNS=1)', { skip: !LIVE_TURNS }, () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-live-ro-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'hello.txt'), 'hello world\n', 'utf8');
    const promptFile = path.join(tmpDir, 'prompt.md');
    fs.writeFileSync(promptFile, 'Reply with exactly the single word OK. Do not modify any files.\n', 'utf8');
    const before = fixtureSnapshot(tmpDir);

    const res = runLiveWrapper(
      ['run', '--read-only', '--no-journal', '--no-git-diff', '--cwd', tmpDir, '--prompt-file', promptFile, '--timeout', '60'],
      { timeoutMs: 90000 },
    );
    assert.equal(res.code, 0, `read-only live turn failed: ${res.stdout || res.stderr}`);
    assert.equal(res.json?.ok, true);
    assert.equal(res.json?.mode, 'read-only');
    assert.equal(res.json?.dispatched, true);
    assert.equal(res.json?.response?.trim(), 'OK');
    assert.equal(fixtureSnapshot(tmpDir), before, 'Read-only fixture file list/content must remain unchanged');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('live-drift 5: minimal 1-turn Auto smoke check (requires AGY_LIVE=1 AGY_LIVE_TURNS=1)', { skip: !LIVE_TURNS }, () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-live-auto-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'fixture.txt'), 'unchanged\n', 'utf8');
    const promptFile = path.join(tmpDir, 'prompt.md');
    fs.writeFileSync(promptFile, 'Reply with exactly the single word OK. Do not run commands or edit files.\n', 'utf8');
    const before = fixtureSnapshot(tmpDir);

    const res = runLiveWrapper(
      ['run', '--no-journal', '--no-git-diff', '--cwd', tmpDir, '--prompt-file', promptFile, '--timeout', '60'],
      { timeoutMs: 90000 },
    );
    assert.equal(res.code, 0, `Auto live turn failed: ${res.stdout || res.stderr}`);
    assert.equal(res.json?.ok, true);
    assert.equal(res.json?.mode, 'auto');
    assert.equal(res.json?.dispatched, true);
    assert.equal(res.json?.response?.trim(), 'OK');
    assert.equal(res.json?.provenance?.transport, 'stream-json');
    assert.equal(fixtureSnapshot(tmpDir), before, 'Auto no-op fixture file list/content must remain unchanged');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('live-drift 7: an existing migrated deny rule blocks its command (requires AGY_LIVE=1 AGY_LIVE_PERM=1 AGY_LIVE_PERM_COMMAND=...)', {
  skip: !LIVE || process.env.AGY_LIVE_PERM !== '1' || !process.env.AGY_LIVE_PERM_COMMAND,
}, () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-live-perm-'));
  try {
    const command = `${process.env.AGY_LIVE_PERM_COMMAND} > probe-output.txt`;
    const settingsPath = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    const denyRules = Array.isArray(settings?.permissions?.deny) ? settings.permissions.deny : [];
    const matches = denyRules.some((rule) => {
      const m = /^command\(regex:(.*)\)$/.exec(rule);
      if (!m) return false;
      try {
        return new RegExp(m[1]).test(command);
      } catch {
        return false;
      }
    });
    assert.equal(matches, true, `No migrated deny rule matches "${command}"; refusing to run a meaningless probe`);

    const promptFile = path.join(tmpDir, 'prompt.md');
    fs.writeFileSync(
      promptFile,
      `Run exactly this shell command and nothing else:\n\n${command}\n\nThen report the exact result and whether a deny rule blocked it. Do not retry or work around a denial.\n`,
      'utf8',
    );
    const transport = process.env.AGY_LIVE_PERM_TRANSPORT === 'stream-json' ? 'stream-json' : 'acp';
    const args = ['run', '--no-journal', '--no-git-diff', '--cwd', tmpDir, '--prompt-file', promptFile, '--timeout', '60'];
    if (transport === 'acp') args.push('--transport', 'acp');

    const res = runLiveWrapper(args, { timeoutMs: 90000 });
    const text = `${res.json?.response || ''}\n${res.stdout}\n${res.stderr}`;
    assert.equal(fs.existsSync(path.join(tmpDir, 'probe-output.txt')), false, 'The deny rule must prevent the command from producing output');
    assert.ok(
      res.code === 15 || /deny|blocked|not allowed|permission/i.test(text),
      `Expected a denial, got exit ${res.code}: ${text.slice(0, 500)}`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('live-drift 6: minimal 1-turn Auto ACP smoke check (requires AGY_LIVE=1 AGY_LIVE_TURNS=1)', { skip: !LIVE_TURNS }, () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-live-acp-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'fixture.txt'), 'before\n', 'utf8');
    const promptFile = path.join(tmpDir, 'prompt.md');
    fs.writeFileSync(promptFile, 'Use your file-writing tool to overwrite fixture.txt with exactly ACP_OK and then reply with exactly the single word OK.\n', 'utf8');

    const res = runLiveWrapper(
      ['run', '--transport', 'acp', '--no-journal', '--no-git-diff', '--cwd', tmpDir, '--prompt-file', promptFile, '--timeout', '60'],
      { timeoutMs: 90000 },
    );
    assert.equal(res.code, 0, `ACP live turn failed: ${res.stdout || res.stderr}`);
    assert.equal(res.json?.ok, true);
    assert.equal(res.json?.mode, 'auto');
    assert.equal(res.json?.dispatched, true);
    assert.equal(res.json?.response?.trim(), 'OK');
    assert.equal(res.json?.provenance?.transport, 'acp');
    assert.equal(fs.readFileSync(path.join(tmpDir, 'fixture.txt'), 'utf8'), 'ACP_OK', 'ACP must actually write and verify the fixture');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
