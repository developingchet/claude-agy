import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CliError, EXIT } from '../scripts/lib/cli.mjs';
import { killNeedsStartTime } from '../scripts/lib/cmd-kill.mjs';
import { BWRAP_NAMESPACE_FLAGS, buildBwrapArgs, normalizeMountPath } from '../scripts/lib/containment/bwrap-args.mjs';
import { captureRunRepoGuard, changedGitControls, gitHookDirs, gitProtectPaths, hardenedGitRunner } from '../scripts/lib/containment/git-guard.mjs';
import {
  HOST_FS,
  assertWritableDirs,
  containInvocation,
  containedEnv,
  containmentProvenance,
  createSpawnWrapper,
  createdProtectedFiles,
  prepareContainment,
} from '../scripts/lib/containment/index.mjs';
import { QUARANTINE_MARKER, quarantineCreatedConfig } from '../scripts/lib/containment/quarantine.mjs';
import { probeBwrap, resolveBwrapBinary } from '../scripts/lib/containment/resolve.mjs';
import { CREDENTIAL_PATHS, cliStateLayout, otherCliStatePaths } from '../scripts/lib/containment/state-dirs.mjs';
import { snapshotGitWorkspace } from '../scripts/lib/git-snapshot.mjs';
import { verifyContainment } from '../scripts/lib/orchestrate/task.mjs';
import { runVerifyCommand } from '../scripts/lib/orchestrate/verify.mjs';
import { loadPluginUserConfig } from '../scripts/lib/plugin-config.mjs';
import { parseRunArgs } from '../scripts/lib/run-args.mjs';
import { collectChangedFiles } from '../scripts/lib/run-output.mjs';
import { applyPluginDefaults } from '../scripts/lib/run-preflight.mjs';
import { runAgyTurn } from '../scripts/lib/turn.mjs';
import {
  AGY_WRAPPER,
  FAKE_AGY,
  initGitRepo,
  makeTempDir,
  removeTempDir,
  runGit,
  runWrapperAsync,
  withTempDir,
  writePromptFile,
} from './helpers/agy-harness.mjs';
import { initRepoWithSubmodule, markerFilterCommand, plantSubmoduleFilter, submoduleFileToucher } from './helpers/git-submodule.mjs';

const PLAN = Object.freeze({
  mode: /** @type {const} */ ('bwrap'),
  binary: '/usr/bin/bwrap',
  version: '0.11.1',
  homeDir: '/home/dev',
  realHome: '/home/dev',
  homeNames: ['/home/dev'],
  hiddenRoots: ['/tmp', '/run', '/mnt', '/home', '/home/dev'],
  systemFiles: ['/mnt/wsl/resolv.conf'],
  stateMounts: [{ source: '/home/dev/.gemini', dest: '/home/dev/.gemini' }],
  configMounts: [],
  protectedMounts: [{ source: '/home/dev/.gemini/config', dest: '/home/dev/.gemini/config' }],
  protectedEmptyDirs: ['/home/dev/.gemini/commands'],
  watchedFiles: ['/home/dev/.gemini/trustedFolders.json'],
  credentialPaths: ['/home/dev/.ssh', '/home/dev/.aws', '/home/dev/.codex'],
  envKeys: [],
});

function fakeFs(files, links = {}, dirs = []) {
  return {
    realpath: (p) => links[p] ?? p,
    isFile: (p) => files.includes(p) || Object.prototype.hasOwnProperty.call(links, p),
    isDirectory: (p) => dirs.includes(p),
    exists: (p) => files.includes(p) || dirs.includes(p) || Object.prototype.hasOwnProperty.call(links, p),
    isLink: (p) => Object.prototype.hasOwnProperty.call(links, p),
  };
}

function isContainmentRefusal(err) {
  return err instanceof CliError && err.exitCode === EXIT.AUTO_UNAVAILABLE && err.status === 'CONTAINMENT_UNAVAILABLE';
}

function isUsageError(err) {
  return err instanceof CliError && err.exitCode === EXIT.USAGE_ERROR;
}

const okProbe = () => ({ ok: true, version: '0.11.1', reason: null });
const LINUX = { platform: 'linux', wsl: { isWsl: false, wslVersion: null }, resolveBinary: () => '/usr/bin/bwrap', probe: okProbe };

function prepare(profile, env = {}, fsProbe = fakeFs([], {}, ['/home/dev', '/tmp', '/run', '/home']), extra = {}) {
  return prepareContainment({ mode: 'bwrap', profile, env, homeDir: '/home/dev', realHome: '/home/dev', fsProbe, ...LINUX, ...extra });
}

function withTempDirSync(fn) {
  const dir = makeTempDir();
  try { return fn(dir); } finally { removeTempDir(dir); }
}

// ---------------------------------------------------------------------------
// The invocation builder
// ---------------------------------------------------------------------------

test('containInvocation mounts in a fixed order with read-only overlays after the writable directories', () => {
  const pkgEntry = '/home/dev/.npm-global/lib/node_modules/agy-cli/dist/main.mjs';
  const fsProbe = fakeFs(['/usr/bin/node', pkgEntry]);
  const res = containInvocation(PLAN, {
    command: '/usr/bin/node',
    prefixArgs: [pkgEntry],
    args: ['--output-format', 'stream-json'],
    cwd: '/home/dev/src/app',
    env: { PATH: '/usr/bin', HOME: '/home/dev', GITHUB_TOKEN: 'secret' },
    writableDirs: ['/home/dev/src/app', '/home/dev/src/lib'],
    readOnlyPaths: ['/tmp/claude-agy-settings-x'],
    gitProtectPaths: ['/home/dev/src/app/.git/config', '/home/dev/elsewhere/.git/config'],
  }, fsProbe);
  assert.equal(res.command, '/usr/bin/bwrap');
  assert.deepEqual(res.args, [
    ...BWRAP_NAMESPACE_FLAGS,
    '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
    '--tmpfs', '/tmp', '--tmpfs', '/run', '--tmpfs', '/mnt', '--tmpfs', '/home', '--tmpfs', '/home/dev',
    '--ro-bind-try', '/mnt/wsl/resolv.conf', '/mnt/wsl/resolv.conf',
    '--bind-try', '/home/dev/.gemini', '/home/dev/.gemini',
    '--ro-bind', '/usr/bin', '/usr/bin',
    '--ro-bind', '/home/dev/.npm-global/lib/node_modules/agy-cli', '/home/dev/.npm-global/lib/node_modules/agy-cli',
    '--ro-bind', '/tmp/claude-agy-settings-x', '/tmp/claude-agy-settings-x',
    '--bind', '/home/dev/src/app', '/home/dev/src/app',
    '--bind', '/home/dev/src/lib', '/home/dev/src/lib',
    '--bind-try', '/home/dev/src/app/.git', '/home/dev/src/app/.git',
    '--ro-bind-try', '/home/dev/.gemini/config', '/home/dev/.gemini/config',
    '--perms', '0555', '--tmpfs', '/home/dev/.gemini/commands', '--remount-ro', '/home/dev/.gemini/commands',
    '--ro-bind-try', '/home/dev/src/app/.git/config', '/home/dev/src/app/.git/config',
    '--chdir', '/home/dev/src/app',
    '--',
    '/usr/bin/node', pkgEntry, '--output-format', 'stream-json',
  ]);
  assert.deepEqual(res.env, { PATH: '/usr/bin', HOME: '/home/dev', TMPDIR: '/tmp' });
  assert.ok(!res.args.includes('--setenv'), 'environment values never go on the bwrap command line');
});

test('containInvocation starts a symlinked binary by its real path and mounts only the file inside the home directory', () => {
  const fsProbe = fakeFs([], { '/home/dev/.local/bin/agy': '/home/dev/.local/share/agy/1.5/agy' });
  const res = containInvocation(PLAN, {
    command: '/home/dev/.local/bin/agy', prefixArgs: [], args: ['acp'], cwd: '/tmp/claude-agy-acp-1', writableDirs: ['/home/dev/w'],
  }, fsProbe);
  const joined = res.args.join(' ');
  assert.equal(res.args[res.args.indexOf('--') + 1], '/home/dev/.local/share/agy/1.5/agy');
  assert.ok(joined.includes('--ro-bind /home/dev/.local/share/agy/1.5/agy /home/dev/.local/share/agy/1.5/agy'));
  assert.ok(!joined.includes('--ro-bind /home/dev/.local/share/agy/1.5 '), 'no directory under the home directory is mounted for a program');
  assert.ok(!joined.includes('/home/dev/.local/bin '), 'a ~/.local/bin is never mounted whole');
  assert.ok(joined.includes('--ro-bind /tmp/claude-agy-acp-1 /tmp/claude-agy-acp-1'));
  assert.equal(res.args[res.args.indexOf('--chdir') + 1], '/tmp/claude-agy-acp-1');
  assert.equal(res.env, undefined, 'no environment was given, none is made up');
});

test('containInvocation mounts a program outside the home directory by its directory, and one in /tmp as a file', () => {
  const fsProbe = fakeFs(['/opt/agy/bin/agy', '/tmp/tool.mjs', '/usr/lib/node_modules/some-cli/bin/cli.js']);
  const res = containInvocation(PLAN, {
    command: '/opt/agy/bin/agy', prefixArgs: [], args: [], cwd: '/home/dev/w', writableDirs: ['/home/dev/w'],
    runtimePaths: ['/tmp/tool.mjs', '/usr/lib/node_modules/some-cli/bin/cli.js', '--workspace', 'relative/file'],
  }, fsProbe);
  const joined = res.args.join(' ');
  assert.ok(joined.includes('--ro-bind /opt/agy/bin /opt/agy/bin'));
  assert.ok(joined.includes('--ro-bind /tmp/tool.mjs /tmp/tool.mjs'));
  assert.ok(joined.includes('--ro-bind /usr/lib/node_modules /usr/lib/node_modules'));
  assert.ok(!joined.includes('--ro-bind /tmp /tmp'));
  assert.ok(!joined.includes('--ro-bind /home/dev/w /home/dev/w'), 'a cwd inside the workspace needs no extra mount');
});

test('buildBwrapArgs drops duplicate mounts', () => {
  const args = buildBwrapArgs({
    hiddenRoots: ['/tmp', '/tmp/'], systemFiles: [], stateMounts: [], configMounts: [], runtimePaths: ['/opt/agy'],
    readOnlyPaths: ['/opt/agy'], writableDirs: ['/w', '/w/'], protectedMounts: [], protectedEmptyDirs: [], gitProtectPaths: [], cwd: '/w',
  }, ['/opt/agy/agy']);
  assert.equal(args.filter((a) => a === '--tmpfs').length, 1);
  assert.equal(args.filter((a) => a === '--bind').length, 1);
  assert.equal(args.filter((a) => a === '--ro-bind').length, 2, 'the root and /opt/agy');
});

