// Programs whose first operand selects what runs (git, npm, cargo, docker,
// ...), package executors that download and run another program (npx, uvx,
// pnpm dlx, ...), and ordinary programs with options that run a command
// (`tar --to-command`, `rsync -e`, `ssh host cmd`, `sed e`, `vim -c`). For
// these, the subcommand or the absence of the dangerous option decides what
// runs, so a rule may only reach them with literal text.

import { walkOptions } from './options.mjs';
import { parseSedArgs, readSedScript } from './sed.mjs';

/**
 * @typedef {import('./options.mjs').OptionSpec & {
 *   strip?: boolean,
 *   positional?: number,
 *   assignments?: boolean,
 *   noInner?: 'self'|'inline',
 *   allInline?: boolean,
 *   dashIsFlag?: boolean,
 * }} LauncherSpec
 */

/** @typedef {(args: string[]) => (string|null)} ArgScanner */

/**
 * @typedef {object} DispatchSpec
 * @property {import('./options.mjs').OptionSpec} global options before the subcommand
 * @property {ArgScanner} [check] inspects the global options
 * @property {string[]} [inlineSubs] subcommands that run inline code
 * @property {string[]} [opaqueSubs] subcommands whose arguments are not modelled
 * @property {Record<string, LauncherSpec>} [executors] subcommands that run another program
 * @property {Record<string, string>} [interpreterSubs] subcommands that are an interpreter
 * @property {Record<string, import('./options.mjs').OptionSpec>} [targetSubs] subcommands whose first operand is the code that runs
 * @property {Record<string, ArgScanner>} [danger] per-subcommand scanners for options that run a command
 * @property {ArgScanner} [dangerAll] scanner applied to every subcommand
 * @property {boolean} [skipPlus] `+toolchain` tokens before the subcommand are skipped
 * @property {boolean} [fallback] any other subcommand may name a script, a package binary
 *   or a system command, so it is followed as the program that runs
 * @property {string[]} [plainSubs] built-in subcommands excluded from the fallback
 */

/**
 * First of the wanted short options in an argument, alone or in a cluster
 * (`-qx`). A letter that takes a value ends the cluster.
 * @param {string} arg
 * @param {string} wanted
 * @param {string} [valueLetters]
 * @returns {string|null}
 */
function shortOption(arg, wanted, valueLetters = '') {
  if (!/^-[A-Za-z0-9]/.test(arg)) return null;
  for (const c of arg.slice(1)) {
    if (wanted.includes(c)) return c;
    if (!/[A-Za-z0-9]/.test(c) || valueLetters.includes(c)) return null;
  }
  return null;
}

/**
 * The long option an argument names in full, with a value or abbreviated.
 * @param {string} arg
 * @param {string[]} names
 * @param {string[]} [distinct] options of their own that abbreviate a name
 * @returns {string|null}
 */
function longOption(arg, names, distinct = []) {
  const given = arg.split('=')[0];
  if (given.length < 3 || distinct.includes(given)) return null;
  return names.find((n) => n.startsWith(given)) ?? null;
}

/**
 * @typedef {object} ScannerOptions
 * @property {string} [valueLetters] short options that take a value, which ends a cluster
 * @property {boolean} [exact] the program accepts neither clusters nor abbreviated long options
 * @property {string[]} [distinct] options of their own that abbreviate a named one
 */

/**
 * Scanner that reports any of the named options (`-x`, `-xVALUE`, `-qx`,
 * `--opt`, `--opt=v`, `--op`).
 * @param {string[]} names
 * @param {ScannerOptions} [opts]
 * @returns {ArgScanner}
 */
function optionScanner(names, { valueLetters = '', exact = false, distinct = [] } = {}) {
  const letters = names.filter((n) => n.length === 2).map((n) => n[1]).join('');
  const long = names.filter((n) => n.length > 2);
  return (args) => {
    for (const a of args) {
      const letter = exact ? shortOption(a.slice(0, 2), letters) : shortOption(a, letters, valueLetters);
      const name = exact ? long.find((n) => a === n || a.startsWith(`${n}=`)) : longOption(a, long, distinct);
      if (letter || name) return `${name ?? `-${letter}`} runs a command`;
    }
    return null;
  };
}

