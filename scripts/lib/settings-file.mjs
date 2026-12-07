// Moves a long generated `--settings` value into an owner-only file.
//
// `agy --help` documents `--settings` as "a JSON object of settings.json keys,
// inline or as a file path". Synced permission rules can make the inline
// object longer than a command line allows (Windows caps the whole line at
// 32767 characters, Linux one argument at 128 KiB), which fails the spawn
// with ENAMETOOLONG or E2BIG. Short values stay inline so the common case
// leaves nothing on disk.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const INLINE_SETTINGS_MAX_CHARS = 8000;

/**
 * Returns the argument list with an over-long `--settings` value replaced by
 * the path of a file holding it, and a cleanup that removes that file.
 * @param {string[]} args
 * @param {{ maxInline?: number, tmpRoot?: string }} [options]
 * @returns {{ args: string[], settingsFile: string|null, cleanup: () => void }}
 */
export function externalizeLongSettings(args, { maxInline = INLINE_SETTINGS_MAX_CHARS, tmpRoot = os.tmpdir() } = {}) {
  const idx = args.indexOf('--settings');
  const value = idx >= 0 ? args[idx + 1] : undefined;
  if (typeof value !== 'string' || value.length <= maxInline) {
    return { args: [...args], settingsFile: null, cleanup: () => {} };
  }
  JSON.parse(value);
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'claude-agy-settings-'));
  const cleanup = () => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort: the directory is owner-only */ }
  };
  try {
    if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, value, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    const next = [...args];
    next[idx + 1] = file;
    return { args: next, settingsFile: file, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}
