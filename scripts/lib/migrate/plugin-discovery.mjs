/**
 * Discovery of installed Claude Code plugins and contained walking of their files.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  isDirectory,
  isRegularFile,
  normalizePathForCompare,
  pathExists,
  readJsonSafe,
  safeRealpath,
  sha256Hex,
} from './fs-utils.mjs';
import { isDangerousRecordPath, isInsideRoot, resolveContainedRealpath } from './path-guard.mjs';

/**
 * Python's compiled-bytecode caches (`__pycache__/`, `*.pyc`, `*.pyo`) are
 * rebuilt by the interpreter from the source next to them, differ between
 * Python versions and change whenever a script runs, so they are never
 * migrated, hashed or compared.
 * @param {string} name directory entry name
 * @returns {boolean}
 */
export function isBytecodeCache(name) {
  return name === '__pycache__' || /\.py[co]$/i.test(name);
}

export function walkSafeContainedDirectory(
  sourceDir,
  rootReal,
  relPrefix,
  results,
  warnings,
  visitedDirs,
  warningCategory = 'plugin_symlink',
  rootLabel = 'plugin root',
  maxDepth = Infinity
) {
  if (!pathExists(sourceDir)) return;
  const sourceReal = resolveContainedRealpath(rootReal, sourceDir);
  if (!sourceReal) {
    warnings.push({
      category: warningCategory,
      target: sourceDir,
      message: `Skipped external/escaping symlink or inaccessible directory outside ${rootLabel}.`,
    });
    return;
  }

  let entries;
  try {
    entries = fs.readdirSync(sourceReal).sort();
  } catch (err) {
    warnings.push({
      category: warningCategory === 'plugin_symlink' ? 'plugin_copy' : warningCategory,
      target: sourceDir,
      message: `Unable to read directory: ${err instanceof Error ? err.message : String(err)}`,
    });
    return;
  }

  for (const name of entries) {
    if (isBytecodeCache(name)) continue;
    const fullPath = path.join(sourceReal, name);
    // Relative names are POSIX-style segments; an entry name may itself contain
    // a backslash on POSIX, which must stay part of the name.
    const nextRel = relPrefix ? `${relPrefix}/${name}` : name;
    let lstat;
    try {
      lstat = fs.lstatSync(fullPath);
    } catch {
      continue;
    }

    if (lstat.isSymbolicLink()) {
      let resolved;
      try {
        resolved = fs.realpathSync.native(fullPath);
      } catch {
        warnings.push({
          category: warningCategory,
          target: fullPath,
          message: `Skipped broken symlink inside ${rootLabel}.`,
        });
        continue;
      }

      if (!isInsideRoot(rootReal, resolved)) {
        warnings.push({
          category: warningCategory,
          target: fullPath,
          message: `Skipped external/escaping symlink pointing outside ${rootLabel} (${resolved}).`,
        });
        continue;
      }

      let targetStat;
      try {
        targetStat = fs.statSync(resolved);
      } catch {
        continue;
      }

      if (targetStat.isDirectory()) {
        if (maxDepth <= 0) continue;
        if (visitedDirs.has(resolved)) {
          warnings.push({
            category: warningCategory,
            target: fullPath,
            message: `Skipped cyclic directory symlink inside ${rootLabel}.`,
          });
          continue;
        }
        visitedDirs.add(resolved);
        walkSafeContainedDirectory(
          resolved,
          rootReal,
          nextRel,
          results,
          warnings,
          visitedDirs,
          warningCategory,
          rootLabel,
          maxDepth - 1
        );
      } else if (targetStat.isFile()) {
        results.push({
          source: resolved,
          relPath: nextRel,
        });
      }
      continue;
    }

    if (lstat.isDirectory()) {
      if (maxDepth <= 0) continue;
      const dirReal = resolveContainedRealpath(rootReal, fullPath);
      if (!dirReal) {
        warnings.push({
          category: warningCategory,
          target: fullPath,
          message: `Skipped directory resolving outside ${rootLabel}.`,
        });
        continue;
      }
      if (visitedDirs.has(dirReal)) continue;
      visitedDirs.add(dirReal);
      walkSafeContainedDirectory(
        dirReal,
        rootReal,
        nextRel,
        results,
        warnings,
        visitedDirs,
        warningCategory,
        rootLabel,
        maxDepth - 1
      );
    } else if (lstat.isFile()) {
      const fileReal = resolveContainedRealpath(rootReal, fullPath);
      if (!fileReal) {
        warnings.push({
          category: warningCategory,
          target: fullPath,
          message: `Skipped file resolving outside ${rootLabel}.`,
        });
        continue;
      }
      results.push({
        source: fileReal,
        relPath: nextRel,
      });
    }
  }
}

