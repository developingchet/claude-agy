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

    const gaps = JSON.parse(fs.readFileSync(path.join(proposalsDir, 'gaps.json'), 'utf8'));
    assert.equal(gaps.plan_id, dry.json.plan_id);
    assert.ok(gaps.gaps.hooks.some((item) => item.category === 'hooks_unmapped'));
    assert.ok(gaps.gaps.permissions.some((item) => String(item.rule) === 'Bash(*)'));
    assert.ok(gaps.gaps.agents.some((item) => item.category === 'agent_field'));
    const prompt = fs.readFileSync(path.join(proposalsDir, 'prompt.md'), 'utf8');
    assert.match(prompt, /untrusted data/);
    assert.match(prompt, /enabled": false/);
    assert.equal(fs.existsSync(path.join(proposalsDir, 'proposed', 'permissions.json')), false);

    const refused = runMigrateCli([...args, '--json', '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(refused.code, 1);
    assert.match(refused.json.error, /--assist is dry-run only/);
  });
});

test('proposal validators check permissions, hook schema and bridged fixture runs', async () => {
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
    const hookPath = path.join(dir, 'allow-hook.mjs');
    writeText(hookPath, [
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
    assert.equal(result.fixtures_run, 1);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => /permission suggestion refused: Bash\(\*\)/.test(error)));

    writeJson(path.join(proposedDir, 'permissions.json'), {
      suggestions: [{ rule: 'Bash(git status:*)', bucket: 'allow' }],
    });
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
