// Programs whose first operand selects what runs (git, npm, cargo, docker,
// ...), package executors that download and run another program (npx, uvx,
// pnpm dlx, ...), and ordinary programs with options that run a command
// (`tar --to-command`, `rsync -e`, `ssh host cmd`, `sed e`, `vim -c`). For
// these, the subcommand or the absence of the dangerous option decides what
// runs, so a rule may only reach them with literal text.

import { walkOptions } from './options.mjs';
import { GIT_SAFE_OPTIONS, GO_SAFE_OPTIONS, SAFE_OPTIONS, safeOptionsOnly } from './safe-options.mjs';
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

/** Keys that name a repository or a branch, not a program. */
const REPOSITORY_CONFIG_RE = /^(?:branch\..+\.(?:remote|merge|rebase|description)|remote\..+\.(?:url|pushurl|fetch|push|prune|tagopt)|rerere\.\w+|rebase\.auto\w+|core\.(?:sparsecheckout|symlinks|bare))$/i;

/** @type {ArgScanner} */
function gitConfigScanner(args) {
  const risky = /^(?:alias\.|core\.(?:sshcommand|pager|editor|fsmonitor|hookspath|askpass)|.*\.(?:helper|command|cmd|program|textconv|driver)$|filter\.|diff\.external|sequence\.editor|include)/i;
  if (args.some((a) => a.startsWith('!') || risky.test(a))) return 'git config sets a value that runs a program';
  if (args.some((a) => /^(?:--(?:get|list|name-only|show-)[\w-]*|-l)$/.test(a)) || args[0] === 'get' || args[0] === 'list') return null;
  const operands = args.filter((a) => !a.startsWith('-') && a !== 'set');
  // One operand reads a key; with a value it is written.
  if (operands.length < 2 || BENIGN_GIT_CONFIG_RE.test(operands[0]) || REPOSITORY_CONFIG_RE.test(operands[0])) return null;
  return `git config ${operands[0]} is not known to run nothing`;
}