const BENIGN_GIT_CONFIG_RE = /^(?:user\.(?:name|email|signingkey)|color\.[\w.-]+|core\.(?:autocrlf|quotepath|longpaths|safecrlf|filemode|ignorecase|eol|whitespace)|init\.defaultbranch|advice\.[\w-]+|(?:commit|tag)\.gpgsign|pull\.(?:rebase|ff)|push\.(?:default|autosetupremote)|log\.[\w-]+|merge\.conflictstyle|i18n\.[\w-]+|status\.[\w-]+|column\.[\w-]+|maintenance\.auto|gc\.auto|fetch\.prune|diff\.(?:renames|algorithm|colormoved|mnemonicprefix|noprefix)|safe\.directory)$/i;

/** @type {ArgScanner} */
function gitGlobalCheck(args) {
  for (let k = 0; k < args.length; k += 1) {
    const a = args[k];
    if (a.startsWith('--exec-path=')) return 'git --exec-path selects the programs git runs';
    /** @type {string | null} */
    let kv = null;
    if (a === '-c' || a === '--config-env') kv = args[k + 1] ?? '';
    else if (a.startsWith('-c') && a.length > 2) kv = a.slice(2);
    else if (a.startsWith('--config-env=')) kv = a.slice('--config-env='.length);
    if (kv === null) continue;
    const key = kv.split('=')[0];
    if (!BENIGN_GIT_CONFIG_RE.test(key)) return `git -c ${key} can make git run a program`;
  }
  return null;
}

/** @type {ArgScanner} */
function gitConfigScanner(args) {
  const risky = /^(?:alias\.|core\.(?:sshcommand|pager|editor|fsmonitor|hookspath|askpass)|.*\.(?:helper|command|cmd|program|textconv|driver)$|filter\.|diff\.external|sequence\.editor|include)/i;
  return args.some((a) => a.startsWith('!') || risky.test(a)) ? 'git config sets a value that runs a program' : null;
}

/** @type {Record<string, ArgScanner>} */
const GIT_DANGER = {
  rebase: optionScanner(['-x', '--exec'], { valueLetters: 'CSXs' }),
  difftool: optionScanner(['-x', '--extcmd'], { valueLetters: 'BCDGMOSUXlt' }),
  grep: optionScanner(['-O', '--open-files-in-pager'], { valueLetters: 'ABCefm' }),
  clone: optionScanner(['-u', '--upload-pack', '-c', '--config', '--template'], { valueLetters: 'bjo' }),
  fetch: optionScanner(['--upload-pack']),
  pull: optionScanner(['--upload-pack']),
  'ls-remote': optionScanner(['--upload-pack']),
  push: optionScanner(['--receive-pack', '--exec']),
  archive: optionScanner(['--exec', '--remote']),
  'send-email': optionScanner(['--smtp-server', '--sendmail-cmd', '--to-cmd', '--cc-cmd', '--header-cmd'], { distinct: ['--to', '--cc'] }),
  submodule: (args) => (args.includes('foreach') ? 'git submodule foreach runs a shell command' : null),
  bisect: (args) => (args.includes('run') ? 'git bisect run runs a command' : null),
  'filter-branch': (args) => (args.some((a) => /^--(?:setup|[\w-]+-filter)$/.test(a) && a !== '--subdirectory-filter') ? 'git filter-branch runs shell filters' : null),
  config: gitConfigScanner,
};

const NPM_EXEC = {
  arg: ['-p', '--package', '-w', '--workspace'],
  inline: ['-c', '--call'],
  flags: ['-y', '--yes', '--no', '--workspaces', '--include-workspace-root', '-q', '--quiet', '--silent', '-s'],
};
const NPX = { ...NPM_EXEC, flags: [...NPM_EXEC.flags, '--no-install', '--ignore-existing', '--prefer-offline', '--prefer-online'] };
const PNPM_EXEC = { inline: ['-c', '--shell-mode'], arg: ['--filter', '-F', '-C', '--dir'], flags: ['-r', '--recursive', '--parallel', '--no-bail', '--silent', '-s'] };
const PNPM_DLX = { inline: ['-c', '--shell-mode'], arg: ['--package', '--allow-build'], flags: ['--silent', '-s'] };
const BUNX = { arg: ['-p', '--package'], flags: ['--bun', '--no-install', '--silent', '--verbose'] };
// `bun run <name>` falls back from package scripts, files and package binaries
// to system commands, so the name is followed as a program.
const BUN_RUN = { arg: ['--cwd', '--env-file', '--filter', '-F', '--elide-lines', '--preload', '-r'], flags: ['--bun', '--watch', '--hot', '--silent', '--if-present', '--smol', '--no-install'] };
const PNPM_RUN = { arg: ['--filter', '-F', '-C', '--dir', '--reporter'], flags: ['-r', '--recursive', '--parallel', '--no-bail', '--if-present', '--silent', '-s', '--stream', '--aggregate-output'] };
const UV_COMMON_ARG = ['--with', '--with-editable', '--with-requirements', '--python', '-p', '--from', '--index',
  '--default-index', '--directory', '--project', '--package', '--extra', '--group', '--env-file'];
