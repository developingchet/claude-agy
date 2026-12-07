// Table-driven option parsing for launchers and interpreters. A spec lists
// which options take a value, which ones turn the command into inline code,
// and which ones name the code target. Anything the spec does not know is
// opaque unless the spec says unknown options are plain flags.

/**
 * @typedef {object} OptionSpec
 * @property {string[]} [flags] options without a value
 * @property {string[]} [arg] options followed by a value (attached or the next token)
 * @property {string[]} [inline] options whose value, or the rest of argv, is code to run
 * @property {string[]} [target] options whose value is the program, module or script that runs
 * @property {string[]} [stdin] options that make the program read code from standard input
 * @property {string[]} [query] options that make the program run nothing (`command -v`)
 * @property {string[]} [self] options that make the program run nothing when no command follows
 * @property {string[]} [info] options that print information and exit
 * @property {string[]} [opaque] options whose effect is not modelled
 * @property {string[]} [prefixFlags] long-option prefixes that are flags (`--allow-`)
 * @property {string} [attachRest] short option letters that take the rest of their cluster as a value
 * @property {string} [attachDigits] short option letters followed by optional digits only (`perl -l0`)
 * @property {'opaque'|'flag'} [unknownLong]
 * @property {'opaque'|'flag'} [unknownShort]
 * @property {boolean} [noClusters] single-dash tokens are whole options, not letter clusters
 * @property {boolean} [plusOptions] `+x` tokens are flags and `+o name` takes a value
 * @property {boolean} [numeric] `-<digits>` tokens are flags
 * @property {boolean} [slashOptions] `//name` tokens are flags (Windows Script Host)
 */

/**
 * @typedef {object} OptionWalk
 * @property {number} index argv index of the first operand (argv.length when none)
 * @property {boolean} more an option needs a value that argv does not contain
 * @property {string|null} inline option that introduced inline code
 * @property {number} codeIndex argv index of the inline code, -1 when unknown
 * @property {string|null} opaque option the spec does not model
 * @property {number} target argv index of a target given through an option, -1 otherwise
 * @property {boolean} stdin
 * @property {boolean} query
 * @property {boolean} self
 * @property {boolean} info
 */

/** @typedef {{flags: Set<string>, arg: Set<string>, inline: Set<string>, target: Set<string>, stdin: Set<string>, query: Set<string>, self: Set<string>, info: Set<string>, opaque: Set<string>}} SpecSets */

/** @type {WeakMap<OptionSpec, SpecSets>} */
const CACHE = new WeakMap();

/**
 * @param {OptionSpec} spec
 * @returns {SpecSets}
 */
function setsOf(spec) {
  let sets = CACHE.get(spec);
  if (!sets) {
    sets = {
      flags: new Set(spec.flags ?? []),
      arg: new Set(spec.arg ?? []),
      inline: new Set(spec.inline ?? []),
      target: new Set(spec.target ?? []),
      stdin: new Set(spec.stdin ?? []),
      query: new Set(spec.query ?? []),
      self: new Set(spec.self ?? []),
      info: new Set(spec.info ?? []),
      opaque: new Set(spec.opaque ?? []),
    };
    CACHE.set(spec, sets);
  }
  return sets;
}

/**
 * @returns {OptionWalk}
 */
function emptyWalk() {
  return {
    index: -1, more: false, inline: null, codeIndex: -1, opaque: null, target: -1,
    stdin: false, query: false, self: false, info: false,
  };
}

/**
 * Classify one whole option token. Returns 'next' when the option consumes the
 * following token, 'done' when the walk ends, 'flag' to continue, or null when
 * the spec does not list the option.
 * @param {string} name option name without an attached value
 * @param {boolean} attached the token carries its value (`--x=y`, `-xVALUE`)
 * @param {number} i
 * @param {string[]} argv
 * @param {SpecSets} sets
 * @param {OptionWalk} out
 * @returns {'next'|'done'|'flag'|null}
 */