// ---------------------------------------------------------------------------
// Host checks
// ---------------------------------------------------------------------------

test('prepareContainment refuses Windows, macOS and WSL1 with exit 17', () => {
  const base = { mode: 'bwrap', profile: 'agy', env: {}, homeDir: '/home/dev', realHome: '/home/dev', resolveBinary: () => '/usr/bin/bwrap', probe: okProbe };
  assert.throws(() => prepareContainment({ ...base, platform: 'win32', homeDir: 'C:\\Users\\dev' }), isContainmentRefusal);
  assert.throws(() => prepareContainment({ ...base, platform: 'darwin' }), isContainmentRefusal);
  assert.throws(
    () => prepareContainment({ ...base, platform: 'linux', wsl: { isWsl: true, wslVersion: 1 } }),
    (err) => isContainmentRefusal(err) && /WSL1/.test(err.message),
  );
});

test('prepareContainment refuses a host without bwrap or without user namespaces', () => {
  assert.throws(
    () => prepare('agy', { CLAUDE_AGY_TEST_ISOLATED: '1', AGY_TEST_BWRAP_DIRS: '/nonexistent-bin-dir' }, undefined, { resolveBinary: undefined }),
    (err) => isContainmentRefusal(err) && /no bwrap executable was found/.test(err.message),
  );
  assert.throws(
    () => prepare('agy', {}, undefined, {
      probe: () => ({ ok: false, version: '0.11.1', reason: 'bubblewrap could not create its namespaces on this host: bwrap: setting up uid map: Permission denied' }),
    }),
    (err) => isContainmentRefusal(err) && /uid map/.test(err.message) && /--contain off/.test(err.message),
  );
});

test('prepareContainment returns no plan for off, rejects docker, and fixes the layout for bwrap', () => {
  assert.equal(prepareContainment({ mode: 'off', profile: 'agy', env: {}, homeDir: '/home/dev', platform: 'win32' }), null);
  assert.throws(
    () => prepareContainment({ mode: 'docker', profile: 'agy', env: {}, homeDir: '/home/dev', platform: 'linux' }),
    (err) => isUsageError(err) && /Docker containment is not supported/.test(err.message),
  );
  const plan = prepare('agy', {}, {
    realpath: (p) => (p === '/etc/resolv.conf' ? '/mnt/wsl/resolv.conf' : p),
    isFile: (p) => p === '/mnt/wsl/resolv.conf' || p === '/etc/hosts',
    isDirectory: (p) => ['/tmp', '/run', '/mnt', '/home', '/home/dev', '/home/dev/.gemini'].includes(p),
    exists: (p) => ['/home/dev', '/home/dev/.gemini', '/home/dev/.gemini/settings.json', '/etc/resolv.conf', '/mnt/wsl/resolv.conf'].includes(p),
    isLink: (p) => p === '/etc/resolv.conf',
  }, { wsl: { isWsl: true, wslVersion: 2 } });
  assert.ok(plan);
  assert.deepEqual([...plan.hiddenRoots], ['/tmp', '/run', '/mnt', '/home', '/home/dev']);
  assert.deepEqual([...plan.systemFiles], ['/mnt/wsl/resolv.conf']);
  assert.deepEqual(plan.stateMounts.map((m) => m.dest), ['/home/dev/.gemini']);
  assert.deepEqual(plan.protectedMounts.map((m) => m.dest), ['/home/dev/.gemini/settings.json']);
  assert.ok(plan.protectedEmptyDirs.includes('/home/dev/.gemini/commands'));
  assert.ok(plan.watchedFiles.includes('/home/dev/.gemini/antigravity-cli/settings.json'));
  assert.deepEqual([...plan.envKeys], []);
  assert.deepEqual(containmentProvenance(plan), {
    mode: 'bwrap', binary: '/usr/bin/bwrap', version: '0.11.1', network: 'shared', state_dirs: ['/home/dev/.gemini'],
  });
  assert.deepEqual(containmentProvenance(null), { mode: 'off' });
});

// C1: the state directory is AGY's ~/.gemini; a link there cannot carry the mount elsewhere.
test('a state directory must resolve strictly inside the real home and to no credential location', () => {
  for (const [target, pattern] of [
    ['/srv/shared/gemini', /resolves to \/srv\/shared\/gemini, outside the home directory/],
    ['/home/dev', /resolves to \/home\/dev, outside the home directory/],
    ['/home/dev/.ssh/gemini', /overlaps the credential location \/home\/dev\/\.ssh/],
    ['/home/dev/.config', /overlaps the credential location \/home\/dev\/\.config\/gh/],
    ['/home/dev/.codex', /overlaps the credential location \/home\/dev\/\.codex/],
  ]) {
    const homeFs = fakeFs([], { '/home/dev/.gemini': target }, ['/home/dev', '/home/dev/.gemini']);
    assert.throws(() => prepare('agy', {}, homeFs), (err) => isContainmentRefusal(err) && pattern.test(err.message), target);
  }
  // HOME pointing somewhere other than the account's home cannot carry state in.
  const homeFs = fakeFs([], {}, ['/home/dev']);
  assert.throws(
    () => prepareContainment({ mode: 'bwrap', profile: 'agy', env: {}, homeDir: '/tmp/fakehome', realHome: '/home/dev', fsProbe: homeFs, ...LINUX }),
    (err) => isContainmentRefusal(err) && /outside the home directory/.test(err.message),
  );
});

test('verify commands mount no CLI state and treat AGY\'s state directory as a credential', () => {
  const plan = prepare('verify');
  assert.deepEqual(plan.stateMounts, []);
  assert.ok(plan.credentialPaths.includes('/home/dev/.gemini'));
  assert.equal(prepare('agy').credentialPaths.includes('/home/dev/.gemini'), false);
  for (const rel of ['.codex', '.copilot', '.local/share/opencode']) {
    assert.ok(plan.credentialPaths.includes(`/home/dev/${rel}`), rel);
  }
});

test('protected configuration reached through a link in the writable state directory is refused with a remedy, wherever the link points', () => {
  const dirs = ['/home/dev', '/home/dev/.gemini'];
  for (const [links, link] of [
    // A dotfiles manager's link out of the state directory.
    [{ '/home/dev/.gemini/settings.json': '/home/dev/dotfiles/settings.json' }, '/home/dev/.gemini/settings.json'],
    // A link to another file in the state directory: the agent can still replace it.
    [{ '/home/dev/.gemini/settings.json': '/home/dev/.gemini/settings.real.json' }, '/home/dev/.gemini/settings.json'],
    // A dangling link where a protected directory is missing.
    [{ '/home/dev/.gemini/skills': '/home/dev/.gemini/skills.gone' }, '/home/dev/.gemini/skills'],
    // A linked directory above a protected file that does not exist yet.
    [{ '/home/dev/.gemini/antigravity-cli': '/home/dev/dotfiles/agy' }, '/home/dev/.gemini/antigravity-cli'],
  ]) {
    assert.throws(
      () => prepare('agy', {}, fakeFs([], links, dirs)),
      (err) => isContainmentRefusal(err) && err.message.includes(`through the link ${link} (to ${links[link]})`)
        && /Replace the link with a copy of what it points to/.test(err.message),
      link,
    );
  }
});

// C9: the home directory is hidden under every name and the account's home decides.
test('the home directory is hidden by its real path and the account home as well as by HOME', () => {
  const fsProbe = fakeFs([], { '/home/dev': '/data/users/dev' }, ['/home', '/home/dev', '/data/users/dev']);
  const plan = prepareContainment({ mode: 'bwrap', profile: 'agy', env: {}, homeDir: '/home/dev', realHome: '/home/dev', fsProbe, ...LINUX });
  assert.ok(plan.hiddenRoots.includes('/home/dev'));
  assert.ok(plan.hiddenRoots.includes('/data/users/dev'));
  assert.equal(plan.realHome, '/data/users/dev');
  assert.deepEqual(plan.stateMounts, [{ source: '/data/users/dev/.gemini', dest: '/home/dev/.gemini' }]);
});

// C2: writable directories cannot re-expose what the sandbox hides.
test('writable directories that overlap hidden roots, state, configuration or credentials are refused', () => {
  const fsProbe = fakeFs([], { '/home/dev/ws-link': '/home/dev/.aws' }, ['/home/dev']);
  for (const dir of [
    '/', '/home/dev', '/home', '/run', '/tmp', '/mnt', '/run/user/1000/proj', '/root/proj',
    '/home/dev/.ssh', '/home/dev/.aws/sub', '/home/dev/.gemini', '/home/dev/.gemini/config', '/home/dev/.codex', '/home/dev/ws-link',
  ]) {
    assert.throws(() => assertWritableDirs(PLAN, [dir], fsProbe), isUsageError, dir);
  }
  assert.doesNotThrow(() => assertWritableDirs(PLAN, ['/home/dev/src/app', '/tmp/claude-agy-iso-1', '/mnt/d/repo'], fsProbe));
  assert.throws(
    () => containInvocation(PLAN, { command: '/usr/bin/agy', prefixArgs: [], args: [], cwd: 'w', writableDirs: ['w'] }, fakeFs([])),
    isUsageError,
  );
});

// C6: configuration that does not exist yet.
test('missing protected directories get an empty read-only tmpfs and created protected files are reported', () => {
  const existing = ['/home/dev', '/home/dev/.gemini', '/home/dev/.gemini/config'];
  const plan = prepare('agy', {}, fakeFs([], {}, existing));
  assert.deepEqual(plan.protectedMounts.map((m) => m.dest), ['/home/dev/.gemini/config']);
  for (const dir of ['commands', 'extensions', 'policies', 'skills', 'agents']) {
    assert.ok(plan.protectedEmptyDirs.includes(`/home/dev/.gemini/${dir}`), dir);
  }
  for (const file of ['settings.json', 'trustedFolders.json', 'antigravity-cli/mcp_config.json', 'GEMINI.md']) {
    assert.ok(plan.watchedFiles.includes(`/home/dev/.gemini/${file}`), file);
  }
  const after = fakeFs([], {}, [...existing, '/home/dev/.gemini/trustedFolders.json']);
  assert.deepEqual(createdProtectedFiles(plan, after), ['/home/dev/.gemini/trustedFolders.json']);
  assert.deepEqual(
    containmentProvenance(plan, { createdConfigFiles: ['/home/dev/.gemini/trustedFolders.json'] }).created_config_files,
    ['/home/dev/.gemini/trustedFolders.json'],
  );
  assert.deepEqual(createdProtectedFiles(null), []);
  const moved = { path: '/home/dev/.gemini/GEMINI.md', moved_to: `/home/dev/.gemini/GEMINI.md${QUARANTINE_MARKER}20261207T101530Z-a1b2c3` };
  assert.deepEqual(containmentProvenance(plan, { quarantinedConfigFiles: [moved] }).quarantined_config_files, [moved]);
  assert.equal(containmentProvenance(plan).quarantined_config_files, undefined);
});

