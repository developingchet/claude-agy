#!/usr/bin/env node
// Capability canary: probes every installed CLI with version and help commands
// only, compares the result with the committed baseline and reports drift as
// JSON. --turns adds one live read-only AGY turn on the cheapest model, which
// spends quota; nothing else here does. --print-schedule prints the command
// that would run the canary daily; the canary never installs it.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { probeAllCapabilities, probeContainmentReadiness } from './lib/capabilities.mjs';
import { CliError, EXIT, emitJson, fail, stripFormatFlags } from './lib/cli.mjs';
import { BASELINE_FILE, compareAll, loadBaseline, mergeBaseline, writeBaseline } from './lib/compat/drift.mjs';
import { runCanaryTurn } from './lib/compat/live-turn.mjs';
import { buildScheduleCommand, parseScheduleTime } from './lib/compat/schedule.mjs';
import { resolveCacheDirForIo, validateFilePath } from './lib/host-env.mjs';
import { atomicWriteFile } from './lib/journal.mjs';
import { PROVIDER_IDS } from './lib/providers/index.mjs';
import { realPathSafe } from './lib/util.mjs';

export const USAGE = `Usage: node scripts/canary.mjs [options]

Probes agy, codex, gemini, copilot and opencode with --version and help
commands only, and compares their capabilities with the committed baseline.

Options:
  --only <ids>         Comma-separated CLIs to probe (default: all)
  --baseline <file>    Baseline to compare with or update (default: scripts/lib/compat/baseline.json)
  --update-baseline    Record the installed CLIs' capabilities as the new baseline
  --strict             Exit non-zero on any drift, not only on drift that breaks a requirement
  --turns              Also run one read-only AGY turn on gemini-4-hydrogen-low (spends quota)
  --output <file>      Also write the JSON report to this file
  --print-schedule     Print the command that runs the canary daily (installs nothing)
  --at <HH:MM>         Time of day for --print-schedule (default 09:00)
  --pretty, --compact  JSON formatting

Exit codes: 0 no breaking drift; 1 usage error; 16 a CLI no longer meets a
requirement the baseline met; 2 drift under --strict, or a failed --turns turn
(its own exit code when the wrapper reported one).
`;

/**
 * @typedef {object} CanaryOptions
 * @property {string[] | null} only
 * @property {string} baseline
 * @property {boolean} updateBaseline
 * @property {boolean} strict
 * @property {boolean} turns
 * @property {string | null} output
 * @property {boolean} printSchedule
 * @property {{ hour: number, minute: number } | null} at
 * @property {boolean} pretty
 * @property {boolean} help
 */

/**
 * @param {string[]} argv
 * @returns {CanaryOptions}
 */
export function parseCanaryArgs(argv) {
  const { args, pretty } = stripFormatFlags(argv, Boolean(process.stdout.isTTY));
  /** @type {CanaryOptions} */
  const opts = {
    only: null, baseline: BASELINE_FILE, updateBaseline: false, strict: false, turns: false,
    output: null, printSchedule: false, at: null, pretty, help: false,
  };
  /** @param {number} i @param {string} flag */
  const value = (i, flag) => {
    const v = args[i + 1];
    if (v === undefined || v.startsWith('--')) fail(`${flag} requires a value`);
    return v;
  };
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    switch (tok) {
      case '--only': {
        const ids = value(i, tok).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
        const unknown = ids.filter((id) => !PROVIDER_IDS.includes(id));
        if (ids.length === 0 || unknown.length > 0) fail(`--only expects ids from ${PROVIDER_IDS.join(', ')}; got "${args[i + 1]}"`);
        opts.only = [...new Set(ids)];
        i += 1;
        break;
      }
      case '--baseline': opts.baseline = validateFilePath(value(i, tok), '--baseline'); i += 1; break;
      case '--output': opts.output = validateFilePath(value(i, tok), '--output'); i += 1; break;
      case '--at': opts.at = parseScheduleTime(value(i, tok)); i += 1; break;
      case '--update-baseline': opts.updateBaseline = true; break;
      case '--strict': opts.strict = true; break;
      case '--turns': opts.turns = true; break;
      case '--print-schedule': opts.printSchedule = true; break;
      case '--help': case '-h': opts.help = true; break;
      default: fail(`Unknown canary argument: ${tok}`);
    }
  }
  if (opts.turns && (opts.updateBaseline || opts.printSchedule)) {
    fail('--turns cannot be combined with --update-baseline or --print-schedule');
  }
  if (opts.updateBaseline && opts.printSchedule) fail('--update-baseline cannot be combined with --print-schedule');
  if (opts.at && !opts.printSchedule) fail('--at is only used with --print-schedule');
  return opts;
}

