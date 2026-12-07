// The committed capability baseline and the comparison the canary runs
// against it. A baseline entry is a capability record without host-specific
// fields (binary path, error text), stamped with the date and platform it was
// recorded on. Drift that removes something a run mode depends on is
// "breaking"; version changes and flags that appear or disappear without
// touching a requirement are reported but do not fail the canary.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile } from '../journal.mjs';
import { readJsonSafe } from '../util.mjs';

/** @typedef {import('../capabilities.mjs').CapabilityRecord} CapabilityRecord */

/**
 * @typedef {object} BaselineEntry
 * @property {string} display_name
 * @property {string} recorded_at   Date (YYYY-MM-DD) the entry was probed.
 * @property {string} platform      process.platform of the recording host.
 * @property {string | null} version
 * @property {boolean} help_ok
 * @property {string[]} help_args
 * @property {string[]} flags
 * @property {string[]} required_flags
 * @property {string[]} missing_required
 * @property {Record<string, boolean>} capabilities
 * @property {string[]} forbidden_flags_present
 * @property {Record<string, import('../capabilities.mjs').ModeCapability>} modes
 * @property {Record<string, import('../capabilities.mjs').SubcommandCapability>} subcommands
 */

/**
 * @typedef {{ schema: number, clis: Record<string, BaselineEntry> }} Baseline
 */

/**
 * @typedef {object} CliDrift
 * @property {string} id
 * @property {'unchanged' | 'drift' | 'breaking' | 'not_installed' | 'not_in_baseline'} status
 * @property {boolean} breaking
 * @property {{ baseline: string | null, current: string | null, changed: boolean }} version
 * @property {string[]} added_flags     Flags in the current help that the baseline lacks; `acp --x` for subcommand flags.
 * @property {string[]} removed_flags
 * @property {string[]} gained          Capabilities present now and absent in the baseline.
 * @property {string[]} lost
 * @property {Record<string, string[]>} newly_missing Requirements per mode that the baseline met and this build does not.
 * @property {string[]} missing_required
 * @property {string[]} problems        Why the drift is breaking.
 * @property {string[]} notes
 */

export const BASELINE_SCHEMA = 1;
export const BASELINE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'baseline.json');

/**
 * @param {unknown} value
 * @returns {value is string[]}
 */
function isStringArray(value) {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

/**
 * @param {unknown} value
 * @returns {Record<string, any> | null}
 */
function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? /** @type {Record<string, any>} */ (value) : null;
}

/**
 * Checks the shape of a baseline read from disk. Returns the problems found;
 * an empty list means the baseline can be used.
 *
 * @param {unknown} data
 * @returns {string[]}
 */
export function validateBaseline(data) {
  const root = asRecord(data);
  if (!root) return ['baseline is not a JSON object'];
  const problems = [];
  if (root.schema !== BASELINE_SCHEMA) problems.push(`baseline schema must be ${BASELINE_SCHEMA}`);
  const clis = asRecord(root.clis);
  if (!clis) return [...problems, 'baseline has no "clis" object'];
  for (const [id, raw] of Object.entries(clis)) {
    const entry = asRecord(raw);
    if (!entry) {
      problems.push(`${id}: entry is not an object`);
      continue;
    }
    for (const key of ['display_name', 'recorded_at', 'platform']) {
      if (typeof entry[key] !== 'string') problems.push(`${id}: "${key}" must be a string`);
    }
    if (entry.version !== null && typeof entry.version !== 'string') problems.push(`${id}: "version" must be a string or null`);
    if (typeof entry.help_ok !== 'boolean') problems.push(`${id}: "help_ok" must be a boolean`);
    for (const key of ['help_args', 'flags', 'required_flags', 'missing_required', 'forbidden_flags_present']) {
      if (!isStringArray(entry[key])) problems.push(`${id}: "${key}" must be an array of strings`);
    }
    const caps = asRecord(entry.capabilities);
    if (!caps || !Object.values(caps).every((v) => typeof v === 'boolean')) {
      problems.push(`${id}: "capabilities" must map names to booleans`);
    }
    const modes = asRecord(entry.modes);
    if (!modes) {
      problems.push(`${id}: "modes" must be an object`);
    } else {
      for (const [mode, rawMode] of Object.entries(modes)) {
        const m = asRecord(rawMode);
        if (!m || typeof m.supported !== 'boolean' || !isStringArray(m.requires) || !isStringArray(m.missing)) {
          problems.push(`${id}: mode "${mode}" needs supported, requires and missing`);
        }
      }
    }
    const subs = asRecord(entry.subcommands);
    if (!subs) {
      problems.push(`${id}: "subcommands" must be an object`);
    } else {
      for (const [name, rawSub] of Object.entries(subs)) {
        const s = asRecord(rawSub);
        if (!s || typeof s.available !== 'boolean' || !isStringArray(s.flags)) {
          problems.push(`${id}: subcommand "${name}" needs available and flags`);
        }
      }
    }
  }
  return problems;
}

