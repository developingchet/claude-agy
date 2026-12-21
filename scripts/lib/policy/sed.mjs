// Reading of a sed command line: which arguments are scripts and which are
// files, whether a script reaches a command that runs a program (`e`, or
// `s///e`), and the files its commands read and write. Implementations of sed
// split some scripts differently, so a script is read the way each of them
// does. One that cannot be read counts as one that runs a program.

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

/** @typedef {(s: string, open: number) => number} BracketEnd index of the last character of what opens at `open`, or -1 */

/**
 * Where implementations of sed read a script differently.
 * @typedef {object} SedDialect
 * @property {BracketEnd} bracketEnd
 * @property {boolean} bracketFirst a `[` that is the delimiter still opens a bracket expression
 * @property {'none'|'first'|'both'} yBrackets the strings of `y` in which brackets hide the delimiter
 * @property {RegExp} labelEnd what ends a label
 */

/**
 * The end of a bracket expression. A `]` right after the opening, or after
 * `^`, is a member, and a backslash is an ordinary one.
 * @param {BracketEnd|null} classEnd end of a class such as `[:alpha:]`; null when classes are not recognised
 * @returns {BracketEnd}
 */
const bracketReader = (classEnd) => (s, open) => {
  let k = open + 1;
  if (s[k] === '^') k += 1;
  if (s[k] === ']') k += 1;
  for (; k < s.length; k += 1) {
    if (s[k] === ']') return k;
    if (classEnd && s[k] === '[' && '.:='.includes(s[k + 1] ?? ' ')) {
      k = classEnd(s, k);
      if (k < 0) return -1;
    }
  }
  return -1;
};

const posixBracketEnd = bracketReader((s, open) => {
  const end = s.indexOf(`${s[open + 1]}]`, open + 2);
  return end < 0 ? -1 : end + 1;
});

/** GNU sed takes a second `:` in a row back, so `::]` does not end a class. */
const gnuBracketEnd = bracketReader((s, open) => {
  let closing = false;
  for (let k = open + 2; k < s.length; k += 1) {
    if (closing && s[k] === ']') return k;
    closing = !closing && s[k] === s[open + 1];
  }
  return -1;
});

/**
 * Bracket handling of FreeBSD, OpenBSD and macOS, of NetBSD, of GNU sed, of
 * busybox, and of a sed that ends at the first delimiter wherever it stands.
 * @type {Array<Omit<SedDialect, 'labelEnd'>>}
 */
const BRACKETS = [
  { bracketEnd: posixBracketEnd, bracketFirst: false, yBrackets: 'none' },
  { bracketEnd: posixBracketEnd, bracketFirst: false, yBrackets: 'both' },
  { bracketEnd: gnuBracketEnd, bracketFirst: false, yBrackets: 'none' },
  { bracketEnd: bracketReader(null), bracketFirst: true, yBrackets: 'first' },
  { bracketEnd: (_, open) => open, bracketFirst: false, yBrackets: 'none' },
];

