// Optional OS containment around the whole CLI process (`run --contain`).
//
// prepareContainment() decides, before any CLI starts, whether the host can
// contain the run and refuses with exit 17 when it cannot; there is no
// silent fallback to an uncontained run. containInvocation() then turns one
// spawn (command, prefix arguments, arguments, working directory,
// environment) into the bubblewrap invocation that runs it, at the moment
// the transport spawns it.
//
// Docker is deliberately not offered. The wrapper scrubs API keys from the
// environment and never mounts credential directories, so a container would
// need sign-in state baked into its image layers; killing the `docker run`
// client does not stop the container, so the wrapper's process-tree kill and
// cancel file would not reach the CLI; and the version, Auto and capability
// probes would check the host binary rather than the one in the image.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXIT, fail } from '../cli.mjs';
import { getWslInfo } from '../host-env.mjs';
import { DOCKER_CONTAINMENT_REFUSAL } from '../plugin-config.mjs';
import { isTestIsolation } from '../util.mjs';
import { buildBwrapArgs, layoutParentMounts, normalizeMountPath } from './bwrap-args.mjs';
import { probeBwrap, refuseContainment, resolveBwrapBinary } from './resolve.mjs';
import { buildSeatbeltProfile, probeSeatbelt, resolveSeatbeltBinary } from './seatbelt.mjs';
import { CREDENTIAL_PATHS, cliStateLayout, otherCliStatePaths } from './state-dirs.mjs';

// Replaced by an empty tmpfs when they exist; the home directory is added
// under each of its names.
export const HIDDEN_ROOTS = Object.freeze(['/tmp', '/var/tmp', '/run', '/mnt', '/media', '/home', '/root']);
// A writable directory may not be or contain one of these; it may not lie
// inside the last two either. A workspace inside /tmp (an --isolated
// snapshot) or /mnt (a repository on a Windows drive under WSL) stays
// allowed: only that directory is mounted, not the root around it.
const UNWRITABLE_ROOTS = Object.freeze(['/tmp', '/var/tmp', '/run', '/mnt', '/media', '/root']);
const NO_WORKSPACE_INSIDE = Object.freeze(['/run', '/root']);
const SYSTEM_FILES = Object.freeze(['/etc/resolv.conf', '/etc/hosts']);

// Variables a contained CLI keeps; everything else (GITHUB_TOKEN, AWS_*,
// NPM_TOKEN, SSH_AUTH_SOCK, NODE_OPTIONS, ...) is dropped. Variables the
// wrapper generated for a spawn are added to it.
const ENV_ALLOWLIST = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'COLORTERM', 'NO_COLOR', 'FORCE_COLOR',
  'LANG', 'LANGUAGE', 'TZ', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
]);

/**
 * @typedef {import('./bwrap-args.mjs').Mount} Mount
 */

/**
 * @typedef {object} ContainmentPlan
 * @property {'bwrap' | 'seatbelt'} mode
 * @property {string} binary              Real path of bubblewrap.
 * @property {string | null} version
 * @property {string} homeDir             HOME as the CLI sees it.
 * @property {string} realHome            The account's home directory, resolved.
 * @property {readonly string[]} homeNames  Every name of the home directory.
 * @property {readonly string[]} hiddenRoots
 * @property {readonly string[]} systemFiles
 * @property {readonly Mount[]} stateMounts
 * @property {readonly Mount[]} configMounts
 * @property {readonly Mount[]} protectedMounts
 * @property {readonly string[]} protectedEmptyDirs
 * @property {readonly string[]} watchedFiles   Missing protected files, moved aside after the run if it creates them.
 * @property {readonly string[]} credentialPaths
 * @property {readonly string[]} envKeys
 */

/**
 * @typedef {object} FsProbe
 * @property {(p: string) => string} realpath
 * @property {(p: string) => boolean} isFile
 * @property {(p: string) => boolean} isDirectory
 * @property {(p: string) => boolean} exists  True for any entry, a dangling link included.
 * @property {(p: string) => boolean} isLink  True for a symbolic link, which is not followed.
 */