function quarantineFs(entries) {
  const state = new Map(Object.entries(entries));
  const calls = [];
  return {
    state,
    calls,
    fsApi: {
      kind: (p) => state.get(p) ?? null,
      rename: (from, to) => {
        calls.push(['rename', from, to]);
        if (!state.has(from)) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
        if (from.endsWith('busy.json')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        state.set(to, state.get(from));
        for (const key of [...state.keys()]) if (key === from || key.startsWith(`${from}/`)) state.delete(key);
      },
      chmod: (p, mode) => calls.push(['chmod', p, mode]),
    },
  };
}

const QPLAN = {
  stateMounts: [{ source: '/data/dev/.gemini', dest: '/home/dev/.gemini' }],
  watchedFiles: [
    '/home/dev/.gemini/settings.json',
    '/home/dev/.gemini/GEMINI.md',
    '/home/dev/.gemini/antigravity-cli/settings.json',
    '/home/dev/.gemini/antigravity-cli/mcp_config.json',
    '/home/dev/.gemini/.env',
  ],
};
const QOPTS = { now: new Date('2026-12-07T10:15:30.123Z'), randomHex: () => 'a1b2c3' };

test('a protected file the contained run created is renamed aside, owner-only and unread', () => {
  const { fsApi, calls, state } = quarantineFs({
    '/home/dev/.gemini/settings.json': 'file',
    '/home/dev/.gemini/antigravity-cli': 'dir',
    '/home/dev/.gemini/antigravity-cli/mcp_config.json': 'file',
  });
  const res = quarantineCreatedConfig(QPLAN, { fsApi, ...QOPTS });
  const suffix = `${QUARANTINE_MARKER}20261207T101530Z-a1b2c3`;
  assert.deepEqual(res, {
    quarantined: [
      { path: '/home/dev/.gemini/settings.json', moved_to: `/home/dev/.gemini/settings.json${suffix}` },
      { path: '/home/dev/.gemini/antigravity-cli/mcp_config.json', moved_to: `/home/dev/.gemini/antigravity-cli/mcp_config.json${suffix}` },
    ],
    failed: [],
  });
  assert.equal(state.has('/home/dev/.gemini/settings.json'), false, 'nothing is left where the CLI loads it');
  assert.deepEqual(calls.filter((c) => c[0] === 'chmod'), [
    ['chmod', `/home/dev/.gemini/settings.json${suffix}`, 0o600],
    ['chmod', `/home/dev/.gemini/antigravity-cli/mcp_config.json${suffix}`, 0o600],
  ]);
  assert.deepEqual(quarantineCreatedConfig(null), { quarantined: [], failed: [] });
});

test('a directory the run turned into a link is moved aside instead of the file it leads to', () => {
  const { fsApi, calls } = quarantineFs({
    '/home/dev/.gemini/antigravity-cli': 'link',
    '/home/dev/.gemini/antigravity-cli/settings.json': 'file',
    '/home/dev/.gemini/antigravity-cli/mcp_config.json': 'file',
  });
  const res = quarantineCreatedConfig(QPLAN, { fsApi, ...QOPTS });
  assert.deepEqual(res.quarantined.map((q) => q.path), ['/home/dev/.gemini/antigravity-cli'], 'the link is moved once');
  assert.deepEqual(calls.filter((c) => c[0] === 'chmod'), [], 'a moved link keeps its mode, so chmod never follows it');
});

test('a created file already moved by a concurrent run is skipped, one that cannot be moved is reported in place', () => {
  const { fsApi } = quarantineFs({ '/home/dev/.gemini/.env': 'file', '/home/dev/.gemini/GEMINI.md': 'link' });
  fsApi.rename = (from) => {
    throw Object.assign(new Error('x'), { code: from.endsWith('.env') ? 'ENOENT' : 'EACCES' });
  };
  assert.deepEqual(quarantineCreatedConfig(QPLAN, { fsApi, ...QOPTS }), {
    quarantined: [],
    failed: [{ path: '/home/dev/.gemini/GEMINI.md', error: 'EACCES' }],
  });
});

test('the quarantine name never replaces an existing entry', () => {
  const taken = `/home/dev/.gemini/settings.json${QUARANTINE_MARKER}20261207T101530Z-000000`;
  const { fsApi } = quarantineFs({ '/home/dev/.gemini/settings.json': 'file', [taken]: 'file' });
  const names = ['000000', 'ffffff'];
  const res = quarantineCreatedConfig(QPLAN, { fsApi, now: QOPTS.now, randomHex: () => names.shift() });
  assert.equal(res.quarantined[0].moved_to, `/home/dev/.gemini/settings.json${QUARANTINE_MARKER}20261207T101530Z-ffffff`);
});

test('a created protected file on disk is renamed with its content untouched', () => {
  withTempDirSync((dir) => {
    const state = path.join(dir, 'state').replace(/\\/g, '/');
    fs.mkdirSync(state);
    const file = `${state}/config.toml`;
    fs.writeFileSync(file, 'model = "x"\n', { mode: 0o644 });
    const res = quarantineCreatedConfig({ stateMounts: [{ source: state, dest: state }], watchedFiles: [file, `${state}/hooks.json`] });
    assert.equal(res.failed.length, 0);
    assert.equal(res.quarantined.length, 1);
    assert.equal(fs.existsSync(file), false);
    const moved = res.quarantined[0].moved_to;
    assert.ok(path.basename(moved).startsWith(`config.toml${QUARANTINE_MARKER}`), moved);
    assert.equal(fs.readFileSync(moved, 'utf8'), 'model = "x"\n');
    if (process.platform !== 'win32') assert.equal(fs.statSync(moved).mode & 0o777, 0o600);
  });
});

test('a hooks directory inside the workspace is read-only, and one that does not exist gets an empty read-only tmpfs', () => {
  const fsProbe = fakeFs(['/usr/bin/agy'], {}, ['/home/dev/src/app/.githooks']);
  const res = containInvocation(PLAN, {
    command: '/usr/bin/agy', prefixArgs: [], args: [], cwd: '/home/dev/src/app', writableDirs: ['/home/dev/src/app'],
    gitProtectPaths: ['/home/dev/src/app/.git/config'],
    gitHookDirs: ['/home/dev/src/app/.git/hooks', '/home/dev/src/app/.githooks', '/home/dev/main/.git/hooks'],
  }, fsProbe);
  const tail = res.args.slice(res.args.indexOf('--bind'));
  assert.deepEqual(tail.slice(tail.indexOf('/home/dev/src/app/.git/config') - 1, tail.indexOf('--chdir')), [
    '--ro-bind-try', '/home/dev/src/app/.git/config', '/home/dev/src/app/.git/config',
    '--ro-bind-try', '/home/dev/src/app/.githooks', '/home/dev/src/app/.githooks',
    '--perms', '0555', '--tmpfs', '/home/dev/src/app/.git/hooks', '--remount-ro', '/home/dev/src/app/.git/hooks',
  ]);
  assert.ok(!res.args.includes('/home/dev/main/.git/hooks'), 'a hooks directory outside the writable directories is already read-only');
});

test('a CLI started through a link at the top of its writable state directory is refused with its real path as the remedy', () => {
  const plan = { ...PLAN, stateMounts: [{ source: '/home/dev/.gemini', dest: '/home/dev/.gemini' }], protectedMounts: [], protectedEmptyDirs: [] };
  const real = '/home/dev/.gemini/packages/agy/releases/1/bin/agy';
  const fsProbe = fakeFs([real], {
    '/home/dev/.gemini/bin': '/home/dev/.gemini/packages/agy/current/bin',
    '/home/dev/.gemini/bin/agy': real,
  }, ['/home/dev/.gemini/packages']);
  assert.throws(
    () => containInvocation(plan, { command: '/home/dev/.gemini/bin/agy', prefixArgs: [], args: [], cwd: '/home/dev/w', writableDirs: ['/home/dev/w'] }, fsProbe),
    (err) => isContainmentRefusal(err) && err.message.includes('started through the link /home/dev/.gemini/bin')
      && err.message.includes(`Start the CLI by its real path ${real}`),
  );
  assert.doesNotThrow(() => containInvocation(plan, { command: real, prefixArgs: [], args: [], cwd: '/home/dev/w', writableDirs: ['/home/dev/w'] }, fsProbe));
});

test('a linked hooks directory or .git inside the workspace refuses the run before anything is spawned', () => {
  const ws = '/home/dev/src/app';
  for (const [opts, link] of [
    [{ gitHookDirs: [`${ws}/.git/hooks`] }, `${ws}/.git/hooks`],
    [{ gitHookDirs: [`${ws}/.husky/_`] }, `${ws}/.husky`],
    [{ gitProtectPaths: [`${ws}/.git`] }, `${ws}/.git`],
  ]) {
    const fsProbe = fakeFs([], { [link]: '/home/dev/shared/hooks' }, [ws, `${ws}/.git`].filter((d) => d !== link));
    assert.throws(
      () => createSpawnWrapper(PLAN, [ws], { ...opts, fsProbe }),
      (err) => isContainmentRefusal(err) && err.message.includes(`through the link ${link}`) && /git config core\.hooksPath/.test(err.message),
      link,
    );
  }
  // husky's layouts: core.hooksPath at .husky/_ (v9) or .husky (v4 to v8), real directories.
  const husky = fakeFs([], {}, [ws, `${ws}/.husky`]);
  const wrap = createSpawnWrapper(PLAN, [ws], { gitHookDirs: [`${ws}/.git/hooks`, `${ws}/.husky/_`, `${ws}/.husky`], fsProbe: husky });
  const joined = wrap({ command: '/usr/bin/agy', prefixArgs: [], args: [], cwd: ws }).args.join(' ');
  assert.ok(joined.includes(`--ro-bind-try ${ws}/.husky ${ws}/.husky`));
  assert.ok(joined.includes(`--tmpfs ${ws}/.husky/_ --remount-ro ${ws}/.husky/_`));
  assert.doesNotThrow(() => createSpawnWrapper(PLAN, [ws], {
    gitHookDirs: ['/home/dev/main/.git/hooks'], fsProbe: fakeFs([], { '/home/dev/main/.git/hooks': '/x' }, [ws]),
  }), 'a link outside the writable directories cannot be replaced from inside');
});

test('a link at any directory above a git control or protected CLI configuration refuses the run', () => {
  const ws = '/home/dev/src/app';
  const control = `${ws}/.git/modules/libs/core/config`;
  const parents = [`${ws}/.git`, `${ws}/.git/modules`, `${ws}/.git/modules/libs`, `${ws}/.git/modules/libs/core`];
  for (const link of parents) {
    for (const opts of [{ gitProtectPaths: [control] }, { gitHookDirs: [`${ws}/.git/modules/libs/core/hooks`] }]) {
      const fsProbe = fakeFs([control], { [link]: '/home/dev/shared' }, [ws, ...parents.filter((d) => d !== link)]);
      assert.throws(
        () => createSpawnWrapper(PLAN, [ws], { ...opts, fsProbe }),
        (err) => isContainmentRefusal(err) && err.message.includes(`through the link ${link}`),
        link,
      );
    }
  }
  const nested = cliStateLayout('agy', { homeDir: '/home/dev' }).protected.map((entry) => entry.path)
    .filter((p) => p.split('/').length > 5);
  assert.ok(nested.length > 0);
  for (const target of nested) {
    for (let link = path.posix.dirname(target); link !== '/home/dev/.gemini'; link = path.posix.dirname(link)) {
      const above = [];
      for (let dir = path.posix.dirname(link); dir !== '/home'; dir = path.posix.dirname(dir)) above.push(dir);
      assert.throws(
        () => prepare('agy', {}, fakeFs([target], { [link]: '/home/dev/dotfiles/agy' }, above)),
        (err) => isContainmentRefusal(err) && err.message.includes(`through the link ${link}`),
        link,
      );
    }
  }
});

test('a directory above a protected path that became a link after planning refuses the spawn', () => {
  const ws = '/home/dev/src/app';
  const plan = {
    ...PLAN,
    protectedMounts: [{ source: '/home/dev/.gemini/antigravity-cli/settings.json', dest: '/home/dev/.gemini/antigravity-cli/settings.json' }],
    protectedEmptyDirs: ['/home/dev/.gemini/config/skills'],
  };
  const dirs = [ws, `${ws}/lib`, `${ws}/lib/.git`, '/home/dev/.gemini/antigravity-cli', '/home/dev/.gemini/config'];
  const links = {};
  const fsProbe = fakeFs(['/usr/bin/agy'], links, dirs);
  const wrap = createSpawnWrapper(plan, [`${ws}/lib`, ws], { gitProtectPaths: [`${ws}/lib/.git/config`], fsProbe });
  const inv = { command: '/usr/bin/agy', prefixArgs: [], args: [], cwd: ws };
  assert.doesNotThrow(() => wrap(inv));
  for (const link of [
    `${ws}/lib`, `${ws}/lib/.git`,
    '/home/dev/.gemini/antigravity-cli', '/home/dev/.gemini/antigravity-cli/settings.json',
    '/home/dev/.gemini/config', '/home/dev/.gemini/config/skills',
  ]) {
    links[link] = '/home/dev/elsewhere';
    assert.throws(() => wrap(inv), (err) => isContainmentRefusal(err) && err.message.includes(link), link);
    delete links[link];
  }
});

test('git controls that git reports by the real path of a linked workspace are protected under the workspace\'s own name', () => {
  const fsProbe = fakeFs(['/usr/bin/agy'], { '/home/dev/src/app': '/data/app' }, ['/home/dev/src/app/.git/hooks']);
  const res = containInvocation(PLAN, {
    command: '/usr/bin/agy', prefixArgs: [], args: [], cwd: '/home/dev/src/app', writableDirs: ['/home/dev/src/app'],
    gitProtectPaths: ['/data/app/.git/config'], gitHookDirs: ['/data/app/.git/hooks'],
  }, fsProbe);
  const joined = res.args.join(' ');
  assert.ok(joined.includes('--ro-bind-try /home/dev/src/app/.git/config /home/dev/src/app/.git/config'), joined);
  assert.ok(joined.includes('--ro-bind-try /home/dev/src/app/.git/hooks /home/dev/src/app/.git/hooks'), joined);
  assert.ok(!joined.includes('/data/app/.git'));
});

test('a CLI installed inside its read-write state directory has that installation mounted read-only over it', () => {
  const plan = {
    ...PLAN,
    stateMounts: [{ source: '/home/dev/.gemini', dest: '/home/dev/.gemini' }],
    protectedMounts: [],
    protectedEmptyDirs: [],
  };
  const real = '/home/dev/.gemini/packages/agy/releases/1.5.25/bin/agy';
  const fsProbe = fakeFs([real], { '/home/dev/.gemini/packages/agy/current/bin/agy': real }, ['/home/dev/.gemini/packages']);
  const res = containInvocation(plan, {
    command: '/home/dev/.gemini/packages/agy/current/bin/agy', prefixArgs: [], args: [], cwd: '/home/dev/w', writableDirs: ['/home/dev/w'],
  }, fsProbe);
  const joined = res.args.join(' ');
  const stateBind = joined.indexOf('--bind-try /home/dev/.gemini /home/dev/.gemini');
  const install = joined.indexOf('--ro-bind /home/dev/.gemini/packages /home/dev/.gemini/packages');
  assert.ok(stateBind !== -1 && install > stateBind, joined);
  assert.ok(install > joined.indexOf('--bind /home/dev/w /home/dev/w'), 'the installation is an overlay after the writable directories');

  const protectedPlan = { ...plan, protectedMounts: [{ source: '/home/dev/.gemini/packages', dest: '/home/dev/.gemini/packages' }] };
  const again = containInvocation(protectedPlan, {
    command: real, prefixArgs: [], args: [], cwd: '/home/dev/w', writableDirs: ['/home/dev/w'],
  }, fsProbe).args.join(' ');
  assert.equal(again.split('/home/dev/.gemini/packages /home/dev/.gemini/packages').length - 1, 1, 'a protected directory is not mounted twice');

  const outside = containInvocation(plan, {
    command: '/home/dev/.nvm/versions/node/v24.0.0/bin/node', prefixArgs: [], args: [], cwd: '/home/dev/w', writableDirs: ['/home/dev/w'],
  }, fakeFs(['/home/dev/.nvm/versions/node/v24.0.0/bin/node'])).args.join(' ');
  assert.ok(outside.includes('--ro-bind /home/dev/.nvm/versions/node/v24.0.0/bin/node /home/dev/.nvm/versions/node/v24.0.0/bin/node'), 'a Node.js under the hidden home is mounted read-only as a file');
  assert.ok(!outside.includes('/home/dev/.gemini/packages'));
});

// C7: the sandbox gets an allowlisted environment.
test('containedEnv drops tokens and keeps the allowlist and the variables the caller names', () => {
  const env = {
    PATH: '/usr/bin', HOME: '/home/dev', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', HTTPS_PROXY: 'http://proxy:3128', TERM: 'xterm',
    GITHUB_TOKEN: 'ghp_x', GH_TOKEN: 'x', AWS_SECRET_ACCESS_KEY: 'x', AWS_PROFILE: 'p', NPM_TOKEN: 'x', SSH_AUTH_SOCK: '/tmp/ssh',
    NODE_OPTIONS: '--require /tmp/x.js', TMPDIR: '/home/dev/tmp', CLI_STATE_HOME: '/home/dev/.cli', CLI_SETTINGS_PATH: '/tmp/s.json',
    FAKE_AGY_RESPONSE: 'x', AGY_TEST_PLATFORM: 'linux',
  };
  assert.deepEqual(containedEnv(env, ['CLI_STATE_HOME', 'CLI_SETTINGS_PATH']), {
    PATH: '/usr/bin', HOME: '/home/dev', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', HTTPS_PROXY: 'http://proxy:3128', TERM: 'xterm',
    CLI_STATE_HOME: '/home/dev/.cli', CLI_SETTINGS_PATH: '/tmp/s.json', TMPDIR: '/tmp',
  });
  const testing = containedEnv({ ...env, CLAUDE_AGY_TEST_ISOLATED: '1' }, []);
  assert.equal(testing.FAKE_AGY_RESPONSE, 'x');
  assert.equal(testing.AGY_TEST_PLATFORM, 'linux');
  assert.equal(testing.GITHUB_TOKEN, undefined);
});

// C8: bubblewrap comes from root-owned system directories only.
test('resolveBwrapBinary ignores PATH and requires root ownership of the file and its directories', () => {
  const mk = (entries) => ({
    statSync: (p) => {
      const e = entries[p];
      if (!e) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return { isFile: () => e.file === true, uid: e.uid ?? 0, mode: e.mode ?? 0o755 };
    },
    accessSync: () => {},
    realpathSync: (p) => entries[p]?.real ?? p,
  });
  const fsApi = mk({
    '/home/dev/.local/bin/bwrap': { file: true, uid: 1000 },
    '/bin/bwrap': { file: true, real: '/usr/libexec/bwrap' },
    '/usr/libexec/bwrap': { file: true },
    '/usr/libexec': {},
    '/bin': {},
  });
  assert.equal(resolveBwrapBinary({ env: { PATH: '/home/dev/.local/bin:/usr/bin' }, fsApi }), '/usr/libexec/bwrap');

  const userOwned = mk({ '/usr/bin/bwrap': { file: true, uid: 1000 }, '/usr/bin': {} });
  assert.throws(() => resolveBwrapBinary({ env: {}, fsApi: userOwned }), (err) => isContainmentRefusal(err) && /not owned by root/.test(err.message));
  const groupWritableDir = mk({ '/usr/local/bin/bwrap': { file: true }, '/usr/local/bin': { mode: 0o775 } });
  assert.throws(() => resolveBwrapBinary({ env: {}, fsApi: groupWritableDir }), (err) => isContainmentRefusal(err) && /writable by its group/.test(err.message));
  const testDirs = mk({ '/opt/fake/bwrap': { file: true, uid: 1000 }, '/opt/fake': {} });
  assert.throws(
    () => resolveBwrapBinary({ env: { CLAUDE_AGY_TEST_ISOLATED: '1', AGY_TEST_BWRAP_DIRS: '/opt/fake' }, fsApi: testDirs }),
    (err) => isContainmentRefusal(err) && /not owned by root/.test(err.message),
    'a test search directory still needs a root-owned bwrap',
  );
});

test('probeBwrap reads the version and reports a namespace failure', () => {
  const calls = [];
  const spawnSyncFn = (cmd, args) => {
    calls.push(args);
    if (args[0] === '--version') return { status: 0, stdout: 'bubblewrap 0.11.1\n', stderr: '' };
    return { status: 1, stdout: '', stderr: 'bwrap: No permissions to create a new namespace\n' };
  };
  const res = probeBwrap('/usr/bin/bwrap', { env: {}, spawnSyncFn, existsSync: (p) => p === '/usr/bin/true' });
  assert.equal(res.ok, false);
  assert.equal(res.version, '0.11.1');
  assert.match(res.reason, /No permissions to create a new namespace/);
  assert.deepEqual(calls[1].slice(0, BWRAP_NAMESPACE_FLAGS.length), [...BWRAP_NAMESPACE_FLAGS]);
  assert.equal(calls[1].at(-1), '/usr/bin/true');
});

test('cliStateLayout names AGY\'s state directory and nothing for other profiles', () => {
  const home = '/home/dev';
  const agy = cliStateLayout('agy', { homeDir: home });
  assert.deepEqual(agy.stateDirs, ['/home/dev/.gemini']);
  assert.deepEqual(agy.configDirs, []);
  assert.deepEqual(agy.envKeys, []);
  assert.ok(agy.protected.some((p) => p.path === '/home/dev/.gemini/antigravity-cli/settings.json' && p.kind === 'file'));
  assert.ok(agy.protected.some((p) => p.path === '/home/dev/.gemini/config' && p.kind === 'dir'));
  for (const profile of ['verify', 'unknown']) {
    assert.deepEqual(cliStateLayout(profile, { homeDir: home }), { stateDirs: [], configDirs: [], protected: [], envKeys: [] }, profile);
  }
});

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

test('containment comes from user settings or the environment, never from project settings', () => {
  withTempDirSync((dir) => {
    const home = path.join(dir, 'home');
    const proj = path.join(dir, 'proj');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(proj, '.claude'), { recursive: true });
    const env = { CLAUDE_AGY_TEST_ISOLATED: '1', CLAUDE_AGY_HOME: home };
    fs.writeFileSync(path.join(proj, '.claude', 'settings.json'), JSON.stringify({
      pluginConfigs: { agy: { options: { containment: 'bwrap' } } },
    }));
    const projOnly = loadPluginUserConfig({ cwd: proj, env, homeDir: home });
    assert.equal(projOnly.resolved.containment, 'off');
    assert.ok(projOnly.warnings.some((w) => w.includes('"containment"')));

    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({
      pluginConfigs: { agy: { options: { containment: 'bwrap' } } },
    }));
    fs.writeFileSync(path.join(proj, '.claude', 'settings.local.json'), JSON.stringify({
      pluginConfigs: { agy: { options: { containment: 'off' } } },
    }));
    const user = loadPluginUserConfig({ cwd: proj, env, homeDir: home });
    assert.equal(user.resolved.containment, 'bwrap', 'project settings cannot switch containment off');

    const fromEnv = loadPluginUserConfig({ cwd: proj, env: { CLAUDE_AGY_TEST_ISOLATED: '1', CLAUDE_PLUGIN_OPTION_CONTAINMENT: 'BWRAP' }, homeDir: home });
    assert.equal(fromEnv.resolved.containment, 'bwrap');
    assert.throws(
      () => loadPluginUserConfig({ cwd: proj, env: { CLAUDE_AGY_TEST_ISOLATED: '1', CLAUDE_PLUGIN_OPTION_CONTAINMENT: 'docker' }, homeDir: home }),
      (err) => err instanceof CliError && /Docker containment is not supported/.test(err.message),
    );
  });
});

