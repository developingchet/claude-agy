#!/usr/bin/env node
// Mutation testing without dependencies: copies the repository to a temporary
// directory, applies one source mutation at a time to the target module there,
// and runs the test command against the copy. A mutant the tests fail on is
// killed; one they pass on survived and marks behaviour no test pins down.
// The working tree is never modified.
//
// Usage:
//   node scripts/mutate.mjs --file scripts/lib/permissions.mjs \
//     --test "node --test --test-concurrency=1 tests/agy-permissions.test.mjs" \
//     [--max 40] [--seed 1] [--timeout 120000] [--operators comparison,logical] \
//     [--min-score 60] [--json report.json] [--keep-temp]
//
// Exit codes: 0 done (score at or above --min-score), 1 score below
// --min-score, 2 usage error, a failing baseline or a tool failure.

import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { findMutations, OPERATORS, applyEdits, sample, splitCommand } from './mutate-operators.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const COPY_EXCLUDES = new Set(['.git', 'node_modules', '.serena', '.claude', '.gemini', '.agents', 'coverage']);

function usage(message) {
  if (message) console.error(`mutate: ${message}`);
  console.error('Usage: node scripts/mutate.mjs --file <module> --test "<command>" [--max N] [--seed N] [--timeout ms] [--operators a,b] [--min-score N] [--json <file>] [--keep-temp]');
  process.exit(2);
}

function parseArgs(argv) {
  const options = { file: '', test: '', max: 40, seed: 1, timeout: 120000, operators: OPERATORS, minScore: 0, json: '', keepTemp: false };
  const takeValue = (i, name) => {
    if (i + 1 >= argv.length) usage(`${name} needs a value`);
    return argv[i + 1];
  };
  const takeInt = (i, name, min) => {
    const value = Number(takeValue(i, name));
    if (!Number.isInteger(value) || value < min) usage(`${name} must be an integer of at least ${min}`);
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--file') options.file = takeValue(i++, arg);
    else if (arg === '--test') options.test = takeValue(i++, arg);
    else if (arg === '--max') options.max = takeInt(i++, arg, 1);
    else if (arg === '--seed') options.seed = takeInt(i++, arg, 0);
    else if (arg === '--timeout') options.timeout = takeInt(i++, arg, 1000);
    else if (arg === '--min-score') options.minScore = takeInt(i++, arg, 0);
    else if (arg === '--json') options.json = takeValue(i++, arg);
    else if (arg === '--keep-temp') options.keepTemp = true;
    else if (arg === '--operators') {
      const names = takeValue(i++, arg).split(',').map((name) => name.trim()).filter(Boolean);
      const unknown = names.filter((name) => !OPERATORS.includes(name));
      if (unknown.length > 0) usage(`unknown operator(s): ${unknown.join(', ')}; known: ${OPERATORS.join(', ')}`);
      options.operators = names;
    } else if (arg === '--help' || arg === '-h') usage('');
    else usage(`unknown argument ${arg}`);
  }
  if (!options.file) usage('--file is required');
  if (!options.test) usage('--test is required');
  return options;
}

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', shell: false });
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
}

function runCommand(argv, cwd, timeoutMs) {
  return new Promise((resolveRun) => {
    const started = Date.now();
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const collect = (chunk) => {
      output = (output + chunk.toString()).slice(-8192);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolveRun({ code: null, timedOut: false, output: err.message, ms: Date.now() - started });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveRun({ code, timedOut, output, ms: Date.now() - started });
    });
  });
}

function copyRepository() {
  const dir = mkdtempSync(join(tmpdir(), 'claude-agy-mutate-'));
  cpSync(ROOT, dir, {
    recursive: true,
    filter: (source) => {
      const rel = relative(ROOT, source);
      return rel === '' || !COPY_EXCLUDES.has(rel.split(sep)[0]);
    },
  });
  return dir;
}

function syntaxOk(file) {
  return spawnSync(process.execPath, ['--check', file], { stdio: 'ignore', shell: false }).status === 0;
}

const toPosix = (p) => p.split(sep).join('/');

async function runMutants(options, argv, rel, original, chosen) {
  const workDir = copyRepository();
  const workFile = join(workDir, rel);
  const results = [];
  try {
    const baseline = await runCommand(argv, workDir, options.timeout);
    if (baseline.code !== 0) {
      const how = baseline.timedOut ? 'timed out' : `exit ${baseline.code}`;
      throw new Error(`the test command fails on the unmutated copy (${how}):\n${baseline.output}`);
    }
    console.log(`mutate: baseline passed in ${(baseline.ms / 1000).toFixed(1)}s; timeout per mutant ${options.timeout} ms`);

    for (const [n, mutation] of chosen.entries()) {
      let status;
      let ms = 0;
      try {
        writeFileSync(workFile, applyEdits(original, mutation.edits));
        if (!syntaxOk(workFile)) {
          status = 'invalid';
        } else {
          const run = await runCommand(argv, workDir, options.timeout);
          ms = run.ms;
          status = run.timedOut ? 'timeout' : run.code === 0 ? 'survived' : 'killed';
        }
      } finally {
        writeFileSync(workFile, original);
      }
      const { edits, ...location } = mutation;
      results.push({ ...location, status, ms });
      const where = `${basename(rel)}:${mutation.line}:${mutation.column}`;
      console.log(`  [${String(n + 1).padStart(3)}/${chosen.length}] ${status.padEnd(8)} ${where.padEnd(28)} ${mutation.operator.padEnd(16)} ${mutation.description}`);
    }
  } finally {
    if (options.keepTemp) console.log(`mutate: kept ${workDir}`);
    else rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  return results;
}

function report(options, file, found, results) {
  const count = (status) => results.filter((r) => r.status === status).length;
  const killed = count('killed') + count('timeout');
  const survived = count('survived');
  const scored = killed + survived;
  const score = scored === 0 ? 100 : (killed / scored) * 100;
  console.log(`\nmutate: killed ${count('killed')}, timed out ${count('timeout')}, survived ${survived}, invalid ${count('invalid')}`);
  console.log(`mutate: mutation score ${score.toFixed(1)}% (${killed}/${scored}; timeouts count as killed, invalid mutants are not scored)`);
  const survivors = results.filter((r) => r.status === 'survived');
  if (survivors.length > 0) {
    console.log('\nSurvivors (behaviour no test pins down):');
    for (const r of survivors) console.log(`  ${file}:${r.line}:${r.column}  ${r.operator}  ${r.description}`);
  }
  if (options.json) {
    const body = { file, seed: options.seed, found, score: Number(score.toFixed(1)), results };
    writeFileSync(resolve(options.json), `${JSON.stringify(body, null, 2)}\n`);
  }
  return score;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const target = resolve(ROOT, options.file);
  const rel = relative(ROOT, target);
  if (rel === '' || rel.startsWith('..')) usage(`--file must name a file inside ${ROOT}`);
  const argv = splitCommand(options.test);
  if (argv.length === 0) usage('--test is empty');
  if (argv[0] === 'node') argv[0] = process.execPath;

  const original = readFileSync(target, 'utf8');
  const all = findMutations(original, options.operators);
  const chosen = sample(all, options.max, options.seed);
  console.log(`mutate: ${toPosix(rel)}: ${all.length} mutation(s) found, running ${chosen.length} (seed ${options.seed})`);

  const results = await runMutants(options, argv, rel, original, chosen);
  const score = report(options, toPosix(rel), all.length, results);
  return score < options.minScore ? 1 : 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(`mutate: ${err?.message || String(err)}`);
    process.exitCode = 2;
  },
);
