/**
 * The fixed places migration writes to, and the checks every write, removal
 * and restore makes against them.
 *
 * The manifest and the backups live under ~/.gemini, where anything with write
 * access to the AGY profile can edit them, so a path read from either is never
 * trusted on its own. A path is a migration destination only when it lies in:
 *
 *   - the AGY configuration directory (--gemini-config),
 *   - the AGY settings file (--gemini-settings) itself,
 *   - a repository's .agents/ directory, or
 *   - a repository's AGENTS.md,
 *
 * where a repository is a directory holding .git that is not the filesystem
 * root, the home directory or one of its ancestors. No component between that
 * root and the destination may be a symlink or junction.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { normalizePathForCompare, pathExists, safeRealpath } from './fs-utils.mjs';
import { canonicalAbsolutePath, isInsideRoot } from './path-guard.mjs';

function samePath(a, b) {
  return normalizePathForCompare(a) === normalizePathForCompare(b);
}

/**
 * True for the filesystem root, a home directory, or an ancestor of one. Both
 * the lexical and the real form are checked, against the migration's home and
 * the account's real home.
 * @param {string} dir
 * @param {string} homeDir
 */
export function isBroadDirectory(dir, homeDir) {
  const forms = [path.resolve(dir), safeRealpath(dir)];
  const homes = [homeDir, os.homedir()].filter(Boolean).flatMap((h) => [path.resolve(h), safeRealpath(h)]);
  return forms.some((form) => (
    path.dirname(form) === form || homes.some((home) => isInsideRoot(form, home))
  ));
}

/**
 * @param {string} dir
 * @param {string} homeDir
 */
export function isRepositoryRoot(dir, homeDir) {
  return pathExists(path.join(dir, '.git')) && !isBroadDirectory(dir, homeDir);
}

/**
 * The first symlink or junction strictly below root on the way to target, or
 * null. Components that do not exist yet end the walk.
 * @param {string} root
 * @param {string} target
 */
export function linkBelowRoot(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  if (rel === '') return null;
  let cursor = path.resolve(root);
  for (const part of rel.split(path.sep)) {
    cursor = path.join(cursor, part);
    let stat;
    try {
      stat = fs.lstatSync(cursor);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink()) return cursor;
  }
  return null;
}

/**
 * The fixed root a migration destination belongs to, or null when the path is
 * not one.
 * @param {string} target
 * @param {{ homeDir: string, geminiConfigDir: string, geminiCliSettingsPath: string }} paths
 * @returns {string | null}
 */
export function migrationDestinationRoot(target, paths) {
  const abs = path.resolve(target);
  if (samePath(abs, paths.geminiCliSettingsPath)) return path.dirname(abs);
  const configDir = path.resolve(paths.geminiConfigDir);
  if (!samePath(abs, configDir) && isInsideRoot(configDir, abs) && !isBroadDirectory(configDir, paths.homeDir)) {
    return configDir;
  }
  const parts = abs.split(path.sep);
  const agentsIndex = parts.indexOf('.agents');
  if (agentsIndex > 0 && agentsIndex < parts.length - 1) {
    const joined = parts.slice(0, agentsIndex).join(path.sep);
    const repo = joined === '' || joined.endsWith(':') ? `${joined}${path.sep}` : joined;
    if (isRepositoryRoot(repo, paths.homeDir)) return repo;
  }
  if (path.basename(abs) === 'AGENTS.md' && isRepositoryRoot(path.dirname(abs), paths.homeDir)) {
    return path.dirname(abs);
  }
  return null;
}

/**
 * Why a path is not a safe migration destination, or null when it is: it must
 * belong to a fixed root, resolve inside that root's real path, and have no
 * link below the root.
 * @param {string} target
 * @param {{ homeDir: string, geminiConfigDir: string, geminiCliSettingsPath: string }} paths
 */
export function unsafeDestinationReason(target, paths) {
  const root = migrationDestinationRoot(target, paths);
  if (!root) return 'it is outside the AGY configuration, the AGY settings file and repository .agents/ directories';
  const link = linkBelowRoot(root, target);
  if (link) return `${link} is a symlink or junction`;
  // Both sides resolve through their nearest existing ancestor, so a root
  // that does not exist yet (a first apply) still compares by real path.
  if (!isInsideRoot(canonicalAbsolutePath(root), canonicalAbsolutePath(target))) return `it resolves outside ${root}`;
  return null;
}

/**
 * Throw unless target is a safe migration destination.
 * @param {string} target
 * @param {{ homeDir: string, geminiConfigDir: string, geminiCliSettingsPath: string }} paths
 * @param {string} verb
 */
export function assertSafeDestination(target, paths, verb) {
  const reason = unsafeDestinationReason(target, paths);
  if (reason) throw new Error(`Refusing to ${verb} ${target}: ${reason}`);
}

/**
 * Whether a file migration created may be removed by --sync: it must lie in a
 * migration-owned namespace, plugins/claude-<name>/ in the AGY configuration or
 * .agents/plugins/claude-<name>/ of a repository the current plan resolved
 * (claude-project for repository assets and claude-<slug> for repo-scoped
 * plugins), and be a safe destination. Aggregate files a user may share, such
 * as AGY's own mcp_config.json or a repository's .agents/mcp_config.json, never
 * qualify.
 * @param {string} target
 * @param {{ homeDir: string, geminiConfigDir: string, geminiCliSettingsPath: string, pluginsDir: string }} paths
 * @param {string[]} planRepos  repository roots the fresh plan resolved
 */
export function removableNamespaceRoot(target, paths, planRepos) {
  const abs = path.resolve(target);
  const absReal = canonicalAbsolutePath(abs);
  const pluginsDir = path.resolve(paths.pluginsDir);
  const candidates = [];
  if (isInsideRoot(pluginsDir, abs) && !samePath(pluginsDir, abs)) {
    const first = path.relative(pluginsDir, abs).split(path.sep)[0];
    if (first.startsWith('claude-') && first !== path.relative(pluginsDir, abs)) candidates.push(path.join(pluginsDir, first));
  }
  for (const repo of planRepos) {
    const repoRoot = safeRealpath(repo);
    if (isBroadDirectory(repoRoot, paths.homeDir)) continue;
    const repoPluginsDir = path.join(repoRoot, '.agents', 'plugins');
    if (!isInsideRoot(repoPluginsDir, absReal) || samePath(repoPluginsDir, absReal)) continue;
    const rel = path.relative(repoPluginsDir, absReal);
    const first = rel.split(path.sep)[0];
    if (first.startsWith('claude-') && first !== rel) {
      candidates.push(path.join(repoPluginsDir, first));
    }
  }
  const namespace = candidates[0];
  if (!namespace || unsafeDestinationReason(abs, paths)) return null;
  return namespace;
}
