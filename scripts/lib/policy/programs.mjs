// Program-name normalisation shared by the wrapper analysis, rule matching and
// AGY compilation: base names without directories or Windows executable
// suffixes, interpreter families across version-suffixed names, and the
// PowerShell aliases Claude Code canonicalises before matching.

const EXEC_SUFFIX_RE = /\.(?:exe|com|cmd|bat)$/i;

/** @type {Array<[RegExp, string]>} */
const FAMILY_RULES = [
  [/^(?:r?bash|sh|dash|zsh|ksh(?:93)?|mksh|pdksh|oksh|ash|yash|posh|csh|tcsh|fish|nu|elvish|xonsh|rc)(?:[\d.-]*)$/, 'shell'],
  [/^(?:powershell|powershell_ise|pwsh)(?:[\d.-]*)$/, 'powershell'],
  [/^cmd$/, 'cmd'],
  [/^(?:python|pythonw|pypy|py)(?:[\d.]*)(?:w|-dbg)?$/, 'python'],
  [/^(?:(?:node|nodejs)(?:[\d.]*)|tsx|ts-node(?:-esm)?)$/, 'node'],
  [/^perl(?:[\d.]*)$/, 'perl'],
  [/^(?:ruby|jruby|truffleruby)(?:[\d.]*)$/, 'ruby'],
  [/^php(?:[\d.]*)(?:-cli)?$/, 'php'],
  [/^(?:lua|luajit)(?:[\d.]*)$/, 'lua'],
  [/^(?:awk|gawk|mawk|nawk)$/, 'awk'],
  [/^(?:tclsh|wish)(?:[\d.]*)$/, 'tcl'],
  [/^rscript$/, 'rscript'],
  [/^osascript$/, 'osascript'],
  [/^expect$/, 'expect'],
  [/^(?:groovy|scala|kotlin)$/, 'evalflag'],
  [/^java$/, 'java'],
  [/^(?:wscript|cscript)$/, 'wscript'],
  [/^(?:mshta|jshell|irb|ghci|ipython\d*|julia|sqlplus|osql|isql)$/, 'repl'],
  [/^(?:source|\.)$/, 'source'],
];

const PS_ALIASES = Object.freeze(/** @type {Record<string, string>} */ ({
  '%': 'foreach-object', '?': 'where-object', ac: 'add-content', cat: 'get-content', cd: 'set-location',
  chdir: 'set-location', clc: 'clear-content', clear: 'clear-host', cls: 'clear-host', copy: 'copy-item',
  cp: 'copy-item', cpi: 'copy-item', curl: 'invoke-webrequest', del: 'remove-item', dir: 'get-childitem',
  echo: 'write-output', erase: 'remove-item', foreach: 'foreach-object', gc: 'get-content', gci: 'get-childitem',
  gcm: 'get-command', gi: 'get-item', gl: 'get-location', gm: 'get-member', gp: 'get-itemproperty',
  gps: 'get-process', icm: 'invoke-command', iex: 'invoke-expression', ii: 'invoke-item', irm: 'invoke-restmethod',
  iwr: 'invoke-webrequest', kill: 'stop-process', ls: 'get-childitem', man: 'help', md: 'mkdir', mi: 'move-item',
  move: 'move-item', mv: 'move-item', nal: 'new-alias', ni: 'new-item', popd: 'pop-location', ps: 'get-process',
  pushd: 'push-location', pwd: 'get-location', rd: 'remove-item', ren: 'rename-item', ri: 'remove-item',
  rm: 'remove-item', rmdir: 'remove-item', rni: 'rename-item', sajb: 'start-job', sal: 'set-alias',
  saps: 'start-process', sc: 'set-content', select: 'select-object', set: 'set-variable', si: 'set-item',
  sl: 'set-location', sleep: 'start-sleep', sls: 'select-string', sp: 'set-itemproperty', spps: 'stop-process',
  start: 'start-process', type: 'get-content', wget: 'invoke-webrequest', where: 'where-object', write: 'write-output',
}));

/**
 * Environment variables that a leading assignment may set without changing
 * which code a command runs.
 */
