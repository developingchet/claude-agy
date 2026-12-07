// Programs whose first operand selects what runs (git, npm, cargo, docker,
// ...), package executors that download and run another program (npx, uvx,
// pnpm dlx, ...), and ordinary programs with options that run a command
// (`tar --to-command`, `rsync -e`, `ssh host cmd`, `sed e`, `vim -c`). For
// these, the subcommand or the absence of the dangerous option decides what
// runs, so a rule may only reach them with literal text.

import { walkOptions } from './options.mjs';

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
 * Scanner that reports any of the named options (`-x`, `-xVALUE`, `--opt`, `--opt=v`).
 * @param {string[]} names
 * @returns {ArgScanner}
 */
function optionScanner(names) {
  return (args) => {
    for (const a of args) {
      for (const n of names) {
        const shortAttached = /^-[A-Za-z]$/.test(n) && a.startsWith(n) && !a.startsWith('--');
        if (a === n || a.startsWith(`${n}=`) || shortAttached) return `${n} runs a command`;
      }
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
  rebase: optionScanner(['-x', '--exec']),
  difftool: optionScanner(['-x', '--extcmd']),
  grep: optionScanner(['-O', '--open-files-in-pager']),
  clone: optionScanner(['-u', '--upload-pack', '-c', '--config', '--template']),
  fetch: optionScanner(['--upload-pack']),
  pull: optionScanner(['--upload-pack']),
  'ls-remote': optionScanner(['--upload-pack']),
  push: optionScanner(['--receive-pack', '--exec']),
  archive: optionScanner(['--exec', '--remote']),
  'send-email': optionScanner(['--smtp-server', '--sendmail-cmd', '--to-cmd', '--cc-cmd', '--header-cmd']),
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
const cargoConfig = optionScanner(['--config']);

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
    dangerAll: optionScanner(['-exec', '-toolexec', '--exec', '--toolexec']),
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
 * @param {string} name
 * @param {boolean} remoteCommand operands after the host are a remote command
 * @returns {ArgScanner}
 */
function sshLike(name, remoteCommand) {
  return (args) => {
    for (let k = 0; k < args.length; k += 1) {
      const a = args[k];
      const value = a === '-o' ? args[k + 1] ?? '' : a.startsWith('-o') ? a.slice(2) : '';
      if (/command|permitlocalcommand/i.test(value)) return `${name} -o ${value} runs a command`;
      if (a === '-F' || a.startsWith('-F') || a === '-S' || a.startsWith('-S')) return `${name} ${a.slice(0, 2)} can name a program to run`;
    }
    if (!remoteCommand) return null;
    const walk = walkOptions([name, ...args], 1, SSH_SPEC);
    if (walk.opaque) return `unrecognised ${name} option ${walk.opaque}`;
    return walk.index + 1 < args.length + 1 ? `${name} runs the arguments after the host as a remote command` : null;
  };
}

/** @type {ArgScanner} */
function tarScanner(args) {
  const long = new Set(['--to-command', '--checkpoint-action', '--use-compress-program', '--rsh-command', '--info-script', '--new-volume-script', '--rmt-command']);
  for (const [k, a] of args.entries()) {
    if (a.startsWith('--')) {
      if (long.has(a.split('=')[0])) return `tar ${a.split('=')[0]} runs a command`;
    } else if ((a.startsWith('-') || k === 0) && /^-?[A-Za-z]+/.test(a) && /[IF]/.test(a)) {
      return 'tar -I/-F runs a command';
    }
  }
  return null;
}

const SED_EXEC_RE = /(?:^|[;{}\n\s\d$/!])e(?:\s|;|}|$)|s(.)(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[gpIiMm0-9]*e/;

/** @type {ArgScanner} */
function sedScanner(args) {
  /** @type {string[]} */
  const scripts = [];
  let explicit = false;
  let operand = false;
  for (let k = 0; k < args.length; k += 1) {
    const a = args[k];
    if (a === '-f' || a.startsWith('--file') || /^-[A-Za-z]*f/.test(a)) return 'sed -f runs a script file';
    if (a === '-e' || a === '--expression') {
      scripts.push(args[k + 1] ?? '');
      explicit = true;
      k += 1;
    } else if (a.startsWith('--expression=')) {
      scripts.push(a.slice(13));
      explicit = true;
    } else if (/^-[A-Za-z]+$/.test(a) && a.includes('e')) {
      const at = a.indexOf('e');
      scripts.push(at + 1 < a.length ? a.slice(at + 1) : args[k + 1] ?? '');
      if (at + 1 >= a.length) k += 1;
      explicit = true;
    } else if (!a.startsWith('-') && !explicit && !operand) {
      scripts.push(a);
      operand = true;
    }
  }
  return scripts.some((s) => SED_EXEC_RE.test(s)) ? 'sed script runs a command' : null;
}

/** Plain programs with options that run a command. @type {Record<string, ArgScanner>} */
export const DANGEROUS_ARGS = {
  tar: tarScanner,
  bsdtar: tarScanner,
  rsync: (args) => (args.some((a) => /^-[A-Za-z]*e/.test(a) && !a.startsWith('--')) ? 'rsync -e runs a remote shell' : optionScanner(['--rsh', '--rsync-path'])(args)),
  ssh: sshLike('ssh', true),
  scp: sshLike('scp', false),
  sftp: sshLike('sftp', false),
  zip: optionScanner(['-TT', '--unzip-command']),
  sed: sedScanner,
  gsed: sedScanner,
  vim: vimScanner,
  vi: vimScanner,
  nvim: vimScanner,
  view: vimScanner,
  vimdiff: vimScanner,
  ex: vimScanner,
  gvim: vimScanner,
  gdb: optionScanner(['-ex', '--ex', '-x', '--command', '-eval-command', '--eval-command', '-iex', '--init-eval-command', '-ix', '--init-command', '-batch', '--batch']),
  make: (args) => (args.some((a) => a.startsWith('--eval') || /^-[A-Za-z]*E/.test(a) || /^(?:SHELL|\.SHELLFLAGS|MAKESHELL|MAKEFLAGS)=/.test(a)) ? 'make --eval or SHELL= runs a command' : null),
  sqlite3: (args) => (args.some((a) => /\.(?:shell|system|load)\b/.test(a) || a === '-init' || a === '-cmd') ? 'sqlite3 dot-command runs a program' : null),
};

/** @type {ArgScanner} */
function vimScanner(args) {
  const risky = new Set(['-c', '--cmd', '-S', '-s', '-u', '-U', '-x', '--remote-send', '--remote-expr']);
  return args.some((a) => a.startsWith('+') || risky.has(a) || /^-[cS]./.test(a)) ? 'vim command option runs editor commands' : null;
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
