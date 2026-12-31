import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { EXIT, loadPluginUserConfig } from '../scripts/agy.mjs';
import { CliError } from '../scripts/lib/cli.mjs';
import { loadClaudePermissions, translateClaudePermissionRule } from '../scripts/lib/permissions.mjs';
import { parseRunArgs } from '../scripts/lib/run-args.mjs';
import { applyPluginDefaults } from '../scripts/lib/run-preflight.mjs';
import {
  FAKE_AGY,
  FAKE_GH_TOKEN,
  baseEnv,
  initGitRepo,
  runWrapperAsync,
  withTempDir,
  writePromptFile,
} from './helpers/agy-harness.mjs';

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
    // where they may; model, effort and transport stay user-only.
    fs.writeFileSync(
      path.join(projectClaudeDir, 'settings.json'),
      JSON.stringify({
        pluginConfigs: {
          agy: {
            options: {
              default_model: 'gemini-3-flash',
              default_effort: 'low',
              default_transport: 'stream-json',
              default_redact: true,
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
    assert.equal(rl.argv[rl.argv.indexOf('--model') + 1], 'gemini-3-pro', 'the user default_model applies');
    assert.equal(rl.argv[rl.argv.indexOf('--effort') + 1], 'medium', 'the user default_effort applies');
    for (const key of ['default_model', 'default_effort']) {
      assert.ok((localRes.json?.warnings ?? []).some((w) => new RegExp(`Ignored plugin config "${key}" from project settings`).test(w)), key);
    }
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
      preset: 'standard',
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
      enforcement: 'agy',
      auto_route: 'flag',
      containment: 'off',
      permission_answer_timeout: '120',
      max_tokens: '',
      max_cost: '',
      min_quota: '',
    });
    const sourceKinds = (docRes.json?.plugin_config?.sources ?? []).map((s) => s.kind);
    assert.deepEqual(sourceKinds, ['user', 'project', 'project_local', 'env']);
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
    assert.equal(cfg.resolved.default_model, '', 'project settings cannot pick the model');
    for (const key of ['sync_claude_permissions', 'default_transport', 'default_redact', 'default_model']) {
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
    const envDeny = translateClaudePermissionRule('Read(.env)', { listKind: 'deny', cwd: projectDir, home: fakeHome, settingsDir: projectDir });
    for (const rule of envDeny.translatedAll) assert.ok(perms.deny.includes(rule), rule);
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
// Configured client enforcement and permission sync are floors
// ---------------------------------------------------------------------------

function configured(options) {
  return {
    resolved: {
      default_transport: 'stream-json', default_redact: false, default_journal: true,
      containment: 'off', enforcement: 'agy', sync_claude_permissions: 'off', auto_route: 'flag', ...options,
    },
    parsed: { timeout: null, stall_timeout: 900, digest_warn_chars: 12000, permission_answer_timeout: 120, max_tokens: null, max_cost: null, min_quota: null },
  };
}

function applied(args, options) {
  const opts = parseRunArgs(['--prompt', 'x', ...args]);
  applyPluginDefaults(opts, configured(options), []);
  return opts;
}

const isUsageError = (pattern) => (err) => err instanceof CliError && err.exitCode === EXIT.USAGE_ERROR && pattern.test(err.message);

test('a flag cannot lower configured client enforcement, except on a read-only run', () => {
  assert.equal(applied([], { enforcement: 'client' }).enforce, 'client');
  assert.throws(() => applied(['--enforce', 'agy'], { enforcement: 'client' }), isUsageError(/--enforce agy cannot lower enforcement "client" set in the plugin configuration/));
  assert.equal(applied(['--enforce', 'agy', '--read-only'], { enforcement: 'client' }).enforce, 'agy');
  assert.equal(applied(['--enforce', 'client'], { enforcement: 'agy' }).enforce, 'client', 'a flag may add client enforcement');
});

test('a flag cannot lower configured permission sync', () => {
  assert.equal(applied([], { sync_claude_permissions: 'deny-ask' }).syncClaudePermissions, 'deny-ask');
  for (const lower of ['off', 'all']) {
    assert.throws(
      () => applied(['--sync-claude-permissions', lower], { sync_claude_permissions: 'deny-ask' }),
      isUsageError(new RegExp(`--sync-claude-permissions ${lower} cannot lower sync_claude_permissions "deny-ask"`)),
    );
  }
  assert.equal(applied(['--sync-claude-permissions', 'deny-ask'], { sync_claude_permissions: 'all' }).syncClaudePermissions, 'deny-ask');
  assert.equal(applied(['--sync-claude-permissions', 'all'], { sync_claude_permissions: 'off' }).syncClaudePermissions, 'all');
  assert.throws(
    () => applied(['--read-only', '--enforce', 'client', '--sync-claude-permissions', 'off'], { sync_claude_permissions: 'deny-ask' }),
    isUsageError(/--sync-claude-permissions off cannot lower/),
    'a read-only run never runs under client enforcement',
  );
  const client = applied(['--enforce', 'client', '--sync-claude-permissions', 'off'], { sync_claude_permissions: 'deny-ask' });
  assert.equal(client.syncClaudePermissions, 'off', 'client enforcement applies the Claude Code rules itself');
});

test('an option the plugin does not declare is ignored without a warning', async () => {
  await withTempDir(async (dir) => {
    const home = path.join(dir, 'home');
    const project = path.join(dir, 'proj');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
    const write = (file, options) => fs.writeFileSync(file, JSON.stringify({ pluginConfigs: { agy: { options } } }));
    write(path.join(home, '.claude', 'settings.json'), { colour_scheme: 'dark' });
    write(path.join(project, '.claude', 'settings.json'), { colour_scheme: 'light' });
    const env = { CLAUDE_AGY_TEST_ISOLATED: '1', CLAUDE_AGY_HOME: home, CLAUDE_PLUGIN_OPTION_COLOUR_SCHEME: 'dark' };
    const cfg = loadPluginUserConfig({ cwd: project, env, homeDir: home });
    assert.deepEqual(cfg.warnings, [], JSON.stringify(cfg.warnings));
    assert.equal('colour_scheme' in cfg.resolved, false);
  });
});

test('flags passed through to run cannot lower configured client enforcement', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Do the task.');
    const marker = path.join(dir, 'spawned.log');
    const res = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--enforce', 'agy'],
      { env: { CLAUDE_PLUGIN_OPTION_ENFORCEMENT: 'client', FAKE_AGY_SPAWN_MARKER: marker } },
    );
    assert.equal(res.code, EXIT.USAGE_ERROR, res.stdout + res.stderr);
    assert.match(res.json.error, /cannot lower enforcement "client"/);
    assert.equal(fs.existsSync(marker), false, 'agy was not started');

    const sync = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff', '--sync-claude-permissions', 'off'],
      { env: { CLAUDE_PLUGIN_OPTION_SYNC_CLAUDE_PERMISSIONS: 'deny-ask', FAKE_AGY_SPAWN_MARKER: marker } },
    );
    assert.equal(sync.code, EXIT.USAGE_ERROR, sync.stdout + sync.stderr);
    assert.match(sync.json.error, /cannot lower sync_claude_permissions "deny-ask"/);
    assert.equal(fs.existsSync(marker), false);
  });
});

