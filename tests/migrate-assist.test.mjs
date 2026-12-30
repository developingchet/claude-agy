// Assisted migration: gap workspace writing and draft validation.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { validateAssistProposals } from '../scripts/lib/migrate/assist.mjs';
import {
  buildSyntheticFixture,
  runMigrateCli,
  withTempDir,
  writeJson,
  writeText,
} from './helpers/migrate-fixtures.mjs';

process.env.CLAUDE_AGY_TEST_ISOLATED = '1';

test('--assist writes gaps and prompt under proposals and refuses --apply', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const settingsPath = path.join(fx.claudeDir, 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    settings.permissions.allow.push('Bash(*)');
    writeJson(settingsPath, settings);

    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--include-agents', '--assist'];
    const dry = runMigrateCli([...args, '--json']);
    assert.equal(dry.code, 0, dry.stdout);
    assert.ok(dry.json.assist, 'assist section present');
    const proposalsDir = dry.json.assist.proposals_dir;
    const expectedDir = path.join(fx.geminiRoot, '.claude-agy-migrate', 'proposals', dry.json.plan_id);
    assert.equal(proposalsDir, expectedDir);
    assert.ok(dry.json.assist.gaps.hooks > 0, 'Notification hook is an unmapped gap');
    assert.ok(dry.json.assist.gaps.permissions > 0, 'Bash(*) is an unconvertible permission');
    assert.ok(dry.json.assist.gaps.agents > 0, 'disallowedTools is a dropped agent field');
    assert.equal(dry.json.assist.validation.ok, true);
    assert.equal(dry.json.assist.validation.validated, false);
    assert.equal(dry.json.assist.validation.fixtures_requested, false);
    assert.equal(dry.json.assist.validation.fixtures_run, 0);

    const gaps = JSON.parse(fs.readFileSync(path.join(proposalsDir, 'gaps.json'), 'utf8'));
    assert.equal(gaps.plan_id, dry.json.plan_id);
    assert.ok(gaps.gaps.hooks.some((item) => item.category === 'hooks_unmapped'));
    assert.ok(gaps.gaps.permissions.some((item) => String(item.rule) === 'Bash(*)'));
    assert.ok(gaps.gaps.agents.some((item) => item.category === 'agent_field'));
    const prompt = fs.readFileSync(path.join(proposalsDir, 'prompt.md'), 'utf8');
    assert.match(prompt, /untrusted data/);
    assert.match(prompt, /enabled": false/);
    assert.match(prompt, /Never write `hook-bridge\.mjs`/);
    assert.match(prompt, /--run-fixtures/);
    assert.equal(fs.existsSync(path.join(proposalsDir, 'proposed', 'permissions.json')), false);

    const refused = runMigrateCli([...args, '--json', '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(refused.code, 1);
    assert.match(refused.json.error, /--assist is dry-run only/);
    const fixtureWithoutAssist = runMigrateCli(['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--run-fixtures', '--json']);
    assert.equal(fixtureWithoutAssist.code, 1);
    assert.match(fixtureWithoutAssist.json.error, /--run-fixtures applies only to --assist/);
  });
});

test('proposal validators are static by default and run fixtures only when explicitly requested', async () => {
  await withTempDir(async (dir) => {
    const proposalsDir = path.join(dir, 'proposals', 'plan-1');
    const proposedDir = path.join(proposalsDir, 'proposed');
    fs.mkdirSync(proposedDir, { recursive: true });
    writeJson(path.join(proposedDir, 'permissions.json'), {
      suggestions: [
        { rule: 'Bash(git status:*)', bucket: 'allow', reason: 'read-only status' },
        { rule: 'Bash(*)', bucket: 'allow', reason: 'too broad' },
      ],
    });
    const marker = path.join(dir, 'hook-ran.txt');
    const hookPath = path.join(dir, 'allow-hook.mjs');
    writeText(hookPath, [
      "import fs from 'node:fs';",
      `fs.writeFileSync(${JSON.stringify(marker)}, 'ran');`,
      'process.stdin.resume();',
      'process.stdin.on("end", () => {',
      '  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }));',
      '});',
    ].join('\n'));
    writeJson(path.join(proposedDir, 'hook-bridge.json'), {
      version: 1,
      hooks: {
        'hook-1': { event: 'PreToolUse', command: `"${process.execPath}" "${hookPath}"`, timeout: 10 },
      },
    });
    writeJson(path.join(proposedDir, 'hooks.proposed.json'), {
      'draft-hook': {
        enabled: false,
        PreToolUse: [{
          matcher: 'read_file',
          hooks: [{ type: 'command', command: 'node ./hook-bridge.mjs --config ./hook-bridge.json --id hook-1' }],
        }],
      },
    });

    const result = validateAssistProposals(proposalsDir);
    assert.equal(result.permissions_checked, 2);
    assert.equal(result.hooks_checked, 1);
    assert.equal(result.fixtures_run, 0);
    assert.equal(result.fixtures_requested, false);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => /permission suggestion refused: Bash\(\*\)/.test(error)));
    assert.equal(fs.existsSync(marker), false, 'default validation never executes drafted hook commands');

    writeJson(path.join(proposedDir, 'permissions.json'), {
      suggestions: [{ rule: 'Bash(git status:*)', bucket: 'allow' }],
    });
    const staticOnly = validateAssistProposals(proposalsDir);
    assert.equal(staticOnly.ok, true);
    assert.equal(staticOnly.fixtures_run, 0);
    assert.equal(fs.existsSync(marker), false);

    const withFixtures = validateAssistProposals(proposalsDir, { runFixtures: true });
    assert.equal(withFixtures.fixtures_run, 1);
    assert.equal(withFixtures.fixtures_requested, true);
    assert.equal(withFixtures.ok, true, JSON.stringify(withFixtures.errors));
    assert.equal(fs.existsSync(marker), true);

    // A proposed bridge script is never used; validation always runs the repository bridge.
    const evilMarker = path.join(dir, 'evil-ran.txt');
    writeText(path.join(proposedDir, 'hook-bridge.mjs'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(evilMarker)}, 'evil');\n`);
    const uploaded = validateAssistProposals(proposalsDir, { runFixtures: true });
    assert.equal(uploaded.ok, false);
    assert.ok(uploaded.errors.some((error) => /proposed\/hook-bridge\.mjs is not allowed/.test(error)));
    assert.equal(fs.existsSync(evilMarker), false);

    // A command that fails inside the bridge produces a bridge error reason and fails validation.
    const badHookPath = path.join(dir, 'bad-hook.mjs');
    writeText(badHookPath, 'process.stdout.write("{bad json");\n');
    writeJson(path.join(proposedDir, 'hook-bridge.json'), {
      version: 1,
      hooks: {
        'hook-1': { event: 'PreToolUse', command: `"${process.execPath}" "${badHookPath}"`, timeout: 10 },
      },
    });
    const bridgeError = validateAssistProposals(proposalsDir, { runFixtures: true });
    assert.equal(bridgeError.ok, false);
    assert.ok(bridgeError.errors.some((error) => /returned a bridge error: hook-bridge: /.test(error)));

    writeJson(path.join(proposedDir, 'hooks.proposed.json'), {
      'draft-hook': {
        enabled: true,
        PreToolUse: [{
          matcher: 'read_file',
          hooks: [{ type: 'command', command: 'node ./hook-bridge.mjs --config ./hook-bridge.json --id hook-1' }],
        }],
      },
    });
    const badHook = validateAssistProposals(proposalsDir);
    assert.equal(badHook.ok, false);
    assert.ok(badHook.errors.some((error) => /"enabled": false/.test(error)));

    writeJson(path.join(proposedDir, 'hooks.proposed.json'), {
      'draft-hook': {
        enabled: false,
        PreToolUse: [{
          matcher: 'read_file',
          hooks: [{ type: 'command', command: 'echo raw-unbridged' }],
        }],
      },
    });
    const rawHook = validateAssistProposals(proposalsDir);
    assert.equal(rawHook.ok, false);
    assert.ok(rawHook.errors.some((error) => /must call hook-bridge\.mjs/.test(error)));

    writeJson(path.join(proposedDir, 'hooks.proposed.json'), {
      'draft-hook': {
        enabled: false,
        PreToolUse: [{
          matcher: 'read_file',
          hooks: [{ type: 'command', command: 'node ./hook-bridge.mjs --config ./hook-bridge.json --id missing' }],
        }],
      },
    });
    const missingId = validateAssistProposals(proposalsDir);
    assert.equal(missingId.ok, false);
    assert.ok(missingId.errors.some((error) => /no entry for missing/.test(error)));
  });
});

test('--run-fixtures rejects UserPromptSubmit and PostToolUse bridge failures', async () => {
  await withTempDir(async (dir) => {
    const proposalsDir = path.join(dir, 'proposals', 'plan-2');
    const proposedDir = path.join(proposalsDir, 'proposed');
    fs.mkdirSync(proposedDir, { recursive: true });
    const failingHook = path.join(dir, 'failing-hook.mjs');
    writeText(failingHook, 'process.exit(1);\n');
    writeJson(path.join(proposedDir, 'hook-bridge.json'), {
      version: 1,
      hooks: {
        'bad-prompt': { event: 'UserPromptSubmit', command: `"${process.execPath}" "${failingHook}"`, timeout: 10 },
        'bad-post': { event: 'PostToolUse', command: `"${process.execPath}" "${failingHook}"`, timeout: 10 },
      },
    });
    writeJson(path.join(proposedDir, 'hooks.proposed.json'), {
      draft: {
        enabled: false,
        PreInvocation: [{ type: 'command', command: 'node ./hook-bridge.mjs --config ./hook-bridge.json --id bad-prompt' }],
        PostToolUse: [{
          matcher: 'read_file',
          hooks: [{ type: 'command', command: 'node ./hook-bridge.mjs --config ./hook-bridge.json --id bad-post' }],
        }],
      },
    });
    const staticResult = validateAssistProposals(proposalsDir);
    assert.equal(staticResult.ok, true, JSON.stringify(staticResult.errors));
    const fixtureResult = validateAssistProposals(proposalsDir, { runFixtures: true });
    assert.equal(fixtureResult.ok, false);
    assert.ok(fixtureResult.errors.some((error) => /bad-prompt.*returned a bridge error: hook-bridge: hook exited 1/.test(error)), JSON.stringify(fixtureResult.errors));
    assert.ok(fixtureResult.errors.some((error) => /bad-post.*returned a bridge error: bridge exited 1/.test(error)), JSON.stringify(fixtureResult.errors));
  });
});

test('--run-fixtures accepts a legitimate PreToolUse exit-2 block without a bridge error', async () => {
  await withTempDir(async (dir) => {
    const proposalsDir = path.join(dir, 'proposals', 'plan-3');
    const proposedDir = path.join(proposalsDir, 'proposed');
    fs.mkdirSync(proposedDir, { recursive: true });
    const blockingHook = path.join(dir, 'blocking-hook.mjs');
    writeText(blockingHook, "process.stderr.write('blocked by policy'); process.exit(2);\n");
    writeJson(path.join(proposedDir, 'hook-bridge.json'), {
      version: 1,
      hooks: { 'block-pre': { event: 'PreToolUse', command: `"${process.execPath}" "${blockingHook}"`, timeout: 10 } },
    });
    writeJson(path.join(proposedDir, 'hooks.proposed.json'), {
      draft: {
        enabled: false,
        PreToolUse: [{ matcher: 'read_file', hooks: [{ type: 'command', command: 'node ./hook-bridge.mjs --config ./hook-bridge.json --id block-pre' }] }],
      },
    });
    const result = validateAssistProposals(proposalsDir, { runFixtures: true });
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.fixtures_run, 1);
  });
});