/**
 * Reads and checks a baseline file.
 *
 * @param {string} [file]
 * @returns {{ ok: true, baseline: Baseline, exists: boolean } | { ok: false, error: string }}
 */
export function loadBaseline(file = BASELINE_FILE) {
  const res = readJsonSafe(file, { requireObject: true });
  if (res.ok && !res.exists) return { ok: true, baseline: { schema: BASELINE_SCHEMA, clis: {} }, exists: false };
  if (!res.ok || res.empty) {
    const detail = res.ok ? 'empty file' : (/** @type {{ message?: string }} */ (res).message ?? res.error);
    return { ok: false, error: `Cannot read baseline ${file}: ${detail}` };
  }
  const problems = validateBaseline(res.data);
  if (problems.length > 0) return { ok: false, error: `Invalid baseline ${file}: ${problems.join('; ')}` };
  return { ok: true, baseline: /** @type {Baseline} */ (res.data), exists: true };
}

/**
 * The baseline form of a capability record.
 *
 * @param {CapabilityRecord} record
 * @param {{ recordedAt: string, platform: string }} meta
 * @returns {BaselineEntry}
 */
export function baselineEntry(record, meta) {
  return {
    display_name: record.display_name,
    recorded_at: meta.recordedAt,
    platform: meta.platform,
    version: record.version,
    help_ok: record.help_ok,
    help_args: [...record.help_args],
    flags: [...record.flags],
    required_flags: [...record.required_flags],
    missing_required: [...record.missing_required],
    capabilities: { ...record.capabilities },
    forbidden_flags_present: [...record.forbidden_flags_present],
    modes: Object.fromEntries(Object.entries(record.modes).map(([k, v]) => [k, { ...v, requires: [...v.requires], missing: [...v.missing] }])),
    subcommands: Object.fromEntries(Object.entries(record.subcommands).map(([k, v]) => [k, { ...v, flags: [...v.flags], forbidden_flags_present: [...v.forbidden_flags_present] }])),
  };
}

/**
 * A new baseline with the installed CLIs' records replacing their entries.
 * Entries of CLIs that are not installed here are kept, so a host without a
 * provider does not erase what another host recorded.
 *
 * @param {Baseline} previous
 * @param {Record<string, CapabilityRecord>} records
 * @param {{ recordedAt: string, platform: string }} meta
 * @returns {{ baseline: Baseline, updated: string[], kept: string[] }}
 */
export function mergeBaseline(previous, records, meta) {
  /** @type {Record<string, BaselineEntry>} */
  const clis = { ...previous.clis };
  const updated = [];
  for (const [id, record] of Object.entries(records)) {
    if (!record.installed) continue;
    clis[id] = baselineEntry(record, meta);
    updated.push(id);
  }
  const ordered = Object.fromEntries(Object.keys(clis).sort(compareIds).map((id) => [id, clis[id]]));
  const kept = Object.keys(ordered).filter((id) => !updated.includes(id));
  return { baseline: { schema: BASELINE_SCHEMA, clis: ordered }, updated, kept };
}

// agy first, then the providers in registry order, then anything else.
const ID_ORDER = ['agy', 'codex', 'gemini', 'copilot', 'opencode'];

/**
 * @param {string} a
 * @param {string} b
 */
function compareIds(a, b) {
  const ia = ID_ORDER.indexOf(a);
  const ib = ID_ORDER.indexOf(b);
  if (ia !== ib) return (ia === -1 ? ID_ORDER.length : ia) - (ib === -1 ? ID_ORDER.length : ib);
  return a.localeCompare(b);
}

/**
 * @param {Baseline} baseline
 * @param {string} [file]
 */
export function writeBaseline(baseline, file = BASELINE_FILE) {
  atomicWriteFile(file, `${JSON.stringify(baseline, null, 2)}\n`);
}

/**
 * @param {readonly string[]} a
 * @param {readonly string[]} b
 */
function minus(a, b) {
  const set = new Set(b);
  return a.filter((x) => !set.has(x));
}

/**
 * Every flag of a record or entry, subcommand flags prefixed with the
 * subcommand name.
 *
 * @param {{ flags: string[], subcommands: Record<string, { flags: string[] }> }} rec
 */
function allFlags(rec) {
  const out = [...rec.flags];
  for (const [name, sub] of Object.entries(rec.subcommands)) out.push(...sub.flags.map((f) => `${name} ${f}`));
  return out;
}

