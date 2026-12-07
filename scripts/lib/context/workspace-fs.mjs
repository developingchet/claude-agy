// Read-only file access confined to one workspace directory. Every path is
// resolved against the workspace root, checked lexically and again after
// realpath (so a symlink or junction cannot lead outside), refused when it
// names a UNC, NT-device or DOS-device path, and refused when it points at a
// credential store or private configuration. Text is returned bounded,
// binary files are skipped, and detected secrets are redacted.

import fs from 'node:fs';
import path from 'node:path';
import { fail } from '../cli.mjs';
import { validateDirectoryPath } from '../host-env.mjs';
import { redactSecrets } from '../review.mjs';
import { isDangerousPath, isInsideRoot, realPathSafe } from '../util.mjs';

export const WORKSPACE_LIMITS = Object.freeze({
  maxFileBytes: 64 * 1024,
  maxPathChars: 4096,
  binaryProbeBytes: 8192,
});

// Directories that hold credentials, tokens or repository internals (a
// remote URL in .git/config can carry a token).
const DENIED_DIR_NAMES = new Set([
  '.git', '.gemini', '.ssh', '.aws', '.azure', '.gnupg', '.kube', '.docker', '.copilot', '.password-store',
]);

// Credential directories below ~/.config and ~/.local/share: the GitHub CLI's
// hosts.yml, gcloud, 1Password and the desktop keyring.
const DENIED_DIR_PAIRS = [
  ['.config', 'gh'], ['.config', 'gcloud'], ['.config', 'op'], ['.config', 'github-copilot'], ['share', 'keyrings'],
];

const DENIED_BASENAMES = new Set([
  '.credentials.json', 'credentials.json', 'auth.json', 'oauth_creds.json', 'token.json',
  '.netrc', '_netrc', '.npmrc', '.pypirc', '.git-credentials', '.htpasswd', '.claude.json', '.vault-token',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
]);

const DENIED_BASENAME_RES = [
  /^\.env(?:\..+)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/i,
];

const ENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template|dist)$/i;

/**
 * @typedef {object} Workspace
 * @property {string} root absolute workspace path
 * @property {string} realRoot workspace path after realpath
 *
 * @typedef {object} ResolvedPath
 * @property {string} abs
 * @property {string} real
 * @property {string} rel workspace-relative path in POSIX form
 * @property {boolean} exists
 *
 * @typedef {object} FileText
 * @property {string} path workspace-relative path
 * @property {string} text
 * @property {number} bytes size of the file on disk
 * @property {boolean} truncated
 * @property {number} redactions
 * @property {string[]} redaction_kinds
 */

export class WorkspacePathError extends Error {
  /**
   * @param {string} message
   * @param {string} reason
   */
  constructor(message, reason) {
    super(message);
    this.reason = reason;
  }
}

/**
 * Open a workspace root. Broad roots (filesystem root, home and its
 * ancestors), UNC and device paths are refused.
 * @param {string} root
 * @param {string} [label]
 * @returns {Workspace}
 */
export function openWorkspace(root, label = '--workspace') {
  const abs = validateDirectoryPath(root, label);
  return { root: abs, realRoot: realPathSafe(abs) };
}

/**
 * Whether a workspace-relative POSIX path names a credential store or a
 * private directory.
 * @param {string} rel
 * @returns {boolean}
 */
export function isPrivatePath(rel) {
  return hasPrivateParts(rel.split('/'));
}

/**
 * @param {string[]} segments
 * @returns {boolean}
 */
function hasPrivateParts(segments) {
  const parts = segments.filter(Boolean).map((p) => p.toLowerCase());
  if (parts.some((p) => DENIED_DIR_NAMES.has(p))) return true;
  if (parts.some((p, i) => i > 0 && DENIED_DIR_PAIRS.some(([a, b]) => parts[i - 1] === a && p === b))) return true;
  const base = parts[parts.length - 1] || '';
  if (ENV_TEMPLATE_RE.test(base)) return false;
  if (DENIED_BASENAMES.has(base)) return true;
  return DENIED_BASENAME_RES.some((re) => re.test(base));
}

/**
 * Whether an absolute path names a credential store or private file by the
 * workspace rules, judged on the path as given and on where it resolves
 * through links. For files the wrapper reads on a caller's behalf
 * (--prompt-file, --summary-file, a task's context file), which may lie
 * outside any workspace.
 * @param {string} absPath
 * @returns {boolean}
 */
export function isPrivateFilePath(absPath) {
  if (hasPrivateParts(path.resolve(absPath).split(/[\\/]+/))) return true;
  let real;
  try { real = realPathSafe(absPath); } catch { return false; }
  return hasPrivateParts(real.split(/[\\/]+/));
}

/**
 * Refuse, as a usage error, a caller-named file that isPrivateFilePath
 * matches. Returns the path otherwise.
 * @param {string} absPath
 * @param {string} label
 * @returns {string}
 */
