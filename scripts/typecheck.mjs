#!/usr/bin/env node
// Type-checks the plugin's JavaScript with a pinned TypeScript (checkJs):
// scripts/**/*.mjs against Node's types (jsconfig.json), and the hooks module
// against the Claude Code engine's types when they are on disk
// (hooks/jsconfig.json). The compiler is installed into a per-user cache
// outside the repository (CLAUDE_AGY_TOOL_CACHE, else LOCALAPPDATA or
// XDG_CACHE_HOME or ~/.cache), never into package.json.
//
// Paths in REQUIRED_CLEAN must type-check without errors; every other file's
// errors are counted and reported without failing the run.
//
// Usage: node scripts/typecheck.mjs [--verbose] [--all-required] [--require <path>]...
// Exit codes: 0 required paths clean, 1 errors in a required path, 2 tool failure.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { findEngineTypes } from '../tests/contract-types.mjs';

const TYPESCRIPT_VERSION = '7.0.2';
const TYPES_NODE_VERSION = '22.20.7';
const REQUIRED_CLEAN = [
  'scripts/canary.mjs',
  'scripts/gen-compat.mjs',
  'scripts/lib/acp-policy.mjs',
  'scripts/lib/budget/',
  'scripts/lib/capabilities.mjs',
  'scripts/lib/compat/',
  'scripts/lib/client-enforcement.mjs',
  'scripts/lib/client-rules.mjs',
  'scripts/lib/cmd-stats.mjs',
  'scripts/context-mcp.mjs',
  'scripts/lib/containment/',
  'scripts/lib/context/',
  'scripts/lib/orchestrate/',
  'scripts/lib/permission-answers.mjs',
  'scripts/lib/permissions.mjs',
  'scripts/lib/policy/',
  'scripts/lib/providers/',
  'scripts/lib/run-diff.mjs',
  'scripts/lib/run-stats.mjs',
  'scripts/lib/migrate/apply-steps.mjs',
  'scripts/lib/migrate/destination-guard.mjs',
  'scripts/lib/migrate/migration-options.mjs',
  'scripts/lib/migrate/sync-apply.mjs',
  'scripts/lib/migrate/sync-classify.mjs',
  'scripts/lib/migrate/sync-manifest.mjs',
  'scripts/lib/migrate/sync-plan.mjs',
  'scripts/lib/migrate/sync-run.mjs',
  'scripts/mcp-hidden.mjs',
  'scripts/mutate.mjs',
  'scripts/mutate-operators.mjs',
  'scripts/typecheck.mjs',
  'scripts/lib/workspace-guard.mjs',
  'tests/plugin/',
];

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE_BASE = process.env.CLAUDE_AGY_TOOL_CACHE
  || (process.platform === 'win32' ? process.env.LOCALAPPDATA : process.env.XDG_CACHE_HOME)
  || join(homedir(), '.cache');
const TOOL_DIR = join(CACHE_BASE, 'claude-agy', 'typecheck', `ts-${TYPESCRIPT_VERSION}-node-${TYPES_NODE_VERSION}`);
const DIAGNOSTIC_RE = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;

