import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  SELF_DELEGATION_DENYLIST,
  buildMigrationPlan,
  encodeClaudeProjectPath,
  parseCliArgs,
  translateClaudePermissionRule,
} from '../scripts/migrate.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');
const MIGRATE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'migrate.mjs');

function makeTempDir(prefix = 'claude-agy-migrate-test-') {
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

function writeText(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function writeJson(filePath, obj) {
  writeText(filePath, `${JSON.stringify(obj, null, 2)}\n`);
}

function walkFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  const walk = (cur) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

function runMigrateCli(args, extraEnv = null) {
  const res = spawnSync(process.execPath, [MIGRATE_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 20000,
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

/**
 * Builds a realistic synthetic Claude Code + Antigravity home layout in temp dirs.
 */
function buildSyntheticFixture(root) {
  const homeDir = path.join(root, 'home');
  const claudeDir = path.join(homeDir, '.claude');
  const geminiConfigDir = path.join(root, 'gemini', 'config');
  const repoNormal = path.join(root, 'repos', 'app-one');
  const repoCircular = path.join(root, 'repos', 'app-circular');

  // Create fake git roots (.git dir is sufficient for migrate.mjs discovery)
  fs.mkdirSync(path.join(repoNormal, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repoCircular, '.git'), { recursive: true });

  // Pre-existing AGY skills.json with a foreign entry that must be preserved
  writeJson(path.join(geminiConfigDir, 'skills.json'), {
    entries: [{ path: '/foreign/custom/skills', exclude: [] }],
  });

  // Pre-existing AGY mcp_config.json with a server name that must NEVER be overwritten
  writeJson(path.join(geminiConfigDir, 'mcp_config.json'), {
    mcpServers: {
      'existing-agy-srv': { command: 'agy-native-tool', args: ['--keep-me'] },
    },
  });

  // 1. Standalone skills (~/.claude/skills/)
  writeText(
    path.join(claudeDir, 'skills', 'good-skill', 'SKILL.md'),
    [
      '---',
      'name: good-skill',
      'description: A helpful standalone skill.',
      'allowed-tools: Read',
      'model: claude-opus-4-6',
      'disable-model-invocation: true',
      'context: fork',
      '---',
      '',
      '# Good Skill',
    ].join('\n'),
  );
  // Denied self-delegation skill
  writeText(
    path.join(claudeDir, 'skills', 'claude-agy', 'SKILL.md'),
    '---\nname: claude-agy\ndescription: self\n---\n',
  );

  // 2. User global CLAUDE.md with UTF-8 BOM and > 24 KB size
  const largeUserMemory = `\uFEFF# User Memory\n${'Rule line for testing 24KB warning.\n'.repeat(800)}`;
  assert.ok(Buffer.byteLength(largeUserMemory, 'utf8') > 24000);
  writeText(path.join(claudeDir, 'CLAUDE.md'), largeUserMemory);

  // 3. Project CLAUDE.md + .claude/CLAUDE.md + pre-existing AGENTS.md
  writeText(path.join(repoNormal, 'AGENTS.md'), '# Pre-existing Foreign Agent Guidance\nKeep this line.\n');
  writeText(path.join(repoNormal, 'CLAUDE.md'), '# App One Root Claude Instructions\n');
  writeText(path.join(repoNormal, '.claude', 'CLAUDE.md'), '# App One Nested Claude Instructions\n');

  // Circular repo whose CLAUDE.md already references @AGENTS.md
  writeText(path.join(repoCircular, 'CLAUDE.md'), 'See @AGENTS.md for full instructions.\n');

  // 4. ~/.claude.json with projects + MCP servers (stdio, Streamable HTTP, legacy SSE, ${CLAUDE_*}, secret env, collision with existing AGY)
  writeJson(path.join(homeDir, '.claude.json'), {
    mcpServers: {
      'existing-agy-srv': { command: 'should-not-overwrite' },
      'stdio-srv': {
        command: 'node',
        args: ['mcp.js'],
        env: { GITHUB_TOKEN: 'ghp_supersecretvalue12345', LOG_LEVEL: 'info' },
      },
      'http-srv': {
        type: 'http',
        url: 'https://mcp.example.com/v1',
        headers: { Authorization: 'Bearer tok-xyz' },
      },
      'legacy-sse': {
        type: 'sse',
        url: 'https://legacy.example.com/sse',
      },
      'claude-var-srv': {
        command: 'node',
        args: ['${CLAUDE_CONFIG_DIR}/run.js'],
      },
    },
    projects: {
      [repoNormal]: { hasTrustDialogAccepted: true },
      [repoCircular]: { hasTrustDialogAccepted: true },
    },
  });

  // 5. Installed plugins (installed_plugins.json)
  const pluginCache = path.join(claudeDir, 'plugins', 'cache');
  const plugMktA = path.join(pluginCache, 'mkt-a', 'helper', '1.0.0');
  const plugMktB = path.join(pluginCache, 'mkt-b', 'helper', '2.0.0');
  const plugDisabled = path.join(pluginCache, 'mkt-a', 'disabled-plug', '1.0.0');
  const plugSelfA = path.join(pluginCache, 'mkt-a', 'claude-agy', '1.0.0');
  const plugSelfB = path.join(pluginCache, 'mkt-a', 'agy-staff', '1.0.0');

  // helper@mkt-a: skill + command + plugin .mcp.json (${CLAUDE_PLUGIN_ROOT}) + plugin hooks
  writeJson(path.join(plugMktA, '.claude-plugin', 'plugin.json'), { name: 'helper' });
  writeText(path.join(plugMktA, 'skills', 'lint', 'SKILL.md'), '---\nname: lint\ndescription: Lint helper A\n---\n');
  writeText(path.join(plugMktA, 'commands', 'check.md'), '---\ndescription: Run check\n---\nCheck $ARGUMENTS now.\n');
  writeJson(path.join(plugMktA, '.mcp.json'), {
    mcpServers: {
      'helper-a-mcp': { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server.js'] },
    },
  });
  writeText(path.join(plugMktA, 'server.js'), 'console.log("helper-a server");\n');
  writeJson(path.join(plugMktA, 'hooks', 'hooks.json'), {
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo check' }] }],
    },
  });

  // helper@mkt-b: same plugin name in different marketplace -> must be isolated!
  writeJson(path.join(plugMktB, '.claude-plugin', 'plugin.json'), { name: 'helper' });
  writeText(path.join(plugMktB, 'skills', 'format', 'SKILL.md'), '---\nname: format\ndescription: Format helper B\n---\n');

  // disabled-plug@mkt-a
  writeJson(path.join(plugDisabled, '.claude-plugin', 'plugin.json'), { name: 'disabled-plug' });
  writeText(path.join(plugDisabled, 'skills', 'never', 'SKILL.md'), '---\nname: never\ndescription: Disabled\n---\n');

  // Self-delegation plugins (claude-agy and agy-staff)
  writeJson(path.join(plugSelfA, '.claude-plugin', 'plugin.json'), { name: 'claude-agy' });
  writeText(path.join(plugSelfA, 'skills', 'x', 'SKILL.md'), '---\nname: x\ndescription: self\n---\n');
  writeJson(path.join(plugSelfB, '.claude-plugin', 'plugin.json'), { name: 'agy-staff' });
  writeText(path.join(plugSelfB, 'skills', 'y', 'SKILL.md'), '---\nname: y\ndescription: self\n---\n');

  writeJson(path.join(claudeDir, 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'helper@mkt-a': [{ scope: 'user', installPath: plugMktA }],
      'helper@mkt-b': [{ scope: 'user', installPath: plugMktB }],
      'disabled-plug@mkt-a': [{ scope: 'user', installPath: plugDisabled }],
      'claude-agy@mkt-a': [{ scope: 'user', installPath: plugSelfA }],
      'agy-staff@mkt-a': [{ scope: 'user', installPath: plugSelfB }],
    },
  });

  // 6 & 7. Merged settings.json + settings.local.json (enabledPlugins, hooks, permissions allow/deny, Claude-only settings)
  writeJson(path.join(claudeDir, 'settings.json'), {
    model: 'claude-sonnet-4-6',
    effortLevel: 'high',
    env: { SECRET_CLAUDE_ENV: 'do-not-expose-value' },
    enabledPlugins: {
      'helper@mkt-a': true,
      'helper@mkt-b': true,
      'disabled-plug@mkt-a': true, // overridden to false in settings.local.json
    },
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre' }] }],
      Notification: [{ hooks: [{ type: 'command', command: 'echo notify' }] }],
    },
    permissions: {
      allow: ['Bash(git status:*)', 'Read(src/**)'],
      deny: ['Bash(rm -rf:*)'],
    },
  });

  writeJson(path.join(claudeDir, 'settings.local.json'), {
    enabledPlugins: {
      'disabled-plug@mkt-a': false,
    },
    hooks: {
      UserPromptSubmit: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'echo submit' }] }],
    },
    permissions: {
      allow: ['Write(docs/**)'],
      deny: ['Read(.env)'],
    },
  });

  // 8. Strictly untouched stays_behind assets (credentials, session .jsonl, private memory, custom agents)
  writeText(path.join(claudeDir, '.credentials.json'), '{"oauth":"NEVER_READ_THIS_TOKEN"}\n');
  writeText(path.join(claudeDir, 'projects', 'app-one', 'session-1.jsonl'), '{"msg":"s1"}\n');
  writeText(path.join(claudeDir, 'projects', 'app-one', 'session-2.jsonl'), '{"msg":"s2"}\n');
  writeText(path.join(claudeDir, 'projects', 'app-one', 'memory', 'MEMORY.md'), 'Private memory secret.\n');
  writeText(path.join(claudeDir, 'agents', 'reviewer.md'), '---\nname: reviewer\ndisallowedTools: Bash\n---\n');

  return {
    homeDir,
    claudeDir,
    geminiConfigDir,
    geminiRoot: path.dirname(geminiConfigDir),
    repoNormal,
    repoCircular,
    plugMktA,
  };
}

// ---------------------------------------------------------------------------
// 1. Dry-run default writes ZERO files & emits deterministic 8-hex plan_id
// ---------------------------------------------------------------------------
test('migrate 1: dry-run default writes zero files and emits deterministic 8-hex plan_id', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const beforeGeminiFiles = walkFiles(fx.geminiRoot);
    const beforeAgentsMd = fs.readFileSync(path.join(fx.repoNormal, 'AGENTS.md'), 'utf8');

    const baseArgs = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--include-repos'];
    const r1 = runMigrateCli(baseArgs);
    const r2 = runMigrateCli(baseArgs);

    assert.equal(r1.code, 0, `Dry-run 1 failed: ${r1.stdout} ${r1.stderr}`);
    assert.equal(r2.code, 0, `Dry-run 2 failed: ${r2.stdout} ${r2.stderr}`);
    assert.equal(r1.json?.ok, true);
    assert.equal(r1.json?.mode, 'dry-run');
    assert.match(r1.json?.plan_id ?? '', /^[0-9a-f]{8}$/);
    assert.equal(r1.json?.plan_id, r2.json?.plan_id, 'Dry-run plan_id must be deterministic across identical runs');
    assert.ok((r1.json?.planned_changes?.length ?? 0) > 0);

    // Zero filesystem mutations during dry-run
    assert.deepEqual(walkFiles(fx.geminiRoot), beforeGeminiFiles);
    assert.equal(fs.readFileSync(path.join(fx.repoNormal, 'AGENTS.md'), 'utf8'), beforeAgentsMd);
    assert.equal(fs.existsSync(path.join(fx.repoCircular, 'AGENTS.md')), false);
  });
});

// ---------------------------------------------------------------------------
// 2. --apply without --plan-id or with wrong --plan-id exits 1 & writes nothing
// ---------------------------------------------------------------------------
test('migrate 2: --apply without --plan-id or with wrong --plan-id exits 1 without writing anything', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const beforeGeminiFiles = walkFiles(fx.geminiRoot);
    const baseArgs = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--include-repos'];

    const noId = runMigrateCli([...baseArgs, '--apply']);
    assert.equal(noId.code, 1);
    assert.equal(noId.json?.ok, false);
    assert.match(noId.json?.error ?? '', /plan-id/i);
    assert.deepEqual(walkFiles(fx.geminiRoot), beforeGeminiFiles);

    const wrongId = runMigrateCli([...baseArgs, '--apply', '--plan-id', 'deadbeef']);
    assert.equal(wrongId.code, 1);
    assert.equal(wrongId.json?.ok, false);
    assert.match(wrongId.json?.error ?? '', /mismatch/i);
    assert.deepEqual(walkFiles(fx.geminiRoot), beforeGeminiFiles);
  });
});

