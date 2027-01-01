// Drift guard: scripts/hook-bridge.mjs stays standalone (zero relative imports)
// so migration can copy it anywhere. Assert that its tool, event, and prefix
// maps match the shared schema in scripts/lib/agy-schema.mjs.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CLAUDE_EVENTS,
  DEFAULT_SERVER_PREFIX_MAP,
  mapAgyToolCall,
} from '../scripts/hook-bridge.mjs';
import {
  DEFAULT_SERVER_PREFIX_MAP as GUARD_DEFAULT_SERVER_PREFIX_MAP,
  GUARD_AGY_TOOLS,
} from '../scripts/permission-guard.mjs';
import {
  AGY_BUILTIN_TOOLS,
  AGY_DEFAULT_SERVER_PREFIX_MAP,
  AGY_EVENT_FOR_CLAUDE,
  AGY_TO_CLAUDE_TOOL_MAP,
  CLAUDE_TO_AGY_TOOL_MAP,
  formatPluginMcpServer,
  normalizePluginPrefix,
} from '../scripts/lib/agy-schema.mjs';

test('hook-bridge default prefix map and events match agy-schema', () => {
  assert.deepEqual(DEFAULT_SERVER_PREFIX_MAP, AGY_DEFAULT_SERVER_PREFIX_MAP);
  assert.deepEqual(GUARD_DEFAULT_SERVER_PREFIX_MAP, AGY_DEFAULT_SERVER_PREFIX_MAP);
  assert.deepEqual([...GUARD_AGY_TOOLS].sort(), [...AGY_BUILTIN_TOOLS].sort());
  assert.deepEqual([...CLAUDE_EVENTS].sort(), Object.keys(AGY_EVENT_FOR_CLAUDE).sort());
  assert.equal(formatPluginMcpServer('claude-user', 'demo'), 'claude-user_demo');
  assert.deepEqual(normalizePluginPrefix('claude-user_demo'), { ok: true, server: 'demo' });
});

test('hook-bridge maps every built-in AGY tool listed in agy-schema', () => {
  const sampleCalls = {
    run_command: { CommandLine: 'echo ok' },
    read_file: { Path: '/tmp/a.txt' },
    write_file: { Path: '/tmp/a.txt', Content: 'hi' },
    edit_file: { Path: '/tmp/a.txt', Target: 'a', Replacement: 'b' },
    notebook_edit: { Path: '/tmp/a.ipynb' },
    search_web: { query: 'node test' },
    invoke_subagent: { Prompt: 'Check tests' },
    grep_search: { Query: 'TODO' },
    find_by_name: { Pattern: '*.mjs' },
    list_dir: { DirectoryPath: '/tmp' },
    read_url_content: { Url: 'https://example.com' },
    call_mcp_tool: { ServerName: 'claude-user_demo', ToolName: 'ping', Arguments: {} },
  };

  assert.deepEqual(Object.keys(sampleCalls).sort(), [...AGY_BUILTIN_TOOLS].sort());
  for (const [agyName, args] of Object.entries(sampleCalls)) {
    const mapped = mapAgyToolCall({ name: agyName, args });
    assert.equal(mapped.ok, true, `${agyName}: ${JSON.stringify(mapped)}`);
    const expected = AGY_TO_CLAUDE_TOOL_MAP[agyName];
    if (agyName === 'call_mcp_tool') {
      assert.equal(mapped.toolName, 'mcp__demo__ping');
    } else {
      assert.equal(mapped.toolName, expected, `${agyName} -> ${expected}`);
    }
  }

  for (const [claudeName, agyName] of Object.entries(CLAUDE_TO_AGY_TOOL_MAP)) {
    assert.ok(AGY_BUILTIN_TOOLS.includes(agyName), `${claudeName} maps to unknown AGY tool ${agyName}`);
  }
});