function parseArgs(argv) {
  const options = { verbose: false, allRequired: false, required: [...REQUIRED_CLEAN] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--verbose') options.verbose = true;
    else if (arg === '--all-required') options.allRequired = true;
    else if (arg === '--require' && argv[i + 1]) {
      options.required.push(argv[i + 1].replace(/\\/g, '/'));
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function npmCliPath() {
  const nodeDir = dirname(process.execPath);
  const candidates = [
    process.env.npm_execpath ?? '',
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  const found = candidates.find((candidate) => /npm-cli\.js$/.test(candidate) && existsSync(candidate));
  if (!found) throw new Error('npm-cli.js not found beside this Node.js; run through `npm run typecheck`');
  return found;
}

function installedVersion(pkg) {
  try {
    return JSON.parse(readFileSync(join(TOOL_DIR, 'node_modules', pkg, 'package.json'), 'utf8')).version;
  } catch {
    return null;
  }
}

function ensureToolchain() {
  if (installedVersion('typescript') === TYPESCRIPT_VERSION && installedVersion('@types/node') === TYPES_NODE_VERSION) return;
  mkdirSync(TOOL_DIR, { recursive: true });
  console.log(`Installing typescript@${TYPESCRIPT_VERSION} and @types/node@${TYPES_NODE_VERSION} into ${relative(ROOT, TOOL_DIR)}`);
  const result = spawnSync(process.execPath, [
    npmCliPath(),
    'install',
    '--prefix', TOOL_DIR,
    '--no-save',
    '--no-package-lock',
    '--no-audit',
    '--no-fund',
    '--ignore-scripts',
    '--loglevel=error',
    `typescript@${TYPESCRIPT_VERSION}`,
    `@types/node@${TYPES_NODE_VERSION}`,
  ], { stdio: 'inherit', shell: false });
  if (result.status !== 0) throw new Error(`npm install failed (exit ${result.status ?? result.signal})`);
}

function tscEntry() {
  const pkg = JSON.parse(readFileSync(join(TOOL_DIR, 'node_modules', 'typescript', 'package.json'), 'utf8'));
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.tsc;
  if (!bin) throw new Error('typescript package declares no tsc binary');
  return join(TOOL_DIR, 'node_modules', 'typescript', bin);
}

function writeProject(name, config) {
  const file = join(TOOL_DIR, `${name}.tsconfig.json`);
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  return file;
}

function runTsc(project) {
  const result = spawnSync(process.execPath, [tscEntry(), '-p', project, '--pretty', 'false'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    shell: false,
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const diagnostics = [];
  for (const line of output.split(/\r?\n/)) {
    const match = DIAGNOSTIC_RE.exec(line);
    if (match) {
      diagnostics.push({
        file: relative(ROOT, resolve(ROOT, match[1])).split(sep).join('/'),
        line: Number(match[2]),
        column: Number(match[3]),
        code: match[4],
        message: match[5],
      });
    } else if (line.startsWith('  ') && diagnostics.length > 0) {
      diagnostics[diagnostics.length - 1].message += `\n${line}`;
    }
  }
  if (result.status !== 0 && diagnostics.length === 0) {
    throw new Error(`tsc failed without diagnostics (exit ${result.status ?? result.signal}):\n${output.trim()}`);
  }
  return diagnostics;
}

function scriptsProject() {
  return writeProject('scripts', {
    extends: join(ROOT, 'jsconfig.json'),
    compilerOptions: { typeRoots: [join(TOOL_DIR, 'node_modules', '@types')] },
  });
}

// The engine types are written per Claude Code build and kept out of git, so
// the hooks module is checked with them when present and as plain ES2023
// otherwise.
function hooksProject() {
  const found = findEngineTypes(ROOT);
  const files = [join(ROOT, 'hooks', 'register.mjs')];
  if (found) files.push(found.file);
  const project = writeProject('hooks', {
    extends: join(ROOT, 'hooks', 'jsconfig.json'),
    compilerOptions: { typeRoots: [], types: [] },
    files,
    include: [],
  });
  return { project, note: found ? `engine types from ${found.source}` : 'no engine types found; checked as plain ES2023' };
}

// The `claude plugin test` files are TypeScript against the engine's own
// compiler options, which exist only where the engine wrote its types folder.
function pluginTestsProject() {
  const base = join(ROOT, '.claude-plugin', 'types', 'tsconfig.json');
  if (!existsSync(base)) return null;
  return writeProject('plugin-tests', {
    extends: base,
    include: [join(ROOT, 'tests', 'plugin'), join(ROOT, 'types')],
  });
}

function isRequired(file, required, allRequired) {
  if (allRequired) return true;
  return required.some((entry) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry));
}

function area(file) {
  const parts = file.split('/');
  if (parts[0] === 'scripts' && parts[1] === 'lib' && parts.length > 3) return `scripts/lib/${parts[2]}/`;
  return file;
}

function formatDiagnostic(d) {
  return `${d.file}:${d.line}:${d.column} ${d.code} ${d.message}`;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  ensureToolchain();

  const hooks = hooksProject();
  const pluginTests = pluginTestsProject();
  const diagnostics = [
    ...runTsc(scriptsProject()),
    ...runTsc(hooks.project).filter((d) => d.file.startsWith('hooks/')),
    ...(pluginTests ? runTsc(pluginTests).filter((d) => d.file.startsWith('tests/plugin/') || d.file.startsWith('types/')) : []),
  ];

  const counts = new Map();
  for (const d of diagnostics) counts.set(area(d.file), (counts.get(area(d.file)) ?? 0) + 1);

  console.log(`TypeScript ${TYPESCRIPT_VERSION}, @types/node ${TYPES_NODE_VERSION}; hooks: ${hooks.note}`);
  console.log(`tests/plugin: ${pluginTests ? 'checked against .claude-plugin/types/tsconfig.json' : 'skipped; no .claude-plugin/types/tsconfig.json'}`);
  console.log(`\nErrors by area (${diagnostics.length} total):`);
  const rows = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [name, count] of rows) {
    const mark = isRequired(name, options.required, options.allRequired) ? ' (required clean)' : '';
    console.log(`  ${String(count).padStart(5)}  ${name}${mark}`);
  }
  if (rows.length === 0) console.log('      0  (no errors)');

  console.log('\nRequired clean:');
  for (const entry of options.allRequired ? ['every checked file'] : options.required) {
    const present = options.allRequired || existsSync(join(ROOT, entry));
    const errors = options.allRequired ? diagnostics.length : diagnostics.filter((d) => isRequired(d.file, [entry], false)).length;
    console.log(`  ${present ? (errors === 0 ? 'ok  ' : 'FAIL') : 'n/a '}  ${entry}${present ? ` (${errors} error${errors === 1 ? '' : 's'})` : ' (not present)'}`);
  }

  const blocking = diagnostics.filter((d) => isRequired(d.file, options.required, options.allRequired));
  const shown = options.verbose ? diagnostics : blocking;
  if (shown.length > 0) {
    console.log('');
    for (const d of shown) console.log(formatDiagnostic(d));
  }
  return blocking.length === 0 ? 0 : 1;
}

try {
  process.exitCode = main();
} catch (err) {
  console.error(`typecheck: ${err?.message || String(err)}`);
  process.exitCode = 2;
}