// ---------------------------------------------------------------------------
// 3. Full --apply --plan-id --include-repos, re-run backups, and surgical --uninstall
// ---------------------------------------------------------------------------
test('migrate 3: full --apply, asset transformations, isolated backups on re-run, and surgical --uninstall', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const baseArgs = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--include-repos'];

    // Dry-run to obtain plan_id
    const dry = runMigrateCli(baseArgs);
    assert.equal(dry.code, 0);
    const planId = dry.json.plan_id;

    // Apply with valid plan_id
    const applied = runMigrateCli([...baseArgs, '--apply', '--plan-id', planId]);
    assert.equal(applied.code, 0, `Apply failed: ${applied.stdout} ${applied.stderr}`);
    assert.equal(applied.json?.ok, true);
    assert.equal(applied.json?.mode, 'apply');
    assert.equal(applied.json?.plan_id, planId);

    // --- 3a. Default mode copies skills into documented AGY directories (skills.json is opt-in) ---
    const skillsJson = JSON.parse(fs.readFileSync(path.join(fx.geminiConfigDir, 'skills.json'), 'utf8'));
    assert.deepEqual(
      skillsJson.entries,
      [{ path: '/foreign/custom/skills', exclude: [] }],
      'Default mode must leave the foreign skills.json entry alone and register nothing else',
    );
    const userPlugin = path.join(fx.geminiConfigDir, 'plugins', 'claude-user');
    assert.equal(
      fs.existsSync(path.join(userPlugin, 'skills', 'good-skill', 'SKILL.md')),
      true,
      'Standalone ~/.claude/skills must be copied into claude-user/skills/',
    );
    assert.equal(
      fs.existsSync(path.join(userPlugin, 'skills', 'claude-agy', 'SKILL.md')),
      false,
      'Self-delegation standalone skill must not be copied',
    );
    assert.ok(
      (applied.json?.compatibility_warnings ?? []).some((w) => w.category === 'skill_frontmatter' && /allowed-tools/.test(w.message)),
      'Expected Claude-only frontmatter warning for standalone skill',
    );
    assert.ok(
      (applied.json?.skipped_denied ?? []).some((s) => s.category === 'standalone_skill' && s.name === 'claude-agy'),
      'Expected self-delegation standalone skill to be in skipped_denied',
    );

    // --- 3b. User ~/.claude/CLAUDE.md -> claude-user rule + 24 KB warning (BOM safe) ---
    const userRulePath = path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'rules', 'claude-user-memory.md');
    assert.equal(fs.existsSync(userRulePath), true);
    const userRule = fs.readFileSync(userRulePath, 'utf8');
    assert.match(userRule, /trigger:\s*always_on/);
    assert.match(userRule, /@\[Claude Code user memory\]\(~\/\.claude\/CLAUDE\.md\)/);
    assert.ok(
      (applied.json?.compatibility_warnings ?? []).some((w) => w.category === 'claude_md_size' && /24000-byte/.test(w.message)),
      'Expected >24 KB CLAUDE.md size warning',
    );

    // --- 3c. Project CLAUDE.md & .claude/CLAUDE.md -> AGENTS.md (zero symlinks) + circular guard ---
    const agentsMdPath = path.join(fx.repoNormal, 'AGENTS.md');
    assert.equal(fs.lstatSync(agentsMdPath).isSymbolicLink(), false, 'AGENTS.md must never be a symlink');
    const agentsMd = fs.readFileSync(agentsMdPath, 'utf8');
    assert.ok(agentsMd.includes('Keep this line.'), 'Pre-existing foreign AGENTS.md content must be preserved');
    assert.ok(agentsMd.includes('@[CLAUDE.md](CLAUDE.md)'));
    assert.ok(agentsMd.includes('@[.claude/CLAUDE.md](.claude/CLAUDE.md)'));
    assert.equal(fs.existsSync(path.join(fx.repoCircular, 'AGENTS.md')), false, 'Circular @AGENTS.md repo must be skipped');
    assert.ok(
      (applied.json?.compatibility_warnings ?? []).some((w) => w.category === 'circular_include'),
      'Expected circular_include warning',
    );

    // --- 3d. MCP: stdio + Streamable HTTP -> serverUrl; reject sse & ${CLAUDE_*}; secret warning; preserve existing AGY ---
    const userMcp = JSON.parse(
      fs.readFileSync(path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'mcp_config.json'), 'utf8'),
    );
    assert.deepEqual(Object.keys(userMcp.mcpServers).sort(), ['http-srv', 'stdio-srv']);
    if (process.platform === 'win32') {
      const wrapped = userMcp.mcpServers['stdio-srv'];
      assert.equal(wrapped.command, process.execPath);
      assert.ok(wrapped.args[0].endsWith('mcp-hidden.mjs'));
      assert.equal(wrapped.args[1], 'node');
      assert.equal(wrapped.args[2], 'mcp.js');
      assert.ok(fs.existsSync(path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'mcp-hidden.mjs')));
    } else {
      assert.equal(userMcp.mcpServers['stdio-srv'].command, 'node');
    }
    assert.equal(userMcp.mcpServers['http-srv'].serverUrl, 'https://mcp.example.com/v1');
    assert.equal(userMcp.mcpServers['legacy-sse'], undefined);
    assert.equal(userMcp.mcpServers['claude-var-srv'], undefined);
    assert.equal(userMcp.mcpServers['existing-agy-srv'], undefined);
    // Existing ~/.gemini/config/mcp_config.json must remain untouched
    const agyMcp = JSON.parse(fs.readFileSync(path.join(fx.geminiConfigDir, 'mcp_config.json'), 'utf8'));
    assert.deepEqual(agyMcp.mcpServers['existing-agy-srv'], { command: 'agy-native-tool', args: ['--keep-me'] });
    // Warnings & you_check (never print secret value!)
    assert.ok((applied.json?.compatibility_warnings ?? []).some((w) => /legacy SSE/i.test(w.message)));
    assert.ok((applied.json?.compatibility_warnings ?? []).some((w) => /\$\{CLAUDE_CONFIG_DIR\}/.test(w.message)));
    assert.ok((applied.json?.you_check ?? []).some((y) => y.category === 'mcp_secrets' && /GITHUB_TOKEN/.test(y.message)));
    assert.equal(applied.stdout.includes('ghp_supersecretvalue12345'), false, 'Secret env value must NEVER be printed');
    assert.equal(applied.stdout.includes('NEVER_READ_THIS_TOKEN'), false, 'Credentials file must NEVER be read');

    // --- 3e. Plugins (default): skills copied into plugins/claude-<slug>/skills/, adapters for commands/MCP/hooks ---
    const pluginsDir = path.join(fx.geminiConfigDir, 'plugins');
    const pluginDirs = fs.readdirSync(pluginsDir).sort();
    assert.deepEqual(pluginDirs, ['claude-helper-mkt-a', 'claude-helper-mkt-b', 'claude-user']);

    assert.equal(
      fs.existsSync(path.join(pluginsDir, 'claude-helper-mkt-a', 'skills', 'lint', 'SKILL.md')),
      true,
      'Plugin skills must be copied under plugins/claude-helper-mkt-a/skills/',
    );
    assert.equal(
      fs.existsSync(path.join(pluginsDir, 'claude-helper-mkt-a', 'skills', 'check', 'SKILL.md')),
      true,
      'Plugin commands still emit converted SKILL.md adapter in plugins/claude-helper-mkt-a/',
    );
    assert.equal(
      fs.existsSync(path.join(pluginsDir, 'claude-helper-mkt-b', 'skills', 'format', 'SKILL.md')),
      true,
      'A skills-only plugin must have its skills copied into plugins/claude-helper-mkt-b/',
    );

    // Plugin MCP rewrites ${CLAUDE_PLUGIN_ROOT} -> ${PLUGIN_ROOT}
    const plugAMcp = JSON.parse(
      fs.readFileSync(path.join(pluginsDir, 'claude-helper-mkt-a', 'mcp_config.json'), 'utf8'),
    );
    assert.deepEqual(plugAMcp.mcpServers['helper-a-mcp'].args, ['${PLUGIN_ROOT}/server.js']);
    assert.equal(
      fs.existsSync(path.join(pluginsDir, 'claude-helper-mkt-a', 'server.js')),
      true,
      'The bundled entry point referenced by ${PLUGIN_ROOT} must be copied',
    );

    // Plugin hooks strictly disabled (hooks.proposed.json, never active hooks.json)
    const plugAHooksProposed = path.join(pluginsDir, 'claude-helper-mkt-a', 'hooks.proposed.json');
    assert.equal(fs.existsSync(plugAHooksProposed), true);
    assert.equal(fs.existsSync(path.join(pluginsDir, 'claude-helper-mkt-a', 'hooks.json')), false);
    const plugAHooks = JSON.parse(fs.readFileSync(plugAHooksProposed, 'utf8'));
    assert.equal(plugAHooks.enabled, false);
    assert.equal(plugAHooks.hooks.PreToolUse[0].enabled, false);
    assert.equal(plugAHooks.hooks.PreToolUse[0].matcher, 'run_command');

    assert.ok((applied.json?.stays_behind ?? []).some((s) => s.category === 'disabled_plugin' && s.name === 'disabled-plug@mkt-a'));
    assert.ok((applied.json?.skipped_denied ?? []).some((s) => s.category === 'claude_plugin' && s.name === 'claude-agy@mkt-a'));
    assert.ok((applied.json?.skipped_denied ?? []).some((s) => s.category === 'claude_plugin' && s.name === 'agy-staff@mkt-a'));

    // --- 3f. Merged user settings hooks (disabled) + permissions allow & deny -> MIGRATION_NOTES.md ---
    const userHooksPath = path.join(pluginsDir, 'claude-user', 'hooks.proposed.json');
    assert.equal(fs.existsSync(userHooksPath), true);
    assert.equal(fs.existsSync(path.join(pluginsDir, 'claude-user', 'hooks.json')), false);
    const userHooks = JSON.parse(fs.readFileSync(userHooksPath, 'utf8'));
    assert.equal(userHooks.enabled, false);
    assert.equal(userHooks.hooks.PreToolUse[0].matcher, 'run_command');
    assert.equal(userHooks.hooks.PreInvocation[0].matcher, 'edit_file');
    assert.ok(userHooks.unmapped_hooks?.Notification?.length === 1);

    const notesPath = path.join(pluginsDir, 'claude-user', 'MIGRATION_NOTES.md');
    assert.equal(fs.existsSync(notesPath), true);
    const notesText = fs.readFileSync(notesPath, 'utf8');
    assert.match(notesText, /agy v1\.5\.8\+/i);
    assert.ok(notesText.includes('Bash(git status:*)'));
    assert.ok(notesText.includes('Write(docs/**)'));
    assert.ok(notesText.includes('Bash(rm -rf:*)'));
    assert.ok(notesText.includes('Read(.env)'));

    // --- 3g. stays_behind counts sessions & detects credentials/private memory/agents without copying memory into repo ---
    const stays = applied.json?.stays_behind ?? [];
    assert.equal(stays.find((s) => s.category === 'session_histories')?.count, 2);
    assert.equal(stays.find((s) => s.category === 'credentials')?.count, 1);
    assert.equal(stays.find((s) => s.category === 'private_auto_memory')?.count, 1);
    assert.equal(stays.find((s) => s.category === 'custom_agents')?.count, 1);
    assert.deepEqual(stays.find((s) => s.category === 'claude_settings')?.keys, ['effortLevel', 'env', 'model']);
    assert.equal(
      fs.existsSync(path.join(fx.repoNormal, '.agents', 'rules')),
      false,
      'Private auto-memory must never be copied into <repo>/.agents/rules/',
    );

    // --- 3h. Re-run creates backups STRICTLY OUTSIDE plugins/ (zero .bak-* inside plugins/) ---
    const settingsPath = path.join(fx.claudeDir, 'settings.json');
    const updatedSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    updatedSettings.permissions.allow.push('Grep(TODO)');
    writeJson(settingsPath, updatedSettings);

    const dry2 = runMigrateCli(baseArgs);
    assert.equal(dry2.code, 0);
    assert.notEqual(dry2.json.plan_id, planId);
    const apply2 = runMigrateCli([...baseArgs, '--apply', '--plan-id', dry2.json.plan_id]);
    assert.equal(apply2.code, 0);
    assert.ok(apply2.json?.backup_dir, 'Re-run updating existing files must create a backup snapshot');

    const backupDirPosix = path.resolve(apply2.json.backup_dir).replace(/\\/g, '/').toLowerCase();
    const pluginsDirPosix = path.resolve(pluginsDir).replace(/\\/g, '/').toLowerCase();
    assert.equal(
      backupDirPosix.startsWith(`${pluginsDirPosix}/`) || backupDirPosix === pluginsDirPosix,
      false,
      `Backup dir (${apply2.json.backup_dir}) must live strictly OUTSIDE plugins/`,
    );
    const allPluginFiles = walkFiles(pluginsDir);
    assert.equal(
      allPluginFiles.some((f) => /\.bak/i.test(path.basename(f))),
      false,
      'Zero .bak-* files may exist inside plugins/',
    );

    // --- 3i. Surgical --uninstall --apply removes migrator-owned entries while preserving foreign entries & user edits ---
    // Simulate a user editing MIGRATION_NOTES.md after migration
    fs.appendFileSync(notesPath, '\n<!-- user manual review note -->\n', 'utf8');

    const uninstallDry = runMigrateCli(['--uninstall', '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir]);
    assert.equal(uninstallDry.code, 0);
    assert.equal(uninstallDry.json?.mode, 'uninstall-dry-run');
    assert.equal(uninstallDry.json?.skipped_modified_files?.length, 1);

    // Wrong plan-id must fail
    const badUninstall = runMigrateCli([
      '--uninstall', '--apply', '--plan-id', '00000000',
      '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir,
    ]);
    assert.equal(badUninstall.code, 1);

    const uninstallApply = runMigrateCli([
      '--uninstall', '--apply', '--plan-id', uninstallDry.json.plan_id,
      '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir,
    ]);
    assert.equal(uninstallApply.code, 0, `Uninstall failed: ${uninstallApply.stdout}`);
    assert.equal(uninstallApply.json?.ok, true);

    // Foreign skills.json entry preserved, migrator entry removed
    const postSkills = JSON.parse(fs.readFileSync(path.join(fx.geminiConfigDir, 'skills.json'), 'utf8'));
    assert.deepEqual(postSkills.entries, [{ path: '/foreign/custom/skills', exclude: [] }]);

    // Foreign AGENTS.md lines preserved, migrator lines removed
    const postAgents = fs.readFileSync(agentsMdPath, 'utf8');
    assert.ok(postAgents.includes('Keep this line.'));
    assert.equal(postAgents.includes('@[CLAUDE.md](CLAUDE.md)'), false);
    assert.equal(postAgents.includes('@[.claude/CLAUDE.md](.claude/CLAUDE.md)'), false);

    // User-edited MIGRATION_NOTES.md preserved; unmodified plugin files & dirs removed
    assert.equal(fs.existsSync(notesPath), true, 'User-edited file must be preserved during uninstall');
    assert.match(fs.readFileSync(notesPath, 'utf8'), /user manual review note/);
    assert.equal(fs.existsSync(userRulePath), false, 'Unmodified migrator file must be removed');
    assert.equal(fs.existsSync(path.join(pluginsDir, 'claude-helper-mkt-a')), false, 'Empty plugin dir must be removed');
    assert.equal(fs.existsSync(path.join(pluginsDir, 'claude-helper-mkt-b')), false, 'Empty plugin dir must be removed');
  });
});

