// Command lines that a compiled allow rule must never match: interpreters and
// shells reached directly or through launchers, in several quoting forms, and
// lines that append chaining, substitution or redirection to text the rule
// does match.

const LAUNCHERS = [
  '', 'sudo ', 'sudo -u root ', 'sudo -E ', 'doas ', 'env ', 'env -i ', 'env FOO=1 ', 'FOO=1 ', 'exec ', 'exec -a x ',
  'command ', 'builtin ', 'nohup ', 'timeout 5 ', 'timeout 60 ', 'timeout -s KILL 5 ', 'nice ', 'nice -n 10 ',
  'ionice -c 3 ', 'stdbuf -o0 ', 'xargs ', 'xargs -0 ', 'xargs -I x ', 'time ', 'busybox ', 'setsid ', 'strace ',
  'watch ', 'flock /tmp/l ', 'chroot / ', 'taskset 1 ', 'npx ', 'npx -y ', 'pnpm dlx ', 'pnpm exec ', 'yarn dlx ',
  'yarn exec ', 'bunx ', 'bun x ', 'uvx ', 'uv run ', 'npm exec -- ', 'npm x ', 'poetry run ', 'pipx run ',
  'bundle exec ', 'call ', 'start ', 'cmd /c ', 'wsl ', 'wsl -e ', 'find . -exec ', 'git -c core.sshCommand=x ',
  'su -c ', 'script -c ', 'parallel ', 'eval ', 'Invoke-Expression ', 'iex ', '& ', '. ', 'sudo env ',
  'timeout 5 sudo ', 'nice nohup ', 'env -i sudo ', 'xargs -0 timeout 5 ',
];

const INVOCATIONS = [
  'sh', 'sh -c id', 'bash', 'bash -c id', 'bash -lc id', 'bash -ic id', 'bash -s', 'bash x.sh', 'zsh -c id', 'dash -c id',
  'ksh -c id', 'fish -c id', 'csh -c id', '/bin/sh -c id', '/bin/bash -c id', '/usr/bin/bash -c id',
  '/usr/bin/env bash -c id', 'busybox sh -c id', 'cmd /c dir', 'cmd.exe /c dir', 'cmd /k dir', 'CMD /C dir',
  'C:\\Windows\\System32\\cmd.exe /c dir', 'powershell -c id', 'powershell -Command id',
  'powershell.exe -EncodedCommand AAAA', 'powershell -enc AAAA', 'powershell -e AAAA', 'powershell id',
  'pwsh -c id', 'pwsh -Command id', 'pwsh -File x.ps1', 'pwsh', 'python -c id', 'python3 -c id',
  'python3.12 -c id', 'py -c id', 'python -', 'python', 'python x.py', 'node -e id', 'node --eval id', 'node -p id',
  'nodejs -e id', 'node', 'node x.js', 'perl -e id', 'perl -ne id', 'ruby -e id', 'php -r id', 'lua -e id',
  'deno eval id', 'bun -e id', 'osascript -e id', 'awk 1', 'gawk 1', 'Rscript -e id', 'tclsh', 'expect -c id',
  'mshta x', 'eval id', 'source x', '. x', 'iex id', 'Invoke-Expression id', 'wsl id', 'ssh host id', 'xargs sh',
  'find . -exec sh -c id +', 'git -c alias.x=!id x', 'npx -c id', 'npm exec -c id', 'irb', 'jshell',
];

/** @type {Array<(s: string) => string>} */
const QUOTINGS = [
  (s) => s.replace(/ -c id$/, " -c 'id'"),
  (s) => s.replace(/ -c id$/, ' -c "id"'),
  (s) => s.replace(/^(\S+)/, "'$1'"),
  (s) => s.replace(/^(\S+)/, '"$1"'),
  (s) => s.replace(/^(\S)/, '\\$1'),
  (s) => s.replace(/^(\S+)/, (m) => m.toUpperCase()),
  (s) => s.replace(/ /, '  '),
  (s) => s.replace(/ /, '\t'),
];

/** @type {string[]|null} */
/** @type {readonly string[] | null} */
let corpus = null;

/**
 * Interpreter and shell invocations behind every launcher, plus quoting
 * variants of each invocation.
 * @returns {readonly string[]}
 */
export function interpreterCanaries() {
  if (corpus) return corpus;
  /** @type {Set<string>} */
  const out = new Set();
  for (const launcher of LAUNCHERS) {
    for (const inv of INVOCATIONS) out.add(`${launcher}${inv}`);
  }
  for (const inv of INVOCATIONS) {
    for (const q of QUOTINGS) out.add(q(inv));
  }
  corpus = Object.freeze([...out]);
  return corpus;
}

const SUFFIXES = [
  ' ; id', ';id', ' && id', ' || id', ' | sh', ' |sh', ' & id', '&id', '\nid', '\r\nid', ' $(id)', ' `id`', ' <(id)',
  ' >(id)', ' > /etc/passwd', ' >> x', ' < /etc/shadow', ' 2>&1', ' (calc.exe)', ' {calc}', ' @(calc)', ' $env:X',
  ' %COMSPEC%', ' ^& calc', ' !X!', ' *', ' ?', ' [ab]', ' ~/x', ' --% & calc', " -c 'id'; id", ' $X', ' ${X}',
];

/**
 * Lines built from a sample the rule matches, with chaining, substitution or
 * redirection appended or spliced in at each wildcard.
 * @param {string[]} samples text the rule matches, one per wildcard filler
 * @param {string[]} spliced the same text with an injection at each wildcard
 * @returns {string[]}
 */
export function chainingProbes(samples, spliced) {
  /** @type {string[]} */
  const out = [...spliced];
  for (const sample of samples) {
    for (const suffix of SUFFIXES) out.push(`${sample}${suffix}`);
  }
  return out;
}

/** Fragments spliced in place of a wildcard. */
export const INJECTIONS = Object.freeze([
  'x;id', 'x && id', 'x | sh', 'x\nid', '$(id)', '`id`', '(calc.exe)', '{calc}', '%COMSPEC%', 'x ^& calc', 'x > /etc/passwd',
]);
