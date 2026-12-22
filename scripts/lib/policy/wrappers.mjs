// Wrapper unwrapping: follow launchers (sudo, env, timeout, xargs, find
// -exec, npx, ...) from argv[0] to the program that finally runs, and report
// the control prefix: the argv elements that decide which code runs (the
// launchers with their options, the program, a dispatch subcommand, an
// interpreter's script or module). A rule may allow a command only if it
// names that whole prefix literally.

import {
  DANGEROUS_ARGS,
  DISPATCH,
  EXECUTORS,
  OPAQUE_LAUNCHERS,
} from './dispatch.mjs';
import { analyseInterpreter } from './interpreters.mjs';
import { walkOptions } from './options.mjs';
import { interpreterFamily, modelledProgram, programBaseName } from './programs.mjs';

const MAX_HOPS = 16;
/** A launcher found through PATH or in a directory only the system writes. */
const SYSTEM_LAUNCHER_RE = /^(?:\/(?:usr\/)?bin\/)?[^\\/]+$/;
const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * @typedef {object} Layer
 * @property {string} name canonical launcher name
 * @property {number} start argv index of the launcher
 * @property {number} inner argv index where the launched command starts
 * @property {boolean} strip Claude Code strips this launcher before matching rules; never
 *   set for one started by a path of its own, which can be any program, or by another name
 */

/**
 * @typedef {object} Unwrapped
 * @property {Layer[]} layers launchers in order, outermost first
 * @property {string} program name the program that finally runs is modelled by
 * @property {number} programIndex
 * @property {number} controlEnd last argv index that decides which code runs
 * @property {boolean} complete false when argv ends before the control prefix does
 * @property {boolean} inlineCode a launcher or interpreter runs code given inline or on standard input
 * @property {boolean} opaque a launcher or option is not modelled
 * @property {boolean} guarded an argument of the program can make it run a command, so
 *   every argument has to be known
 * @property {string|null} interpreter interpreter family of the program, if any
 * @property {string[]} envAssignments NAME=value pairs set through a launcher such as env
 * @property {Array<{text: string, shell: import('./words.mjs').ShellKind}>} innerCode inline shell code, when known
 * @property {string[]} reasons
 */

/** @typedef {import('./dispatch.mjs').LauncherSpec} LauncherSpec */

/**
 * @typedef {{kind: 'wrapper', next: number, strip: boolean, env?: string[]}
 *   | {kind: 'program', controlEnd: number, interpreter?: string}
 *   | {kind: 'inline', reason: string, code?: {text: string, shell: import('./words.mjs').ShellKind}}
 *   | {kind: 'more', reason: string}
 *   | {kind: 'opaque', reason: string}} Step
 */

const SUDO_FLAGS = ['-A', '-b', '-E', '-H', '-n', '-P', '-S', '-B', '-N', '--askpass', '--background', '--preserve-env',
  '--set-home', '--non-interactive', '--stdin', '--bell', '--no-update', '--preserve-groups'];

