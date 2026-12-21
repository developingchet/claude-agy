/**
 * Cross-platform filesystem, hashing and canonical-JSON helpers. Writes are atomic
 * (temp file plus rename) and retry the transient Windows EPERM/EBUSY/EACCES errors.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function stripBom(text) {
  if (typeof text !== 'string') return '';
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function sleepSync(ms) {
  const buf = new SharedArrayBuffer(4);
  const view = new Int32Array(buf);
  Atomics.wait(view, 0, 0, ms);
}

export function toPosixPath(p) {
  return path.resolve(p).replace(/\\/g, '/');
}

export function normalizePathForCompare(p) {
  const posix = toPosixPath(p);
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

export function toFileUri(p) {
  return pathToFileURL(path.resolve(p)).href;
}

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function canonicalize(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        sorted[key] = canonicalize(value[key]);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

export function computePlanId(payload) {
  return sha256Hex(canonicalJson(payload)).slice(0, 8);
}

export function safeRealpath(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  }
}

export function pathExists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

export function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function isRegularFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function readUtf8Safe(filePath) {
  return stripBom(fs.readFileSync(filePath, 'utf8'));
}

export function readJsonSafe(filePath, { allowEmptyObject = false } = {}) {
  try {
    const raw = readUtf8Safe(filePath);
    if (!raw.trim()) {
      if (allowEmptyObject) {
        return { ok: true, data: {}, empty: true };
      }
      return { ok: false, error: 'File is empty' };
    }
    return { ok: true, data: JSON.parse(raw) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The execute bits of a file, 0 on Windows and for a file nobody may run.
 * @param {string} file
 */
export function executeBits(file) {
  if (process.platform === 'win32') return 0;
  try {
    return fs.statSync(file).mode & 0o111;
  } catch {
    return 0;
  }
}

/**
 * Whether a copy has the source's content and can be run like it.
 * @param {string} target
 * @param {string} source
 * @param {string} sourceHash
 */
export function isSameCopy(target, source, sourceHash) {
  return isRegularFile(target)
    && sha256Hex(fs.readFileSync(target)) === sourceHash
    && (executeBits(source) === 0 || executeBits(target) !== 0);
}

/**
 * @param {string} targetPath
 * @param {string | NodeJS.ArrayBufferView} content
 * @param {{ mode?: number, executeBits?: number }} [opts]  `executeBits` are
 *   added for the classes that may read the file
 */
export function atomicWriteFileSync(targetPath, content, opts = {}) {
  const resolved = path.resolve(targetPath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });

  const rand = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `.migrate-tmp-${process.pid}-${rand}`);
  const mode = opts.mode;

  try {
    if (process.platform !== 'win32' && mode !== undefined) {
      fs.writeFileSync(tmpPath, content, { mode });
      try { fs.chmodSync(tmpPath, mode); } catch {}
    } else {
      fs.writeFileSync(tmpPath, content);
      if (opts.executeBits) {
        const written = fs.statSync(tmpPath).mode & 0o777;
        fs.chmodSync(tmpPath, written | (((written & 0o444) >> 2) & opts.executeBits));
      }
    }
    const maxAttempts = 6;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        fs.renameSync(tmpPath, resolved);
        return;
      } catch (err) {
        const code = err && typeof err === 'object' ? err.code : '';
        const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
        if (!retryable || attempt === maxAttempts - 1) {
          throw err;
        }
        sleepSync(25 * Math.pow(2, attempt));
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

export function unlinkWithRetrySync(targetPath) {
  const maxAttempts = 6;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      fs.unlinkSync(targetPath);
      return;
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : '';
      if (code === 'ENOENT') return;
      const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!retryable || attempt === maxAttempts - 1) {
        throw err;
      }
      sleepSync(25 * Math.pow(2, attempt));
    }
  }
}

export function rmdirWithRetrySync(dirPath) {
  const maxAttempts = 6;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      fs.rmdirSync(dirPath);
      return;
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : '';
      if (code === 'ENOENT') return;
      const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!retryable || attempt === maxAttempts - 1) {
        throw err;
      }
      sleepSync(25 * Math.pow(2, attempt));
    }
  }
}

export function safeSlug(input) {
  const cleaned = String(input || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'plugin';
}

export function formatBackupStamp(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rand = crypto.randomBytes(2).toString('hex');
  return `${date}-${time}-${rand}`;
}

export function deepEqual(a, b) {
  return canonicalJson(a) === canonicalJson(b);
}