export function assertNotPrivateFile(absPath, label) {
  if (isPrivateFilePath(absPath)) {
    fail(`Refused ${label} ${absPath}: it names a credential store or private file, which is never read on a caller's behalf`);
  }
  return absPath;
}

/**
 * @param {string} from
 * @param {string} to
 * @returns {string}
 */
function relPosix(from, to) {
  return path.relative(from, to).split(path.sep).join('/');
}

/**
 * Resolve a caller-supplied path inside the workspace or throw
 * WorkspacePathError.
 * @param {Workspace} ws
 * @param {unknown} raw
 * @returns {ResolvedPath}
 */
export function resolveWorkspacePath(ws, raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) {
    throw new WorkspacePathError('path must be a non-empty string', 'invalid');
  }
  if (raw.length > WORKSPACE_LIMITS.maxPathChars) {
    throw new WorkspacePathError('path is too long', 'invalid');
  }
  if (isDangerousPath(raw)) {
    throw new WorkspacePathError(`refused UNC, device or reserved path: ${raw}`, 'device');
  }
  const abs = path.resolve(ws.root, raw);
  if (isDangerousPath(abs) || !isInsideRoot(abs, ws.root)) {
    throw new WorkspacePathError(`path is outside the workspace: ${raw}`, 'outside');
  }
  const rel = relPosix(ws.root, abs);
  if (isPrivatePath(rel)) {
    throw new WorkspacePathError(`refused credential or private path: ${rel}`, 'private');
  }
  let real = abs;
  let exists = false;
  try {
    real = realPathSafe(abs);
    exists = true;
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
      throw new WorkspacePathError(`cannot resolve path: ${rel}`, 'unreadable');
    }
  }
  if (exists) {
    if (isDangerousPath(real, process.platform, { includeDosDevices: false }) || !isInsideRoot(real, ws.realRoot)) {
      throw new WorkspacePathError(`path resolves outside the workspace through a link: ${rel}`, 'link-escape');
    }
    if (isPrivatePath(relPosix(ws.realRoot, real))) {
      throw new WorkspacePathError(`refused credential or private path: ${rel}`, 'private');
    }
  }
  return { abs, real, rel: rel || '.', exists };
}

/**
 * Read the first bytes of a file and report whether they look binary.
 * @param {string} absPath
 * @param {number} maxBytes
 * @returns {{buf: Buffer, size: number, truncated: boolean, binary: boolean}}
 */
export function readBoundedBytes(absPath, maxBytes) {
  const fd = fs.openSync(absPath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const want = Math.max(0, Math.min(size, maxBytes));
    const buf = Buffer.alloc(want);
    let read = 0;
    while (read < want) {
      const n = fs.readSync(fd, buf, read, want - read, read);
      if (n <= 0) break;
      read += n;
    }
    const body = buf.subarray(0, read);
    const probe = body.subarray(0, WORKSPACE_LIMITS.binaryProbeBytes);
    return { buf: body, size, truncated: size > read, binary: probe.includes(0) };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Decode a byte prefix as UTF-8 without splitting a multi-byte sequence.
 * @param {Buffer} buf
 * @param {boolean} truncated
 * @returns {string}
 */
function decodePrefix(buf, truncated) {
  if (!truncated) return buf.toString('utf8');
  let end = buf.length;
  let back = 0;
  while (end > 0 && back < 4 && (buf[end - 1] & 0xc0) === 0x80) { end -= 1; back += 1; }
  if (end > 0 && buf[end - 1] >= 0xc0) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

/**
 * Read a text file inside the workspace, bounded and redacted.
 * @param {Workspace} ws
 * @param {string} raw
 * @param {{maxBytes?: number}} [opts]
 * @returns {FileText}
 */
export function readWorkspaceText(ws, raw, { maxBytes = WORKSPACE_LIMITS.maxFileBytes } = {}) {
  const resolved = resolveWorkspacePath(ws, raw);
  if (!resolved.exists) throw new WorkspacePathError(`file does not exist: ${resolved.rel}`, 'missing');
  let st;
  try { st = fs.statSync(resolved.real); } catch { throw new WorkspacePathError(`cannot read: ${resolved.rel}`, 'unreadable'); }
  if (!st.isFile()) throw new WorkspacePathError(`not a regular file: ${resolved.rel}`, 'not-file');
  let res;
  try { res = readBoundedBytes(resolved.real, maxBytes); } catch { throw new WorkspacePathError(`cannot read: ${resolved.rel}`, 'unreadable'); }
  if (res.binary) throw new WorkspacePathError(`binary file skipped: ${resolved.rel}`, 'binary');
  const redacted = redactSecrets(decodePrefix(res.buf, res.truncated));
  return {
    path: resolved.rel,
    text: redacted.text,
    bytes: res.size,
    truncated: res.truncated,
    redactions: redacted.redactionCount,
    redaction_kinds: redacted.kinds,
  };
}
