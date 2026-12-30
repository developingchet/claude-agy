#!/usr/bin/env node
/**
 * Migration parity verifier. Offline checks are safe for CI. Live checks and
 * the opt-in single-turn check run against the local AGY CLI and are refused
 * when CI is set.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { SCRUB_ENV_KEYS } from './lib/migrate/constants.mjs';
import { isRegularFile, normalizePathForCompare, readJsonSafe } from './lib/migrate/fs-utils.mjs';
import { loadManifest, manifestIntegrity } from './lib/migrate/manifest.mjs';
import { resolveRuntimePaths } from './lib/migrate/path-guard.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'migrate.mjs');
const WRAPPER_SCRIPT = path.join(REPO_ROOT, 'scripts', 'agy.mjs');
const BRIDGE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'hook-bridge.mjs');
const TEST_PATTERNS = [/^agy-.*\.test\.mjs$/, /^migrate-.*\.test\.mjs$/, /^hook-bridge.*\.test\.mjs$/, /^policy.*\.test\.mjs$/, /^orchestrate-.*\.test\.mjs$/, /^context-.*\.test\.mjs$/, /^mod\.test\.mjs$/];
const OFFLINE_NAMES = Object.freeze(['check-syntax', 'validate-manifest', 'check-docs', 'test', 'typecheck', 'contract']);

const USAGE_TEXT = `Usage: node scripts/verify-parity.mjs [options]

Verify migration parity offline, and optionally against the local AGY CLI.

Options:
  --offline                 Run only the offline checks (default)
  --live                    Also run the live checks (never when CI is set)
  --turn                    Also run the opt-in single AGY turn check (implies --live; never when CI is set)
  --only <names>            Limit offline checks: comma-separated ${OFFLINE_NAMES.join(', ')}
  --home <dir>              Override the home directory for migration checks
  --gemini-config <dir>     Override ~/.gemini/config for migration checks
  --gemini-settings <file>  Override ~/.gemini/antigravity-cli/settings.json
  --agy-bin <path>          AGY binary (default: AGY_BIN or agy)
  --cwd <dir>               Working directory for agy plugin/mcp list checks
  --json                    JSON output
  --human                   Human-readable output
  --help, -h                Show this help
`;

function parseArgs(argv) {
  /** @type {any} */
  const options = {
    offline: true,
    live: false,
    turn: false,
    only: null,
    home: null,
    geminiConfig: null,
    geminiSettings: null,
    agyBin: process.env.AGY_BIN || 'agy',
    cwd: null,
    json: false,
    human: false,
    help: false,
  };
  const valueFlags = new Set(['--only', '--home', '--gemini-config', '--gemini-settings', '--agy-bin', '--cwd']);
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    let flag = raw;
    let inline = null;
    if (raw.startsWith('--') && raw.includes('=')) {
      const idx = raw.indexOf('=');
      flag = raw.slice(0, idx);
      inline = raw.slice(idx + 1);
    }
    const takeValue = () => {
      if (inline !== null) return inline;
      if (i + 1 >= argv.length) throw new Error(`Missing value for option ${flag}`);
      i += 1;
      return argv[i];
    };
    if (inline !== null && !valueFlags.has(flag)) throw new Error(`Option ${flag} does not accept a value`);
    switch (flag) {
      case '--offline':
        options.offline = true;
        break;
      case '--live':
        options.live = true;
        break;
      case '--turn':
        options.turn = true;
        options.live = true;
        break;
      case '--only': {
        const names = takeValue().split(',').map((s) => s.trim()).filter(Boolean);
        if (names.length === 0) throw new Error('--only requires at least one check name');
        for (const name of names) {
          if (!OFFLINE_NAMES.includes(name)) {
            throw new Error(`Unknown offline check "${name}": expected ${OFFLINE_NAMES.join(', ')}`);
          }
        }
        options.only = names;
        break;
      }
      case '--home':
        options.home = path.resolve(takeValue());
        break;
      case '--gemini-config':
        options.geminiConfig = path.resolve(takeValue());
        break;
      case '--gemini-settings':
        options.geminiSettings = path.resolve(takeValue());
        break;
      case '--agy-bin':
        options.agyBin = takeValue();
        break;
      case '--cwd':
        options.cwd = takeValue();
        break;
      case '--json':
        options.json = true;
        break;
      case '--human':
        options.human = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(`Unknown option: ${raw}`);
    }
  }
  return options;
}

