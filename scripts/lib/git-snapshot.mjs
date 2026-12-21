import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { filterEnv } from './host-env.mjs';
import { SUBMODULE_ISOLATION_CONFIG, gitProgram, withSubmodulesIgnored } from './git-isolation.mjs';

const MAX_HASH_BYTES = 10 * 1024 * 1024;

function fingerprintFile(repoRoot, relPath) {
  const full = path.resolve(repoRoot, relPath);
  let lst;
  try { lst = fs.lstatSync(full); } catch { return 'deleted'; }
  if (lst.isSymbolicLink()) { try { return `symlink:${fs.readlinkSync(full)}`; } catch { return 'symlink'; } }
  if (lst.isDirectory()) return 'dir';
  if (!lst.isFile()) return 'other';
  if (lst.size > MAX_HASH_BYTES) return `size:${lst.size}:mtime:${lst.mtimeMs}`;
  try { return `sha256:${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`; }
  catch { return `size:${lst.size}:mtime:${lst.mtimeMs}`; }
}

/**
 * Result of one git call. stdout and stderr are strings, or Buffers when the
 * caller asked runGitSync for `encoding: 'buffer'`; a replacement runner may
 * return strings either way.
 *
 * @template [T=string]
 * @typedef {{ status: number | null, stdout: T, stderr: T, error?: NodeJS.ErrnoException }} GitRunResult
 */

/**
 * @typedef {{
 *   (cwd: string, args: string[], env: NodeJS.ProcessEnv, opts: { encoding: 'buffer', timeout?: number, maxBuffer?: number }): GitRunResult<string | Buffer>,
 *   (cwd: string, args: string[], env: NodeJS.ProcessEnv, opts?: { encoding?: 'utf8', timeout?: number, maxBuffer?: number }): GitRunResult<string>,
 * }} GitRunner
 */

/**
 * @typedef {{ xy: string, fp: string, orig: string | null }} SnapshotEntry
 * @typedef {{ isGitRepo: false } | { isGitRepo: true, repoRoot: string, head: string | null, entries: Map<string, SnapshotEntry>, error: string | null }} GitSnapshot
 */

/**
 * @overload
 * @param {string} cwd
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @param {{ encoding: 'buffer', timeout?: number, maxBuffer?: number }} opts
 * @returns {GitRunResult<Buffer>}
 */
/**
 * @overload
 * @param {string} cwd
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @param {{ encoding?: 'utf8', timeout?: number, maxBuffer?: number }} [opts]
 * @returns {GitRunResult<string>}
 */
/**
 * @param {string} cwd
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @param {{ encoding?: 'buffer' | 'utf8', timeout?: number, maxBuffer?: number }} [opts]
 * @returns {GitRunResult<string | Buffer>}
 */
export function runGitSync(cwd, args, env, opts = {}) {
  const gitEnv = filterEnv(env, (upper) => upper.startsWith('GIT_'));
  return spawnSync(gitProgram(gitEnv), [
    '-c', 'core.fsmonitor=false',
    ...SUBMODULE_ISOLATION_CONFIG,
    '--no-optional-locks',
    ...withSubmodulesIgnored(args),
  ], {
    cwd, env: gitEnv, shell: false, windowsHide: true,
    encoding: opts.encoding ?? 'utf8',
    timeout: opts.timeout ?? 15000,
    maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
  });
}

/** Parse NUL-delimited porcelain v1 records. Renames and copies have two paths.
 * @param {string} status
 */
export function parsePorcelainStatus(status) {
  const tokens = status.split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const rec = tokens[i];
    if (rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    const orig = /[RC]/.test(xy) ? tokens[++i] ?? null : null;
    entries.push({ xy, filePath: rec.slice(3), orig });
  }
  return entries;
}

// `runGit` replaces runGitSync, for a caller that must run git with
// stronger hardening (a contained run's post-run snapshot).
/**
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ runGit?: GitRunner }} [options]
 * @returns {GitSnapshot}
 */
