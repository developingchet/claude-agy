/**
 * The key that signs the migration manifest, and the manifest's MAC.
 *
 * The manifest lives in the AGY profile, which an AGY agent can write, so its
 * recorded hashes cannot by themselves tell a destination migration wrote from
 * one the user edited. Every manifest write therefore records an HMAC-SHA256
 * over the manifest's canonical JSON, keyed by 32 random bytes kept outside the
 * AGY profile: %LOCALAPPDATA%\claude-agy\migrate on Windows and
 * $XDG_STATE_HOME/claude-agy/migrate (~/.local/state by default) elsewhere
 * (resolveManifestKeyPath in path-guard.mjs).
 *
 * The key file must be a regular file owned by the current account with no
 * group or other permission bits and a single link; anything else is refused
 * rather than trusted or replaced.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { canonicalJson } from './fs-utils.mjs';
import { canonicalAbsolutePath, isInsideRoot } from './path-guard.mjs';

export const MANIFEST_MAC_ALGORITHM = 'hmac-sha256';
const KEY_HEX_RE = /^([0-9a-f]{64})\r?\n?$/;
const MAC_HEX_RE = /^[0-9a-f]{64}$/;

// The key must not sit where the AGY profile could read or replace it.
function assertKeyOutsideProfile(paths) {
  const keyReal = canonicalAbsolutePath(paths.manifestKeyPath);
  const profileRoots = [path.join(paths.homeDir, '.gemini'), paths.geminiConfigDir, paths.stateDir];
  for (const root of profileRoots) {
    if (isInsideRoot(canonicalAbsolutePath(root), keyReal)) {
      throw new Error(`The manifest key ${paths.manifestKeyPath} lies inside the AGY profile (${root}), where an AGY agent could read it. Point XDG_STATE_HOME or LOCALAPPDATA elsewhere.`);
    }
  }
}

function keyRefusal(keyPath, reason, remedy) {
  return new Error(`Refusing the manifest key ${keyPath}: ${reason}. ${remedy}`);
}

const DELETE_REMEDY = 'Delete it: the next applied migration creates a new key, and until then --sync, --uninstall and --restore treat the manifest as unverified.';

function assertKeyFileSafe(keyPath, stat) {
  if (stat.isSymbolicLink()) throw keyRefusal(keyPath, 'it is a symbolic link', DELETE_REMEDY);
  if (!stat.isFile()) throw keyRefusal(keyPath, 'it is not a regular file', DELETE_REMEDY);
  if (process.platform === 'win32') return;
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw keyRefusal(keyPath, `it is owned by uid ${stat.uid}, not by the current account`, DELETE_REMEDY);
  }
  if ((stat.mode & 0o077) !== 0) {
    const mode = (stat.mode & 0o777).toString(8).padStart(4, '0');
    throw keyRefusal(keyPath, `other accounts have access to it (mode ${mode})`, `Restrict it with chmod 600 ${keyPath}.`);
  }
  if (stat.nlink > 1) throw keyRefusal(keyPath, 'it has more than one hard link', DELETE_REMEDY);
}

/**
 * The manifest key, or null when none exists yet.
 * @param {{ manifestKeyPath: string, homeDir: string, geminiConfigDir: string, stateDir: string }} paths
 * @returns {Buffer | null}
 */
export function readManifestKey(paths) {
  const keyPath = paths.manifestKeyPath;
  assertKeyOutsideProfile(paths);
  let stat;
  try {
    stat = fs.lstatSync(keyPath);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return null;
    throw keyRefusal(keyPath, `it cannot be inspected (${err instanceof Error ? err.message : String(err)})`, DELETE_REMEDY);
  }
  assertKeyFileSafe(keyPath, stat);
  const match = KEY_HEX_RE.exec(fs.readFileSync(keyPath, 'utf8'));
  if (!match) throw keyRefusal(keyPath, 'it does not hold a 32-byte hex key', DELETE_REMEDY);
  return Buffer.from(match[1], 'hex');
}

/**
 * The manifest key, created owner-only on first use.
 * @param {{ manifestKeyPath: string, homeDir: string, geminiConfigDir: string, stateDir: string }} paths
 * @returns {Buffer}
 */
export function ensureManifestKey(paths) {
  const existing = readManifestKey(paths);
  if (existing) return existing;
  const keyPath = paths.manifestKeyPath;
  fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
  const key = crypto.randomBytes(32);
  let fd;
  try {
    fd = fs.openSync(keyPath, 'wx', 0o600);
  } catch (err) {
    // Another migration created it in the meantime; use that one.
    if (err && typeof err === 'object' && 'code' in err && err.code === 'EEXIST') {
      const raced = readManifestKey(paths);
      if (raced) return raced;
    }
    throw err;
  }
  try {
    fs.writeSync(fd, `${key.toString('hex')}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return key;
}

/**
 * The MAC of a parsed manifest: HMAC-SHA256 over its canonical JSON without
 * the `integrity` field.
 * @param {Buffer} key
 * @param {Record<string, any>} data
 */
export function computeManifestMac(key, data) {
  const { integrity: _ignored, ...body } = data;
  return crypto.createHmac('sha256', key).update(canonicalJson(body), 'utf8').digest('hex');
}

/**
 * Whether a parsed manifest carries a MAC that this key produced.
 * @param {Buffer | null} key
 * @param {Record<string, any>} data
 * @returns {{ status: 'verified' | 'unverified', reason: string | null }}
 */
export function verifyManifestMac(key, data) {
  const integrity = data && typeof data.integrity === 'object' && data.integrity ? data.integrity : null;
  if (!integrity || integrity.algorithm !== MANIFEST_MAC_ALGORITHM || !MAC_HEX_RE.test(String(integrity.mac || ''))) {
    return { status: 'unverified', reason: 'missing_mac' };
  }
  if (!key) return { status: 'unverified', reason: 'missing_key' };
  const expected = Buffer.from(computeManifestMac(key, data), 'hex');
  const given = Buffer.from(integrity.mac, 'hex');
  return crypto.timingSafeEqual(expected, given)
    ? { status: 'verified', reason: null }
    : { status: 'unverified', reason: 'mac_mismatch' };
}