const UV_COMMON_FLAGS = ['--isolated', '--offline', '-q', '--quiet', '-v', '--verbose', '-n', '--no-cache', '--no-config',
  '--no-project', '--frozen', '--locked', '--no-sync', '--all-extras', '--no-dev', '--active', '--no-env-file', '--exact'];
const UVX = { arg: UV_COMMON_ARG, flags: UV_COMMON_FLAGS };
const UV_RUN = { arg: UV_COMMON_ARG, flags: UV_COMMON_FLAGS, target: ['-m', '--module'] };
const RUNNER = { flags: ['-q', '--quiet', '-v', '--verbose', '-n', '--no-interaction'] };
const PIPX_RUN = { arg: ['--spec', '--python', '--index-url', '--pip-args'], flags: ['--no-cache', '--system-site-packages', '-q', '--quiet', '-v', '--verbose'] };
const CREATE_OPTS = { arg: ['-w', '--workspace', '--scope'], flags: ['-y', '--yes', '-f', '--force'], unknownLong: /** @type {const} */ ('flag') };
const DENO_RUN = {
  flags: ['-A', '--allow-all', '-q', '--quiet', '--no-check', '--check', '--reload', '-r', '--watch', '--no-prompt',
    '--cached-only', '--no-lock', '--frozen', '--no-config', '--no-npm', '--no-remote', '-P'],
  arg: ['-c', '--config', '--import-map', '--lock', '--cert', '--location', '--seed', '--v8-flags', '--env-file', '--ext',
    '--inspect', '--inspect-brk', '--inspect-wait', '-o', '--output', '--target', '--include'],
  prefixFlags: ['--allow-', '--deny-', '--unstable-', '--no-'],
};
const GO_BUILD = {
  arg: ['-tags', '-C', '-ldflags', '-gcflags', '-o', '-p', '-mod', '-modfile', '-overlay', '-pgo', '-asmflags',
    '-buildmode', '-compiler', '-gccgoflags', '-installsuffix', '-pkgdir', '-exec', '-toolexec'],
  flags: ['-race', '-v', '-x', '-n', '-a', '-work', '-trimpath', '-cover', '-msan', '-asan', '-buildvcs', '-linkshared'],
  noClusters: true,
};
const INFO = ['-v', '-V', '--version', '-h', '--help'];
const PY_PROJECT = { flags: ['-q', '--quiet', '-v', '--verbose', '-n', '--no-interaction', '--no-ansi'], arg: ['-C', '--directory', '-P', '--project'], info: INFO };
const cargoConfig = optionScanner(['--config'], { exact: true });