/**
 * @param {CanaryOptions} opts
 * @param {Record<string, string | undefined>} env
 */
function printSchedule(opts, env) {
  let output = opts.output;
  if (!output) {
    const cacheDir = resolveCacheDirForIo(env);
    if (!cacheDir) fail('--print-schedule needs --output <file> when no cache directory is configured');
    output = path.join(cacheDir, 'canary-report.json');
  }
  const schedule = buildScheduleCommand({
    at: opts.at ?? undefined,
    output,
    pathEnv: process.platform === 'win32' ? undefined : env.PATH,
  });
  process.stdout.write(`${schedule.command}\n\n${schedule.note}\n`);
  return EXIT.SUCCESS;
}

/**
 * @param {CanaryOptions} opts
 * @param {Record<string, string | undefined>} env
 * @param {Date} now
 */
function updateBaseline(opts, env, now) {
  const loaded = loadBaseline(opts.baseline);
  if (!loaded.ok) fail(loaded.error);
  const records = probeAllCapabilities({ env, only: opts.only });
  const { baseline, updated, kept } = mergeBaseline(loaded.baseline, records, {
    recordedAt: now.toISOString().slice(0, 10),
    platform: process.platform,
  });
  writeBaseline(baseline, opts.baseline);
  const notInstalled = Object.values(records).filter((r) => !r.installed).map((r) => r.id);
  return {
    ok: true,
    status: 'BASELINE_UPDATED',
    exit_code: EXIT.SUCCESS,
    baseline: opts.baseline,
    updated,
    kept,
    not_installed: notInstalled,
    next: 'Run node scripts/gen-compat.mjs to regenerate docs/compatibility.md.',
  };
}

/**
 * @param {CanaryOptions} opts
 * @param {Record<string, string | undefined>} env
 * @param {Date} now
 */
function checkDrift(opts, env, now) {
  const loaded = loadBaseline(opts.baseline);
  if (!loaded.ok) fail(loaded.error);
  const records = probeAllCapabilities({ env, only: opts.only });
  const comparison = compareAll(loaded.baseline, records);
  const turn = opts.turns ? runCanaryTurn({ env }) : null;
  /** @type {number} */
  let exitCode = EXIT.SUCCESS;
  if (comparison.status === 'BREAKING_DRIFT') exitCode = EXIT.CLI_FLAG_ERROR;
  else if (turn && !turn.ok) exitCode = turn.exit_code || EXIT.AGY_FAILED;
  else if (opts.strict && comparison.status === 'DRIFT') exitCode = EXIT.AGY_FAILED;
  return {
    ok: exitCode === EXIT.SUCCESS,
    status: comparison.status,
    exit_code: exitCode,
    checked_at: now.toISOString(),
    platform: process.platform,
    baseline: { file: opts.baseline, exists: loaded.exists },
    breaking: comparison.breaking,
    clis: comparison.clis,
    containment: probeContainmentReadiness({ env }),
    turn,
    current: records,
  };
}

/**
 * Runs the canary and returns its exit code.
 *
 * @param {string[]} argv
 * @param {{ env?: Record<string, string | undefined>, now?: Date }} [ctx]
 * @returns {number}
 */
export function runCanary(argv, ctx = {}) {
  const env = ctx.env ?? process.env;
  const now = ctx.now ?? new Date();
  let pretty = Boolean(process.stdout.isTTY);
  try {
    const opts = parseCanaryArgs(argv);
    pretty = opts.pretty;
    if (opts.help) {
      process.stdout.write(USAGE);
      return EXIT.SUCCESS;
    }
    if (opts.printSchedule) return printSchedule(opts, env);
    const report = opts.updateBaseline ? updateBaseline(opts, env, now) : checkDrift(opts, env, now);
    if (opts.output) atomicWriteFile(opts.output, `${JSON.stringify(report, null, 2)}\n`);
    emitJson(report, pretty);
    return report.exit_code;
  } catch (err) {
    const exitCode = err instanceof CliError ? err.exitCode : EXIT.AGY_FAILED;
    const status = err instanceof CliError ? err.status : 'AGY_FAILED';
    emitJson({ ok: false, status, exit_code: exitCode, error: err instanceof Error ? err.message : String(err) }, pretty);
    return exitCode;
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  /** @param {string} p */
  const real = (p) => { try { return realPathSafe(p); } catch { return path.resolve(p); } };
  const self = real(fileURLToPath(import.meta.url));
  const invoked = real(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === invoked.toLowerCase() : self === invoked;
}

if (isMainModule()) {
  process.exitCode = runCanary(process.argv.slice(2));
}