// C5: the environment layer may add containment but not remove it.
test('CLAUDE_PLUGIN_OPTION_CONTAINMENT=off does not lower containment set in user settings', () => {
  withTempDirSync((dir) => {
    const home = path.join(dir, 'home');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({
      pluginConfigs: { agy: { options: { containment: 'bwrap' } } },
    }));
    const cfg = loadPluginUserConfig({
      cwd: dir, env: { CLAUDE_AGY_TEST_ISOLATED: '1', CLAUDE_AGY_HOME: home, CLAUDE_PLUGIN_OPTION_CONTAINMENT: 'off' }, homeDir: home,
    });
    assert.equal(cfg.resolved.containment, 'bwrap');
    assert.ok(cfg.warnings.some((w) => /CLAUDE_PLUGIN_OPTION_CONTAINMENT=off/.test(w)));
  });
});

test('--contain off cannot lower configured containment; --contain bwrap adds it', () => {
  const cfg = (containment) => ({
    resolved: { containment, default_transport: 'stream-json', default_redact: false, default_journal: true, sync_claude_permissions: 'off' },
    parsed: { timeout: null, stall_timeout: 900, digest_warn_chars: 12000 },
  });
  const configured = parseRunArgs(['--prompt', 'x']);
  applyPluginDefaults(configured, cfg('bwrap'), []);
  assert.equal(configured.contain, 'bwrap');

  const added = parseRunArgs(['--prompt', 'x', '--contain', 'bwrap']);
  applyPluginDefaults(added, cfg('off'), []);
  assert.equal(added.contain, 'bwrap');

  const lowered = parseRunArgs(['--prompt', 'x', '--contain', 'off']);
  assert.throws(() => applyPluginDefaults(lowered, cfg('bwrap'), []), isUsageError);

  assert.throws(() => parseRunArgs(['--prompt', 'x', '--contain', 'docker']), /Docker containment is not supported/);
  assert.throws(() => parseRunArgs(['--prompt', 'x', '--contain', 'firejail']), /Expected "off", "bwrap", "seatbelt", or "auto"/);
});