// Plan approval must bind the bytes that native import will stage, not just the
// plugin name and path.
export function computePluginTreeSha256(pluginRoot) {
  const rootReal = safeRealpath(pluginRoot);
  const files = [];
  walkSafeContainedDirectory(
    rootReal,
    rootReal,
    '',
    files,
    [],
    new Set([rootReal]),
    'plugin_hash_symlink',
    'plugin root'
  );
  // Every file the staging step copies is bound, including the plugin's own
  // delegate/ directory, so a change cannot slip past the plan hash.
  const parts = files
    .sort((a, b) => a.relPath.localeCompare(b.relPath))
    .map((f) => `${f.relPath}\0${sha256Hex(fs.readFileSync(f.source))}`);
  return sha256Hex(parts.join('\n'));
}

// Every path copied out of a plugin tree is relative to the plugin root and
// is joined under the staging directory. A POSIX file name may contain a
// backslash, but no segment may be empty, `.` or `..`, carry a NUL byte, or,
// on Windows where a backslash is a separator, hide further segments.
export function isSafeRelativePath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) return false;
  if (relPath.includes('\0')) return false;
  if (process.platform === 'win32' && relPath.includes('\\')) return false;
  return relPath.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

export function walkSafePluginDirectory(sourceDir, pluginRootReal, destDir, relPrefix, results, warnings, visitedDirs) {
  const rawResults = [];
  walkSafeContainedDirectory(
    sourceDir,
    pluginRootReal,
    relPrefix,
    rawResults,
    warnings,
    visitedDirs,
    'plugin_symlink',
    'plugin root',
    Infinity
  );
  const destRoot = path.resolve(destDir);
  for (const item of rawResults) {
    if (!isSafeRelativePath(item.relPath)) {
      warnings.push({
        category: 'plugin_copy',
        target: item.source,
        message: `Skipped unsafe relative path "${item.relPath}" inside plugin root.`,
      });
      continue;
    }
    const target = path.join(destRoot, item.relPath.split('/').join(path.sep));
    if (!isInsideRoot(destRoot, path.resolve(target))) {
      warnings.push({
        category: 'plugin_copy',
        target: item.source,
        message: `Skipped plugin file whose destination "${target}" escapes the staging directory.`,
      });
      continue;
    }
    results.push({
      source: item.source,
      target,
      relPath: item.relPath,
    });
  }
}

