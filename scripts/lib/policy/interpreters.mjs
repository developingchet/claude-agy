// Interpreter analysis: given argv and the index of an interpreter, decide
// whether it runs inline code (`bash -c`, `python -c`, `node -e`, `cmd /c`,
// `powershell -EncodedCommand`, code read from standard input), which argv
// element names the code it runs (script path, `python -m` module), or
// whether it only prints information. In partial mode, used for rule
// prefixes that a wildcard continues, running out of tokens before the code
// target is known yields `more`.

import { Buffer } from 'node:buffer';

import { walkOptions } from './options.mjs';

/**
 * @typedef {object} InterpreterResult
 * @property {'inline'|'target'|'info'|'more'|'opaque'} kind
 * @property {number} [target] argv index of the script, module or file that runs
 * @property {string} [reason]
 * @property {{text: string, shell: import('./words.mjs').ShellKind}} [code] inline shell code, when it is known
 */

const POSIX_SHELL = {
  inline: ['-c', '-C', '--command', '--init-command'],
  arg: ['-o', '-O', '--rcfile', '--init-file'],
  stdin: ['-s', '-i', '--interactive'],
  flags: ['--norc', '--noprofile', '--login', '-l', '--posix', '--restricted', '--verbose', '--noediting',
    '--debugger', '--dump-strings', '--dump-po-strings', '--pretty-print', '--no-config', '--private', '-N', '-P'],
  info: ['--version', '--help'],
  unknownShort: /** @type {const} */ ('flag'),
  plusOptions: true,
};

/** @type {Record<string, import('./options.mjs').OptionSpec>} */
const SPECS = {
  shell: POSIX_SHELL,
  source: {},
  python: {
    inline: ['-c'],
    target: ['-m'],
    arg: ['-W', '-X', '--check-hash-based-pycs'],
    stdin: ['-i'],
    flags: ['-b', '-bb', '-B', '-d', '-E', '-I', '-O', '-OO', '-P', '-q', '-s', '-S', '-u', '-v', '-x', '-R', '-3'],
    info: ['-V', '-VV', '--version', '-h', '--help', '-?', '--help-env', '--help-xoptions', '--help-all'],
    numeric: true,
  },
  node: {
    inline: ['-e', '--eval', '-p', '--print'],
    stdin: ['-i', '--interactive'],
    target: ['--run'],
    arg: ['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--env-file',
      '--env-file-if-exists', '--title', '--input-type', '--inspect-port', '--redirect-warnings', '--diagnostic-dir',
      '--openssl-config', '--icu-data-dir', '--watch-path', '--test-name-pattern', '--test-reporter',
      '--test-reporter-destination', '--experimental-config-file'],
    flags: ['-c', '--check'],
    info: ['-v', '--version', '-h', '--help', '--v8-options'],
    unknownLong: 'flag',
  },
  perl: {
    inline: ['-e', '-E'],
    arg: ['-I', '-M', '-m'],
    attachDigits: '0l',
    attachRest: 'CixdDF',
    flags: ['-n', '-p', '-a', '-s', '-w', '-W', '-X', '-T', '-t', '-U', '-S', '-c', '-u'],
    info: ['-v', '-V', '-h', '--version', '--help'],
  },
  ruby: {
    inline: ['-e'],
    arg: ['-r', '-I', '-C', '-E', '--encoding'],
    attachDigits: '0W',
    attachRest: 'FTxK',
    flags: ['-a', '-c', '-d', '-l', '-n', '-p', '-s', '-S', '-w', '-y', '-U'],
    info: ['-v', '--version', '-h', '--help'],
    unknownLong: 'flag',
  },
  php: {
    inline: ['-r', '-B', '-R', '-E'],
    stdin: ['-a'],
    target: ['-f', '--file', '-F'],
    arg: ['-c', '-d', '-z', '-t'],
    flags: ['-H', '-l', '-n', '-q', '-s', '-w', '-e'],
    info: ['-v', '--version', '-h', '--help', '-i', '-m'],
  },
  lua: { inline: ['-e'], arg: ['-l'], stdin: ['-i'], flags: ['-E', '-W'], info: ['-v'] },
  osascript: { inline: ['-e'], arg: ['-l', '-s'] },
  awk: {
    inline: ['-e', '--source'],
    target: ['-f', '--file'],
    arg: ['-v', '-F', '--assign', '--field-separator', '-i', '--include', '-l', '--load'],
    flags: ['--posix', '--traditional', '-P', '-c', '-r', '-S', '--sandbox', '-b', '-C', '-d', '-D', '-g',
      '-L', '-M', '-N', '-n', '-o', '-O', '-p', '-s', '-t'],
    info: ['--version', '-V', '--help', '-h'],
  },
  rscript: { inline: ['-e'], unknownLong: 'flag', info: ['--version', '--help'] },
  tcl: { arg: ['-encoding'], noClusters: true },
  expect: { inline: ['-c'], target: ['-f'], stdin: ['-i'], flags: ['-d', '-D', '-n', '-N', '-v', '-b'] },
  evalflag: { inline: ['-e'], arg: ['-cp', '-classpath'], noClusters: true, info: ['--version', '-version', '-help', '--help'] },
  java: {
    target: ['-jar', '-m', '--module'],
    arg: ['-cp', '-classpath', '--class-path', '-p', '--module-path', '--upgrade-module-path', '--add-modules',
      '--source', '--enable-native-access', '-d'],
    info: ['-version', '--version', '-help', '--help', '-h', '-?'],
    noClusters: true,
    unknownShort: 'flag',
    unknownLong: 'flag',
  },
  wscript: { slashOptions: true },
};

