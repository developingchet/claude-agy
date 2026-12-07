// The home-directory state each CLI needs inside a contained run, the
// configuration in that state that the run must not change, and the
// credential locations no contained run may mount.
//
// Containment hides the home directory and mounts back only each CLI's state
// directory. The CLI keeps its sign-in, sessions and caches there, so the
// directory is mounted read-write; the wrapper names the paths for bwrap and
// never opens, reads or copies anything inside them. Everything a later,
// uncontained run would load from that directory (settings, MCP servers,
// hooks, commands, skills, agents, policies, trusted folders, global
// instructions, plugins and downloaded tools) is protected: an existing path
// is mounted read-only over the state directory, a missing directory is
// covered by an empty read-only tmpfs, and a missing file that the run
// creates is moved aside after the run (see quarantine.mjs). The lists cover the locations the sources
// below document; a CLI release that reads configuration from a new place is
// not protected until the list is extended.
//
// Sources:
// - AGY keeps its settings in ~/.gemini/antigravity-cli/settings.json and its
//   skills, agents, plugins and MCP servers in ~/.gemini/config/
//   (skills/delegate/references/cli-and-docs.md, scripts/lib/migrate/).
// - Gemini CLI: ~/.gemini (settings.json, trustedFolders.json, GEMINI.md,
//   .env, commands/, extensions/, policies/, skills/, agents/),
//   https://github.com/google-gemini/gemini-cli/blob/main/docs/get-started/configuration.md
// - Codex: $CODEX_HOME, default ~/.codex (config.toml, AGENTS.md, hooks.json,
//   rules/, prompts/, skills/), https://github.com/openai/codex/blob/main/docs/config.md;
//   the standalone installer keeps the releases it runs, and the `current`
//   link to one of them, in packages/standalone/, so packages/ is protected
//   like configuration.
// - GitHub Copilot CLI: $COPILOT_HOME, default ~/.copilot (config.json,
//   mcp-config.json, agents/, skills/, hooks/, pkg/),
//   https://github.com/github/copilot-cli
// - opencode: XDG base directories; config read-only as a whole, data, state
//   and cache read-write with downloaded tools (bin/) and installed plugins
//   (node_modules/) protected, https://opencode.ai/docs/config/

import path from 'node:path';

/**
 * @typedef {object} ProtectedPath
 * @property {string} path
 * @property {'file' | 'dir'} kind  What the CLI expects there when it is missing.
 */

/**
 * @typedef {object} CliStateLayout
 * @property {string[]} stateDirs        Mounted read-write when they exist.
 * @property {string[]} configDirs       Mounted read-only as a whole when they exist.
 * @property {ProtectedPath[]} protected Configuration inside the state directories.
 * @property {string[]} envKeys          The CLI's own variables kept in the sandbox.
 */

// Credential and account locations, relative to the home directory, that no
// contained run may mount or write, whichever CLI it runs.
export const CREDENTIAL_PATHS = Object.freeze([
  '.ssh', '.aws', '.azure', '.gnupg', '.kube', '.docker', '.claude', '.claude.json',
  '.config/gh', '.config/gcloud', '.config/op', '.config/git/credentials', '.config/hub',
  '.git-credentials', '.netrc', '.npmrc', '.yarnrc', '.pypirc', '.cargo/credentials',
  '.cargo/credentials.toml', '.gem/credentials', '.terraform.d', '.vault-token',
  '.password-store', '.local/share/keyrings', '.pki', '.mozilla', '.thunderbird',
  '.config/google-chrome', '.config/chromium', '.config/Code', '.vscode-server',
]);

/**
 * @param {Record<string, string | undefined>} env
 * @param {string} key
 * @param {string} fallback
 */
function absEnvDir(env, key, fallback) {
  const raw = typeof env[key] === 'string' ? String(env[key]).trim() : '';
  return raw && path.posix.isAbsolute(raw) ? path.posix.normalize(raw) : fallback;
}

/**
 * @param {string} base
 * @param {string[]} files
 * @param {string[]} dirs
 * @returns {ProtectedPath[]}
 */
