// The files a command line names: redirections, `tee` and `time -o` outputs,
// and the operands of the file commands Read and Edit rules also apply to.
// Relative names are resolved against every directory the shell can be in at
// that point, since a `cd` earlier in the line may have moved it.

import { parseSedArgs, readSedScript } from './sed.mjs';
import { platformOf, resolveRequestPath } from './paths.mjs';
import { win32Names } from './windows-names.mjs';
import { isNullDevice } from './words.mjs';
import { unwrapCommand } from './wrappers.mjs';

/**
 * @typedef {import('./words.mjs').Word} Word
 * @typedef {import('./words.mjs').SimpleCommand} SimpleCommand
 * @typedef {import('./words.mjs').ShellKind} ShellKind
 * @typedef {import('./paths.mjs').PathContext} PathContext
 * @typedef {import('./wrappers.mjs').Unwrapped} Unwrapped
 */

/**
 * @typedef {object} FileTarget
 * @property {'Read'|'Edit'} tool
 * @property {string} text the name as written
 * @property {string[]} paths every path the name can stand for
 * @property {string[]} patterns wildcards for the files the name can also stand for
 * @property {boolean} dynamic the name can also stand for a path that is not known
 * @property {boolean} operand an operand of a file command: deny and ask rules
 *   apply to it, but the command itself needs no allow rule for the file
 */

const MAX_DIRECTORIES = 32;

/** The starting directory; names below it stay as written. */
const START = '';

/** A directory the shell may be in; null when it cannot be known. @typedef {string|null} Directory */

/**
 * The path a word names, or null when it depends on an expansion other than
 * a leading `~/`.
 * @param {Word} word
 * @param {ShellKind} shell
 * @param {PathContext} ctx
 * @returns {string|null}
 */