const PS_PARAMS = /** @type {Record<string, string>} */ ({
  command: 'inline', encodedcommand: 'encoded', commandwithargs: 'inline', encodedarguments: 'inline',
  file: 'target', executionpolicy: 'arg', windowstyle: 'arg', workingdirectory: 'arg',
  configurationname: 'arg', inputformat: 'arg', outputformat: 'arg', psconsolefile: 'arg', version: 'arg',
  settingsfile: 'arg', custompipename: 'arg', configurationfile: 'arg', noprofile: 'flag', nologo: 'flag',
  noninteractive: 'flag', noexit: 'flag', sta: 'flag', mta: 'flag', login: 'flag', interactive: 'flag',
  noprofileloadtime: 'flag', help: 'info',
});
const PS_SHORT = /** @type {Record<string, string>} */ ({
  c: 'command', e: 'encodedcommand', ec: 'encodedcommand', enc: 'encodedcommand', cwa: 'commandwithargs',
  ea: 'encodedarguments', f: 'file', ep: 'executionpolicy', ex: 'executionpolicy', w: 'windowstyle',
  wd: 'workingdirectory', config: 'configurationname', if: 'inputformat', of: 'outputformat', o: 'outputformat',
  nop: 'noprofile', nol: 'nologo', noni: 'noninteractive', noe: 'noexit', l: 'login', i: 'interactive',
  h: 'help', '?': 'help', v: 'version', settings: 'settingsfile',
});
const CODE_PARAM_KINDS = new Set(['inline', 'encoded']);

/**
 * Resolve a PowerShell host parameter, including unambiguous prefixes. A
 * prefix of any parameter that runs code resolves to that parameter even
 * when it is ambiguous.
 * @param {string} token
 * @returns {{kind: string|null, attached: string|null}}
 */
function resolvePsParam(token) {
  const body = token.replace(/^(?:--|-|\/)/, '');
  const colon = body.indexOf(':');
  const name = (colon < 0 ? body : body.slice(0, colon)).toLowerCase();
  const attached = colon < 0 ? null : body.slice(colon + 1);
  const canonical = PS_SHORT[name] ?? (PS_PARAMS[name] ? name : null);
  if (canonical) return { kind: PS_PARAMS[canonical], attached };
  const matches = Object.keys(PS_PARAMS).filter((p) => name && p.startsWith(name));
  const code = matches.find((p) => CODE_PARAM_KINDS.has(PS_PARAMS[p]));
  if (code) return { kind: PS_PARAMS[code], attached };
  return { kind: matches.length === 1 ? PS_PARAMS[matches[0]] : null, attached };
}

/**
 * @param {string} text
 * @returns {string}
 */
function decodeEncodedCommand(text) {
  if (!/^[A-Za-z0-9+/=\s]+$/.test(text)) return '';
  return Buffer.from(text, 'base64').toString('utf16le');
}

/**
 * @param {string[]} argv
 * @param {number} index
 * @param {boolean} partial
 * @param {string} name
 * @returns {InterpreterResult}
 */
