import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  EXIT,
  READ_ONLY_URL_SETTINGS,
  getWslInfo,
  isWslWindowsMount,
  parseRunArgs,
  resolveAgyBinary,
  usageText,
  validateDirectoryPath,
  validateFilePath,
} from '../scripts/agy.mjs';
import { validateJsonSchema, validateSchemaSupport } from '../scripts/lib/schema-validate.mjs';
import {
  FAKE_AGY,
  REPO_ROOT,
  baseEnv,
  runWrapperAsync,
  withTempDir,
  writePromptFile,
} from './helpers/agy-harness.mjs';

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
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--allow-unsandboxed=false'],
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

test('--json-schema patterns keep regular expression meaning and stop a pattern that backtracks without end', () => {
  const check = (/** @type {string} */ pattern, /** @type {string} */ value) => validateJsonSchema(
    { s: value },
    { type: 'object', properties: { s: { type: 'string', pattern } } },
  );
  assert.equal(check('^a\\.b\\\\c$', 'a.b\\c').valid, true, 'escaped dot and backslash match themselves');
  assert.equal(check('^a\\.b\\\\c$', 'axb\\c').valid, false);
  assert.equal(check('^[\\]\\\\|]+$', ']\\|').valid, true, 'a class holding ], \\ and |');
  assert.equal(check('^(?:x|y)$', 'x|y').valid, false, 'an alternation is not a literal pipe');
  assert.match(check('^[a-z]+$', 'Abc').errors.join('\n'), /does not match pattern "\^\[a-z\]\+\$"/);

  const invalid = validateSchemaSupport({ type: 'object', properties: { s: { type: 'string', pattern: '(' } } });
  assert.equal(invalid.valid, false);
  assert.match(invalid.errors.join('\n'), /invalid regular expression \(Invalid regular expression: \/\(\/: Unterminated group\)/);

  const started = Date.now();
  const slow = check('^(a|a)*b$', 'a'.repeat(40));
  assert.equal(slow.valid, false);
  assert.match(slow.errors.join('\n'), /regex pattern "\^\(a\|a\)\*b\$" did not finish within 250 ms/);
  assert.ok(Date.now() - started < 5000, 'the time limit ends the match');
});

test('--provider is refused with a usage error by run, the diagnostics and the orchestration commands', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Reply with exactly: OK');
    const marker = path.join(dir, 'spawned.log');
    const commands = [
      ['run', '--provider', 'codex', '--prompt-file', promptPath, '--cwd', dir],
      ['run', '--provider=agy', '--prompt-file', promptPath, '--cwd', dir],
      ['doctor', '--provider', 'gemini'],
      ['models', '--provider', 'codex'],
      ['route', '--provider', 'copilot', '--prompt', 'Fix the typo.'],
      ['task', '--provider', 'opencode', '--prompt', 'Fix the typo.', '--cwd', dir],
      ['fanout', '--provider', 'codex', '--tasks', path.join(dir, 'tasks.json'), '--cwd', dir],
      ['review', '--provider', 'codex', '--cwd', dir],
      ['task', '--prompt', 'Fix the typo.', '--cwd', dir, '--', '--provider', 'codex'],
    ];
    for (const args of commands) {
      const label = args.join(' ');
      const res = await runWrapperAsync(args, { cwd: dir, env: { FAKE_AGY_SPAWN_MARKER: marker } });
      assert.equal(res.code, EXIT.USAGE_ERROR, `${label}\n${res.stdout}${res.stderr}`);
      assert.match(res.json.error, /--provider is not supported: this plugin delegates only to AGY/, label);
    }
    assert.equal(fs.existsSync(marker), false, 'agy was never started');
  });
});

test('review refuses a provider-qualified reviewer name', async () => {
  await withTempDir(async (dir) => {
    const res = await runWrapperAsync(['review', '--diff', 'HEAD', '--reviewers', 'codex:gpt-5.4-mini', '--cwd', dir], { cwd: dir });
    assert.equal(res.code, EXIT.USAGE_ERROR, res.stdout + res.stderr);
    assert.match(res.json.error, /Invalid model name: codex:gpt-5\.4-mini\. Hint: Name an AGY model; this plugin delegates only to AGY\./);
  });
});

test('root usage and run --help list every flag run accepts', async () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'lib', 'run-args.mjs'), 'utf8');
  const accepted = [...source.matchAll(/case '(--[a-z-]+)':/g)].map((m) => m[1]);
  assert.ok(accepted.includes('--contain') && accepted.includes('--enforce'), 'run-args.mjs flag cases were found');
  const runHelp = await runWrapperAsync(['run', '--help']);
  assert.equal(runHelp.code, EXIT.SUCCESS);
  for (const flag of accepted) {
    const pattern = new RegExp(`${flag}(?![a-z-])`);
    assert.match(usageText(), pattern, `root usage lists ${flag}`);
    assert.match(runHelp.stdout, pattern, `run --help lists ${flag}`);
  }
  assert.doesNotMatch(runHelp.stdout, /unknown quota warns/);
  assert.match(runHelp.stdout, /--min-quota <percent> +Refuse to start below this cached quota, or when the quota is unknown/);
});