function classifyWhole(name, attached, i, argv, sets, out) {
  if (sets.inline.has(name)) {
    out.inline = name;
    out.codeIndex = attached ? i : i + 1;
    if (!attached && i + 1 >= argv.length) out.more = true;
    return 'done';
  }
  if (sets.target.has(name)) {
    if (attached) {
      out.target = i;
      out.index = i + 1;
    } else if (i + 1 >= argv.length) {
      out.more = true;
    } else {
      out.target = i + 1;
      out.index = i + 2;
    }
    return 'done';
  }
  if (sets.opaque.has(name)) {
    out.opaque = name;
    return 'done';
  }
  if (sets.stdin.has(name)) out.stdin = true;
  if (sets.query.has(name)) out.query = true;
  if (sets.self.has(name)) out.self = true;
  if (sets.info.has(name)) out.info = true;
  if (sets.arg.has(name)) {
    if (attached) return 'flag';
    if (i + 1 >= argv.length) {
      out.more = true;
      return 'done';
    }
    return 'next';
  }
  if (sets.flags.has(name) || sets.stdin.has(name) || sets.query.has(name) || sets.self.has(name) || sets.info.has(name)) {
    return 'flag';
  }
  return null;
}

/**
 * Walk a short-option cluster such as `-xvc`.
 * @param {string} a
 * @param {number} i
 * @param {string[]} argv
 * @param {OptionSpec} spec
 * @param {SpecSets} sets
 * @param {OptionWalk} out
 * @returns {'next'|'done'|'flag'}
 */
function walkCluster(a, i, argv, spec, sets, out) {
  for (let k = 1; k < a.length; k += 1) {
    const opt = `-${a[k]}`;
    const rest = k + 1 < a.length;
    const r = classifyWhole(opt, rest, i, argv, sets, out);
    if (r === 'done') {
      if (out.inline && rest) out.codeIndex = i;
      return 'done';
    }
    if (r === 'next') return 'next';
    if (r === 'flag') {
      if (sets.arg.has(opt)) return 'flag';
      continue;
    }
    if (spec.attachDigits?.includes(a[k])) {
      while (/[0-9]/.test(a[k + 1] ?? '')) k += 1;
      continue;
    }
    if (spec.attachRest?.includes(a[k])) return 'flag';
    if (spec.numeric && /^\d/.test(a.slice(k))) return 'flag';
    if (spec.unknownShort === 'flag') continue;
    out.opaque = opt;
    return 'done';
  }
  return 'flag';
}

/**
 * Walk the options of a program from argv[start] up to its first operand.
 * @param {string[]} argv
 * @param {number} start
 * @param {OptionSpec} spec
 * @returns {OptionWalk}
 */
export function walkOptions(argv, start, spec) {
  const sets = setsOf(spec);
  const out = emptyWalk();
  let i = start;
  while (i < argv.length) {
    const a = argv[i];
    if (a === '--') {
      out.index = i + 1;
      return out;
    }
    if (spec.plusOptions && /^\+[A-Za-z]+$/.test(a)) {
      i += a === '+o' || a === '+O' ? 2 : 1;
      if (i > argv.length) out.more = true;
      continue;
    }
    if (spec.slashOptions && a.startsWith('//')) {
      i += 1;
      continue;
    }
    if (a.length < 2 || a[0] !== '-') break;
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const name = eq < 0 ? a : a.slice(0, eq);
    let r = classifyWhole(name, eq >= 0, i, argv, sets, out);
    if (r === null && a.startsWith('--')) {
      if (spec.prefixFlags?.some((p) => name.startsWith(p)) || spec.unknownLong === 'flag') r = 'flag';
      else {
        out.opaque = name;
        r = 'done';
      }
    }
    if (r === null) {
      if (spec.noClusters) {
        if (spec.unknownShort === 'flag') r = 'flag';
        else {
          out.opaque = a;
          r = 'done';
        }
      } else {
        r = walkCluster(a, i, argv, spec, sets, out);
      }
    }
    if (r === 'done') {
      if (out.index < 0) out.index = argv.length;
      return out;
    }
    i += r === 'next' ? 2 : 1;
  }
  out.index = Math.min(i, argv.length);
  return out;
}
