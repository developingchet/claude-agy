// Optional macOS Seatbelt containment (`--contain seatbelt` via sandbox-exec).
// Matches bubblewrap's honest boundary: network stays shared, the CLI's own
// state directory stays writable with protected configuration read-only,
// credential directories are denied for reads, and writes outside the
// workspace, temp directories, and state directory are denied.
//
// In Seatbelt profiles (version 1), the last matching rule wins, so deny rules
// for credential reads and protected config/git writes are emitted AFTER the
// broader allow rules.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { refuseContainment } from './resolve.mjs';

export const SEATBELT_BINARY = '/usr/bin/sandbox-exec';

/**
 * Escape a filesystem path for a Seatbelt TinyScheme string literal.
 * Refuses NUL bytes and control characters.
 * @param {string} value
 * @returns {string}
 */
export function escapeSeatbeltString(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) {
    refuseContainment(`Containment path contains control characters and cannot be placed in a Seatbelt profile: ${JSON.stringify(value)}`);
  }
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Resolve `/usr/bin/sandbox-exec` strictly on macOS, verifying root ownership
 * and refusing group/world-writable binaries or parent directories.
 * @param {{ platform?: string, fsProbe?: { realpath?: (p: string) => string, stat?: (p: string) => { uid: number, mode: number, isFile: () => boolean, isDirectory: () => boolean } } }} [opts]
 * @returns {string}
 */
export function resolveSeatbeltBinary(opts = {}) {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'darwin') {
    refuseContainment(`--contain seatbelt requires macOS (darwin); this host is ${platform}.`);
  }
  const statFn = opts.fsProbe?.stat ?? ((p) => fs.statSync(p));
  const realpathFn = opts.fsProbe?.realpath ?? ((p) => fs.realpathSync(p));
  let realPath;
  try {
    realPath = realpathFn(SEATBELT_BINARY);
  } catch {
    refuseContainment(`macOS Seatbelt binary ${SEATBELT_BINARY} was not found.`);
  }
  for (const target of [realPath, path.posix.dirname(realPath)]) {
    let st;
    try {
      st = statFn(target);
    } catch {
      refuseContainment(`Could not stat ${target} while verifying macOS Seatbelt.`);
    }
    if (st.uid !== 0 || (st.mode & 0o022) !== 0) {
      refuseContainment(`${target} must be owned by root and not writable by group or others.`);
    }
  }
  return realPath;
}

/**
 * Probe whether `sandbox-exec` can enforce a minimal profile on this host.
 * @param {string} binary
 * @param {{ env?: Record<string, string | undefined>, runner?: typeof spawnSync }} [opts]
 * @returns {{ ok: boolean, version: string | null, reason: string | null }}
 */
export function probeSeatbelt(binary, opts = {}) {
  const run = opts.runner ?? spawnSync;
  const res = run(binary, ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
    env: opts.env,
    shell: false,
    timeout: 5000,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.error) return { ok: false, version: null, reason: `sandbox-exec probe failed: ${res.error.message}` };
  if (res.status !== 0) {
    const detail = String(res.stderr || res.stdout || '').trim().slice(0, 200);
    return { ok: false, version: null, reason: `sandbox-exec probe exited ${res.status}${detail ? `: ${detail}` : ''}` };
  }
  return { ok: true, version: 'seatbelt', reason: null };
}

/**
 * Build a Seatbelt `(version 1)` profile string.
 * @param {{
 *   writableDirs: readonly string[],
 *   stateDirs: readonly string[],
 *   credentialPaths: readonly string[],
 *   protectedReadOnlyPaths: readonly string[],
 *   tempDirs?: readonly string[],
 * }} layout
 * @returns {string}
 */
export function buildSeatbeltProfile(layout) {
  const lines = [
    '(version 1)',
    '(deny default)',
    '(allow process*)',
    '(allow signal)',
    '(allow sysctl-read)',
    '(allow mach-lookup)',
    '(allow ipc-posix-shm)',
    '(allow network*)',
    '(allow file-read*)',
  ];

  // Last matching rule wins: deny credential reads AFTER the broad file-read*.
  const deniedReads = [...new Set((layout.credentialPaths || []).filter((p) => typeof p === 'string' && p.startsWith('/')))];
  for (const credPath of deniedReads) {
    const esc = escapeSeatbeltString(credPath);
    lines.push(`(deny file-read* (subpath "${esc}") (literal "${esc}"))`);
  }

  // Allow writes strictly to /dev/null, temp dirs, writable workspaces, and CLI state dirs.
  lines.push('(allow file-write* (literal "/dev/null") (literal "/dev/zero"))');
  const writeDirs = [
    ...(layout.tempDirs ?? ['/tmp', '/private/tmp', '/private/var/folders', os.tmpdir()]),
    ...(layout.writableDirs || []),
    ...(layout.stateDirs || []),
  ];
  for (const dir of [...new Set(writeDirs.filter((p) => typeof p === 'string' && p.startsWith('/')))]) {
    const esc = escapeSeatbeltString(dir);
    lines.push(`(allow file-write* (subpath "${esc}"))`);
  }

  // Deny writes to protected CLI config files/dirs and workspace git controls AFTER allow rules.
  const deniedWrites = [...new Set((layout.protectedReadOnlyPaths || []).filter((p) => typeof p === 'string' && p.startsWith('/')))];
  for (const roPath of deniedWrites) {
    const esc = escapeSeatbeltString(roPath);
    lines.push(`(deny file-write* (subpath "${esc}") (literal "${esc}"))`);
  }

  return lines.join('\n');
}