export function discoverTestFiles(repoRoot = REPO_ROOT) {
  const dir = path.join(repoRoot, 'tests');
  return fs.readdirSync(dir)
    .filter((name) => TEST_PATTERNS.some((pattern) => pattern.test(name)))
    .sort()
    .map((name) => path.join('tests', name));
}

function runCommand(command, args, options = {}) {
  const started = Date.now();
  const res = spawnSync(command, args, {
    cwd: options.cwd || REPO_ROOT,
    env: options.env || process.env,
    encoding: 'utf8',
    timeout: options.timeout ?? 120000,
    maxBuffer: 20 * 1024 * 1024,
    shell: false,
    windowsHide: true,
    ...(options.input !== undefined ? { input: options.input } : {}),
  });
  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error ? res.error.message : null,
    duration_ms: Date.now() - started,
  };
}

function tail(text, max = 2000) {
  const s = String(text || '').trim();
  return s.length <= max ? s : `...${s.slice(-max)}`;
}

/** Run the offline verification commands. */
export function runOfflineChecks(options = {}, runner = runCommand) {
  const selected = options.only || OFFLINE_NAMES;
  const results = [];
  const run = (name, args) => {
    if (!selected.includes(name)) return;
    const res = runner(process.execPath, args, { timeout: name === 'test' ? 1800000 : 300000 });
    const ok = res.status === 0 && !res.error;
    results.push({
      name,
      ok,
      exit_code: res.status,
      duration_ms: res.duration_ms,
      ...(res.error ? { error: res.error } : {}),
      ...(ok ? {} : { stdout: tail(res.stdout), stderr: tail(res.stderr) }),
    });
  };
  run('check-syntax', [path.join('scripts', 'check-syntax.mjs')]);
  run('validate-manifest', [path.join('scripts', 'validate-manifest.mjs')]);
  run('check-docs', [path.join('scripts', 'check-docs.mjs')]);
  run('test', ['--test', '--test-concurrency=1', ...discoverTestFiles(REPO_ROOT)]);
  run('typecheck', [path.join('scripts', 'typecheck.mjs')]);
  run('contract', ['--test', path.join('tests', 'contract.test.mjs')]);
  return results;
}

const SCRUB_ENV_SET = new Set(SCRUB_ENV_KEYS.map((key) => key.toUpperCase()));

function agyEnv() {
  /** @type {Record<string, string | undefined>} */
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || SCRUB_ENV_SET.has(key.toUpperCase())) continue;
    env[key] = value;
  }
  return env;
}

/** Environment for child AGY and wrapper calls: scrubbed, with any inherited
 * wrapper home override removed, and pointed at an overridden home profile
 * when --home is given. */
export function profileEnv(options = {}) {
  const env = agyEnv();
  delete env.CLAUDE_AGY_HOME;
  if (options.home) {
    const home = path.resolve(options.home);
    env.HOME = home;
    env.USERPROFILE = home;
  }
  return env;
}

function migrationPathArgs(options) {
  const args = [];
  if (options.home) args.push('--home', options.home);
  if (options.geminiConfig) args.push('--gemini-config', options.geminiConfig);
  if (options.geminiSettings) args.push('--gemini-settings', options.geminiSettings);
  return args;
}

function resolvePathsFor(options) {
  return resolveRuntimePaths({
    home: options.home || undefined,
    geminiConfig: options.geminiConfig || undefined,
    geminiSettings: options.geminiSettings || undefined,
  });
}

export function parsePluginListOutput(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.plugins) ? parsed.plugins : []);
    return list.filter((item) => item && typeof item === 'object').map((item) => ({
      name: typeof item.name === 'string' ? item.name : '',
      path: typeof item.path === 'string' ? item.path : '',
      enabled: item.enabled !== false,
      skills: Array.isArray(item.skills) ? item.skills.filter((s) => typeof s === 'string') : [],
    }));
  } catch {
    return [];
  }
}