/** @type {Record<string, ArgScanner>} */
const GIT_DANGER = {
  ...Object.fromEntries(Object.entries(GIT_SAFE_OPTIONS).map(([sub, spec]) => [sub, safeOptionsOnly(spec)])),
  submodule: (args) => (args.includes('foreach') ? 'git submodule foreach runs a shell command' : null),
  bisect: (args) => (args.includes('run') ? 'git bisect run runs a command' : null),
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
/** @type {ArgScanner} */
const cargoConfig = (args) => (args.some((a) => /^--config(?:=|$)/.test(a)) ? '--config can name a program' : null);

/**
 * The words of a -ldflags value, split as go does: at blanks, with a word that
 * starts with a quote reaching to the next one; null for an open quote.
 * @param {string} value
 * @returns {string[]|null}
 */
function ldflagWords(value) {
  /** @type {string[]} */
  const words = [];
  let k = 0;
  while (k < value.length) {
    if (/\s/.test(value[k])) {
      k += 1;
      continue;
    }
    const quote = value[k] === "'" || value[k] === '"' ? value[k] : '';
    const from = quote ? k + 1 : k;
    let end = from;
    while (end < value.length && (quote ? value[end] !== quote : !/\s/.test(value[end]))) end += 1;
    if (quote && end === value.length) return null;
    words.push(value.slice(from, end));
    k = quote ? end + 1 : end;
  }
  return words;
}

/**
 * Whether a -ldflags value holds only linker flags that run nothing, such as
 * `-s -w -X main.version=1`. A package pattern may come first: `all=-s`.
 * @param {string} value
 * @returns {boolean}
 */
function safeLdflags(value) {
  const flags = value.trim();
  const words = ldflagWords(flags.startsWith('-') ? flags : flags.slice(flags.indexOf('=') + 1));
  if (!words) return false;
  for (let k = 0; k < words.length; k += 1) {
    if (words[k] === '-X' || words[k] === '-H') k += 1;
    else if (!/^-(?:[sw]$|[XH]=|buildid=)/.test(words[k])) return false;
  }
  return true;
}

/**
 * @param {boolean} first options end at the first operand, the program `go run` runs
 * @returns {ArgScanner}
 */
function goScanner(first) {
  const options = safeOptionsOnly({ ...GO_SAFE_OPTIONS, first });
  return (args) => {
    /** @type {string[]} */
    const others = [];
    for (let k = 0; k < args.length; k += 1) {
      const m = /^--?ldflags(?:=([^]*))?$/.exec(args[k]);
      if (!m) others.push(args[k]);
      else if (!safeLdflags(m[1] ?? args[k += 1] ?? '')) return '-ldflags can name the linker to run';
    }
    return options(others);
  };
}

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
    danger: { run: goScanner(true) },
    dangerAll: goScanner(false),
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
 * An `e` command right after a separator, or an `e` among the last flags of
 * `s`, found without splitting the script into commands.
 */
const SED_EXEC_RE = /(?:^|[;{}\n])[ \t\d$,+~!]*e(?=[\s;}]|$)|[/|,#][gpIiMm0-9]*e[gpIiMm0-9]*[ \t]*(?=[;}\n]|$)/;

/** @type {ArgScanner} */
function sedScanner(args) {
  const { scripts, scriptFiles } = parseSedArgs(args);
  if (scriptFiles.length) return 'sed -f runs a script file';
  return scripts.some((s) => SED_EXEC_RE.test(s)) || readSedScript(scripts.join('\n')).runs ? 'sed script runs a command' : null;
}

const tarOptions = safeOptionsOnly(SAFE_OPTIONS.tar);
const zipOptions = safeOptionsOnly(SAFE_OPTIONS.zip);
const vimOptions = safeOptionsOnly(SAFE_OPTIONS.vim);
const makeOptions = safeOptionsOnly(SAFE_OPTIONS.make);
const sqliteOptions = safeOptionsOnly(SAFE_OPTIONS.sqlite3);

/** @type {ArgScanner} */
function tarScanner(args) {
  // The first argument may be a cluster without a dash: `tar xzf a.tgz`. The
  // values of its letters follow it in order, whatever they look like.
  const [first = '', ...rest] = args;
  if (first === '' || first.startsWith('-')) return tarOptions(args);
  const letters = [...first];
  const values = letters.filter((c) => SAFE_OPTIONS.tar.valued?.includes(c)).length;
  return tarOptions(letters.map((c) => `-${c}`)) ?? tarOptions(rest.slice(values));
}

/**
 * @param {import('./safe-options.mjs').SafeOptions} spec
 * @returns {ArgScanner}
 */
function sshLike(spec) {
  const options = safeOptionsOnly(spec);
  const attached = new RegExp(`^-[${spec.short}]*o(.*)$`, 's');
  return (args) => {
    const reason = options(args);
    if (reason) return reason;
    for (const [k, a] of args.entries()) {
      const m = attached.exec(a);
      if (!m) continue;
      const key = (m[1] || (args[k + 1] ?? '')).trim().split(/[\s=]/)[0];
      if (!BENIGN_SSH_OPTION_RE.test(key)) return `-o ${key} is not known to run nothing`;
    }
    return null;
  };
}

/** @type {ArgScanner} */
function sshScanner(args) {
  const reason = sshLike(SAFE_OPTIONS.ssh)(args);
  if (reason) return reason;
  const walk = walkOptions(['ssh', ...args], 1, SSH_SPEC);
  if (walk.opaque) return `unrecognised ssh option ${walk.opaque}`;
  return walk.index < args.length ? 'the arguments after the host are a remote command' : null;
}

/** @type {ArgScanner} */
function vimScanner(args) {
  return args.some((a) => a.startsWith('+')) ? 'a + argument runs an editor command' : vimOptions(args);
}

/** Variables a makefile uses for names and switches, not for programs. */
const SAFE_MAKE_VARIABLE_RE = /^(?:v|verbose|debug|release|ci|version|tag|target|arch|o|prefix|destdir|(?:bin|build|out|output|dist|src)_?dir|build_type|config|jobs|test|tests)$/i;

/** @type {ArgScanner} */
function makeScanner(args) {
  for (const a of args) {
    if (a.startsWith('-') || !a.includes('=')) continue;
    // make expands a value, so `$(shell ...)` in one runs a command.
    const name = /^(\w+)=[\w.,:+/@%-]*$/.exec(a)?.[1] ?? '';
    if (!SAFE_MAKE_VARIABLE_RE.test(name)) return `the variable in ${a} can name a program or run a command`;
  }
  return makeOptions(args);
}

/** Dot-commands of sqlite3 that run no program unless an argument asks for one. */
const SAFE_SQLITE_COMMAND_RE = /^\.(?:backup|bail|changes|clone|databases|dbinfo|dump|echo|eqp|exit|explain|fullschema|headers?|help|import|index(?:es)?|indices|limit|mode|nullvalue|once|open|output|print|prompt|quit|restore|save|schema|separator|show|stats|tables?|timeout|timer|version|width)(?:\s|$)/;

/** @type {ArgScanner} */
function sqliteScanner(args) {
  const reason = sqliteOptions(args);
  if (reason) return reason;
  // The first operand is the database or an option's value, never a command.
  const database = args.findIndex((a) => !a.startsWith('-'));
  for (const [k, a] of args.entries()) {
    const command = a.trimStart();
    if (k !== database && command.startsWith('.')) {
      if (!SAFE_SQLITE_COMMAND_RE.test(command) || /[|\\]|\s["']?-/.test(command)) return `${command.split(/\s/)[0]} can run a program`;
    } else if (/load_extension|\bedit\b["'`\]]?\s*(?:\(|\/\*|--)/i.test(a)) {
      return 'a function of the sqlite3 shell loads or runs a program';
    }
  }
  return null;
}

/** Plain programs with options that run a command. @type {Record<string, ArgScanner>} */
export const DANGEROUS_ARGS = {
  tar: tarScanner,
  bsdtar: tarScanner,
  rsync: safeOptionsOnly(SAFE_OPTIONS.rsync),
  ssh: sshScanner,
  scp: sshLike(SAFE_OPTIONS.scp),
  sftp: sshLike(SAFE_OPTIONS.sftp),
  zip: (args) => (args.some((a) => /^-[^-]*TT/.test(a)) ? 'zip -TT runs a command' : zipOptions(args)),
  sed: sedScanner,
  gsed: sedScanner,
  vim: vimScanner,
  vi: vimScanner,
  nvim: vimScanner,
  view: vimScanner,
  vimdiff: vimScanner,
  ex: vimScanner,
  gvim: vimScanner,
  gdb: safeOptionsOnly(SAFE_OPTIONS.gdb),
  rg: safeOptionsOnly(SAFE_OPTIONS.rg),
  sort: safeOptionsOnly(SAFE_OPTIONS.sort),
  split: safeOptionsOnly(SAFE_OPTIONS.split),
  fd: safeOptionsOnly(SAFE_OPTIONS.fd),
  fdfind: safeOptionsOnly(SAFE_OPTIONS.fd),
  make: makeScanner,
  sqlite3: sqliteScanner,
};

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