/** @type {Record<string, DispatchSpec>} */
export const DISPATCH = {
  git: {
    global: {
      arg: ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--list-cmds', '--attr-source'],
      flags: ['-p', '-P', '--paginate', '--no-pager', '--bare', '--no-replace-objects', '--literal-pathspecs', '--glob-pathspecs',
        '--noglob-pathspecs', '--icase-pathspecs', '--no-optional-locks', '--no-advice', '--exec-path'],
      info: ['--version', '-v', '--help', '-h', '--html-path', '--man-path', '--info-path'],
    },
    check: gitGlobalCheck,
    danger: GIT_DANGER,
  },
  npm: {
    global: {
      arg: ['--prefix', '-C', '--workspace', '-w', '--registry', '--userconfig', '--cache', '--loglevel'],
      flags: ['-g', '--global', '--workspaces', '-ws', '--silent', '-s', '-q', '--quiet', '-d', '--verbose', '--json',
        '-y', '--yes', '--offline', '--prefer-offline', '--ignore-scripts', '--if-present'],
      info: INFO,
    },
    executors: { exec: NPM_EXEC, x: NPM_EXEC },
    inlineSubs: ['explore'],
    targetSubs: { init: CREATE_OPTS, create: CREATE_OPTS },
  },
  pnpm: {
    global: { arg: ['-C', '--dir', '--filter', '-F'], flags: ['-r', '--recursive', '-w', '--workspace-root', '-s', '--silent'], info: INFO },
    executors: { exec: PNPM_EXEC, dlx: PNPM_DLX, run: PNPM_RUN },
    targetSubs: { create: CREATE_OPTS },
    fallback: true,
    plainSubs: ['env'],
  },
  yarn: {
    global: { arg: ['--cwd'], flags: ['-s', '--silent'], info: INFO },
    executors: { dlx: { arg: ['-p', '--package'], flags: ['-q', '--quiet'] }, exec: {}, run: {} },
    interpreterSubs: { node: 'node' },
    targetSubs: { create: CREATE_OPTS },
    fallback: true,
  },
  bun: {
    global: {
      inline: ['-e', '--eval', '-p', '--print'],
      arg: ['--cwd', '--env-file', '--config', '-c', '--preload', '-r', '--tsconfig-override'],
      flags: ['--bun', '--watch', '--hot', '--smol', '--silent', '--no-install', '-i', '--no-env-file'],
      info: [...INFO, '--revision'],
    },
    executors: { x: BUNX, run: BUN_RUN },
    inlineSubs: ['repl', 'exec'],
    fallback: true,
  },
  deno: {
    global: { info: INFO, flags: ['-q', '--quiet', '--unstable'], prefixFlags: ['--unstable-'] },
    inlineSubs: ['eval', 'repl'],
    opaqueSubs: ['x', 'dx'],
    targetSubs: { run: DENO_RUN, serve: DENO_RUN, compile: DENO_RUN },
  },
  uv: {
    global: { arg: ['--directory', '--project', '--cache-dir', '--config-file', '--color'], flags: ['-q', '--quiet', '-v', '--verbose', '--offline', '--no-cache', '-n', '--native-tls', '--no-progress', '--no-config', '--preview'], info: INFO },
    executors: { run: UV_RUN },
    opaqueSubs: ['tool'],
  },
  cargo: {
    global: { arg: ['--config', '-Z', '-C', '--color', '--manifest-path'], flags: ['-v', '-vv', '-q', '--verbose', '--quiet', '--offline', '--frozen', '--locked'], info: ['-V', '--version', '-h', '--help', '--list'] },
    check: cargoConfig,
    dangerAll: cargoConfig,
    skipPlus: true,
  },
  go: {
    global: { info: ['-h', '--help'] },
    dangerAll: optionScanner(['-exec', '-toolexec', '--exec', '--toolexec'], { exact: true }),
    targetSubs: { run: GO_BUILD },
  },
  poetry: { global: PY_PROJECT, executors: { run: RUNNER } },
  pipenv: { global: PY_PROJECT, executors: { run: RUNNER } },
  pdm: { global: PY_PROJECT, executors: { run: RUNNER } },
  hatch: { global: PY_PROJECT, executors: { run: RUNNER } },
  rye: { global: PY_PROJECT, executors: { run: RUNNER } },
  bundle: { global: { info: INFO }, executors: { exec: RUNNER } },
  pipx: { global: { info: INFO }, executors: { run: PIPX_RUN } },
  docker: { global: { info: INFO } },
  podman: { global: { info: INFO } },
  kubectl: { global: { info: INFO } },
  gh: { global: { info: INFO } },
  dotnet: { global: { info: ['--version', '--info', '-h', '--help'] } },
};

/** Package executors invoked as their own program. @type {Record<string, LauncherSpec>} */
export const EXECUTORS = { npx: NPX, pnpx: PNPM_DLX, bunx: BUNX, uvx: UVX };

const SSH_SPEC = {
  arg: ['-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w', '-B'],
  flags: ['-4', '-6', '-A', '-a', '-C', '-f', '-G', '-g', '-K', '-k', '-M', '-N', '-n', '-q', '-s', '-T', '-t', '-V', '-v', '-X', '-x', '-Y', '-y'],
};

/**
 * Client options for `-o` that neither run a program, load a library nor read
 * another configuration file.
 */