/**
 * @param {string} id
 * @returns {CliDrift}
 */
function emptyDrift(id) {
  return {
    id,
    status: 'unchanged',
    breaking: false,
    version: { baseline: null, current: null, changed: false },
    added_flags: [],
    removed_flags: [],
    gained: [],
    lost: [],
    newly_missing: {},
    missing_required: [],
    problems: [],
    notes: [],
  };
}

/**
 * Compares one CLI's current record with its baseline entry.
 *
 * @param {string} id
 * @param {BaselineEntry | undefined} base
 * @param {CapabilityRecord} current
 * @param {{ platform?: string }} [opts]
 * @returns {CliDrift}
 */
export function compareRecord(id, base, current, opts = {}) {
  const drift = emptyDrift(id);
  drift.version.baseline = base?.version ?? null;
  drift.version.current = current.version;

  if (!current.installed) {
    drift.status = 'not_installed';
    drift.notes.push(base
      ? `${current.display_name} is not installed here; its baseline entry was not checked.`
      : `${current.display_name} is not installed here.`);
    return drift;
  }

  drift.missing_required = [...current.missing_required];
  if (!base) {
    drift.status = 'not_in_baseline';
    if (!current.help_ok) drift.problems.push(`\`${current.help_args.join(' ')}\` failed: ${current.error ?? 'unknown error'}`);
    if (current.missing_required.length > 0) drift.problems.push(`missing required flags: ${current.missing_required.join(', ')}`);
    drift.breaking = drift.problems.length > 0;
    drift.notes.push('No baseline entry; run the canary with --update-baseline to record one.');
    return drift;
  }

  const platform = opts.platform ?? process.platform;
  if (base.platform !== platform) {
    drift.notes.push(`Baseline recorded on ${base.platform}; this host is ${platform}.`);
  }
  drift.version.changed = base.version !== current.version;

  if (base.help_ok && !current.help_ok) {
    drift.problems.push(`\`${current.help_args.join(' ')}\` no longer succeeds: ${current.error ?? 'unknown error'}`);
  }
  const nowFlags = allFlags(current);
  const baseFlags = allFlags(base);
  drift.added_flags = minus(nowFlags, baseFlags).sort();
  drift.removed_flags = minus(baseFlags, nowFlags).sort();

  const capNames = [...new Set([...Object.keys(base.capabilities), ...Object.keys(current.capabilities)])].sort();
  drift.gained = capNames.filter((n) => current.capabilities[n] === true && base.capabilities[n] !== true);
  drift.lost = capNames.filter((n) => base.capabilities[n] === true && current.capabilities[n] !== true);

  const newlyMissingRequired = minus(current.missing_required, base.missing_required);
  if (newlyMissingRequired.length > 0) {
    drift.problems.push(`required flags no longer listed: ${newlyMissingRequired.join(', ')}`);
  }
  for (const [mode, info] of Object.entries(current.modes)) {
    if (!info.supported) continue;
    const before = base.modes[mode]?.missing ?? [];
    const fresh = minus(info.missing, before);
    if (fresh.length === 0) continue;
    drift.newly_missing[mode] = fresh;
    drift.problems.push(`${mode} now lacks ${fresh.join(', ')}`);
  }

  drift.breaking = drift.problems.length > 0;
  const changed = drift.version.changed || drift.added_flags.length > 0 || drift.removed_flags.length > 0
    || drift.gained.length > 0 || drift.lost.length > 0;
  drift.status = drift.breaking ? 'breaking' : (changed ? 'drift' : 'unchanged');
  return drift;
}

/**
 * Compares every probed CLI with the baseline.
 *
 * @param {Baseline} baseline
 * @param {Record<string, CapabilityRecord>} records
 * @param {{ platform?: string }} [opts]
 * @returns {{ status: 'NO_DRIFT' | 'DRIFT' | 'BREAKING_DRIFT', breaking: string[], clis: Record<string, CliDrift> }}
 */
export function compareAll(baseline, records, opts = {}) {
  /** @type {Record<string, CliDrift>} */
  const clis = {};
  const breaking = [];
  let anyDrift = false;
  for (const [id, record] of Object.entries(records)) {
    const drift = compareRecord(id, baseline.clis[id], record, opts);
    clis[id] = drift;
    if (drift.breaking) breaking.push(...drift.problems.map((p) => `${id}: ${p}`));
    if (drift.status === 'drift' || drift.status === 'not_in_baseline') anyDrift = true;
  }
  const status = breaking.length > 0 ? 'BREAKING_DRIFT' : (anyDrift ? 'DRIFT' : 'NO_DRIFT');
  return { status, breaking, clis };
}
