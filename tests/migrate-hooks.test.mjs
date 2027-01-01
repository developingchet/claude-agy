// Hook proposals in AGY's hooks.json shape: named hook definitions, event
// shapes, matcher translation and separate review files for unmapped events.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { translateHookMatcher } from '../scripts/lib/migrate/hooks.mjs';
import { initGitRepo } from './helpers/agy-harness.mjs';
import {
  buildSyntheticFixture,
  dryRunAndApply,
  fixtureArgs,
  runMigrateCli,
  withTempDir,
  writeJson,
  writeText,
} from './helpers/migrate-fixtures.mjs';

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const messages = (list, category) => list.filter((item) => item.category === category).map((item) => item.message).join('\n');
const bridgeId = (bridge, event, command) => Object.entries(bridge.hooks)
  .find(([, entry]) => entry.event === event && entry.command === command)?.[0];
const bridgedCommand = (id) => `node ./hook-bridge.mjs --config ./hook-bridge.json --id ${id}`;

test('hook matchers translate to AGY tool names and warn about MCP and regex forms', () => {
  let warnings = [];
  assert.equal(translateHookMatcher('Bash|PowerShell', warnings, 't'), 'run_command');
  assert.equal(translateHookMatcher('Read', warnings, 't'), 'read_file');
  assert.equal(translateHookMatcher('Glob', warnings, 't'), 'find_by_name');
  assert.equal(translateHookMatcher('LS', warnings, 't'), 'list_dir');
  assert.equal(translateHookMatcher('WebFetch', warnings, 't'), 'read_url_content');
  assert.equal(translateHookMatcher('WebSearch', warnings, 't'), 'search_web');
  assert.equal(translateHookMatcher('Agent|Task', warnings, 't'), 'invoke_subagent');
  assert.equal(translateHookMatcher('Edit|MultiEdit', warnings, 't'), 'edit_file');
  assert.equal(translateHookMatcher('Grep', warnings, 't'), 'grep_search');
  assert.equal(translateHookMatcher('*', warnings, 't'), '*');
  assert.deepEqual(warnings, []);

  warnings = [];
  assert.equal(translateHookMatcher('mcp__github__get_issue', warnings, 't'), 'call_mcp_tool');
  assert.equal(translateHookMatcher('mcp__github', warnings, 't'), 'call_mcp_tool');
  assert.ok(warnings.some((w) => w.category === 'hooks_matcher_mcp'));

  warnings = [];
  assert.equal(translateHookMatcher('mcp__.*', warnings, 't'), 'call_mcp_tool');
  assert.ok(warnings.some((w) => w.category === 'hooks_matcher_mcp'));

  warnings = [];
  assert.equal(translateHookMatcher('^mcp__(?:plugin_)?(?:payments|billing|dns-admin).*$', warnings, 't'), 'call_mcp_tool');
  assert.equal(translateHookMatcher('mcp__msf__.*', warnings, 't'), 'call_mcp_tool');
  assert.equal(
    translateHookMatcher('^(?:mcp__zap__zap_start_spider|WebFetch|mcp__socket-mcp__.*|WebSearch)$', warnings, 't'),
    '^(?:call_mcp_tool|read_url_content|search_web)$'
  );
  assert.equal(
    translateHookMatcher('^(?:Bash|PowerShell|Write|Edit|MultiEdit|mcp__zap__zap_start_active_scan)$|^mcp__sec__.*$|^mcp__rea__.*$', warnings, 't'),
    '^(?:run_command|write_file|edit_file|call_mcp_tool)$'
  );
  assert.ok(warnings.some((w) => w.category === 'hooks_matcher_mcp'));

  warnings = [];
  assert.equal(translateHookMatcher('Read|NotebookEdit', warnings, 't'), 'read_file|notebook_edit');
  assert.equal(warnings.some((w) => w.category === 'hooks_matcher_unknown'), false);

  warnings = [];
  assert.equal(translateHookMatcher('NotebookEdit', warnings, 't'), 'notebook_edit');
  assert.equal(warnings.some((w) => w.category === 'hooks_matcher_unknown'), false);

  // An unknown tool name stays as written, so the translated matcher cannot
  // collapse to an empty regex that matches every tool.
  warnings = [];
  assert.equal(translateHookMatcher('Read|Monitor', warnings, 't'), 'read_file|Monitor');
  assert.ok(warnings.some((w) => w.category === 'hooks_matcher_unknown' && /Monitor/.test(w.message)));

  warnings = [];
  assert.equal(translateHookMatcher('Monitor', warnings, 't'), 'Monitor');
  assert.ok(warnings.some((w) => w.category === 'hooks_matcher_unknown'));

  warnings = [];
  assert.equal(translateHookMatcher('^Read$|Block.*', warnings, 't'), '^read_file$|Block.*');
  assert.ok(warnings.some((w) => w.category === 'hooks_matcher_regex'));
});