export function discoverInstalledPlugins(paths, enabledPluginsMap, warnings, unreadableSources = []) {
  const pluginsRoot = path.join(paths.claudeDir, 'plugins');
  if (!isDirectory(pluginsRoot)) return [];

  const discovered = new Map(); // fullKey -> descriptor
  const seenInstallPaths = new Set();

  // 1. Claude Code 2.x installed_plugins.json
  const installedJsonPath = path.join(pluginsRoot, 'installed_plugins.json');
  if (isRegularFile(installedJsonPath)) {
    const parsed = readJsonSafe(installedJsonPath);
    if (!parsed.ok) {
      unreadableSources.push(installedJsonPath);
      warnings.push({
        category: 'plugins',
        target: installedJsonPath,
        message: `Could not parse installed_plugins.json: ${parsed.error}`,
      });
    } else if (parsed.data && typeof parsed.data === 'object') {
      const rawMap =
        parsed.data.plugins && typeof parsed.data.plugins === 'object' && !Array.isArray(parsed.data.plugins)
          ? parsed.data.plugins
          : parsed.data;

      for (const [key, value] of Object.entries(rawMap)) {
        if (key === 'version' && typeof value !== 'object') continue;
        const records = Array.isArray(value) ? value : value && typeof value === 'object' ? [value] : [];
        // Prefer user-scoped record if multiple exist, else first valid directory
        const ordered = [...records].sort((a, b) => {
          const aUser = a && a.scope === 'user' ? 0 : 1;
          const bUser = b && b.scope === 'user' ? 0 : 1;
          return aUser - bUser;
        });

        for (const rec of ordered) {
          if (!rec || typeof rec !== 'object') continue;
          const rawInstallPath = rec.installPath || rec.path || rec.dir;
          if (typeof rawInstallPath !== 'string' || !rawInstallPath.trim()) continue;
          if (isDangerousRecordPath(rawInstallPath)) {
            warnings.push({
              category: 'plugins',
              target: rawInstallPath,
              message: 'Skipped installed plugin path with an unsafe UNC/device form.',
            });
            continue;
          }
          const installPath = path.isAbsolute(rawInstallPath)
            ? path.resolve(rawInstallPath)
            : path.resolve(pluginsRoot, rawInstallPath);
          if (!isDirectory(installPath)) continue;

          const atIdx = key.indexOf('@');
          const pluginName = atIdx > 0 ? key.slice(0, atIdx) : key;
          const marketplace = atIdx > 0 ? key.slice(atIdx + 1) : '';
          const fullKey = marketplace ? `${pluginName}@${marketplace}` : pluginName;

          const normInstall = normalizePathForCompare(safeRealpath(installPath));
          seenInstallPaths.add(normInstall);

          if (!discovered.has(fullKey)) {
            discovered.set(fullKey, {
              fullKey,
              pluginName,
              marketplace,
              installPath,
              scope: typeof rec.scope === 'string' && rec.scope.trim() ? rec.scope.trim() : 'user',
              projectPath: typeof rec.projectPath === 'string' && rec.projectPath.trim() ? rec.projectPath.trim() : null,
              source: 'installed_plugins.json',
            });
          }
          break;
        }
      }
    }
  }

  // 2. Flat ~/.claude/plugins/<name>/.claude-plugin/plugin.json
  let dirEntries = [];
  try {
    dirEntries = fs.readdirSync(pluginsRoot).sort();
  } catch {
    dirEntries = [];
  }

  for (const entry of dirEntries) {
    if (entry === 'cache' || entry === 'marketplaces') continue;
    const candidateDir = path.join(pluginsRoot, entry);
    if (!isDirectory(candidateDir)) continue;
    const manifestFile = path.join(candidateDir, '.claude-plugin', 'plugin.json');
    if (!isRegularFile(manifestFile)) continue;

    const candidateReal = safeRealpath(candidateDir);
    const normInstall = normalizePathForCompare(candidateReal);
    if (seenInstallPaths.has(normInstall)) continue;

    const containedManifest = resolveContainedRealpath(candidateReal, manifestFile);
    if (!containedManifest) {
      warnings.push({
        category: 'plugin_symlink',
        target: manifestFile,
        message: 'Skipped flat plugin whose manifest resolves outside plugin root.',
      });
      continue;
    }

    const parsedManifest = readJsonSafe(containedManifest);
    const manifestName =
      parsedManifest.ok && parsedManifest.data && typeof parsedManifest.data.name === 'string'
        ? parsedManifest.data.name.trim()
        : entry;

    const fullKey = `${manifestName}@local`;
    if (!discovered.has(fullKey)) {
      discovered.set(fullKey, {
        fullKey,
        pluginName: manifestName,
        marketplace: 'local',
        installPath: candidateDir,
        dirName: entry,
        source: 'flat_plugin_dir',
      });
    }
  }

  // Attach enabled status from settings.json + settings.local.json
  const result = [];
  for (const desc of discovered.values()) {
    let enabled = true;
    if (Object.prototype.hasOwnProperty.call(enabledPluginsMap, desc.fullKey)) {
      enabled = enabledPluginsMap[desc.fullKey] !== false;
    } else if (Object.prototype.hasOwnProperty.call(enabledPluginsMap, desc.pluginName)) {
      enabled = enabledPluginsMap[desc.pluginName] !== false;
    } else if (desc.dirName && Object.prototype.hasOwnProperty.call(enabledPluginsMap, desc.dirName)) {
      enabled = enabledPluginsMap[desc.dirName] !== false;
    }
    result.push({ ...desc, enabled });
  }

  return result.sort((a, b) => a.fullKey.localeCompare(b.fullKey));
}
