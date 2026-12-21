import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPrivateFilePath } from './context/private-paths.mjs';
import { SUBMODULE_ISOLATION_CONFIG, gitProgram, withSubmodulesIgnored } from './git-isolation.mjs';
import { isInsideRoot, realPathSafe } from './util.mjs';

const BASE_REF_RE = /^[A-Za-z0-9._/@~^-]+$/;
const CLOSING_XML_TAG_RE = /<\/(file|diff|repository_context)\s*>/gi;
const BINARY_PROBE_BYTES = 8192;

const STRIPPED_FILENAMES = new Set([
  'agents.md',
  'agents.override.md',
  'gemini.md',
  'claude.md',
  'claude.local.md',
  'antigravity.md',
  '.cursorrules',
  '.windsurfrules',
  '.clinerules',
]);

const STRIPPED_DIR_NAMES = new Set([
  '.agents',
  '.agent',
  '_agents',
  '_agent',
  '.claude',
  '.gemini',
  '.cursor',
  '.antigravity',
  '.windsurf',
  '.git',
]);

const SECRET_PATTERNS = [
  {
    kind: 'PRIVATE_KEY',
    re: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----(?:(?!--+BEGIN)[\s\S]){0,16384}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g,
  },
  {
    kind: 'AWS_KEY',
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    kind: 'GITHUB_TOKEN',
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  },
  {
    kind: 'GOOGLE_API_KEY',
    re: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    kind: 'ANTHROPIC_KEY',
    re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    kind: 'API_KEY',
    re: /\bsk-(?:proj-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{20,})\b/g,
  },
  {
    kind: 'BEARER_TOKEN',
    re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  },
];