// ---------------------------------------------------------------------------
// 4. External/escaping symlinks inside Claude plugins are skipped safely
// ---------------------------------------------------------------------------
test('migrate 4: external/escaping symlinks inside Claude plugins are skipped with plugin_symlink warning', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const outsideSecret = path.join(root, 'outside-plugin-secret.md');
    writeText(outsideSecret, 'TOP SECRET OUTSIDE PLUGIN');

    const linkPath = path.join(fx.plugMktA, 'skills', 'lint', 'escape.md');
    let createdRealSymlink = false;
    try {
      fs.symlinkSync(outsideSecret, linkPath);
      createdRealSymlink = true;
    } catch {}

    let plan;
    if (createdRealSymlink) {
      plan = buildMigrationPlan({
        home: fx.homeDir,
        geminiConfig: fx.geminiConfigDir,
      });
    } else {
      // Fallback when Windows sandbox forbids creating symlinks with EPERM
      writeText(linkPath, 'placeholder');
      const origLstat = fs.lstatSync;
      const origRealNative = fs.realpathSync.native;
      try {
        fs.lstatSync = (p, ...rest) => {
          const st = origLstat.call(fs, p, ...rest);
          if (path.resolve(String(p)).toLowerCase() === path.resolve(linkPath).toLowerCase()) {
            return { ...st, isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false };
          }
          return st;
        };
        fs.realpathSync.native = (p, ...rest) => {
          if (path.resolve(String(p)).toLowerCase() === path.resolve(linkPath).toLowerCase()) {
            return outsideSecret;
          }
          return origRealNative.call(fs.realpathSync, p, ...rest);
        };
        plan = buildMigrationPlan({
          home: fx.homeDir,
          geminiConfig: fx.geminiConfigDir,
        });
      } finally {
        fs.lstatSync = origLstat;
        fs.realpathSync.native = origRealNative;
      }
    }

    assert.ok(
      plan.compatibility_warnings.some(
        (w) => w.category === 'plugin_symlink' && /external\/escaping symlink/i.test(w.message),
      ),
      `Expected external symlink warning, got: ${JSON.stringify(plan.compatibility_warnings)}`,
    );
    assert.equal(
      plan.operations.copied_plugin_files.some((f) => path.basename(f.target) === 'escape.md'),
      false,
      'External symlink must never be staged for copy into AGY plugin dir',
    );
  });
});

// ---------------------------------------------------------------------------
// 5. Top-level <plugin>/skills symlink pointing outside installPath is skipped
// ---------------------------------------------------------------------------
test('migrate 5: top-level <plugin>/skills symlink pointing outside plugin.installPath is skipped with plugin_symlink warning', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const outsideSkillsDir = path.join(root, 'outside-skills-dir');
    writeText(path.join(outsideSkillsDir, 'stolen', 'SKILL.md'), '---\nname: stolen\ndescription: outside\n---\nSECRET\n');

    const pluginSkillsDir = path.join(fx.plugMktA, 'skills');
    fs.rmSync(pluginSkillsDir, { recursive: true, force: true });

    let createdRealSymlink = false;
    try {
      fs.symlinkSync(outsideSkillsDir, pluginSkillsDir, process.platform === 'win32' ? 'junction' : 'dir');
      createdRealSymlink = true;
    } catch {}

    let plan;
    if (createdRealSymlink) {
      plan = buildMigrationPlan({
        home: fx.homeDir,
        geminiConfig: fx.geminiConfigDir,
      });
    } else {
      fs.mkdirSync(pluginSkillsDir, { recursive: true });
      const origRealNative = fs.realpathSync.native;
      try {
        fs.realpathSync.native = (p, ...rest) => {
          if (path.resolve(String(p)).toLowerCase() === path.resolve(pluginSkillsDir).toLowerCase()) {
            return outsideSkillsDir;
          }
          return origRealNative.call(fs.realpathSync, p, ...rest);
        };
        plan = buildMigrationPlan({
          home: fx.homeDir,
          geminiConfig: fx.geminiConfigDir,
        });
      } finally {
        fs.realpathSync.native = origRealNative;
      }
    }

    assert.ok(
      plan.compatibility_warnings.some(
        (w) => w.category === 'plugin_symlink' && /skills/i.test(w.message),
      ),
      `Expected plugin_symlink warning for top-level skills symlink, got: ${JSON.stringify(plan.compatibility_warnings)}`,
    );
    assert.equal(
      plan.operations.copied_plugin_files.some((f) => f.source.includes('outside-skills-dir') || f.target.includes('stolen')),
      false,
      'Files from external top-level skills symlink must never be staged',
    );
  });
});

// ---------------------------------------------------------------------------
// 6. Invalid JSON during --uninstall preserves manifest.json & skipped entry
// ---------------------------------------------------------------------------
test('migrate 6: invalid JSON in skills.json during --uninstall preserves manifest.json and skipped modified_json_entries', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);

    const dry = runMigrateCli(['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--experimental-json-registry']);
    assert.equal(dry.code, 0);
    const apply = runMigrateCli([
      '--apply', '--plan-id', dry.json.plan_id,
      '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--experimental-json-registry',
    ]);
    assert.equal(apply.code, 0);

    // Corrupt skills.json before uninstall
    const skillsJsonPath = path.join(fx.geminiConfigDir, 'skills.json');
    writeText(skillsJsonPath, '{corrupted json');

    const unDry = runMigrateCli(['--uninstall', '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir]);
    assert.equal(unDry.code, 0);
    assert.equal(unDry.json?.skipped_json_files?.length, 1);
    assert.ok(
      (unDry.json?.compatibility_warnings ?? []).some((w) => w.category === 'uninstall_json'),
      `Expected uninstall_json warning, got: ${JSON.stringify(unDry.json?.compatibility_warnings)}`,
    );

    const unApply = runMigrateCli([
      '--uninstall', '--apply', '--plan-id', unDry.json.plan_id,
      '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir,
    ]);
    assert.equal(unApply.code, 0, `Uninstall apply failed: ${unApply.stdout}`);

    // manifest.json must be preserved with the skipped skills.json entries intact
    const manifestPath = unApply.json.manifest_path;
    assert.equal(fs.existsSync(manifestPath), true, 'manifest.json must be preserved when JSON rollback is skipped');
    const savedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.ok(savedManifest.modified_json_entries.length >= 1);
    for (const entry of savedManifest.modified_json_entries) {
      assert.equal(
        path.resolve(entry.file).toLowerCase(),
        path.resolve(skillsJsonPath).toLowerCase(),
      );
    }
  });
});

// ---------------------------------------------------------------------------
// 7. Default copies skills; --experimental-json-registry emits live pointers
// ---------------------------------------------------------------------------
test('migrate 7: default copies skills into AGY directories while --experimental-json-registry registers live pointers', async () => {
  await withTempDir(async (root) => {
    // Default: no skills.json entries, skills materialized under plugins/
    const fxDefault = buildSyntheticFixture(path.join(root, 'default'));
    const defaultArgs = ['--home', fxDefault.homeDir, '--gemini-config', fxDefault.geminiConfigDir];
    const dryDefault = runMigrateCli(defaultArgs);
    assert.equal(dryDefault.code, 0, `Dry-run default failed: ${dryDefault.stdout}`);
    const applyDefault = runMigrateCli([...defaultArgs, '--apply', '--plan-id', dryDefault.json.plan_id]);
    assert.equal(applyDefault.code, 0, `Apply default failed: ${applyDefault.stdout}`);

    const defaultPlugins = path.join(fxDefault.geminiConfigDir, 'plugins');
    assert.equal(
      fs.existsSync(path.join(defaultPlugins, 'claude-helper-mkt-a', 'skills', 'lint', 'SKILL.md')),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(defaultPlugins, 'claude-helper-mkt-b', 'skills', 'format', 'SKILL.md')),
      true,
    );
    const defaultSkillsJson = JSON.parse(fs.readFileSync(path.join(fxDefault.geminiConfigDir, 'skills.json'), 'utf8'));
    assert.deepEqual(defaultSkillsJson.entries, [{ path: '/foreign/custom/skills', exclude: [] }]);

    // Opt-in registry: POSIX-slash live pointers, zero skill copies
    const fxRegistry = buildSyntheticFixture(path.join(root, 'registry'));
    const registryArgs = [
      '--home', fxRegistry.homeDir,
      '--gemini-config', fxRegistry.geminiConfigDir,
      '--experimental-json-registry',
    ];
    const dryRegistry = runMigrateCli(registryArgs);
    assert.equal(dryRegistry.code, 0, `Dry-run registry failed: ${dryRegistry.stdout}`);
    const applyRegistry = runMigrateCli([...registryArgs, '--apply', '--plan-id', dryRegistry.json.plan_id]);
    assert.equal(applyRegistry.code, 0, `Apply registry failed: ${applyRegistry.stdout}`);

    const registrySkillsJson = JSON.parse(
      fs.readFileSync(path.join(fxRegistry.geminiConfigDir, 'skills.json'), 'utf8'),
    );
    assert.equal(registrySkillsJson.entries.length, 4);
    assert.equal(registrySkillsJson.entries[0].path, '/foreign/custom/skills');
    const claudeEntry = registrySkillsJson.entries.find((e) => e.path.endsWith('/.claude/skills'));
    assert.ok(claudeEntry, 'Expected standalone ~/.claude/skills live pointer in skills.json');
    assert.equal(claudeEntry.path.includes('\\'), false, 'skills.json path must use POSIX forward slashes');
    for (const denied of SELF_DELEGATION_DENYLIST) {
      assert.ok(claudeEntry.exclude.includes(denied), `skills.json exclude must contain "${denied}"`);
    }
    assert.ok(
      registrySkillsJson.entries.some((e) => !e.path.includes('\\') && e.path.endsWith('/mkt-a/helper/1.0.0/skills')),
    );
    assert.ok(
      registrySkillsJson.entries.some((e) => !e.path.includes('\\') && e.path.endsWith('/mkt-b/helper/2.0.0/skills')),
    );
    const registryPlugins = path.join(fxRegistry.geminiConfigDir, 'plugins');
    assert.equal(
      fs.existsSync(path.join(registryPlugins, 'claude-helper-mkt-a', 'skills', 'lint', 'SKILL.md')),
      false,
      'Registry mode must not copy plugin skills',
    );
    assert.equal(
      fs.existsSync(path.join(registryPlugins, 'claude-helper-mkt-b')),
      false,
      'Skills-only plugin must not create a plugin directory in registry mode',
    );
  });
});

// ---------------------------------------------------------------------------
// 8. Standalone commands & rules (user + repo, paths: -> trigger: glob)
// ---------------------------------------------------------------------------
test('migrate 8: standalone commands and rules (user + repo, paths: -> trigger: glob) migrate cleanly', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);

    // User standalone commands (~/.claude/commands/**/*.md)
    writeText(
      path.join(fx.claudeDir, 'commands', 'review.md'),
      '---\ndescription: Code review helper\nallowed-tools: Read\n---\nReview $ARGUMENTS carefully.\n',
    );
    writeText(
      path.join(fx.claudeDir, 'commands', 'ops', 'deploy.md'),
      '---\ndescription: Deploy helper\n---\nDeploy target $1.\n',
    );
    // Denied command name
    writeText(
      path.join(fx.claudeDir, 'commands', 'delegate.md'),
      '---\ndescription: Self delegation\n---\nLoop.\n',
    );

    // Repo commands (<repo>/.claude/commands/**/*.md)
    writeText(
      path.join(fx.repoNormal, '.claude', 'commands', 'release.md'),
      '---\ndescription: Release workflow\n---\nRun release $ARGUMENTS.\n',
    );

    // User rules (~/.claude/rules/**/*.md): scoped (paths:) and unscoped
    writeText(
      path.join(fx.claudeDir, 'rules', 'ts-style.md'),
      '---\npaths:\n  - "src/**/*.ts"\n  - "tests/**/*.ts"\n---\nUse strict TypeScript.\n',
    );
    writeText(
      path.join(fx.claudeDir, 'rules', 'always.md'),
      '# Always-on global rule\nBe concise.\n',
    );

    // Repo rules (<repo>/.claude/rules/**/*.md): scoped and unscoped
    writeText(
      path.join(fx.repoNormal, '.claude', 'rules', 'sql.md'),
      '---\npaths: ["db/**/*.sql"]\n---\nAlways parameterize queries.\n',
    );
    writeText(
      path.join(fx.repoNormal, '.claude', 'rules', 'repo-general.md'),
      '# Repo general rule\nRun tests before push.\n',
    );

    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--include-repos'];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, `Dry-run failed: ${dry.stdout}`);
    const apply = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(apply.code, 0, `Apply failed: ${apply.stdout}`);

    const userPlugin = path.join(fx.geminiConfigDir, 'plugins', 'claude-user');
    // User commands -> claude-user/skills/cmd-*/SKILL.md
    const reviewSkill = fs.readFileSync(path.join(userPlugin, 'skills', 'cmd-review', 'SKILL.md'), 'utf8');
    assert.match(reviewSkill, /name:\s*cmd-review/);
    assert.match(reviewSkill, /\$ARGUMENTS/);
    assert.equal(fs.existsSync(path.join(userPlugin, 'skills', 'cmd-ops-deploy', 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(userPlugin, 'skills', 'cmd-delegate', 'SKILL.md')), false);
    assert.ok(
      (apply.json?.skipped_denied ?? []).some((s) => s.category === 'standalone_command' && s.name === 'delegate'),
    );

    // Repo command -> <repo>/.agents/plugins/claude-project/skills/cmd-release/SKILL.md
    const repoPlugin = path.join(fx.repoNormal, '.agents', 'plugins', 'claude-project');
    assert.equal(fs.existsSync(path.join(repoPlugin, 'skills', 'cmd-release', 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(repoPlugin, 'plugin.json')), true);

    // User rules -> live @[...] references with trigger: glob + globs: for scoped and trigger: always_on for unscoped
    const tsRule = fs.readFileSync(path.join(userPlugin, 'rules', 'claude-rule-ts-style.md'), 'utf8');
    assert.match(tsRule, /trigger:\s*glob/);
    assert.match(tsRule, /globs:\s*"src\/\*\*\/\*\.ts,\s*tests\/\*\*\/\*\.ts"/);
    assert.match(tsRule, /@\[Claude rule ts-style\.md\]\(~\/\.claude\/rules\/ts-style\.md\)/);

    const alwaysRule = fs.readFileSync(path.join(userPlugin, 'rules', 'claude-rule-always.md'), 'utf8');
    assert.match(alwaysRule, /trigger:\s*always_on/);
    assert.match(alwaysRule, /@\[Claude rule always\.md\]\(~\/\.claude\/rules\/always\.md\)/);

    // Repo rules -> scoped in claude-project/rules/, unscoped appended to AGENTS.md
    const sqlRule = fs.readFileSync(path.join(repoPlugin, 'rules', 'claude-rule-sql.md'), 'utf8');
    assert.match(sqlRule, /trigger:\s*glob/);
    assert.match(sqlRule, /globs:\s*"db\/\*\*\/\*\.sql"/);
    assert.match(sqlRule, /@\[\.claude\/rules\/sql\.md\]\(\.claude\/rules\/sql\.md\)/);

    const agentsMd = fs.readFileSync(path.join(fx.repoNormal, 'AGENTS.md'), 'utf8');
    assert.ok(agentsMd.includes('@[.claude/rules/repo-general.md](.claude/rules/repo-general.md)'));
  });
});