/**
 * One spawn as a transport would make it uncontained.
 *
 * @typedef {object} SpawnInvocation
 * @property {string} command
 * @property {string[]} prefixArgs     Interpreter arguments of the resolved binary (a script path).
 * @property {string[]} args
 * @property {string} cwd
 * @property {Record<string, string | undefined>} [env]  Environment the spawn would get.
 * @property {string[]} [keepEnv]      Variables the wrapper generated for this spawn.
 * @property {string[]} [readOnlyPaths] Generated files the CLI reads (settings, policy files).
 * @property {string[]} [runtimePaths]  Programs the CLI starts itself (an ACP session's MCP server).
 */

/** @typedef {{ command: string, args: string[], env: Record<string, string> | undefined }} ContainedSpawn */
/** @typedef {(inv: SpawnInvocation) => ContainedSpawn} SpawnWrapper */

/** @type {FsProbe} */
export const HOST_FS = Object.freeze({
  realpath: (/** @type {string} */ p) => {
    try { return fs.realpathSync(p); } catch { return p; }
  },
  isFile: (/** @type {string} */ p) => {
    try { return fs.statSync(p).isFile(); } catch { return false; }
  },
  isDirectory: (/** @type {string} */ p) => {
    try { return fs.statSync(p).isDirectory(); } catch { return false; }
  },
  exists: (/** @type {string} */ p) => {
    try { fs.lstatSync(p); return true; } catch { return false; }
  },
  isLink: (/** @type {string} */ p) => {
    try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
  },
});

/**
 * @param {string} child
 * @param {string} parent
 */
function isWithin(child, parent) {
  return child === parent || child.startsWith(parent === '/' ? '/' : `${parent}/`);
}

/**
 * @param {string} child
 * @param {string} parent
 */
function isStrictlyInside(child, parent) {
  return child !== parent && isWithin(child, parent);
}

/**
 * The first entry between `base` (exclusive) and `p` (inclusive) that is a
 * symbolic link, or null. A mount placed at a path follows its links, so it
 * protects what a link points to but not the link: inside a writable mount
 * the agent can remove the link and put something else at its name.
 *
 * @param {string} base
 * @param {string} p
 * @param {FsProbe} fsProbe
 * @returns {string | null}
 */
function linkBelow(base, p, fsProbe) {
  const parts = path.posix.relative(base, p).split('/');
  for (let i = 1; i <= parts.length; i += 1) {
    const entry = path.posix.join(base, ...parts.slice(0, i));
    if (fsProbe.isLink(entry)) return entry;
    if (!fsProbe.exists(entry)) return null;
  }
  return null;
}

/**
 * Real path of `p`, or of its deepest existing ancestor with the rest
 * appended when `p` does not exist yet.
 *
 * @param {string} p
 * @param {FsProbe} fsProbe
 */
function resolveReal(p, fsProbe) {
  const norm = normalizeMountPath(p);
  /** @type {string[]} */
  const rest = [];
  let cur = norm;
  while (cur !== '/' && !fsProbe.exists(cur)) {
    rest.unshift(path.posix.basename(cur));
    cur = path.posix.dirname(cur);
  }
  const base = cur === '/' ? '/' : normalizeMountPath(fsProbe.realpath(cur));
  return rest.length ? path.posix.join(base, ...rest) : base;
}

/**
 * The platform a containment decision is made for. Test isolation may pin
 * it, as it does for permission translation.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {string}
 */
export function containmentPlatform(env = process.env) {
  return (isTestIsolation(env) && env.AGY_TEST_PLATFORM) ? String(env.AGY_TEST_PLATFORM) : process.platform;
}

function accountHome() {
  try { return os.userInfo().homedir; } catch { return ''; }
}