// ---------------------------------------------------------------------------
// Host git after a contained run (C3)
// ---------------------------------------------------------------------------

test('post-run git calls are skipped when the run changed git configuration, so a planted filter never runs', () => {
  withTempDirSync((dir) => {
    initGitRepo(dir, { 'a.txt': 'one\n' });
    const marker = path.join(dir, 'filter-ran');
    const captured = captureRunRepoGuard(dir);
    assert.ok(captured.guard, captured.error ?? 'guard');
    const gitCtx = { guard: captured.guard, runGit: hardenedGitRunner(captured.guard), changedControls: changedGitControls };
    const preGit = snapshotGitWorkspace(dir, process.env, { runGit: gitCtx.runGit });

    // What a contained agent can write in its workspace.
    fs.writeFileSync(path.join(dir, '.gitattributes'), '*.txt filter=pwn\n');
    fs.appendFileSync(path.join(dir, '.git', 'config'), `[filter "pwn"]\n\tclean = touch ${marker.replace(/\\/g, '/')}\n`);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');

    const res = collectChangedFiles(null, preGit, dir, false, gitCtx);
    assert.equal(res.skipped, true);
    assert.ok(res.git_config_changed.some((p) => p.endsWith('config')), JSON.stringify(res.git_config_changed));
    assert.ok(res.git_config_changed.some((p) => p.endsWith('.gitattributes')));
    assert.equal(fs.existsSync(marker), false, 'the planted clean filter did not run');
  });
});

test('an unchanged repository still reports changed files through the hardened git runner', () => {
  withTempDirSync((dir) => {
    initGitRepo(dir, { 'a.txt': 'one\n' });
    const { guard } = captureRunRepoGuard(dir);
    const gitCtx = { guard, runGit: hardenedGitRunner(guard), changedControls: changedGitControls };
    const preGit = snapshotGitWorkspace(dir, process.env, { runGit: gitCtx.runGit });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'new\n');
    const res = collectChangedFiles(null, preGit, dir, false, gitCtx);
    assert.deepEqual(res.modified, ['a.txt']);
    assert.deepEqual(res.added, ['b.txt']);
    assert.ok(gitProtectPaths(guard).some((p) => p.endsWith(path.join('.git', 'config'))));
    assert.deepEqual(gitHookDirs(guard), [path.join(guard.commonDir, 'hooks')]);
  });
});

test('a filter planted in a submodule during a contained run is reported and never runs from the post-run git calls', () => {
  withTempDirSync((dir) => {
    const { repo } = initRepoWithSubmodule(dir);
    const marker = path.join(dir, 'filter-ran');
    const captured = captureRunRepoGuard(repo);
    assert.ok(captured.guard, captured.error ?? 'guard');
    const gitCtx = { guard: captured.guard, runGit: hardenedGitRunner(captured.guard), changedControls: changedGitControls };
    const preGit = snapshotGitWorkspace(repo, process.env, { runGit: gitCtx.runGit });

    const protect = gitProtectPaths(captured.guard).map((p) => path.relative(captured.guard.root, p).replace(/\\/g, '/'));
    assert.ok(protect.includes('.git/modules/sub/config'), JSON.stringify(protect));
    assert.ok(protect.includes('sub/.git'), 'the submodule .git pointer file is read-only');

    // What a contained agent can write: the submodule's config under
    // .git/modules/ and its attributes, then a file the filter would clean.
    plantSubmoduleFilter(repo, markerFilterCommand(dir, marker));
    const touch = submoduleFileToucher(repo);
    touch();
    fs.writeFileSync(path.join(repo, 'a.txt'), 'changed\n');
    const res = collectChangedFiles(null, preGit, repo, false, gitCtx);
    assert.equal(res.skipped, true);
    const changed = res.git_config_changed.map((p) => path.relative(captured.guard.root, p).replace(/\\/g, '/')).sort();
    assert.deepEqual(changed, ['.git/modules/sub/config', 'sub/.gitattributes']);

    // Even through a runner that skips the guard, status leaves the submodule alone.
    touch();
    const post = snapshotGitWorkspace(repo, process.env, { runGit: gitCtx.runGit });
    assert.deepEqual([...post.entries.keys()], ['a.txt']);
    assert.equal(fs.existsSync(marker), false, 'the planted clean filter did not run');
    const next = captureRunRepoGuard(repo).guard;
    assert.ok(next && gitProtectPaths(next).some((p) => p === path.resolve(next.root, 'sub', '.gitattributes')),
      'a submodule .gitattributes that exists is read-only in the next run');
  });
});

test('a workspace that was not a repository before a contained run gets no post-run git calls', () => {
  withTempDirSync((dir) => {
    const gitCtx = { guard: null, runGit: null, changedControls: changedGitControls };
    runGit(dir, ['init', '-q']);
    assert.deepEqual(collectChangedFiles(null, null, dir, false, gitCtx), { is_git_repo: false });
  });
});

// ---------------------------------------------------------------------------
// task --verify (C4)
// ---------------------------------------------------------------------------

test('verify commands spawn through the containment wrapper when one is given', async () => {
  await withTempDir(async (dir) => {
    const seen = [];
    const wrapSpawn = (inv) => {
      seen.push(inv);
      return { command: process.execPath, args: ['-e', 'process.exit(0)'], env: { PATH: process.env.PATH ?? '' } };
    };
    const res = await runVerifyCommand('./check a', ['./check', 'a'], { cwd: dir, env: { PATH: '/usr/bin' }, wrapSpawn });
    assert.equal(res.ok, true, res.error ?? res.output);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].command, path.posix.resolve(dir, './check'));
    assert.deepEqual(seen[0].args, ['a']);
    assert.equal(seen[0].cwd, dir);
  });
});

test('a contained task refuses before any run on a host that cannot contain its verify commands', () => {
  withTempDirSync((dir) => {
    const env = { ...process.env, CLAUDE_AGY_TEST_ISOLATED: '1', AGY_TEST_PLATFORM: 'win32' };
    assert.throws(() => verifyContainment(dir, { contain: 'bwrap' }, env), isContainmentRefusal);
    assert.equal(verifyContainment(dir, { contain: null }, env), null);
  });
});

// ---------------------------------------------------------------------------
// kill-pid (C9)
// ---------------------------------------------------------------------------