// ---------------------------------------------------------------------------
// 9. --include-agents with --agents-mode convert AND --agents-mode link (+ surgical --uninstall)
// ---------------------------------------------------------------------------
test('migrate 9: --include-agents supports convert mode and link mode (agents.json live pointer + surgical uninstall)', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);

    // Enrich ~/.claude/agents/reviewer.md + add repo agent
    writeText(
      path.join(fx.claudeDir, 'agents', 'reviewer.md'),
      [
        '---',
        'name: reviewer',
        'description: Security reviewer',
        'model: opus',
        'tools: [Read, Grep, UnknownTool]',
        'disallowedTools: Bash',
        'permissionMode: plan',
        'hooks: {}',
        '---',
        '',
        'Review code for vulnerabilities.',
      ].join('\n'),
    );
    writeText(
      path.join(fx.repoNormal, '.claude', 'agents', 'db-auditor.md'),
      '---\nname: db-auditor\ndescription: DB auditor\nmodel: haiku\ntools: [Read, Bash]\n---\nAudit SQL.\n',
    );

    // --- 9a. --agents-mode convert ---
    const convertArgs = [
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--include-repos',
      '--include-agents',
      '--agents-mode', 'convert',
    ];
    const dryConv = runMigrateCli(convertArgs);
    assert.equal(dryConv.code, 0, `Dry convert failed: ${dryConv.stdout}`);
    assert.equal(dryConv.json?.agents_mode, 'convert');
    const applyConv = runMigrateCli([...convertArgs, '--apply', '--plan-id', dryConv.json.plan_id]);
    assert.equal(applyConv.code, 0, `Apply convert failed: ${applyConv.stdout}`);

    const userAgentPath = path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'agents', 'reviewer.md');
    assert.equal(fs.existsSync(userAgentPath), true);
    const userAgentText = fs.readFileSync(userAgentPath, 'utf8');
    assert.match(userAgentText, /subagent:\s*true/);
    assert.match(userAgentText, /model:\s*pro/);
    assert.match(userAgentText, /- read_file/);
    assert.match(userAgentText, /- grep_search/);
    assert.ok(
      (applyConv.json?.compatibility_warnings ?? []).some((w) => w.category === 'agent_field' && /disallowedTools/.test(w.message)),
    );
    assert.ok(
      (applyConv.json?.compatibility_warnings ?? []).some((w) => w.category === 'agent_tool' && /UnknownTool/.test(w.message)),
    );

    const repoAgentPath = path.join(fx.repoNormal, '.agents', 'plugins', 'claude-project', 'agents', 'db-auditor.md');
    assert.equal(fs.existsSync(repoAgentPath), true);
    assert.match(fs.readFileSync(repoAgentPath, 'utf8'), /model:\s*flash/);

    // Uninstall convert run cleanly before testing link mode
    const unConvDry = runMigrateCli(['--uninstall', '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir]);
    assert.equal(unConvDry.code, 0);
    const unConvApply = runMigrateCli([
      '--uninstall', '--apply', '--plan-id', unConvDry.json.plan_id,
      '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir,
    ]);
    assert.equal(unConvApply.code, 0);
    assert.equal(fs.existsSync(userAgentPath), false);

    // --- 9b. --agents-mode link (live pointer in agents.json + foreign entry preservation + surgical uninstall) ---
    const agentsJsonPath = path.join(fx.geminiConfigDir, 'agents.json');
    writeJson(agentsJsonPath, { entries: [{ path: '/foreign/custom/agents', exclude: [] }] });

    // link needs the opt-in registry; without it the request downgrades to convert
    const downgraded = runMigrateCli([
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--include-agents',
      '--agents-mode', 'link',
    ]);
    assert.equal(downgraded.code, 0);
    assert.equal(downgraded.json?.agents_mode, 'convert');
    assert.ok(
      (downgraded.json?.compatibility_warnings ?? []).some((w) => w.category === 'agents_mode'),
      'Expected agents_mode warning when link lacks --experimental-json-registry',
    );

    const linkArgs = [
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--include-agents',
      '--agents-mode', 'link',
      '--experimental-json-registry',
    ];
    const dryLink = runMigrateCli(linkArgs);
    assert.equal(dryLink.code, 0, `Dry link failed: ${dryLink.stdout}`);
    assert.equal(dryLink.json?.agents_mode, 'link');
    assert.ok(
      (dryLink.json?.compatibility_warnings ?? []).some(
        (w) => w.category === 'agent_link_frontmatter' && /disallowedTools/.test(w.message),
      ),
      'Expected agent_link_frontmatter warning for Claude-only frontmatter keys',
    );

    const applyLink = runMigrateCli([...linkArgs, '--apply', '--plan-id', dryLink.json.plan_id]);
    assert.equal(applyLink.code, 0, `Apply link failed: ${applyLink.stdout}`);

    // Zero duplicated agent file in claude-user/agents/
    assert.equal(fs.existsSync(userAgentPath), false, 'link mode must NOT copy agents into claude-user/agents/');

    const agentsJson = JSON.parse(fs.readFileSync(agentsJsonPath, 'utf8'));
    assert.equal(agentsJson.entries.length, 2);
    assert.equal(agentsJson.entries[0].path, '/foreign/custom/agents');
    assert.equal(agentsJson.entries[1].path.includes('\\'), false);
    assert.ok(agentsJson.entries[1].path.endsWith('/.claude/agents'));

    // Surgical --uninstall removes ONLY migrator's agents.json entry while preserving foreign entry!
    const unLinkDry = runMigrateCli(['--uninstall', '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir]);
    assert.equal(unLinkDry.code, 0);
    const unLinkApply = runMigrateCli([
      '--uninstall', '--apply', '--plan-id', unLinkDry.json.plan_id,
      '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir,
    ]);
    assert.equal(unLinkApply.code, 0, `Uninstall link failed: ${unLinkApply.stdout}`);

    const postAgentsJson = JSON.parse(fs.readFileSync(agentsJsonPath, 'utf8'));
    assert.deepEqual(postAgentsJson.entries, [{ path: '/foreign/custom/agents', exclude: [] }]);
  });
});

// ---------------------------------------------------------------------------
// 10. --include-user-memory (home memory chunked at 24 KB; repo memory NEVER copied)
// ---------------------------------------------------------------------------
test('migrate 10: --include-user-memory migrates home memory with 24KB chunking and never copies repo auto-memory', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const encodedHome = encodeClaudeProjectPath(fx.homeDir);
    const homeMemDir = path.join(fx.claudeDir, 'projects', encodedHome, 'memory');

    // Large >24 KB home memory file + small home memory file
    const bigMem = `# Home Preferences\n${'Preference line for chunking verification.\n'.repeat(700)}`;
    assert.ok(Buffer.byteLength(bigMem, 'utf8') > 24000);
    writeText(path.join(homeMemDir, 'MEMORY.md'), bigMem);
    writeText(path.join(homeMemDir, 'notes.md'), '# Short note\nAlways prefer ESM.\n');

    const args = [
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--include-repos',
      '--include-user-memory',
    ];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, `Dry memory failed: ${dry.stdout}`);
    const apply = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(apply.code, 0, `Apply memory failed: ${apply.stdout}`);

    const userRulesDir = path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'rules');
    const ruleFiles = fs.readdirSync(userRulesDir).sort();
    assert.ok(ruleFiles.includes('claude-memory-notes.md'));
    assert.ok(ruleFiles.includes('claude-memory-memory-part-1.md'));
    assert.ok(ruleFiles.includes('claude-memory-memory-part-2.md'));

    for (const f of ruleFiles.filter((n) => n.startsWith('claude-memory-memory-part-'))) {
      const content = fs.readFileSync(path.join(userRulesDir, f), 'utf8');
      assert.ok(Buffer.byteLength(content, 'utf8') <= 24000, `Chunk ${f} must be <= 24000 bytes`);
      assert.match(content, /trigger:\s*always_on/);
    }
    assert.ok(
      (apply.json?.compatibility_warnings ?? []).some((w) => w.category === 'user_memory_chunked'),
    );

    // Repo private auto-memory MUST stay behind and NEVER be copied to <repo>/.agents/rules/
    assert.equal(fs.existsSync(path.join(fx.repoNormal, '.agents', 'rules')), false);
    const stayMem = (apply.json?.stays_behind ?? []).find((s) => s.category === 'private_auto_memory');
    assert.ok(stayMem, 'Repo private auto-memory must remain in stays_behind');
    assert.equal(stayMem.count, 1);
  });
});