/** @type {Record<string, LauncherSpec>} */
const WRAPPERS = {
  timeout: { strip: true, flags: ['--preserve-status', '--foreground', '-v', '--verbose'], arg: ['-s', '--signal', '-k', '--kill-after'], positional: 1 },
  time: { strip: true, flags: ['-p', '-a', '-v', '-q', '--portability', '--append', '--verbose', '--quiet'], arg: ['-f', '--format', '-o', '--output'] },
  nice: { strip: true, arg: ['-n', '--adjustment'], numeric: true },
  nohup: { strip: true },
  stdbuf: { strip: true, arg: ['-i', '-o', '-e', '--input', '--output', '--error'] },
  command: { strip: true, flags: ['-p'], query: ['-v', '-V'] },
  builtin: { strip: true },
  noglob: { strip: true },
  xargs: {
    strip: true,
    flags: ['-0', '-r', '-t', '-p', '-x', '-o', '--null', '--no-run-if-empty', '--verbose', '--interactive', '--exit', '--open-tty'],
    arg: ['-a', '-d', '-E', '-I', '-L', '-n', '-P', '-s', '--arg-file', '--delimiter', '--eof', '--replace', '--max-lines',
      '--max-args', '--max-procs', '--max-chars', '--process-slot-var'],
    attachRest: 'eil',
  },
  sudo: {
    flags: SUDO_FLAGS,
    arg: ['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-U', '-R', '--user', '--group', '--close-from', '--chdir',
      '--host', '--prompt', '--role', '--type', '--command-timeout', '--other-user', '--chroot'],
    inline: ['-s', '-i', '--shell', '--login'],
    self: ['-l', '--list', '-v', '--validate', '-k', '-K', '--reset-timestamp', '--remove-timestamp', '-V', '--version', '--help'],
    opaque: ['-e', '--edit'],
  },
  doas: { flags: ['-n', '-L'], arg: ['-u', '-C', '-a'], inline: ['-s'] },
  env: {
    flags: ['-i', '-0', '--ignore-environment', '--null', '-v', '--debug'],
    arg: ['-u', '--unset', '-C', '--chdir'],
    opaque: ['-S', '--split-string', '-P', '--default-signal', '--ignore-signal', '--block-signal'],
    assignments: true,
    dashIsFlag: true,
  },
  exec: { flags: ['-c', '-l'], arg: ['-a'] },
  ionice: { flags: ['-t', '--ignore'], arg: ['-c', '-n', '--class', '--classdata'], query: ['-p', '-P', '-u', '--pid', '--pgid', '--uid'] },
  setsid: { flags: ['-c', '-f', '-w', '--ctty', '--fork', '--wait'] },
  flock: {
    flags: ['-s', '-x', '-e', '-u', '-n', '-o', '-F', '--shared', '--exclusive', '--unlock', '--nonblock', '--close', '--no-fork', '--verbose'],
    arg: ['-w', '--timeout', '-E', '--conflict-exit-code'],
    inline: ['-c', '--command'],
    positional: 1,
  },
  chroot: { arg: ['--userspec', '--groups'], flags: ['--skip-chdir'], positional: 1, noInner: 'inline' },
  taskset: { flags: ['-a', '--all-tasks', '-c', '--cpu-list'], query: ['-p', '--pid'], positional: 1 },
  su: {
    arg: ['-s', '--shell', '-g', '--group', '-G', '--supp-group', '-w', '--whitelist-environment'],
    inline: ['-c', '--command', '--session-command'],
    flags: ['-l', '--login', '-m', '-p', '--preserve-environment', '-P', '--pty', '-f'],
    dashIsFlag: true,
    noInner: 'inline',
    allInline: true,
  },
  sg: { allInline: true, positional: 1, noInner: 'inline' },
  newgrp: { allInline: true, noInner: 'inline' },
  script: { inline: ['-c', '--command'], arg: ['-t', '--timing', '-T', '-I', '-O', '-B', '-E', '-m'], flags: ['-a', '-e', '-f', '-q', '--append', '--return', '--flush', '--quiet'], allInline: true, noInner: 'inline' },
  watch: { arg: ['-n', '--interval', '-d', '--differences', '-q', '--equexit'], flags: ['-b', '-c', '-e', '-g', '-p', '-t', '-x', '-w', '--beep', '--color', '--errexit', '--chgexit', '--precise', '--no-title', '--exec', '--no-wrap'], allInline: true, noInner: 'self' },
  parallel: { unknownShort: 'flag', unknownLong: 'flag', allInline: true, noInner: 'inline' },
  eval: { allInline: true },
  'invoke-expression': { allInline: true },
  'add-type': { allInline: true },
  wsl: {
    arg: ['-d', '--distribution', '-u', '--user', '--cd', '--shell-type'],
    flags: ['--system'],
    target: ['-e', '--exec'],
    allInline: true,
    noInner: 'inline',
  },
  busybox: {},
  call: {},
};

/**
 * @param {LauncherSpec} spec
 * @param {string[]} argv
 * @param {number} i
 * @param {string} name
 * @param {boolean} partial
 * @returns {Step}
 */
function applyLauncher(spec, argv, i, name, partial) {
  let start = i + 1;
  if (spec.dashIsFlag) while (argv[start] === '-') start += 1;
  const walk = walkOptions(argv, start, spec);
  if (walk.opaque) return { kind: 'opaque', reason: `unrecognised ${name} option ${walk.opaque}` };
  if (walk.inline) {
    const text = walk.codeIndex > i && walk.codeIndex < argv.length ? argv[walk.codeIndex] : '';
    return { kind: 'inline', reason: `${name} ${walk.inline} runs a shell command`, code: text ? { text, shell: 'posix' } : undefined };
  }
  if (walk.more) return partial ? { kind: 'more', reason: `${name} option needs a value` } : { kind: 'opaque', reason: `${name} option is missing its value` };
  if (walk.target >= 0) return { kind: 'wrapper', next: walk.target, strip: false };
  if (walk.query) return { kind: 'program', controlEnd: Math.max(i, walk.index - 1) };
  let j = walk.index;
  /** @type {string[]} */
  const env = [];
  if (spec.assignments) {
    while (j < argv.length && (ASSIGN_RE.test(argv[j]) || argv[j] === '-')) {
      if (argv[j] !== '-') env.push(argv[j]);
      j += 1;
    }
  }
  j += spec.positional ?? 0;
  if (j >= argv.length) {
    if (partial) return { kind: 'more', reason: `the command run by ${name} is not named` };
    if (spec.noInner === 'inline') return { kind: 'inline', reason: `${name} starts a shell` };
    return { kind: 'program', controlEnd: argv.length - 1 };
  }
  if (spec.allInline) {
    return { kind: 'inline', reason: `${name} runs its arguments as code`, code: { text: argv.slice(j).join(' '), shell: name === 'invoke-expression' ? 'powershell' : 'posix' } };
  }
  if (name === 'call' && argv.slice(j).some((a) => a.includes('%'))) return { kind: 'inline', reason: 'call expands variables a second time' };
  const strip = Boolean(spec.strip) && SYSTEM_LAUNCHER_RE.test(argv[i]) && programBaseName(argv[i]) === name && (name !== 'xargs' || j === i + 1);
  return { kind: 'wrapper', next: j, strip, env };
}

