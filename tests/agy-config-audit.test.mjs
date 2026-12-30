// Tests for userConfig.preset expansion, floor preservation, and doctor config_audit.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { auditPluginConfigConflicts, loadPluginUserConfig } from '../scripts/lib/plugin-config.mjs';
import { withTempDir } from './helpers/agy-harness.mjs';

test('userConfig.preset expands defaults, ignores project layer, and preserves floors', async () => {
  await withTempDir(async (dir) => {
    const home = path.join(dir, 'home');
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });

    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({
      pluginConfigs: { agy: { options: { preset: 'client-enforced' } } },
    }));
    const clientCfg = loadPluginUserConfig({
      cwd: repo,
      homeDir: home,
      env: { CLAUDE_AGY_TEST_ISOLATED: '1', CLAUDE_AGY_HOME: home },
    });
    assert.equal(clientCfg.resolved.preset, 'client-enforced');
    assert.equal(clientCfg.resolved.default_transport, 'acp');
    assert.equal(clientCfg.resolved.enforcement, 'client');
    assert.equal(clientCfg.resolved.sync_claude_permissions, 'off');

    // Env cannot lower client enforcement back to agy even via standard preset.
    const envDowngrade = loadPluginUserConfig({
      cwd: repo,
      homeDir: home,
      env: {
        CLAUDE_AGY_TEST_ISOLATED: '1',
        CLAUDE_AGY_HOME: home,
        CLAUDE_PLUGIN_OPTION_PRESET: 'standard',
        CLAUDE_PLUGIN_OPTION_ENFORCEMENT: 'agy',
      },
    });
    assert.equal(envDowngrade.resolved.enforcement, 'client');
    assert.ok(envDowngrade.warnings.some((w) => /cannot be lowered/.test(w)));

    // Project settings cannot set preset.
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({}));
    fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify({
      pluginConfigs: { agy: { options: { preset: 'contained' } } },
    }));
    const projCfg = loadPluginUserConfig({
      cwd: repo,
      homeDir: home,
      env: { CLAUDE_AGY_TEST_ISOLATED: '1', CLAUDE_AGY_HOME: home },
    });
    assert.equal(projCfg.resolved.preset, 'standard');
    assert.equal(projCfg.resolved.containment, 'off');
    assert.ok(projCfg.warnings.some((w) => /Ignored plugin config "preset"/.test(w)));

    // Contained preset enables auto containment and default_redact.
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({
      pluginConfigs: { agy: { options: { preset: 'contained' } } },
    }));
    const containedCfg = loadPluginUserConfig({
      cwd: repo,
      homeDir: home,
      env: { CLAUDE_AGY_TEST_ISOLATED: '1', CLAUDE_AGY_HOME: home },
    });
    assert.equal(containedCfg.resolved.containment, 'auto');
    assert.equal(containedCfg.resolved.default_redact, true);
  });
});

test('auditPluginConfigConflicts reports incompatible transports, budgets, and unavailable containment', () => {
  const acpSync = auditPluginConfigConflicts(
    {
      preset: 'standard', default_model: '', default_effort: '', default_transport: 'acp',
      timeout: '', stall_timeout: '900', digest_warn_chars: '12000', default_redact: false,
      default_journal: true, default_agent: '', sync_claude_permissions: 'deny-ask',
      enforcement: 'agy', auto_route: 'settings', containment: 'auto',
      permission_answer_timeout: '120', max_tokens: '1000', max_cost: '', min_quota: '',
    },
    { max_tokens: 1000, max_cost: null },
    { platform: 'win32', containment: { bwrap: { available: false, reason: 'no bwrap' }, seatbelt: { available: false, reason: 'no seatbelt' } } },
  );
  assert.equal(acpSync.ok, false);
  const codes = acpSync.issues.map((i) => i.code);
  assert.ok(codes.includes('acp_with_sync_permissions'));
  assert.ok(codes.includes('acp_with_usage_budget'));
  assert.ok(codes.includes('acp_with_auto_route_settings'));
  assert.ok(codes.includes('containment_unavailable'));
});