test('user hooks are proposed in AGY hook shape with unmapped events in their own file', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const settingsPath = path.join(fx.claudeDir, 'settings.json');
    const settings = readJson(settingsPath);
    settings.hooks = {
      SessionStart: [{ hooks: [{ type: 'command', command: 'echo start' }] }],
      PreToolUse: [
        { matcher: 'Read|Glob', hooks: [{ type: 'command', command: 'echo gate' }] },
        { matcher: 'mcp__github__list_issues', hooks: [{ type: 'command', command: 'echo mcp' }] },
      ],
      PostToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'echo post' }] }],
      Stop: [{ hooks: [{ type: 'command', command: 'echo stop' }] }],
      UserPromptSubmit: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'echo prompt' }] }],
      Notification: [{ hooks: [{ type: 'command', command: 'echo notify' }] }],
    };
    writeJson(settingsPath, settings);
    const localSettingsPath = path.join(fx.claudeDir, 'settings.local.json');
    writeJson(localSettingsPath, { enabledPlugins: { 'disabled-plug@mkt-a': false } });

    const { dry } = dryRunAndApply(fixtureArgs(fx));
    const userPlugin = path.join(fx.geminiConfigDir, 'plugins', 'claude-user');
    assert.equal(fs.existsSync(path.join(userPlugin, 'hooks.json')), false);

    const mapped = readJson(path.join(userPlugin, 'hooks.proposed.json'));
    const hookDef = mapped['claude-user'];
    assert.equal(typeof mapped._warning, 'string');
    assert.equal(hookDef.enabled, false);
    const userBridge = readJson(path.join(userPlugin, 'hook-bridge.json'));
    assert.equal(userBridge.version, 1);
    assert.equal(userBridge.server_prefix_map['claude-user_'], '');
    assert.equal(userBridge.server_prefix_map['claude-helper-mkt-a_'], 'plugin_helper_');
    assert.equal(fs.existsSync(path.join(userPlugin, 'hook-bridge.mjs')), true);
    const gateId = bridgeId(userBridge, 'PreToolUse', 'echo gate');
    assert.ok(gateId);
    assert.deepEqual(hookDef.PreToolUse[0], {
      matcher: 'read_file|find_by_name',
      hooks: [{ type: 'command', command: bridgedCommand(gateId) }],
    });
    assert.equal(hookDef.PreToolUse[1].matcher, 'call_mcp_tool');
    const mcpHookId = bridgeId(userBridge, 'PreToolUse', 'echo mcp');
    assert.ok(mcpHookId);
    assert.equal(userBridge.hooks[mcpHookId].matcher, 'mcp__github__list_issues');
    assert.equal(userBridge.hooks[gateId].matcher, 'Read|Glob');
    assert.equal(bridgeId(userBridge, 'SessionStart', 'echo start') !== undefined, true);
    assert.equal(bridgeId(userBridge, 'PostToolUse', 'echo post') !== undefined, true);
    assert.equal(bridgeId(userBridge, 'UserPromptSubmit', 'echo prompt') !== undefined, true);
    assert.equal(hookDef.PostToolUse[0].matcher, 'write_file');
    assert.match(hookDef.SessionStart[0].command, /hook-bridge\.mjs/);
    assert.match(hookDef.Stop[0].command, /hook-bridge\.mjs/);
    assert.match(hookDef.PreInvocation[0].command, /hook-bridge\.mjs/);
    assert.equal('Notification' in hookDef, false);
    assert.equal('UserPromptSubmit' in hookDef, false);

    const unmapped = readJson(path.join(userPlugin, 'hooks.unmapped.proposed.json'));
    assert.equal(typeof unmapped._warning, 'string');
    assert.equal(unmapped['claude-user'].enabled, false);
    assert.equal(unmapped['claude-user'].Notification.length, 1);
    assert.equal(unmapped['claude-user'].Notification[0].hooks[0].command, 'echo notify');

    assert.match(messages(dry.compatibility_warnings, 'hooks'), /NEVER auto-enabled/);
    assert.match(messages(dry.compatibility_warnings, 'hooks_unmapped'), /Notification/);
    assert.match(messages(dry.compatibility_warnings, 'hooks_matcher_dropped'), /UserPromptSubmit/);
    assert.match(messages(dry.compatibility_warnings, 'hooks_matcher_mcp'), /mcp__github__list_issues/);
  });
});