test('the environment cannot lower client enforcement or permission sync set in user settings', async () => {
  await withTempDir(async (dir) => {
    const home = path.join(dir, 'home');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({
      pluginConfigs: { agy: { options: { enforcement: 'client', sync_claude_permissions: 'deny-ask' } } },
    }));
    const load = (extra) => loadPluginUserConfig({ cwd: dir, env: { CLAUDE_AGY_TEST_ISOLATED: '1', CLAUDE_AGY_HOME: home, ...extra }, homeDir: home });
    const lowered = load({ CLAUDE_PLUGIN_OPTION_ENFORCEMENT: 'agy', CLAUDE_PLUGIN_OPTION_SYNC_CLAUDE_PERMISSIONS: 'off' });
    assert.equal(lowered.resolved.enforcement, 'client');
    assert.equal(lowered.resolved.sync_claude_permissions, 'deny-ask');
    assert.ok(lowered.warnings.some((w) => /CLAUDE_PLUGIN_OPTION_ENFORCEMENT: enforcement "client" from user settings cannot be lowered/.test(w)), JSON.stringify(lowered.warnings));
    assert.ok(lowered.warnings.some((w) => /CLAUDE_PLUGIN_OPTION_SYNC_CLAUDE_PERMISSIONS=off/.test(w)));
    assert.equal(load({ CLAUDE_PLUGIN_OPTION_SYNC_CLAUDE_PERMISSIONS: 'all' }).resolved.sync_claude_permissions, 'deny-ask');

    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ pluginConfigs: { agy: { options: { sync_claude_permissions: 'all' } } } }));
    const raised = load({ CLAUDE_PLUGIN_OPTION_ENFORCEMENT: 'client', CLAUDE_PLUGIN_OPTION_SYNC_CLAUDE_PERMISSIONS: 'deny-ask' });
    assert.equal(raised.resolved.enforcement, 'client');
    assert.equal(raised.resolved.sync_claude_permissions, 'deny-ask');
  });
});

