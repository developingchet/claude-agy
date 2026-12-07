import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { killProcessTree } from '../../scripts/agy.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(THIS_DIR, '..', '..');
export const AGY_WRAPPER = path.join(REPO_ROOT, 'scripts', 'agy.mjs');
export const FAKE_AGY = path.join(REPO_ROOT, 'tests', 'fake-agy.mjs');
// Assembled at runtime so no provider-shaped token sits in a repository blob
// where GitHub secret scanning or push protection would flag it.
export const FAKE_GH_TOKEN = ['ghp_', 'abcdefghijklmnopqrstuvwxyz1234567890'].join('');
export const FAKE_GCP_KEY = ['AIza', 'SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe'].join('');

export function baseEnv(extra = {}) {
  return {
    ...process.env,
    AGY_BIN: FAKE_AGY,
    CLAUDE_AGY_TEST_ISOLATED: '1',
    AGY_TEST_PLATFORM: 'win32',
    AGY_TEST_OS_RELEASE: '10.0.26100',
    FAKE_AGY_VERSION: 'agy version 1.5.16',
    ...extra,
  };
}

export function makeTempDir(prefix = 'claude-agy-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeTempDir(dir) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

export async function withTempDir(fn) {
  const dir = makeTempDir();
  try {
    return await fn(dir);
  } finally {
    removeTempDir(dir);
  }
}

export function writePromptFile(dir, content, name = 'prompt.md') {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

export function runWrapperAsync(args, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 30000;
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const env = opts.rawEnv ? opts.rawEnv : baseEnv(opts.env);
    const child = spawn(process.execPath, [AGY_WRAPPER, ...args], {
      cwd: opts.cwd ?? REPO_ROOT,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void killProcessTree(child);
      reject(new Error(`runWrapperAsync timed out after ${timeoutMs}ms: ${args.join(' ')}`));
    }, timeoutMs);
    timer.unref?.();

    const outChunks = [];
    const errChunks = [];
    child.stdout.on('data', (c) => outChunks.push(c));
    child.stderr.on('data', (c) => errChunks.push(c));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      let json = null;
      try {
        json = JSON.parse(stdout.trim());
      } catch {}
      resolve({
        code,
        signal,
        stdout,
        stderr,
        json,
        durationMs: Date.now() - startedAt,
      });
    });
    if (opts.stdin !== undefined) {
      child.stdin.write(opts.stdin);
    }
    child.stdin.end();
  });
}

export function readSpawnLog(markerPath) {
  if (!fs.existsSync(markerPath)) return [];
  return fs
    .readFileSync(markerPath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export async function waitForCondition(pred, timeoutMs = 5000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return pred();
}

export function runGit(cwd, args) {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_PREFIX;
  const res = spawnSync('git', args, {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  return res.stdout;
}

export function initGitRepo(repoDir, initialFiles) {
  runGit(repoDir, ['init']);
  runGit(repoDir, ['config', 'user.name', 'Test User']);
  runGit(repoDir, ['config', 'user.email', 'test@example.com']);
  runGit(repoDir, ['config', 'commit.gpgsign', 'false']);
  runGit(repoDir, ['config', 'core.autocrlf', 'false']);
  for (const [rel, content] of Object.entries(initialFiles)) {
    const full = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  runGit(repoDir, ['add', '-A']);
  runGit(repoDir, ['commit', '-m', 'initial commit']);
}
