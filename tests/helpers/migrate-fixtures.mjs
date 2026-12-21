// Shared fixtures and runners for the migration test files.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const MIGRATE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'migrate.mjs');

export function makeTempDir(prefix = 'claude-agy-migrate-test-') {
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

export function writeText(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

export function writeJson(filePath, obj) {
  writeText(filePath, `${JSON.stringify(obj, null, 2)}\n`);
}

export function walkFiles(dir) {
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

export function runMigrateCli(args, extraEnv = null) {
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

export function fixtureArgs(fx, ...flags) {
  return ['--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--json', ...flags];
}

// Run a dry-run, then the apply it describes, and return both results.
export function dryRunAndApply(args, extraEnv = null) {
  const dry = runMigrateCli(args, extraEnv);
  assert.equal(dry.code, 0, dry.stdout);
  const applied = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id], extraEnv);
  assert.equal(applied.code, 0, applied.stdout);
  return { dry: dry.json, applied: applied.json };
}

// The manifest key a migration run with --home <homeDir> creates.
export function manifestKeyFile(homeDir) {
  return process.platform === 'win32'
    ? path.join(homeDir, 'AppData', 'Local', 'claude-agy', 'migrate', 'manifest.key')
    : path.join(homeDir, '.local', 'state', 'claude-agy', 'migrate', 'manifest.key');
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => [key, canonical(value[key])]));
  }
  return value;
}

// HMAC-SHA256 of a parsed manifest without its integrity field, computed
// independently of the migration code.
export function manifestMac(homeDir, manifest) {
  const key = Buffer.from(fs.readFileSync(manifestKeyFile(homeDir), 'utf8').trim(), 'hex');
  const { integrity: _unused, ...body } = manifest;
  return crypto.createHmac('sha256', key).update(JSON.stringify(canonical(body)), 'utf8').digest('hex');
}

// Write a manifest signed with the home's manifest key, as an apply would.
export function writeSignedManifest(filePath, homeDir, manifest) {
  const { integrity: _unused, ...body } = manifest;
  writeJson(filePath, { ...body, integrity: { algorithm: 'hmac-sha256', mac: manifestMac(homeDir, body) } });
}

/**
 * Builds a realistic synthetic Claude Code + Antigravity home layout in temp dirs.
 * `localServers` are MCP servers in local scope for repoNormal.
 */
export function buildSyntheticFixture(root, { localServers } = {}) {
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
      [repoNormal]: { hasTrustDialogAccepted: true, mcpServers: localServers },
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
