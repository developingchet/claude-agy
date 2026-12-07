import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  CONTEXT_MCP_ENV,
  CONTEXT_MCP_SCRIPT,
  encodeContextMcpEnv,
  isContextMcpToolCall,
  sessionMcpServers,
} from '../scripts/lib/context/mcp-launch.mjs';
import { SUPPORTED_VERSIONS, TOOLS, createContextServer } from '../scripts/lib/context/mcp-server.mjs';
import { openWorkspace } from '../scripts/lib/context/workspace-fs.mjs';
import { FAKE_GH_TOKEN, initGitRepo, makeTempDir, removeTempDir } from './helpers/agy-harness.mjs';

const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
};

function setup() {
  const dir = makeTempDir('claude-agy-mcp-');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  initGitRepo(repo, {
    'AGENTS.md': 'Keep functions short.\n',
    'src/app.js': 'export function main() {\n  return 42;\n}\n',
  });
  fs.writeFileSync(path.join(dir, 'outside.txt'), 'outside secret\n');
  fs.writeFileSync(path.join(repo, '.env'), 'API_KEY=1\n');
  const taskContext = path.join(dir, 'task-context.json');
  fs.writeFileSync(taskContext, JSON.stringify({ codeword: 'VIOLET-OTTER-7', token: FAKE_GH_TOKEN }));
  return { dir, repo, taskContext };
}

/** Start the stdio server and exchange newline-delimited JSON-RPC messages. */
function startServer(args) {
  const child = spawn(process.execPath, [CONTEXT_MCP_SCRIPT, ...args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let buf = '';
  const waiting = [];
  const queue = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const msg = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      if (waiting.length) waiting.shift()(msg);
      else queue.push(msg);
    }
  });
  const next = () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiting.push(r)));
  return {
    child,
    async request(msg) {
      child.stdin.write(`${typeof msg === 'string' ? msg : JSON.stringify(msg)}\n`);
      return next();
    },
    notify(msg) {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    },
    close() {
      child.stdin.end();
      return new Promise((r) => child.on('close', r));
    },
  };
}

