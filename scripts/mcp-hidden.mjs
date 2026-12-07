#!/usr/bin/env node
/**
 * Starts a stdio MCP server with windowsHide so AGY's child processes do not
 * open console windows on Windows. Standard streams stay inherited, so the MCP
 * client still speaks to the real server directly.
 *
 * Usage: node mcp-hidden.mjs <command> [args...]
 *
 * The command is spawned directly (shell: false) and Node quotes each argument.
 * On Windows a bare name is looked up on PATH with PATHEXT, never in the working
 * directory. Batch files (.cmd/.bat, such as npx.cmd) cannot be spawned without
 * cmd.exe, so they run through `cmd.exe /d /v:off /s /c` with every token quoted
 * for cmd; arguments that contain a line break are refused there, because cmd
 * ends the command at the first one.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [command, ...args] = process.argv.slice(2);
if (!command) fail('missing command');

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  process.stderr.write(`mcp-hidden: ${message}\n`);
  process.exit(1);
}

function isFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function resolveWindowsCommand(name) {
  const exts = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const ext = path.extname(name);
  const names = ext ? [name, ...exts.map((e) => name + e)] : exts.map((e) => name + e);
  const dirs = /[\\/:]/.test(name)
    ? ['']
    : (process.env.PATH || '').split(';').map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter((d) => path.isAbsolute(d));
  for (const dir of dirs) {
    for (const candidate of names) {
      const full = path.resolve(dir, candidate);
      if (isFile(full)) return full;
    }
  }
  return null;
}

// Quotes one token for a `cmd /s /c "..."` line that starts a batch file whose
// arguments reach a program through %*. `""` keeps cmd's quote state in step
// with the program's parser, so &, |, <, >, ^ and ( ) stay literal; each % is
// written as "^%" (close quote, escaped %, reopen) so %VAR% is never expanded;
// backslashes that end up before a quote are doubled for the program's parser.
function quoteForCmd(value) {
  let out = '';
  let backslashes = 0;
  for (const ch of value) {
    if (ch === '\\') {
      backslashes += 1;
      out += ch;
      continue;
    }
    if (ch === '"') out += `${'\\'.repeat(backslashes)}""`;
    else if (ch === '%') out += `${'\\'.repeat(backslashes)}"^%"`;
    else out += ch;
    backslashes = 0;
  }
  const needsQuotes = value === '' || /[^A-Za-z0-9#$*+\-./:?@\\_]/.test(value);
  return needsQuotes ? `"${out}${'\\'.repeat(backslashes)}"` : out;
}

let file = command;
let argv = args;
/** @type {import('node:child_process').SpawnOptions} */
let spawnOptions = { stdio: 'inherit', windowsHide: true, shell: false };
if (process.platform === 'win32') {
  const resolved = resolveWindowsCommand(command);
  if (!resolved) fail(`cannot find ${command} on PATH`);
  file = resolved;
  if (/\.(?:cmd|bat)$/i.test(resolved)) {
    if ([resolved, ...args].some((token) => /[\r\n]/.test(token))) {
      fail(`refusing a line break in an argument to batch file ${resolved}`);
    }
    const line = [resolved, ...args].map(quoteForCmd).join(' ');
    file = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    argv = ['/d', '/v:off', '/s', '/c', `"${line}"`];
    spawnOptions = { ...spawnOptions, windowsVerbatimArguments: true };
  }
}

const child = spawn(file, argv, spawnOptions);

child.on('error', (err) => fail(err.message));
child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