test('plugin hooks use the plugin name as the hook id, and unmapped plugin events get a review file', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    writeJson(path.join(fx.plugMktA, 'hooks', 'hooks.json'), {
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo check' }] }],
        Notification: [{ hooks: [{ type: 'command', command: 'echo plugin-notify' }] }],
      },
    });
    dryRunAndApply(fixtureArgs(fx));
    const pluginDir = path.join(fx.geminiConfigDir, 'plugins', 'claude-helper-mkt-a');
    const mapped = readJson(path.join(pluginDir, 'hooks.proposed.json'));
    assert.equal(mapped['claude-helper-mkt-a'].enabled, false);
    assert.equal(mapped['claude-helper-mkt-a'].PreToolUse[0].matcher, 'run_command');
    const pluginBridge = readJson(path.join(pluginDir, 'hook-bridge.json'));
    assert.ok(bridgeId(pluginBridge, 'PreToolUse', 'echo check'));
    assert.match(mapped['claude-helper-mkt-a'].PreToolUse[0].hooks[0].command, /hook-bridge\.mjs/);
    assert.equal('Notification' in mapped['claude-helper-mkt-a'], false);
    const unmapped = readJson(path.join(pluginDir, 'hooks.unmapped.proposed.json'));
    assert.equal(unmapped['claude-helper-mkt-a'].Notification.length, 1);
  });
});

test('repository settings hooks go to claude-project, and gitignored local settings hooks stay behind', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(path.join(root, 'shared'));
    writeJson(path.join(fx.repoNormal, '.claude', 'settings.json'), {
      hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'echo repo' }] }] },
    });
    writeJson(path.join(fx.repoNormal, '.claude', 'settings.local.json'), {
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo local' }] }] },
    });
    dryRunAndApply(fixtureArgs(fx, '--include-repos'));
    const projectDir = path.join(fx.repoNormal, '.agents', 'plugins', 'claude-project');
    const repoHooks = readJson(path.join(projectDir, 'hooks.proposed.json'));
    const repoBridge = readJson(path.join(projectDir, 'hook-bridge.json'));
    assert.equal(repoHooks['claude-project'].enabled, false);
    assert.equal(repoHooks['claude-project'].PreToolUse[0].matcher, 'edit_file');
    assert.match(repoHooks['claude-project'].Stop[0].command, /hook-bridge\.mjs/);
    assert.ok(bridgeId(repoBridge, 'PreToolUse', 'echo repo'));
    assert.ok(bridgeId(repoBridge, 'Stop', 'echo local'));
    assert.equal(fs.existsSync(path.join(projectDir, 'hooks.json')), false);

    const ignored = buildSyntheticFixture(path.join(root, 'ignored'));
    fs.rmSync(path.join(ignored.repoNormal, '.git'), { recursive: true });
    initGitRepo(ignored.repoNormal, {});
    writeText(path.join(ignored.repoNormal, '.gitignore'), '.claude/settings.local.json\n');
    writeJson(path.join(ignored.repoNormal, '.claude', 'settings.json'), {
      hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'echo repo' }] }] },
    });
    writeJson(path.join(ignored.repoNormal, '.claude', 'settings.local.json'), {
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo private-local' }] }] },
    });
    const { dry } = dryRunAndApply(fixtureArgs(ignored, '--include-repos'));
    const ignoredProjectDir = path.join(ignored.repoNormal, '.agents', 'plugins', 'claude-project');
    const ignoredHooks = readJson(path.join(ignoredProjectDir, 'hooks.proposed.json'));
    const ignoredBridge = readJson(path.join(ignoredProjectDir, 'hook-bridge.json'));
    assert.equal(ignoredHooks['claude-project'].PreToolUse[0].matcher, 'edit_file');
    assert.equal('Stop' in ignoredHooks['claude-project'], false);
    assert.ok(bridgeId(ignoredBridge, 'PreToolUse', 'echo repo'));
    assert.equal(bridgeId(ignoredBridge, 'Stop', 'echo private-local'), undefined);
    assert.match(messages(dry.you_check, 'project_hooks_local'), /settings\.local\.json/);
  });
});

