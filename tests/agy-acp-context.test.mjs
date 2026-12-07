import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { CONTEXT_MCP_ENV, encodeContextMcpEnv, hashTaskContextFile } from '../scripts/lib/context/mcp-launch.mjs';
import { runWrapperAsync, withTempDir, writePromptFile } from './helpers/agy-harness.mjs';

function setupRules(dir, permissions) {
  const cfg = path.join(dir, 'claude-config');
  fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({ permissions }), 'utf8');
  return { CLAUDE_CONFIG_DIR: cfg, ProgramData: path.join(dir, 'no-managed') };
}

async function acpRun(dir, ws, steps, extraArgs = [], extraEnv = {}) {
  const promptPath = writePromptFile(dir, 'Context task.');
  const rec = path.join(dir, `rec-${Math.random().toString(36).slice(2)}.json`);
  const res = await runWrapperAsync(
    ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', ws, '--no-git-diff', ...extraArgs],
    { env: { FAKE_AGY_SCENARIO: 'acp_client', FAKE_AGY_ACP_STEPS: JSON.stringify(steps), FAKE_AGY_ACP_STEP_GAP_MS: '20', FAKE_AGY_RECORD_FILE: rec, ...extraEnv } },
  );
  return { ...res, record: fs.existsSync(rec) ? JSON.parse(fs.readFileSync(rec, 'utf8')) : null };
}

function makeWorkspace(dir) {
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws);
  fs.writeFileSync(path.join(ws, 'notes.txt'), 'notes');
  fs.writeFileSync(path.join(ws, 'secret.txt'), 'secret');
  return ws;
}

test('Auto mode allows the attached context server once and rejects a server it did not attach', async () => {
  await withTempDir(async (dir) => {
    const ws = makeWorkspace(dir);
    const res = await acpRun(dir, ws, [
      { type: 'mcp', server: 'attached', tool: 'read_file', path: 'notes.txt' },
      { type: 'mcp', server: 'claude-agy-context-00000000', tool: 'read_file', path: 'notes.txt' },
      { type: 'mcp', server: 'attached', tool: 'write_file', path: 'notes.txt' },
    ], [], { [CONTEXT_MCP_ENV]: encodeContextMcpEnv({ workspace: ws }) });
    const names = res.record.acp.mcpServerNames;
    assert.equal(names.length, 1, JSON.stringify(res.record.acp));
    assert.match(names[0], /^claude-agy-context-[0-9a-f]{8}$/);
    assert.deepEqual(res.record.acp.permissionDecisions.map((o) => o.optionId), ['allow', 'deny', 'deny']);
  });
});

test('a context variable for another workspace attaches nothing', async () => {
  await withTempDir(async (dir) => {
    const ws = makeWorkspace(dir);
    const other = path.join(dir, 'other');
    fs.mkdirSync(other);
    const res = await acpRun(dir, ws, [
      { type: 'mcp', server: 'attached', tool: 'read_file', path: 'notes.txt' },
    ], [], { [CONTEXT_MCP_ENV]: encodeContextMcpEnv({ workspace: other }) });
    assert.deepEqual(res.record.acp.mcpServerNames, []);
    assert.deepEqual(res.record.acp.permissionDecisions.map((o) => o.optionId), ['deny']);
  });
});

test("a context variable naming a file outside the task's own directory attaches nothing", async () => {
  await withTempDir(async (dir) => {
    const ws = makeWorkspace(dir);
    const secret = path.join(ws, 'secret.txt');
    const res = await acpRun(dir, ws, [
      { type: 'mcp', server: 'attached', tool: 'get_task_context' },
    ], [], { [CONTEXT_MCP_ENV]: JSON.stringify({ workspace: ws, task_context: secret, task_context_sha256: hashTaskContextFile(secret) }) });
    assert.deepEqual(res.record.acp.mcpServerNames, []);
    assert.deepEqual(res.record.acp.permissionDecisions.map((o) => o.optionId), ['deny']);
  });
});

test('client enforcement judges context-server file reads by the Read rules', async () => {
  await withTempDir(async (dir) => {
    const ws = makeWorkspace(dir);
    const env = {
      ...setupRules(dir, { allow: ['Read(notes.txt)'], deny: ['Read(secret.txt)'] }),
      [CONTEXT_MCP_ENV]: encodeContextMcpEnv({ workspace: ws }),
    };
    const res = await acpRun(dir, ws, [
      { type: 'mcp', server: 'attached', tool: 'get_task_context' },
      { type: 'mcp', server: 'attached', tool: 'read_file', path: 'notes.txt' },
      { type: 'mcp', server: 'attached', tool: 'read_file', path: 'secret.txt' },
    ], ['--enforce', 'client'], env);
    assert.deepEqual(res.record.acp.permissionDecisions.map((o) => o.optionId), ['allow', 'allow', 'deny'], JSON.stringify(res.json));
    const denied = res.json.policy_decisions.find((d) => d.decision === 'deny');
    assert.equal(denied.rule, 'Read(secret.txt)');
  });
});