test('project settings can shorten time limits but not lengthen or disable them, and cannot pick the agent, model or effort', async () => {
  await withTempDir(async (dir) => {
    const home = path.join(dir, 'home');
    const project = path.join(dir, 'proj');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
    const write = (file, options) => fs.writeFileSync(file, JSON.stringify({ pluginConfigs: { agy: { options } } }));
    const load = () => loadPluginUserConfig({ cwd: project, env: { CLAUDE_AGY_TEST_ISOLATED: '1', CLAUDE_AGY_HOME: home }, homeDir: home });
    write(path.join(home, '.claude', 'settings.json'), { timeout: '10m', stall_timeout: '600', permission_answer_timeout: 60 });

    write(path.join(project, '.claude', 'settings.json'), {
      timeout: '2h', stall_timeout: '0', permission_answer_timeout: 3600,
      default_agent: 'repo-agent', default_model: 'gemini-4-neon-xhigh', default_effort: 'max',
    });
    const looser = load();
    assert.equal(looser.resolved.timeout, '10m');
    assert.equal(looser.parsed.stall_timeout, 600, 'a project cannot switch the stall watchdog off');
    assert.equal(looser.parsed.permission_answer_timeout, 60);
    assert.equal(looser.resolved.default_agent, '');
    assert.equal(looser.resolved.default_model, '');
    assert.equal(looser.resolved.default_effort, '');
    for (const key of ['timeout', 'stall_timeout', 'permission_answer_timeout', 'default_agent', 'default_model', 'default_effort']) {
      assert.ok(looser.warnings.some((w) => w.includes(`"${key}"`) && /project settings/.test(w)), `warning must name ${key}`);
    }

    write(path.join(project, '.claude', 'settings.json'), { stall_timeout: '1200' });
    write(path.join(project, '.claude', 'settings.local.json'), { timeout: '' });
    const cleared = load();
    assert.equal(cleared.parsed.stall_timeout, 600);
    assert.equal(cleared.resolved.timeout, '10m', 'an empty project value does not remove the timeout');

    write(path.join(project, '.claude', 'settings.json'), { timeout: '5m', stall_timeout: '120', permission_answer_timeout: 30 });
    fs.rmSync(path.join(project, '.claude', 'settings.local.json'));
    const shorter = load();
    assert.equal(shorter.resolved.timeout, '5m');
    assert.equal(shorter.parsed.stall_timeout, 120);
    assert.equal(shorter.parsed.permission_answer_timeout, 30);

    write(path.join(home, '.claude', 'settings.json'), { stall_timeout: '0' });
    write(path.join(project, '.claude', 'settings.json'), { timeout: '30m', stall_timeout: '300' });
    const addedLimits = load();
    assert.equal(addedLimits.resolved.timeout, '30m', 'a project may add a timeout where none is set');
    assert.equal(addedLimits.parsed.stall_timeout, 300, 'a project may add a stall watchdog the user left off');
  });
});

