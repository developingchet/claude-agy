#!/usr/bin/env node
// Standalone end-to-end verification of migrate, --sync, --apply-permissions,
// matcher gating, dynamic PreToolUse-guarded MCP allow refusals, plugin-prefixed
// MCP permission aliases, manifest integrity, and agent drop reporting inside a
// throwaway profile. Never touches live ~/.gemini or ~/.claude directories.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'migrate.mjs');
const BRIDGE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'hook-bridge.mjs');

function writeText(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function writeJson(filePath, obj) {
  writeText(filePath, `${JSON.stringify(obj, null, 2)}\n`);
}

function runMigrate(args) {
  const res = spawnSync(process.execPath, [MIGRATE_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, CLAUDE_AGY_TEST_ISOLATED: '1' },
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 30000,
  });
  let json = null;
  try {
    json = JSON.parse((res.stdout || '').trim());
  } catch {}
  return { code: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

function runBridge(configPath, id, payload, cwd) {
  const res = spawnSync(process.execPath, [BRIDGE_SCRIPT, '--config', configPath, '--id', id], {
    cwd,
    env: { ...process.env, CLAUDE_AGY_TEST_ISOLATED: '1' },
    input: JSON.stringify(payload),
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 15000,
  });
  return { code: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json: JSON.parse((res.stdout || '{}').trim()) };
}

export function runMigrateSyncE2e({ keepDir = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-e2e-'));
  const steps = [];

  try {
    const homeDir = path.join(root, 'home');
    const claudeDir = path.join(homeDir, '.claude');
    const geminiConfigDir = path.join(homeDir, '.gemini', 'config');
    const agySettingsPath = path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');
    const manifestPath = path.join(homeDir, '.gemini', '.claude-agy-migrate', 'manifest.json');
    const userPluginDir = path.join(geminiConfigDir, 'plugins', 'claude-user');
    const baseArgs = ['--home', homeDir, '--gemini-config', geminiConfigDir, '--gemini-settings', agySettingsPath, '--json'];

    const guardMarker = path.join(root, 'guard-fired.log');
    const guardScript = path.join(root, 'mcp-write-guard.mjs');
    writeText(guardScript, [
      "import fs from 'node:fs';",
      "let b = '';",
      "process.stdin.on('data', (d) => b += d);",
      "process.stdin.on('end', () => {",
      '  const p = JSON.parse(b);',
      `  fs.appendFileSync(${JSON.stringify(guardMarker)}, p.tool_name + '\\n');`,
      "  process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'ask', permissionDecisionReason: 'write guard check' } }));",
      '});',
    ].join('\n'));

    // Build fixture Claude profile.
    writeText(path.join(claudeDir, 'CLAUDE.md'), '# E2E User Instructions\n');
    writeText(path.join(claudeDir, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: Alpha skill\n---\nAlpha.\n');
    writeText(path.join(claudeDir, 'rules', 'style.md'), '# Style\nKeep code simple.\n');
    writeJson(path.join(homeDir, '.claude.json'), {
      mcpServers: {
        github: { type: 'http', url: 'https://mcp.example.com/github' },
      },
    });
    writeJson(path.join(claudeDir, 'settings.json'), {
      enabledPlugins: { 'sec@mkt': true },
      hooks: {
        PreToolUse: [
          {
            matcher: '^mcp__(?:plugin_)?(?:payments|billing|dns-admin).*$',
            hooks: [{ type: 'command', command: `"${process.execPath}" "${guardScript}"` }],
          },
        ],
      },
      permissions: {
        allow: [
          'mcp__billing__execute',
          'mcp__payments__charge',
          'mcp__dns-admin__execute',
          'mcp__github__list_issues',
        ],
        ask: ['Bash(git push:*)'],
        deny: ['Bash(rm -rf:*)'],
      },
    });

    const plugDir = path.join(claudeDir, 'plugins', 'cache', 'mkt', 'sec', '1.0.0');
    writeJson(path.join(plugDir, '.claude-plugin', 'plugin.json'), { name: 'sec' });
    writeText(path.join(plugDir, 'skills', 'scan', 'SKILL.md'), '---\nname: scan\ndescription: Scan skill\n---\nScan.\n');
    writeJson(path.join(plugDir, 'hooks', 'hooks.json'), {
      hooks: {
        PostToolUse: [
          {
            matcher: 'Write|Edit',
            hooks: [{ type: 'command', command: `"${process.execPath}" "\${CLAUDE_PLUGIN_ROOT}/hooks/post.mjs"` }],
          },
        ],
      },
    });
    writeText(path.join(plugDir, 'hooks', 'post.mjs'), 'process.stdout.write("{}");\n');
    writeText(path.join(plugDir, 'agents', 'reviewer.md'), [
      '---',
      'name: reviewer',
      'description: Reviews findings',
      'model: custom-model-v2',
      'omitClaudeMd: true',
      'tools: Read, TaskStop, AskUserQuestion, Workflow, Agent(plug:scan, plug:explore)',
      '---',
      'Review.',
    ].join('\n'));
    writeJson(path.join(claudeDir, 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: {
        'sec@mkt': [{ scope: 'user', installPath: plugDir }],
      },
    });

    // 1. Initial migrate dry-run + apply (default permissions: off).
    const dry1 = runMigrate(baseArgs);
    assert.equal(dry1.code, 0, dry1.stdout);
    const app1 = runMigrate([...baseArgs, '--apply', '--plan-id', dry1.json.plan_id]);
    assert.equal(app1.code, 0, app1.stdout);
    const manifest1 = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest1.integrity.algorithm, 'hmac-sha256');
    assert.equal(manifest1.created_files.some((r) => r.unverified === true), false);
    const userHooks = JSON.parse(fs.readFileSync(path.join(userPluginDir, 'hooks.proposed.json'), 'utf8'));
    assert.equal(userHooks['claude-user'].enabled, false);
    assert.equal(userHooks['claude-user'].PreToolUse[0].matcher, 'call_mcp_tool');
    const userBridge = JSON.parse(fs.readFileSync(path.join(userPluginDir, 'hook-bridge.json'), 'utf8'));
    assert.equal(userBridge.hooks['hook-1'].matcher, '^mcp__(?:plugin_)?(?:payments|billing|dns-admin).*$');
    const secBridge = JSON.parse(fs.readFileSync(path.join(geminiConfigDir, 'plugins', 'claude-sec-mkt', 'hook-bridge.json'), 'utf8'));
    assert.equal(/\$\{(?:CLAUDE_)?PLUGIN_ROOT\}/.test(secBridge.hooks['hook-1'].command), false);
    assert.ok(secBridge.hooks['hook-1'].plugin_root);
    assert.ok(app1.json.agent_decisions.some((d) => d.item === 'omitClaudeMd'));
    assert.ok(app1.json.agent_decisions.some((d) => d.item === 'Agent(plug:scan, plug:explore)'));
    assert.ok(app1.json.agent_decisions.some((d) => d.item === 'custom-model-v2' && d.decision === 'omit_model'));
    steps.push({ step: 'initial_apply', ok: true, plan_id: app1.json.plan_id, agent_decisions: app1.json.agent_decisions.length });

    // 2. --sync --check immediately after apply.
    const chk1 = runMigrate([...baseArgs, '--sync', '--check']);
    assert.equal(chk1.code, 0, chk1.stdout);
    assert.equal(chk1.json.in_sync, true);
    assert.equal(chk1.json.manifest_integrity, 'verified');
    assert.equal(chk1.json.unverified_records, 0);
    assert.deepEqual(chk1.json.planned_changes, []);
    assert.ok(chk1.json.known_gaps.agents.length > 0);
    steps.push({ step: 'sync_check_after_initial_apply', ok: true, in_sync: chk1.json.in_sync, known_agent_drops: chk1.json.known_gaps.agents.length });

    // 3. --sync --apply-permissions deny-ask dry-run + apply.
    const daDry = runMigrate([...baseArgs, '--sync', '--apply-permissions', 'deny-ask']);
    assert.equal(daDry.code, 0, daDry.stdout);
    const daApp = runMigrate([...baseArgs, '--sync', '--apply-permissions', 'deny-ask', '--apply', '--plan-id', daDry.json.plan_id]);
    assert.equal(daApp.code, 0, daApp.stdout);
    const manifest2 = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest2.migration_options.apply_permissions, 'deny-ask');
    assert.equal(manifest2.migration_options_mixed, false);
    const notes2 = fs.readFileSync(path.join(userPluginDir, 'MIGRATION_NOTES.md'), 'utf8');
    assert.match(notes2, /--apply-permissions deny-ask/);
    const agySettings2 = JSON.parse(fs.readFileSync(agySettingsPath, 'utf8'));
    assert.equal(agySettings2.permissions.allow, undefined);
    assert.ok(agySettings2.permissions.ask.includes('command(git push)'));
    assert.ok(agySettings2.permissions.deny.includes('command(rm -rf)'));
    steps.push({ step: 'sync_apply_deny_ask', ok: true, plan_id: daApp.json.plan_id, recorded_apply_permissions: manifest2.migration_options.apply_permissions });

    // 4. --sync --check without --apply-permissions stays in sync.
    const chk2 = runMigrate([...baseArgs, '--sync', '--check']);
    assert.equal(chk2.code, 0, chk2.stdout);
    assert.equal(chk2.json.in_sync, true);
    assert.deepEqual(chk2.json.planned_changes, []);
    assert.equal(chk2.json.unverified_records, 0);
    steps.push({ step: 'sync_check_after_deny_ask', ok: true, in_sync: chk2.json.in_sync });

    // 5. Modify Claude sources, verify drift (exit 2), then apply --sync --apply-permissions all.
    writeText(path.join(claudeDir, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: Alpha skill v2\n---\nAlpha v2.\n');
    writeText(path.join(claudeDir, 'commands', 'ship.md'), '---\ndescription: Ship release\n---\nShip it.\n');
    const claudeSettings = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
    claudeSettings.permissions.deny.push('Bash(reboot:*)');
    claudeSettings.permissions.allow.push('mcp__plugin_billing__execute');
    writeJson(path.join(claudeDir, 'settings.json'), claudeSettings);

    const chkDrift = runMigrate([...baseArgs, '--sync', '--check']);
    assert.equal(chkDrift.code, 2, chkDrift.stdout);
    assert.equal(chkDrift.json.in_sync, false);
    assert.ok(chkDrift.json.planned_changes.length >= 2);
    steps.push({ step: 'sync_check_detects_drift', ok: true, exit_code: chkDrift.code, planned_changes: chkDrift.json.planned_changes.length });

    const allDry = runMigrate([...baseArgs, '--sync', '--apply-permissions', 'all']);
    assert.equal(allDry.code, 0, allDry.stdout);
    const allApp = runMigrate([...baseArgs, '--sync', '--apply-permissions', 'all', '--apply', '--plan-id', allDry.json.plan_id]);
    assert.equal(allApp.code, 0, allApp.stdout);

    const agySettings3 = JSON.parse(fs.readFileSync(agySettingsPath, 'utf8'));
    assert.deepEqual(agySettings3.permissions.allow, [
      'mcp(github/list_issues)',
      'mcp(claude-user_github/list_issues)',
    ]);
    assert.ok(agySettings3.permissions.deny.some((r) => /reboot/.test(r)));
    const manifest3 = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest3.migration_options.apply_permissions, 'all');
    assert.equal(manifest3.migration_options_mixed, false);
    assert.match(fs.readFileSync(path.join(userPluginDir, 'MIGRATION_NOTES.md'), 'utf8'), /--apply-permissions all/);
    assert.match(fs.readFileSync(path.join(userPluginDir, 'skills', 'alpha', 'SKILL.md'), 'utf8'), /v2/);
    assert.equal(fs.existsSync(path.join(userPluginDir, 'skills', 'cmd-ship', 'SKILL.md')), true);
    steps.push({ step: 'sync_apply_all_after_claude_change', ok: true, plan_id: allApp.json.plan_id, agy_allow: agySettings3.permissions.allow });

    // 6. Final --sync --check reports in sync with zero unverified records.
    const chk3 = runMigrate([...baseArgs, '--sync', '--check']);
    assert.equal(chk3.code, 0, chk3.stdout);
    assert.equal(chk3.json.in_sync, true);
    assert.equal(chk3.json.manifest_integrity, 'verified');
    assert.equal(chk3.json.unverified_records, 0);
    steps.push({ step: 'sync_check_final', ok: true, in_sync: chk3.json.in_sync, unverified_records: chk3.json.unverified_records });

    // 7. Bridge matcher gating against the migrated claude-user/hook-bridge.json.
    const bridgeCfg = path.join(userPluginDir, 'hook-bridge.json');
    const nonMatch = runBridge(bridgeCfg, 'hook-1', {
      hookEventName: 'PreToolUse',
      conversationId: 'e2e',
      cwd: root,
      toolCall: { id: 'c1', name: 'call_mcp_tool', args: { ServerName: 'github', ToolName: 'list_issues' } },
    }, root);
    assert.equal(nonMatch.code, 0);
    assert.deepEqual(nonMatch.json, {});
    assert.equal(fs.existsSync(guardMarker), false);

    const nonMatchPrefixed = runBridge(bridgeCfg, 'hook-1', {
      hookEventName: 'PreToolUse',
      conversationId: 'e2e',
      cwd: root,
      toolCall: { id: 'c1b', name: 'call_mcp_tool', args: { ServerName: 'claude-user_github', ToolName: 'list_issues' } },
    }, root);
    assert.equal(nonMatchPrefixed.code, 0);
    assert.deepEqual(nonMatchPrefixed.json, {});
    assert.equal(fs.existsSync(guardMarker), false);

    const match = runBridge(bridgeCfg, 'hook-1', {
      hookEventName: 'PreToolUse',
      conversationId: 'e2e',
      cwd: root,
      toolCall: { id: 'c2', name: 'call_mcp_tool', args: { ServerName: 'billing', ToolName: 'execute', Arguments: { method: 'POST' } } },
    }, root);
    assert.equal(match.code, 0);
    assert.equal(match.json.decision, 'ask');

    const matchPrefixed = runBridge(bridgeCfg, 'hook-1', {
      hookEventName: 'PreToolUse',
      conversationId: 'e2e',
      cwd: root,
      toolCall: { id: 'c2b', name: 'call_mcp_tool', args: { ServerName: 'claude-user_billing', ToolName: 'execute', Arguments: { method: 'POST' } } },
    }, root);
    assert.equal(matchPrefixed.code, 0);
    assert.equal(matchPrefixed.json.decision, 'ask');
    assert.deepEqual(fs.readFileSync(guardMarker, 'utf8').trim().split(/\r?\n/), [
      'mcp__billing__execute',
      'mcp__billing__execute',
    ]);
    steps.push({ step: 'bridge_matcher_gating', ok: true, non_match: nonMatch.json, non_match_prefixed: nonMatchPrefixed.json, match: match.json, match_prefixed: matchPrefixed.json });

    return { ok: true, profile_dir: keepDir ? root : '(cleaned)', steps };
  } finally {
    if (!keepDir) {
      try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
  }
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    const invoked = fs.realpathSync(path.resolve(process.argv[1]));
    return process.platform === 'win32' ? self.toLowerCase() === invoked.toLowerCase() : self === invoked;
  } catch {
    return false;
  }
}

if (isMain()) {
  const result = runMigrateSyncE2e({ keepDir: process.argv.includes('--keep-dir') });
  console.log(JSON.stringify(result, null, 2));
}
