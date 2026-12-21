import assert from 'node:assert/strict';
import test from 'node:test';

import { buildBwrapArgs, layoutParentMounts } from '../scripts/lib/containment/bwrap-args.mjs';

const WS = '/home/dev/src/app';
const STATE = '/home/dev/.gemini';

/** @param {Partial<import('../scripts/lib/containment/bwrap-args.mjs').BwrapLayout>} layout */
function complete(layout) {
  return {
    hiddenRoots: [], systemFiles: [], stateMounts: [], configMounts: [], runtimePaths: [], readOnlyPaths: [], writableDirs: [],
    protectedMounts: [], protectedEmptyDirs: [], gitProtectPaths: [], cwd: WS, ...layout,
  };
}

/** @param {Partial<import('../scripts/lib/containment/bwrap-args.mjs').BwrapLayout>} layout */
function build(layout) {
  return buildBwrapArgs(complete(layout), ['/usr/bin/agy']);
}

/** The mounts after the read-write ones, without the program. @param {string[]} args @param {string} lastWritable */
function overlays(args, lastWritable) {
  return args.slice(args.lastIndexOf(lastWritable, args.indexOf(lastWritable) + 1) + 1, args.indexOf('--chdir'));
}

test('every directory above a protected git path is a mount point before the path is made read-only', () => {
  const args = build({
    writableDirs: [WS],
    gitProtectPaths: [`${WS}/.git/config`, `${WS}/.git/modules/lib/config`, `${WS}/lib/.gitattributes`],
  });
  assert.deepEqual(overlays(args, WS), [
    '--bind-try', `${WS}/.git`, `${WS}/.git`,
    '--bind-try', `${WS}/.git/modules`, `${WS}/.git/modules`,
    '--bind-try', `${WS}/.git/modules/lib`, `${WS}/.git/modules/lib`,
    '--bind-try', `${WS}/lib`, `${WS}/lib`,
    '--ro-bind-try', `${WS}/.git/config`, `${WS}/.git/config`,
    '--ro-bind-try', `${WS}/.git/modules/lib/config`, `${WS}/.git/modules/lib/config`,
    '--ro-bind-try', `${WS}/lib/.gitattributes`, `${WS}/lib/.gitattributes`,
  ]);
});

test('a missing directory above a covered hooks directory is created so that it can be a mount point', () => {
  const args = build({ writableDirs: [WS], gitProtectEmptyDirs: [`${WS}/tools/git/hooks`] });
  assert.deepEqual(overlays(args, WS), [
    '--dir', `${WS}/tools`, '--bind-try', `${WS}/tools`, `${WS}/tools`,
    '--dir', `${WS}/tools/git`, '--bind-try', `${WS}/tools/git`, `${WS}/tools/git`,
    '--perms', '0555', '--tmpfs', `${WS}/tools/git/hooks`, '--remount-ro', `${WS}/tools/git/hooks`,
  ]);
});

test('a directory above protected CLI configuration is mounted from the real state directory', () => {
  const real = '/home/dev/dotfiles/gemini';
  const args = build({
    stateMounts: [{ source: real, dest: STATE }],
    protectedMounts: [
      { source: `${real}/settings.json`, dest: `${STATE}/settings.json` },
      { source: `${real}/antigravity-cli/settings.json`, dest: `${STATE}/antigravity-cli/settings.json` },
    ],
  });
  assert.deepEqual(overlays(args, real), [
    STATE,
    '--bind-try', `${real}/antigravity-cli`, `${STATE}/antigravity-cli`,
    '--ro-bind-try', `${real}/settings.json`, `${STATE}/settings.json`,
    '--ro-bind-try', `${real}/antigravity-cli/settings.json`, `${STATE}/antigravity-cli/settings.json`,
  ]);
});

test('the parent mounts of a layout name every directory above a protected path by its source', () => {
  const real = '/home/dev/dotfiles/gemini';
  assert.deepEqual(layoutParentMounts(complete({
    stateMounts: [{ source: real, dest: STATE }],
    writableDirs: [`${WS}/lib`, WS],
    protectedMounts: [{ source: `${real}/a/b/settings.json`, dest: `${STATE}/a/b/settings.json` }],
    gitProtectPaths: [`${WS}/lib/.git/config`],
    gitProtectEmptyDirs: [`${WS}/.husky/_`],
  })), [
    { source: `${real}/a`, dest: `${STATE}/a` },
    { source: `${real}/a/b`, dest: `${STATE}/a/b` },
    { source: `${WS}/.husky`, dest: `${WS}/.husky` },
    { source: `${WS}/lib`, dest: `${WS}/lib` },
    { source: `${WS}/lib/.git`, dest: `${WS}/lib/.git` },
  ]);
});

test('a protected path at the top of a writable directory or outside all of them adds no mount point', () => {
  const args = build({ writableDirs: [WS], gitProtectPaths: [`${WS}/.git`, '/home/dev/src/app-two/.git/config'] });
  assert.deepEqual(overlays(args, WS), [
    '--ro-bind-try', `${WS}/.git`, `${WS}/.git`,
    '--ro-bind-try', '/home/dev/src/app-two/.git/config', '/home/dev/src/app-two/.git/config',
  ]);
});
