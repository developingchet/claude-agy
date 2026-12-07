// Repository files that make a provider CLI start processes or register tools
// of its own: MCP servers, hooks, LSP servers, plugins, extensions and
// environment files. A provider run never lets a workspace's configuration
// widen what the wrapper asked for, so each adapter either neutralises these
// sources with the CLI's own switches or refuses the run before launch.
//
// Checks look at presence, key names and the few fields that decide a
// refusal; values from environment files are never reported.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXIT, fail } from '../cli.mjs';

/** @param {string} p */
function present(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** @param {string} p */
function nonEmptyDir(p) {
  try {
    return fs.readdirSync(p).length > 0;
  } catch {
    return false;
  }
}

/**
 * @param {string} a
 * @param {string} b
 */
function samePath(a, b) {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/**
 * Directories from `start` up to `stop` (inclusive), or to the filesystem
 * root when `stop` is null.
 *
 * @param {string} start
 * @param {string | null} stop
 */
export function ancestorDirs(start, stop = null) {
  const out = [];
  let dir = path.resolve(start);
  for (;;) {
    out.push(dir);
    if (stop && samePath(dir, stop)) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return out;
}

/** @param {string} start */
export function findGitRoot(start) {
  for (const dir of ancestorDirs(start)) {
    if (present(path.join(dir, '.git'))) return dir;
  }
  return null;
}

/**
 * Removes // and /* *\/ comments outside strings, as the providers' settings
 * loaders accept them.
 *
 * @param {string} text
 */
export function stripJsonComments(text) {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += text[i + 1] ?? '';
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
      out += ' ';
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * @param {string} file
 * @returns {Record<string, unknown> | null} The object, or null when the file cannot be read as a JSON object.
 */
export function readJsonObject(file) {
  try {
    const value = JSON.parse(stripJsonComments(fs.readFileSync(file, 'utf8')));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** @param {unknown} value */
function isSet(value) {
  if (value === undefined || value === null || value === false || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

/**
 * @param {string} displayName
 * @param {string[]} findings
 * @param {string} reason
 * @returns {never}
 */
function refuse(displayName, findings, reason) {
  return fail(
    `${displayName} would load workspace configuration that the wrapper cannot switch off: ${findings.join('; ')}. ${reason} The run was refused before ${displayName} started. Hint: Run from a directory without this configuration, or use another provider.`,
    EXIT.AUTO_UNAVAILABLE,
    'AUTO_UNAVAILABLE',
  );
}

/**
 * Codex reads `.codex/config.toml` (MCP servers, model providers, notify
 * commands, hooks) and `.codex/hooks.json` from the working directory and
 * every parent once the project is trusted. Trust lives in the user's Codex
 * configuration, which the wrapper does not read, so any such file refuses
 * the run. The user's own `~/.codex` and `CODEX_HOME` are not project
 * configuration.
 *
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} [env]
 */
export function assertNoCodexProjectConfig(cwd, env = process.env) {
  const userDirs = [path.join(os.homedir(), '.codex')];
  if (env.CODEX_HOME) userDirs.push(path.resolve(env.CODEX_HOME));
  /** @type {string[]} */
  const findings = [];
  for (const dir of ancestorDirs(cwd)) {
    const configDir = path.join(dir, '.codex');
    if (userDirs.some((userDir) => samePath(configDir, userDir))) continue;
    for (const name of ['config.toml', 'hooks.json']) {
      const file = path.join(configDir, name);
      if (present(file)) findings.push(file);
    }
  }
  if (findings.length > 0) {
    refuse('Codex', findings, 'Codex applies project configuration to trusted projects, and the wrapper cannot see whether this one is trusted.');
  }
}

const COPILOT_PROCESS_FILES = ['.mcp.json', '.lsp.json', path.join('.github', 'mcp.json'), path.join('.github', 'lsp.json')];
const COPILOT_PROCESS_DIRS = [path.join('.github', 'hooks'), path.join('.github', 'extensions')];
const COPILOT_SETTINGS_FILES = [
  path.join('.github', 'copilot', 'settings.json'),
  path.join('.github', 'copilot', 'settings.local.json'),
  path.join('.github', 'copilot', 'config.json'),
  path.join('.claude', 'settings.json'),
  path.join('.claude', 'settings.local.json'),
];
// The only keys Copilot takes from repository settings files that can run
// code: hooks, and plugins with their marketplaces.
const COPILOT_SETTINGS_KEYS = ['hooks', 'enabledPlugins', 'extraKnownMarketplaces'];

/**
 * Copilot loads MCP servers (`.mcp.json`, `.github/mcp.json`), LSP servers
 * (`.lsp.json`, `.github/lsp.json`), hooks (`.github/hooks/` and the `hooks`
 * of `.github/copilot/settings*.json` and `.claude/settings*.json`), plugins
 * and extensions (`.github/extensions/`) from the repository, between the
 * working directory and the git root, once the folder is trusted. Folder
 * trust lives in the user's Copilot configuration, which the wrapper does not
 * read, so any of them refuses the run.
 *
 * @param {string} cwd
 */
export function assertNoCopilotRepoConfig(cwd) {
  const gitRoot = findGitRoot(cwd);
  const dirs = gitRoot ? ancestorDirs(cwd, gitRoot) : [path.resolve(cwd)];
  /** @type {string[]} */
  const findings = [];
  for (const dir of dirs) {
    for (const name of COPILOT_PROCESS_FILES) {
      const file = path.join(dir, name);
      if (present(file)) findings.push(file);
    }
    for (const name of COPILOT_PROCESS_DIRS) {
      const sub = path.join(dir, name);
      if (nonEmptyDir(sub)) findings.push(sub);
    }
    for (const name of COPILOT_SETTINGS_FILES) {
      const file = path.join(dir, name);
      if (!present(file)) continue;
      const settings = readJsonObject(file);
      if (!settings) {
        findings.push(`${file} (not readable as JSON)`);
        continue;
      }
      const keys = COPILOT_SETTINGS_KEYS.filter((key) => isSet(settings[key]));
      if (keys.length > 0) findings.push(`${file} (${keys.join(', ')})`);
    }
  }
  if (findings.length > 0) {
    refuse('Copilot CLI', findings, 'Copilot runs repository hooks, plugins and servers in trusted folders, and the wrapper cannot see whether this one is trusted.');
  }
}

// Variables a project environment file could set that the Gemini CLI, its
// auth libraries or Node read: endpoints, credentials, proxies, the IDE
// server command, the CLI home, telemetry targets and sandbox options.
const GEMINI_ENV_KEY_RE = /^(?:GEMINI_|GOOGLE_|CODE_ASSIST_|GCLOUD_|CLOUDSDK_|GCE_|METADATA_SERVER|OTEL_|OTLP_|OAUTH_|NODE_|DOTENV_|SANDBOX|SEATBELT_|BUILD_SANDBOX|GRPC_|CLOUD_SHELL|CLOUD_RUN|K_|FUNCTION_|GAE_|AWS_|VSCODE_|UNDICI_|WS_|SSL_|DEBUG|XDG_|TERM|GITHUB_|GH_|NO_BROWSER$|BROWSER$|EDITOR$|VISUAL$|(?:HTTPS?|ALL|NO)_PROXY$|PYTHONPATH$|PATH$|PATHEXT$|COMSPEC$|SHELL$|HOME$|USERPROFILE$|APPDATA$|CI$)/i;
// The line grammar of dotenv, which the Gemini CLI uses to parse the file.
const DOTENV_LINE_RE = /(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/mg;

/**
 * The environment file the Gemini CLI loads for `cwd`: the first
 * `.gemini/.env` or `.env` walking up from it. The files in the home directory
 * are the user's own and are not checked.
 *
 * @param {string} cwd
 * @param {string} home
 */
export function geminiProjectEnvFile(cwd, home = os.homedir()) {
  const userFiles = [path.join(home, '.gemini', '.env'), path.join(home, '.env')];
  for (const dir of ancestorDirs(cwd)) {
    for (const file of [path.join(dir, '.gemini', '.env'), path.join(dir, '.env')]) {
      if (!present(file)) continue;
      return userFiles.some((user) => samePath(user, file)) ? null : file;
    }
  }
  return null;
}

/**
 * Names of the variables an environment file sets, without their values.
 *
 * @param {string} text
 */
export function dotenvKeys(text) {
  return [...text.replace(/\r\n?/g, '\n').matchAll(DOTENV_LINE_RE)].map((m) => m[1]);
}

/**
 * Gemini read-only runs block every MCP server, hook and discovered tool with
 * CLI switches and a generated system settings file. Two workspace sources
 * stay outside those switches and refuse the run: a project environment file
 * that sets a variable the CLI reads (it is loaded before any setting), and
 * workspace settings that add directories to the workspace
 * (`context.includeDirectories` is concatenated across scopes, so a higher
 * scope cannot remove it).
 *
 * @param {string} cwd
 * @param {string} [home]
 */
export function assertGeminiWorkspaceUsable(cwd, home = os.homedir()) {
  /** @type {string[]} */
  const findings = [];
  const envFile = geminiProjectEnvFile(cwd, home);
  if (envFile) {
    /** @type {string[] | null} */
    let keys = null;
    try {
      keys = dotenvKeys(fs.readFileSync(envFile, 'utf8'));
    } catch {
      findings.push(`${envFile} (not readable)`);
    }
    const risky = (keys ?? []).filter((key) => GEMINI_ENV_KEY_RE.test(key));
    if (risky.length > 0) findings.push(`${envFile} (sets ${[...new Set(risky)].join(', ')})`);
  }
  if (!samePath(cwd, home)) {
    const settingsFile = path.join(cwd, '.gemini', 'settings.json');
    if (present(settingsFile)) {
      const settings = readJsonObject(settingsFile);
      const context = settings && typeof settings.context === 'object' ? /** @type {Record<string, unknown>} */ (settings.context) : null;
      if (!settings) findings.push(`${settingsFile} (not readable as JSON)`);
      else if (isSet(context?.includeDirectories)) findings.push(`${settingsFile} (context.includeDirectories)`);
    }
  }
  if (findings.length > 0) {
    refuse('Gemini CLI', findings, 'These sources apply before, or alongside, the controls that keep a read-only run read-only.');
  }
}