export function snapshotGitWorkspace(cwd, env = process.env, { runGit = runGitSync } = {}) {
  const top = runGit(cwd, ['rev-parse', '--show-toplevel'], env, { timeout: 10000 });
  if (top.status !== 0 || !top.stdout?.trim()) return { isGitRepo: false };
  const repoRoot = top.stdout.trim();
  const headRes = runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], env, { timeout: 10000 });
  const head = headRes.status === 0 && headRes.stdout?.trim() ? headRes.stdout.trim() : null;

  const st = runGit(repoRoot, ['status', '--porcelain=v1', '-z', '-uall'], env, { encoding: 'buffer' });
  if (st.status !== 0) {
    const errMsg = String(st.stderr ?? '').trim() || st.error?.message || `git status exited ${st.status}`;
    return { isGitRepo: true, repoRoot, head, entries: new Map(), error: errMsg };
  }
  const entries = new Map();
  const renameOrigs = [];
  for (const { xy, filePath, orig } of parsePorcelainStatus(String(st.stdout))) {
    if (xy[0] === 'R' && orig) renameOrigs.push(orig);
    entries.set(filePath, { xy, fp: fingerprintFile(repoRoot, filePath), orig });
  }
  for (const orig of renameOrigs) {
    if (!entries.has(orig)) {
      entries.set(orig, { xy: 'D ', fp: fingerprintFile(repoRoot, orig), orig: null });
    }
  }
  return { isGitRepo: true, repoRoot, head, entries, error: null };
}

/**
 * @param {GitSnapshot | null | undefined} pre
 * @param {GitSnapshot | null | undefined} post
 * @param {boolean} [readOnly]
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ runGit?: GitRunner }} [options]
 */
export function diffGitSnapshots(pre, post, readOnly = false, env = process.env, { runGit = runGitSync } = {}) {
  if (!pre?.isGitRepo || !post?.isGitRepo) return { is_git_repo: false };
  const headChanged = pre.head !== post.head;
  if (pre.error || post.error) {
    return {
      is_git_repo: true,
      error: pre.error || post.error,
      added: [], modified: [], deleted: [],
      head_changed: headChanged,
      unexpected_in_readonly: Boolean(readOnly && headChanged),
    };
  }
  const added = new Set(), modified = new Set(), deleted = new Set();
  for (const [p, postInfo] of post.entries) {
    const preInfo = pre.entries.get(p);
    if (!preInfo) {
      if (postInfo.fp === 'deleted' || postInfo.xy.includes('D')) deleted.add(p);
      else if (postInfo.xy === '??' || postInfo.xy[0] === 'A' || postInfo.xy[0] === 'R' || postInfo.xy[0] === 'C') added.add(p);
      else modified.add(p);
    } else if (preInfo.fp !== postInfo.fp || preInfo.xy !== postInfo.xy) {
      if (postInfo.fp === 'deleted' && preInfo.fp !== 'deleted') deleted.add(p);
      else modified.add(p);
    }
  }
  for (const [p, preInfo] of pre.entries) {
    if (post.entries.has(p)) continue;
    const nowFp = fingerprintFile(post.repoRoot, p);
    if (nowFp === 'deleted' && preInfo.fp !== 'deleted') deleted.add(p);
    else if (nowFp !== preInfo.fp) modified.add(p);
  }
  if (headChanged && post.head) {
    const diffArgs = pre.head
      ? ['diff', '--no-ext-diff', '--no-textconv', '--name-status', '-z', pre.head, post.head]
      : ['diff-tree', '--no-ext-diff', '--no-textconv', '--root', '-r', '--no-commit-id', '--name-status', '-z', post.head];
    const diffRes = runGit(post.repoRoot, diffArgs, env, { encoding: 'buffer' });
    if (diffRes.status === 0 && diffRes.stdout) {
      const toks = String(diffRes.stdout).split('\0');
      for (let i = 0; i < toks.length; i += 1) {
        const statusTok = toks[i];
        if (!statusTok) continue;
        const code = statusTok[0];
        if (code === 'R' || code === 'C') {
          const oldPath = toks[i + 1];
          const newPath = toks[i + 2];
          i += 2;
          if (code === 'R' && oldPath) deleted.add(oldPath);
          if (newPath) added.add(newPath);
        } else {
          const filePath = toks[i + 1];
          i += 1;
          if (!filePath) continue;
          if (code === 'A') added.add(filePath);
          else if (code === 'D') deleted.add(filePath);
          else modified.add(filePath);
        }
      }
    }
  }
  const a = [...added].sort(), m = [...modified].sort(), d = [...deleted].sort();
  return {
    is_git_repo: true,
    added: a,
    modified: m,
    deleted: d,
    head_changed: headChanged,
    unexpected_in_readonly: Boolean(readOnly && (headChanged || a.length || m.length || d.length)),
  };
}
