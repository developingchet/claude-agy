/**
 * Locates the native agy binary for --use-native-import, refusing Windows interop
 * binaries inside WSL and .cmd/.bat wrappers.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isRegularFile } from './fs-utils.mjs';
import { validateCliPath } from './path-guard.mjs';

function getEnvCaseInsensitive(env, targetKey) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(env, targetKey)) return env[targetKey];
  const lower = targetKey.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function isWslRuntime(env = process.env, platform = process.platform) {
  if (platform !== 'linux') return false;
  if (getEnvCaseInsensitive(env, 'WSL_DISTRO_NAME') || getEnvCaseInsensitive(env, 'WSL_INTEROP')) {
    return true;
  }
  try {
    return /microsoft/i.test(os.release());
  } catch {
    return false;
  }
}

function isExecutableFile(filePath) {
  if (!isRegularFile(filePath)) return false;
  if (process.platform === 'win32') return true;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveAgyBinaryForMigrate(env = process.env, platform = process.platform) {
  const isWsl = isWslRuntime(env, platform);
  const rawAgyBin = getEnvCaseInsensitive(env, 'AGY_BIN');

  if (rawAgyBin !== undefined && String(rawAgyBin).trim() !== '') {
    const trimmed = String(rawAgyBin).trim();
    if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(trimmed)) {
      throw new Error(`Refusing unsafe Windows batch/cmd wrapper for AGY_BIN: ${trimmed}`);
    }
    const validated = validateCliPath(trimmed, 'AGY_BIN');
    if (isWsl && /^\/mnt\/[a-z]\//i.test(validated) && /\.exe$/i.test(validated)) {
      throw new Error(
        `Refusing Windows interop agy.exe inside WSL (${validated}); install native Linux agy inside WSL or set AGY_BIN to native Linux agy.`
      );
    }
    if (!isRegularFile(validated)) {
      throw new Error(`AGY_BIN does not point to an existing file: ${validated}`);
    }
    return validated;
  }

  if (platform === 'win32') {
    const localAppData = getEnvCaseInsensitive(env, 'LOCALAPPDATA') || path.join(os.homedir(), 'AppData', 'Local');
    const defaultWinBin = path.join(localAppData, 'agy', 'bin', 'agy.exe');
    if (isRegularFile(defaultWinBin)) {
      return path.resolve(defaultWinBin);
    }

    const rawPath = getEnvCaseInsensitive(env, 'PATH') || '';
    /** @type {string | null} */
    let foundBatchWrapper = null;
    for (const rawDir of String(rawPath).split(';')) {
      const dir = rawDir.trim().replace(/^"+|"+$/g, '');
      if (!dir) continue;
      const exeCand = path.join(dir, 'agy.exe');
      if (isRegularFile(exeCand)) {
        return path.resolve(exeCand);
      }
      if (!foundBatchWrapper) {
        for (const badExt of ['agy.cmd', 'agy.bat']) {
          const badCand = path.join(dir, badExt);
          if (isRegularFile(badCand)) {
            foundBatchWrapper = badCand;
            break;
          }
        }
      }
    }

    if (foundBatchWrapper) {
      throw new Error(
        `Refusing unsafe Windows batch/cmd wrapper found on PATH (${foundBatchWrapper}); install native agy.exe or set AGY_BIN.`
      );
    }
    throw new Error(
      'Could not locate native agy.exe binary (checked %LOCALAPPDATA%\\agy\\bin\\agy.exe and PATH). Install Antigravity CLI or set AGY_BIN.'
    );
  }

  const rawPath = getEnvCaseInsensitive(env, 'PATH') || '';
  /** @type {string | null} */
  let foundWslInterop = null;
  for (const rawDir of String(rawPath).split(':')) {
    const dir = rawDir.trim();
    if (!dir) continue;
    const cand = path.join(dir, 'agy');
    if (isExecutableFile(cand)) {
      const resolvedCand = path.resolve(cand);
      if (isWsl && /^\/mnt\/[a-z]\//i.test(resolvedCand)) {
        if (!foundWslInterop) foundWslInterop = resolvedCand;
        continue;
      }
      return resolvedCand;
    }
    if (isWsl && !foundWslInterop) {
      const exeCand = path.join(dir, 'agy.exe');
      if (isRegularFile(exeCand) && /^\/mnt\/[a-z]\//i.test(path.resolve(exeCand))) {
        foundWslInterop = path.resolve(exeCand);
      }
    }
  }

  if (isWsl && foundWslInterop) {
    throw new Error(
      `Refusing Windows interop agy binary inside WSL (${foundWslInterop}); install native Linux agy inside WSL or set AGY_BIN.`
    );
  }
  throw new Error('Could not locate native agy binary on PATH. Install Antigravity CLI or set AGY_BIN.');
}
