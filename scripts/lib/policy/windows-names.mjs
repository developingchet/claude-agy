// The files a name can open on Windows. Win32 drops trailing dots and spaces
// and reads what follows a colon as a stream, a file also answers to its 8.3
// short name, and PowerShell and Git Bash add prefixes of their own. A rule
// names a file by its ordinary path, so the other forms are translated to it
// where the name alone tells which file it is.

import { toPosixForm } from './paths.mjs';

/** Drives and providers of PowerShell that hold no files. */
const NOT_A_FILE_RE = /^(?:(?:[\w.]+\/)?(?:registry|environment|variable|function|alias|certificate|wsman)::|(?:env|variable|function|alias|hklm|hkcu|cert|wsman):)/i;
/** `SECRET~1.TXT` */
const SHORT_NAME_RE = /^[^.~]{1,6}~\d{1,6}(?:\.[^.~]{0,3})?$/;
const LOCAL_SHARE_RE = /^\/\/(?:localhost|127\.0\.0\.1|\[?::1\]?)\/([a-z])\$(?=\/|$)/i;

/**
 * @typedef {object} Win32Names
 * @property {string[]} paths the name as Windows reads it, with `/` between segments
 * @property {string|null} pattern the same with `*` for each short name, for a name that holds one or a wildcard
 * @property {boolean} unknown the name depends on more than itself: a drive's own directory, a
 *   network path, a provider or a drive that PowerShell defines
 */

/**
 * One segment of a path as Win32 opens it.
 * @param {string} segment
 * @returns {string}
 */
function openedSegment(segment) {
  if (/^\.{1,2} *$/.test(segment)) return segment.trimEnd();
  const colon = segment.indexOf(':');
  let end = colon < 0 ? segment.length : colon;
  while (end > 0 && (segment[end - 1] === '.' || segment[end - 1] === ' ')) end -= 1;
  return segment.slice(0, end);
}

/**
 * How many leading segments of a path are the ones of a known directory,
 * whose short names are not in question.
 * @param {string} p POSIX form
 * @param {Array<string|undefined>} known
 * @returns {number}
 */
function knownSegments(p, known) {
  let count = 0;
  for (const dir of known) {
    const base = toPosixForm(dir ?? '', 'win32').path.replace(/\/+$/, '');
    if (base && p.toLowerCase().startsWith(`${base.toLowerCase()}/`)) count = Math.max(count, base.split('/').length);
  }
  return count;
}

/**
 * @param {string} given a path or a wildcard pattern
 * @param {string|undefined} dir the directory it is opened from
 * @param {Array<string|undefined>} known directories that may be written with short names
 * @returns {Win32Names}
 */
export function win32Names(given, dir, known) {
  let s = given.replace(/\\/g, '/');
  if (NOT_A_FILE_RE.test(s)) return { paths: [given], pattern: null, unknown: false };
  let unknown = false;
  const strip = (/** @type {RegExp} */ re, by = '') => {
    if (!re.test(s)) return false;
    s = s.replace(re, by);
    return true;
  };
  if (strip(/^(?:[\w.]+\/)?filesystem::/i)) unknown = true;
  if (strip(/^\/\/[?.]\/unc\//i, '//') || strip(/^\/\/[?.]\//)) unknown = true;
  if (s.startsWith('//')) {
    unknown = true;
    strip(LOCAL_SHARE_RE, '$1:');
  }
  strip(/^\/(?:proc\/)?cygdrive\/([a-z])(?=\/|$)/i, '/$1');
  let drive = /^[a-z]:/i.exec(s)?.[0] ?? '';
  let rest = s.slice(drive.length);
  if (drive && rest && !rest.startsWith('/')) {
    unknown = true;
    drive = '';
  }
  // `Temp:/x` is on a drive of PowerShell's; `a.txt::$DATA` is a.txt itself.
  if (!drive && /^[^/:]{2,}:(?!:\$data$)/i.test(rest)) unknown = true;
  rest = rest.split('/').map(openedSegment).join('/');
  const paths = [drive + rest];
  const current = /^(?:([a-z]):|\/([a-z])(?=\/))/i.exec(dir ?? '');
  if (!drive && current && /^\/(?!\/|[a-z](?:\/|$))/i.test(rest)) paths.push(`${current[1] ?? current[2]}:${rest}`);

  const full = drive ? `/${drive[0].toLowerCase()}${rest}` : rest;
  const wild = /[*?[]/.test(full);
  const from = knownSegments(full, [dir, ...known]);
  const vague = full.split('/')
    .map((seg, k) => (k >= from && (SHORT_NAME_RE.test(seg) || (wild && seg.includes('~'))) ? '*' : seg)).join('/');
  return { paths, pattern: wild || vague !== full ? vague : null, unknown };
}
