import path from 'node:path';
import { realPathSafe } from '../util.mjs';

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
