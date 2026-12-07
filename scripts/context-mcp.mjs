#!/usr/bin/env node
// Read-only MCP server (stdio) for one workspace. Usage:
//   node context-mcp.mjs --workspace <dir> [--task-context <file> --task-context-sha256 <hex>]
// The task context is served only while the file still has the SHA-256
// given with it.
// Messages are newline-delimited JSON-RPC 2.0 on stdin and stdout;
// diagnostics go to stderr.

import fs from 'node:fs';
import { getPluginMetadata } from './lib/cli.mjs';
import { createContextServer } from './lib/context/mcp-server.mjs';
import { assertNotPrivateFile, openWorkspace } from './lib/context/workspace-fs.mjs';
import { validateFilePath } from './lib/host-env.mjs';

const MAX_LINE_CHARS = 4 * 1024 * 1024;

/**
 * @param {string[]} argv
 * @returns {{workspace: string, taskContext: string|null, taskContextSha256: string|null}}
 */
function parseArgs(argv) {
  /** @type {string|null} */
  let workspace = null;
  /** @type {string|null} */
  let taskContext = null;
  /** @type {string|null} */
  let taskContextSha256 = null;
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${tok}`);
      i += 1;
      return argv[i];
    };
    if (tok === '--workspace') workspace = value();
    else if (tok === '--task-context') taskContext = value();
    else if (tok === '--task-context-sha256') taskContextSha256 = value();
    else throw new Error(`unknown argument: ${tok}`);
  }
  if (!workspace) throw new Error('--workspace <dir> is required');
  if ((taskContext === null) !== (taskContextSha256 === null)) throw new Error('--task-context and --task-context-sha256 go together');
  if (taskContextSha256 !== null && !/^[0-9a-f]{64}$/.test(taskContextSha256)) throw new Error('--task-context-sha256 must be 64 lowercase hex digits');
  return { workspace, taskContext, taskContextSha256 };
}

function main() {
  let server;
  try {
    const args = parseArgs(process.argv.slice(2));
    const workspace = openWorkspace(args.workspace);
    /** @type {string|null} */
    let taskContextFile = null;
    if (args.taskContext) {
      taskContextFile = assertNotPrivateFile(validateFilePath(args.taskContext, '--task-context'), '--task-context');
      const st = fs.lstatSync(taskContextFile);
      if (!st.isFile()) throw new Error('--task-context is not a regular file');
    }
    const meta = /** @type {{version: string}} */ (/** @type {unknown} */ (getPluginMetadata()));
    server = createContextServer({ workspace, taskContextFile, taskContextSha256: args.taskContextSha256, version: meta.version });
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