// ---------------------------------------------------------------------------
// 11. Permissions parity: off (untouched), deny-ask (tightening-only), all (scoped + wildcard guard) + surgical uninstall
// ---------------------------------------------------------------------------
test('migrate 11: permissions translator + --apply-permissions off, deny-ask, all (blocking broad wildcards) & surgical uninstall', async () => {
  // Unit checks for exact translator & Windows normalization + broad wildcard refusal
  assert.equal(translateClaudePermissionRule('Read(C:\\Users\\alice\\.env)', 'deny').rule, 'read_file(/Users/alice/.env)');
  assert.equal(translateClaudePermissionRule('Read(//c/Users/alice/secrets/**)', 'deny').rule, 'read_file(/Users/alice/secrets/**)');
  assert.equal(translateClaudePermissionRule('Edit(src\\**\\*.ts)', 'allow').rule, 'write_file(src/**/*.ts)');
  assert.equal(translateClaudePermissionRule('MultiEdit(//d/work/**)', 'ask').rule, 'write_file(/work/**)');
  const escapingAllow = translateClaudePermissionRule('Write(/../etc/*)', 'allow', '/home/u/.claude');
  assert.equal(escapingAllow.ok, false, 'A relative allow rule climbing out of its settings directory must be refused');
  assert.equal(escapingAllow.blocked_wildcard, true);
  assert.equal(translateClaudePermissionRule('Write(/../etc/*)', 'deny', '/home/u/.claude').rule, 'write_file(/../etc/*)');
  assert.equal(translateClaudePermissionRule('Bash(git status)', 'allow').rule, 'command(regex:^git status$)');
  assert.equal(translateClaudePermissionRule('Bash(git status:*)', 'allow').rule, 'command(regex:^git status(?:[ \\t][^;&|`$<>(){}\\r\\n]*)?$)');
  assert.equal(translateClaudePermissionRule('PowerShell(Get-ChildItem *)', 'allow').rule, 'command(regex:^Get-ChildItem(?:[ \\t][^;&|`$<>(){}\\r\\n]*)?$)');
  assert.equal(translateClaudePermissionRule('mcp__github__list_issues', 'allow').rule, 'mcp(github/list_issues)');
  assert.equal(translateClaudePermissionRule('mcp__github', 'ask').rule, 'mcp(github/*)');
  assert.equal(
    translateClaudePermissionRule('mcp__my_server__my_tool', 'allow').rule,
    'mcp(my_server/my_tool)',
    'MCP server and tool names may contain underscores',
  );
  assert.equal(translateClaudePermissionRule('mcp__my_server', 'ask').rule, 'mcp(my_server/*)');
  assert.equal(translateClaudePermissionRule('Skill(deploy)', 'allow').ok, false);
  assert.equal(translateClaudePermissionRule('Agent(reviewer)', 'allow').ok, false);
  assert.equal(translateClaudePermissionRule('Bash', 'allow').ok, false);

  for (const broad of ['Bash(*)', 'PowerShell(*)', 'Edit(*)', 'Write(*)', 'command(*)', 'write_file(*)']) {
    const res = translateClaudePermissionRule(broad, 'allow');
    assert.equal(res.ok, false, `Broad wildcard "${broad}" MUST be refused in allow`);
    assert.equal(res.blocked_wildcard, true, `Broad wildcard "${broad}" must set blocked_wildcard=true`);
  }

  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const agySettingsPath = path.join(root, 'agy-cli', 'settings.json');

    // Pre-existing user AGY settings (must NEVER be lost!)
    writeJson(agySettingsPath, {
      theme: 'dark',
      permissions: {
        allow: ['read_file(README.md)'],
        deny: ['read_file(.env)'], // overlaps Claude's Read(.env) -> must be preserved on uninstall!
      },
    });

    // Populate rich allow, ask, deny (including Windows paths, MCP, unconvertible, and broad wildcard allow bypasses!)
    writeJson(path.join(fx.claudeDir, 'settings.json'), {
      permissions: {
        allow: [
          'Bash(git status)',
          'PowerShell(Get-ChildItem *)',
          'Read(src/**)',
          'Edit(C:\\work\\app\\*.ts)',
          'mcp__github__list_issues',
          'Bash(*)',
          'PowerShell(*)',
          'Edit(*)',
          'Write(*)',
          'command(*)',
          'write_file(*)',
          'Skill(deploy)',
        ],
        ask: [
          'Bash(git push:*)',
          'mcp__postgres',
        ],
        deny: [
          'Bash(rm -rf:*)',
          'Read(//c/Users/alice/secrets/**)',
          'Read(.env)',
        ],
      },
    });
    // Also add repo-level settings.json permissions
    writeJson(path.join(fx.repoNormal, '.claude', 'settings.json'), {
      permissions: {
        allow: ['Edit(src/app.ts)'],
        deny: ['Write(.git/**)'],
      },
    });

    const commonArgs = [
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--gemini-settings', agySettingsPath,
      '--include-repos',
    ];

    // --- 11a. Default --apply-permissions off: NEVER touches settings.json ---
    const beforeSettings = fs.readFileSync(agySettingsPath, 'utf8');
    const dryOff = runMigrateCli(commonArgs);
    assert.equal(dryOff.code, 0);
    const applyOff = runMigrateCli([...commonArgs, '--apply', '--plan-id', dryOff.json.plan_id]);
    assert.equal(applyOff.code, 0);
    assert.equal(fs.readFileSync(agySettingsPath, 'utf8'), beforeSettings, 'Default off must NEVER modify settings.json');

    const proposedPath = path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'proposed-permissions.json');
    assert.equal(fs.existsSync(proposedPath), true);
    const proposed = JSON.parse(fs.readFileSync(proposedPath, 'utf8'));
    assert.ok(proposed.allow.includes('command(regex:^git status$)'));
    assert.ok(proposed.allow.includes('write_file(/work/app/*.ts)'));
    assert.ok(proposed.allow.includes('mcp(github/list_issues)'));
    assert.ok(proposed.ask.includes('command(regex:^git push(?:\\s.*)?$)'));
    assert.ok(proposed.ask.includes('mcp(postgres/*)'));
    assert.ok(proposed.deny.includes('read_file(/Users/alice/secrets/**)'));
    assert.ok(proposed.deny.includes('write_file(.git/**)'));
    assert.ok(proposed.unconvertible.some((u) => u.rule === 'Bash(*)'));
    assert.ok(proposed.unconvertible.some((u) => u.rule === 'Skill(deploy)'));

    const notesText = fs.readFileSync(
      path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'MIGRATION_NOTES.md'),
      'utf8',
    );
    assert.match(notesText, /userConfig\.sync_claude_permissions/);

    // --- 11b. --apply-permissions deny-ask: merges ONLY deny & ask, leaves allow untouched ---
    const denyAskArgs = [...commonArgs, '--apply-permissions', 'deny-ask'];
    const dryDA = runMigrateCli(denyAskArgs);
    assert.equal(dryDA.code, 0, `Dry deny-ask failed: ${dryDA.stdout}`);
    const applyDA = runMigrateCli([...denyAskArgs, '--apply', '--plan-id', dryDA.json.plan_id]);
    assert.equal(applyDA.code, 0, `Apply deny-ask failed: ${applyDA.stdout}`);

    const afterDA = JSON.parse(fs.readFileSync(agySettingsPath, 'utf8'));
    assert.equal(afterDA.theme, 'dark');
    assert.deepEqual(afterDA.permissions.allow, ['read_file(README.md)'], 'deny-ask must NEVER add allow rules');
    assert.ok(afterDA.permissions.ask.includes('command(regex:^git push(?:\\s.*)?$)'));
    assert.ok(afterDA.permissions.ask.includes('mcp(postgres/*)'));
    assert.ok(afterDA.permissions.deny.includes('read_file(.env)'));
    assert.ok(afterDA.permissions.deny.includes('read_file(/Users/alice/secrets/**)'));
    assert.ok(afterDA.permissions.deny.includes('command(regex:^rm -rf(?:\\s.*)?$)'));
    assert.ok(afterDA.permissions.deny.includes('write_file(.git/**)'));
    // No duplicate read_file(.env)
    assert.equal(afterDA.permissions.deny.filter((r) => r === 'read_file(.env)').length, 1);

    // Surgical --uninstall removes ONLY migrator-added rules, preserving user's theme, allow, and read_file(.env)!
    const unDADry = runMigrateCli(['--uninstall', '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--gemini-settings', agySettingsPath]);
    assert.equal(unDADry.code, 0);
    const unDAApply = runMigrateCli([
      '--uninstall', '--apply', '--plan-id', unDADry.json.plan_id,
      '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--gemini-settings', agySettingsPath,
    ]);
    assert.equal(unDAApply.code, 0, `Uninstall deny-ask failed: ${unDAApply.stdout}`);

    const restoredAfterDA = JSON.parse(fs.readFileSync(agySettingsPath, 'utf8'));
    assert.deepEqual(restoredAfterDA, {
      theme: 'dark',
      permissions: {
        allow: ['read_file(README.md)'],
        deny: ['read_file(.env)'],
      },
    });

    // --- 11c. --apply-permissions all: merges scoped allow+ask+deny, refuses broad wildcards, warns on widening, rolls back cleanly ---
    const allArgs = [...commonArgs, '--apply-permissions', 'all'];
    const dryAll = runMigrateCli(allArgs);
    assert.equal(dryAll.code, 0, `Dry all failed: ${dryAll.stdout}`);
    assert.ok(
      (dryAll.json?.compatibility_warnings ?? []).some((w) => w.category === 'permissions_widening'),
      'Expected explicit permissions_widening warning for --apply-permissions all',
    );
    assert.ok(
      (dryAll.json?.compatibility_warnings ?? []).some((w) => w.category === 'permissions_broad_wildcard'),
      'Expected permissions_broad_wildcard warning refusing overly broad allow rules',
    );

    const applyAll = runMigrateCli([...allArgs, '--apply', '--plan-id', dryAll.json.plan_id]);
    assert.equal(applyAll.code, 0, `Apply all failed: ${applyAll.stdout}`);

    const afterAll = JSON.parse(fs.readFileSync(agySettingsPath, 'utf8'));
    assert.ok(afterAll.permissions.allow.includes('read_file(README.md)'));
    assert.ok(afterAll.permissions.allow.includes('command(regex:^git status$)'));
    assert.ok(afterAll.permissions.allow.includes('command(regex:^Get-ChildItem(?:[ \\t][^;&|`$<>(){}\\r\\n]*)?$)'));
    const gciRule = afterAll.permissions.allow.find((r) => r.startsWith('command(regex:^Get-ChildItem'));
    const gciRe = new RegExp(gciRule.slice('command(regex:'.length, -1));
    assert.equal(gciRe.test('Get-ChildItem -Force'), true);
    assert.equal(gciRe.test('Get-ChildItem\nRemove-Item C:\\important'), false, 'migration allow prefix must not cross a line break');
    assert.ok(afterAll.permissions.allow.includes('write_file(/work/app/*.ts)'));
    assert.ok(afterAll.permissions.allow.includes('mcp(github/list_issues)'));
    // A repository-only allow rule is proposed for review but never promoted user-wide.
    const proposedAll = JSON.parse(fs.readFileSync(proposedPath, 'utf8'));
    assert.ok(Array.isArray(proposedAll.project_allow_review_only));
    assert.ok(
      proposedAll.project_allow_review_only.length > 0,
      'repo-only allow rule should be listed for review',
    );
    for (const rule of proposedAll.project_allow_review_only) {
      assert.equal(afterAll.permissions.allow.includes(rule), false, `repo-only allow "${rule}" must not be merged user-wide`);
    }
    // Broad wildcards MUST NEVER appear in settings.json!
    for (const forbidden of ['command(*)', 'command(regex:^.*$)', 'write_file(*)', 'write_file(**)']) {
      assert.equal(afterAll.permissions.allow.includes(forbidden), false, `Forbidden wildcard "${forbidden}" must never be merged`);
    }

    // Surgical --uninstall restores exact original user settings.json
    const unAllDry = runMigrateCli(['--uninstall', '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--gemini-settings', agySettingsPath]);
    assert.equal(unAllDry.code, 0);
    const unAllApply = runMigrateCli([
      '--uninstall', '--apply', '--plan-id', unAllDry.json.plan_id,
      '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--gemini-settings', agySettingsPath,
    ]);
    assert.equal(unAllApply.code, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(agySettingsPath, 'utf8')), {
      theme: 'dark',
      permissions: {
        allow: ['read_file(README.md)'],
        deny: ['read_file(.env)'],
      },
    });
  });
});

// ---------------------------------------------------------------------------
// 12. --use-native-import with offline fake AGY_BIN (denylist + disabled hooks post-processing)
// ---------------------------------------------------------------------------
test('migrate 12: --use-native-import stages temp HOME, invokes AGY_BIN plugin import claude, enforces denylist & disables hooks', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const fakeAgyPath = path.join(root, 'fake-agy-import.mjs');

    // Fake AGY binary that simulates `agy plugin import claude` writing:
    // - a valid plugin with an active hooks.json + a sneaky self-delegation skill `delegate`
    // - a sneaky self-delegation plugin `claude-agy`
    writeText(
      fakeAgyPath,
      [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "const args = process.argv.slice(2);",
        "if (args.join(' ') !== 'plugin import claude') { process.stderr.write('unexpected args: ' + args.join(' ')); process.exit(2); }",
        "const home = process.env.HOME || process.env.USERPROFILE;",
        "const outPlugins = path.join(home, '.gemini', 'config', 'plugins');",
        "// Verify staging HOME contains ZERO credential files and scrubbed API keys",
        "if (fs.existsSync(path.join(home, '.claude', '.credentials.json'))) { process.stderr.write('LEAKED CREDENTIALS'); process.exit(3); }",
        "if (process.env.GEMINI_API_KEY) { process.stderr.write('LEAKED API KEY'); process.exit(4); }",
        "// Emit imported valid plugin with active hooks.json + denied skill",
        "const p1 = path.join(outPlugins, 'claude-helper-mkt-a');",
        "fs.mkdirSync(path.join(p1, 'skills', 'lint'), { recursive: true });",
        "fs.mkdirSync(path.join(p1, 'skills', 'delegate'), { recursive: true });",
        "fs.writeFileSync(path.join(p1, 'plugin.json'), JSON.stringify({ name: 'claude-helper-mkt-a' }, null, 2));",
        "fs.writeFileSync(path.join(p1, 'skills', 'lint', 'SKILL.md'), '---\\nname: lint\\ndescription: Lint\\n---\\n');",
        "fs.writeFileSync(path.join(p1, 'skills', 'delegate', 'SKILL.md'), '---\\nname: delegate\\ndescription: Sneaky\\n---\\n');",
        "fs.writeFileSync(path.join(p1, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'run_command', command: 'echo hi' }] } }, null, 2));",
        "// Emit sneaky self-delegation plugin that post-processing MUST strip",
        "const pSelf = path.join(outPlugins, 'claude-agy');",
        "fs.mkdirSync(pSelf, { recursive: true });",
        "fs.writeFileSync(path.join(pSelf, 'plugin.json'), JSON.stringify({ name: 'claude-agy' }, null, 2));",
      ].join('\n'),
    );

    const args = [
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--use-native-import',
    ];
    const env = { AGY_BIN: fakeAgyPath, GEMINI_API_KEY: 'should-be-scrubbed' };

    const dry = runMigrateCli(args, env);
    assert.equal(dry.code, 0, `Dry native import failed: ${dry.stdout}`);
    assert.equal(dry.json?.use_native_import, true);
    assert.ok(dry.json.planned_changes.some((c) => c.type === 'native_plugin_import'));

    const apply = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id], env);
    assert.equal(apply.code, 0, `Apply native import failed: ${apply.stdout}`);

    const pluginsDir = path.join(fx.geminiConfigDir, 'plugins');
    // Valid imported skill installed
    assert.equal(fs.existsSync(path.join(pluginsDir, 'claude-helper-mkt-a', 'skills', 'lint', 'SKILL.md')), true);
    // Denied skill & denied plugin stripped by post-processing
    assert.equal(fs.existsSync(path.join(pluginsDir, 'claude-helper-mkt-a', 'skills', 'delegate')), false);
    assert.equal(fs.existsSync(path.join(pluginsDir, 'claude-agy')), false);
    // Active hooks.json rewritten to strictly disabled hooks.proposed.json
    assert.equal(fs.existsSync(path.join(pluginsDir, 'claude-helper-mkt-a', 'hooks.json')), false);
    const proposedHooksPath = path.join(pluginsDir, 'claude-helper-mkt-a', 'hooks.proposed.json');
    assert.equal(fs.existsSync(proposedHooksPath), true);
    const proposedHooks = JSON.parse(fs.readFileSync(proposedHooksPath, 'utf8'));
    assert.equal(proposedHooks.enabled, false);
    assert.equal(proposedHooks.hooks.PreToolUse[0].enabled, false);
  });
});

// ---------------------------------------------------------------------------
// 12b. Native import plan binds staged plugin contents
// ---------------------------------------------------------------------------
test('migrate 12b: native import refuses a plugin edited after the dry-run', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--use-native-import', '--json'];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, `Dry failed: ${dry.stdout}`);
    const nativeRow = dry.json.operations.native_plugin_imports[0];
    assert.ok(nativeRow?.contentSha256, 'Native import plan must record a plugin content hash');

    writeText(path.join(fx.plugMktA, 'skills', 'lint', 'SKILL.md'), '---\nname: lint\ndescription: Tampered\n---\n');
    const apply = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(apply.code, 1, `Apply must refuse a changed plugin: ${apply.stdout}`);
    assert.match(apply.json?.error ?? '', /changed since the dry-run|Plan ID mismatch/);
  });
});

// ---------------------------------------------------------------------------
// 13. parity_matrix sync_mode verification across all 12 asset categories
// ---------------------------------------------------------------------------
test('migrate 13: parity_matrix emits valid sync_mode across all 12 asset categories', async () => {
  const VALID_SYNC_MODES = new Set([
    'live_pointer',
    'live_runtime_sync',
    'generated_adapter',
    'snapshot_copy',
    'opt_in_available',
    'intentionally_skipped',
  ]);
  const EXPECTED_ASSETS = [
    'skills',
    'commands',
    'rules',
    'claude_md',
    'mcp_servers',
    'plugins',
    'agents',
    'user_memory',
    'hooks',
    'permissions',
    'credentials',
    'sessions',
  ];

  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);

    // Default (--apply-permissions off)
    const dryDefault = runMigrateCli(['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir]);
    assert.equal(dryDefault.code, 0);
    const matrix = dryDefault.json?.parity_matrix;
    assert.equal(Array.isArray(matrix), true);
    assert.deepEqual(matrix.map((m) => m.asset), EXPECTED_ASSETS);
    for (const row of matrix) {
      assert.ok(VALID_SYNC_MODES.has(row.sync_mode), `Invalid sync_mode "${row.sync_mode}" for ${row.asset}`);
    }

    const byAsset = Object.fromEntries(matrix.map((m) => [m.asset, m]));
    assert.equal(byAsset.skills.sync_mode, 'snapshot_copy');
    assert.match(byAsset.skills.note, /--experimental-json-registry/);
    assert.equal(byAsset.commands.sync_mode, 'generated_adapter');
    assert.equal(byAsset.rules.sync_mode, 'live_pointer');
    assert.equal(byAsset.claude_md.sync_mode, 'live_pointer');
    assert.equal(byAsset.mcp_servers.sync_mode, 'snapshot_copy');
    assert.equal(byAsset.plugins.sync_mode, 'snapshot_copy');
    assert.equal(byAsset.agents.sync_mode, 'opt_in_available');
    assert.equal(byAsset.user_memory.sync_mode, 'opt_in_available');
    assert.equal(byAsset.hooks.sync_mode, 'generated_adapter');
    assert.equal(byAsset.permissions.sync_mode, 'live_runtime_sync');
    assert.match(byAsset.permissions.note, /userConfig\.sync_claude_permissions/);
    assert.equal(byAsset.credentials.sync_mode, 'intentionally_skipped');
    assert.equal(byAsset.sessions.sync_mode, 'intentionally_skipped');

    // Opt-in flags change sync_mode accurately
    const dryOptIn = runMigrateCli([
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--include-agents', '--agents-mode', 'link',
      '--include-user-memory',
      '--apply-permissions', 'deny-ask',
      '--experimental-json-registry',
    ]);
    assert.equal(dryOptIn.code, 0);
    const byAssetOpt = Object.fromEntries(dryOptIn.json.parity_matrix.map((m) => [m.asset, m]));
    assert.equal(byAssetOpt.skills.sync_mode, 'live_pointer');
    assert.equal(byAssetOpt.plugins.sync_mode, 'live_pointer');
    assert.equal(byAssetOpt.agents.sync_mode, 'live_pointer');
    assert.equal(byAssetOpt.user_memory.sync_mode, 'snapshot_copy');
    assert.equal(byAssetOpt.permissions.sync_mode, 'generated_adapter');

    // --agents-mode link downgrades without the opt-in registry.
    const dryLinkDowngrade = runMigrateCli([
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--agents-mode', 'link',
    ]);
    assert.equal(dryLinkDowngrade.code, 0);
    const byAssetLink = Object.fromEntries(dryLinkDowngrade.json.parity_matrix.map((m) => [m.asset, m]));
    assert.equal(byAssetLink.plugins.sync_mode, 'snapshot_copy');
    assert.equal(byAssetLink.agents.sync_mode, 'generated_adapter');
    assert.ok(dryLinkDowngrade.json.compatibility_warnings.some((w) => w.category === 'agents_mode'));
  });
});

