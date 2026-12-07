#!/usr/bin/env node
// Read-only MCP server (stdio) for one workspace. Usage:
//   node context-mcp.mjs --workspace <dir> [--task-context <file>]
// Messages are newline-delimited JSON-RPC 2.0 on stdin and stdout;
// diagnostics go to stderr.

import fs from 'node:fs';
import { getPluginMetadata } from './lib/cli.mjs';
import { createContextServer } from './lib/context/mcp-server.mjs';
import { openWorkspace } from './lib/context/workspace-fs.mjs';
import { validateFilePath } from './lib/host-env.mjs';

const MAX_LINE_CHARS = 4 * 1024 * 1024;

/**
 * @param {string[]} argv
 * @returns {{workspace: string, taskContext: string|null}}
 */
function parseArgs(argv) {
  /** @type {string|null} */
  let workspace = null;
  /** @type {string|null} */
  let taskContext = null;
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${tok}`);
      i += 1;
      return argv[i];
    };
    if (tok === '--workspace') workspace = value();
    else if (tok === '--task-context') taskContext = value();
    else throw new Error(`unknown argument: ${tok}`);
  }
  if (!workspace) throw new Error('--workspace <dir> is required');
  return { workspace, taskContext };
}

function main() {
  let server;
  try {
    const args = parseArgs(process.argv.slice(2));
    const workspace = openWorkspace(args.workspace);
    /** @type {string|null} */
    let taskContextFile = null;
    if (args.taskContext) {
      taskContextFile = validateFilePath(args.taskContext, '--task-context');
      if (!fs.statSync(taskContextFile).isFile()) throw new Error('--task-context is not a file');
    }
    const meta = /** @type {{version: string}} */ (/** @type {unknown} */ (getPluginMetadata()));
    server = createContextServer({ workspace, taskContextFile, version: meta.version });
  } catch (err) {
    process.stderr.write(`context-mcp: ${err?.message || String(err)}\n`);
    process.exitCode = 1;
    return;
  }

  const send = (/** @type {object|null} */ reply) => {
    if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
  };
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      send(server.handleLine(line));
      nl = buf.indexOf('\n');
    }
    if (buf.length > MAX_LINE_CHARS) {
      buf = '';
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: message too large' } });
    }
  });
  process.stdin.on('end', () => {
    if (buf.trim()) send(server.handleLine(buf));
  });
}

main();