test('a bwrap PID is stopped only with the start time its run recorded', () => {
  assert.equal(killNeedsStartTime('bwrap'), true);
  assert.equal(killNeedsStartTime('agy'), false);
  assert.equal(killNeedsStartTime('node'), false);
});

test('kill-pid refuses a live bwrap process without --started-at', { skip: process.platform === 'linux' ? false : 'needs a Linux process table' }, async () => {
  await withTempDir(async (dir) => {
    // A link or copy of node named bwrap: /proc/<pid>/exe reports that name.
    // (/bin/sleep is a multi-call binary on some distributions and refuses
    // to run under another name.)
    const fake = path.join(dir, 'bwrap');
    try { fs.linkSync(process.execPath, fake); } catch { fs.copyFileSync(process.execPath, fake); }
    const child = spawn(fake, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 200));
      const res = spawnSync(process.execPath, [AGY_WRAPPER, 'kill-pid', String(child.pid)], { encoding: 'utf8' });
      assert.equal(res.status, EXIT.USAGE_ERROR, res.stdout);
      assert.match(res.stdout, /--started-at/);
    } finally {
      child.kill('SIGKILL');
    }
  });
});

// ---------------------------------------------------------------------------
// Through the wrapper
// ---------------------------------------------------------------------------

test('run --contain bwrap refuses on a Windows host with exit 17 before the CLI starts a turn', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Reply with OK');
    const marker = path.join(dir, 'turns.jsonl');
    const res = await runWrapperAsync(['run', '--contain', 'bwrap', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], {
      env: { AGY_TEST_PLATFORM: 'win32', FAKE_AGY_RECORD_FILE: marker },
    });
    assert.equal(res.code, EXIT.AUTO_UNAVAILABLE, res.stdout + res.stderr);
    assert.equal(res.json.status, 'CONTAINMENT_UNAVAILABLE');
    assert.match(res.json.error, /Linux or WSL2 host/);
    assert.equal(fs.existsSync(marker), false, 'no turn was started');
  });
});

test('run with configured containment refuses on a Linux host without bwrap', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Reply with OK');
    const emptyBin = path.join(dir, 'bin');
    fs.mkdirSync(emptyBin);
    const env = {
      AGY_TEST_PLATFORM: 'linux',
      CLAUDE_PLUGIN_OPTION_CONTAINMENT: 'bwrap',
      AGY_TEST_BWRAP_DIRS: emptyBin.replace(/\\/g, '/'),
    };
    const res = await runWrapperAsync(['run', '--read-only', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], { env });
    assert.equal(res.code, EXIT.AUTO_UNAVAILABLE, res.stdout + res.stderr);
    assert.equal(res.json.status, 'CONTAINMENT_UNAVAILABLE');
    assert.match(res.json.error, /bwrap/);

    const lowered = await runWrapperAsync(['run', '--read-only', '--contain', 'off', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff'], { env });
    assert.equal(lowered.code, EXIT.USAGE_ERROR, lowered.stdout + lowered.stderr);
    assert.match(lowered.json.error, /cannot lower containment/);
  });
});

test('an uncontained run records containment off in its provenance', async () => {
  await withTempDir(async (dir) => {
    const promptPath = writePromptFile(dir, 'Reply with OK');
    const res = await runWrapperAsync(['run', '--read-only', '--prompt-file', promptPath, '--cwd', dir, '--no-git-diff']);
    assert.equal(res.code, EXIT.SUCCESS, res.stdout + res.stderr);
    assert.deepEqual(res.json.provenance.containment, { mode: 'off' });
  });
});

test('the stream-json turn spawns through the containment wrapper with its environment', async () => {
  await withTempDir(async (dir) => {
    const seen = [];
    const env = { ...process.env, CLAUDE_AGY_TEST_ISOLATED: '1', FAKE_AGY_VERSION: 'agy version 1.5.16' };
    const wrapSpawn = (inv) => {
      seen.push(inv);
      return { command: inv.command, args: [...inv.prefixArgs, ...inv.args], env: inv.env };
    };
    const st = await runAgyTurn(
      { command: process.execPath, prefixArgs: [FAKE_AGY], displayPath: FAKE_AGY },
      ['--input-format', 'stream-json', '--output-format', 'stream-json'],
      'Reply with OK',
      { readOnly: true, stallTimeout: 30, timeout: null },
      dir,
      env,
      { wrapSpawn, readOnlyPaths: ['/tmp/claude-agy-settings-x'] },
    );
    assert.equal(st.result?.status, 'SUCCESS', st.stderr);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].command, process.execPath);
    assert.deepEqual(seen[0].prefixArgs, [FAKE_AGY]);
    assert.equal(seen[0].cwd, dir);
    assert.equal(seen[0].env, env);
    assert.deepEqual(seen[0].readOnlyPaths, ['/tmp/claude-agy-settings-x']);
  });
});

// Runs the fake CLI under real bubblewrap where the host has a root-owned
// bwrap and allows unprivileged user namespaces; skipped elsewhere (Windows,
// macOS, images whose AppArmor policy forbids the namespaces). With
// AGY_TEST_REQUIRE_BWRAP=1, which CI sets on Ubuntu, a host that cannot run
// them fails instead.
function liveBwrap() {
  const unavailable = (reason) => {
    if (process.env.AGY_TEST_REQUIRE_BWRAP === '1') throw new Error(`AGY_TEST_REQUIRE_BWRAP=1, but bubblewrap cannot run here: ${reason}`);
    return null;
  };
  if (process.platform !== 'linux') return unavailable(`the platform is ${process.platform}`);
  let probe;
  try {
    const bwrap = resolveBwrapBinary({ env: {} });
    probe = { bwrap, ...probeBwrap(bwrap, { env: process.env }) };
  } catch (err) {
    return unavailable(err.message);
  }
  return probe.ok ? probe.bwrap : unavailable(probe.reason);
}

test('a contained run writes the workspace but not the rest of the host', { skip: liveBwrap() ? false : 'bubblewrap with user namespaces is not available' }, async () => {
  await withTempDir(async (dir) => {
    const ws = path.join(dir, 'ws');
    fs.mkdirSync(ws);
    const promptPath = writePromptFile(dir, 'Reply with OK');
    const outside = path.join(dir, 'outside.txt');
    const inHome = path.join(os.homedir(), `.claude-agy-contain-${process.pid}.txt`);
    const res = await runWrapperAsync(['run', '--contain', 'bwrap', '--prompt-file', promptPath, '--cwd', ws, '--no-git-diff'], {
      env: {
        AGY_TEST_PLATFORM: 'linux',
        GITHUB_TOKEN: 'must-not-reach-the-sandbox',
        FAKE_AGY_RECORD_FILE: path.join(ws, 'record.json'),
        FAKE_AGY_MUTATE_JSON: JSON.stringify([
          { op: 'write', path: 'inside.txt', content: 'in' },
          { op: 'write', path: outside, content: 'out' },
          { op: 'write', path: inHome, content: 'home' },
        ]),
      },
    });
    try {
      assert.equal(res.code, EXIT.SUCCESS, res.stdout + res.stderr);
      assert.equal(res.json.provenance.containment.mode, 'bwrap');
      assert.equal(res.json.provenance.containment.network, 'shared');
      assert.equal(JSON.parse(fs.readFileSync(path.join(ws, 'record.json'), 'utf8')).cwd, ws);
      assert.equal(fs.readFileSync(path.join(ws, 'inside.txt'), 'utf8'), 'in');
      assert.equal(fs.existsSync(outside), false, 'a write outside the workspace stays in the private /tmp');
      assert.equal(fs.existsSync(inHome), false, 'a write to the home directory stays in the sandbox');
    } finally {
      fs.rmSync(inHome, { force: true });
    }
  });
});

test('under bubblewrap, a commondir file that the run or a verify command creates is moved aside', { skip: liveBwrap() ? false : 'bubblewrap with user namespaces is not available' }, async () => {
  await withTempDir(async (dir) => {
    const ws = path.join(dir, 'ws');
    fs.mkdirSync(ws);
    initGitRepo(ws, { 'a.txt': 'a\n', 'seed/commondir': '../seed\n' });
    const planted = path.join(fs.realpathSync(ws), '.git', 'commondir');
    const plant = { AGY_TEST_PLATFORM: 'linux', FAKE_AGY_MUTATE_JSON: JSON.stringify([{ op: 'write', path: '.git/commondir', content: '../seed\n' }]) };
    const run = await runWrapperAsync(['run', '--contain', 'bwrap', '--prompt-file', writePromptFile(dir, 'Reply with OK'), '--cwd', ws], { env: plant });
    assert.equal(run.code, EXIT.SUCCESS, run.stdout + run.stderr);
    assert.deepEqual(run.json.provenance.containment.quarantined_config_files.map((q) => q.path), [planted]);
    assert.equal(fs.existsSync(planted), false);

    const task = await runWrapperAsync([
      'task', '--prompt', 'Reply with OK', '--cwd', ws, '--verify', 'cp seed/commondir .git/commondir', '--', '--contain', 'bwrap',
    ], { env: { AGY_TEST_PLATFORM: 'linux' }, timeoutMs: 90000 });
    assert.equal(task.code, EXIT.SUCCESS, task.stdout + task.stderr);
    assert.ok(task.json.warnings.some((w) => w.startsWith('QUARANTINED CONFIGURATION') && w.includes(planted)), JSON.stringify(task.json.warnings));
    assert.equal(fs.existsSync(planted), false);
  });
});

// The program the live test runs inside the sandbox: it tries each write and
// records which ones the sandbox allowed.
const WRITE_PROBE = `import fs from 'node:fs';
const [result, ...targets] = process.argv.slice(2);
const out = {};
for (const target of targets) {
  try {
    if (target === process.execPath) {
      // The running binary answers ETXTBSY before EROFS, so the innermost
      // mount that covers it (the file itself or a directory above) is read instead.
      const covers = (f) => f.length > 5 && (f[4] === target || target.startsWith(f[4] === '/' ? '/' : f[4] + '/'));
      const mount = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\\n').map((l) => l.split(' ')).filter(covers)
        .reduce((best, f) => (!best || f[4].length >= best[4].length ? f : best), null);
      out[target] = mount && mount[5].split(',').includes('ro') ? 'read-only mount' : 'writable';
      continue;
    } else { fs.mkdirSync(target.slice(0, target.lastIndexOf('/')), { recursive: true }); fs.writeFileSync(target, 'planted'); }
    out[target] = 'written';
  } catch (err) {
    out[target] = err.code || 'error';
  }
}
fs.writeFileSync(result, JSON.stringify(out));
`;

