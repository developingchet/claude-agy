import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { filterEnv } from './host-env.mjs';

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

export function runGitSync(cwd, args, env, opts = {}) {
  const gitEnv = filterEnv(env, (upper) => upper.startsWith('GIT_'));
  return spawnSync('git', ['-c', 'core.fsmonitor=false', '--no-optional-locks', ...args], {
    cwd, env: gitEnv, shell: false, windowsHide: true,
    encoding: opts.encoding ?? 'utf8',
    timeout: opts.timeout ?? 15000,
    maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
  });
}

// `runGit` replaces runGitSync, for a caller that must run git with
// stronger hardening (a contained run's post-run snapshot).
export function snapshotGitWorkspace(cwd, env = process.env, { runGit = runGitSync } = {}) {
  const top = runGit(cwd, ['rev-parse', '--show-toplevel'], env, { timeout: 10000 });
  if (top.status !== 0 || !top.stdout?.trim()) return { isGitRepo: false };
  const repoRoot = top.stdout.trim();
  const headRes = runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], env, { timeout: 10000 });
  const head = headRes.status === 0 && headRes.stdout?.trim() ? headRes.stdout.trim() : null;

  const st = runGit(repoRoot, ['status', '--porcelain=v1', '-z', '-uall'], env, { encoding: 'buffer' });
  if (st.status !== 0) {
    const errMsg = (st.stderr?.toString('utf8') || '').trim() || st.error?.message || `git status exited ${st.status}`;
    return { isGitRepo: true, repoRoot, head, entries: new Map(), error: errMsg };
  }
  const tokens = st.stdout.toString('utf8').split('\0');
  const entries = new Map();
  const renameOrigs = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const rec = tokens[i];
    if (!rec || rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    const filePath = rec.slice(3);
    let orig = null;
    if ('RC'.includes(xy[0]) || 'RC'.includes(xy[1])) {
      orig = tokens[i + 1] ?? null;
      i += 1;
      if (xy[0] === 'R' && orig) renameOrigs.push(orig);
    }
    entries.set(filePath, { xy, fp: fingerprintFile(repoRoot, filePath), orig });
  }
  for (const orig of renameOrigs) {
    if (!entries.has(orig)) {
      entries.set(orig, { xy: 'D ', fp: fingerprintFile(repoRoot, orig), orig: null });
    }
  }
  return { isGitRepo: true, repoRoot, head, entries, error: null };
}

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
      const toks = diffRes.stdout.toString('utf8').split('\0');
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