test('stdio server answers the legacy initialize handshake, tools/list and tools/call', async () => {
  const { dir, repo, taskContext } = setup();
  const server = startServer(['--workspace', repo, '--task-context', taskContext]);
  try {
    const init = await server.request({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
    assert.equal(init.result.serverInfo.name, 'claude-agy-context');
    server.notify({ jsonrpc: '2.0', method: 'notifications/initialized' });

    const list = await server.request({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.deepEqual(list.result.tools.map((t) => t.name).sort(), ['get_diff', 'get_project_rules', 'get_task_context', 'read_file', 'search_files']);
    assert.equal(list.result.resultType, undefined);

    const read = await server.request({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'src/app.js' } } });
    assert.equal(read.result.isError, false);
    assert.match(read.result.content[0].text, /return 42;/);

    const rules = await server.request({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_project_rules', arguments: {} } });
    assert.match(rules.result.content[0].text, /## AGENTS\.md\nKeep functions short\./);

    const ctx = await server.request({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_task_context', arguments: {} } });
    assert.match(ctx.result.content[0].text, /VIOLET-OTTER-7/);
    assert.ok(!ctx.result.content[0].text.includes(FAKE_GH_TOKEN));

    const ping = await server.request({ jsonrpc: '2.0', id: 6, method: 'ping' });
    assert.deepEqual(ping.result, {});
  } finally {
    await server.close();
    removeTempDir(dir);
  }
});

test('stdio server refuses paths outside the workspace and credential files', async () => {
  const { dir, repo } = setup();
  const server = startServer(['--workspace', repo]);
  try {
    await server.request({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } });
    const call = (id, args) => server.request({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'read_file', arguments: args } });
    for (const [id, p] of [[2, '../outside.txt'], [3, path.join(dir, 'outside.txt')], [4, '.env'], [5, '.git/config']]) {
      const res = await call(id, { path: p });
      assert.equal(res.result.isError, true, `expected a refusal for ${p}`);
      assert.match(res.result.content[0].text, /outside the workspace|credential or private/);
      assert.ok(!res.result.content[0].text.includes('outside secret'));
    }
    const search = await server.request({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'search_files', arguments: { query: 'secret', path: '..' } } });
    assert.equal(search.result.isError, true);
    const nonString = await call(7, { path: 42 });
    assert.equal(nonString.result.isError, true);
  } finally {
    await server.close();
    removeTempDir(dir);
  }
});

test('stdio server reports parse errors, unknown methods and unknown tools', async () => {
  const { dir, repo } = setup();
  const server = startServer(['--workspace', repo]);
  try {
    const bad = await server.request('{not json');
    assert.equal(bad.error.code, -32700);
    assert.equal(bad.id, null);
    await server.request({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    const unknownMethod = await server.request({ jsonrpc: '2.0', id: 2, method: 'resources/list' });
    assert.equal(unknownMethod.error.code, -32601);
    const unknownTool = await server.request({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'write_file', arguments: {} } });
    assert.equal(unknownTool.error.code, -32602);
    const batch = await server.request([{ jsonrpc: '2.0', id: 4, method: 'ping' }]);
    assert.equal(batch.error.code, -32600);
  } finally {
    await server.close();
    removeTempDir(dir);
  }
});

test('modern requests carry their version in _meta and get resultType complete', () => {
  const { dir, repo } = setup();
  try {
    const server = createContextServer({ workspace: openWorkspace(repo), version: '9.9.9' });
    const discover = server.handle({ jsonrpc: '2.0', id: 'd', method: 'server/discover', params: { _meta: MODERN_META } });
    assert.equal(discover.result.resultType, 'complete');
    assert.deepEqual(discover.result.supportedVersions, [...SUPPORTED_VERSIONS]);
    assert.deepEqual(discover.result.capabilities, { tools: {} });
    assert.equal(discover.result._meta['io.modelcontextprotocol/serverInfo'].version, '9.9.9');

    const list = server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: MODERN_META } });
    assert.equal(list.result.resultType, 'complete');
    assert.equal(list.result.tools.length, TOOLS.length);

    const call = server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_files', arguments: { query: 'return 42' }, _meta: MODERN_META } });
    assert.equal(call.result.resultType, 'complete');
    assert.equal(call.result.structuredContent.matches[0].path, 'src/app.js');
    assert.equal(call.result.structuredContent.matches[0].line, 2);

    const unsupported = server.handle({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: { _meta: { ...MODERN_META, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } } });
    assert.equal(unsupported.error.code, -32022);
    assert.deepEqual(unsupported.error.data, { supported: [...SUPPORTED_VERSIONS], requested: '1900-01-01' });

    const noCaps = server.handle({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } });
    assert.equal(noCaps.error.code, -32602);

    const noMeta = server.handle({ jsonrpc: '2.0', id: 5, method: 'tools/list' });
    assert.equal(noMeta.error.code, -32602);

    assert.equal(server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  } finally {
    removeTempDir(dir);
  }
});

test('search_files refuses nested-quantifier regular expressions and skips private files', () => {
  const { dir, repo } = setup();
  try {
    const server = createContextServer({ workspace: openWorkspace(repo) });
    const call = (args) => server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_files', arguments: args, _meta: MODERN_META } }).result;
    assert.equal(call({ query: '(a+)+$', regex: true }).isError, true);
    const res = call({ query: 'API_KEY' });
    assert.equal(res.isError, false);
    assert.equal(res.structuredContent.matches.length, 0);
  } finally {
    removeTempDir(dir);
  }
});

test('get_diff returns the redacted working-tree diff and refuses unsafe base refs', () => {
  const { dir, repo } = setup();
  try {
    fs.appendFileSync(path.join(repo, 'src/app.js'), `// ${FAKE_GH_TOKEN}\n`);
    const server = createContextServer({ workspace: openWorkspace(repo) });
    const call = (args) => server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_diff', arguments: args, _meta: MODERN_META } }).result;
    const diff = call({});
    assert.equal(diff.isError, false);
    assert.match(diff.content[0].text, /\[REDACTED:GITHUB_TOKEN\]/);
    assert.ok(!diff.content[0].text.includes(FAKE_GH_TOKEN));
    assert.equal(call({ base: '--output=x' }).isError, true);
  } finally {
    removeTempDir(dir);
  }
});

test('sessionMcpServers attaches the server only for the run workspace', () => {
  const { dir, repo, taskContext } = setup();
  try {
    const value = encodeContextMcpEnv({ workspace: repo, taskContextFile: taskContext });
    const env = { [CONTEXT_MCP_ENV]: value };
    const servers = sessionMcpServers({ cwd: repo, env });
    assert.equal(servers.length, 1);
    assert.match(servers[0].name, /^claude-agy-context-[0-9a-f]{8}$/);
    assert.equal(servers[0].command, process.execPath);
    assert.deepEqual(servers[0].args, [CONTEXT_MCP_SCRIPT, '--workspace', repo, '--task-context', taskContext]);
    assert.deepEqual(servers[0].env, []);
    assert.deepEqual(sessionMcpServers({ cwd: dir, env }), []);
    assert.deepEqual(sessionMcpServers({ cwd: repo, env: {} }), []);
    assert.deepEqual(sessionMcpServers({ cwd: repo, env: { [CONTEXT_MCP_ENV]: '{broken' } }), []);
    assert.deepEqual(sessionMcpServers({ cwd: repo, env: { [CONTEXT_MCP_ENV]: encodeContextMcpEnv({ workspace: repo, taskContextFile: path.join(dir, 'missing.json') }) } }), []);
  } finally {
    removeTempDir(dir);
  }
});

test('isContextMcpToolCall matches only read-only tools of the attached server', () => {
  const attached = [{ name: 'claude-agy-context-0a1b2c3d', command: 'node', args: [], env: [] }];
  assert.equal(isContextMcpToolCall({ name: 'mcp_claude-agy-context-0a1b2c3d_read_file' }, attached), true);
  assert.equal(isContextMcpToolCall({ name: 'mcp_claude-agy-context-0a1b2c3d_write_file' }, attached), false);
  assert.equal(isContextMcpToolCall({ name: 'mcp_claude-agy-context_read_file' }, attached), false);
  assert.equal(isContextMcpToolCall({ name: 'mcp_claude-agy-context-ffffffff_read_file' }, attached), false);
  assert.equal(isContextMcpToolCall({ title: 'Run mcp_claude-agy-context-0a1b2c3d_read_file' }, attached), false);
  assert.equal(isContextMcpToolCall({ name: 'mcp_claude-agy-context-0a1b2c3d_read_file' }, []), false);
});

test('the stdio server exits with an error for a broad or missing workspace', async () => {
  const run = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [CONTEXT_MCP_SCRIPT, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let err = '';
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (code) => resolve({ code, err }));
  });
  const broad = await run(['--workspace', path.parse(process.cwd()).root]);
  assert.equal(broad.code, 1);
  assert.match(broad.err, /broad/);
  const missing = await run([]);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /--workspace/);
});