export const SAFE_ENV_VARS = Object.freeze(new Set([
  'CI', 'COLORTERM', 'DEBUG', 'FORCE_COLOR', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_COLLATE', 'LC_CTYPE',
  'LC_MESSAGES', 'LC_NUMERIC', 'LC_TIME', 'NODE_ENV', 'NO_COLOR', 'PYTHONDONTWRITEBYTECODE',
  'PYTHONUNBUFFERED', 'RUST_BACKTRACE', 'RUST_LOG', 'TERM', 'TZ',
]));

/**
 * Lowercased base name of a program token, without directories or a Windows
 * executable suffix.
 * @param {string} token
 * @returns {string}
 */
export function programBaseName(token) {
  const base = String(token ?? '').replace(/^.*[\\/]/, '');
  return (base || String(token ?? '')).replace(EXEC_SUFFIX_RE, '').toLowerCase();
}

/**
 * Canonical program name used for wrapper and interpreter lookups. PowerShell
 * aliases resolve to their cmdlet names.
 * @param {string} token
 * @param {import('./words.mjs').ShellKind} [shell]
 * @returns {string}
 */
export function canonicalProgram(token, shell = 'posix') {
  const base = programBaseName(token);
  if (shell === 'powershell' && !/[\\/]/.test(String(token))) return PS_ALIASES[base] ?? base;
  return base;
}

/** GNU programs under the names Homebrew installs them by, next to the system's own. */
const GNU_PREFIXED = new Map(['cat', 'chroot', 'env', 'find', 'head', 'make', 'nice', 'nohup', 'sed', 'sort', 'split', 'stdbuf', 'tail',
  'tar', 'tee', 'time', 'timeout', 'xargs'].map((name) => [`g${name}`, name]));

/**
 * The name a program is modelled by: its canonical name, with `gfind` as
 * `find`. Rules are not matched by it, so one for `find` says nothing about
 * `gfind`.
 * @param {string} token
 * @param {import('./words.mjs').ShellKind} [shell]
 * @returns {string}
 */
export function modelledProgram(token, shell = 'posix') {
  const name = canonicalProgram(token, shell);
  return GNU_PREFIXED.get(name) ?? name;
}

/**
 * Interpreter family of a canonical program name, or null.
 * @param {string} name
 * @returns {string|null}
 */
export function interpreterFamily(name) {
  for (const [re, family] of FAMILY_RULES) {
    if (re.test(name)) return family;
  }
  return null;
}

/**
 * Compare a rule token with a command token the way the shell resolves
 * names: exact on POSIX shells, case-insensitive with PowerShell aliases
 * resolved for the program position on Windows shells.
 * @param {string} ruleToken
 * @param {string} commandToken
 * @param {import('./words.mjs').ShellKind} shell
 * @param {boolean} programPosition
 * @returns {boolean}
 */
export function sameToken(ruleToken, commandToken, shell, programPosition) {
  if (shell === 'posix') return ruleToken === commandToken;
  if (programPosition && shell === 'powershell') {
    return canonicalProgram(ruleToken, shell) === canonicalProgram(commandToken, shell)
      && /[\\/]/.test(ruleToken) === /[\\/]/.test(commandToken)
      && (/[\\/]/.test(ruleToken) ? ruleToken.toLowerCase() === commandToken.toLowerCase() : true);
  }
  return ruleToken.toLowerCase() === commandToken.toLowerCase();
}

/**
 * Text used to match a command's argv against a rule pattern: tokens joined
 * by U+0001 (which the tokenizers never produce), with the program canonical
 * and lowercased on Windows shells.
 * @param {string[]} argv
 * @param {import('./words.mjs').ShellKind} shell
 * @returns {string}
 */
export function argvMatchText(argv, shell) {
  if (shell === 'posix') return argv.join('\u0001');
  const [first = '', ...rest] = argv;
  const program = shell === 'powershell' && !/[\\/]/.test(first) ? canonicalProgram(first, shell) : first;
  return [program, ...rest].join('\u0001').toLowerCase();
}