/** Label endings of GNU sed, toybox, busybox, OpenBSD, and of the other BSDs and macOS. */
const LABEL_ENDS = [/[ \t\n;}#]/, /[\s;}]/, /[\s;]/, /[;\n]/, /\n/];

/**
 * Index after the next unescaped delimiter, or -1.
 * @param {string} s
 * @param {number} from
 * @param {string} delimiter
 * @param {SedDialect|null} brackets null where a bracket is an ordinary character
 * @returns {number}
 */
function afterDelimiter(s, from, delimiter, brackets) {
  for (let k = from; k < s.length; k += 1) {
    const opens = brackets !== null && s[k] === '[';
    if (s[k] === '\\') k += 1;
    else if (s[k] === delimiter && !(opens && brackets.bracketFirst)) return k + 1;
    else if (opens) {
      k = brackets.bracketEnd(s, k);
      if (k < 0) return -1;
    }
  }
  return -1;
}

/**
 * Index after the regular expression that starts at `from` and its delimiter.
 * -1 when it does not end, or when the text up to there leaves a bracket
 * expression open, which no implementation compiles. With `[` as the
 * delimiter that is not certain, so the text counts as closed.
 * @param {string} s
 * @param {number} from
 * @param {string} delimiter
 * @param {SedDialect} dialect
 * @returns {number}
 */
function afterRegex(s, from, delimiter, dialect) {
  const end = afterDelimiter(s, from, delimiter, dialect);
  if (end < 0 || delimiter === '[') return end;
  const pattern = s.slice(from, end - 1);
  for (let k = 0; k < pattern.length; k += 1) {
    if (pattern[k] === '\\') k += 1;
    else if (pattern[k] === '[') {
      k = posixBracketEnd(pattern, k);
      if (k < 0) return -1;
    }
  }
  return end;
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
  if (s[from] === '/') end = afterRegex(s, from + 1, '/', dialect);
  else if (s[from] === '\\' && s[from + 1]) end = afterRegex(s, from + 2, s[from + 1], dialect);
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

/** @typedef {SedScript & {error: boolean}} SedReading what one dialect reads, up to a certain syntax error */

/** Names sed maps to its own streams. */
const STREAM_NAMES = new Set(['/dev/stdin', '/dev/stdout', '/dev/stderr']);

/**
 * What a script does in any implementation of sed. A reading that ends in a
 * certain syntax error runs nothing, because sed parses the whole script
 * first, but the files it opens on the way count. A script that is an error
 * in every reading cannot be read.
 * @param {string} script
 * @returns {SedScript}
 */
export function readSedScript(script) {
  const brackets = script.includes('[') ? BRACKETS : BRACKETS.slice(0, 1);
  const all = brackets.flatMap((b) => LABEL_ENDS.map((labelEnd) => readInDialect(script, { ...b, labelEnd })));
  return {
    runs: all.some((r) => r.runs) || all.every((r) => r.error),
    reads: [...new Set(all.flatMap((r) => r.reads))],
    writes: [...new Set(all.flatMap((r) => r.writes))],
  };
}

/**
 * @param {string} s
 * @param {SedDialect} dialect
 * @returns {SedReading}
 */
function readInDialect(s, dialect) {
  let k = 0;
  /** @type {SedReading} */
  const out = { runs: false, error: false, reads: [], writes: [] };
  const opaque = () => ({ ...out, runs: true });
  const malformed = () => ({ ...out, error: true });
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
    if (k < 0) return malformed();
    blanks();
    if (s[k] === ',') {
      k += 1;
      blanks();
      const end = afterAddress(s, k, dialect);
      if (end < 0) return malformed();
      if (end === k) return opaque();
      k = end;
      blanks();
    }
    while (s[k] === '!' || s[k] === ' ' || s[k] === '\t') k += 1;
    const command = s[k];
    if (command === '{') continue;
    k += 1;
    if (command === 's' || command === 'y') {
      const delimiter = s[k];
      if (!delimiter) return malformed();
      const y = dialect.yBrackets;
      if (command === 's') k = afterRegex(s, k + 1, delimiter, dialect);
      else k = afterDelimiter(s, k + 1, delimiter, y === 'none' ? null : dialect);
      if (k > 0) k = afterDelimiter(s, k, delimiter, command === 'y' && y === 'both' ? dialect : null);
      if (k < 0) return malformed();
      if (command === 'y') continue;
      const flags = /^[gpIiMmex0-9 \t]*/.exec(s.slice(k))?.[0] ?? '';
      if (flags.includes('e')) return opaque();
      k += flags.length;
      if (s[k] === 'w') {
        k += 1;
        fileName(out.writes);
      } else if (k < s.length && !/[\s;}#]/.test(s[k])) {
        return malformed();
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
      blanks();
      while (k < s.length && !dialect.labelEnd.test(s[k])) k += 1;
    } else if ('qQlL'.includes(command ?? ' ')) {
      blanks();
      while (/\d/.test(s[k] ?? '')) k += 1;
    } else if (!'=dDgGhHnNpPxzF'.includes(command ?? ' ')) {
      return opaque();
    }
  }
}
