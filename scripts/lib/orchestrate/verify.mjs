// Verification commands for `task`: each one is a single program with
// arguments, parsed with the policy engine's POSIX tokenizer and run with
// shell: false. Command lists, pipes, redirections, substitutions, variable
// and glob expansion and environment assignments are refused, because no
// shell runs to give them meaning. On Windows, `npm` and `npx` run through
// the npm CLI script beside node.exe; other .cmd and .bat wrappers would
// need cmd.exe and are refused. When the task's runs are contained
// (`--contain bwrap`), each command runs under the same bubblewrap layout
// with the workspace writable; it gets the program's own installation, not
// tools installed elsewhere under the home directory.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CliError } from '../cli.mjs';
import { buildCleanEnv } from '../host-env.mjs';
import { killProcessTree } from '../process-tree.mjs';
import { parseCommandLine } from '../policy/index.mjs';
import { redactSecrets } from '../review.mjs';
import { getEnvCaseInsensitive } from '../util.mjs';

export const VERIFY_LIMITS = Object.freeze({
  maxCommandChars: 2000,
  defaultTimeoutSec: 600,
  maxTimeoutSec: 3600,
  maxOutputChars: 8000,
  maxCaptureBytes: 4 * 1024 * 1024,
  // How long to wait for the rest of the output once the command has exited
  // or was stopped. A process it left behind can hold the pipes open.
  outputGraceMs: 2000,
});
/** @type {NodeJS.Signals[]} */
const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/**
 * @typedef {object} VerifyResult
 * @property {string} command
 * @property {string[]} argv
 * @property {boolean} ok
 * @property {number|null} exit_code
 * @property {boolean} timed_out
 * @property {number} duration_ms
 * @property {string} output last part of stdout and stderr, redacted
 * @property {boolean} output_truncated
 * @property {string|null} error
 */

/**
 * Parse a verification command line into argv, or throw a usage error.
 * @param {string} line
 * @returns {string[]}
 */
export function parseVerifyCommand(line) {
  const refuse = (/** @type {string} */ why) => {
    throw new CliError(`Refused --verify "${line}": ${why}. Pass one program and its arguments; quote arguments and use forward slashes in paths.`);
  };
  if (typeof line !== 'string' || !line.trim()) refuse('empty command');
  if (line.length > VERIFY_LIMITS.maxCommandChars) refuse('command is too long');
  if (/[\0\r\n]/.test(line)) refuse('command contains a control character');
  const parsed = parseCommandLine(line, 'posix');
  if (parsed.unparseable) refuse(`cannot parse (${parsed.reasons.join(', ') || 'unsupported syntax'})`);
  if (parsed.hasChaining) refuse('command lists, pipes and background jobs need a shell');
  if (parsed.hasSubstitution) refuse('command substitution needs a shell');
  if (parsed.hasRedirection) refuse('redirection needs a shell');
  if (parsed.hasGrouping) refuse('groups and control flow need a shell');
  if (parsed.hasExpansion) refuse('variable, glob, tilde and brace expansion need a shell');
  if (parsed.commands.length !== 1) refuse('exactly one command is allowed');
  const cmd = parsed.commands[0];
  if (cmd.assignments.length > 0) refuse('environment assignments are not supported');
  if (cmd.argv.length === 0 || !cmd.argv[0]) refuse('no program given');
  return [...cmd.argv];
}

/**
 * The npm CLI script for `npm` or `npx` beside the running node.exe.
 * @param {string} name
 * @returns {string|null}
 */