test('plugin hooks expand PLUGIN_ROOT tokens explicitly and store plugin_root and matcher', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    writeJson(path.join(fx.plugMktA, 'hooks', 'hooks.json'), {
      hooks: {
        PreToolUse: [
          {
            matcher: '^mcp__(?:plugin_)?(?:payments|billing|dns-admin).*$',
            hooks: [{ type: 'command', command: 'bash "${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh"' }],
          },
        ],
      },
    });
    dryRunAndApply(fixtureArgs(fx));
    const pluginDir = path.join(fx.geminiConfigDir, 'plugins', 'claude-helper-mkt-a');
    const mapped = readJson(path.join(pluginDir, 'hooks.proposed.json'));
    const pluginBridge = readJson(path.join(pluginDir, 'hook-bridge.json'));
    assert.equal(mapped['claude-helper-mkt-a'].enabled, false);
    assert.equal(mapped['claude-helper-mkt-a'].PreToolUse[0].matcher, 'call_mcp_tool');
    const entry = pluginBridge.hooks['hook-1'];
    assert.equal(entry.matcher, '^mcp__(?:plugin_)?(?:payments|billing|dns-admin).*$');
    assert.equal(/\$\{(?:CLAUDE_)?PLUGIN_ROOT\}/.test(entry.command), false, entry.command);
    assert.ok(entry.plugin_root && entry.command.includes(entry.plugin_root));
  });
});

test('--only plugins stages only plugin-scoped hook bridge files', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    writeJson(path.join(fx.repoNormal, '.claude', 'settings.json'), {
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo repo-hook' }] }] },
    });
    const res = runMigrateCli([
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--include-repos',
      '--only', 'plugins',
      '--json',
    ]);
    assert.equal(res.code, 0, res.stdout);
    const targets = res.json.planned_changes.map((change) => String(change.target).replace(/\\/g, '/'));
    assert.ok(targets.some((target) => target.includes('claude-user/hook-bridge.mjs')), JSON.stringify(targets));
    assert.equal(targets.some((target) => target.includes('claude-helper-mkt-a/hook-bridge.mjs')), false, JSON.stringify(targets));
    assert.ok(targets.some((target) => target.includes('claude-helper-mkt-a/hook-bridge.json')));
    assert.equal(targets.some((target) => target.includes('claude-user/hook-bridge.json')), false, JSON.stringify(targets));
    assert.equal(targets.some((target) => target.includes('claude-project/hook-bridge')), false, JSON.stringify(targets));
  });
});

test('command+args hooks move args into hook-bridge.json, expand PLUGIN_ROOT, and strip non-AGY fields', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    writeJson(path.join(fx.plugMktA, 'hooks', 'hooks.json'), {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [{
              type: 'command',
              command: process.execPath,
              args: ['--require', '${CLAUDE_PLUGIN_ROOT}/pre.js', '${PLUGIN_ROOT}/guard.js'],
              async: true,
              onFailure: 'block',
              statusMessage: 'checking command',
              timeout: 15,
            }],
          },
        ],
      },
    });
    dryRunAndApply(fixtureArgs(fx));
    const pluginDir = path.join(fx.geminiConfigDir, 'plugins', 'claude-helper-mkt-a');
    const mapped = readJson(path.join(pluginDir, 'hooks.proposed.json'));
    const pluginBridge = readJson(path.join(pluginDir, 'hook-bridge.json'));
    const handler = mapped['claude-helper-mkt-a'].PreToolUse[0].hooks[0];
    assert.equal('args' in handler, false);
    assert.equal('async' in handler, false);
    assert.equal('onFailure' in handler, false);
    assert.equal('statusMessage' in handler, false);
    assert.equal(handler.timeout, 15);
    const entry = pluginBridge.hooks['hook-1'];
    assert.equal(entry.command, process.execPath);
    assert.equal(Array.isArray(entry.args), true);
    assert.equal(entry.args.length, 3);
    assert.equal(entry.args.some((a) => /\$\{(?:CLAUDE_)?PLUGIN_ROOT\}/.test(a)), false);
    assert.ok(entry.args[1].endsWith('/pre.js'));
    assert.ok(entry.args[2].endsWith('/guard.js'));
  });
});