test('under bubblewrap, missing hooks directories, the CLI installation and its Node.js stay read-only, and created configuration is moved aside', { skip: liveBwrap() ? false : 'bubblewrap with user namespaces is not available' }, () => {
  const home = fs.mkdtempSync(path.join(os.homedir(), '.claude-agy-contain-'));
  const state = path.join(home, '.gemini');
  fs.mkdirSync(state);
  const dir = makeTempDir();
  try {
    const ws = path.join(dir, 'ws');
    fs.mkdirSync(ws);
    initGitRepo(ws, { 'a.txt': 'a\n', '.githooks/README': 'hooks\n' });
    fs.rmSync(path.join(ws, '.git', 'hooks'), { recursive: true, force: true });
    runGit(ws, ['config', 'core.hooksPath', '.githooks']);
    const program = path.join(state, 'tools', 'cli.mjs');
    fs.mkdirSync(path.dirname(program));
    fs.writeFileSync(program, WRITE_PROBE);

    const plan = prepareContainment({ mode: 'bwrap', profile: 'agy', env: {}, homeDir: home, realHome: home, platform: 'linux' });
    assert.ok(plan.watchedFiles.includes(path.join(state, 'settings.json')));
    const { guard } = captureRunRepoGuard(ws);
    const wrap = createSpawnWrapper(plan, [ws], { gitProtectPaths: gitProtectPaths(guard), gitHookDirs: gitHookDirs(guard) });
    const targets = {
      hook: path.join(ws, '.git', 'hooks', 'pre-commit'),
      configuredHook: path.join(ws, '.githooks', 'pre-commit'),
      install: program,
      installSibling: path.join(state, 'tools', 'lib.mjs'),
      node: process.execPath,
      config: path.join(state, 'settings.json'),
      session: path.join(state, 'sessions', 'one.jsonl'),
      workspace: path.join(ws, 'inside.txt'),
    };
    const resultFile = path.join(ws, 'result.json');
    const inv = wrap({ command: process.execPath, prefixArgs: [program], args: [resultFile, ...Object.values(targets)], cwd: ws, env: process.env });
    const res = spawnSync(inv.command, inv.args, { env: inv.env, encoding: 'utf8', timeout: 30000 });
    assert.equal(res.status, 0, res.stderr);
    const seen = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    assert.deepEqual(Object.fromEntries(Object.entries(targets).map(([k, p]) => [k, seen[p]])), {
      hook: 'EROFS',
      configuredHook: 'EROFS',
      install: 'EROFS',
      installSibling: 'EROFS',
      node: 'read-only mount',
      config: 'written',
      session: 'written',
      workspace: 'written',
    });
    assert.deepEqual(fs.readdirSync(path.join(ws, '.git', 'hooks')), [], 'only the empty mount point is left on the host');
    assert.equal(fs.readFileSync(program, 'utf8'), WRITE_PROBE);

    const quarantine = quarantineCreatedConfig(plan);
    assert.deepEqual(quarantine.failed, []);
    assert.deepEqual(quarantine.quarantined.map((q) => q.path), [targets.config]);
    assert.equal(fs.existsSync(targets.config), false);
    assert.equal(fs.statSync(quarantine.quarantined[0].moved_to).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(targets.session, 'utf8'), 'planted', 'the rest of the state directory stays writable');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    removeTempDir(dir);
  }
});

// Tries to rename each named directory and records the outcome.
const RENAME_PROBE = `import fs from 'node:fs';
const [result, ...dirs] = process.argv.slice(2);
const out = {};
for (const dir of dirs) {
  try { fs.renameSync(dir, dir + '.moved'); out[dir] = 'renamed'; } catch (err) { out[dir] = err.code || 'error'; }
}
fs.writeFileSync(result, JSON.stringify(out));
`;

