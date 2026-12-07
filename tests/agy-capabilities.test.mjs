import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { EXIT } from '../scripts/lib/cli.mjs';
import {
  extractLongFlags,
  probeAgyCapabilities,
  probeAllCapabilities,
  probeContainmentReadiness,
  probeProviderCapabilities,
} from '../scripts/lib/capabilities.mjs';
import { CliError } from '../scripts/lib/cli.mjs';
import {
  BASELINE_SCHEMA,
  baselineEntry,
  compareAll,
  compareRecord,
  loadBaseline,
  mergeBaseline,
  validateBaseline,
} from '../scripts/lib/compat/drift.mjs';
import { renderCompatibility } from '../scripts/lib/compat/render.mjs';
import { buildScheduleCommand, parseScheduleTime } from '../scripts/lib/compat/schedule.mjs';
import { checkCompatibilityDoc } from '../scripts/gen-compat.mjs';
import { listProviders } from '../scripts/lib/providers/index.mjs';
import { REPO_ROOT, baseEnv, runWrapperAsync, withTempDir } from './helpers/agy-harness.mjs';

const FAKES = path.join(REPO_ROOT, 'tests', 'fakes');
const CANARY = path.join(REPO_ROOT, 'scripts', 'canary.mjs');
const META = { recordedAt: '2026-01-02', platform: process.platform };

function probeEnv(extra = {}) {
  return baseEnv({
    CODEX_BIN: path.join(FAKES, 'fake-codex.mjs'),
    GEMINI_BIN: path.join(FAKES, 'fake-gemini.mjs'),
    COPILOT_BIN: path.join(FAKES, 'fake-copilot.mjs'),
    OPENCODE_BIN: path.join(FAKES, 'fake-opencode.mjs'),
    ...extra,
  });
}