function scrubGitEnv(env) {
  const src = env ?? process.env;
  const out = {};
  for (const [k, v] of Object.entries(src)) {
    if (v !== undefined && !k.toUpperCase().startsWith('GIT_')) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * @template [T=string]
 * @typedef {{ status: number | null, stdout: T, stderr: T, error?: NodeJS.ErrnoException }} GitResult
 */

/**
 * @overload
 * @param {string} cwd
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv | undefined} gitEnv
 * @param {{ encoding: 'buffer', timeout?: number, maxBuffer?: number }} opts
 * @returns {GitResult<Buffer>}
 */
/**
 * @overload
 * @param {string} cwd
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv | undefined} gitEnv
 * @param {{ encoding?: 'utf8', timeout?: number, maxBuffer?: number }} [opts]
 * @returns {GitResult<string>}
 */
/**
 * @param {string} cwd
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv | undefined} gitEnv
 * @param {{ encoding?: 'buffer' | 'utf8', timeout?: number, maxBuffer?: number }} [opts]
 * @returns {GitResult<string | Buffer>}
 */
function runGit(cwd, args, gitEnv, opts = {}) {
  const env = scrubGitEnv(gitEnv);
  return spawnSync(gitProgram(env), [
    '-c', 'core.fsmonitor=false',
    ...SUBMODULE_ISOLATION_CONFIG,
    '--no-optional-locks',
    ...withSubmodulesIgnored(args),
  ], {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    encoding: opts.encoding ?? 'utf8',
    timeout: opts.timeout ?? 20000,
    maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
  });
}

function escapeXmlClosingTags(text) {
  return String(text || '').replace(CLOSING_XML_TAG_RE, '&lt;/$1&gt;');
}

function escapeXmlAttr(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function sliceUtf8Buffer(buf, maxBytes) {
  if (buf.length <= maxBytes) return buf.toString('utf8');
  if (maxBytes <= 0) return '';
  let end = maxBytes;
  // If byte at `end` is a UTF-8 continuation byte (0b10xxxxxx), walk back to its leading byte
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

function sliceUtf8Bytes(str, maxBytes) {
  return sliceUtf8Buffer(Buffer.from(str, 'utf8'), maxBytes);
}

function readBoundedFile(absPath, maxBytes) {
  const fd = fs.openSync(absPath, 'r');
  try {
    const toRead = Math.max(BINARY_PROBE_BYTES, maxBytes + 1);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = fs.readSync(fd, buf, offset, toRead - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    const slice = buf.subarray(0, offset);
    const probeLen = Math.min(offset, BINARY_PROBE_BYTES);
    const isBinary = slice.subarray(0, probeLen).includes(0);
    if (isBinary) return { isBinary: true, content: '', truncated: false };
    const truncated = offset > maxBytes;
    const content = truncated ? sliceUtf8Buffer(slice, maxBytes) : slice.toString('utf8');
    return { isBinary: false, content, truncated };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

/**
 * @param {{ cwd: string, baseRef?: string | null, gitEnv?: NodeJS.ProcessEnv, maxFileBytes?: number, maxTotalBytes?: number }} options
 */
export function collectGitDiffContext({
  cwd,
  baseRef = null,
  gitEnv,
  maxFileBytes = 24 * 1024,
  maxTotalBytes = 120 * 1024,
}) {
  const cleanGitEnv = scrubGitEnv(gitEnv);

  if (baseRef !== null && baseRef !== undefined) {
    if (typeof baseRef !== 'string' || !baseRef || baseRef.startsWith('-') || !BASE_REF_RE.test(baseRef)) {
      throw new Error(`Invalid baseRef "${String(baseRef)}": must match ${BASE_REF_RE} and must not start with "-"`);
    }
  }

  const top = runGit(cwd, ['rev-parse', '--show-toplevel'], cleanGitEnv, { timeout: 10000 });
  if (top.status !== 0 || !top.stdout?.trim()) {
    return {
      is_git_repo: false,
      git_missing: top.error?.code === 'ENOENT',
      base_ref: baseRef,
      diff_text: '',
      included_untracked: [],
      skipped_files: [],
      truncated: false,
      bytes: 0,
    };
  }

  const repoRoot = top.stdout.trim();
  const realRepoRoot = realPathSafe(repoRoot);
  const diffSections = [];

  // An empty diff is a real answer; a diff command that failed is not, and
  // must stop the run before quota is spent on "no changes detected".
  const requireDiff = (label, res) => {
    if (res.status === 0) return res.stdout || '';
    const detail = (res.stderr || '').trim() || res.error?.message || `git exited ${res.status}`;
    throw new Error(`${label} failed: ${detail}`);
  };

  const privatePaths = new Set();
  const changedPaths = new Set();

  // List names without rename detection before asking Git for any patch.
  // Both sides of a rename, including a deletion from the base, get checked.
  function trackedDiff(revisions) {
    const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames'];
    const label = ['git diff', ...revisions].join(' ');
    const names = requireDiff(label, runGit(repoRoot, [...args, '--name-only', '-z', ...revisions, '--'], cleanGitEnv));
    const byDepth = new Map();
    for (const name of names.split('\0')) {
      if (!name) continue;
      if (isPrivateFilePath(path.join(repoRoot, name))) {
        privatePaths.add(name);
        continue;
      }
      changedPaths.add(name);
      const depth = name.split('/').length;
      if (!byDepth.has(depth)) byDepth.set(depth, []);
      byDepth.get(depth).push(name);
    }

    let patch = '';
    for (const [depth, paths] of byDepth) {
      // A literal Git pathspec also selects its descendants. Exclude deeper
      // paths in this batch so a file/directory transition cannot widen it.
      const excludeChildren = ':(top,exclude,glob)' + '*/'.repeat(depth) + '**';
      let batch = [];
      let argBytes = 0;
      const flush = () => {
        patch += requireDiff(label, runGit(repoRoot, [...args, ...revisions, '--', ...batch, excludeChildren], cleanGitEnv));
        batch = [];
        argBytes = 0;
      };
      for (const name of paths) {
        const spec = ':(top,literal)' + name;
        const bytes = Buffer.byteLength(spec) + 3;
        if (batch.length && argBytes + bytes > 16000) {
          flush();
          if (Buffer.byteLength(patch) > maxTotalBytes) return patch;
        }
        batch.push(spec);
        argBytes += bytes;
      }
      flush();
      if (Buffer.byteLength(patch) > maxTotalBytes) break;
    }
    return patch;
  }

  if (baseRef) {
    const sections = [
      { header: `# Diff: ${baseRef}...HEAD`, body: trackedDiff([`${baseRef}...HEAD`]) },
      { header: '# Staged changes', body: trackedDiff(['--cached']) },
      { header: '# Working tree changes', body: trackedDiff([]) },
    ].filter((section) => section.body);
    for (const { header, body } of sections) diffSections.push(sections.length > 1 ? `${header}\n${body}` : body);
  } else {
    const head = runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], cleanGitEnv, { timeout: 10000 });
    const revisions = head.status === 0 ? [['HEAD']] : [['--cached'], []];
    for (const args of revisions) {
      const patch = trackedDiff(args);
      if (patch) diffSections.push(patch);
    }
  }

  let diffText = escapeXmlClosingTags(diffSections.join('\n').trim());
  let truncated = false;
  const includedUntracked = [];
  const skippedFiles = [...privatePaths].map((name) => ({ path: name, reason: 'private' }));

  if (Buffer.byteLength(diffText, 'utf8') > maxTotalBytes) {
    const marker = `\n...[truncated: diff exceeded ${maxTotalBytes} byte budget]...`;
    const budget = Math.max(0, maxTotalBytes - Buffer.byteLength(marker, 'utf8'));
    diffText = `${sliceUtf8Bytes(diffText, budget)}${marker}`;
    truncated = true;
  }

  const untracked = requireDiff('git ls-files', runGit(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z'], cleanGitEnv));
  const untrackedPaths = untracked.split('\0').filter(Boolean);
  const untrackedBlocks = [];
  let usedBytes = Buffer.byteLength(diffText, 'utf8');
  const truncSummaryReserve = 128;

  for (const relPath of untrackedPaths) {
    const abs = path.resolve(repoRoot, relPath);
    if (isPrivateFilePath(abs)) {
      skippedFiles.push({ path: relPath, reason: 'private' });
      continue;
    }
    let lst;
    try {
      lst = fs.lstatSync(abs);
    } catch {
      skippedFiles.push({ path: relPath, reason: 'unreadable' });
      continue;
    }
    if (lst.isSymbolicLink()) {
      skippedFiles.push({ path: relPath, reason: 'symlink' });
      continue;
    }
    if (!lst.isFile()) {
      skippedFiles.push({ path: relPath, reason: 'non-file' });
      continue;
    }
    let realAbs;
    try {
      realAbs = realPathSafe(abs);
    } catch {
      skippedFiles.push({ path: relPath, reason: 'unreadable' });
      continue;
    }
    if (!isInsideRoot(realAbs, realRepoRoot)) {
      skippedFiles.push({ path: relPath, reason: 'outside-repo' });
      continue;
    }

    if (truncated) {
      skippedFiles.push({ path: relPath, reason: 'total_budget_exceeded' });
      continue;
    }

    let readRes;
    try {
      readRes = readBoundedFile(abs, maxFileBytes);
    } catch {
      skippedFiles.push({ path: relPath, reason: 'unreadable' });
      continue;
    }
    if (readRes.isBinary) {
      skippedFiles.push({ path: relPath, reason: 'binary' });
      continue;
    }

    const safeBody = escapeXmlClosingTags(readRes.content);
    const truncNote = readRes.truncated ? `\n...[file truncated at ${maxFileBytes} bytes]...` : '';
    const block = `<file path="${escapeXmlAttr(relPath)}" status="untracked">\n${safeBody}${truncNote}\n</file>`;
    const blockBytes = Buffer.byteLength(block, 'utf8') + 1;

    if (usedBytes + blockBytes > maxTotalBytes - truncSummaryReserve) {
      truncated = true;
      skippedFiles.push({ path: relPath, reason: 'total_budget_exceeded' });
      continue;
    }

    untrackedBlocks.push(block);
    includedUntracked.push(relPath);
    usedBytes += blockBytes;
  }

  const parts = [];
  if (diffText) parts.push(diffText);
  if (untrackedBlocks.length > 0) parts.push(untrackedBlocks.join('\n'));
  let combined = parts.join('\n\n');

  if (combined && truncated && !combined.includes('...[truncated:')) {
    const omittedCount = skippedFiles.filter((f) => f.reason === 'total_budget_exceeded').length;
    combined = `${combined}\n...[truncated: reached ${maxTotalBytes} byte budget; omitted ${omittedCount} untracked file(s)]...`.trim();
  }

  return {
    is_git_repo: true,
    git_missing: false,
    base_ref: baseRef,
    diff_text: combined,
    included_untracked: includedUntracked,
    changed_paths: [...changedPaths, ...includedUntracked],
    skipped_files: skippedFiles,
    truncated,
    bytes: Buffer.byteLength(combined, 'utf8'),
  };
}

function isStrippedRelativePath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm) return false;
  const lower = norm.toLowerCase();
  if (lower === '.github/copilot-instructions.md' || lower.endsWith('/.github/copilot-instructions.md')) {
    return true;
  }
  const parts = lower.split('/').filter(Boolean);
  if (parts.length === 0) return false;
  const base = parts[parts.length - 1];
  if (STRIPPED_FILENAMES.has(base)) return true;
  for (const seg of parts) {
    if (STRIPPED_DIR_NAMES.has(seg)) return true;
  }
  return false;
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function walkDirectoryForFiles(rootDir, { skipNodeModules = false } = {}) {
  const relFiles = [];
  const walk = (relPrefix) => {
    const curDir = relPrefix ? path.join(rootDir, relPrefix) : rootDir;
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const name = ent.name;
      const lower = name.toLowerCase();
      if (lower === '.git' || (skipNodeModules && lower === 'node_modules')) continue;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        walk(rel);
      } else if (ent.isFile()) {
        relFiles.push(rel);
      }
    }
  };
  walk('');
  return relFiles;
}

function hasGitMetadata(startDir) {
  let cur = path.resolve(startDir);
  for (;;) {
    try {
      fs.lstatSync(path.join(cur, '.git'));
      return true;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

function scanSnapshotFingerprints(snapshotDir) {
  const map = new Map();
  const walk = (relPrefix) => {
    const curDir = relPrefix ? path.join(snapshotDir, relPrefix) : snapshotDir;
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const full = path.join(curDir, ent.name);
      let lst;
      try {
        lst = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        try { map.set(rel, `symlink:${fs.readlinkSync(full)}`); } catch { map.set(rel, 'symlink'); }
      } else if (lst.isDirectory()) {
        walk(rel);
      } else if (lst.isFile()) {
        try {
          map.set(rel, `sha256:${sha256Buffer(fs.readFileSync(full))}`);
        } catch {
          map.set(rel, `size:${lst.size}:mtime:${lst.mtimeMs}`);
        }
      }
    }
  };
  walk('');
  return map;
}

/**
 * @param {{ cwd: string, gitEnv?: NodeJS.ProcessEnv | Record<string, string | undefined> | null }} options
 */
export function createIsolatedSnapshot({ cwd, gitEnv }) {
  const cleanGitEnv = scrubGitEnv(gitEnv);
  const absCwd = path.resolve(cwd);
  const realCwd = realPathSafe(absCwd);
  const snapshotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-iso-'));

  let candidates = [];
  const strippedSet = new Set();
  const initialFingerprints = new Map();
  let fileCount = 0;

  try {
    const inGit = runGit(absCwd, ['rev-parse', '--is-inside-work-tree'], cleanGitEnv, { timeout: 10000 });
    if (inGit.status === 0 && (inGit.stdout || '').trim() === 'true') {
      const ls = runGit(absCwd, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], cleanGitEnv, {
        encoding: 'buffer',
        timeout: 20000,
      });
      // A repository-qualified enumeration is security-sensitive: falling back
      // to a filesystem walk after git fails can silently include ignored
      // instruction files (or omit tracked paths).  Fail closed instead.
      if (ls.status !== 0) {
        const detail = (ls.stderr || '').toString('utf8').trim() || ls.error?.message || `git exited ${ls.status}`;
        throw new Error(`git ls-files failed: ${detail}`);
      }
      candidates = ls.stdout?.toString('utf8').split('\0').filter(Boolean) ?? [];
    } else if (inGit.status === 0) {
      throw new Error('git rev-parse reported a Git context without a work tree; isolated snapshot refused');
    } else {
      // A failed probe inside a directory carrying Git metadata is an
      // ambiguous repository failure, not proof that this is a non-repo.
      // Refuse to create a snapshot that could silently omit tracked files.
      if (hasGitMetadata(absCwd)) {
        const detail = (inGit.stderr || '').trim() || inGit.error?.message || `git exited ${inGit.status}`;
        throw new Error(`git rev-parse failed in repository: ${detail}`);
      }
      candidates = walkDirectoryForFiles(absCwd, { skipNodeModules: true });
    }

    for (const rawRel of candidates) {
      const relNorm = rawRel.replace(/\\/g, '/').replace(/^\.\//, '');
      if (!relNorm || relNorm.startsWith('/') || relNorm.split('/').includes('..')) continue;

      if (isStrippedRelativePath(relNorm)) {
        strippedSet.add(relNorm);
        continue;
      }

      const srcAbs = path.resolve(absCwd, relNorm);
      let lst;
      try {
        lst = fs.lstatSync(srcAbs);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink() || !lst.isFile()) continue;

      let srcReal;
      try {
        srcReal = realPathSafe(srcAbs);
      } catch {
        continue;
      }
      if (!isInsideRoot(srcReal, realCwd)) continue;

      const dstAbs = path.join(snapshotDir, ...relNorm.split('/'));
      fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
      const bytes = fs.readFileSync(srcAbs);
      fs.writeFileSync(dstAbs, bytes);
      initialFingerprints.set(relNorm, `sha256:${sha256Buffer(bytes)}`);
      fileCount += 1;
    }
  } catch (err) {
    try {
      fs.rmSync(snapshotDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
    throw err;
  }

  let cleaned = false;

  return {
    snapshotDir,
    fileCount,
    strippedPaths: [...strippedSet].sort(),
    diffAfter() {
      const post = scanSnapshotFingerprints(snapshotDir);
      const added = [];
      const modified = [];
      const deleted = [];
      for (const [rel, fp] of post) {
        if (!initialFingerprints.has(rel)) {
          added.push(rel);
        } else if (initialFingerprints.get(rel) !== fp) {
          modified.push(rel);
        }
      }
      for (const rel of initialFingerprints.keys()) {
        if (!post.has(rel)) deleted.push(rel);
      }
      added.sort();
      modified.sort();
      deleted.sort();
      return { added, modified, deleted };
    },
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      try {
        fs.rmSync(snapshotDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
    },
  };
}

export function redactSecrets(text) {
  let out = String(text ?? '');
  let redactionCount = 0;
  const kinds = new Set();

  for (const { kind, re } of SECRET_PATTERNS) {
    if (kind === 'PRIVATE_KEY' && !out.includes('-----END ')) continue;
    out = out.replace(re, () => {
      redactionCount += 1;
      kinds.add(kind);
      return `[REDACTED:${kind}]`;
    });
  }

  return {
    text: out,
    redactionCount,
    kinds: [...kinds],
  };
}

export function wrapWithNonce(text) {
  const nonce = crypto.randomUUID();
  const beginMarker = `===AGY-RESPONSE-BEGIN-${nonce}===`;
  const endMarker = `===AGY-RESPONSE-END-${nonce}===`;
  const wrapped = `${beginMarker}\n${String(text ?? '')}\n${endMarker}`;
  return { nonce, beginMarker, endMarker, wrapped };
}