export function parseMcpListOutput(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return { structured: false, entries: [], lines: [] };
  try {
    const parsed = JSON.parse(text);
    const source = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.servers)
        ? parsed.servers
        : Array.isArray(parsed?.mcpServers)
          ? parsed.mcpServers
          : parsed?.mcpServers && typeof parsed.mcpServers === 'object'
            ? Object.entries(parsed.mcpServers).map(([name, value]) => ({ name, ...(value && typeof value === 'object' ? value : {}) }))
            : [];
    const entries = source
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        name: String(item.name || item.server || item.id || item.serverName || ''),
        disabled: item.disabled === true || item.enabled === false || /disabled/i.test(String(item.status || '')),
      }))
      .filter((entry) => entry.name);
    return { structured: true, entries, lines: text.split(/\r?\n/) };
  } catch {
    return { structured: false, entries: [], lines: text.split(/\r?\n/) };
  }
}

function mcpNameStatus(parsed, name) {
  if (parsed.structured) {
    const matches = parsed.entries.filter((entry) => entry.name === name);
    if (matches.length === 0) return 'missing';
    return matches.some((entry) => entry.disabled) ? 'disabled' : 'present';
  }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|[^A-Za-z0-9_-])${escaped}([^A-Za-z0-9_-]|$)`);
  const matches = parsed.lines.filter((line) => re.test(line));
  if (matches.length === 0) return 'missing';
  return matches.some((line) => /\bdisabled\b/i.test(line) && !/\benabled\b/i.test(line)) ? 'disabled' : 'present';
}

/**
 * Plugin directories under ~/.gemini/config/plugins/claude-* and repository
 * .agents/plugins/claude-* that hold files recorded in a migration manifest.
 * Repository-scoped plugins carry their repository root so live checks run
 * agy in that workspace.
 * @param {Record<string, any>} manifest
 * @param {Record<string, any>} paths
 */
export function migrationPluginDirs(manifest, paths) {
  const pluginsRoot = normalizePathForCompare(paths.pluginsDir);
  /** @type {Map<string, { dir: string, root: string | null }>} */
  const dirs = new Map();
  const add = (dir, root) => {
    if (!fs.existsSync(dir)) return;
    dirs.set(normalizePathForCompare(dir), { dir, root });
  };
  const records = [...manifest.created_files, ...manifest.modified_files, ...manifest.created_dirs];
  for (const rec of records) {
    const file = rec && typeof rec.path === 'string' ? path.resolve(rec.path) : null;
    if (!file) continue;
    const norm = normalizePathForCompare(file);
    if (norm.startsWith(`${pluginsRoot}/`)) {
      const rest = file.slice(paths.pluginsDir.length + 1);
      const slug = rest.split(path.sep)[0];
      if (!slug || !slug.startsWith('claude-')) continue;
      add(path.join(paths.pluginsDir, slug), null);
      continue;
    }
    const parts = file.split(path.sep);
    for (let i = 0; i < parts.length - 2; i += 1) {
      if (parts[i] !== '.agents' || parts[i + 1] !== 'plugins') continue;
      const slug = parts[i + 2];
      if (!slug || !slug.startsWith('claude-')) continue;
      const root = parts.slice(0, i).join(path.sep) || path.parse(file).root;
      const dir = parts.slice(0, i + 3).join(path.sep);
      add(dir, root);
      break;
    }
  }
  return [...dirs.values()].sort((a, b) => a.dir.localeCompare(b.dir));
}

/**
 * MCP servers a migration wrote, grouped by the directory agy must run in:
 * global plugin configs (root null), workspace .agents/mcp_config.json files,
 * and repository-scoped plugin mcp_config.json files under .agents/plugins.
 * @param {Record<string, any>} manifest
 * @param {Record<string, any>} paths
 */
export function migratedMcpTargets(manifest, paths) {
  const globalRoot = path.resolve(paths.pluginsDir);
  const globalRootNorm = normalizePathForCompare(globalRoot);
  const namesFrom = (files) => {
    const names = new Set();
    for (const file of files) {
      if (!isRegularFile(file)) continue;
      const parsed = readJsonSafe(file);
      if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object') continue;
      const servers = parsed.data.mcpServers;
      if (!servers || typeof servers !== 'object' || Array.isArray(servers)) continue;
      for (const name of Object.keys(servers)) names.add(name);
    }
    return names;
  };
  /** @type {Map<string, { root: string | null, names: Set<string> }>} */
  const byRoot = new Map();
  const addNames = (root, names) => {
    if (names.size === 0) return;
    const key = root || '';
    let bucket = byRoot.get(key);
    if (!bucket) {
      bucket = { root, names: new Set() };
      byRoot.set(key, bucket);
    }
    for (const name of names) bucket.names.add(name);
  };
  const globalFiles = new Set();
  const repoPluginFiles = new Map();
  for (const rec of [...manifest.created_files, ...manifest.modified_files]) {
    const file = rec && typeof rec.path === 'string' ? path.resolve(rec.path) : null;
    if (!file || path.basename(file) !== 'mcp_config.json') continue;
    if (normalizePathForCompare(file).startsWith(`${globalRootNorm}/`)) {
      globalFiles.add(file);
      continue;
    }
    const parts = file.split(path.sep);
    for (let i = 0; i < parts.length - 3; i += 1) {
      if (parts[i] !== '.agents' || parts[i + 1] !== 'plugins' || !parts[i + 2].startsWith('claude-')) continue;
      const root = parts.slice(0, i).join(path.sep) || path.parse(file).root;
      if (!repoPluginFiles.has(root)) repoPluginFiles.set(root, new Set());
      repoPluginFiles.get(root).add(file);
      break;
    }
  }
  addNames(null, namesFrom(globalFiles));
  for (const [root, files] of repoPluginFiles) addNames(root, namesFrom(files));
  for (const rec of manifest.workspace_mcp_servers || []) {
    if (!rec || typeof rec.file !== 'string') continue;
    const file = path.resolve(rec.file);
    addNames(path.dirname(path.dirname(file)), namesFrom(new Set([file])));
  }
  return [...byRoot.values()]
    .map((entry) => ({ root: entry.root, names: [...entry.names].sort() }))
    .sort((a, b) => (a.root || '').localeCompare(b.root || ''));
}

export function parseMcpListCheck(outputsByRoot) {
  const failures = [];
  const checked = [];
  for (const entry of outputsByRoot) {
    const parsed = parseMcpListOutput(entry.stdout);
    for (const name of entry.names) {
      const status = mcpNameStatus(parsed, name);
      checked.push({ name, status, root: entry.root || null });
      if (status === 'missing') failures.push(`migrated MCP server "${name}" is missing from agy mcp list${entry.root ? ` in ${entry.root}` : ''}`);
      if (status === 'disabled') failures.push(`migrated MCP server "${name}" is disabled in agy mcp list${entry.root ? ` in ${entry.root}` : ''}`);
    }
  }
  return { ok: failures.length === 0, checked, failures };
}

/**
 * Live checks against the local AGY CLI. Never runs when CI is set.
 */
export function runLiveChecks(options = {}, runner = runCommand) {
  const results = [];
  let paths;
  let manifest;
  try {
    paths = resolvePathsFor(options);
    manifest = loadManifest(paths);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return [{ name: 'manifest', ok: false, error: message }];
  }
  const integrity = manifestIntegrity(manifest);
  results.push({
    name: 'manifest',
    ok: integrity.status === 'verified',
    integrity: integrity.status,
    ...(integrity.status === 'verified' ? {} : { error: `migration manifest integrity is ${integrity.status}` }),
  });

  const syncArgs = [MIGRATE_SCRIPT, '--sync', '--check', '--json', ...migrationPathArgs(options)];
  const syncRes = runner(process.execPath, syncArgs, { timeout: 120000 });
  /** @type {any} */
  let syncJson = null;
  try { syncJson = JSON.parse(syncRes.stdout.trim()); } catch {}
  results.push({
    name: 'sync-check',
    ok: syncRes.status === 0 && Boolean(syncJson?.in_sync),
    exit_code: syncRes.status,
    in_sync: syncJson?.in_sync ?? null,
    ...(syncJson?.in_sync === true ? {} : { detail: tail(syncRes.stdout || syncRes.stderr) }),
  });

  const cwd = options.cwd ? path.resolve(options.cwd) : REPO_ROOT;
  const env = profileEnv(options);
  const expectedPlugins = integrity.status === 'verified' ? migrationPluginDirs(manifest, paths) : [];
  const pluginFailures = [];
  const listByRoot = new Map();
  const pluginListFor = (root) => {
    if (!listByRoot.has(root)) {
      const res = runner(options.agyBin, ['plugin', 'list', '--json'], { cwd: root, env, timeout: 120000 });
      listByRoot.set(root, { res, listed: parsePluginListOutput(res.stdout) });
    }
    return listByRoot.get(root);
  };
  const listRoots = new Set(expectedPlugins.length > 0 ? expectedPlugins.map((entry) => entry.root || cwd) : [cwd]);
  for (const root of listRoots) {
    const { res, listed } = pluginListFor(root);
    if (res.status !== 0 || res.error) {
      pluginFailures.push(`agy plugin list --json failed in ${root} (exit ${res.status}): ${tail(res.stderr || res.stdout, 500)}`);
    } else if (expectedPlugins.some((entry) => (entry.root || cwd) === root) && listed.length === 0) {
      pluginFailures.push(`agy plugin list --json in ${root} returned no plugins`);
    }
  }
  for (const { dir, root } of expectedPlugins) {
    const runRoot = root || cwd;
    const { listed } = pluginListFor(runRoot);
    const normDir = normalizePathForCompare(dir);
    const listedEntry = listed.find((item) => (item.path && normalizePathForCompare(path.resolve(runRoot, item.path)) === normDir)
      || item.name === path.basename(dir));
    if (!listedEntry) {
      pluginFailures.push(`migrated plugin ${dir} is missing from agy plugin list --json in ${runRoot}`);
    } else if (!listedEntry.enabled) {
      pluginFailures.push(`migrated plugin ${dir} is disabled in agy plugin list --json in ${runRoot}`);
    }
    const valRes = runner(options.agyBin, ['plugin', 'validate', '--json', dir], { cwd: runRoot, env, timeout: 120000 });
    if (valRes.status !== 0 || valRes.error) {
      pluginFailures.push(`agy plugin validate --json ${dir} failed (exit ${valRes.status}): ${tail(valRes.stderr || valRes.stdout, 500)}`);
    }
  }
  const listedCount = [...listByRoot.values()].reduce((sum, entry) => sum + entry.listed.length, 0);
  results.push({
    name: 'plugin-parity',
    ok: pluginFailures.length === 0,
    manifest_plugins: expectedPlugins.length,
    listed_plugins: listedCount,
    failures: pluginFailures,
  });

  const mcpOutputs = [];
  const mcpTargets = integrity.status === 'verified' ? migratedMcpTargets(manifest, paths) : [];
  const mcpFailures = [];
  for (const target of mcpTargets) {
    const runRoot = target.root || cwd;
    const res = runner(options.agyBin, ['mcp', 'list'], { cwd: runRoot, env, timeout: 120000 });
    if (res.status !== 0 || res.error) {
      mcpFailures.push(`agy mcp list failed in ${runRoot} (exit ${res.status}): ${tail(res.stderr || res.stdout, 500)}`);
      continue;
    }
    mcpOutputs.push({ root: target.root, names: target.names, stdout: res.stdout });
  }
  const mcpCheck = parseMcpListCheck(mcpOutputs);
  results.push({
    name: 'mcp-parity',
    ok: mcpCheck.ok && mcpFailures.length === 0,
    checked: mcpCheck.checked,
    failures: [...mcpFailures, ...mcpCheck.failures],
  });
  return results;
}

function parseSkillFrontmatter(content) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content.replace(/^\uFEFF/, ''));
  if (!match) return { name: null, description: null };
  const pick = (key) => {
    const line = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(match[1]);
    if (!line) return null;
    return line[1].trim().replace(/^["']|["']$/g, '');
  };
  return { name: pick('name'), description: pick('description') };
}

function findMigratedSkill(manifest, paths) {
  const records = [...manifest.created_files, ...manifest.modified_files];
  const candidates = [];
  for (const rec of records) {
    const file = rec && typeof rec.path === 'string' ? path.resolve(rec.path) : null;
    if (!file || path.basename(file) !== 'SKILL.md') continue;
    const norm = normalizePathForCompare(file);
    if (!norm.startsWith(`${normalizePathForCompare(paths.pluginsDir)}/`) && !norm.includes('/.agents/plugins/claude-')) continue;
    if (!isRegularFile(file)) continue;
    const fm = parseSkillFrontmatter(fs.readFileSync(file, 'utf8'));
    if (fm.name && fm.description) {
      const standalone = norm.includes('/claude-user/skills/');
      candidates.push({ file, ...fm, standalone });
    }
  }
  candidates.sort((a, b) => Number(b.standalone) - Number(a.standalone));
  return candidates[0] || null;
}

function descriptionCheckTokens(description, prompt) {
  const promptLower = prompt.toLowerCase();
  const stop = new Set(['with', 'from', 'that', 'this', 'when', 'your', 'into', 'used', 'using', 'skill', 'skills', 'description', 'about', 'will', 'have', 'more', 'than', 'only', 'each', 'them', 'they', 'then', 'what', 'does', 'should']);
  return [...new Set(description.toLowerCase().match(/[a-z0-9]+/g) || [])]
    .filter((word) => word.length >= 4 && !stop.has(word) && !promptLower.includes(word));
}

/**
 * Opt-in single AGY turn: a migrated skill resolves and the hook bridge
 * returns the allow/deny contract. Runs only when explicitly requested.
 */
export function runTurnCheck(options = {}, runner = runCommand) {
  const results = [];
  let paths;
  let manifest;
  try {
    paths = resolvePathsFor(options);
    manifest = loadManifest(paths);
  } catch (err) {
    return [{ name: 'skill-turn', ok: false, error: err instanceof Error ? err.message : String(err) }];
  }
  const integrity = manifestIntegrity(manifest);
  if (integrity.status !== 'verified') {
    const message = `migration manifest integrity is ${integrity.status}`;
    return [
      { name: 'skill-turn', ok: false, error: message },
      { name: 'hook-contract', ok: false, failures: [message] },
    ];
  }
  const skill = findMigratedSkill(manifest, paths);
  if (!skill) {
    results.push({ name: 'skill-turn', ok: false, error: 'no migrated SKILL.md is recorded in the manifest' });
  } else {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-parity-turn-'));
    try {
      const promptPath = path.join(tmpDir, 'prompt.md');
      const prompt = [
        `Use the client skill named "${skill.name}".`,
        `Reply with one line only: SKILL_FOUND ${skill.name}: <the skill description from that SKILL.md>.`,
        'If you cannot load that skill, reply exactly SKILL_MISSING.',
      ].join('\n');
      fs.writeFileSync(promptPath, `${prompt}\n`, 'utf8');
      const turnEnv = profileEnv(options);
      if (options.agyBin) turnEnv.AGY_BIN = options.agyBin;
      const res = runner(process.execPath, [WRAPPER_SCRIPT, 'run', '--read-only', '--prompt-file', promptPath, '--timeout', '120s'], {
        cwd: REPO_ROOT,
        env: turnEnv,
        timeout: 180000,
      });
      const text = `${res.stdout}\n${res.stderr}`.toLowerCase();
      const description = String(skill.description || '');
      const tokens = descriptionCheckTokens(description, prompt.toLowerCase());
      const found = res.status === 0 && !res.error && !/skill_missing/.test(text)
        && (tokens.length > 0 ? tokens.some((token) => text.includes(token)) : text.includes(description.toLowerCase()));
      results.push({
        name: 'skill-turn',
        ok: found,
        skill: skill.name,
        skill_file: skill.file,
        ...(found ? {} : { exit_code: res.status, detail: tail(`${res.stdout}\n${res.stderr}`) }),
      });
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }

  const contractFailures = [];
  const self = runner(process.execPath, [BRIDGE_SCRIPT, '--self-test', '--json'], { cwd: REPO_ROOT, timeout: 60000 });
  /** @type {any} */
  let selfJson = null;
  try { selfJson = JSON.parse(self.stdout.trim()); } catch {}
  if (self.status !== 0 || !selfJson?.ok) contractFailures.push(`hook bridge self-test failed: ${tail(self.stdout || self.stderr, 500)}`);
  const migratedConfigs = [...manifest.created_files, ...manifest.modified_files]
    .map((rec) => (rec && typeof rec.path === 'string' ? path.resolve(rec.path) : null))
    .filter((file) => file && path.basename(file) === 'hook-bridge.json' && isRegularFile(file));
  for (const config of migratedConfigs) {
    const pre = runner(process.execPath, [BRIDGE_SCRIPT, '--preflight', '--config', config, '--json'], { cwd: REPO_ROOT, timeout: 60000 });
    /** @type {any} */
    let preJson = null;
    try { preJson = JSON.parse(pre.stdout.trim()); } catch {}
    if (pre.status !== 0 || !preJson?.ok) contractFailures.push(`hook bridge preflight failed for ${config}: ${tail(pre.stdout || pre.stderr, 500)}`);
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-parity-hook-'));
  try {
    const payload = JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: 'parity-probe',
      transcriptPath: path.join(tmpDir, 'transcript.jsonl'),
      cwd: tmpDir,
      workspacePaths: [tmpDir],
      toolCall: { id: 'probe', name: 'read_file', args: { Path: path.join(tmpDir, 'sample.txt') } },
    });
    for (const mode of ['allow', 'deny']) {
      const hookPath = path.join(tmpDir, `${mode}.mjs`);
      const decision = mode === 'allow' ? 'allow' : 'deny';
      fs.writeFileSync(hookPath, `process.stdin.resume();\nprocess.stdin.on('end', () => process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: '${decision}', permissionDecisionReason: 'parity probe' } })));\n`, 'utf8');
      const configPath = path.join(tmpDir, `bridge-${mode}.json`);
      fs.writeFileSync(configPath, `${JSON.stringify({ version: 1, hooks: { probe: { event: 'PreToolUse', command: `"${process.execPath}" "${hookPath}"`, timeout: 10 } } }, null, 2)}\n`, 'utf8');
      const res = runner(process.execPath, [BRIDGE_SCRIPT, '--config', configPath, '--id', 'probe'], {
        cwd: tmpDir,
        input: payload,
        timeout: 60000,
      });
      /** @type {any} */
      let out = null;
      try { out = JSON.parse(res.stdout.trim()); } catch {}
      // A Claude allow yields no decision, so AGY's own rules still apply.
      const expected = mode === 'allow' ? undefined : 'deny';
      if (res.status !== 0 || out === null || out.decision !== expected) {
        contractFailures.push(`hook bridge ${mode} probe expected ${mode === 'allow' ? 'no decision' : expected}, got ${res.status}/${res.stdout || res.stderr}`);
      }
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
  results.push({ name: 'hook-contract', ok: contractFailures.length === 0, failures: contractFailures });
  return results;
}

function formatHuman(report) {
  const lines = [`Verify parity (${report.mode}): ${report.ok ? 'PASS' : 'FAIL'}`];
  for (const [group, checks] of Object.entries(report.checks)) {
    if (checks.length === 0) continue;
    lines.push(`${group}:`);
    for (const check of checks) {
      lines.push(`- ${check.ok ? 'ok' : 'FAIL'} ${check.name}${check.detail ? `: ${check.detail}` : ''}`);
      for (const failure of check.failures || []) lines.push(`  - ${failure}`);
      if (check.error) lines.push(`  - ${check.error}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function runVerifyParity(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { exitCode: 1, stdout: `${JSON.stringify({ ok: false, error: message }, null, 2)}\n` };
  }
  if (options.help) return { exitCode: 0, stdout: USAGE_TEXT };
  if ((options.live || options.turn) && process.env.CI) {
    return {
      exitCode: 1,
      stdout: `${JSON.stringify({ ok: false, error: 'Live and turn parity checks never run in CI' }, null, 2)}\n`,
    };
  }
  const checks = { offline: runOfflineChecks(options) };
  if (options.live) checks.live = runLiveChecks(options);
  if (options.turn) checks.turn = runTurnCheck(options);
  const ok = Object.values(checks).every((list) => list.every((check) => check.ok));
  const report = {
    ok,
    mode: options.turn ? 'turn' : options.live ? 'live' : 'offline',
    checks,
    summary: ok ? 'All requested parity checks passed.' : 'One or more parity checks failed.',
  };
  const human = options.human || (process.stdout.isTTY && !options.json);
  return { exitCode: ok ? 0 : 1, stdout: human ? formatHuman(report) : `${JSON.stringify(report, null, 2)}\n` };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = runVerifyParity();
  process.stdout.write(result.stdout);
  process.exitCode = result.exitCode;
}