/**
 * @param {import('./dispatch.mjs').DispatchSpec} spec
 * @param {string[]} argv
 * @param {number} i
 * @param {string} name
 * @param {boolean} partial
 * @param {Unwrapped} out
 * @returns {Step}
 */
function applyDispatch(spec, argv, i, name, partial, out) {
  let start = i + 1;
  if (spec.skipPlus) while (argv[start]?.startsWith('+')) start += 1;
  const walk = walkOptions(argv, start, spec.global);
  if (walk.opaque) return { kind: 'opaque', reason: `unrecognised ${name} option ${walk.opaque}` };
  if (walk.inline) return { kind: 'inline', reason: `${name} ${walk.inline} runs inline code` };
  if (walk.more) return partial ? { kind: 'more', reason: `${name} option needs a value` } : { kind: 'opaque', reason: `${name} option is missing its value` };
  const reason = spec.check?.(argv.slice(i + 1, walk.index));
  if (reason) return { kind: 'inline', reason };
  const sub = walk.index;
  if (sub >= argv.length) {
    if (partial) return { kind: 'more', reason: `the ${name} subcommand is not named` };
    return { kind: 'program', controlEnd: argv.length - 1 };
  }
  const subName = argv[sub];
  if (spec.inlineSubs?.includes(subName)) return { kind: 'inline', reason: `${name} ${subName} runs inline code` };
  if (spec.opaqueSubs?.includes(subName)) return { kind: 'opaque', reason: `${name} ${subName} is not modelled` };
  const danger = spec.danger?.[subName] ?? spec.dangerAll;
  if (danger) {
    out.guarded = true;
    if (partial) return { kind: 'more', reason: `a wildcard after ${name} ${subName} can add an option that runs a command` };
    const hit = danger(argv.slice(sub + 1));
    if (hit) return { kind: 'inline', reason: `${name} ${subName}: ${hit}` };
  }
  const exec = spec.executors?.[subName];
  if (exec) return applyLauncher(exec, argv, sub, `${name} ${subName}`, partial);
  const family = spec.interpreterSubs?.[subName];
  if (family) return interpreterStep(argv, sub, family, partial, `${name} ${subName}`);
  const targetSpec = spec.targetSubs?.[subName];
  if (targetSpec) {
    const w = walkOptions(argv, sub + 1, targetSpec);
    if (w.opaque) return { kind: 'opaque', reason: `unrecognised ${name} ${subName} option ${w.opaque}` };
    if (w.more || (partial && w.index >= argv.length)) return { kind: 'more', reason: `the target of ${name} ${subName} is not named` };
    return { kind: 'program', controlEnd: w.index < argv.length ? w.index : sub };
  }
  if (spec.fallback && !spec.plainSubs?.includes(subName)) return { kind: 'wrapper', next: sub, strip: false };
  return { kind: 'program', controlEnd: sub };
}

/**
 * @param {string[]} argv
 * @param {number} i
 * @param {string} family
 * @param {boolean} partial
 * @param {string} name
 * @returns {Step}
 */
function interpreterStep(argv, i, family, partial, name) {
  const r = analyseInterpreter(argv, i, family, { partial, name });
  if (r.kind === 'inline') return { kind: 'inline', reason: r.reason ?? `${name} runs inline code`, code: r.code };
  if (r.kind === 'target') return { kind: 'program', controlEnd: r.target ?? i, interpreter: family };
  if (r.kind === 'info') return { kind: 'program', controlEnd: i, interpreter: family };
  if (r.kind === 'more') return { kind: 'more', reason: `the code run by ${name} is not named` };
  return { kind: 'opaque', reason: r.reason ?? `${name} is not modelled` };
}