const BENIGN_SSH_OPTION_RE = /^(?:addkeystoagent|addressfamily|batchmode|bind(?:address|interface)|canonical(?:domains|ize\w+)|casignaturealgorithms|certificatefile|channeltimeout|checkhostip|ciphers|clearallforwardings|compression|connectionattempts|connecttimeout|control(?:master|path|persist)|dynamicforward|enableescapecommandline|escapechar|exitonforwardfailure|fingerprinthash|forkafterauthentication|forward(?:agent|x11\w*)|gatewayports|globalknownhostsfile|gssapi\w+|hashknownhosts|host(?:basedauthentication|basedacceptedalgorithms|keyalgorithms|keyalias|name)|identit(?:iesonly|yagent|yfile)|ipqos|kbdinteractive\w+|kexalgorithms|localforward|loglevel|logverbose|macs|nohostauthenticationforlocalhost|numberofpasswordprompts|obscurekeystroketiming|passwordauthentication|permitremoteopen|port|preferredauthentications|proxyjump|proxyusefdpass|pubkey\w+|rekeylimit|remoteforward|requesttty|requiredrsasize|revokedhostkeys|sendenv|serveralive\w+|sessiontype|setenv|stdinnull|streamlocalbind\w+|stricthostkeychecking|syslogfacility|tcpkeepalive|tunnel(?:device)?|updatehostkeys|user|userknownhostsfile|verifyhostkeydns|visualhostkey)$/i;

/**
 * @param {string} name
 * @param {string} risky short options that name a program, a library, a
 *   configuration file or a file of commands
 * @param {boolean} remoteCommand operands after the host are a remote command
 * @returns {ArgScanner}
 */
function sshLike(name, risky, remoteCommand) {
  return (args) => {
    for (let k = 0; k < args.length; k += 1) {
      const a = args[k];
      const letter = shortOption(a, `o${risky}`, 'BDEILOPQRWXbceijlmpsw');
      if (!letter) continue;
      if (letter !== 'o') return `${name} -${letter} can name a program to run`;
      const value = a.slice(a.indexOf('o') + 1) || (args[k + 1] ?? '');
      const key = value.trim().split(/[\s=]/)[0];
      if (!BENIGN_SSH_OPTION_RE.test(key)) return `${name} -o ${key} can run a program`;
    }
    if (!remoteCommand) return null;
    const walk = walkOptions([name, ...args], 1, SSH_SPEC);
    if (walk.opaque) return `unrecognised ${name} option ${walk.opaque}`;
    return walk.index + 1 < args.length + 1 ? `${name} runs the arguments after the host as a remote command` : null;
  };
}

/** @type {ArgScanner} */
function tarScanner(args) {
  const long = ['--to-command', '--checkpoint-action', '--use-compress-program', '--rsh-command', '--info-script', '--new-volume-script', '--rmt-command'];
  for (const [k, a] of args.entries()) {
    if (a.startsWith('--')) {
      const name = longOption(a, long, ['--checkpoint']);
      if (name) return `tar ${name} runs a command`;
    } else if ((a.startsWith('-') || k === 0) && /^-?[A-Za-z]+/.test(a) && /[IF]/.test(a)) {
      return 'tar -I/-F runs a command';
    }
  }
  return null;
}

