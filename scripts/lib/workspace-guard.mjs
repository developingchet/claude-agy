// Pre-run copy of the workspace so a write that client-side enforcement
// refuses after the fact can be undone. AGY reports file writes only once
// they run, so the copy has to exist before the task starts. Git work trees
// copy their tracked and untracked, not ignored, files; other directories are
// walked without `.git` and `node_modules`. Files over the size caps are
// recorded without a copy and cannot be restored.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SUBMODULE_ISOLATION_CONFIG, gitProgram, withSubmodulesIgnored } from './git-isolation.mjs';
import { filterEnv } from './host-env.mjs';
import { normPath, realPathSafe } from './util.mjs';

export const GUARD_LIMITS = Object.freeze({
  maxFileBytes: 4 * 1024 * 1024,
  maxTotalBytes: 128 * 1024 * 1024,
  maxFiles: 20000,
});

const SKIP_DIRS = new Set(['.git', 'node_modules']);

/**
 * @typedef {object} GuardRoot
 * @property {string} abs
 * @property {string} realAbs real path of the root, the base of every manifest key
 * @property {string} key normalized absolute path
 * @property {string|null} realKey normalized real path
 * @property {boolean} git
 * @property {boolean} complete every not-ignored file was listed
 *
 * @typedef {object} RestoreResult
 * @property {boolean} reverted
 * @property {'restored'|'deleted'|'unchanged'|'none'} action
 * @property {string} detail
 *
 * @typedef {object} WorkspaceGuard
 * @property {(p: string) => boolean} isInside
 * @property {(p: string) => RestoreResult} restore
 * @property {{files: number, copied: number, bytes: number, truncated: boolean}} stats
 * @property {() => void} cleanup
 */

/**
 * @param {string} cwd
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 */
function git(cwd, args, env) {
  return spawnSync(gitProgram(env), [
    '-c', 'core.fsmonitor=false',
    ...SUBMODULE_ISOLATION_CONFIG,
    '--no-optional-locks',
    ...withSubmodulesIgnored(args),
  ], {
    cwd,
    env: filterEnv(env, (upper) => upper.startsWith('GIT_')),
    shell: false,
    windowsHide: true,
    encoding: 'buffer',
    timeout: 20000,
    maxBuffer: 64 * 1024 * 1024,
  });
}

/**
 * Normalize a path as AGY reports it: `file://` URIs and the `/C:/...` form
 * become plain absolute paths, and a relative path resolves against the
 * session's working directory. Surrounding whitespace is kept: the file
 * system keeps it too.
 * @param {unknown} raw
 * @param {string|null} [base] directory a relative path resolves against
 * @returns {string|null}
 */
export function normalizeReportedPath(raw, base = null) {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) return null;
  let p = raw;
  if (/^file:\/\//i.test(p)) {
    try {
      p = decodeURIComponent(new URL(p).pathname);
    } catch {
      return null;
    }
  }
  if (/^\/[A-Za-z]:[\\/]/.test(p)) p = p.slice(1);
  return base ? path.resolve(base, p) : path.resolve(p);
}

/**
 * The name Windows opens for a path: it drops trailing dots and spaces from
 * each segment and takes what follows a colon as a stream of the file, so
 * `AGENTS.md.` and `AGENTS.md::$DATA` are both `AGENTS.md`.
 * @param {string} p absolute path
 * @returns {string}
 */
export function win32FileName(p) {
  const { root } = path.win32.parse(p);
  const segments = p.slice(root.length).split(/[\\/]+/)
    .map((s) => s.replace(/:[^]*$/, '').replace(/[. ]+$/, ''))
    .filter(Boolean);
  return root + segments.join('\\');
}

const MAX_LINK_HOPS = 40;

/**
 * Where a path really lands: the nearest existing ancestor is resolved through
 * symlinks and junctions, and the segments that do not exist yet are appended.
 * A dangling link is followed to its target, so a write through a link inside
 * the workspace resolves to wherever the link points, existing or not.
 * @param {string} p absolute path
 * @returns {string}
 */
export function resolveRealPath(p) {
  /** @type {string[]} */
  const rest = [];
  const withRest = (/** @type {string} */ base) => (rest.length > 0 ? path.join(base, ...[...rest].reverse()) : base);
  let cur = path.resolve(p);
  let hops = 0;
  for (;;) {
    try {
      return withRest(fs.realpathSync.native(cur));
    } catch {}
    /** @type {string|null} */
    let link = null;
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) link = fs.readlinkSync(cur);
    } catch {}
    if (link !== null) {
      if (hops >= MAX_LINK_HOPS) return withRest(cur);
      hops += 1;
      cur = path.resolve(path.dirname(cur), link);
      continue;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return withRest(cur);
    rest.push(path.basename(cur));
    cur = parent;
  }
}

/**
 * @param {string} rootAbs
 * @param {number} maxFiles
 * @returns {{files: string[], complete: boolean}}
 */
function walk(rootAbs, maxFiles) {
  /** @type {string[]} */
  const files = [];
  let complete = true;
  /** @param {string} rel */
  const visit = (rel) => {
    if (!complete) return;
    let entries;
    try {
      entries = fs.readdirSync(rel ? path.join(rootAbs, rel) : rootAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name.toLowerCase()) || ent.isSymbolicLink()) continue;
      const child = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) visit(child);
      else if (ent.isFile()) {
        if (files.length >= maxFiles) {
          complete = false;
          return;
        }
        files.push(child);
      }
    }
  };
  visit('');
  return { files, complete };
}

/**
 * @param {string} rootAbs
 * @param {NodeJS.ProcessEnv} env
 * @param {number} maxFiles
 * @returns {{files: string[], complete: boolean, git: boolean}}
 */