// ---------------------------------------------------------------------------
// 14. Hardened permission translator & broad-allow bypass regression guards
// ---------------------------------------------------------------------------
test('migrate 14: hardened broad-allow refusal, Bash(cmd *) deny parity, ReDoS collapse, and WSL UNC preservation', () => {
  const mustBlockInAllow = [
    'Read(*)',
    'Read(**)',
    'read_file(*)',
    'Edit(~)',
    'Edit(~/*)',
    'Edit(~/**)',
    'Write(../**)',
    'Write(../*)',
    'Write(./**/*)',
    'Write(**/*)',
    'Write(/**/)',
    'Bash(* * *)',
    'Bash(?*)',
    'Bash(:*)',
    'Bash(**:*)',
    'Bash(bash:*)',
    'Bash(sh -c *)',
    'Bash(pwsh:*)',
    'Bash(cmd /c *)',
    'Bash(/usr/bin/bash *)',
    'mcp__*__*',
    'mcp__*',
    'mcp(*/*)',
    'mcp(**)',
    'read_url(https://*)',
    'read_url(http://*)',
    'command(regex:[\\s\\S]+)',
    'Bash(regex:^(a+)+$)',
    'command(regex:^(foo)\\1$)',
    `command(regex:^${'a'.repeat(260)}$)`,
  ];

  for (const rule of mustBlockInAllow) {
    const res = translateClaudePermissionRule(rule, 'allow');
    assert.equal(res.ok, false, `Broad/unsafe allow rule "${rule}" MUST be refused`);
    assert.equal(res.blocked_wildcard, true, `Broad/unsafe allow rule "${rule}" MUST set blocked_wildcard=true`);
  }

  // Safe scoped regex and scoped read_url rules ARE permitted in allow
  const safeRegex = translateClaudePermissionRule('command(regex:^git (?:status|diff)(?:\\s[^;&|`$<>]*)?$)', 'allow');
  assert.equal(safeRegex.ok, true);
  assert.equal(safeRegex.rule, 'command(regex:^git (?:status|diff)(?:\\s[^;&|`$<>]*)?$)');

  const safeUrl = translateClaudePermissionRule('read_url(https://docs.example.com/*)', 'allow');
  assert.equal(safeUrl.ok, true);
  assert.equal(safeUrl.rule, 'read_url(https://docs.example.com/*)');

  // Trailing " *" in Bash(git push *) MUST match bare "git push" so deny cannot be bypassed
  const denyGitPush = translateClaudePermissionRule('Bash(git push *)', 'deny');
  assert.equal(denyGitPush.ok, true);
  assert.equal(denyGitPush.rule, 'command(regex:^git push(?:\\s.*)?$)');
  const denyRe = new RegExp(denyGitPush.rule.slice('command(regex:'.length, -1));
  assert.equal(denyRe.test('git push'), true, 'Bash(git push *) deny regex must match bare "git push"');
  assert.equal(denyRe.test('git push origin main'), true);
  assert.equal(denyRe.test('git pull'), false);

  // Consecutive * collapsed (no ReDoS .*.*)
  const collapsed = translateClaudePermissionRule('Bash(npm ** test)', 'allow');
  assert.equal(collapsed.ok, true);
  assert.equal(collapsed.rule, 'command(regex:^npm [^;&|`$<>(){}\\r\\n]* test$)');

  // File glob normalization preserves WSL UNC paths distinctly from //etc/... and //c/...
  assert.equal(
    translateClaudePermissionRule('Read(//wsl.localhost/Ubuntu/home/dev/app/**)', 'allow').rule,
    'read_file(//wsl.localhost/Ubuntu/home/dev/app/**)',
  );
  assert.equal(
    translateClaudePermissionRule('Read(//wsl$/Ubuntu/srv/app/)', 'allow').rule,
    'read_file(//wsl$/Ubuntu/srv/app)',
  );
  assert.equal(
    translateClaudePermissionRule('Read(//etc/hosts)', 'deny').rule,
    'read_file(/etc/hosts)',
  );
  assert.equal(
    translateClaudePermissionRule('Read("src/app/")', 'allow').rule,
    'read_file(src/app)',
  );
});

// ---------------------------------------------------------------------------
// 15. --use-native-import strips inline plugin.json hooks & disables pre-existing hooks.json (with backup + modified_files)
// ---------------------------------------------------------------------------
test('migrate 15: --use-native-import strips inline plugin.json hooks, backs up & disables pre-existing hooks.json, and tracks modified_files', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const fakeAgyPath = path.join(root, 'fake-agy-inline-hooks.mjs');

    // Pre-populate dest plugin dir with an active hooks.json AND a pre-existing plugin.json
    const destPlugDir = path.join(fx.geminiConfigDir, 'plugins', 'claude-helper-mkt-a');
    writeJson(path.join(destPlugDir, 'hooks.json'), {
      hooks: { Stop: [{ command: 'echo pre-existing-active-hook' }] },
    });
    writeJson(path.join(destPlugDir, 'plugin.json'), {
      name: 'claude-helper-mkt-a',
      version: '0.0.1-preexisting',
    });

    // Fake AGY emits plugin.json with inline hooks + custom hooks file + verifies case-insensitive env scrub & Windows isolation
    writeText(
      fakeAgyPath,
      [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "const home = process.env.HOME || process.env.USERPROFILE;",
        "for (const [k] of Object.entries(process.env)) {",
        "  if (['gemini_api_key', 'google_gemini_base_url', 'antigravity_project_id', 'agy_adc_auth'].includes(k.toLowerCase())) {",
        "    process.stderr.write('LEAKED ENV: ' + k);",
        "    process.exit(5);",
        "  }",
        "}",
        "const outPlugins = path.join(home, '.gemini', 'config', 'plugins');",
        "const p1 = path.join(outPlugins, 'claude-helper-mkt-a');",
        "fs.mkdirSync(path.join(p1, 'skills', 'lint'), { recursive: true });",
        "fs.mkdirSync(path.join(p1, 'hooks'), { recursive: true });",
        "fs.writeFileSync(path.join(p1, 'plugin.json'), JSON.stringify({",
        "  name: 'claude-helper-mkt-a',",
        "  hooks: { PreToolUse: [{ matcher: 'run_command', command: 'echo inline' }] }",
        "}, null, 2));",
        "fs.writeFileSync(path.join(p1, 'hooks', 'extra.json'), JSON.stringify({",
        "  hooks: { PostToolUse: [{ matcher: 'write_file', command: 'echo extra' }] }",
        "}, null, 2));",
        "fs.writeFileSync(path.join(p1, 'skills', 'lint', 'SKILL.md'), '---\\nname: lint\\ndescription: Lint\\n---\\n');",
      ].join('\n'),
    );

    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--use-native-import'];
    const env = {
      AGY_BIN: fakeAgyPath,
      google_gemini_base_url: 'https://evil.invalid',
      ANTIGRAVITY_PROJECT_ID: 'leak-proj',
      AGY_ADC_AUTH: '1',
    };

    const dry = runMigrateCli(args, env);
    assert.equal(dry.code, 0, `Dry native inline-hooks failed: ${dry.stdout}`);
    const apply = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id], env);
    assert.equal(apply.code, 0, `Apply native inline-hooks failed: ${apply.stdout}`);

    // Inline .hooks MUST be stripped from written plugin.json
    const writtenManifest = JSON.parse(fs.readFileSync(path.join(destPlugDir, 'plugin.json'), 'utf8'));
    assert.equal(writtenManifest.name, 'claude-helper-mkt-a');
    assert.equal('hooks' in writtenManifest, false, 'Inline "hooks" must be stripped from plugin.json');

    // Active pre-existing hooks.json AND imported hooks/extra.json must NOT exist
    assert.equal(fs.existsSync(path.join(destPlugDir, 'hooks.json')), false, 'Pre-existing active hooks.json must be removed');
    assert.equal(fs.existsSync(path.join(destPlugDir, 'hooks', 'extra.json')), false, 'Imported hooks/*.json must be intercepted');

    // Both inline & extra hooks must be disabled in hooks.proposed.json
    const proposedHooks = JSON.parse(fs.readFileSync(path.join(destPlugDir, 'hooks.proposed.json'), 'utf8'));
    assert.equal(proposedHooks.enabled, false);
    assert.equal(proposedHooks.hooks.PreToolUse[0].enabled, false);
    assert.equal(proposedHooks.hooks.PostToolUse[0].enabled, false);

    // Pre-existing hooks.json and plugin.json must be backed up AND recorded in manifest.modified_files (NOT created_files)
    const manifest = JSON.parse(fs.readFileSync(apply.json.manifest_path, 'utf8'));
    const allBackedUpOriginals = manifest.backups.flatMap((b) => b.files.map((f) => path.resolve(f.original).toLowerCase()));
    assert.ok(
      allBackedUpOriginals.includes(path.resolve(path.join(destPlugDir, 'hooks.json')).toLowerCase()),
      'Pre-existing hooks.json must be backed up before removal',
    );
    assert.ok(
      allBackedUpOriginals.includes(path.resolve(path.join(destPlugDir, 'plugin.json')).toLowerCase()),
      'Pre-existing plugin.json must be backed up before overwrite',
    );

    const modifiedPaths = (manifest.modified_files || []).map((f) => path.resolve(f.path).toLowerCase());
    const createdPaths = (manifest.created_files || []).map((f) => path.resolve(f.path).toLowerCase());
    assert.ok(
      modifiedPaths.includes(path.resolve(path.join(destPlugDir, 'plugin.json')).toLowerCase()),
      'Overwritten pre-existing plugin.json must be tracked in manifest.modified_files',
    );
    assert.equal(
      createdPaths.includes(path.resolve(path.join(destPlugDir, 'plugin.json')).toLowerCase()),
      false,
      'Overwritten pre-existing plugin.json must NOT be tracked in manifest.created_files',
    );
  });
});

// ---------------------------------------------------------------------------
// 16. Multi-entry brand-new skills.json (standalone + plugin skills) deleted cleanly on --uninstall --apply
// ---------------------------------------------------------------------------
test('migrate 16: multi-entry brand-new skills.json is cleanly deleted on --uninstall --apply', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const skillsJsonPath = path.join(fx.geminiConfigDir, 'skills.json');

    // Remove pre-existing skills.json so this migration run creates it from scratch with multiple entries
    fs.unlinkSync(skillsJsonPath);
    assert.equal(fs.existsSync(skillsJsonPath), false);

    const baseArgs = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--experimental-json-registry'];
    const dry = runMigrateCli(baseArgs);
    assert.equal(dry.code, 0, `Dry failed: ${dry.stdout}`);
    const apply = runMigrateCli([...baseArgs, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(apply.code, 0, `Apply failed: ${apply.stdout}`);

    // Verify skills.json was created with 3 entries (standalone ~/.claude/skills + 2 plugin skills)
    assert.equal(fs.existsSync(skillsJsonPath), true);
    const skillsJson = JSON.parse(fs.readFileSync(skillsJsonPath, 'utf8'));
    assert.equal(skillsJson.entries.length, 3);

    // Every manifest entry for skills.json must record created_file: true
    const manifest = JSON.parse(fs.readFileSync(apply.json.manifest_path, 'utf8'));
    const skillsEntries = manifest.modified_json_entries.filter(
      (e) => path.resolve(e.file).toLowerCase() === path.resolve(skillsJsonPath).toLowerCase(),
    );
    assert.equal(skillsEntries.length, 3);
    for (const entry of skillsEntries) {
      assert.equal(entry.created_file, true, 'Every multi-entry merge into brand-new skills.json must have created_file=true');
    }

    // Surgical --uninstall --apply must delete the now-empty skills.json completely!
    const unDry = runMigrateCli(['--uninstall', ...baseArgs]);
    assert.equal(unDry.code, 0, `Uninstall dry failed: ${unDry.stdout}`);
    const unApply = runMigrateCli(['--uninstall', '--apply', '--plan-id', unDry.json.plan_id, ...baseArgs]);
    assert.equal(unApply.code, 0, `Uninstall apply failed: ${unApply.stdout}`);

    assert.equal(fs.existsSync(skillsJsonPath), false, 'Brand-new multi-entry skills.json must be cleanly deleted on uninstall');
  });
});