function npmScript(name) {
  const script = name === 'npx' ? 'npx-cli.js' : 'npm-cli.js';
  const nodeDir = path.dirname(process.execPath);
  for (const candidate of [
    path.join(nodeDir, 'node_modules', 'npm', 'bin', script),
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', script),
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Find a program the way Windows would, but never in the working directory
 * for a bare name: libuv searches the current directory before PATH, which
 * would let a file the task wrote shadow the program. A name with a slash is
 * resolved against the working directory as written.
 * @param {string} program
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} env
 * @returns {string|null}
 */
function whichWindows(program, cwd, env) {
  const exts = String(getEnvCaseInsensitive(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const hasExt = /\.[^\\/.]+$/.test(program);
  const bases = /[\\/]/.test(program)
    ? [path.resolve(cwd, program)]
    : String(getEnvCaseInsensitive(env, 'PATH') || '').split(';')
      .filter((d) => d && path.isAbsolute(d))
      .map((d) => path.join(d, program));
  for (const base of bases) {
    for (const candidate of hasExt ? [base] : exts.map((e) => `${base}${e.toLowerCase()}`)) {
      try { if (fs.statSync(candidate).isFile()) return candidate; } catch {}
    }
  }
  return null;
}

/**
 * Program and arguments to spawn for a parsed command.
 * @param {string[]} argv
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} env
 * @param {NodeJS.Platform} [platform]
 * @returns {{file: string, args: string[]}}
 */
export function resolveVerifyProgram(argv, cwd, env, platform = process.platform) {
  const [program, ...rest] = argv;
  if (platform !== 'win32') return { file: program, args: rest };
  const lower = program.toLowerCase().replace(/\.cmd$/, '');
  if (lower === 'npm' || lower === 'npx') {
    const script = npmScript(lower);
    if (script) return { file: process.execPath, args: [script, ...rest] };
  }
  if (lower === 'node') return { file: process.execPath, args: rest };
  const found = whichWindows(program, cwd, env);
  if (!found) throw new CliError(`program not found: ${program}`);
  if (/\.(?:cmd|bat)$/i.test(found)) {
    throw new CliError(`Refused --verify program ${program}: it is a ${path.extname(found)} wrapper that needs cmd.exe; run the underlying program instead (for example node <script>).`);
  }
  return { file: found, args: rest };
}

/**
 * Absolute path of a program for a contained command: a path is taken
 * relative to the working directory, a bare name is looked up in the
 * absolute PATH entries.
 * @param {string} program
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function whichPosix(program, cwd, env) {
  if (program.includes('/')) return path.posix.resolve(cwd, program);
  for (const dir of String(getEnvCaseInsensitive(env, 'PATH') || '').split(':')) {
    if (!dir.startsWith('/')) continue;
    const candidate = path.posix.join(dir, program);
    try {
      if (fs.statSync(candidate).isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {}
  }
  throw new CliError(`program not found: ${program}`);
}

/**
 * Run one verification command.
 * @param {string} line
 * @param {string[]} argv
 * @param {{cwd: string, env?: NodeJS.ProcessEnv, timeoutSec?: number, maxOutputChars?: number, wrapSpawn?: import('../containment/index.mjs').SpawnWrapper | null}} opts
 * @returns {Promise<VerifyResult>}
 */
export function runVerifyCommand(line, argv, { cwd, env = buildCleanEnv(), timeoutSec = VERIFY_LIMITS.defaultTimeoutSec, maxOutputChars = VERIFY_LIMITS.maxOutputChars, wrapSpawn = null }) {
  const started = Date.now();
  return new Promise((resolve) => {
    /** @type {{command: string, args: string[], env: NodeJS.ProcessEnv}} */
    let launch;
    try {
      if (wrapSpawn) {
        const contained = wrapSpawn({ command: whichPosix(argv[0], cwd, env), prefixArgs: [], args: argv.slice(1), cwd, env });
        launch = { command: contained.command, args: contained.args, env: contained.env ?? env };
      } else {
        const target = resolveVerifyProgram(argv, cwd, env);
        launch = { command: target.file, args: target.args, env };
      }
    } catch (err) {
      resolve({ command: line, argv, ok: false, exit_code: null, timed_out: false, duration_ms: 0, output: '', output_truncated: false, error: err.message });
      return;
    }
    // Under containment the child is bubblewrap; killing it ends every
    // process in the sandbox. On POSIX the command leads its own process
    // group, and killProcessTree stops the group as a whole, so a timeout
    // also ends what the command started, even when that ignores SIGTERM.
    const ownGroup = process.platform !== 'win32';
    const child = spawn(launch.command, launch.args, { cwd, env: launch.env, shell: false, windowsHide: true, detached: ownGroup, stdio: ['ignore', 'pipe', 'pipe'] });
    /** @type {Buffer[]} */
    const chunks = [];
    let bytes = 0;
    let dropped = false;
    let timedOut = false;
    let settled = false;
    const collect = (/** @type {Buffer} */ chunk) => {
      chunks.push(chunk);
      bytes += chunk.length;
      while (bytes > VERIFY_LIMITS.maxCaptureBytes && chunks.length > 1) {
        bytes -= /** @type {Buffer} */ (chunks.shift()).length;
        dropped = true;
      }
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    /** @type {NodeJS.Timeout|undefined} */
    let graceTimer;
    const settleSoon = () => {
      clearTimeout(graceTimer);
      graceTimer = setTimeout(() => finish(child.exitCode, null), VERIFY_LIMITS.outputGraceMs);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      void killProcessTree(child).finally(settleSoon);
    }, Math.max(1, timeoutSec) * 1000);
    timer.unref?.();
    // A signal from the terminal reaches only this process's own group.
    const onStop = (/** @type {NodeJS.Signals} */ signal) => {
      for (const name of STOP_SIGNALS) process.off(name, onStop);
      try { process.kill(-(/** @type {number} */ (child.pid)), 'SIGKILL'); } catch {}
      process.kill(process.pid, signal);
    };
    if (ownGroup && child.pid) for (const name of STOP_SIGNALS) process.on(name, onStop);
    const finish = (/** @type {number|null} */ code, /** @type {string|null} */ error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      for (const name of STOP_SIGNALS) process.off(name, onStop);
      child.stdout.destroy();
      child.stderr.destroy();
      const all = redactSecrets(Buffer.concat(chunks).toString('utf8')).text;
      const truncated = dropped || all.length > maxOutputChars;
      const output = all.length > maxOutputChars ? all.slice(all.length - maxOutputChars) : all;
      resolve({
        command: line,
        argv,
        ok: !timedOut && error === null && code === 0,
        exit_code: code,
        timed_out: timedOut,
        duration_ms: Date.now() - started,
        output,
        output_truncated: truncated,
        error: timedOut ? `timed out after ${timeoutSec}s` : error,
      });
    };
    child.on('error', (/** @type {NodeJS.ErrnoException} */ err) => finish(null, err?.code === 'ENOENT' ? `program not found: ${argv[0]}` : (err?.message || String(err))));
    child.on('exit', () => {
      clearTimeout(timer);
      settleSoon();
    });
    child.on('close', (code) => finish(code, null));
  });
}

/**
 * Text that tells the agent which checks failed.
 * @param {VerifyResult[]} results
 * @returns {string}
 */
export function describeFailures(results) {
  return results
    .filter((r) => !r.ok)
    .map((r) => {
      const status = r.timed_out ? 'timed out' : r.error ? r.error : `exited with code ${r.exit_code}`;
      return `$ ${r.command}\n(${status})\n${r.output_truncated ? '...[earlier output omitted]...\n' : ''}${r.output.trimEnd()}`;
    })
    .join('\n\n');
}