function literalPath(word, shell, ctx) {
  if (word.substitution) return null;
  // PowerShell's cmdlets resolve `~` themselves, in quotes too.
  if (shell === 'powershell' && !word.expansion && /^~(?:[\\/]|$)/.test(word.value)) return ctx.home ? `${ctx.home}${word.value.slice(1)}` : null;
  if (!word.quoted && /^~(?:[\\/][^$*?`[{]*)?$/.test(word.raw)) return ctx.home ? `${ctx.home}${word.raw.slice(1)}` : null;
  return word.expansion ? null : word.value;
}

/**
 * The glob a word stands for, or null when it holds another expansion. An
 * escaped wildcard counts as one that is not.
 * @param {Word} word
 * @param {ShellKind} shell
 * @param {PathContext} ctx
 * @returns {string|null}
 */
function globPattern(word, shell, ctx) {
  if (!word.expansion || word.substitution || shell === 'cmd') return null;
  const inHome = /^~[\\/]/.test(word.raw);
  if (inHome && !ctx.home) return null;
  const raw = inHome ? word.raw.slice(1) : word.raw;
  // Only a POSIX shell escapes with a backslash; the others separate paths with it.
  const posix = shell === 'posix';
  const plain = posix ? raw.replace(/\\./g, '') : raw;
  if (/["'`$(){}|<>~]/.test(plain) || (posix && plain.endsWith('\\'))) return null;
  const glob = posix ? raw.replace(/\\(.)/g, '$1') : raw;
  return /[*?[]/.test(glob) ? `${inHome ? ctx.home : ''}${glob}` : null;
}

/**
 * @param {Directory} dir
 * @param {string} p
 * @returns {string|null}
 */
function joinPath(dir, p) {
  if (/^(?:[\\/]|[A-Za-z]:)/.test(p) || dir === START) return p;
  return dir === null ? null : `${dir.replace(/\/$/, '')}/${p}`;
}

/**
 * The directories a command can leave the shell in, or null when it does not
 * change directory.
 * @param {SimpleCommand} cmd
 * @param {ShellKind} shell
 * @param {PathContext} ctx
 * @param {Set<Directory>} from
 * @param {Set<Directory>} visited
 * @returns {{to: Set<Directory>, certain: boolean}|null}
 */
function directoryChange(cmd, shell, ctx, from, visited) {
  if (!cmd.argv.length) return null;
  const u = unwrapCommand(cmd.argv, { shell });
  const certain = u.layers.every((l) => l.name === 'builtin' || l.name === 'command');
  if (/^(?:popd|pop-location)$/.test(u.program)) return { to: new Set(visited), certain };
  if (!/^(?:cd|chdir|pushd|set-location|push-location)$/.test(u.program)) return null;
  const words = cmd.words.slice(u.programIndex + 1)
    .filter((w) => !/^(?:-[LPe@]+|--|-(?:literal)?path|-passthru|\/d)$/i.test(w.value));
  if (words.length === 0 && u.program.startsWith('push')) return { to: new Set(visited), certain };
  /** @type {string|null} */
  let target = null;
  if (words.length === 0) target = ctx.home ?? null;
  else if (words.length === 1 && !/^[-+]/.test(words[0].value)) target = literalPath(words[0], shell, ctx);
  /** @type {Set<Directory>} */
  const to = new Set();
  if (from.size > MAX_DIRECTORIES) return { to: new Set([null]), certain };
  for (const dir of from) {
    const { paths, patterns, unknown } = target === null ? { paths: [], patterns: [], unknown: true } : namedFiles(target, false, [dir], ctx, false);
    if (unknown || patterns.length) to.add(null);
    for (const p of paths) {
      const resolved = resolveRequestPath(p, ctx);
      to.add(resolved.error || resolved.network ? null : resolved.path);
    }
  }
  return { to, certain };
}

/**
 * The directories each command of a line can run in. A `cd` followed by `&&`
 * moves the commands of that chain; everywhere else it may have failed, been
 * skipped or happened in a subshell, so the earlier directories stay possible.
 * @param {import('./words.mjs').ParsedLine} parsed
 * @param {ShellKind} shell
 * @param {PathContext} ctx
 * @returns {Map<SimpleCommand, Directory[]>}
 */
function commandDirectories(parsed, shell, ctx) {
  /** @type {Map<SimpleCommand, Directory[]>} */
  const out = new Map();
  /** @type {Set<Directory>} */
  const visited = new Set([START]);
  /** @type {Set<Directory>} */
  let current = new Set([START]);
  /** @type {Set<Directory>} */
  const earlier = new Set();
  let depth = parsed.commands[0]?.depth ?? 0;
  let op = '';
  for (const cmd of parsed.commands) {
    const regrouped = cmd.depth !== depth;
    if (regrouped) current = new Set(visited);
    out.set(cmd, [...current]);
    const change = directoryChange(cmd, shell, ctx, current, visited);
    if (change) {
      const runs = change.certain && !regrouped && ['', ';', '\n', '&&'].includes(op);
      for (const dir of current) earlier.add(dir);
      current = runs ? change.to : new Set([...current, ...change.to]);
      for (const dir of change.to) visited.add(dir);
    }
    if (cmd.op !== '&&') {
      for (const dir of earlier) current.add(dir);
      earlier.clear();
    }
    depth = cmd.depth;
    op = cmd.op;
  }
  return out;
}

/** Options of head and tail that take a value. */
const COUNT_OPTIONS = new Set(['-n', '-c', '-s', '--lines', '--bytes', '--pid', '--sleep-interval', '--max-unchanged-stats']);

/**
 * @param {Word[]} words arguments of a POSIX file command
 * @param {Set<string>} valueOptions
 * @returns {Word[]}
 */
function plainOperands(words, valueOptions) {
  /** @type {Word[]} */
  const out = [];
  let options = true;
  for (let k = 0; k < words.length; k += 1) {
    const { value } = words[k];
    if (options && value === '--') options = false;
    else if (options && value.startsWith('-')) k += valueOptions.has(value) ? 1 : 0;
    else out.push(words[k]);
  }
  return out;
}

/** File cmdlets: what they do, and whether every positional argument is a file. @type {Record<string, {tool: 'Read'|'Edit', all: boolean}>} */
const FILE_CMDLETS = {
  'get-content': { tool: 'Read', all: true },
  'set-content': { tool: 'Edit', all: false },
  'add-content': { tool: 'Edit', all: false },
  'clear-content': { tool: 'Edit', all: true },
  'out-file': { tool: 'Edit', all: false },
  'tee-object': { tool: 'Edit', all: false },
};
/** Parameters of the file cmdlets and the common ones, with their aliases. */
const PARAMETERS = {
  switch: ['raw', 'wait', 'force', 'append', 'passthru', 'noclobber', 'nooverwrite', 'nonewline', 'asbytestream',
    'confirm', 'cf', 'whatif', 'wi', 'verbose', 'vb', 'debug', 'db', 'usetransaction'],
  path: ['path', 'pspath', 'literalpath', 'lp', 'filepath'],
  value: ['value', 'inputobject', 'encoding', 'totalcount', 'head', 'first', 'tail', 'last', 'readcount', 'delimiter',
    'stream', 'filter', 'include', 'exclude', 'credential', 'width', 'variable', 'erroraction', 'ea', 'warningaction',
    'wa', 'informationaction', 'infa', 'progressaction', 'proga', 'errorvariable', 'ev', 'warningvariable', 'wv',
    'informationvariable', 'iv', 'outvariable', 'ov', 'outbuffer', 'ob', 'pipelinevariable', 'pv'],
};

/**
 * What a parameter is, by its name or a prefix; null when it is not known or
 * the prefix fits parameters of more than one kind.
 * @param {string} given
 * @returns {'switch'|'path'|'value'|null}
 */
function parameterKind(given) {
  const name = given.toLowerCase();
  const kinds = /** @type {const} */ (['switch', 'path', 'value']);
  const fitting = kinds.filter((kind) => PARAMETERS[kind].includes(name));
  if (!fitting.length) fitting.push(...kinds.filter((kind) => PARAMETERS[kind].some((p) => p.startsWith(name))));
  return fitting.length === 1 ? fitting[0] : null;
}

/**
 * The elements of a PowerShell list written as one word. The cmdlets expand
 * wildcards themselves, in quotes too.
 * @param {Word} word
 * @returns {Word[]}
 */
function listElements(word) {
  const values = word.value.split(',').filter(Boolean);
  if (word.quoted && values.length > 1) values.push(word.value);
  return values.map((value) => (/[*?[]/.test(value)
    ? { ...word, value, raw: value, quoted: false, expansion: true }
    : { ...word, value, raw: word.quoted ? word.raw : value }));
}

/**
 * The files a cmdlet names. `undecided` is an argument that leaves open which
 * they are: after an unknown parameter the next word may be its value or a
 * file, so it counts as a file as well.
 * @param {Word[]} words arguments of a file cmdlet
 * @param {boolean} all every positional argument names a file, not only the first
 * @returns {{files: Word[], undecided: string|null}}
 */
function cmdletOperands(words, all) {
  /** @type {Word[]} */
  const files = [];
  /** @type {string|null} */
  let undecided = null;
  let positional = 0;
  let inFiles = false;
  for (let k = 0; k < words.length; k += 1) {
    const w = words[k];
    // A list goes on after a comma: `a.txt, b.txt`.
    const continues = k > 0 && (words[k - 1].value.endsWith(',') || w.value.startsWith(','));
    const m = continues || !w.raw.startsWith('-') ? null : /^-([A-Za-z]+)(?::([^]*))?$/.exec(w.value);
    if (!m) {
      if (w.expansion && w.raw.startsWith('@')) undecided ??= w.raw;
      if (!continues) {
        inFiles = all || positional === 0;
        positional += 1;
      }
      if (inFiles) files.push(w);
      continue;
    }
    const kind = parameterKind(m[1]);
    if (kind === null) undecided ??= w.raw;
    if (kind === 'switch') continue;
    const value = m[2] ? { ...w, value: m[2], raw: w.quoted ? w.raw : m[2] } : words[k += 1];
    inFiles = kind !== 'value';
    if (value && inFiles) files.push(value);
  }
  return { files: files.flatMap(listElements), undecided };
}

/**
 * Files the commands of a sed script read and write.
 * @param {string[]} scripts
 * @param {Word[]} words
 * @returns {Array<{tool: 'Read'|'Edit', word: Word}>}
 */
function sedScriptFiles(scripts, words) {
  const { reads, writes } = readSedScript(scripts.join('\n'));
  const expansion = words.some((w) => w.expansion && scripts.some((s) => w.value.endsWith(s)));
  const named = (/** @type {'Read'|'Edit'} */ tool) => (/** @type {string} */ value) => ({
    tool, word: { start: 0, value, raw: `'${value}'`, quoted: true, expansion, substitution: false },
  });
  return [...reads.map(named('Read')), ...writes.map(named('Edit'))];
}

/**
 * Operands of `cat`, `head`, `tail` and `sed`, and of the file cmdlets.
 * @param {Word[]} words
 * @param {string} program
 * @param {ShellKind} shell
 * @returns {Array<{tool: 'Read'|'Edit', word: Word|null, text?: string}>|null} null for another
 *   program; a null word is a file that cannot be known
 */
function fileOperands(words, program, shell) {
  const cmdlet = shell === 'powershell' ? FILE_CMDLETS[program] : undefined;
  if (cmdlet) {
    const { files, undecided } = cmdletOperands(words, cmdlet.all);
    return [
      ...files.map((word) => ({ tool: cmdlet.tool, word })),
      ...(undecided === null ? [] : [{ tool: cmdlet.tool, word: null, text: undecided }]),
    ];
  }
  if (program === 'cat' || program === 'head' || program === 'tail') {
    return plainOperands(words, program === 'cat' ? new Set() : COUNT_OPTIONS).map((word) => ({ tool: 'Read', word }));
  }
  if (program !== 'sed') return null;
  const sed = parseSedArgs(words.map((w) => w.value));
  const read = [...sed.scriptFiles, ...sed.files].filter((k) => words[k]);
  return [
    ...read.map((k) => ({ tool: /** @type {const} */ ('Read'), word: words[k] })),
    ...(sed.inPlace ? sed.files.map((k) => ({ tool: /** @type {const} */ ('Edit'), word: words[k] })) : []),
    ...sedScriptFiles(sed.scripts, words),
  ];
}

/**
 * Files `time -o` writes.
 * @param {SimpleCommand} cmd
 * @param {Unwrapped} u
 * @returns {Word[]}
 */
function timeOutputs(cmd, u) {
  /** @type {Word[]} */
  const out = [];
  for (const layer of u.layers) {
    if (layer.name !== 'time') continue;
    for (let k = layer.start + 1; k < layer.inner; k += 1) {
      const w = cmd.words[k];
      const m = /^(?:--output=|-[apqv]*o)([^]*)$/.exec(w.value);
      if (m?.[1]) out.push({ ...w, value: m[1], raw: `./${m[1]}` });
      else if ((m || w.value === '--output') && k + 1 < layer.inner) out.push(cmd.words[k += 1]);
      else if (/^(?:--format|-[apqv]*f)$/.test(w.value)) k += 1;
    }
  }
  return out;
}

/**
 * What a path or a glob names from each directory the shell can be in.
 * @param {string} name
 * @param {boolean} glob
 * @param {Directory[]} dirs
 * @param {PathContext} ctx
 * @param {boolean} rooted the drive in the name was written with a root
 * @returns {{paths: string[], patterns: string[], unknown: boolean}}
 */
function namedFiles(name, glob, dirs, ctx, rooted) {
  /** @type {Set<string>} */
  const paths = new Set();
  /** @type {Set<string>} */
  const patterns = new Set();
  let unknown = false;
  const add = (/** @type {Set<string>} */ to, /** @type {Directory} */ dir, /** @type {string} */ p) => {
    const joined = joinPath(dir, p);
    if (joined === null) unknown = true;
    else to.add(joined);
  };
  for (const dir of dirs) {
    add(glob ? patterns : paths, dir, name);
    if (platformOf(ctx) !== 'win32') continue;
    const opened = win32Names(joinPath(dir, name) ?? name, dir || ctx.cwd, [ctx.cwd, ctx.home]);
    unknown ||= opened.unknown && !rooted;
    if (!glob) for (const p of opened.paths) add(paths, dir, p);
    if (opened.pattern) add(patterns, dir, opened.pattern);
  }
  return { paths: [...paths], patterns: [...patterns], unknown };
}

/**
 * @param {import('./words.mjs').ParsedLine} parsed
 * @param {ShellKind} shell
 * @param {PathContext} ctx
 * @returns {FileTarget[]}
 */
export function fileTargets(parsed, shell, ctx) {
  /** @type {FileTarget[]} */
  const out = [];
  const directories = commandDirectories(parsed, shell, ctx);
  for (const cmd of parsed.commands) {
    const dirs = directories.get(cmd) ?? [START];
    /**
     * @param {'Read'|'Edit'} tool
     * @param {Word} word
     * @param {boolean} operand
     */
    const add = (tool, word, operand) => {
      const p = literalPath(word, shell, ctx);
      const glob = p === null ? globPattern(word, shell, ctx) : null;
      const name = p ?? glob;
      // The POSIX reading of a PowerShell line drops the backslash after a drive.
      const rooted = shell === 'posix' && /^[A-Za-z]:\\[^\\]/.test(word.raw);
      const { paths, patterns, unknown } = name === null ? { paths: [], patterns: [], unknown: true } : namedFiles(name, glob !== null, dirs, ctx, rooted);
      out.push({
        tool,
        text: word.value,
        paths,
        patterns,
        // A rule may not allow `> ~/x`: the shell reads its own HOME.
        dynamic: unknown || (!operand && word.expansion),
        operand,
      });
    };
    for (const r of cmd.redirections) {
      if (r.kind !== 'file' || !r.target || isNullDevice(r.target, shell)) continue;
      // On Windows a line is read as PowerShell and as Bash. `nul` is the device
      // in the first; Git Bash writes a file of that name, which no rule needs.
      if (platformOf(ctx) === 'win32' && /^nul$/i.test(r.target.value)) continue;
      add(r.output ? 'Edit' : 'Read', r.target, false);
    }
    if (!cmd.argv.length) continue;
    const u = unwrapCommand(cmd.argv, { shell });
    const words = cmd.words.slice(u.programIndex + 1);
    // xargs appends names that are not in the line.
    const appended = u.layers.some((l) => l.name === 'xargs');
    for (const w of timeOutputs(cmd, u)) add('Edit', w, false);
    if (u.program === 'tee') {
      for (const w of words) if (!w.value.startsWith('-')) add('Edit', w, false);
      if (appended) out.push({ tool: 'Edit', text: 'named by xargs', paths: [], patterns: [], dynamic: true, operand: false });
      continue;
    }
    const operands = fileOperands(words, u.program, shell);
    if (!operands) continue;
    for (const { tool, word, text } of operands) {
      if (word) add(tool, word, true);
      else out.push({ tool, text: text ?? '', paths: [], patterns: [], dynamic: true, operand: true });
    }
    if (appended) out.push({ tool: 'Read', text: 'named by xargs', paths: [], patterns: [], dynamic: true, operand: true });
  }
  return out;
}