function analysePowerShell(argv, index, partial, name) {
  let info = false;
  for (let i = index + 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-') return { kind: 'inline', reason: `${name} reads commands from standard input` };
    if (!/^[-/]/.test(a)) {
      if (name === 'pwsh') return { kind: 'target', target: i };
      return { kind: 'inline', reason: `${name} runs its arguments as a command`, code: { text: argv.slice(i).join(' '), shell: 'powershell' } };
    }
    const { kind, attached } = resolvePsParam(a);
    if (kind === 'inline' || kind === 'encoded') {
      const raw = attached ?? argv.slice(i + 1).join(' ');
      const text = kind === 'encoded' ? decodeEncodedCommand(raw) : raw;
      return { kind: 'inline', reason: `${name} ${a} runs inline code`, code: { text, shell: 'powershell' } };
    }
    if (kind === 'target') {
      if (attached !== null) return { kind: 'target', target: i };
      return i + 1 < argv.length ? { kind: 'target', target: i + 1 } : { kind: 'more' };
    }
    if (kind === 'arg') {
      if (attached === null) i += 1;
      if (i >= argv.length) return partial ? { kind: 'more' } : { kind: 'opaque', reason: `${a} is missing its value` };
    } else if (kind === 'info') {
      info = true;
    } else if (kind !== 'flag') {
      return { kind: 'opaque', reason: `unrecognised ${name} parameter ${a}` };
    }
  }
  if (partial) return { kind: 'more' };
  if (info) return { kind: 'info' };
  return { kind: 'inline', reason: `${name} without a command reads from standard input` };
}

/**
 * @param {string[]} argv
 * @param {number} index
 * @param {boolean} partial
 * @returns {InterpreterResult}
 */
function analyseCmd(argv, index, partial) {
  for (let i = index + 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('/')) return { kind: 'opaque', reason: `cmd operand ${a} without /c` };
    for (const sw of a.slice(1).split('/')) {
      const low = sw.toLowerCase();
      if (/^[ckr](?![a-z:])/.test(low)) {
        const text = [sw.slice(1), ...argv.slice(i + 1)].join(' ').trim();
        return { kind: 'inline', reason: `cmd /${low[0]} runs a command string`, code: { text, shell: 'cmd' } };
      }
      if (low === '?') return { kind: 'info' };
      if (low !== '' && !/^(?:q|d|a|u|s|x|y|[efv]:(?:on|off)|t:[0-9a-f]{1,2})$/.test(low)) {
        return { kind: 'opaque', reason: `unrecognised cmd switch /${sw}` };
      }
    }
  }
  return partial ? { kind: 'more' } : { kind: 'inline', reason: 'cmd without /c reads commands from standard input' };
}

/**
 * Analyse the interpreter at argv[index].
 * @param {string[]} argv
 * @param {number} index
 * @param {string} family value from interpreterFamily()
 * @param {{partial?: boolean, name?: string}} [opts]
 * @returns {InterpreterResult}
 */
export function analyseInterpreter(argv, index, family, opts = {}) {
  const partial = Boolean(opts.partial);
  const name = opts.name ?? family;
  if (family === 'cmd') return analyseCmd(argv, index, partial);
  if (family === 'powershell') return analysePowerShell(argv, index, partial, name);
  if (family === 'repl') return { kind: 'inline', reason: `${name} runs code from its input` };
  const spec = SPECS[family];
  if (!spec) return { kind: 'opaque', reason: `no option model for ${name}` };
  const walk = walkOptions(argv, index + 1, spec);
  if (walk.inline) {
    const code = family === 'shell' && walk.codeIndex > index && walk.codeIndex < argv.length && !argv[walk.codeIndex].startsWith('-')
      ? { text: argv[walk.codeIndex], shell: /** @type {const} */ ('posix') }
      : undefined;
    return { kind: 'inline', reason: `${name} ${walk.inline} runs inline code`, code };
  }
  if (walk.opaque) return { kind: 'opaque', reason: `unrecognised ${name} option ${walk.opaque}` };
  if (walk.more) return partial ? { kind: 'more' } : { kind: 'opaque', reason: `${name} option is missing its value` };
  if (walk.target >= 0) return { kind: 'target', target: walk.target };
  if (walk.stdin) return { kind: 'inline', reason: `${name} reads code from standard input` };
  if (walk.index < argv.length) {
    if (argv[walk.index] === '-') return { kind: 'inline', reason: `${name} reads code from standard input` };
    if (family === 'awk') return { kind: 'inline', reason: `${name} runs its program argument` };
    return { kind: 'target', target: walk.index };
  }
  if (partial) return { kind: 'more' };
  if (walk.info) return { kind: 'info' };
  if (family === 'source') return { kind: 'opaque', reason: `${name} without a file` };
  return { kind: 'inline', reason: `${name} without a script reads code from standard input` };
}
