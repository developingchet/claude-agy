// The home-directory state AGY needs inside a contained run, the
// configuration in that state that the run must not change, and the
// credential locations no contained run may mount.
//
// Containment hides the home directory and mounts back only AGY's state
// directory. AGY keeps its sign-in, sessions and caches there, so the
// directory is mounted read-write; the wrapper names the paths for bwrap and
// never opens, reads or copies anything inside them. Everything a later,
// uncontained run would load from that directory (settings, MCP servers,
// hooks, commands, skills, agents, policies, trusted folders, global
// instructions and plugins) is protected: an existing path is mounted
// read-only over the state directory, a missing directory is covered by an
// empty read-only tmpfs, and a missing file that the run creates is moved
// aside after the run (see quarantine.mjs). The list covers the locations the
// sources below document; a release that reads configuration from a new place
// is not protected until the list is extended.
//
// Sources:
// - AGY keeps its settings in ~/.gemini/antigravity-cli/settings.json and its
//   skills, agents, plugins and MCP servers in ~/.gemini/config/
//   (skills/delegate/references/cli-and-docs.md, scripts/lib/migrate/).
// - ~/.gemini is shared with Google's other Gemini tools, which load
//   settings.json, trustedFolders.json, GEMINI.md, .env, commands/,
//   extensions/, policies/, skills/ and agents/ from it,
//   https://github.com/google-gemini/gemini-cli/blob/main/docs/get-started/configuration.md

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
// contained run may mount or write. Other coding-agent CLIs keep their
// sign-in in the state directories at the end of the list.
export const CREDENTIAL_PATHS = Object.freeze([
  '.ssh', '.aws', '.azure', '.gnupg', '.kube', '.docker', '.claude', '.claude.json',
  '.config/gh', '.config/gcloud', '.config/op', '.config/git/credentials', '.config/hub',
  '.git-credentials', '.netrc', '.npmrc', '.yarnrc', '.pypirc', '.cargo/credentials',
  '.cargo/credentials.toml', '.gem/credentials', '.terraform.d', '.vault-token',
  '.password-store', '.local/share/keyrings', '.pki', '.mozilla', '.thunderbird',
  '.config/google-chrome', '.config/chromium', '.config/Code', '.vscode-server',
  '.codex', '.copilot', '.local/share/opencode', '.local/state/opencode', '.cache/opencode',
]);

// AGY's state directory, relative to the home directory.
const AGY_STATE_DIR = '.gemini';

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
 * Home-directory state of a containment profile on a Linux host: `agy` for a
 * delegated run, anything else (the `verify` commands of a task) for none.
 *
 * @param {string} profile
 * @param {{ homeDir: string }} ctx
 * @returns {CliStateLayout}
 */
export function cliStateLayout(profile, { homeDir }) {
  if (profile !== 'agy') return { stateDirs: [], configDirs: [], protected: [], envKeys: [] };
  const geminiDir = path.posix.join(path.posix.normalize(homeDir), AGY_STATE_DIR);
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

/**
 * AGY's state directory for every profile but `agy`: its sign-in is a
 * credential to any other contained process.
 *
 * @param {string} profile
 * @returns {string[]}  Paths relative to the home directory.
 */
export function otherCliStatePaths(profile) {
  return profile === 'agy' ? [] : [AGY_STATE_DIR];
}