function protect(base, files, dirs) {
  return [
    ...files.map((name) => ({ path: path.posix.join(base, name), kind: /** @type {const} */ ('file') })),
    ...dirs.map((name) => ({ path: path.posix.join(base, name), kind: /** @type {const} */ ('dir') })),
  ];
}

/**
 * Home-directory state of a provider CLI on a Linux host.
 *
 * @param {string} providerId
 * @param {{ homeDir: string, env: Record<string, string | undefined> }} ctx
 * @returns {CliStateLayout}
 */
export function cliStateLayout(providerId, { homeDir, env }) {
  const home = path.posix.normalize(homeDir);
  switch (providerId) {
    case 'agy':
    case 'gemini': {
      const geminiDir = path.posix.join(home, '.gemini');
      return {
        stateDirs: [geminiDir],
        configDirs: [],
        protected: protect(
          geminiDir,
          ['settings.json', 'trustedFolders.json', 'GEMINI.md', 'AGENTS.md', '.env', 'antigravity-cli/settings.json', 'antigravity-cli/mcp_config.json'],
          ['config', 'commands', 'extensions', 'policies', 'skills', 'agents', 'hooks'],
        ),
        envKeys: [],
      };
    }
    case 'codex': {
      const codexHome = absEnvDir(env, 'CODEX_HOME', path.posix.join(home, '.codex'));
      return {
        stateDirs: [codexHome],
        configDirs: [],
        protected: protect(
          codexHome,
          ['config.toml', 'AGENTS.md', 'AGENTS.override.md', 'hooks.json'],
          ['rules', 'prompts', 'skills', 'agents', 'plugins', 'packages'],
        ),
        envKeys: ['CODEX_HOME'],
      };
    }
    case 'copilot': {
      const copilotHome = absEnvDir(env, 'COPILOT_HOME', path.posix.join(home, '.copilot'));
      return {
        stateDirs: [copilotHome],
        configDirs: [],
        protected: protect(
          copilotHome,
          ['config.json', 'mcp-config.json', 'copilot-instructions.md'],
          ['agents', 'skills', 'hooks', 'extensions', 'installed-plugins', 'pkg'],
        ),
        envKeys: ['COPILOT_HOME', 'GH_HOST'],
      };
    }
    case 'opencode': {
      const data = path.posix.join(absEnvDir(env, 'XDG_DATA_HOME', path.posix.join(home, '.local', 'share')), 'opencode');
      const state = path.posix.join(absEnvDir(env, 'XDG_STATE_HOME', path.posix.join(home, '.local', 'state')), 'opencode');
      const cache = path.posix.join(absEnvDir(env, 'XDG_CACHE_HOME', path.posix.join(home, '.cache')), 'opencode');
      const config = path.posix.join(absEnvDir(env, 'XDG_CONFIG_HOME', path.posix.join(home, '.config')), 'opencode');
      return {
        stateDirs: [data, state, cache],
        configDirs: [config],
        protected: [...protect(data, [], ['bin', 'plugin']), ...protect(cache, [], ['node_modules', 'bin'])],
        envKeys: [],
      };
    }
    default:
      return { stateDirs: [], configDirs: [], protected: [], envKeys: [] };
  }
}

/**
 * The default state directories of every CLI but `providerId`: another CLI's
 * sign-in is a credential for this run.
 *
 * @param {string} providerId
 * @param {string} homeDir
 * @returns {string[]}  Paths relative to the home directory.
 */
export function otherCliStatePaths(providerId, homeDir) {
  const own = new Set(cliStateLayout(providerId, { homeDir, env: {} }).stateDirs);
  const out = new Set();
  for (const id of ['agy', 'codex', 'copilot', 'opencode']) {
    for (const dir of cliStateLayout(id, { homeDir, env: {} }).stateDirs) {
      if (!own.has(dir)) out.add(path.posix.relative(path.posix.normalize(homeDir), dir));
    }
  }
  return [...out];
}
