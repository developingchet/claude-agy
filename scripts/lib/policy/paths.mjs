// Path handling for Read and Edit rules. Paths are compared in POSIX form:
// on Windows `C:\Users\a` becomes `/c/Users/a` and matching ignores case.
// Rule patterns resolve against their anchor (filesystem root for `//`, the
// home directory for `~/`, the settings anchor for `/`, the working directory
// otherwise) and use gitignore globbing: `*` and `?` stay inside a segment,
// `**` crosses segments, a bare name matches at any depth, and a pattern that
// names a directory covers what is inside it.

/** @typedef {'win32'|'posix'} Platform */

/**
 * @typedef {object} PathContext
 * @property {string} [cwd] working directory
 * @property {string} [settingsDir] directory that settings-relative `/path` rules anchor at
 * @property {string} [home] home directory
 * @property {Platform} [platform]
 */

/**
 * @typedef {object} ResolvedPattern
 * @property {string} glob absolute POSIX-form glob
 * @property {boolean} escaped a `..` segment climbed above the anchor
 * @property {boolean} anyDepth the pattern was widened to match at any depth
 * @property {string} base absolute POSIX-form anchor directory
 * @property {string|null} error
 */

const GLOB_CHAR_RE = /[*?[]/;

/**
 * @param {PathContext} ctx
 * @returns {Platform}
 */
export function platformOf(ctx) {
  if (ctx.platform) return ctx.platform;
  return process.platform === 'win32' ? 'win32' : 'posix';
}

/**
 * Convert a path to POSIX form.
 * @param {string} p
 * @param {Platform} platform
 * @returns {{path: string, network: boolean, error: string|null}}
 */
export function toPosixForm(p, platform) {
  let s = String(p ?? '');
  if (!s) return { path: '', network: false, error: 'empty path' };
  if (/[\u0000-\u001f]/.test(s)) return { path: s, network: false, error: 'path contains a control character' };
  if (platform === 'win32') {
    s = s.replace(/\\/g, '/');
    if (/^\/\/[^/]/.test(s)) return { path: s, network: true, error: null };
    if (/^[A-Za-z]:(?!\/|$)/.test(s)) return { path: s, network: false, error: 'drive-relative path' };
    const drive = /^([A-Za-z]):/.exec(s);
    if (drive) s = `/${drive[1].toLowerCase()}${s.slice(2)}`;
    return { path: s, network: false, error: null };
  }
  return { path: s, network: /^\/net\//.test(s), error: null };
}

/**
 * Collapse `.` and `..` segments.
 * @param {string[]} segments
 * @param {number} baseLength segments that belong to the anchor
 * @param {boolean} glob the segments may hold wildcards
 * @returns {{segments: string[], escaped: boolean, error: string|null}}
 */
function collapse(segments, baseLength, glob) {
  /** @type {string[]} */
  const out = [];
  let escaped = false;
  for (const [index, seg] of segments.entries()) {
    if (seg === '' || seg === '.') continue;
    if (seg !== '..') {
      out.push(seg);
      continue;
    }
    if (glob && out.some((s) => GLOB_CHAR_RE.test(s))) return { segments: out, escaped, error: "'..' after a wildcard" };
    if (index >= baseLength && out.length <= baseLength) escaped = true;
    out.pop();
  }
  return { segments: out, escaped, error: null };
}

/**
 * @param {string} dir
 * @param {Platform} platform
 * @returns {string[]|null}
 */
function baseSegments(dir, platform) {
  const conv = toPosixForm(dir, platform);
  if (conv.error || conv.network || !conv.path.startsWith('/')) return null;
  return collapse(conv.path.split('/'), 0, false).segments;
}

/**
 * Resolve a requested file path to an absolute POSIX-form path.
 * @param {string} p
 * @param {PathContext} ctx
 * @param {boolean} [glob] the path is a wildcard pattern
 * @returns {{path: string, network: boolean, error: string|null}}
 */
export function resolveRequestPath(p, ctx, glob = false) {
  const platform = platformOf(ctx);
  const conv = toPosixForm(p, platform);
  if (conv.error || conv.network) return conv;
  let segs;
  if (conv.path.startsWith('/')) segs = conv.path.split('/');
  else {
    const base = ctx.cwd ? baseSegments(ctx.cwd, platform) : null;
    if (!base) return { path: conv.path, network: false, error: 'relative path without a working directory' };
    segs = [...base, ...conv.path.split('/')];
  }
  const { segments, error } = collapse(segs, 0, glob);
  return { path: `/${segments.join('/')}`, network: false, error };
}

/**
 * Resolve a rule's path pattern against its anchor.
 * @param {import('./rules.mjs').PathPattern} pattern
 * @param {import('./rules.mjs').RuleList} list
 * @param {PathContext} ctx
 * @returns {ResolvedPattern}
 */
export function resolveRulePath(pattern, list, ctx) {
  const platform = platformOf(ctx);
  const fail = (/** @type {string} */ error) => ({ glob: '', escaped: false, anyDepth: false, base: '', error });
  /** @type {string[]|null} */
  let base = [];
  if (pattern.anchor === 'home') base = ctx.home ? baseSegments(ctx.home, platform) : null;
  else if (pattern.anchor === 'settings') base = ctx.settingsDir ? baseSegments(ctx.settingsDir, platform) : null;
  else if (pattern.anchor === 'cwd') base = ctx.cwd ? baseSegments(ctx.cwd, platform) : null;
  if (!base) return fail(`no ${pattern.anchor} directory to resolve the rule against`);
  let rel = pattern.pattern.replace(/\/+$/, '');
  let anyDepth = false;
  if (pattern.anchor === 'cwd' && !pattern.explicitDot) {
    const single = /^[^/]+$/.test(rel);
    const oneDirTree = /^[^/*?[]+\/\*\*$/.test(rel);
    if (rel && (single || (oneDirTree && list !== 'allow')) && rel !== '**') {
      rel = `**/${rel}`;
      anyDepth = true;
    }
  }
  const { segments, escaped, error } = collapse([...base, ...rel.split('/')], base.length, true);
  if (error) return fail(error);
  return { glob: `/${segments.join('/')}`, escaped, anyDepth, base: `/${base.join('/')}`, error: null };
}

/**
 * A literal character for a regular expression, inside or outside a class.
 * @param {string} c
 * @returns {string}
 */
function escapeRegExp(c) {
  return c.replace(/[-.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Regular expression for the bracket expression that opens at `seg[open]`, or
 * null when it does not close. As in gitignore, a leading `!` or `^` negates
 * it, a `]` right after the opening (or the negation) is a member, a backslash
 * makes the next character a member, `a-z` is a range, and the class never
 * matches `/`. A range whose ends are out of order matches nothing.
 * @param {string} seg
 * @param {number} open
 * @returns {{source: string, close: number}|null}
 */
function classRegExp(seg, open) {
  let k = open + 1;
  const negated = seg[k] === '!' || seg[k] === '^';
  if (negated) k += 1;
  const first = k;
  /** @type {string[]} */
  const members = [];
  const member = () => {
    if (seg[k] === '\\' && k + 1 < seg.length) k += 1;
    return seg[k];
  };
  while (k < seg.length && (seg[k] !== ']' || k === first)) {
    const lo = member();
    if (seg[k + 1] === '-' && k + 2 < seg.length && seg[k + 2] !== ']') {
      k += 2;
      const hi = member();
      if (lo <= hi) members.push(`${escapeRegExp(lo)}-${escapeRegExp(hi)}`);
    } else {
      members.push(escapeRegExp(lo));
    }
    k += 1;
  }
  if (k >= seg.length) return null;
  if (negated) return { source: `[^/${members.join('')}]`, close: k };
  return { source: members.length > 0 ? `[${members.join('')}]` : '(?!)', close: k };
}

/**
 * @param {string} seg
 * @returns {string}
 */
function segmentRegExp(seg) {
  let out = '';
  for (let k = 0; k < seg.length; k += 1) {
    const c = seg[k];
    if (c === '\\' && k + 1 < seg.length) {
      out += escapeRegExp(seg[k + 1]);
      k += 1;
    } else if (c === '*') {
      while (seg[k + 1] === '*') k += 1;
      out += '[^/]*';
    } else if (c === '?') {
      out += '[^/]';
    } else if (c === '[') {
      const cls = classRegExp(seg, k);
      if (cls) {
        out += cls.source;
        k = cls.close;
      } else {
        out += '\\[';
      }
    } else {
      out += escapeRegExp(c);
    }
  }
  return out;
}

/**
 * Regular expression for an absolute POSIX-form glob. The pattern also
 * matches everything inside a directory it names.
 * @param {string} glob
 * @param {Platform} platform
 * @returns {RegExp}
 */
export function pathGlobRegExp(glob, platform) {
  const segs = glob.split('/').slice(1).filter((s, i, all) => !(s === '**' && all[i - 1] === '**'));
  let re = '^';
  segs.forEach((seg, index) => {
    if (seg === '**') re += index === segs.length - 1 ? '(?:/.*)?' : '(?:/[^/]+)*';
    else re += `/${segmentRegExp(seg)}`;
  });
  if (segs[segs.length - 1] !== '**') re += '(?:/.*)?';
  if (!segs.length) re += '/.*';
  return new RegExp(`${re}$`, platform === 'win32' ? 'i' : '');
}

/**
 * Whether a resolved glob matches an absolute POSIX-form path.
 * @param {string} glob
 * @param {string} requestPath
 * @param {Platform} platform
 * @returns {boolean}
 */
export function globMatchesPath(glob, requestPath, platform) {
  return pathGlobRegExp(glob, platform).test(requestPath);
}

/**
 * Whether a file lives on a volume that ignores case although the platform's
 * paths do not: macOS volumes and Windows drives under WSL.
 * @param {string} filePath
 * @param {NodeJS.Platform} hostPlatform
 * @returns {boolean}
 */
export function caseInsensitiveVolume(filePath, hostPlatform) {
  return hostPlatform === 'darwin' || /^\/mnt\/[a-z](?:\/|$)/i.test(filePath.replace(/\\/g, '/'));
}

/**
 * The literal text a glob segment starts and ends with; anything may stand
 * between the first wildcard or escape and the last.
 * @param {string} seg
 * @returns {{start: string, end: string, literal: boolean}}
 */
function literalEnds(seg) {
  const first = seg.search(/[*?[\\]/);
  if (first < 0) return { start: seg, end: seg, literal: true };
  let last = seg.length - 1;
  while (last > first && !'*?]\\'.includes(seg[last])) last -= 1;
  return { start: seg.slice(0, first), end: seg.slice(last + (seg[last] === '\\' ? 2 : 1)), literal: false };
}

/**
 * Whether some name may match both glob segments.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function segmentsMayOverlap(a, b) {
  const x = literalEnds(a);
  const y = literalEnds(b);
  if (x.literal && y.literal) return a === b;
  if (!(x.start.startsWith(y.start) || y.start.startsWith(x.start))) return false;
  if (!(x.end.endsWith(y.end) || y.end.endsWith(x.end))) return false;
  if (x.literal) return x.start.length >= y.start.length + y.end.length;
  if (y.literal) return y.start.length >= x.start.length + x.end.length;
  return true;
}

/**
 * Whether a file named by a shell wildcard may be one a rule's glob covers.
 * Both are absolute and in POSIX form. A wildcard counts as matching names
 * that start with a dot, which depends on the shell and its settings.
 * @param {string} glob
 * @param {string} wildcard
 * @param {boolean} ignoreCase
 * @returns {boolean}
 */
export function globsMayOverlap(glob, wildcard, ignoreCase) {
  const segmentsOf = (/** @type {string} */ s) => (ignoreCase ? s.toLowerCase() : s).split('/').slice(1);
  const rule = [...segmentsOf(glob).filter(Boolean), '**'];
  const names = segmentsOf(wildcard).filter(Boolean);
  const spans = (/** @type {string} */ seg) => /^\*{2,}$/.test(seg);
  // may[j]: the rest of the rule may match the names from the j-th on.
  let may = names.map(() => false).concat(true);
  for (let j = names.length - 1; j >= 0 && spans(names[j]); j -= 1) may[j] = true;
  for (let i = rule.length - 1; i >= 0; i -= 1) {
    const next = may;
    may = [];
    for (let j = names.length; j >= 0; j -= 1) {
      const skipName = j < names.length && (spans(rule[i]) || spans(names[j])) && may[j + 1];
      const skipRule = next[j] && (spans(rule[i]) || (j < names.length && spans(names[j])));
      const both = j < names.length && next[j + 1] && !spans(rule[i]) && !spans(names[j]) && segmentsMayOverlap(rule[i], names[j]);
      may[j] = skipName || skipRule || both;
    }
  }
  return may[0];
}

/**
 * Whether an allow glob covers so much of the filesystem that it should not be
 * compiled: the root, a drive, a top-level directory, the home directory or
 * one of its ancestors, or a pattern made only of wildcards below its anchor.
 * @param {ResolvedPattern} resolved
 * @param {string} rawPattern pattern text after the anchor prefix
 * @param {PathContext} ctx
 * @returns {boolean}
 */
export function isBroadPathGlob(resolved, rawPattern, ctx) {
  if (/^[*?./\s]*$/.test(rawPattern)) return true;
  const segs = resolved.glob.split('/').slice(1);
  const fixed = [];
  for (const s of segs) {
    if (GLOB_CHAR_RE.test(s)) break;
    fixed.push(s);
  }
  if (fixed.length < 2) return true;
  const platform = platformOf(ctx);
  const home = ctx.home ? baseSegments(ctx.home, platform) : null;
  if (home && fixed.length <= home.length) {
    const same = (/** @type {string} */ a, /** @type {string} */ b) => (platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
    if (fixed.every((s, i) => same(s, home[i]))) return true;
  }
  return false;
}

/**
 * Antigravity path target for a resolved glob. A directory target covers its
 * contents, so a trailing `/**` on an otherwise literal path becomes the
 * directory itself. On Windows the drive letter stays in the target
 * (`/c/x` -> `C:/x`): the permissions page says Antigravity strips drive
 * letters before matching, but agy 1.5.25 matched `read_file(C:/x)` against
 * `C:\x\file` (in any letter case) and did not match `read_file(/x)`.
 * @param {string} glob
 * @param {Platform} platform
 * @returns {string}
 */
export function agyPathTarget(glob, platform) {
  let g = glob;
  if (platform === 'win32') g = g.replace(/^\/([a-z])(?=\/|$)/, (_, d) => `${d.toUpperCase()}:`).replace(/^([A-Z]:)$/, '$1/');
  if (g.endsWith('/**') && !GLOB_CHAR_RE.test(g.slice(0, -3))) g = g.slice(0, -3) || '/';
  return g;
}