function runCanary(args, env) {
  const res = spawnSync(process.execPath, [CANARY, ...args, '--compact'], {
    cwd: REPO_ROOT, env, shell: false, windowsHide: true, encoding: 'utf8', timeout: 120000,
  });
  let json = null;
  try { json = JSON.parse(String(res.stdout || '').trim()); } catch {}
  return { code: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

test('long flags are collected from help text once each, sorted', () => {
  const text = 'Usage:\n  -p, --print   Print\n  --mode string  (accept-edits, auto)\n  [--add-dir]\n  needs --output-format stream-json; see --print\n';
  assert.deepEqual(extractLongFlags(text), ['--add-dir', '--mode', '--output-format', '--print']);
  assert.deepEqual(extractLongFlags(''), []);
});

test('the agy probe reports version, safety flags, ACP and what each mode needs', () => {
  const record = probeAgyCapabilities({ env: probeEnv() });
  assert.equal(record.installed, true);
  assert.equal(record.version, '1.5.16');
  assert.equal(record.help_ok, true);
  for (const flag of ['--settings', '--mode', '--print-timeout', '--add-dir', '--disable-slash-commands', '--json-schema', '--sandbox']) {
    assert.equal(record.capabilities[flag], true, flag);
  }
  assert.equal(record.capabilities.acp, true);
  assert.equal(record.capabilities['acp --sandbox'], true);
  assert.deepEqual(record.missing_required, []);
  for (const mode of Object.values(record.modes)) assert.deepEqual(mode.missing, []);
  assert.equal(record.subcommands.acp.available, true);
  assert.deepEqual(record.subcommands.acp.forbidden_flags_present, ['--dangerously-skip-permissions']);
  assert.deepEqual(record.forbidden_flags_present, ['--mode', '--settings']);
  assert.ok(record.flags.includes('--json-schema'));
});

test('the agy probe names the flags a build lacks', () => {
  const help = ['Usage of agy:', '  --mode string', '  --input-format string', '  --output-format string', '  --add-dir string'].join('\n');
  const acpHelp = 'Usage: agy acp [flags]\n\nFlags:\n  --add-dir   Add a directory\n';
  const record = probeAgyCapabilities({ env: probeEnv({ FAKE_AGY_HELP_TEXT: help, FAKE_AGY_ACP_HELP_TEXT: acpHelp }) });
  assert.deepEqual(record.missing_required, ['--settings', '--print-timeout', '--disable-slash-commands']);
  assert.deepEqual(record.modes['read-only'].missing, ['--settings']);
  assert.deepEqual(record.modes['workspace-write'].missing, []);
  assert.deepEqual(record.modes.acp.missing, []);
  assert.deepEqual(record.modes['client-enforcement'].missing, ['acp --sandbox']);
  assert.equal(record.capabilities['--json-schema'], false);
});

test('a failing acp help means ACP is unavailable', () => {
  const record = probeAgyCapabilities({ env: probeEnv({ FAKE_AGY_ACP_HELP_TEXT: 'unknown command "acp"', FAKE_AGY_ACP_HELP_EXIT: '1' }) });
  assert.equal(record.subcommands.acp.available, false);
  assert.deepEqual(record.subcommands.acp.flags, []);
  assert.deepEqual(record.modes.acp.missing, ['acp']);
  assert.deepEqual(record.modes['client-enforcement'].missing, ['acp', 'acp --sandbox']);
});

test('a CLI that cannot be found is reported as not installed instead of failing', () => {
  return withTempDir(async (dir) => {
    const missing = path.join(dir, 'no-such-agy.exe');
    const agy = probeAgyCapabilities({ env: probeEnv({ AGY_BIN: missing }) });
    assert.equal(agy.installed, false);
    assert.match(agy.error ?? '', /does not exist/);
    const codex = probeProviderCapabilities('codex', { env: probeEnv({ CODEX_BIN: missing }) });
    assert.equal(codex.installed, false);
    assert.match(codex.error ?? '', /not found/);
  });
});

test('provider probes check the adapter flags of every mode and list refused flags', () => {
  const records = probeAllCapabilities({ env: probeEnv(), only: ['codex', 'gemini', 'copilot', 'opencode'] });
  assert.deepEqual(Object.keys(records), ['codex', 'gemini', 'copilot', 'opencode']);
  assert.equal(records.codex.version, '0.174.0');
  for (const flag of ['--approve-for-me', '--dangerously-bypass-hook-trust', '--trust', '--worktree', '--cyber-access-program']) {
    assert.ok(records.codex.forbidden_flags_present.includes(flag), flag);
  }
  assert.equal(records.copilot.version, '1.0.91');
  assert.deepEqual(records.codex.help_args, ['exec', '--help']);
  for (const record of Object.values(records)) {
    assert.equal(record.help_ok, true, record.id);
    assert.deepEqual(record.missing_required, [], record.id);
  }
  assert.equal(records.gemini.capabilities['--allowed-mcp-server-names'], true);
  assert.ok(records.gemini.forbidden_flags_present.includes('--yolo'));
  assert.deepEqual(records.opencode.forbidden_flags_present, ['--auto']);
  assert.equal(records.opencode.modes['workspace-write'].supported, false);
  assert.deepEqual(records.opencode.modes['workspace-write'].requires, []);

  const noSandbox = probeProviderCapabilities('copilot', { env: probeEnv({ FAKE_PROVIDER_HELP_OMIT: '--sandbox' }) });
  assert.deepEqual(noSandbox.modes['workspace-write'].missing, ['--sandbox']);
  assert.deepEqual(noSandbox.modes['read-only'].missing, []);
  assert.equal(noSandbox.capabilities['--sandbox'], false);
});

test('drift: version and flag changes are reported without breaking', () => {
  const base = baselineEntry(probeAgyCapabilities({ env: probeEnv() }), META);
  const same = compareRecord('agy', base, probeAgyCapabilities({ env: probeEnv() }), { platform: process.platform });
  assert.equal(same.status, 'unchanged');
  assert.equal(same.breaking, false);

  const newer = probeAgyCapabilities({ env: probeEnv({ FAKE_AGY_VERSION: 'agy version 1.5.30' }) });
  const help = `${['Usage of agy:', '  --mode string', '  --input-format string', '  --output-format string', '  --settings string',
    '  --sandbox', '  --print-timeout duration', '  --add-dir string', '  --disable-slash-commands', '  --json-schema string'].join('\n')}\n  --yolo  Approve everything`;
  const changed = probeAgyCapabilities({ env: probeEnv({ FAKE_AGY_VERSION: 'agy version 1.5.30', FAKE_AGY_HELP_TEXT: help }) });
  const versionOnly = compareRecord('agy', base, newer, { platform: process.platform });
  assert.equal(versionOnly.status, 'drift');
  assert.deepEqual(versionOnly.version, { baseline: '1.5.16', current: '1.5.30', changed: true });
  const flags = compareRecord('agy', base, changed, { platform: process.platform });
  assert.equal(flags.breaking, false);
  assert.deepEqual(flags.added_flags, ['--yolo']);
  assert.deepEqual(flags.removed_flags, ['--effort', '--model', '--resume']);
});

test('drift: losing a flag a mode depends on is breaking', () => {
  const base = baselineEntry(probeAgyCapabilities({ env: probeEnv() }), META);
  const help = ['Usage of agy:', '  --mode string', '  --input-format string', '  --output-format string', '  --print-timeout duration',
    '  --add-dir string', '  --disable-slash-commands'].join('\n');
  const acpHelp = 'Usage: agy acp [flags]\n  --add-dir x\n';
  const current = probeAgyCapabilities({ env: probeEnv({ FAKE_AGY_HELP_TEXT: help, FAKE_AGY_ACP_HELP_TEXT: acpHelp }) });
  const drift = compareRecord('agy', base, current, { platform: process.platform });
  assert.equal(drift.status, 'breaking');
  assert.deepEqual(drift.newly_missing, { 'read-only': ['--settings'], 'client-enforcement': ['acp --sandbox'] });
  assert.ok(drift.lost.includes('--settings'));
  assert.ok(drift.removed_flags.includes('acp --sandbox'));
  assert.ok(drift.problems.some((p) => /required flags no longer listed: --settings/.test(p)));
});

test('drift: a gap the baseline already had is not reported again', () => {
  const env = probeEnv({ FAKE_PROVIDER_HELP_OMIT: '--sandbox' });
  const record = probeProviderCapabilities('copilot', { env });
  const drift = compareRecord('copilot', baselineEntry(record, META), probeProviderCapabilities('copilot', { env }), { platform: process.platform });
  assert.equal(drift.status, 'unchanged');
  const fixed = compareRecord('copilot', baselineEntry(record, META), probeProviderCapabilities('copilot', { env: probeEnv() }), { platform: process.platform });
  assert.equal(fixed.status, 'drift');
  assert.deepEqual(fixed.gained, ['--sandbox']);
});

test('drift: missing CLIs and CLIs without a baseline entry', () => {
  const missing = probeProviderCapabilities('codex', { env: probeEnv({ CODEX_BIN: path.join(REPO_ROOT, 'no-such-codex') }) });
  const present = probeProviderCapabilities('codex', { env: probeEnv() });
  const result = compareAll({ schema: BASELINE_SCHEMA, clis: { codex: baselineEntry(present, { ...META, platform: 'linux' }) } }, {
    codex: missing,
    gemini: probeProviderCapabilities('gemini', { env: probeEnv() }),
  }, { platform: 'win32' });
  assert.equal(result.clis.codex.status, 'not_installed');
  assert.equal(result.clis.gemini.status, 'not_in_baseline');
  assert.equal(result.status, 'DRIFT');
  const platformNote = compareRecord('codex', baselineEntry(present, { ...META, platform: 'linux' }), present, { platform: 'win32' });
  assert.ok(platformNote.notes.some((n) => /recorded on linux/.test(n)));
});

test('baseline merge keeps entries of CLIs that are not installed here and orders ids', () => {
  const codex = baselineEntry(probeProviderCapabilities('codex', { env: probeEnv() }), META);
  const previous = { schema: BASELINE_SCHEMA, clis: { codex } };
  const records = {
    codex: probeProviderCapabilities('codex', { env: probeEnv({ CODEX_BIN: path.join(REPO_ROOT, 'no-such-codex') }) }),
    agy: probeAgyCapabilities({ env: probeEnv() }),
  };
  const { baseline, updated, kept } = mergeBaseline(previous, records, { recordedAt: '2026-02-03', platform: 'win32' });
  assert.deepEqual(Object.keys(baseline.clis), ['agy', 'codex']);
  assert.deepEqual(updated, ['agy']);
  assert.deepEqual(kept, ['codex']);
  assert.equal(baseline.clis.codex.recorded_at, '2026-01-02');
  assert.equal(baseline.clis.agy.recorded_at, '2026-02-03');
  assert.equal('binary' in baseline.clis.agy, false);
  assert.deepEqual(validateBaseline(baseline), []);
});

test('baseline validation rejects malformed files', () => {
  assert.deepEqual(validateBaseline([]), ['baseline is not a JSON object']);
  assert.ok(validateBaseline({ schema: 2, clis: {} }).some((p) => /schema/.test(p)));
  assert.ok(validateBaseline({ schema: 1, clis: { agy: { display_name: 'x' } } }).some((p) => /help_ok/.test(p)));
  return withTempDir(async (dir) => {
    const file = path.join(dir, 'baseline.json');
    fs.writeFileSync(file, '{"schema": 1, "clis": {"agy": 5}}');
    const loaded = loadBaseline(file);
    assert.equal(loaded.ok, false);
    const absent = loadBaseline(path.join(dir, 'none.json'));
    assert.equal(absent.ok, true);
    assert.equal(absent.ok && absent.exists, false);
  });
});

test('canary records a baseline, reports no drift, and fails only on breaking drift', () => {
  return withTempDir(async (dir) => {
    const baseline = path.join(dir, 'baseline.json');
    const env = probeEnv();
    const update = runCanary(['--update-baseline', '--baseline', baseline], env);
    assert.equal(update.code, EXIT.SUCCESS, update.stdout + update.stderr);
    assert.equal(update.json.status, 'BASELINE_UPDATED');
    assert.deepEqual(update.json.updated, ['agy', 'codex', 'gemini', 'copilot', 'opencode']);
    assert.doesNotMatch(fs.readFileSync(baseline, 'utf8'), /fake-agy|fakes/);

    const report = path.join(dir, 'report.json');
    const clean = runCanary(['--baseline', baseline, '--output', report], env);
    assert.equal(clean.code, EXIT.SUCCESS, clean.stdout + clean.stderr);
    assert.equal(clean.json.status, 'NO_DRIFT');
    assert.equal(clean.json.turn, null);
    assert.equal(JSON.parse(fs.readFileSync(report, 'utf8')).status, 'NO_DRIFT');

    const version = runCanary(['--baseline', baseline], probeEnv({ FAKE_AGY_VERSION: 'agy version 1.6.0' }));
    assert.equal(version.code, EXIT.SUCCESS);
    assert.equal(version.json.status, 'DRIFT');
    assert.equal(version.json.clis.agy.version.changed, true);
    const strict = runCanary(['--baseline', baseline, '--strict', '--only', 'agy'], probeEnv({ FAKE_AGY_VERSION: 'agy version 1.6.0' }));
    assert.equal(strict.code, EXIT.AGY_FAILED);
    assert.deepEqual(Object.keys(strict.json.clis), ['agy']);

    const broken = runCanary(['--baseline', baseline, '--only', 'gemini'], probeEnv({ FAKE_PROVIDER_HELP_OMIT: '--admin-policy' }));
    assert.equal(broken.code, EXIT.CLI_FLAG_ERROR);
    assert.equal(broken.json.status, 'BREAKING_DRIFT');
    assert.ok(broken.json.breaking.some((b) => /^gemini: .*--admin-policy/.test(b)));
  });
});

test('canary --turns runs one read-only turn on the cheapest model', () => {
  return withTempDir(async (dir) => {
    const baseline = path.join(dir, 'baseline.json');
    const env = probeEnv({ FAKE_AGY_RESPONSE: 'OK', CLAUDE_AGY_CACHE_DIR: path.join(dir, 'cache') });
    runCanary(['--update-baseline', '--baseline', baseline, '--only', 'agy'], env);
    const res = runCanary(['--baseline', baseline, '--only', 'agy', '--turns'], env);
    assert.equal(res.code, EXIT.SUCCESS, res.stdout + res.stderr);
    assert.equal(res.json.turn.ok, true);
    assert.equal(res.json.turn.model, 'gemini-4-hydrogen-low');
    assert.equal(res.json.turn.workspace_unchanged, true);

    const wrong = runCanary(['--baseline', baseline, '--only', 'agy', '--turns'], { ...env, FAKE_AGY_RESPONSE: 'Something else' });
    assert.notEqual(wrong.code, EXIT.SUCCESS);
    assert.equal(wrong.json.turn.response_matches, false);
  });
});

test('canary refuses conflicting and unknown options', () => {
  const env = probeEnv();
  for (const args of [['--turns', '--update-baseline'], ['--at', '10:00'], ['--only', 'claude'], ['--bogus']]) {
    const res = runCanary(args, env);
    assert.equal(res.code, EXIT.USAGE_ERROR, args.join(' '));
    assert.equal(res.json.status, 'USAGE_ERROR');
  }
});

test('the schedule helper prints a command and installs nothing', () => {
  assert.deepEqual(parseScheduleTime('07:05'), { hour: 7, minute: 5 });
  assert.throws(() => parseScheduleTime('25:00'), /24-hour time/);
  const win = buildScheduleCommand({
    platform: 'win32', at: { hour: 6, minute: 30 }, output: 'C:\\Users\\me\\canary report.json',
    nodePath: 'C:\\Program Files\\nodejs\\node.exe', scriptPath: 'C:\\plugin\\scripts\\canary.mjs',
  });
  assert.equal(win.kind, 'schtasks');
  assert.equal(win.command, 'schtasks /Create /TN "claude-agy canary" /SC DAILY /ST 06:30 /TR "\\"C:\\Program Files\\nodejs\\node.exe\\" \\"C:\\plugin\\scripts\\canary.mjs\\" --output \\"C:\\Users\\me\\canary report.json\\""');
  const cron = buildScheduleCommand({
    platform: 'linux', at: { hour: 9, minute: 0 }, output: "/home/me/it's.json",
    nodePath: '/usr/bin/node', scriptPath: '/opt/plugin/scripts/canary.mjs', pathEnv: '/usr/bin:/bin',
  });
  assert.equal(cron.command, "0 9 * * * PATH='/usr/bin:/bin' '/usr/bin/node' '/opt/plugin/scripts/canary.mjs' --output '/home/me/it'\\''s.json' >/dev/null 2>&1");

  return withTempDir(async (dir) => {
    const output = path.join(dir, 'report.json');
    const res = spawnSync(process.execPath, [CANARY, '--print-schedule', '--at', '08:15', '--output', output], {
      cwd: REPO_ROOT, env: probeEnv(), shell: false, windowsHide: true, encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, process.platform === 'win32' ? /^schtasks \/Create .*\/ST 08:15 / : /^15 8 \* \* \* /);
    assert.equal(fs.existsSync(output), false);
  });
});

test('the compatibility page marks refused modes and matches the committed file', () => {
  const env = probeEnv({ FAKE_PROVIDER_HELP_OMIT: '--sandbox' });
  const records = probeAllCapabilities({ env });
  const { baseline } = mergeBaseline({ schema: BASELINE_SCHEMA, clis: {} }, records, META);
  const markdown = renderCompatibility(baseline, listProviders());
  assert.match(markdown, /\| Copilot CLI \(`copilot`\) \| 1\.0\.91 \| 2026-01-02, [a-z0-9]+ \| yes \| refused: build lacks `--sandbox` \|/);
  assert.match(markdown, /\| opencode \(`opencode`\) \| 2\.0\.32 \| [^|]+ \| yes \| no \| no \| no \|/);
  assert.match(markdown, /### agy\n\n- \*\*Headless Auto can report a false fallback \(upstream issue #1787\)\.\*\*/);
  assert.equal(renderCompatibility(baseline, listProviders()), markdown);
  const committed = checkCompatibilityDoc();
  assert.equal(committed.ok, true, committed.error ?? '');
});

test('doctor and doctor --provider include the capability records', async () => {
  const doctor = await runWrapperAsync(['doctor']);
  assert.equal(doctor.code, EXIT.SUCCESS, doctor.stdout + doctor.stderr);
  assert.equal(doctor.json.capabilities.version, '1.5.16');
  assert.equal(doctor.json.capabilities.capabilities['acp --sandbox'], true);

  const noSandbox = await runWrapperAsync(['doctor'], { env: { FAKE_AGY_ACP_HELP_TEXT: 'Usage: agy acp [flags]\n  --add-dir x' } });
  assert.deepEqual(noSandbox.json.capabilities.modes['client-enforcement'].missing, ['acp --sandbox']);
  assert.ok(noSandbox.json.warnings.some((w) => /lacks acp --sandbox, which client-enforcement runs depend on/.test(w)));

  await withTempDir(async (dir) => {
    const res = await runWrapperAsync(['doctor', '--provider', 'gemini'], {
      env: { GEMINI_BIN: path.join(FAKES, 'fake-gemini.mjs'), CLAUDE_AGY_CACHE_DIR: path.join(dir, 'cache') },
      cwd: dir,
    });
    assert.equal(res.code, EXIT.SUCCESS, res.stdout + res.stderr);
    assert.equal(res.json.capabilities.id, 'gemini');
    assert.equal(res.json.capabilities.version, '0.39.0');
    assert.deepEqual(res.json.capabilities.modes['workspace-write'].missing, []);
  });
});

test('containment readiness: bubblewrap only on Linux and WSL2, docker never', () => {
  const noSpawn = () => assert.fail('nothing may run on a host that cannot contain');
  const win = probeContainmentReadiness({ platform: 'win32', resolveBinary: noSpawn, probe: noSpawn });
  assert.equal(win.bwrap.available, false);
  assert.match(win.bwrap.reason ?? '', /Linux or WSL2 host; this host is win32/);
  assert.equal(win.docker.available, false);
  assert.match(win.docker.reason, /Docker containment is not supported/);

  const wsl1 = probeContainmentReadiness({ platform: 'linux', wsl: { isWsl: true, wslVersion: 1 }, resolveBinary: noSpawn, probe: noSpawn });
  assert.match(wsl1.bwrap.reason ?? '', /WSL2/);

  const linux = { platform: 'linux', wsl: { isWsl: false, wslVersion: null } };
  const missing = probeContainmentReadiness({
    ...linux,
    resolveBinary: () => { throw new CliError('no bwrap executable was found on PATH. The run was refused rather than started without containment. Hint: x', 17, 'CONTAINMENT_UNAVAILABLE'); },
    probe: noSpawn,
  });
  assert.equal(missing.bwrap.reason, 'no bwrap executable was found on PATH.');

  const blocked = probeContainmentReadiness({
    ...linux,
    resolveBinary: () => '/usr/bin/bwrap',
    probe: () => ({ ok: false, version: '0.11.0', reason: 'bubblewrap could not create its namespaces on this host: Operation not permitted' }),
  });
  assert.deepEqual(blocked.bwrap, { available: false, binary: '/usr/bin/bwrap', version: '0.11.0', reason: 'bubblewrap could not create its namespaces on this host: Operation not permitted' });

  const ready = probeContainmentReadiness({ ...linux, resolveBinary: () => '/usr/bin/bwrap', probe: () => ({ ok: true, version: '0.11.0', reason: null }) });
  assert.deepEqual(ready.bwrap, { available: true, binary: '/usr/bin/bwrap', version: '0.11.0', reason: null });
});

test('doctor reports containment readiness and warns when configured containment cannot start', async () => {
  const plain = await runWrapperAsync(['doctor']);
  assert.equal(plain.json.containment.platform, 'win32');
  assert.equal(plain.json.containment.bwrap.available, false);
  assert.equal(plain.json.warnings.some((w) => /containment is set to bwrap/.test(w)), false);

  const configured = await runWrapperAsync(['doctor'], { env: { CLAUDE_PLUGIN_OPTION_CONTAINMENT: 'bwrap' } });
  assert.ok(configured.json.warnings.some((w) => /containment is set to bwrap, so every run will be refused \(exit 17\)/.test(w)), JSON.stringify(configured.json.warnings));

  await withTempDir(async (dir) => {
    const res = await runWrapperAsync(['doctor', '--provider', 'opencode'], {
      env: { OPENCODE_BIN: path.join(FAKES, 'fake-opencode.mjs'), CLAUDE_AGY_CACHE_DIR: path.join(dir, 'cache') },
      cwd: dir,
    });
    assert.equal(res.json.containment.bwrap.available, false);
  });
});
