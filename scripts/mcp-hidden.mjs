#!/usr/bin/env node
/**
 * Runs a stdio MCP server through a hidden cmd.exe so AGY's child processes do
 * not open console windows on Windows. Standard streams stay inherited, so the
 * MCP client still speaks to the real server directly.
 */
import { spawn } from 'node:child_process';

const [command, ...args] = process.argv.slice(2);
if (!command) {
  process.stderr.write('mcp-hidden: missing command\n');
  process.exit(1);
}

const quote = (value) => (/[\s"&|<>^]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
const commandLine = [command, ...args].map(quote).join(' ');
const child = spawn('cmd.exe', ['/d', '/s', '/c', commandLine], {
  stdio: 'inherit',
  windowsHide: true,
});

child.on('error', (err) => {
  process.stderr.write(`mcp-hidden: ${err.message}\n`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
