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
 * Where sed implementations read a script differently.
 * @typedef {object} SedDialect
 * @property {boolean} bracketEscapes a backslash inside `[...]` makes the next
 *   character a member (FreeBSD); elsewhere it is a member itself
 * @property {boolean} lineLabels a label is the rest of the line (BSD); in GNU
 *   sed it ends at a blank, `;` or `}`
 */

/** @type {SedDialect[]} */
const DIALECTS = [false, true].flatMap((bracketEscapes) => [false, true].map((lineLabels) => ({ bracketEscapes, lineLabels })));

/**
 * Index of the `]` that closes the bracket expression at `open`, or -1. A
 * `]` right after the opening, or after `^`, is a member, and so is what a
 * class such as `[:alpha:]` contains.
 * @param {string} s
 * @param {number} open
 * @param {SedDialect} dialect
 * @returns {number}
 */
function bracketEnd(s, open, dialect) {
  let k = open + 1;
  if (s[k] === '^') k += 1;
  if (s[k] === ']') k += 1;
  for (; k < s.length && s[k] !== '\n'; k += 1) {
    if (s[k] === ']') return k;
    if (s[k] === '\\' && dialect.bracketEscapes) k += 1;
    else if (s[k] === '[' && /[.:=]/.test(s[k + 1] ?? '')) {
      const end = s.indexOf(`${s[k + 1]}]`, k + 2);
      if (end < 0) return -1;
      k = end + 1;
    }
  }
  return -1;
}

/**
 * Index after the next unescaped delimiter, or -1. In a regular expression
 * a delimiter inside `[...]` is a literal character.
 * @param {string} s
 * @param {number} from
 * @param {string} delimiter
 * @param {SedDialect|null} regex null for text that is no regular expression
 * @returns {number}
 */
function afterDelimiter(s, from, delimiter, regex) {
  for (let k = from; k < s.length; k += 1) {
    if (s[k] === '\\') k += 1;
    else if (s[k] === delimiter) return k + 1;
    else if (s[k] === '[' && regex) {
      k = bracketEnd(s, k, regex);
      if (k < 0) return -1;
    }
  }
  return -1;
}

/**
 * Index after an address, `from` when there is none, -1 when it is malformed.
 * @param {string} s
 * @param {number} from
 * @param {SedDialect} dialect
 * @returns {number}
 */
function afterAddress(s, from, dialect) {
  if (s[from] === '$') return from + 1;
  const line = /^[+~]?\d+(?:~\d+)?/.exec(s.slice(from));
  if (line) return from + line[0].length;
  let end = from;
  if (s[from] === '/') end = afterDelimiter(s, from + 1, '/', dialect);
  else if (s[from] === '\\' && s[from + 1]) end = afterDelimiter(s, from + 2, s[from + 1], dialect);
  if (end <= from) return end;
  while (s[end] === 'I' || s[end] === 'M') end += 1;
  return end;
}

/**
 * @typedef {object} SedScript
 * @property {boolean} runs a program runs, or the script cannot be read or
 *   names other files in another implementation of sed
 * @property {string[]} reads files named by `r` and `R`
 * @property {string[]} writes files named by `w`, `W` and `s///w`
 */

/** Names sed maps to its own streams. */
const STREAM_NAMES = new Set(['/dev/stdin', '/dev/stdout', '/dev/stderr']);

/**
 * What a script does, read in every dialect.
 * @param {string} script
 * @returns {SedScript}
 */
export function readSedScript(script) {
  const all = DIALECTS.map((dialect) => readInDialect(script, dialect));
  const files = (/** @type {SedScript} */ r) => JSON.stringify([r.reads, r.writes]);
  return {
    runs: all.some((r) => r.runs || files(r) !== files(all[0])),
    reads: [...new Set(all.flatMap((r) => r.reads))],
    writes: [...new Set(all.flatMap((r) => r.writes))],
  };
}

/**
 * @param {string} s
 * @param {SedDialect} dialect
 * @returns {SedScript}
 */
function readInDialect(s, dialect) {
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
    let from = k;
    line();
    while (k < s.length) {
      let slashes = 0;
      while (k - slashes > from && s[k - slashes - 1] === '\\') slashes += 1;
      if (slashes % 2 === 0) return;
      k += 1;
      from = k;
      line();
    }
  };
  for (;;) {
    while (k < s.length && /[\s;{}]/.test(s[k])) k += 1;
    if (k >= s.length) return out;
    k = afterAddress(s, k, dialect);
    if (k < 0) return opaque();
    blanks();
    if (s[k] === ',') {
      k += 1;
      blanks();
      const end = afterAddress(s, k, dialect);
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
      k = afterDelimiter(s, k + 1, delimiter, command === 's' ? dialect : null);
      if (k > 0) k = afterDelimiter(s, k, delimiter, null);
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
      if (dialect.lineLabels) {
        line();
        continue;
      }
      blanks();
      while (k < s.length && !/[\s;}]/.test(s[k])) k += 1;
    } else if ('qQlL'.includes(command ?? ' ')) {
      blanks();
      while (/\d/.test(s[k] ?? '')) k += 1;
    } else if (!'=dDgGhHnNpPxzF'.includes(command ?? ' ')) {
      return opaque();
    }
  }
}
