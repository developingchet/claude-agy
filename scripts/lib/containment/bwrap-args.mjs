// Turns a containment layout into a bubblewrap argument list. Pure: every
// path is decided by the caller, nothing here touches the filesystem.
//
// Mount order matters, because a later mount covers an earlier one:
//   1. the whole filesystem read-only, a fresh /dev and a /proc for the new
//      PID namespace;
//   2. empty tmpfs over the hidden roots (/tmp, /run, /home, /mnt, ... and
//      the home directory under every name it has), which hides other users'
//      files, Windows drives under WSL, service sockets such as
//      /run/docker.sock and the session D-Bus, and every credential in the
//      home directory;
//   3. system files those roots held that name resolution needs
//      (/etc/resolv.conf can point into /run or /mnt/wsl);
//   4. the CLI's state directories read-write and its configuration
//      directories read-only;
//   5. the CLI's own installation and the run's generated files read-only;
//   6. the workspace and --add-dir directories read-write;
//   7. every directory between a read-write mount and a path the next step
//      protects, bound onto itself: a mount stops a rename of the mounted
//      entry but not of the directories above it, and the agent could put a
//      directory of its own at the name of a renamed parent;
//   8. read-only overlays last, so nothing mounted before can make them
//      writable: the protected configuration inside the state directories
//      (an empty read-only tmpfs where a directory does not exist yet), the
//      CLI's installation where it lies inside a state directory, the
//      configuration directories again, and the repository's git
//      configuration, attributes and hooks directories (an empty read-only
//      tmpfs where a hooks directory does not exist yet).
// Paths keep their host names inside the sandbox, so the paths a CLI reports
// (tool calls, changed files, the ACP session cwd) need no translation.

import path from 'node:path';

// --unshare-all unshares the user, IPC, PID, network, UTS and cgroup
// namespaces; --share-net gives the network back because the CLI needs its
// API. In a new PID namespace the sandbox's first process is PID 1, so when
// bwrap dies (--die-with-parent, or the wrapper's process-group kill) the
// kernel kills every process inside, including ones that left the process
// group. --new-session keeps the sandbox from injecting input into a
// controlling terminal.
export const BWRAP_NAMESPACE_FLAGS = Object.freeze(['--unshare-all', '--share-net', '--die-with-parent', '--new-session']);

/**
 * A mount whose source (the real path) can differ from where the CLI looks
 * for it.
 *
 * @typedef {object} Mount
 * @property {string} source
 * @property {string} dest
 */

/**
 * @typedef {object} BwrapLayout
 * @property {string[]} hiddenRoots      Existing directories replaced by an empty tmpfs.
 * @property {string[]} systemFiles      Files below a hidden root mounted back read-only.
 * @property {Mount[]} stateMounts       The CLI's state, read-write when present.
 * @property {Mount[]} configMounts      Configuration directories, read-only when present.
 * @property {string[]} runtimePaths     The CLI's installation, read-only.
 * @property {string[]} readOnlyPaths    Generated files the run reads, read-only.
 * @property {string[]} writableDirs     Workspace and --add-dir directories, read-write.
 * @property {Mount[]} protectedMounts   Existing protected configuration, read-only over everything.
 * @property {string[]} protectedEmptyDirs  Missing protected directories, covered by an empty read-only tmpfs.
 * @property {Mount[]} [installMounts]  The CLI's installation inside a state directory, read-only.
 * @property {string[]} gitProtectPaths  Repository git configuration, read-only when present.
 * @property {string[]} [gitProtectEmptyDirs]  Missing hooks directories, covered by an empty read-only tmpfs.
 * @property {string} cwd                Working directory inside the sandbox.
 */

/**
 * Normal form of a mount path: no `.` or `..` segments, no trailing slash.
 *
 * @param {string} p
 * @returns {string}
 */
export function normalizeMountPath(p) {
  const norm = path.posix.normalize(p);
  return norm.length > 1 && norm.endsWith('/') ? norm.slice(0, -1) : norm;
}

/**
 * @param {string[]} paths
 * @returns {string[]}
 */
function unique(paths) {
  return [...new Set(paths.map(normalizeMountPath))];
}

/**
 * @param {Mount[]} mounts
 * @returns {Mount[]}
 */
function uniqueMounts(mounts) {
  const seen = new Map();
  for (const m of mounts) seen.set(normalizeMountPath(m.dest), { source: normalizeMountPath(m.source), dest: normalizeMountPath(m.dest) });
  return [...seen.values()];
}

