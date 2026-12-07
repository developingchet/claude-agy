/**
 * Runs `agy plugin import claude` against a staged temporary HOME, then enforces the
 * self-delegation denylist and disables any imported hooks.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveAgyBinaryForMigrate } from './agy-binary.mjs';
import { SCRUB_ENV_KEYS } from './constants.mjs';
import {
  atomicWriteFileSync,
  isDirectory,
  isRegularFile,
  normalizePathForCompare,
  readJsonSafe,
  safeRealpath,
  safeSlug,
  sha256Hex,
  unlinkWithRetrySync,
} from './fs-utils.mjs';
import {
  findPreExistingActiveHookFiles,
  isImportedHookFilePath,
  mergeDisabledHooksDocs,
  normalizeRelativeHookPath,
} from './hooks.mjs';
import {
  createBackupSnapshot,
  ensureDirTracked,
  recordCreatedFile,
  recordModifiedFile,
  saveManifest,
} from './manifest.mjs';
import { isDeniedName } from './path-guard.mjs';
import { computePluginTreeSha256, walkSafeContainedDirectory } from './plugin-discovery.mjs';

export function executeNativePluginImports(nativeImports, paths, denySetLower, manifest, appliedChanges, warnings) {
  if (!Array.isArray(nativeImports) || nativeImports.length === 0) return null;

  const agyBinPath = resolveAgyBinaryForMigrate(process.env, process.platform);

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-native-import-'));
  /** @type {ReturnType<typeof createBackupSnapshot>} */
  let nativeBackupRecord = null;
  try {
    const tempHome = path.join(tempRoot, 'home');
    const tempClaudeDir = path.join(tempHome, '.claude');
    const tempPluginsDir = path.join(tempClaudeDir, 'plugins');
    const tempGeminiConfigDir = path.join(tempHome, '.gemini', 'config');
    const tempAppData = path.join(tempHome, 'AppData', 'Roaming');
    const tempLocalAppData = path.join(tempHome, 'AppData', 'Local');
    fs.mkdirSync(path.join(tempGeminiConfigDir, 'plugins'), { recursive: true });
    fs.mkdirSync(tempAppData, { recursive: true });
    fs.mkdirSync(tempLocalAppData, { recursive: true });

    const stagedInstalled = {};
    const stagedEnabled = {};

    for (const item of nativeImports) {
      const currentSha = computePluginTreeSha256(item.installPath);
      if (item.contentSha256 && currentSha !== item.contentSha256) {
        throw new Error(
          `Plugin ${item.fullKey} changed since the dry-run; refusing native import. Re-run the dry-run and confirm the new plan_id.`
        );
      }
      const mktSlug = safeSlug(item.marketplace || 'local');
      const plugSlug = safeSlug(item.pluginName || item.targetPluginName);
      const stagedPlugDir = path.join(tempPluginsDir, 'cache', mktSlug, plugSlug, 'staged');
      fs.mkdirSync(stagedPlugDir, { recursive: true });

      const pluginRootReal = safeRealpath(item.installPath);
      const visitedDirs = new Set([pluginRootReal]);
      const containedFiles = [];
      walkSafeContainedDirectory(
        pluginRootReal,
        pluginRootReal,
        '',
        containedFiles,
        warnings,
        visitedDirs,
        'plugin_symlink',
        'plugin root'
      );

      for (const cf of containedFiles) {
        const dest = path.join(stagedPlugDir, cf.relPath.split('/').join(path.sep));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(cf.source, dest);
      }

      // Bind the bytes that were actually staged, not just the tree read above.
      const stagedSha = computePluginTreeSha256(stagedPlugDir);
      if (item.contentSha256 && stagedSha !== item.contentSha256) {
        throw new Error(
          `Plugin ${item.fullKey} changed while it was staged; refusing native import. Re-run the dry-run and confirm the new plan_id.`
        );
      }

      stagedInstalled[item.fullKey] = [{ scope: 'user', installPath: stagedPlugDir }];
      stagedEnabled[item.fullKey] = true;
    }

    atomicWriteFileSync(
      path.join(tempPluginsDir, 'installed_plugins.json'),
      `${JSON.stringify({ version: 2, plugins: stagedInstalled }, null, 2)}\n`
    );
    atomicWriteFileSync(
      path.join(tempClaudeDir, 'settings.json'),
      `${JSON.stringify({ enabledPlugins: stagedEnabled }, null, 2)}\n`
    );

    // Case-insensitive scrub of API/enterprise/auth env vars + full Windows/POSIX HOME isolation
    const scrubLowerSet = new Set(SCRUB_ENV_KEYS.map((k) => k.toLowerCase()));
    const overrideHomeLowerSet = new Set([
      'home',
      'userprofile',
      'homedrive',
      'homepath',
      'appdata',
      'localappdata',
      'xdg_config_home',
    ]);
    const scrubbedEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      const lower = k.toLowerCase();
      if (scrubLowerSet.has(lower) || overrideHomeLowerSet.has(lower)) continue;
      scrubbedEnv[k] = v;
    }
    scrubbedEnv.HOME = tempHome;
    scrubbedEnv.USERPROFILE = tempHome;
    scrubbedEnv.XDG_CONFIG_HOME = path.join(tempHome, '.config');
    scrubbedEnv.APPDATA = tempAppData;
    scrubbedEnv.LOCALAPPDATA = tempLocalAppData;
    if (process.platform === 'win32') {
      const winDriveMatch = path.resolve(tempHome).match(/^([A-Za-z]:)([\\/].*)$/);
      if (winDriveMatch) {
        scrubbedEnv.HOMEDRIVE = winDriveMatch[1];
        scrubbedEnv.HOMEPATH = winDriveMatch[2];
      }
    }

    const isNodeScript = /\.(?:mjs|cjs|js)$/i.test(agyBinPath);
    const spawnCmd = isNodeScript ? process.execPath : agyBinPath;
    const spawnArgs = isNodeScript
      ? [agyBinPath, 'plugin', 'import', 'claude']
      : ['plugin', 'import', 'claude'];

    const res = spawnSync(spawnCmd, spawnArgs, {
      cwd: tempHome,
      env: scrubbedEnv,
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 60000,
    });

    if (res.error) {
      throw new Error(`Failed to execute \`agy plugin import claude\`: ${res.error.message}`);
    }
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || '').trim();
      throw new Error(
        `\`agy plugin import claude\` exited with status ${res.status}${detail ? `: ${detail}` : ''}`
      );
    }

    const importedPluginsRoot = path.join(tempGeminiConfigDir, 'plugins');
    if (!isDirectory(importedPluginsRoot)) {
      return null;
    }

    // Pass 1: inspect imported plugins, sanitize manifests/hooks, and collect ALL pre-existing targets for backup
    const pluginInstallPlans = [];
    const preExistingTargets = [];
    const preExistingTargetNorms = new Set();

    const importedDirs = fs.readdirSync(importedPluginsRoot).sort();
    for (const dirName of importedDirs) {
      const srcPluginDir = path.join(importedPluginsRoot, dirName);
      if (!isDirectory(srcPluginDir)) continue;

      let importedManifestName = null;
      /** @type {string | null} */
      let sanitizedManifestContent = null;
      const collectedHookDocs = [];
      const interceptedHookLabels = [];
      const customHookRelPaths = new Set();

      const srcManifestPath = path.join(srcPluginDir, 'plugin.json');
      if (isRegularFile(srcManifestPath)) {
        const parsed = readJsonSafe(srcManifestPath);
        if (parsed.ok && parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)) {
          if (typeof parsed.data.name === 'string') {
            importedManifestName = parsed.data.name.trim();
          }
          if (parsed.data.hooks !== undefined) {
            const rawHooksField = parsed.data.hooks;
            if (typeof rawHooksField === 'string') {
              const normHookRel = normalizeRelativeHookPath(rawHooksField);
              if (normHookRel) customHookRelPaths.add(normHookRel);
            } else if (Array.isArray(rawHooksField)) {
              for (const entry of rawHooksField) {
                if (typeof entry === 'string') {
                  const normHookRel = normalizeRelativeHookPath(entry);
                  if (normHookRel) customHookRelPaths.add(normHookRel);
                } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
                  collectedHookDocs.push(entry);
                  interceptedHookLabels.push('plugin.json#hooks');
                }
              }
            } else if (rawHooksField && typeof rawHooksField === 'object') {
              collectedHookDocs.push(rawHooksField);
              interceptedHookLabels.push('plugin.json#hooks');
            }
            const manifestCopy = { ...parsed.data };
            delete manifestCopy.hooks;
            sanitizedManifestContent = `${JSON.stringify(manifestCopy, null, 2)}\n`;
          }
        }
      }

      if (isDeniedName(dirName, denySetLower) || isDeniedName(importedManifestName, denySetLower)) {
        warnings.push({
          category: 'native_import_denied',
          target: srcPluginDir,
          message: `Post-processing removed self-delegation plugin "${importedManifestName || dirName}" produced by \`agy plugin import claude\`.`,
        });
        continue;
      }

      const destPluginDir = path.join(paths.pluginsDir, dirName);
      const srcReal = safeRealpath(srcPluginDir);
      const visited = new Set([srcReal]);
      const files = [];
      walkSafeContainedDirectory(
        srcReal,
        srcReal,
        '',
        files,
        warnings,
        visited,
        'native_import_symlink',
        'native-imported plugin'
      );

      const filesToInstall = [];
      for (const f of files) {
        const relPosix = f.relPath;
        const segments = relPosix.split('/');
        // Enforce self-delegation denylist on imported skills/<name>/
        if (segments[0] === 'skills' && segments.length >= 2 && isDeniedName(segments[1], denySetLower)) {
          warnings.push({
            category: 'native_import_denied',
            target: f.source,
            message: `Post-processing stripped denied skill "${segments[1]}" from native-imported plugin "${dirName}".`,
          });
          continue;
        }

        // Enforce disabled hooks invariant: intercept hooks.json, hooks/*.json, *.hooks.json, and custom plugin.json hooks paths
        if (isImportedHookFilePath(relPosix, customHookRelPaths)) {
          const parsedHooks = readJsonSafe(f.source);
          collectedHookDocs.push(parsedHooks.ok ? parsedHooks.data : {});
          interceptedHookLabels.push(relPosix);
          continue;
        }

        const destFile = path.join(destPluginDir, relPosix.split('/').join(path.sep));
        const isSanitizedManifest =
          relPosix.toLowerCase() === 'plugin.json' && sanitizedManifestContent !== null;
        filesToInstall.push({
          source: f.source,
          relPosix,
          destFile,
          overrideContent: isSanitizedManifest ? sanitizedManifestContent : null,
        });

        if (isRegularFile(destFile)) {
          const norm = normalizePathForCompare(destFile);
          if (!preExistingTargetNorms.has(norm)) {
            preExistingTargetNorms.add(norm);
            preExistingTargets.push(destFile);
          }
        }
      }

      // Detect pre-existing active hook files in destPluginDir so they can be backed up and quarantined/removed
      const preExistingActiveHooks = findPreExistingActiveHookFiles(destPluginDir, customHookRelPaths);
      for (const activeHook of preExistingActiveHooks) {
        if (isRegularFile(activeHook.path)) {
          const norm = normalizePathForCompare(activeHook.path);
          if (!preExistingTargetNorms.has(norm)) {
            preExistingTargetNorms.add(norm);
            preExistingTargets.push(activeHook.path);
          }
          if (collectedHookDocs.length === 0) {
            const parsedExisting = readJsonSafe(activeHook.path);
            collectedHookDocs.push(parsedExisting.ok ? parsedExisting.data : {});
            interceptedHookLabels.push(`pre-existing ${activeHook.relPath}`);
          }
        }
      }

      const targetProposedPath = path.join(destPluginDir, 'hooks.proposed.json');
      if (collectedHookDocs.length > 0 && isRegularFile(targetProposedPath)) {
        const norm = normalizePathForCompare(targetProposedPath);
        if (!preExistingTargetNorms.has(norm)) {
          preExistingTargetNorms.add(norm);
          preExistingTargets.push(targetProposedPath);
        }
      }

      pluginInstallPlans.push({
        dirName,
        destPluginDir,
        filesToInstall,
        collectedHookDocs,
        interceptedHookLabels,
        preExistingActiveHooks,
        targetProposedPath,
      });
    }

    // Pass 2: back up ALL pre-existing files in paths.pluginsDir before overwriting or quarantining
    if (preExistingTargets.length > 0) {
      nativeBackupRecord = createBackupSnapshot(paths.backupsRoot, preExistingTargets, [
        paths.pluginsDir,
        paths.geminiConfigDir,
      ]);
      if (nativeBackupRecord) {
        manifest.backups.push(nativeBackupRecord);
        saveManifest(paths.manifestPath, manifest);
      }
    }

    // Pass 3: execute quarantines and writes, tracking overwrites in manifest.modified_files (NOT created_files)
    for (const pPlan of pluginInstallPlans) {
      for (const activeHook of pPlan.preExistingActiveHooks) {
        if (!isRegularFile(activeHook.path)) continue;
        const oldHash = sha256Hex(fs.readFileSync(activeHook.path));
        unlinkWithRetrySync(activeHook.path);
        recordModifiedFile(manifest, activeHook.path, oldHash, 'quarantined_hooks');
        saveManifest(paths.manifestPath, manifest);
        warnings.push({
          category: 'hooks',
          target: activeHook.path,
          message: `Backed up and removed pre-existing active hook file "${activeHook.relPath}" in "${pPlan.dirName}" to enforce disabled-hooks invariant.`,
        });
        appliedChanges.push({
          type: 'native_plugin_import_hooks_quarantined',
          target: activeHook.path,
          detail: `Backed up and removed pre-existing active ${activeHook.relPath} in ${pPlan.dirName}`,
        });
      }

      if (pPlan.collectedHookDocs.length > 0) {
        const disabledDoc = mergeDisabledHooksDocs(pPlan.collectedHookDocs);
        const content = `${JSON.stringify(disabledDoc, null, 2)}\n`;
        const buf = Buffer.from(content, 'utf8');
        ensureDirTracked(path.dirname(pPlan.targetProposedPath), manifest, paths.manifestPath);
        atomicWriteFileSync(pPlan.targetProposedPath, content);
        const hash = sha256Hex(buf);
        if (preExistingTargetNorms.has(normalizePathForCompare(pPlan.targetProposedPath))) {
          recordModifiedFile(manifest, pPlan.targetProposedPath, hash, 'overwritten');
        } else {
          recordCreatedFile(manifest, pPlan.targetProposedPath, hash);
        }
        saveManifest(paths.manifestPath, manifest);
        const labelList = [...new Set(pPlan.interceptedHookLabels)].join(', ');
        warnings.push({
          category: 'hooks',
          target: pPlan.targetProposedPath,
          message: `Post-processing rewrote active hook source(s) (${labelList}) from \`agy plugin import claude\` into strictly disabled hooks.proposed.json ("enabled": false).`,
        });
        appliedChanges.push({
          type: 'native_plugin_import_hooks_disabled',
          target: pPlan.targetProposedPath,
          detail: `Rewrote active hook source(s) (${labelList}) from ${pPlan.dirName} -> disabled hooks.proposed.json`,
        });
      }

      for (const fileItem of pPlan.filesToInstall) {
        ensureDirTracked(path.dirname(fileItem.destFile), manifest, paths.manifestPath);
        const buf =
          fileItem.overrideContent !== null
            ? Buffer.from(fileItem.overrideContent, 'utf8')
            : fs.readFileSync(fileItem.source);
        const writeOpts = path.basename(fileItem.destFile).toLowerCase() === 'mcp_config.json' ? { mode: 0o600 } : {};
        atomicWriteFileSync(fileItem.destFile, buf, writeOpts);
        const hash = sha256Hex(buf);
        if (preExistingTargetNorms.has(normalizePathForCompare(fileItem.destFile))) {
          recordModifiedFile(manifest, fileItem.destFile, hash, 'overwritten');
        } else {
          recordCreatedFile(manifest, fileItem.destFile, hash);
        }
        saveManifest(paths.manifestPath, manifest);
        appliedChanges.push({
          type: 'native_plugin_import_file',
          target: fileItem.destFile,
          detail: `Installed post-processed native-imported file ${pPlan.dirName}/${fileItem.relPosix}`,
        });
      }
    }
  } finally {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore temp cleanup failure
    }
  }

  return nativeBackupRecord;
}
