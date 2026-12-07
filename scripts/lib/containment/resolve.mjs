// Locates bubblewrap and confirms that it can create the namespaces a
// contained run uses, before any CLI starts.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { EXIT, fail } from '../cli.mjs';
import { isTestIsolation } from '../util.mjs';
import { BWRAP_NAMESPACE_FLAGS } from './bwrap-args.mjs';

export const CONTAINMENT_STATUS = 'CONTAINMENT_UNAVAILABLE';
// bubblewrap is a system package. PATH is not consulted: a `bwrap` earlier
// on PATH (~/.local/bin, node_modules/.bin) could run the CLI uncontained
// while the envelope reported containment.
export const BWRAP_SYSTEM_DIRS = Object.freeze(['/usr/bin', '/bin', '/usr/local/bin', '/usr/sbin']);
const PROBE_TIMEOUT_MS = 10000;
const TRUE_CANDIDATES = ['/usr/bin/true', '/bin/true'];

/**
 * @param {string} reason
 * @returns {never}
 */
export function refuseContainment(reason) {
  return fail(
    `${reason} The run was refused rather than started without containment. Hint: Run with --contain off, or set containment to off, to use the CLI's own sandbox only.`,
    EXIT.AUTO_UNAVAILABLE,
    CONTAINMENT_STATUS,
  );
}

/**
 * @typedef {object} ResolveFs
 * @property {(p: string) => { isFile(): boolean, uid: number, mode: number }} statSync
 * @property {(p: string, mode?: number) => void} accessSync
 * @property {(p: string) => string} realpathSync
 */

/** @type {ResolveFs} */
const HOST_RESOLVE_FS = {
  statSync: (p) => fs.statSync(p),
  accessSync: (p, mode) => fs.accessSync(p, mode),
  realpathSync: (p) => fs.realpathSync(p),
};

/**
 * Directories searched for bwrap. Test isolation may name others; the
 * ownership checks still apply to whatever is found there.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {readonly string[]}
 */
function searchDirs(env) {
  const raw = isTestIsolation(env) ? String(env.AGY_TEST_BWRAP_DIRS ?? '') : '';
  const dirs = raw.split(':').filter((d) => path.posix.isAbsolute(d));
  return dirs.length > 0 ? dirs : BWRAP_SYSTEM_DIRS;
}

/**
 * Why a file or directory could be replaced by someone other than root, or
 * null when it cannot.
 *
 * @param {string} p
 * @param {ResolveFs} fsApi
 * @returns {string | null}
 */
function untrusted(p, fsApi) {
  let st;
  try { st = fsApi.statSync(p); } catch (err) { return `${p} cannot be inspected (${err?.code ?? err})`; }
  if (st.uid !== 0) return `${p} is not owned by root`;
  if ((st.mode & 0o022) !== 0) return `${p} is writable by its group or by others`;
  return null;
}

/**
 * Finds bubblewrap in the system directories and returns its real path. The
 * file, the directory it really lives in and the directory it was found in
 * must belong to root and not be group- or world-writable.
 *
 * @param {{ env: Record<string, string | undefined>, fsApi?: ResolveFs }} ctx
 * @returns {string}
 */
export function resolveBwrapBinary({ env, fsApi = HOST_RESOLVE_FS }) {
  for (const dir of searchDirs(env)) {
    const candidate = path.posix.join(dir, 'bwrap');
    let isFile = false;
    try { isFile = fsApi.statSync(candidate).isFile(); } catch { isFile = false; }
    if (!isFile) continue;
    let real;
    try { real = fsApi.realpathSync(candidate); } catch { continue; }
    for (const p of [real, path.posix.dirname(real), dir]) {
      const reason = untrusted(p, fsApi);
      if (reason) return refuseContainment(`--contain bwrap refuses ${candidate}: ${reason}.`);
    }
    try { fsApi.accessSync(real, fs.constants.X_OK); } catch { continue; }
    return real;
  }
  return refuseContainment(`--contain bwrap needs bubblewrap, and no bwrap executable was found in ${searchDirs(env).join(', ')}. Install bubblewrap from the distribution (package "bubblewrap").`);
}

/**
 * @typedef {object} BwrapProbe
 * @property {boolean} ok
 * @property {string | null} version
 * @property {string | null} reason
 */

/**
 * @param {{ status: number | null, stdout?: string | Buffer, stderr?: string | Buffer, error?: Error }} res
 */
function firstLine(res) {
  const text = `${res.stderr ?? ''}`.trim() || `${res.stdout ?? ''}`.trim() || res.error?.message || `exit status ${res.status}`;
  return text.split(/\r?\n/)[0].slice(0, 300);
}

/**
 * Reads the bubblewrap version and starts `true` under the namespace flags a
 * run uses. Hosts that forbid unprivileged user namespaces (WSL1, some
 * AppArmor or sysctl policies, many containers) fail here instead of failing
 * the run after the CLI was dispatched.
 *
 * @param {string} bwrapPath
 * @param {{ env: Record<string, string | undefined>, spawnSyncFn?: typeof spawnSync, existsSync?: (p: string) => boolean }} ctx
 * @returns {BwrapProbe}
 */
export function probeBwrap(bwrapPath, { env, spawnSyncFn = spawnSync, existsSync = fs.existsSync }) {
  const opts = { env, shell: false, encoding: /** @type {const} */ ('utf8'), timeout: PROBE_TIMEOUT_MS, windowsHide: true };
  const ver = spawnSyncFn(bwrapPath, ['--version'], opts);
  if (ver.error || ver.status !== 0) return { ok: false, version: null, reason: `bwrap --version failed: ${firstLine(ver)}` };
  const match = /bubblewrap\s+(\d+(?:\.\d+)+)/i.exec(String(ver.stdout ?? ''));
  const version = match ? match[1] : null;
  const trueBin = TRUE_CANDIDATES.find((p) => existsSync(p));
  const target = trueBin ? [trueBin] : [process.execPath, '-e', ''];
  const run = spawnSyncFn(bwrapPath, [
    ...BWRAP_NAMESPACE_FLAGS,
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--',
    ...target,
  ], opts);
  if (run.error || run.status !== 0) {
    return { ok: false, version, reason: `bubblewrap could not create its namespaces on this host: ${firstLine(run)}` };
  }
  return { ok: true, version, reason: null };
}