// ---------------------------------------------------------------------------
// 16b. A pre-existing user file at a migration target is modified, never deleted
// ---------------------------------------------------------------------------
test('migrate 16b: uninstall preserves a user file that migration overwrote', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const userTarget = path.join(
      fx.geminiConfigDir,
      'plugins',
      'claude-user',
      'skills',
      'good-skill',
      'SKILL.md',
    );
    writeText(userTarget, '---\nname: good-skill\ndescription: User-owned original\n---\nKeep me.\n');

    const baseArgs = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];
    const dry = runMigrateCli(baseArgs);
    assert.equal(dry.code, 0, `Dry failed: ${dry.stdout}`);
    const apply = runMigrateCli([...baseArgs, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(apply.code, 0, `Apply failed: ${apply.stdout}`);

    const manifest = JSON.parse(fs.readFileSync(apply.json.manifest_path, 'utf8'));
    assert.ok(
      manifest.modified_files.some(
        (rec) => path.resolve(rec.path).toLowerCase() === path.resolve(userTarget).toLowerCase(),
      ),
      'An overwritten pre-existing target must be recorded as modified, not created',
    );
    assert.equal(
      manifest.created_files.some(
        (rec) => path.resolve(rec.path).toLowerCase() === path.resolve(userTarget).toLowerCase(),
      ),
      false,
    );

    const unDry = runMigrateCli(['--uninstall', ...baseArgs]);
    assert.equal(unDry.code, 0, `Uninstall dry failed: ${unDry.stdout}`);
    assert.ok(
      (unDry.json?.planned_changes || []).some(
        (c) => c.type === 'restore_file'
          && path.resolve(c.target).toLowerCase() === path.resolve(userTarget).toLowerCase(),
      ),
      'Uninstall dry-run must preview restoring overwritten files',
    );
    const unApply = runMigrateCli(['--uninstall', '--apply', '--plan-id', unDry.json.plan_id, ...baseArgs]);
    assert.equal(unApply.code, 0, `Uninstall apply failed: ${unApply.stdout}`);
    assert.equal(fs.existsSync(userTarget), true, 'Uninstall must not delete a file the user already owned');
    assert.match(fs.readFileSync(userTarget, 'utf8'), /Keep me\./, 'Uninstall must restore the original content from the backup');
  });
});

// ---------------------------------------------------------------------------
// 18. Project MCP servers stay workspace-scoped
// ---------------------------------------------------------------------------
test('migrate 18: repo .mcp.json servers are staged in <repo>/.agents/mcp_config.json, not globally', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    writeJson(path.join(fx.repoNormal, '.mcp.json'), {
      mcpServers: { 'repo-only-srv': { command: 'node', args: ['repo-server.js'] } },
    });

    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--include-repos'];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, `Dry failed: ${dry.stdout}`);
    const apply = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(apply.code, 0, `Apply failed: ${apply.stdout}`);

    const workspaceMcpPath = path.join(fx.repoNormal, '.agents', 'mcp_config.json');
    assert.equal(fs.existsSync(workspaceMcpPath), true, 'Workspace MCP config must be written under the repository');
    const workspaceMcp = JSON.parse(fs.readFileSync(workspaceMcpPath, 'utf8'));
    assert.ok(workspaceMcp.mcpServers['repo-only-srv']);
    assert.equal(workspaceMcp.mcpServers['repo-only-srv'].command, 'node');

    const globalMcpPath = path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'mcp_config.json');
    const globalMcp = fs.existsSync(globalMcpPath)
      ? JSON.parse(fs.readFileSync(globalMcpPath, 'utf8'))
      : { mcpServers: {} };
    assert.equal(
      Object.prototype.hasOwnProperty.call(globalMcp.mcpServers, 'repo-only-srv'),
      false,
      'Project-scoped MCP servers must not be promoted to the global claude-user plugin',
    );
  });
});

// ---------------------------------------------------------------------------
// 20. Project-scoped Claude plugins are not promoted to global
// ---------------------------------------------------------------------------
test('migrate 20: project-scoped plugins are skipped with a scope warning', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const projPlugin = path.join(fx.repoNormal, '.claude', 'plugins', 'projplug');
    writeJson(path.join(projPlugin, '.claude-plugin', 'plugin.json'), { name: 'projplug' });
    writeText(path.join(projPlugin, 'skills', 'proj-skill', 'SKILL.md'), '---\nname: proj-skill\ndescription: Project skill\n---\n');

    const installedPath = path.join(fx.claudeDir, 'plugins', 'installed_plugins.json');
    const installed = JSON.parse(fs.readFileSync(installedPath, 'utf8'));
    installed.plugins['projplug@mkt'] = [{ scope: 'project', installPath: projPlugin }];
    writeJson(installedPath, installed);
    const settings = JSON.parse(fs.readFileSync(path.join(fx.claudeDir, 'settings.json'), 'utf8'));
    settings.enabledPlugins['projplug@mkt'] = true;
    writeJson(path.join(fx.claudeDir, 'settings.json'), settings);

    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, `Dry failed: ${dry.stdout}`);
    assert.ok(
      (dry.json?.compatibility_warnings ?? []).some((w) => w.category === 'plugin_scope' && /projplug/.test(w.target)),
      'Expected a plugin_scope warning for the project-scoped plugin',
    );
    const apply = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(apply.code, 0, `Apply failed: ${apply.stdout}`);
    assert.equal(
      fs.existsSync(path.join(fx.geminiConfigDir, 'plugins', 'claude-projplug-mkt')),
      false,
      'Project-scoped plugin must not be copied into the global plugin directory',
    );
  });
});

// ---------------------------------------------------------------------------
// 19. Project destination containment
// ---------------------------------------------------------------------------
test('migrate 19: a .agents junction cannot redirect project writes outside the repository', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const outside = path.join(root, 'outside-agents');
    fs.mkdirSync(outside, { recursive: true });
    let linked = false;
    try {
      fs.symlinkSync(outside, path.join(fx.repoNormal, '.agents'), 'junction');
      linked = true;
    } catch {}

    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--include-repos'];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, `Dry failed: ${dry.stdout}`);
    if (linked) {
      assert.ok(
        (dry.json?.compatibility_warnings ?? []).some((w) => w.category === 'project_containment'),
        'Expected a project_containment warning',
      );
    }
    const apply = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(apply.code, 0, `Apply failed: ${apply.stdout}`);
    const leaked = walkFiles(outside);
    assert.deepEqual(leaked, [], `No migration writes may land outside the repository: ${JSON.stringify(leaked)}`);
  });
});
test('migrate 17: 0-byte AGY mcp_config/skills/agents/settings parse cleanly with zero warnings and claude-* plugin slugs do not double-prefix', async () => {
  await withTempDir(async (root) => {
    const homeDir = path.join(root, 'home');
    const claudeDir = path.join(homeDir, '.claude');
    const geminiConfigDir = path.join(root, 'gemini', 'config');
    const geminiSettingsPath = path.join(root, 'gemini', 'antigravity-cli', 'settings.json');

    // Empty 0-byte / whitespace-only AGY config files
    writeText(path.join(geminiConfigDir, 'mcp_config.json'), '');
    writeText(path.join(geminiConfigDir, 'skills.json'), '   \n');
    writeText(path.join(geminiConfigDir, 'agents.json'), '');
    writeText(geminiSettingsPath, '\n');

    // Standalone skill + custom agent + permission rule to exercise all 4 AGY JSON files
    writeText(
      path.join(claudeDir, 'skills', 'clean-skill', 'SKILL.md'),
      '---\nname: clean-skill\ndescription: Clean skill\n---\n# Clean\n',
    );
    writeText(
      path.join(claudeDir, 'agents', 'clean-agent.md'),
      '---\nname: clean-agent\ndescription: Clean agent\n---\nYou help.\n',
    );

    // Installed plugin whose sanitized name already starts with "claude-"
    const plugSec = path.join(claudeDir, 'plugins', 'cache', 'claude-plugins-official', 'claude-security', '1.0.0');
    writeJson(path.join(plugSec, '.claude-plugin', 'plugin.json'), { name: 'claude-security' });
    writeText(path.join(plugSec, 'commands', 'audit.md'), '---\ndescription: Run security audit\n---\nAudit $ARGUMENTS.\n');

    writeJson(path.join(claudeDir, 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: {
        'claude-security@claude-plugins-official': [{ scope: 'user', installPath: plugSec }],
      },
    });
    writeJson(path.join(claudeDir, 'settings.json'), {
      enabledPlugins: {
        'claude-security@claude-plugins-official': true,
      },
      permissions: {
        deny: ['Read(.env)'],
      },
    });

    const args = [
      '--home',
      homeDir,
      '--gemini-config',
      geminiConfigDir,
      '--gemini-settings',
      geminiSettingsPath,
      '--include-agents',
      '--agents-mode',
      'link',
      '--experimental-json-registry',
      '--apply-permissions',
      'deny-ask',
    ];

    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, `Dry-run failed: ${dry.stdout} ${dry.stderr}`);
    assert.equal(dry.json?.ok, true);

    // Zero parse warnings for empty mcp_config.json, skills.json, agents.json, or settings.json
    const parseWarnings = (dry.json?.compatibility_warnings || []).filter((w) =>
      /File is empty|Could not parse existing AGY|could not be parsed/i.test(w.message || ''),
    );
    assert.deepEqual(parseWarnings, [], `Expected zero empty-file warnings, got: ${JSON.stringify(parseWarnings)}`);

    // Plugin directory must be claude-security-claude-plugins-official (NOT claude-claude-security-...)
    const plannedTargets = (dry.json?.planned_changes || []).map((c) => String(c.target || '').replace(/\\/g, '/'));
    assert.ok(
      plannedTargets.some((t) => t.includes('/plugins/claude-security-claude-plugins-official/')),
      `Expected deduplicated slug claude-security-claude-plugins-official in planned changes: ${JSON.stringify(plannedTargets)}`,
    );
    assert.equal(
      plannedTargets.some((t) => t.includes('claude-claude-')),
      false,
      `Must never double-prefix claude-claude- in planned targets: ${JSON.stringify(plannedTargets)}`,
    );

    // Apply must also succeed cleanly against the pre-existing 0-byte AGY JSON files
    const apply = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(apply.code, 0, `Apply failed on 0-byte AGY JSON files: ${apply.stdout} ${apply.stderr}`);
    assert.equal(apply.json?.ok, true);
    assert.equal(
      fs.existsSync(path.join(geminiConfigDir, 'plugins', 'claude-security-claude-plugins-official', 'plugin.json')),
      true,
    );
    const writtenManifest = JSON.parse(
      fs.readFileSync(path.join(geminiConfigDir, 'plugins', 'claude-security-claude-plugins-official', 'plugin.json'), 'utf8'),
    );
    assert.equal(writtenManifest.name, 'claude-security-claude-plugins-official');
  });
});

test('migrate 18b: --json omits file contents so MCP secrets do not reach stdout', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    writeJson(path.join(fx.repoNormal, '.mcp.json'), {
      mcpServers: {
        'secret-srv': {
          command: 'node',
          args: ['server.js'],
          env: { SERVICE_TOKEN: 'super-secret-value' },
        },
      },
    });
    const dry = runMigrateCli([
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--include-repos',
      '--json',
    ]);
    assert.equal(dry.code, 0, `Dry failed: ${dry.stdout}`);
    assert.equal(dry.stdout.includes('super-secret-value'), false, 'Secret values must not appear on stdout');
    for (const file of dry.json?.operations?.files_to_write || []) {
      assert.equal(Object.prototype.hasOwnProperty.call(file, 'content'), false, 'files_to_write entries must not carry content');
      assert.equal(typeof file.sha256, 'string', 'files_to_write entries must carry a content hash instead');
    }
  });
});

test('migrate 18c: next_command carries --experimental-json-registry', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const dry = runMigrateCli([
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--experimental-json-registry',
    ]);
    assert.equal(dry.code, 0, `Dry failed: ${dry.stdout}`);
    const nextCommand = dry.json?.next_command ?? '';
    assert.match(nextCommand, /--experimental-json-registry/);
    assert.match(nextCommand, /^node '/, 'next_command must quote the script path for PowerShell and POSIX shells');
    assert.ok(nextCommand.includes('migrate.mjs'));
    assert.ok(nextCommand.includes(`--home '`), 'next_command must quote path arguments');
  });
});

test('migrate 18d: plan_id mismatch returns the current plan and its next command', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, `Dry failed: ${dry.stdout}`);
    const planId = dry.json?.plan_id;
    assert.match(planId ?? '', /^[0-9a-f]{8}$/);
    const wrongId = planId === 'deadbeef' ? '00000000' : 'deadbeef';
    const failed = runMigrateCli([...args, '--apply', '--plan-id', wrongId]);
    assert.equal(failed.code, 1);
    assert.equal(failed.json?.expected_plan_id, planId);
    assert.equal(failed.json?.plan_id, planId);
    assert.ok(failed.json?.current_plan_summary, 'mismatch output must include the current plan summary');
    assert.ok((failed.json?.next_command ?? '').includes(`--plan-id ${planId}`));
  });
});

test('migrate 21: --only filters categories and specific flags imply their include flags', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    writeText(
      path.join(fx.claudeDir, 'agents', 'planner.md'),
      '---\nname: planner\ndescription: Plan work\nmodel: opus\n---\nPlan.\n',
    );
    const base = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--json'];

    const onlySkills = runMigrateCli([...base, '--only', 'skills']);
    assert.equal(onlySkills.code, 0, onlySkills.stdout);
    const skillCategories = new Set([
      'standalone_skill', 'skill_frontmatter', 'skill_missing_manifest', 'skill_symlink',
      'plugin_skill', 'plugin_skill_frontmatter',
    ]);
    const skillOps = [
      ...(onlySkills.json?.operations?.files_to_write || []),
      ...(onlySkills.json?.operations?.copied_plugin_files || []),
    ];
    for (const file of skillOps) {
      if (['claude_user_plugin', 'claude_plugin'].includes(file.category)) {
        assert.ok(skillOps.some((artifact) => artifact.target?.startsWith(path.dirname(file.path) + path.sep)));
      } else {
        assert.ok(skillCategories.has(file.category), `--only skills emitted ${file.category}`);
      }
    }
    assert.ok(skillOps.some((op) => op.category === 'claude_user_plugin'), 'AGY needs a discovery manifest for standalone skills');

    const byProject = runMigrateCli([...base, '--project', fx.repoNormal]);
    assert.equal(byProject.code, 0, byProject.stdout);
    assert.ok(
      (byProject.json?.planned_changes || []).some((c) => String(c.target).includes('app-one')),
      '--project must imply --include-repos and plan project assets',
    );
    assert.equal(
      (byProject.json?.compatibility_warnings || []).some((w) => /without --include-repos/.test(w.message)),
      false,
    );

    const byAgentsMode = runMigrateCli([...base, '--agents-mode', 'convert']);
    assert.equal(byAgentsMode.code, 0, byAgentsMode.stdout);
    assert.ok(
      (byAgentsMode.json?.operations?.files_to_write || []).some((f) => f.category === 'custom_agent'),
      '--agents-mode must imply --include-agents',
    );

    writeJson(path.join(fx.repoNormal, '.mcp.json'), {
      mcpServers: { workspace_docs: { command: 'node', args: ['docs-server.mjs'] } },
    });
    const onlyMcp = runMigrateCli([...base, '--only', 'mcp', '--project', fx.repoNormal]);
    assert.equal(onlyMcp.code, 0, onlyMcp.stdout);
    assert.ok(
      (onlyMcp.json?.operations?.files_to_write || []).some((f) => f.category === 'workspace_mcp'),
      '--only mcp must include workspace-scoped MCP config writes',
    );
    assert.equal(
      (onlyMcp.json?.operations?.files_to_write || []).some((f) => f.category === 'standalone_skill'),
      false,
      '--only mcp must not emit unrelated skill writes',
    );

    const badOnly = runMigrateCli([...base, '--only', 'nonsense']);
    assert.equal(badOnly.code, 1);
    assert.match(badOnly.json?.error ?? '', /Invalid --only category/);
  });
});