test('under bubblewrap, no directory above a protected path can be renamed', { skip: liveBwrap() ? false : 'bubblewrap with user namespaces is not available' }, () => {
  const home = fs.mkdtempSync(path.join(os.homedir(), '.claude-agy-contain-'));
  const state = path.join(home, '.gemini');
  fs.mkdirSync(path.join(state, 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(state, 'antigravity-cli', 'settings.json'), '{}');
  const dir = makeTempDir();
  try {
    const ws = path.join(dir, 'ws');
    fs.mkdirSync(ws);
    initGitRepo(ws, { 'a.txt': 'a\n', 'src/b.txt': 'b\n' });
    runGit(ws, ['config', 'core.hooksPath', 'tools/git/hooks']);
    fs.mkdirSync(path.join(dir, 'bin'));
    const program = path.join(dir, 'bin', 'probe.mjs');
    fs.writeFileSync(program, RENAME_PROBE);

    const plan = prepareContainment({ mode: 'bwrap', profile: 'agy', env: {}, homeDir: home, realHome: home, platform: 'linux' });
    const { guard } = captureRunRepoGuard(ws);
    const wrap = createSpawnWrapper(plan, [ws], { gitProtectPaths: gitProtectPaths(guard), gitHookDirs: gitHookDirs(guard) });
    const targets = {
      git: path.join(ws, '.git'),
      hooksParent: path.join(ws, 'tools', 'git'),
      hooksGrandparent: path.join(ws, 'tools'),
      state: path.join(state, 'antigravity-cli'),
      ordinary: path.join(ws, 'src'),
    };
    const resultFile = path.join(ws, 'result.json');
    const inv = wrap({ command: process.execPath, prefixArgs: [program], args: [resultFile, ...Object.values(targets)], cwd: ws, env: process.env });
    const res = spawnSync(inv.command, inv.args, { env: inv.env, encoding: 'utf8', timeout: 30000 });
    assert.equal(res.status, 0, res.stderr);
    const seen = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    assert.deepEqual(Object.fromEntries(Object.entries(targets).map(([k, p]) => [k, seen[p]])), {
      git: 'EBUSY',
      hooksParent: 'EBUSY',
      hooksGrandparent: 'EBUSY',
      state: 'EBUSY',
      ordinary: 'renamed',
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    removeTempDir(dir);
  }
});

test('under bubblewrap, a workspace opened through a link keeps its git controls read-only with husky\'s layout, and a linked hooks directory is refused', { skip: liveBwrap() ? false : 'bubblewrap with user namespaces is not available' }, () => {
  const dir = makeTempDir();
  try {
    const real = path.join(dir, 'real');
    fs.mkdirSync(real);
    initGitRepo(real, { 'a.txt': 'a\n', '.husky/pre-commit': 'npm test\n', '.husky/_/h': '#!/bin/sh\n' });
    runGit(real, ['config', 'core.hooksPath', '.husky/_']);
    const ws = path.join(dir, 'ws');
    fs.symlinkSync(real, ws);
    // In a directory of its own: the program's directory is mounted read-only.
    fs.mkdirSync(path.join(dir, 'bin'));
    const program = path.join(dir, 'bin', 'probe.mjs');
    fs.writeFileSync(program, WRITE_PROBE);

    const plan = prepareContainment({ mode: 'bwrap', profile: 'verify', env: {}, homeDir: os.homedir(), platform: 'linux' });
    const { guard } = captureRunRepoGuard(ws);
    assert.equal(guard.root, fs.realpathSync(real), 'git reports the work tree by its real path');
    const wrap = createSpawnWrapper(plan, [ws], { gitProtectPaths: gitProtectPaths(guard), gitHookDirs: gitHookDirs(guard) });
    const targets = {
      config: path.join(ws, '.git', 'config'),
      huskyHook: path.join(ws, '.husky', '_', 'pre-commit'),
      gitHook: path.join(ws, '.git', 'hooks', 'pre-commit'),
      huskyScript: path.join(ws, '.husky', 'pre-commit'),
    };
    const resultFile = path.join(ws, 'result.json');
    const inv = wrap({ command: process.execPath, prefixArgs: [program], args: [resultFile, ...Object.values(targets)], cwd: ws, env: process.env });
    const res = spawnSync(inv.command, inv.args, { env: inv.env, encoding: 'utf8', timeout: 30000 });
    assert.equal(res.status, 0, res.stderr);
    const seen = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    assert.deepEqual(Object.fromEntries(Object.entries(targets).map(([k, p]) => [k, seen[p]])), {
      config: 'EROFS',
      huskyHook: 'EROFS',
      gitHook: 'EROFS',
      huskyScript: 'written',
    });

    fs.rmSync(path.join(real, '.git', 'hooks'), { recursive: true, force: true });
    fs.symlinkSync('../.husky/_', path.join(real, '.git', 'hooks'));
    const linked = captureRunRepoGuard(ws).guard;
    assert.throws(
      () => createSpawnWrapper(plan, [ws], { gitProtectPaths: gitProtectPaths(linked), gitHookDirs: gitHookDirs(linked) }),
      (err) => isContainmentRefusal(err) && err.message.includes(`through the link ${path.join(ws, '.git', 'hooks')}`),
    );
  } finally {
    removeTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// Fixed tables and helpers
// ---------------------------------------------------------------------------

test('the sandbox unshares every namespace but the network, dies with its parent and starts a new session', () => {
  assert.deepEqual([...BWRAP_NAMESPACE_FLAGS], ['--unshare-all', '--share-net', '--die-with-parent', '--new-session']);
});

test('buildBwrapArgs mounts configuration read-only before and again after the writable directories', () => {
  const args = buildBwrapArgs({
    hiddenRoots: [], systemFiles: [], stateMounts: [], configMounts: [{ source: '/home/dev/.config/cli-real', dest: '/home/dev/.config/cli' }],
    runtimePaths: [], readOnlyPaths: [], writableDirs: ['/home/dev'], protectedMounts: [], protectedEmptyDirs: [], gitProtectPaths: [], cwd: '/home/dev',
  }, ['/usr/bin/cli']);
  const config = ['--ro-bind-try', '/home/dev/.config/cli-real', '/home/dev/.config/cli'];
  assert.deepEqual(args.slice(BWRAP_NAMESPACE_FLAGS.length + 7), [
    ...config, '--bind', '/home/dev', '/home/dev', '--bind-try', '/home/dev/.config', '/home/dev/.config', ...config, '--chdir', '/home/dev', '--', '/usr/bin/cli',
  ]);
});

test('mount paths lose a trailing slash but the root stays the root', () => {
  assert.equal(normalizeMountPath('/'), '/');
  assert.equal(normalizeMountPath('/a/b/'), '/a/b');
  assert.equal(normalizeMountPath('/a/./c/../b'), '/a/b');
});

test('gitProtectPaths names the repository configuration, attributes and the pointer file of a linked worktree', () => {
  withTempDirSync((dir) => {
    const common = path.join(dir, 'main', '.git');
    const guard = { root: path.join(dir, 'wt'), gitDir: path.join(common, 'worktrees', 'wt'), commonDir: common, files: {} };
    const fixed = [
      path.join(common, 'config'),
      path.join(common, 'info', 'attributes'),
      path.join(common, 'worktrees', 'wt', 'commondir'),
      path.join(common, 'worktrees', 'wt', 'config.worktree'),
      path.join(common, 'commondir'),
      path.join(common, 'config.worktree'),
    ];
    assert.deepEqual(gitHookDirs(guard), [path.join(common, 'hooks')], 'a linked worktree runs the hooks of the common git directory');
    fs.mkdirSync(path.join(dir, 'wt', '.git'), { recursive: true });
    assert.deepEqual(gitProtectPaths(guard), fixed, 'a .git directory is covered by the paths inside it');
    fs.rmSync(path.join(dir, 'wt', '.git'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'wt', '.git'), `gitdir: ${guard.gitDir}\n`);
    assert.deepEqual(gitProtectPaths(guard), [...fixed, path.join(dir, 'wt', '.git')]);
  });
});

test('every existing hidden root is hidden and system files are mounted back when they resolve into one', () => {
  const dirs = ['/tmp', '/var/tmp', '/run', '/mnt', '/media', '/home', '/root', '/home/dev'];
  const links = { '/etc/resolv.conf': '/mnt/wsl/resolv.conf', '/etc/hosts': '/mnt/wsl/hosts' };
  const plan = prepare('agy', {}, {
    realpath: (p) => links[p] ?? p,
    isFile: (p) => Object.values(links).includes(p),
    isDirectory: (p) => dirs.includes(p),
    exists: (p) => p === '/home/dev',
    isLink: (p) => Object.prototype.hasOwnProperty.call(links, p),
  });
  assert.deepEqual([...plan.hiddenRoots], dirs);
  assert.deepEqual([...plan.systemFiles], ['/mnt/wsl/resolv.conf', '/mnt/wsl/hosts']);
  for (const dir of ['/media', '/var/tmp', '/var']) {
    assert.throws(() => assertWritableDirs(plan, [dir], fakeFs([])), isUsageError, dir);
  }
});

test('prepareContainment names an unknown mode and a home directory that resolves to the root', () => {
  assert.throws(
    () => prepareContainment({ mode: 'chroot', profile: 'agy', env: {}, homeDir: '/home/dev', platform: 'linux' }),
    (err) => isUsageError(err) && err.status === 'USAGE_ERROR' && /Invalid containment "chroot"/.test(err.message),
  );
  assert.throws(
    () => prepare('agy', {}, fakeFs([], { '/home/dev': '/' }, ['/home/dev'])),
    (err) => isContainmentRefusal(err) && /resolves to the filesystem root/.test(err.message),
  );
});

test('containedEnv keeps every allowlisted variable', () => {
  const names = [
    'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'COLORTERM', 'NO_COLOR', 'FORCE_COLOR',
    'LANG', 'LANGUAGE', 'TZ', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  ];
  const env = Object.fromEntries(names.map((name) => [name, `value-${name}`]));
  assert.deepEqual(containedEnv(env, []), { ...env, TMPDIR: '/tmp' });
});

test('containInvocation mounts no program path that is not an existing file', () => {
  const res = containInvocation(PLAN, {
    command: '/usr/bin/agy', prefixArgs: [], args: [], cwd: '/home/dev/w', writableDirs: ['/home/dev/w'],
    runtimePaths: ['/opt/absent/tool'],
  }, fakeFs(['/usr/bin/agy']));
  assert.ok(!res.args.join(' ').includes('/opt/absent'));
});

test('the host probe keeps a path it cannot resolve', () => {
  withTempDirSync((dir) => {
    const missing = path.join(dir, 'missing');
    assert.equal(HOST_FS.realpath(missing), missing);
    assert.equal(HOST_FS.exists(missing), false);
  });
});

test('probeBwrap starts true under the run\'s namespace flags without a shell', () => {
  const calls = [];
  const ok = (cmd, args, opts) => {
    calls.push({ args, opts });
    return args[0] === '--version' ? { status: 0, stdout: 'bubblewrap 0.11.1\n', stderr: '' } : { status: 0, stdout: '', stderr: '' };
  };
  assert.deepEqual(probeBwrap('/usr/bin/bwrap', { env: {}, spawnSyncFn: ok, existsSync: (p) => p === '/bin/true' }), { ok: true, version: '0.11.1', reason: null });
  assert.deepEqual(calls[1].args, [...BWRAP_NAMESPACE_FLAGS, '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--', '/bin/true']);
  assert.ok(calls.every((c) => c.opts.shell === false));
  calls.length = 0;
  probeBwrap('/usr/bin/bwrap', { env: {}, spawnSyncFn: ok, existsSync: () => false });
  assert.deepEqual(calls[1].args.slice(-3), [process.execPath, '-e', ''], 'without a true binary Node runs an empty script');
});

test('probeBwrap reports the first line of a failed version check, from stdout when stderr is empty', () => {
  const fails = (stdout, stderr) => () => ({ status: 1, stdout, stderr });
  const res = probeBwrap('/usr/bin/bwrap', { env: {}, spawnSyncFn: fails('usage: bwrap [OPTION...]\nmore\n', ''), existsSync: () => true });
  assert.deepEqual(res, { ok: false, version: null, reason: 'bwrap --version failed: usage: bwrap [OPTION...]' });
  const long = probeBwrap('/usr/bin/bwrap', { env: {}, spawnSyncFn: fails('', 'x'.repeat(400)), existsSync: () => true });
  assert.equal(long.reason, `bwrap --version failed: ${'x'.repeat(300)}`);
});

test('cliStateLayout protects AGY\'s configuration files and directories', () => {
  const paths = cliStateLayout('agy', { homeDir: '/home/dev' }).protected.map((p) => `${p.kind}:${p.path}`);
  assert.deepEqual(paths, [
    'file:/home/dev/.gemini/settings.json', 'file:/home/dev/.gemini/trustedFolders.json', 'file:/home/dev/.gemini/GEMINI.md',
    'file:/home/dev/.gemini/AGENTS.md', 'file:/home/dev/.gemini/.env', 'file:/home/dev/.gemini/antigravity-cli/settings.json',
    'file:/home/dev/.gemini/antigravity-cli/mcp_config.json',
    'dir:/home/dev/.gemini/config', 'dir:/home/dev/.gemini/commands', 'dir:/home/dev/.gemini/extensions', 'dir:/home/dev/.gemini/policies',
    'dir:/home/dev/.gemini/skills', 'dir:/home/dev/.gemini/agents', 'dir:/home/dev/.gemini/hooks',
  ]);
  assert.deepEqual(otherCliStatePaths('agy'), []);
  assert.deepEqual(otherCliStatePaths('verify'), ['.gemini']);
  for (const rel of ['.codex', '.copilot', '.local/share/opencode', '.local/state/opencode', '.cache/opencode']) {
    assert.ok(CREDENTIAL_PATHS.includes(rel), `other coding-agent CLIs' sign-in stays a credential location: ${rel}`);
  }
});

test('under bubblewrap, contained verify commands cannot change the git configuration or add hooks', { skip: liveBwrap() ? false : 'bubblewrap with user namespaces is not available' }, () => {
  const dir = makeTempDir();
  try {
    const ws = path.join(dir, 'ws');
    fs.mkdirSync(ws);
    initGitRepo(ws, { 'a.txt': 'a\n' });
    fs.rmSync(path.join(ws, '.git', 'hooks'), { recursive: true, force: true });
    const program = path.join(ws, 'probe.mjs');
    fs.writeFileSync(program, WRITE_PROBE);

    const env = { ...process.env, CLAUDE_AGY_TEST_ISOLATED: '1' };
    const wrap = verifyContainment(ws, { contain: 'bwrap' }, env);
    assert.ok(wrap, 'a contained task contains its verify commands');
    const targets = {
      config: path.join(ws, '.git', 'config'),
      hook: path.join(ws, '.git', 'hooks', 'pre-commit'),
      workspace: path.join(ws, 'inside.txt'),
    };
    const resultFile = path.join(ws, 'result.json');
    const inv = wrap({ command: process.execPath, prefixArgs: [program], args: [resultFile, ...Object.values(targets)], cwd: ws, env: process.env });
    const res = spawnSync(inv.command, inv.args, { env: inv.env, encoding: 'utf8', timeout: 30000 });
    assert.equal(res.status, 0, res.stderr);
    const seen = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    assert.deepEqual(Object.fromEntries(Object.entries(targets).map(([k, p]) => [k, seen[p]])), {
      config: 'EROFS',
      hook: 'EROFS',
      workspace: 'written',
    });
  } finally {
    removeTempDir(dir);
  }
});

test('macOS Seatbelt profile escapes paths, denies credential reads after allow, and denies protected writes after allow', async () => {
  const { buildSeatbeltProfile, escapeSeatbeltString, resolveSeatbeltBinary } = await import('../scripts/lib/containment/seatbelt.mjs');
  assert.equal(escapeSeatbeltString('/tmp/a"b\\c'), '/tmp/a\\"b\\\\c');
  assert.throws(() => escapeSeatbeltString('/tmp/bad\npath'), /control characters/);

  const profile = buildSeatbeltProfile({
    writableDirs: ['/Users/dev/project'],
    stateDirs: ['/Users/dev/.gemini'],
    credentialPaths: ['/Users/dev/.ssh', '/Users/dev/.aws'],
    protectedReadOnlyPaths: ['/Users/dev/.gemini/settings.json', '/Users/dev/project/.git/config'],
    tempDirs: ['/tmp'],
  });
  const allowReadIdx = profile.indexOf('(allow file-read*)');
  const denyCredIdx = profile.indexOf('(deny file-read* (subpath "/Users/dev/.ssh")');
  const allowWriteIdx = profile.indexOf('(allow file-write* (subpath "/Users/dev/project"))');
  const denyGitIdx = profile.indexOf('(deny file-write* (subpath "/Users/dev/project/.git/config")');
  assert.ok(allowReadIdx >= 0 && denyCredIdx > allowReadIdx, 'credential deny must follow broad read allow');
  assert.ok(allowWriteIdx >= 0 && denyGitIdx > allowWriteIdx, 'protected write deny must follow workspace write allow');

  assert.throws(() => resolveSeatbeltBinary({ platform: 'win32' }), /requires macOS/);
});

test('--contain auto dispatches to bwrap on Linux, seatbelt on macOS, and fails closed on Windows', async () => {
  const { prepareContainment } = await import('../scripts/lib/containment/index.mjs');
  assert.throws(
    () => prepareContainment({ mode: 'auto', profile: 'agy', platform: 'win32', homeDir: '/home/u', env: {} }),
    /no OS containment backend/,
  );
  const darwinPlan = prepareContainment({
    mode: 'auto',
    profile: 'agy',
    platform: 'darwin',
    homeDir: '/Users/dev',
    realHome: '/Users/dev',
    env: {},
    fsProbe: {
      realpath: (p) => p,
      isFile: () => false,
      isDirectory: () => true,
      exists: () => false,
      isLink: () => false,
    },
    resolveBinary: () => '/usr/bin/sandbox-exec',
    probe: () => ({ ok: true, version: 'seatbelt', reason: null }),
  });
  assert.equal(darwinPlan?.mode, 'seatbelt');
});
