/**
 * Path containment and validation: realpath containment checks, refusal of
 * UNC/NT-device/DOS-device paths, runtime path resolution and the name denylist.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DANGEROUS_POSIX_PATH_RE,
  DANGEROUS_WIN_PATH_RE,
  DOS_DEVICE_RE,
  SELF_DELEGATION_DENYLIST,
} from './constants.mjs';

export function isInsideRoot(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  return true;
}

export function resolveContainedRealpath(rootReal, targetPath) {
  let resolved;
  try {
    resolved = typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(targetPath)
      : fs.realpathSync(targetPath);
  } catch {
    return null;
  }
  if (!isInsideRoot(rootReal, resolved)) return null;
  return resolved;
}

// Resolve a destination that may not exist yet by realpathing its nearest
// existing ancestor, so a symlink or junction in the chain cannot redirect a
// write outside the root it was planned under.
function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

function strictRealpath(targetPath) {
  try {
    return fs.realpathSync.native(targetPath);
  } catch {
    try {
      return fs.realpathSync(targetPath);
    } catch {
      return null;
    }
  }
}

export function resolveContainedDestination(rootReal, targetPath) {
  const absolute = path.resolve(targetPath);
  const targetStat = lstatOrNull(absolute);
  if (targetStat) {
    // A dangling symlink has no realpath; fail closed instead of treating it
    // as a path that does not exist yet.
    const real = strictRealpath(absolute);
    return real && isInsideRoot(rootReal, real) ? real : null;
  }

  let cursor = absolute;
  const suffix = [];
  for (;;) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    suffix.unshift(path.basename(cursor));
    cursor = parent;
    if (!lstatOrNull(cursor)) continue;
    const ancestorReal = strictRealpath(cursor);
    if (!ancestorReal || !isInsideRoot(rootReal, ancestorReal)) return null;
    return path.join(ancestorReal, ...suffix);
  }
}

// Canonicalize a path through its nearest existing ancestor so a recorded root
// or target that does not exist yet cannot hide a symlinked parent.
export function canonicalAbsolutePath(targetPath) {
  const absolute = path.resolve(targetPath);
  return resolveContainedDestination(path.parse(absolute).root, absolute) || absolute;
}

export function isDangerousRecordPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) return true;
  const dangerousRe = process.platform === 'win32' ? DANGEROUS_WIN_PATH_RE : DANGEROUS_POSIX_PATH_RE;
  if (dangerousRe.test(rawPath)) return true;
  if (process.platform === 'win32' && DOS_DEVICE_RE.test(rawPath)) return true;
  return false;
}

export function validateCliPath(rawPath, label) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw new Error(`Invalid ${label} path`);
  }
  const dangerousRe = process.platform === 'win32' ? DANGEROUS_WIN_PATH_RE : DANGEROUS_POSIX_PATH_RE;
  if (dangerousRe.test(rawPath)) {
    throw new Error(`Rejected unsafe UNC/device/NT-object path for ${label}: ${rawPath}`);
  }
  if (process.platform === 'win32' && DOS_DEVICE_RE.test(rawPath)) {
    throw new Error(`Rejected reserved Windows DOS device name for ${label}: ${rawPath}`);
  }
  const resolved = path.resolve(rawPath);
  if (dangerousRe.test(resolved)) {
    throw new Error(`Rejected unsafe resolved path for ${label}: ${resolved}`);
  }
  if (process.platform === 'win32' && DOS_DEVICE_RE.test(resolved)) {
    throw new Error(`Rejected reserved Windows DOS device name for ${label}: ${resolved}`);
  }
  return resolved;
}

/**
 * Where the key that signs the manifest lives: outside the AGY profile, in
 * the plugin's own state directory (%LOCALAPPDATA%\claude-agy on Windows,
 * $XDG_STATE_HOME/claude-agy or ~/.local/state/claude-agy elsewhere). With
 * --home the same locations below that home are used, ignoring the
 * environment.
 * @param {{ homeDir: string, homeOverridden: boolean }} home
 * @param {{ platform?: string, env?: Record<string, string | undefined> }} [host]
 */
export function resolveManifestKeyPath({ homeDir, homeOverridden }, { platform = process.platform, env = process.env } = {}) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const fromEnv = (name) => {
    const value = homeOverridden ? '' : String(env[name] || '').trim();
    return value && pathApi.isAbsolute(value) ? value : '';
  };
  const base = platform === 'win32'
    ? (fromEnv('LOCALAPPDATA') || pathApi.join(homeDir, 'AppData', 'Local'))
    : (fromEnv('XDG_STATE_HOME') || pathApi.join(homeDir, '.local', 'state'));
  return pathApi.join(base, 'claude-agy', 'migrate', 'manifest.key');
}

export function resolveRuntimePaths(options) {
  const homeOverridden = Boolean(options.home);
  const homeDir = options.home ? validateCliPath(options.home, '--home') : os.homedir();
  const geminiConfigDir = options.geminiConfig
    ? validateCliPath(options.geminiConfig, '--gemini-config')
    : path.join(homeDir, '.gemini', 'config');

  if (path.dirname(geminiConfigDir) === geminiConfigDir) {
    throw new Error(`Invalid --gemini-config directory (cannot be filesystem root): ${geminiConfigDir}`);
  }

  let stateDir;
  if (!options.geminiConfig) {
    stateDir = path.join(homeDir, '.gemini', '.claude-agy-migrate');
  } else if (path.basename(geminiConfigDir).toLowerCase() === 'config') {
    stateDir = path.join(path.dirname(geminiConfigDir), '.claude-agy-migrate');
  } else if (homeOverridden) {
    stateDir = path.join(homeDir, '.gemini', '.claude-agy-migrate');
  } else {
    stateDir = path.join(geminiConfigDir, '.claude-agy-migrate');
  }

  const geminiCliSettingsPath = options.geminiSettings
    ? validateCliPath(options.geminiSettings, '--gemini-settings')
    : path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');

  return {
    homeDir,
    homeOverridden,
    claudeDir: path.join(homeDir, '.claude'),
    claudeJsonPath: path.join(homeDir, '.claude.json'),
    geminiConfigDir,
    pluginsDir: path.join(geminiConfigDir, 'plugins'),
    skillsJsonPath: path.join(geminiConfigDir, 'skills.json'),
    agentsJsonPath: path.join(geminiConfigDir, 'agents.json'),
    agyMcpConfigPath: path.join(geminiConfigDir, 'mcp_config.json'),
    geminiCliSettingsPath,
    stateDir,
    backupsRoot: path.join(stateDir, 'backups'),
    manifestPath: path.join(stateDir, 'manifest.json'),
    manifestKeyPath: resolveManifestKeyPath({ homeDir, homeOverridden }),
  };
}

export function buildExcludeList(extraExcludes = []) {
  const seen = new Set();
  const result = [];
  for (const name of [...SELF_DELEGATION_DENYLIST, ...extraExcludes]) {
    const trimmed = String(name || '').trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(trimmed);
    }
  }
  return { list: result, lowerSet: seen };
}

export function isDeniedName(name, denySetLower) {
  if (!name) return false;
  return denySetLower.has(String(name).trim().toLowerCase());
}
