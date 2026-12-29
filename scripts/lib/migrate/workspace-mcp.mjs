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
import { canonicalJson, isRegularFile, normalizePathForCompare, sha256Hex } from './fs-utils.mjs';
import { loadManifest, manifestIntegrity } from './manifest.mjs';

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
 * What earlier applies recorded per workspace file: the servers they wrote,
 * as name to hash, and the hashes of the file as they left it. Those hashes
 * are listed only for a file migration created, since an older file may have
 * had the same server before. A manifest that cannot be read or verified
 * vouches for nothing.
 * @param {any} paths  runtime paths
 * @returns {Map<string, { servers: Map<string, string>, fileHashes: Set<string> }>}
 */
export function recordedWorkspaceServers(paths) {
  /** @type {Map<string, { servers: Map<string, string>, fileHashes: Set<string> }>} */
  const recorded = new Map();
  const recordOf = (/** @type {string} */ file) => {
    const key = normalizePathForCompare(file);
    const record = recorded.get(key) || { servers: new Map(), fileHashes: new Set() };
    recorded.set(key, record);
    return record;
  };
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
    if (isServerRecord(rec) && rec.unverified !== true) recordOf(rec.file).servers.set(rec.name, rec.sha256);
  }
  const trusted = (/** @type {any[]} */ records) => records.filter((rec) => rec && rec.unverified !== true
    && typeof rec.path === 'string' && typeof rec.sha256 === 'string' && isWorkspaceMcpConfig(rec.path));
  const created = new Set(trusted(manifest.created_files).map((rec) => normalizePathForCompare(rec.path)));
  for (const rec of trusted([...manifest.created_files, ...manifest.modified_files])) {
    if (created.has(normalizePathForCompare(rec.path))) recordOf(rec.path).fileHashes.add(rec.sha256);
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

/**
 * Drop the records of servers a sync pruned from a workspace file.
 * @param {Record<string, any>} manifest
 * @param {string} file
 * @param {string[]} names
 */
export function removeWorkspaceServers(manifest, file, names) {
  const norm = normalizePathForCompare(file);
  const removed = new Set(names);
  manifest.workspace_mcp_servers = manifest.workspace_mcp_servers.filter((rec) => !(isServerRecord(rec)
    && normalizePathForCompare(rec.file) === norm && removed.has(rec.name)));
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