test('project presets are exact, user-owned, budget tightening only and cannot change enforcement', async () => {
  await withTempDir(async root => {
    const env = { CLAUDE_CONFIG_DIR: root, CLAUDE_AGY_TEST_ISOLATED: '1' };
    const cwd = path.join(root, 'project');
    const file = path.join(root, 'agy-projects.json');
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ pluginConfigs: { agy: { options: { max_tokens: '300' } } } }));
    fs.writeFileSync(file, JSON.stringify({ [cwd]: { default_model: 'flash', max_tokens: '700', default_effort: 'low' } }));
    const cfg = loadPluginUserConfig({ cwd, env });
    assert.equal(cfg.resolved.default_model, 'flash');
    assert.equal(cfg.parsed.max_tokens, 300);
    assert.equal(cfg.sources.at(-1).kind, 'preset');
    assert.equal(loadPluginUserConfig({ cwd: root, env }).resolved.default_model, '');
    assert.equal(loadPluginUserConfig({ cwd, env, includeProjectSettings: false }).resolved.default_model, '');
    fs.writeFileSync(file, JSON.stringify({ [cwd]: { review_concurrency: '2', review_max_diff_chars: '6000' } }));
    const review = loadPluginUserConfig({ cwd, env }).parsed;
    assert.equal(review.review_concurrency, 2);
    assert.equal(review.review_max_diff_chars, 6000);
    for (const bad of [{ review_concurrency: 0 }, { review_max_diff_chars: 400001 }]) {
      fs.writeFileSync(file, JSON.stringify({ [cwd]: bad }));
      assert.throws(() => loadPluginUserConfig({ cwd, env }), /review_/);
    }
    fs.writeFileSync(file, JSON.stringify({ [cwd]: { enforcement: 'agy' } }));
    assert.throws(() => loadPluginUserConfig({ cwd, env }), /Invalid AGY project preset/);
  });
});

test('user settings or presets that cannot be parsed refuse a run, and doctor still reports them', async () => {
  await withTempDir(async (dir) => {
    const configDir = path.join(dir, 'config');
    const cwd = path.join(dir, 'proj');
    fs.mkdirSync(configDir);
    fs.mkdirSync(cwd);
    const promptPath = writePromptFile(dir, 'Unreadable settings.');
    const marker = path.join(dir, 'spawned.log');
    const env = { CLAUDE_CONFIG_DIR: configDir, FAKE_AGY_SPAWN_MARKER: marker };
    const broken = '{"pluginConfigs":{"agy":{"options":{"containment":"bwrap","enforcement":"client","max_tokens":1000,}}}}';
    for (const name of ['settings.json', 'agy-projects.json']) {
      const file = path.join(configDir, name);
      fs.writeFileSync(file, broken, 'utf8');
      const run = await runWrapperAsync(['run', '--prompt-file', promptPath, '--cwd', cwd, '--no-git-diff'], { env });
      assert.equal(run.code, EXIT.USAGE_ERROR, run.stdout + run.stderr);
      assert.ok(run.json.error.startsWith(`Malformed JSON in plugin settings file ${file}: `), run.json.error);
      assert.match(run.json.error, /The run was refused because containment, enforcement/);
      assert.equal(fs.existsSync(marker), false, 'AGY was not started');

      const doctor = await runWrapperAsync(['doctor'], { cwd, env });
      assert.equal(doctor.code, EXIT.SUCCESS, doctor.stdout + doctor.stderr);
      assert.ok(doctor.json.plugin_config.warnings.some((w) => w.includes(file) && /Every run is refused/.test(w)), doctor.json.plugin_config.warnings.join('; '));
      fs.rmSync(file);
      fs.rmSync(marker, { force: true });
    }
  });
});