/**
 * `find` runs commands through -exec, -execdir, -ok and -okdir and writes or
 * deletes files through other actions; with any of them, every argument is
 * part of the control prefix.
 * @param {string[]} argv
 * @param {number} i
 * @param {boolean} partial
 * @param {import('./words.mjs').ShellKind} shell
 * @param {Unwrapped} out
 * @returns {Step}
 */
function findStep(argv, i, partial, shell, out) {
  out.guarded = true;
  if (partial) return { kind: 'more', reason: 'a wildcard after find can add -exec or -delete' };
  let risky = false;
  for (let k = i + 1; k < argv.length; k += 1) {
    const a = argv[k];
    if (/^-(?:delete|fprint0?|fprintf|fls|files0-from)$/.test(a)) risky = true;
    if (!/^-(?:exec|execdir|ok|okdir)$/.test(a)) continue;
    risky = true;
    let end = k + 1;
    while (end < argv.length && argv[end] !== ';' && argv[end] !== '+') end += 1;
    if (end >= argv.length || end === k + 1) return { kind: 'opaque', reason: `find ${a} without a terminated command` };
    const inner = unwrapCommand(argv.slice(k + 1, end), { shell });
    out.layers.push({ name: 'find', start: i, inner: k + 1, strip: false });
    out.innerCode.push(...inner.innerCode);
    if (inner.inlineCode || inner.opaque) return { kind: 'inline', reason: `find ${a}: ${inner.reasons.join('; ')}` };
    k = end;
  }
  return { kind: 'program', controlEnd: risky ? argv.length - 1 : i };
}

/**
 * @param {string[]} argv
 * @param {number} i
 * @param {string} name
 * @param {import('./words.mjs').ShellKind} shell
 * @param {boolean} partial
 * @param {Unwrapped} out
 * @returns {Step}
 */
function analyseStep(argv, i, name, shell, partial, out) {
  const wrapper = WRAPPERS[name];
  if (wrapper && (name !== 'call' || shell === 'cmd')) return applyLauncher(wrapper, argv, i, name, partial);
  if (name === 'find') return findStep(argv, i, partial, shell, out);
  const family = interpreterFamily(name);
  if (family) return interpreterStep(argv, i, family, partial, name);
  const dispatch = DISPATCH[name];
  if (dispatch) return applyDispatch(dispatch, argv, i, name, partial, out);
  const executor = EXECUTORS[name];
  if (executor) return applyLauncher(executor, argv, i, name, partial);
  if (OPAQUE_LAUNCHERS.has(name)) return { kind: 'opaque', reason: `${name} runs another program in a way that is not modelled` };
  const scanner = DANGEROUS_ARGS[name];
  if (scanner) {
    out.guarded = true;
    if (partial) return { kind: 'more', reason: `a wildcard after ${name} can add an option that runs a command` };
    const hit = scanner(argv.slice(i + 1));
    if (hit) return { kind: 'inline', reason: `${name}: ${hit}` };
  }
  return { kind: 'program', controlEnd: i };
}

/**
 * Follow launchers from argv[0] to the program that runs.
 * @param {string[]} argv
 * @param {{shell?: import('./words.mjs').ShellKind, partial?: boolean}} [opts]
 *   `partial` means argv is a rule prefix that a wildcard continues.
 * @returns {Unwrapped}
 */
export function unwrapCommand(argv, opts = {}) {
  const shell = opts.shell ?? 'posix';
  const partial = Boolean(opts.partial);
  /** @type {Unwrapped} */
  const out = {
    layers: [], program: '', programIndex: -1, controlEnd: -1, complete: true, inlineCode: false,
    opaque: false, guarded: false, interpreter: null, envAssignments: [], innerCode: [], reasons: [],
  };
  let i = 0;
  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    if (i >= argv.length) {
      out.complete = false;
      out.reasons.push('no program is named');
      return out;
    }
    const name = modelledProgram(argv[i], shell);
    const step = analyseStep(argv, i, name, shell, partial, out);
    if (step.kind === 'wrapper') {
      out.layers.push({ name, start: i, inner: step.next, strip: step.strip });
      out.envAssignments.push(...(step.env ?? []));
      i = step.next;
      continue;
    }
    out.program = name;
    out.programIndex = i;
    if (step.kind === 'program') {
      out.controlEnd = step.controlEnd;
      out.interpreter = step.interpreter ?? null;
    } else if (step.kind === 'inline') {
      out.inlineCode = true;
      out.controlEnd = argv.length - 1;
      out.reasons.push(step.reason);
      if (step.code) out.innerCode.push(step.code);
    } else if (step.kind === 'more') {
      out.complete = false;
      out.reasons.push(step.reason);
    } else {
      out.opaque = true;
      out.reasons.push(step.reason);
    }
    return out;
  }
  out.opaque = true;
  out.reasons.push('too many nested launchers');
  return out;
}