/**
 * @typedef {object} PrepareContext
 * @property {string} mode
 * @property {string} profile  `agy` for a delegated run, `verify` for a task's verify commands.
 * @property {Record<string, string | undefined>} env   Environment the CLI runs with.
 * @property {string} homeDir   HOME as the CLI sees it.
 * @property {string} platform
 * @property {string} [realHome] The account's home directory (default: os.userInfo()).
 * @property {{ isWsl: boolean, wslVersion: number | null }} [wsl]
 * @property {FsProbe} [fsProbe]
 * @property {typeof resolveBwrapBinary} [resolveBinary]
 * @property {typeof probeBwrap} [probe]
 */

/**
 * A state or configuration directory the plan may mount: its real path
 * must be a strict subdirectory of the account's home and must neither be,
 * contain nor lie inside a credential location. Returns the real path.
 *
 * @param {string} p
 * @param {string} label
 * @param {{ realHome: string, homeNames: string[], credentialPaths: string[], fsProbe: FsProbe }} ctx
 */
function validateHomeSubdir(p, label, ctx) {
  const dest = normalizeMountPath(p);
  if (!ctx.homeNames.some((h) => isStrictlyInside(dest, h))) {
    refuseContainment(`${label} ${dest} is not below the home directory; containment mounts only subdirectories of ${ctx.realHome}.`);
  }
  const real = resolveReal(dest, ctx.fsProbe);
  if (!isStrictlyInside(real, ctx.realHome)) {
    refuseContainment(`${label} ${dest} resolves to ${real}, outside the home directory ${ctx.realHome}.`);
  }
  for (const cred of ctx.credentialPaths) {
    if (isWithin(real, cred) || isWithin(cred, real)) {
      refuseContainment(`${label} ${dest} resolves to ${real}, which overlaps the credential location ${cred}.`);
    }
  }
  return real;
}

/**
 * Checks that the host can contain the run and fixes everything about the
 * sandbox that does not depend on a single spawn. Returns null for `off`.
 *
 * @param {PrepareContext} ctx
 * @returns {ContainmentPlan | null}
 */
