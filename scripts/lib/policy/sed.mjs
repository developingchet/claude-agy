// Reading of a sed command line: which arguments are scripts and which are
// files, whether a script reaches a command that runs a program (`e`, or
// `s///e`), and the files its commands read and write. A script that cannot
// be read counts as one that runs a program.

/**
 * @typedef {object} SedArguments
 * @property {string[]} scripts
 * @property {number[]} scriptFiles indexes of arguments that name a script file, -1 when the name is attached
 * @property {number[]} files indexes of the input files
 * @property {boolean} inPlace the files are rewritten
 */

/**
 * Whether `given` is `name` or an abbreviation GNU option parsing accepts.
 * @param {string} given
 * @param {string} name
 * @returns {boolean}
 */
const abbreviates = (given, name) => given.length > 2 && name.startsWith(given);

/**
 * @param {string[]} args arguments after `sed`
 * @returns {SedArguments}
 */
export function parseSedArgs(args) {
  /** @type {SedArguments} */
  const out = { scripts: [], scriptFiles: [], files: [], inPlace: false };
  /** @type {number[]} */
  const operands = [];
  let k = 0;
  const script = (/** @type {string|null} */ attached) => {
    if (attached === null) k += 1;
    out.scripts.push(attached ?? args[k] ?? '');
  };
  const scriptFile = (/** @type {string|null} */ attached) => {
    if (attached === null) k += 1;
    out.scriptFiles.push(attached === null ? k : -1);
  };
  let options = true;
  for (; k < args.length; k += 1) {
    const a = args[k];
    if (!options || a === '-' || !a.startsWith('-')) {
      // BSD sed takes the backup suffix of -i as an argument of its own.
      if (a !== '' || !out.inPlace) operands.push(k);
    } else if (a === '--') {
      options = false;
    } else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq < 0 ? a : a.slice(0, eq);
      const value = eq < 0 ? null : a.slice(eq + 1);
      if (abbreviates(name, '--expression')) script(value);
      else if (abbreviates(name, '--file')) scriptFile(value);
      else if (abbreviates(name, '--in-place')) out.inPlace = true;
      else if (abbreviates(name, '--line-length') && value === null) k += 1;
    } else {
      for (let j = 1; j < a.length; j += 1) {
        const attached = j + 1 < a.length ? a.slice(j + 1) : null;
        if (a[j] === 'e') script(attached);
        else if (a[j] === 'f') scriptFile(attached);
        else if (a[j] === 'i' || a[j] === 'I') out.inPlace = true;
        else if (a[j] !== 'l') continue;
        else if (attached === null) k += 1;
        break;
      }
    }
  }
  if (!out.scripts.length && !out.scriptFiles.length && operands.length) out.scripts.push(args[operands.shift() ?? 0]);
  out.files = operands;
  return out;
}

/**
 * Index after the next unescaped delimiter, or -1.
 * @param {string} s
 * @param {number} from
 * @param {string} delimiter
 * @returns {number}
 */
function afterDelimiter(s, from, delimiter) {
  for (let k = from; k < s.length; k += 1) {
    if (s[k] === '\\') k += 1;
    else if (s[k] === delimiter) return k + 1;
  }
  return -1;
}

/**
 * Index after an address, `from` when there is none, -1 when it is malformed.
 * @param {string} s
 * @param {number} from
 * @returns {number}
 */
function afterAddress(s, from) {
  if (s[from] === '$') return from + 1;
  const line = /^[+~]?\d+(?:~\d+)?/.exec(s.slice(from));
  if (line) return from + line[0].length;
  let end = from;
  if (s[from] === '/') end = afterDelimiter(s, from + 1, '/');
  else if (s[from] === '\\' && s[from + 1]) end = afterDelimiter(s, from + 2, s[from + 1]);
  if (end <= from) return end;
  while (s[end] === 'I' || s[end] === 'M') end += 1;
  return end;
}

/**
 * @typedef {object} SedScript
 * @property {boolean} runs a program runs, or the script cannot be read
 * @property {string[]} reads files named by `r` and `R`
 * @property {string[]} writes files named by `w`, `W` and `s///w`
 */

/** Names sed maps to its own streams. */
const STREAM_NAMES = new Set(['/dev/stdin', '/dev/stdout', '/dev/stderr']);

/**
 * @param {string} script
 * @returns {SedScript}
 */
export function readSedScript(script) {
  const s = script;
  let k = 0;
  /** @type {SedScript} */
  const out = { runs: false, reads: [], writes: [] };
  const opaque = () => ({ ...out, runs: true });
  const blanks = () => { while (s[k] === ' ' || s[k] === '\t') k += 1; };
  const line = () => {
    const end = s.indexOf('\n', k);
    k = end < 0 ? s.length : end;
  };
  // A file name is the rest of the line, blanks and semicolons included.
  const fileName = (/** @type {string[]} */ names) => {
    blanks();
    const from = k;
    line();
    const name = s.slice(from, k);
    if (name && !STREAM_NAMES.has(name)) names.push(name);
  };
  // The text of a, i and c goes on after a backslash at the end of a line.
  const text = () => {
    line();
    while (k < s.length && /(?:^|[^\\])(?:\\\\)*\\$/.test(s.slice(0, k))) {
      k += 1;
      line();
    }
  };
  for (;;) {
    while (k < s.length && /[\s;{}]/.test(s[k])) k += 1;
    if (k >= s.length) return out;
    k = afterAddress(s, k);
    if (k < 0) return opaque();
    blanks();
    if (s[k] === ',') {
      k += 1;
      blanks();
      const end = afterAddress(s, k);
      if (end <= k) return opaque();
      k = end;
      blanks();
    }
    while (s[k] === '!' || s[k] === ' ' || s[k] === '\t') k += 1;
    const command = s[k];
    if (command === '{') continue;
    k += 1;
    if (command === 's' || command === 'y') {
      const delimiter = s[k];
      if (!delimiter) return opaque();
      k = afterDelimiter(s, k + 1, delimiter);
      if (k > 0) k = afterDelimiter(s, k, delimiter);
      if (k < 0) return opaque();
      if (command === 'y') continue;
      const flags = /^[gpIiMme0-9]*/.exec(s.slice(k))?.[0] ?? '';
      if (flags.includes('e')) return opaque();
      k += flags.length;
      if (s[k] === 'w') {
        k += 1;
        fileName(out.writes);
      }
    } else if ('aic'.includes(command ?? ' ')) {
      text();
    } else if (command === 'r' || command === 'R') {
      fileName(out.reads);
    } else if (command === 'w' || command === 'W') {
      fileName(out.writes);
    } else if (command === '#') {
      line();
    } else if (':btT'.includes(command ?? ' ')) {
      while (k < s.length && !/[;\n}]/.test(s[k])) k += 1;
    } else if ('qQlL'.includes(command ?? ' ')) {
      blanks();
      while (/\d/.test(s[k] ?? '')) k += 1;
    } else if (!'=dDgGhHnNpPxzF'.includes(command ?? ' ')) {
      return opaque();
    }
  }
}