/**
 * An empty read-only tmpfs over a directory that does not exist yet, so
 * nothing can be created there. bubblewrap creates the empty mount point on
 * the host.
 *
 * @param {string[]} args
 * @param {string} dir
 */
function emptyReadOnlyDir(args, dir) {
  args.push('--perms', '0555', '--tmpfs', dir, '--remount-ro', dir);
}

/**
 * The directories strictly between a read-write mount and the protected paths
 * below it, parents first. Each one becomes a mount point, so that renaming or
 * removing it fails with EBUSY.
 *
 * @param {Mount[]} writable
 * @param {string[]} protectedPaths
 * @returns {Mount[]}
 */
function parentMounts(writable, protectedPaths) {
  /** @type {Map<string, string>} */
  const found = new Map();
  for (const p of unique(protectedPaths)) {
    for (const m of writable) {
      if (!p.startsWith(`${m.dest}/`)) continue;
      for (let dir = path.posix.dirname(p); dir.length > m.dest.length; dir = path.posix.dirname(dir)) {
        found.set(dir, path.posix.join(m.source, path.posix.relative(m.dest, dir)));
      }
    }
  }
  return [...found].map(([dest, source]) => ({ source, dest })).sort((a, b) => (a.dest < b.dest ? -1 : 1));
}

/**
 * The parents of every protected path of a layout as mounts, parents first.
 *
 * @param {BwrapLayout} layout
 * @returns {Mount[]}
 */
export function layoutParentMounts(layout) {
  const overlaid = [...layout.protectedMounts, ...(layout.installMounts ?? []), ...layout.configMounts].map((m) => m.dest);
  return parentMounts(writableMounts(layout), [...overlaid, ...layout.gitProtectPaths, ...emptyOverlays(layout)]);
}

/** @param {BwrapLayout} layout @returns {Mount[]} */
function writableMounts(layout) {
  return [...uniqueMounts(layout.stateMounts), ...unique(layout.writableDirs).map((dir) => ({ source: dir, dest: dir }))];
}

/** @param {BwrapLayout} layout */
function emptyOverlays(layout) {
  return [...layout.protectedEmptyDirs, ...(layout.gitProtectEmptyDirs ?? [])];
}

/**
 * @param {BwrapLayout} layout
 * @param {string[]} program  Command and arguments to run inside.
 * @returns {string[]}
 */
export function buildBwrapArgs(layout, program) {
  const args = [...BWRAP_NAMESPACE_FLAGS, '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc'];
  for (const dir of unique(layout.hiddenRoots)) args.push('--tmpfs', dir);
  for (const file of unique(layout.systemFiles)) args.push('--ro-bind-try', file, file);
  for (const m of uniqueMounts(layout.stateMounts)) args.push('--bind-try', m.source, m.dest);
  for (const m of uniqueMounts(layout.configMounts)) args.push('--ro-bind-try', m.source, m.dest);
  for (const p of unique([...layout.runtimePaths, ...layout.readOnlyPaths])) args.push('--ro-bind', p, p);
  for (const dir of unique(layout.writableDirs)) args.push('--bind', dir, dir);
  const aboveEmptyDirs = new Set(parentMounts(writableMounts(layout), emptyOverlays(layout)).map((m) => m.dest));
  for (const m of layoutParentMounts(layout)) {
    // bubblewrap creates the mount point of an empty overlay with its missing
    // parents; creating them here lets the bind find them.
    if (aboveEmptyDirs.has(m.dest)) args.push('--dir', m.dest);
    args.push('--bind-try', m.source, m.dest);
  }
  for (const m of uniqueMounts(layout.protectedMounts)) args.push('--ro-bind-try', m.source, m.dest);
  for (const dir of unique(layout.protectedEmptyDirs)) emptyReadOnlyDir(args, dir);
  for (const m of uniqueMounts(layout.installMounts ?? [])) args.push('--ro-bind', m.source, m.dest);
  for (const m of uniqueMounts(layout.configMounts)) args.push('--ro-bind-try', m.source, m.dest);
  for (const p of unique(layout.gitProtectPaths)) args.push('--ro-bind-try', p, p);
  for (const dir of unique(layout.gitProtectEmptyDirs ?? [])) emptyReadOnlyDir(args, dir);
  args.push('--chdir', layout.cwd, '--', ...program);
  return args;
}