function listRoot(rootAbs, env, maxFiles) {
  const inside = git(rootAbs, ['rev-parse', '--is-inside-work-tree'], env);
  if (inside.status === 0 && inside.stdout.toString('utf8').trim() === 'true') {
    const ls = git(rootAbs, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], env);
    if (ls.status === 0) {
      const all = ls.stdout.toString('utf8').split('\0').filter(Boolean);
      return { files: all.slice(0, maxFiles), complete: all.length <= maxFiles, git: true };
    }
  }
  return { ...walk(rootAbs, maxFiles), git: false };
}

/**
 * Copy the workspace roots before a run.
 * @param {{roots: string[], env?: NodeJS.ProcessEnv, limits?: Partial<typeof GUARD_LIMITS>, platform?: NodeJS.Platform}} opts
 * @returns {WorkspaceGuard}
 */
export function createWorkspaceGuard({ roots, env = process.env, limits = {}, platform = process.platform }) {
  const caps = { ...GUARD_LIMITS, ...limits };
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-guard-'));
  /** @type {Map<string, string|null>} */
  const manifest = new Map();
  /** @type {GuardRoot[]} */
  const guardRoots = [];
  const stats = { files: 0, copied: 0, bytes: 0, truncated: false };

  for (const [index, rawRoot] of roots.entries()) {
    const abs = path.resolve(rawRoot);
    /** @type {string|null} */
    let realKey = null;
    let realAbs = abs;
    try {
      realAbs = realPathSafe(abs);
      realKey = normPath(realAbs, platform);
    } catch {}
    const listing = listRoot(abs, env, caps.maxFiles);
    guardRoots.push({ abs, realAbs, key: normPath(abs, platform), realKey, git: listing.git, complete: listing.complete });
    if (!listing.complete) stats.truncated = true;
    for (const rel of listing.files) {
      const relNorm = rel.replace(/\\/g, '/');
      if (!relNorm || relNorm.split('/').includes('..')) continue;
      const src = path.resolve(abs, relNorm);
      let st;
      try { st = fs.lstatSync(src); } catch { continue; }
      if (!st.isFile()) continue;
      stats.files += 1;
      // Keyed by the real location, the form restore() looks paths up in.
      const key = normPath(path.join(realAbs, ...relNorm.split('/')), platform);
      if (st.size > caps.maxFileBytes || stats.bytes + st.size > caps.maxTotalBytes) {
        manifest.set(key, null);
        stats.truncated = true;
        continue;
      }
      const dst = path.join(backupDir, String(index), ...relNorm.split('/'));
      try {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
        manifest.set(key, dst);
        stats.copied += 1;
        stats.bytes += st.size;
      } catch {
        manifest.set(key, null);
      }
    }
  }

  /**
   * @param {string} p
   * @returns {GuardRoot|null}
   */
  // Containment is decided on the real location only, so a link inside a root
  // that points elsewhere does not count as inside.
  const rootOf = (p) => {
    const key = normPath(resolveRealPath(p), platform);
    const sep = platform === 'win32' ? '\\' : '/';
    for (const r of guardRoots) {
      const base = r.realKey || r.key;
      if (key === base || key.startsWith(base.endsWith(sep) ? base : `${base}${sep}`)) return r;
    }
    return null;
  };

  /**
   * Whether a path that was not copied existed before the run.
   * @param {GuardRoot} root
   * @param {string} abs
   * @returns {'absent'|'unknown'}
   */
  const priorState = (root, abs) => {
    const rel = path.relative(root.realAbs, abs).replace(/\\/g, '/');
    if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) return 'unknown';
    if (rel.split('/').some((seg) => SKIP_DIRS.has(seg.toLowerCase()))) return 'unknown';
    if (!root.complete) return 'unknown';
    if (root.git) {
      const ignored = git(root.abs, ['check-ignore', '-q', '--', rel], env);
      return ignored.status === 1 ? 'absent' : 'unknown';
    }
    return 'absent';
  };

  return {
    stats,
    isInside: (p) => rootOf(p) !== null,
    restore(p) {
      // Everything happens at the real location: the manifest is keyed by it,
      // and a path whose directories now lead outside the workspace through a
      // link is not touched.
      const abs = resolveRealPath(path.resolve(p));
      const root = rootOf(abs);
      if (!root) return { reverted: false, action: 'none', detail: 'outside the workspace, no copy was taken' };
      /** @type {fs.Stats|null} */
      let lst = null;
      try { lst = fs.lstatSync(abs); } catch {}
      if (lst && !lst.isFile()) return { reverted: false, action: 'none', detail: 'not a regular file' };
      const key = normPath(abs, platform);
      if (manifest.has(key)) {
        const backup = manifest.get(key);
        if (!backup) return { reverted: false, action: 'none', detail: 'too large to keep a copy before the run' };
        try {
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.copyFileSync(backup, abs);
          return { reverted: true, action: 'restored', detail: 'restored the content from before the run' };
        } catch (err) {
          return { reverted: false, action: 'none', detail: `restore failed: ${err?.message || err}` };
        }
      }
      if (priorState(root, abs) !== 'absent') {
        return { reverted: false, action: 'none', detail: 'no copy from before the run (ignored or uncopied path)' };
      }
      if (!lst) return { reverted: true, action: 'unchanged', detail: 'the file did not exist before the run and does not exist now' };
      try {
        fs.rmSync(abs, { force: true });
        return { reverted: true, action: 'deleted', detail: 'deleted the file the run created' };
      } catch (err) {
        return { reverted: false, action: 'none', detail: `delete failed: ${err?.message || err}` };
      }
    },
    cleanup() {
      try { fs.rmSync(backupDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    },
  };
}
