/**
 * Ownership and exposure of the servers migration writes into a repository's
 * .agents/mcp_config.json.
 *
 * That file belongs to the user as much as to migration, so the manifest
 * records each server migration wrote by name and hash. A server that still
 * has its recorded hash may be updated by a later migration and removed by
 * uninstall; any other server stays as it is.
 */

import path from 'node:path';

import { runGitSync } from '../git-snapshot.mjs';
import { SECRET_KEY_PATTERN } from './constants.mjs';
import { canonicalJson, isRegularFile, normalizePathForCompare, sha256Hex } from './fs-utils.mjs';
import { loadManifest, manifestIntegrity } from './manifest.mjs';

const PLACEHOLDER_RE = /^(?:Bearer\s+)?\$\{[A-Za-z_][A-Za-z0-9_]*\}$/i;
const URL_CREDENTIALS_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/i;

/**
 * @param {object} server  a server definition in AGY's format
 */
export function workspaceServerHash(server) {
  return sha256Hex(canonicalJson(server));
}

/**
 * @param {string} file
 */
export function isWorkspaceMcpConfig(file) {
  const resolved = path.resolve(file);
  return path.basename(resolved) === 'mcp_config.json' && path.basename(path.dirname(resolved)) === '.agents';
}

/**
 * @param {any} rec  one of manifest.workspace_mcp_servers
 */
export function isServerRecord(rec) {
  return Boolean(rec) && [rec.file, rec.name, rec.sha256].every((value) => typeof value === 'string');
}

/**
 * Servers earlier applies wrote, as name to hash per file. A manifest that
 * cannot be read or verified vouches for none.
 * @param {any} paths  runtime paths
 * @returns {Map<string, Map<string, string>>}
 */
export function recordedWorkspaceServers(paths) {
  /** @type {Map<string, Map<string, string>>} */
  const recorded = new Map();
  if (!isRegularFile(paths.manifestPath)) return recorded;
  let manifest;
  try {
    manifest = loadManifest(paths);
  } catch {
    // The apply reports an unreadable manifest before its first write.
    return recorded;
  }
  if (manifestIntegrity(manifest).status !== 'verified') return recorded;
  for (const rec of manifest.workspace_mcp_servers) {
    if (!isServerRecord(rec) || rec.unverified === true) continue;
    const key = normalizePathForCompare(rec.file);
    if (!recorded.has(key)) recorded.set(key, new Map());
    /** @type {Map<string, string>} */ (recorded.get(key)).set(rec.name, rec.sha256);
  }
  return recorded;
}

/**
 * @param {Record<string, any>} manifest
 * @param {string} file
 * @param {{ name: string, sha256: string }[]} servers
 */
export function recordWorkspaceServers(manifest, file, servers) {
  const resolved = path.resolve(file);
  const written = new Set(servers.map((server) => server.name));
  manifest.workspace_mcp_servers = [
    ...manifest.workspace_mcp_servers.filter((rec) => isServerRecord(rec) && (
      normalizePathForCompare(rec.file) !== normalizePathForCompare(resolved) || !written.has(rec.name)
    )),
    ...servers.map(({ name, sha256 }) => ({ file: resolved, name, sha256 })),
  ];
}

function holdsSecret(name, value) {
  if (typeof value !== 'string' || !value.trim() || PLACEHOLDER_RE.test(value.trim())) return false;
  return SECRET_KEY_PATTERN.test(name) || URL_CREDENTIALS_RE.test(value.trim());
}

/**
 * Whether a Claude Code server definition carries a credential as text: an
 * HTTP header, a secret-named env value or argument, or a URL with a
 * password or a secret-named parameter. `${VAR}` references do not count.
 * @param {any} config
 */
export function carriesCredential(config) {
  if (!config || typeof config !== 'object') return false;
  const headers = Object.values(config.headers && typeof config.headers === 'object' ? config.headers : {});
  if (headers.some((value) => typeof value === 'string' && value.trim() && !PLACEHOLDER_RE.test(value.trim()))) return true;
  if (Object.entries(config.env && typeof config.env === 'object' ? config.env : {}).some(([k, v]) => holdsSecret(k, v))) return true;
  const args = (Array.isArray(config.args) ? config.args : []).filter((arg) => typeof arg === 'string');
  for (const [i, arg] of args.entries()) {
    if (URL_CREDENTIALS_RE.test(arg)) return true;
    const option = /^--?([^=]+)(?:=(.*))?$/.exec(arg);
    if (option && holdsSecret(option[1], option[2] ?? args[i + 1] ?? '')) return true;
  }
  for (const raw of [config.serverUrl, config.httpUrl, config.url]) {
    if (typeof raw !== 'string') continue;
    if (URL_CREDENTIALS_RE.test(raw.trim())) return true;
    const query = raw.includes('?') ? raw.slice(raw.indexOf('?') + 1) : '';
    if ([...new URLSearchParams(query)].some(([k, v]) => holdsSecret(k, v))) return true;
  }
  return false;
}

/**
 * Whether git leaves a file of a repository out of `git add`. False for a
 * tracked file and when git cannot tell.
 * @param {string} repoRoot
 * @param {string} relPath  with forward slashes
 */
export function isIgnoredByGit(repoRoot, relPath) {
  return runGitSync(repoRoot, ['check-ignore', '--quiet', '--', relPath], process.env).status === 0;
}