const SED_EXEC_RE = /(?:^|[;{}\n\s\d$/!])e(?:\s|;|}|$)|s(.)(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[gpIiMm0-9]*e/;

/** @type {ArgScanner} */
function sedScanner(args) {
  const { scripts, scriptFiles } = parseSedArgs(args);
  if (scriptFiles.length) return 'sed -f runs a script file';
  return scripts.some((s) => SED_EXEC_RE.test(s)) || readSedScript(scripts.join('\n')).runs ? 'sed script runs a command' : null;
}

const fdScanner = optionScanner(['-x', '--exec', '-X', '--exec-batch'], { valueLetters: 'CESTcdejot' });

const GDB_RUNS = ['command', 'eval-command', 'init-command', 'init-eval-command', 'ex', 'ix', 'iex', 'python', 'data-directory', 'batch', 'batch-silent'];

/**
 * gdb takes every option with one or two dashes, abbreviated, and has no
 * clusters.
 * @type {ArgScanner}
 */
function gdbScanner(args) {
  for (const a of args) {
    const given = /^--?([^=]+)/.exec(a)?.[1] ?? '';
    if (/^[xPD]$/.test(given) || (given.length > 1 && GDB_RUNS.some((n) => n.startsWith(given)))) return `gdb -${given} runs commands`;
  }
  return null;
}

/** Dot-commands of sqlite3 that only show something or set how it is shown. */
const SQLITE_DISPLAY_RE = /^\.(?:bail|changes|databases|dbinfo|dump|echo|eqp|exit|explain|fullschema|headers?|help|index(?:es)?|indices|limit|mode|nullvalue|print|prompt|quit|schema|separator|show|stats|tables?|timeout|timer|version|width)(?:\s|$)/;
/** Dot-commands that name a file, or a program after a `|`. */
const SQLITE_FILE_RE = /^\.(?:backup|clone|import|once|open|output|restore|save)(?:\s[^|\\]*)?$/;

/** @type {ArgScanner} */
function sqliteScanner(args) {
  // The first operand is the database or an option's value, never a command.
  const database = args.findIndex((a) => !a.startsWith('-'));
  for (const [k, a] of args.entries()) {
    if (/^--?(?:init|cmd)$/.test(a)) return `sqlite3 ${a} runs commands`;
    const command = a.trimStart();
    if (k !== database && command.startsWith('.') && !SQLITE_DISPLAY_RE.test(command) && !SQLITE_FILE_RE.test(command)) {
      return `sqlite3 ${command.split(/\s/)[0]} can run a program`;
    }
    if (/load_extension|\bedit\b["'`\]]?\s*(?:\(|\/\*|--)/i.test(a)) return 'a function of the sqlite3 shell loads or runs a program';
  }
  return null;
}

/** Plain programs with options that run a command. @type {Record<string, ArgScanner>} */
export const DANGEROUS_ARGS = {
  tar: tarScanner,
  bsdtar: tarScanner,
  rsync: (args) => (args.some((a) => /^-[A-Za-z]*e/.test(a) && !a.startsWith('--')) ? 'rsync -e runs a remote shell' : optionScanner(['--rsh', '--rsync-path'])(args)),
  ssh: sshLike('ssh', 'FSI', true),
  scp: sshLike('scp', 'FSD', false),
  sftp: sshLike('sftp', 'FSDb', false),
  zip: (args) => (args.some((a) => /^-[A-Za-z]*TT/.test(a)) ? 'zip -TT runs a command' : optionScanner(['--unzip-command'])(args)),
  sed: sedScanner,
  gsed: sedScanner,
  vim: vimScanner,
  vi: vimScanner,
  nvim: vimScanner,
  view: vimScanner,
  vimdiff: vimScanner,
  ex: vimScanner,
  gvim: vimScanner,
  gdb: gdbScanner,
  rg: optionScanner(['--pre', '--hostname-bin'], { exact: true }),
  sort: optionScanner(['--compress-program']),
  split: optionScanner(['--filter']),
  fd: fdScanner,
  fdfind: fdScanner,
  make: (args) => (args.some((a) => /^--ev/.test(a) || /^-[A-Za-z]*E/.test(a) || /^(?:SHELL|\.SHELLFLAGS|MAKESHELL|MAKEFLAGS)=/.test(a)) ? 'make --eval or SHELL= runs a command' : null),
  sqlite3: sqliteScanner,
};

/** @type {ArgScanner} */
function vimScanner(args) {
  const risky = new Set(['--cmd', '--remote-send', '--remote-expr']);
  return args.some((a) => a.startsWith('+') || risky.has(a) || shortOption(a, 'cSsuUx', 'TWiotw')) ? 'vim command option runs editor commands' : null;
}

/**
 * Launchers that run another program but whose options are not modelled. A
 * command that goes through one of them is never allowed.
 */
export const OPAQUE_LAUNCHERS = new Set([
  'runuser', 'unshare', 'nsenter', 'setpriv', 'systemd-run', 'firejail', 'bwrap', 'proot', 'torsocks', 'proxychains',
  'proxychains4', 'tsocks', 'faketime', 'caffeinate', 'catchsegv', 'valgrind', 'ltrace', 'strace', 'nocache', 'cgexec',
  'numactl', 'dbus-run-session', 'xvfb-run', 'entr', 'nodemon', 'concurrently', 'cross-env', 'cross-env-shell', 'dotenv',
  'env-cmd', 'direnv', 'devbox', 'mise', 'asdf', 'nix', 'nix-shell', 'conda', 'mamba', 'micromamba', 'rbenv', 'pyenv',
  'opam', 'stack', 'cabal', 'pkexec', 'gosu', 'su-exec', 'setuidgid', 'chpst', 'tini', 'dumb-init', 'rlwrap', 'winpty',
  'unbuffer', 'chrt', 'prlimit', 'start', 'start-process', 'invoke-command', 'invoke-item', 'new-alias', 'set-alias',
  'invoke-wmimethod', 'invoke-cimmethod', 'schtasks', 'at', 'launchctl', 'open', 'xdg-open', 'gio', 'rundll32',
  'regsvr32', 'msiexec', 'wmic', 'forfiles', 'runas', 'psexec', 'start-job', 'foreach-object', 'where-object',
]);