export function prepareContainment(ctx) {
  const { mode, profile, env, homeDir, platform } = ctx;
  if (mode === 'off') return null;
  if (mode === 'docker') fail(DOCKER_CONTAINMENT_REFUSAL, EXIT.USAGE_ERROR, 'USAGE_ERROR');
  let resolvedMode = mode;
  if (mode === 'auto') {
    const wslAuto = ctx.wsl ?? getWslInfo({ env, platform });
    if (platform === 'linux' && !(wslAuto.isWsl && wslAuto.wslVersion === 1)) {
      resolvedMode = 'bwrap';
    } else if (platform === 'darwin') {
      resolvedMode = 'seatbelt';
    } else {
      refuseContainment(`--contain auto found no OS containment backend for ${platform}; use AGY's terminal sandbox, --enforce client, or WSL2 with bubblewrap.`);
    }
  }
  if (resolvedMode !== 'bwrap' && resolvedMode !== 'seatbelt') {
    fail(`Invalid containment "${mode}". Hint: Expected "off", "bwrap", "seatbelt", or "auto".`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
  }
  if (resolvedMode === 'bwrap' && platform !== 'linux') {
    refuseContainment(`--contain bwrap needs a Linux or WSL2 host with bubblewrap; this host is ${platform}.`);
  }
  if (resolvedMode === 'seatbelt' && platform !== 'darwin') {
    refuseContainment(`--contain seatbelt needs macOS (darwin); this host is ${platform}.`);
  }
  const wsl = ctx.wsl ?? getWslInfo({ env, platform });
  if (resolvedMode === 'bwrap' && wsl.isWsl && wsl.wslVersion === 1) {
    refuseContainment('--contain bwrap needs WSL2; WSL1 has no Linux namespaces.');
  }
  const fsProbe = ctx.fsProbe ?? HOST_FS;
  const home = typeof homeDir === 'string' ? normalizeMountPath(homeDir) : '';
  const accountRaw = normalizeMountPath(ctx.realHome ?? (accountHome() || home));
  for (const [name, value] of [['HOME', home], ['the account home directory', accountRaw]]) {
    if (!path.posix.isAbsolute(value) || value === '/') {
      refuseContainment(`--contain bwrap needs an absolute home directory below the filesystem root; ${name} is "${value}".`);
    }
  }
  const realHome = resolveReal(accountRaw, fsProbe);
  if (realHome === '/') refuseContainment('--contain bwrap cannot hide a home directory that resolves to the filesystem root.');
  const homeNames = [...new Set([home, resolveReal(home, fsProbe), accountRaw, realHome])];
  const credentialRel = [...CREDENTIAL_PATHS, ...otherCliStatePaths(profile)];
  const credentialPaths = [...new Set(homeNames.flatMap((h) => credentialRel.map((rel) => path.posix.join(h, rel))))];
  const vctx = { realHome, homeNames, credentialPaths, fsProbe };

  const layout = cliStateLayout(profile, { homeDir: home });
  const stateMounts = layout.stateDirs.map((dest) => ({ source: validateHomeSubdir(dest, 'State directory', vctx), dest }));
  const configMounts = layout.configDirs.map((dest) => ({ source: validateHomeSubdir(dest, 'Configuration directory', vctx), dest }));
  /** @type {Mount[]} */
  const protectedMounts = [];
  /** @type {string[]} */
  const protectedEmptyDirs = [];
  /** @type {string[]} */
  const watchedFiles = [];
  for (const entry of layout.protected) {
    const owner = stateMounts.find((m) => isStrictlyInside(entry.path, m.dest));
    if (!owner) continue;
    // The state directory stays writable, so a link at or above protected
    // configuration could be replaced during the run however its target is
    // mounted, and a missing file behind one could not be moved aside where
    // the CLI loads it. A dotfiles manager's link is refused, not followed.
    const link = linkBelow(owner.dest, entry.path, fsProbe);
    if (link) {
      refuseContainment(`Protected configuration ${entry.path} is reached through the link ${link} (to ${fsProbe.realpath(link)}) inside the writable state directory ${owner.dest}; a contained agent could replace the link, and a read-only mount protects only its target. Replace the link with a copy of what it points to (for a dotfiles manager, its copy mode) to use containment.`);
    }
    if (fsProbe.exists(entry.path)) {
      protectedMounts.push({ source: resolveReal(entry.path, fsProbe), dest: entry.path });
    } else if (entry.kind === 'dir') {
      protectedEmptyDirs.push(entry.path);
    } else {
      watchedFiles.push(entry.path);
    }
  }

  const binary = resolvedMode === 'seatbelt'
    ? (ctx.resolveBinary ?? resolveSeatbeltBinary)({ platform, env })
    : (ctx.resolveBinary ?? resolveBwrapBinary)({ env });
  const probe = resolvedMode === 'seatbelt'
    ? (ctx.probe ?? probeSeatbelt)(binary, { env })
    : (ctx.probe ?? probeBwrap)(binary, { env });
  if (!probe.ok) refuseContainment(`${probe.reason}.`);

  const hiddenRoots = [...HIDDEN_ROOTS.filter((dir) => fsProbe.isDirectory(dir)), ...homeNames];
  const systemFiles = SYSTEM_FILES
    .map((file) => fsProbe.realpath(file))
    .filter((real) => path.posix.isAbsolute(real) && hiddenRoots.some((root) => isWithin(real, root)) && fsProbe.isFile(real));
  return Object.freeze({
    mode: /** @type {'bwrap' | 'seatbelt'} */ (resolvedMode),
    binary,
    version: probe.version,
    homeDir: home,
    realHome,
    homeNames: Object.freeze(homeNames),
    hiddenRoots: Object.freeze([...new Set(hiddenRoots)]),
    systemFiles: Object.freeze([...new Set(systemFiles)]),
    stateMounts: Object.freeze(stateMounts),
    configMounts: Object.freeze(configMounts),
    protectedMounts: Object.freeze(protectedMounts),
    protectedEmptyDirs: Object.freeze(protectedEmptyDirs),
    watchedFiles: Object.freeze(watchedFiles),
    credentialPaths: Object.freeze(credentialPaths),
    envKeys: Object.freeze([...layout.envKeys]),
  });
}

/**
 * Refuses a workspace or --add-dir directory that would undo the sandbox:
 * one that is or contains a hidden root, lies inside /run or /root, is the
 * home directory or an ancestor, or is, contains or lies inside a state,
 * configuration or credential location.
 *
 * @param {ContainmentPlan} plan
 * @param {string[]} dirs
 * @param {FsProbe} [fsProbe]
 */
export function assertWritableDirs(plan, dirs, fsProbe = HOST_FS) {
  const guarded = [
    ...plan.stateMounts.flatMap((m) => [m.dest, m.source]),
    ...plan.configMounts.flatMap((m) => [m.dest, m.source]),
    ...plan.protectedMounts.flatMap((m) => [m.dest, m.source]),
    ...plan.credentialPaths,
  ];
  for (const raw of dirs) {
    const norm = normalizeMountPath(raw);
    if (!path.posix.isAbsolute(norm)) fail(`Containment needs absolute workspace paths: ${raw}`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
    for (const dir of new Set([norm, resolveReal(norm, fsProbe)])) {
      /** @param {string} why */
      const refuse = (why) => fail(
        `--contain bwrap cannot make ${raw} writable: ${why}. Hint: Pass a project directory that holds no CLI state or credentials.`,
        EXIT.USAGE_ERROR,
        'USAGE_ERROR',
      );
      if (dir === '/') refuse('it is the filesystem root');
      const root = UNWRITABLE_ROOTS.find((r) => isWithin(r, dir));
      if (root) refuse(`it is or contains ${root}, which the sandbox hides`);
      const inside = NO_WORKSPACE_INSIDE.find((r) => isWithin(dir, r));
      if (inside) refuse(`it lies inside ${inside}, which the sandbox hides`);
      const home = plan.homeNames.find((h) => isWithin(h, dir));
      if (home) refuse(`it is or contains the home directory ${home}`);
      const hit = guarded.find((g) => isWithin(dir, g) || isWithin(g, dir));
      if (hit) refuse(`it overlaps ${hit}, which holds CLI state, configuration or credentials`);
    }
  }
}

/**
 * The directory to mount for a program the CLI needs. Inside the home
 * directory only the program's own package (node_modules/<package>) or the
 * file itself is mounted, never a whole ~/.local/bin or ~/bin. Elsewhere the
 * outermost node_modules for a package entry point (so hoisted dependencies
 * resolve) or the program's directory, unless that directory is a hidden
 * root, the root or an ancestor of the home directory.
 *
 * @param {string} real
 * @param {ContainmentPlan} plan
 */
function runtimeRoot(real, plan) {
  const insideHome = plan.homeNames.some((h) => isWithin(real, h));
  const parts = real.split('/');
  const nm = parts.indexOf('node_modules');
  if (nm > 0 && nm + 1 < parts.length - 1) {
    if (!insideHome) return parts.slice(0, nm + 1).join('/');
    const pkgEnd = parts[nm + 1].startsWith('@') ? nm + 3 : nm + 2;
    return pkgEnd < parts.length ? parts.slice(0, pkgEnd).join('/') : real;
  }
  if (insideHome) return real;
  const candidate = path.posix.dirname(real);
  const broad = candidate === '/'
    || plan.homeNames.some((h) => isWithin(h, candidate))
    || HIDDEN_ROOTS.includes(candidate)
    || plan.hiddenRoots.includes(candidate);
  return broad ? real : candidate;
}

/**
 * The environment a contained CLI gets: the allowlist, the CLI's own
 * variables, the ones the wrapper generated, and TMPDIR pointing at the
 * private /tmp. Test isolation keeps the test harness's own variables.
 *
 * @param {Record<string, string | undefined>} env
 * @param {Iterable<string>} extraKeys
 * @returns {Record<string, string>}
 */
export function containedEnv(env, extraKeys) {
  const extra = new Set(extraKeys);
  const testing = isTestIsolation(env);
  /** @type {Record<string, string>} */
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    const keep = ENV_ALLOWLIST.has(key) || key.startsWith('LC_') || extra.has(key)
      || (testing && (key === 'CLAUDE_AGY_TEST_ISOLATED' || key.startsWith('AGY_TEST_') || key.startsWith('FAKE_')));
    if (keep) out[key] = value;
  }
  out.TMPDIR = '/tmp';
  return out;
}

/**
 * @typedef {object} ContainOptions
 * @property {string[]} writableDirs
 * @property {string[]} [gitProtectPaths]  Repository git configuration to keep read-only.
 * @property {string[]} [gitHookDirs]      Directories git runs hooks from, read-only even when missing.
 */

/**
 * Read-only mounts for a program that lies inside a read-write state
 * directory (an install kept in the state directory): the
 * top-level entry of the state directory that holds it, so neither the
 * binary nor the links and libraries around it can be replaced for a later
 * run on the host. Checked by the name the program was started under and by
 * its real path.
 *
 * @param {string[]} names
 * @param {ContainmentPlan} plan
 * @param {FsProbe} fsProbe
 * @returns {Mount[]}
 */
function installMountsFor(names, plan, fsProbe) {
  /** @type {Mount[]} */
  const out = [];
  for (const name of names) {
    for (const m of plan.stateMounts) {
      const base = [m.dest, m.source].find((root) => isStrictlyInside(name, root));
      if (!base) continue;
      const top = path.posix.relative(base, name).split('/')[0];
      const dest = path.posix.join(m.dest, top);
      if (fsProbe.isLink(dest)) {
        refuseContainment(`The CLI ${name} is started through the link ${dest} (to ${fsProbe.realpath(dest)}) inside its writable state directory ${m.dest}; a contained agent could repoint the link at another program for a later run on the host. Start the CLI by its real path ${fsProbe.realpath(name)} (its binary variable or PATH), or replace the link with the directory it points to, to use containment.`);
      }
      if (fsProbe.exists(dest)) out.push({ source: resolveReal(dest, fsProbe), dest });
    }
  }
  return out;
}

/**
 * Maps a path git reported (git resolves the work tree's links) onto the
 * name the writable directory has in the sandbox, or null when it lies in
 * no writable directory.
 *
 * @param {string} p
 * @param {string[]} writableDirs
 * @param {FsProbe} fsProbe
 * @returns {{ dir: string, path: string } | null}
 */
function inWritableDir(p, writableDirs, fsProbe) {
  for (const dir of writableDirs) {
    for (const name of new Set([dir, normalizeMountPath(fsProbe.realpath(dir))])) {
      if (isStrictlyInside(p, name)) return { dir, path: path.posix.join(dir, path.posix.relative(name, p)) };
    }
  }
  return null;
}

/**
 * The repository's git controls inside the writable directories, by their
 * sandbox names: existing ones to mount read-only, and missing hooks
 * directories to cover with an empty read-only tmpfs (git on the host would
 * run whatever the agent put there). A control that is, or lies below, a
 * link inside a writable directory refuses the run: the agent could replace
 * the link, and a mount protects only its target. A linked .git/hooks is
 * the usual case; `git config core.hooksPath <dir>` names the same
 * directory without a link.
 *
 * @param {string[]} writableDirs
 * @param {{ gitProtectPaths?: string[], gitHookDirs?: string[] }} inv
 * @param {FsProbe} fsProbe
 */
function gitControlMounts(writableDirs, inv, fsProbe) {
  /** @type {string[]} */
  const gitProtectPaths = [];
  /** @type {string[]} */
  const gitProtectEmptyDirs = [];
  /**
   * @param {string} raw
   * @param {boolean} hookDir
   */
  const add = (raw, hookDir) => {
    const hit = inWritableDir(normalizeMountPath(raw), writableDirs, fsProbe);
    if (!hit) return;
    const link = linkBelow(hit.dir, hit.path, fsProbe);
    if (link) {
      refuseContainment(`The repository's git control ${hit.path} is reached through the link ${link} (to ${fsProbe.realpath(link)}) inside the writable directory ${hit.dir}; a contained agent could replace the link, and git on the host would then run what it put there. Replace the link with the directory or file it points to (for a linked .git/hooks, remove the link and run git config core.hooksPath <directory>) to use containment.`);
    }
    if (!hookDir || fsProbe.exists(hit.path)) gitProtectPaths.push(hit.path);
    else gitProtectEmptyDirs.push(hit.path);
  };
  for (const p of inv.gitProtectPaths ?? []) add(p, false);
  for (const p of inv.gitHookDirs ?? []) add(p, true);
  return { gitProtectPaths, gitProtectEmptyDirs };
}

/**
 * Refuses the spawn when a directory above a protected path, or protected CLI
 * configuration itself, became a link after the layout was planned, for
 * example through another run in the same workspace. bubblewrap follows a link
 * in a bind source, so it would mount the link's target read-write.
 *
 * bubblewrap resolves the sources itself a moment after this check, once its
 * process has started. A process outside this sandbox that can write to the
 * workspace or the state directory can still swap a directory in that time.
 *
 * @param {import('./bwrap-args.mjs').BwrapLayout} layout
 * @param {FsProbe} fsProbe
 */
function assertNoLinkedParents(layout, fsProbe) {
  const sources = [...layoutParentMounts(layout), ...layout.protectedMounts].map((m) => m.source);
  const link = [...sources, ...layout.protectedEmptyDirs].find((p) => fsProbe.isLink(p));
  if (link) {
    refuseContainment(`${link} is a link (to ${fsProbe.realpath(link)}) at or above a path the sandbox keeps read-only, inside a directory the agent can write. Replace the link with the directory or file it points to, and do not let another run change it, to use containment.`);
  }
}

/**
 * Wraps one spawn in bubblewrap. Programs are started by their real path,
 * because symlinks into the hidden home directory do not resolve inside.
 * The returned environment is what bubblewrap is started with and passes
 * on; values are not put on bwrap's command line, which other users can
 * read through /proc.
 *
 * @param {ContainmentPlan} plan
 * @param {SpawnInvocation & ContainOptions} inv
 * @param {FsProbe} [fsProbe]
 * @returns {ContainedSpawn}
 */
export function containInvocation(plan, inv, fsProbe = HOST_FS) {
  assertWritableDirs(plan, inv.writableDirs, fsProbe);
  const writableDirs = inv.writableDirs.map(normalizeMountPath);
  /** @type {string[]} */
  const runtimePaths = [];
  /** @type {string[]} */
  const programNames = [];
  /** @param {string} p */
  const mountProgram = (p) => {
    if (!path.posix.isAbsolute(p) || !fsProbe.isFile(p)) return p;
    const real = fsProbe.realpath(p);
    runtimePaths.push(runtimeRoot(real, plan));
    programNames.push(normalizeMountPath(p), real);
    return real;
  };
  const command = mountProgram(inv.command);
  const prefixArgs = inv.prefixArgs.map(mountProgram);
  for (const p of inv.runtimePaths ?? []) mountProgram(p);
  const readOnlyPaths = (inv.readOnlyPaths ?? []).filter((p) => path.posix.isAbsolute(p));
  const cwd = normalizeMountPath(inv.cwd);
  if (!writableDirs.some((dir) => isWithin(cwd, dir))) readOnlyPaths.push(cwd);
  const { gitProtectPaths, gitProtectEmptyDirs } = gitControlMounts(writableDirs, inv, fsProbe);
  const covered = [...plan.protectedMounts.map((m) => m.dest), ...plan.protectedEmptyDirs];
  const installMounts = installMountsFor(programNames, plan, fsProbe)
    .filter((m) => !covered.some((dest) => isWithin(m.dest, dest)));
  /** @type {import('./bwrap-args.mjs').BwrapLayout} */
  const layout = {
    hiddenRoots: [...plan.hiddenRoots],
    systemFiles: [...plan.systemFiles],
    stateMounts: [...plan.stateMounts],
    configMounts: [...plan.configMounts],
    runtimePaths,
    readOnlyPaths,
    writableDirs,
    protectedMounts: [...plan.protectedMounts],
    protectedEmptyDirs: [...plan.protectedEmptyDirs],
    installMounts,
    gitProtectPaths,
    gitProtectEmptyDirs,
    cwd,
  };
  const env = inv.env ? containedEnv(inv.env, [...plan.envKeys, ...(inv.keepEnv ?? [])]) : undefined;
  if (plan.mode === 'seatbelt') {
    const profile = buildSeatbeltProfile({
      writableDirs,
      stateDirs: plan.stateMounts.map((m) => m.dest),
      credentialPaths: plan.credentialPaths,
      protectedReadOnlyPaths: [
        ...plan.protectedMounts.map((m) => m.dest),
        ...plan.protectedEmptyDirs,
        ...plan.watchedFiles,
        ...gitProtectPaths,
        ...gitProtectEmptyDirs,
      ],
    });
    return {
      command: plan.binary,
      args: ['-p', profile, '--', command, ...prefixArgs, ...inv.args],
      env,
    };
  }
  const args = buildBwrapArgs(layout, [command, ...prefixArgs, ...inv.args]);
  assertNoLinkedParents(layout, fsProbe);
  return { command: plan.binary, args, env };
}

/**
 * Builds the spawn wrapper a transport applies, or null when the run is not
 * contained. The writable directories are checked here, before any spawn.
 *
 * @param {ContainmentPlan | null} plan
 * @param {string[]} writableDirs
 * @param {{ gitProtectPaths?: string[], gitHookDirs?: string[], fsProbe?: FsProbe }} [opts]
 * @returns {SpawnWrapper | null}
 */
export function createSpawnWrapper(plan, writableDirs, { gitProtectPaths = [], gitHookDirs = [], fsProbe = HOST_FS } = {}) {
  if (!plan) return null;
  assertWritableDirs(plan, writableDirs, fsProbe);
  // Refused here, before anything is spawned, rather than at the first spawn.
  gitControlMounts(writableDirs.map(normalizeMountPath), { gitProtectPaths, gitHookDirs }, fsProbe);
  return (inv) => containInvocation(plan, { ...inv, writableDirs, gitProtectPaths, gitHookDirs }, fsProbe);
}

/**
 * Protected configuration files that did not exist before the run and do
 * now. A contained run cannot mount a file that does not exist yet, so it
 * can create one; a later, uncontained run would load it.
 *
 * @param {ContainmentPlan | null} plan
 * @param {FsProbe} [fsProbe]
 * @returns {string[]}
 */
export function createdProtectedFiles(plan, fsProbe = HOST_FS) {
  if (!plan) return [];
  return plan.watchedFiles.filter((p) => fsProbe.exists(p));
}

/**
 * `provenance.containment` for the run envelope. `quarantined_config_files`
 * lists the configuration the run created and the wrapper moved aside;
 * `created_config_files` the configuration it created that could not be
 * moved and is still where the CLI loads it.
 *
 * @param {ContainmentPlan | null} plan
 * @param {{ createdConfigFiles?: string[], quarantinedConfigFiles?: { path: string, moved_to: string }[] }} [extra]
 */
export function containmentProvenance(plan, { createdConfigFiles = [], quarantinedConfigFiles = [] } = {}) {
  if (!plan) return { mode: 'off' };
  return {
    mode: plan.mode,
    binary: plan.binary,
    version: plan.version,
    network: 'shared',
    state_dirs: plan.stateMounts.map((m) => m.dest),
    ...(quarantinedConfigFiles.length > 0 ? { quarantined_config_files: quarantinedConfigFiles.map((q) => ({ ...q })) } : {}),
    ...(createdConfigFiles.length > 0 ? { created_config_files: [...createdConfigFiles] } : {}),
  };
}