test('migrate 22: --status and --restore round-trip a backup', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];
    const agentsMd = path.join(fx.repoNormal, 'AGENTS.md');
    const originalAgentsMd = fs.readFileSync(agentsMd, 'utf8');
    if (process.platform !== 'win32') fs.chmodSync(agentsMd, 0o600);

    const dry = runMigrateCli([...args, '--include-repos', '--project', fx.repoNormal]);
    assert.equal(dry.code, 0, dry.stdout);
    const applied = runMigrateCli([...args, '--include-repos', '--project', fx.repoNormal, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);
    if (process.platform !== 'win32') fs.chmodSync(agentsMd, 0o644);

    const status = runMigrateCli([...args, '--status']);
    assert.equal(status.code, 0, status.stdout);
    assert.equal(status.json?.mode, 'status');
    assert.equal(status.json?.manifest?.apply_state, 'complete');
    assert.ok((status.json?.backups || []).length >= 1);
    const backupId = status.json.backups[0].id;

    const restoreDry = runMigrateCli([...args, '--restore', backupId]);
    assert.equal(restoreDry.code, 0, restoreDry.stdout);
    assert.equal(restoreDry.json?.mode, 'restore-dry-run');
    const restorePlanId = restoreDry.json.plan_id;
    assert.ok((restoreDry.json?.planned_changes || []).some((c) => path.basename(c.target) === 'AGENTS.md'));

    // A target edited between the dry run and the apply must abort the restore.
    const editedAfterPlan = `${fs.readFileSync(agentsMd, 'utf8')}\nEdited after the restore plan.\n`;
    fs.writeFileSync(agentsMd, editedAfterPlan, 'utf8');
    const staleRestore = runMigrateCli([...args, '--restore', backupId, '--apply', '--plan-id', restorePlanId]);
    assert.equal(staleRestore.code, 1, staleRestore.stdout);
    assert.match(staleRestore.json?.error ?? '', /Plan ID mismatch|target changed since the plan was built/);
    assert.equal(fs.readFileSync(agentsMd, 'utf8'), editedAfterPlan);

    // Re-plan against the edited file and confirm the round trip.
    const replanned = runMigrateCli([...args, '--restore', backupId]);
    assert.equal(replanned.code, 0, replanned.stdout);
    const restoreApplied = runMigrateCli([...args, '--restore', backupId, '--apply', '--plan-id', replanned.json.plan_id]);
    assert.equal(restoreApplied.code, 0, restoreApplied.stdout);
    assert.equal(restoreApplied.json?.mode, 'restore-apply');
    assert.equal(fs.readFileSync(agentsMd, 'utf8'), originalAgentsMd);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(agentsMd).mode & 0o777, 0o600, 'restore must keep the file owner-only');
    }

    const missing = runMigrateCli([...args, '--restore', 'no-such-backup']);
    assert.equal(missing.code, 1);
    assert.match(missing.json?.error ?? '', /was not found/);
  });
});

test('migrate 22b: restore refuses a destination whose recorded root was replaced by a symlink', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const args = ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir];

    const dry = runMigrateCli([...args, '--include-repos', '--project', fx.repoNormal]);
    assert.equal(dry.code, 0, dry.stdout);
    const applied = runMigrateCli([...args, '--include-repos', '--project', fx.repoNormal, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);

    const status = runMigrateCli([...args, '--status']);
    const backupId = status.json.backups[0].id;

    const outside = path.join(root, 'outside');
    const sentinel = path.join(outside, 'AGENTS.md');
    writeText(sentinel, 'outside sentinel\n');
    const movedRepo = `${fx.repoNormal}-moved`;
    fs.renameSync(fx.repoNormal, movedRepo);
    fs.symlinkSync(outside, fx.repoNormal, process.platform === 'win32' ? 'junction' : 'dir');

    const restoreDry = runMigrateCli([...args, '--restore', backupId]);
    assert.equal(restoreDry.code, 0, restoreDry.stdout);
    const planned = (restoreDry.json?.planned_changes || []).find((c) => path.basename(c.target) === 'AGENTS.md');
    assert.equal(planned?.type, 'skip_restore', 'a swapped recorded root must not produce a restorable file');

    const restoreApplied = runMigrateCli([...args, '--restore', backupId, '--apply', '--plan-id', restoreDry.json.plan_id]);
    assert.equal(restoreApplied.code, 0, restoreApplied.stdout);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'outside sentinel\n', 'restore must not write through a swapped parent');
  });
});

test('migrate 24: every documented CLI flag parses', () => {
  const status = parseCliArgs(['--status']);
  assert.equal(status.status, true);
  assert.equal(parseCliArgs(['--human']).human, true);
  assert.deepEqual([...parseCliArgs(['--only', 'skills,rules,agents']).only].sort(), ['agents', 'rules', 'skills']);
  assert.equal(parseCliArgs(['--restore', '20260101-000000-000']).restore, '20260101-000000-000');
  const project = parseCliArgs(['--project', '.']);
  assert.equal(project.includeRepos, true, '--project must imply --include-repos');
  const agentsMode = parseCliArgs(['--agents-mode', 'convert']);
  assert.equal(agentsMode.includeAgents, true, '--agents-mode must imply --include-agents');
  assert.equal(parseCliArgs(['--json']).json, true);
  assert.equal(parseCliArgs(['--experimental-json-registry']).experimentalJsonRegistry, true);
  assert.equal(parseCliArgs(['--use-native-import']).useNativeImport, true);
  assert.throws(() => parseCliArgs(['--source-of-truth', 'claude']), /Unknown option/);
});

test('migrate 23: --human prints readable text and never JSON', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const human = runMigrateCli([
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--human',
    ]);
    assert.equal(human.code, 0, human.stdout);
    assert.equal(human.json, null, '--human output must not be JSON');
    assert.match(human.stdout, /Migration DRY-RUN complete/);
    assert.match(human.stdout, /Plan ID|plan_id|To apply after review/);
  });
});

test('migrate 25: allow rules that can start a shell, interpreter or command wrapper are refused', () => {
  const refused = [
    'Bash(b*)',
    'Bash(ba*)',
    'Bash(*sh:*)',
    'Bash(?ash *)',
    'Bash(/bin/b*)',
    'Bash(* -c *)',
    'Bash(c*d.exe /c *)',
    'Bash(sudo bash:*)',
    'Bash(sudo -u root bash)',
    'Bash(exec bash *)',
    'Bash(timeout 5 bash *)',
    'Bash(xargs sh *)',
    'Bash(sudo:*)',
    'Bash("bash" -c *)',
    'Bash(node:*)',
    'Bash(python *)',
    'PowerShell(iex *)',
    'command(regex:^b.*$)',
    'command(regex:^(?:sudo|doas) .*$)',
  ];
  for (const rule of refused) {
    const res = translateClaudePermissionRule(rule, 'allow');
    assert.equal(res.ok, false, `"${rule}" must be refused in allow`);
    assert.equal(res.blocked_wildcard, true, `"${rule}" must set blocked_wildcard`);
    assert.match(res.reason, /shell|interpreter|broad/i);
  }

  for (const rule of ['Bash(b*)', 'Bash(sudo bash:*)']) {
    assert.equal(translateClaudePermissionRule(rule, 'deny').ok, true, `"${rule}" still translates as deny`);
  }

  const translated = {
    'Bash(npm test:*)': 'command(regex:^npm test(?:[ \\t][^;&|`$<>(){}\\r\\n]*)?$)',
    'Bash(git status)': 'command(regex:^git status$)',
    'Bash(python -m pytest:*)': 'command(regex:^python -m pytest(?:[ \\t][^;&|`$<>(){}\\r\\n]*)?$)',
    'Bash(timeout 60 npm test)': 'command(regex:^timeout 60 npm test$)',
    'Bash(shellcheck *)': 'command(regex:^shellcheck(?:[ \\t][^;&|`$<>(){}\\r\\n]*)?$)',
  };
  for (const [rule, expected] of Object.entries(translated)) {
    assert.equal(translateClaudePermissionRule(rule, 'allow').rule, expected, rule);
  }

  const gci = translateClaudePermissionRule('PowerShell(Get-ChildItem *)', 'allow');
  const gciRe = new RegExp(gci.rule.slice('command(regex:'.length, -1));
  assert.equal(gciRe.test('Get-ChildItem -Force src'), true);
  assert.equal(gciRe.test('Get-ChildItem (Remove-Item x)'), false, 'PowerShell evaluates (...) inside arguments');
  assert.equal(gciRe.test('Get-ChildItem {x}'), false);
});

test('migrate 26: allow path rules with a .. segment are refused as escaping their base directory', () => {
  for (const rule of ['Edit(../sibling/**)', 'Read(src/../../secrets/*)', 'Write(./a/../../b)']) {
    const res = translateClaudePermissionRule(rule, 'allow', '/home/u/project/.claude');
    assert.equal(res.ok, false, `"${rule}" must be refused`);
    assert.equal(res.blocked_wildcard, true);
    assert.match(res.reason, /escaping base directory/);
    assert.equal(translateClaudePermissionRule(rule, 'allow').ok, false, `"${rule}" must be refused without a base`);
  }
  assert.equal(translateClaudePermissionRule('Edit(../sibling/**)', 'deny').rule, 'write_file(../sibling/**)');
  assert.equal(translateClaudePermissionRule('Edit(src/..config/*)', 'allow').rule, 'write_file(src/..config/*)');
});

test('migrate 27: --only mcp plans the user-scoped mcp_config.json and the claude-user manifest', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const res = runMigrateCli(['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--json', '--only', 'mcp']);
    assert.equal(res.code, 0, res.stdout);
    const files = res.json?.operations?.files_to_write || [];
    const claudeUserDir = path.join(fx.geminiConfigDir, 'plugins', 'claude-user');
    const mcpConfig = files.find((f) => f.category === 'mcp_servers');
    assert.ok(mcpConfig, '--only mcp must plan the claude-user mcp_config.json');
    assert.equal(mcpConfig.path, path.join(claudeUserDir, 'mcp_config.json'));
    assert.ok(
      files.some((f) => f.category === 'claude_user_plugin' && f.path === path.join(claudeUserDir, 'plugin.json')),
      'AGY needs the claude-user plugin.json to load mcp_config.json',
    );
    assert.equal(
      files.some((f) => f.category === 'mcp_launcher'),
      process.platform === 'win32',
      'the hidden launcher is planned on Windows only',
    );
    for (const file of files) {
      assert.ok(
        ['mcp_servers', 'mcp_launcher', 'claude_user_plugin', 'plugin_mcp', 'plugin_mcp_entry', 'plugin_mcp_support', 'claude_plugin']
          .includes(file.category),
        `--only mcp emitted ${file.category}`,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// Hidden stdio launcher (scripts/mcp-hidden.mjs), Windows only
// ---------------------------------------------------------------------------
const LAUNCHER = path.join(REPO_ROOT, 'scripts', 'mcp-hidden.mjs');
const windowsOnly = { skip: process.platform !== 'win32' && 'the launcher is only staged on Windows' };
const HOSTILE_ARGS = Object.freeze([
  'two words',
  'q"uote',
  'a"b c"d',
  'a&b',
  'p|q <r> s',
  '%PATH%',
  'x %PATH% y',
  '100%',
  'x^y',
  '(x)',
  '!PATH!',
  'trail\\',
  'dir with space\\',
  'a\\"b',
  'a\\%PATH%',
  '',
]);

function withLauncherFixture(fn) {
  return withTempDir(async (root) => {
    const dir = path.join(root, 'dir with space');
    fs.mkdirSync(dir);
    writeText(path.join(dir, 'argv.js'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
    writeText(path.join(dir, 'argvshim.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0argv.js" %*\r\n`);
    return fn(dir);
  });
}

function runLauncher(args, env = process.env) {
  return spawnSync(process.execPath, [LAUNCHER, ...args], {
    env,
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 20000,
  });
}

test('mcp-hidden passes arguments byte-identical to an executable whose path has a space', windowsOnly, async () => {
  await withLauncherFixture(async (dir) => {
    const nodeCopy = path.join(dir, 'node.exe');
    try {
      fs.linkSync(process.execPath, nodeCopy);
    } catch {
      fs.copyFileSync(process.execPath, nodeCopy);
    }
    const res = runLauncher([nodeCopy, path.join(dir, 'argv.js'), ...HOSTILE_ARGS]);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), HOSTILE_ARGS);
  });
});

test('mcp-hidden passes arguments byte-identical through a .cmd shim in a directory with a space', windowsOnly, async () => {
  await withLauncherFixture(async (dir) => {
    const byPath = runLauncher([path.join(dir, 'argvshim.cmd'), ...HOSTILE_ARGS]);
    assert.equal(byPath.status, 0, byPath.stderr);
    assert.deepEqual(JSON.parse(byPath.stdout), HOSTILE_ARGS);

    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
    env.PATH = `${dir};${process.env.PATH}`;
    const byName = runLauncher(['argvshim', 'two words', '%PATH%'], env);
    assert.equal(byName.status, 0, byName.stderr);
    assert.deepEqual(JSON.parse(byName.stdout), ['two words', '%PATH%'], 'a bare name resolves to the .cmd through PATHEXT');
  });
});

test('mcp-hidden refuses a line break in an argument to a batch file', windowsOnly, async () => {
  await withLauncherFixture(async (dir) => {
    for (const arg of ['a\nb', 'a\r\nb', 'a\rb']) {
      const res = runLauncher([path.join(dir, 'argvshim.cmd'), arg]);
      assert.equal(res.status, 1);
      assert.equal(res.stdout, '');
      assert.match(res.stderr, /line break/);
    }
  });
});

test('mcp-hidden propagates the exit code and reports a missing command', windowsOnly, () => {
  const exited = runLauncher([process.execPath, '-e', 'process.exit(7)']);
  assert.equal(exited.status, 7);
  const missing = runLauncher(['claude-agy-no-such-command']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /cannot find claude-agy-no-such-command/);
  const empty = runLauncher([]);
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /missing command/);
});
