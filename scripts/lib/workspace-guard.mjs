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
  return spawnSync('git', ['-c', 'core.fsmonitor=false', '--no-optional-locks', ...args], {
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
 * become plain absolute paths.
 * @param {unknown} raw
 * @returns {string|null}
 */
export function normalizeReportedPath(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) return null;
  let p = raw.trim();
  if (/^file:\/\//i.test(p)) {
    try {
      p = decodeURIComponent(new URL(p).pathname);
    } catch {
      return null;
    }
  }
  if (/^\/[A-Za-z]:[\\/]/.test(p)) p = p.slice(1);
  return path.resolve(p);
}

/**
 * Where a path really lands: the nearest existing ancestor is resolved through
 * symlinks and junctions, and the segments that do not exist yet are appended.
 * A write through a link inside the workspace therefore resolves to the link's
 * target.
 * @param {string} p absolute path
 * @returns {string}
 */
export function resolveRealPath(p) {
  const abs = path.resolve(p);
  /** @type {string[]} */
  const rest = [];
  let cur = abs;
  for (;;) {
    try {
      const real = fs.realpathSync.native(cur);
      return rest.length > 0 ? path.join(real, ...rest.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      rest.push(path.basename(cur));
      cur = parent;
    }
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
    try { realKey = normPath(realPathSafe(abs), platform); } catch {}
    const listing = listRoot(abs, env, caps.maxFiles);
    guardRoots.push({ abs, key: normPath(abs, platform), realKey, git: listing.git, complete: listing.complete });
    if (!listing.complete) stats.truncated = true;
    for (const rel of listing.files) {
      const relNorm = rel.replace(/\\/g, '/');
      if (!relNorm || relNorm.split('/').includes('..')) continue;
      const src = path.resolve(abs, relNorm);
      let st;
      try { st = fs.lstatSync(src); } catch { continue; }
      if (!st.isFile()) continue;
      stats.files += 1;
      const key = normPath(src, platform);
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
    const rel = path.relative(root.abs, abs).replace(/\\/g, '/');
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
      const lexical = path.resolve(p);
      const root = rootOf(lexical);
      if (!root) return { reverted: false, action: 'none', detail: 'outside the workspace, no copy was taken' };
      // Restore through the real location; a path whose parent directories
      // were swapped for links since the copy resolves elsewhere and is refused.
      const abs = resolveRealPath(lexical);
      if (normPath(abs, platform) !== normPath(lexical, platform) && !manifest.has(normPath(lexical, platform))) {
        return { reverted: false, action: 'none', detail: 'the path resolves through a link; not restored' };
      }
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
