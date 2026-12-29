/**
 * Which asset groups a --sync manages. A selection narrows the recorded
 * migration scope; excluded groups are left untouched by sync: not updated,
 * not pruned and not removed. The selection is recorded in the manifest and
 * changed only by a sync command line that states one.
 */

import { ONLY_GROUPS, SYNC_PRESETS } from './cli-args.mjs';

export const ASSET_GROUPS = Object.freeze(Object.keys(ONLY_GROUPS));

/**
 * The manifest form of a selection: null when every group is selected.
 * @param {Iterable<string>} selected
 * @returns {string[] | null}
 */
export function selectionForManifest(selected) {
  const known = new Set(ASSET_GROUPS);
  const list = [...new Set(selected)].filter((group) => known.has(group)).sort();
  return list.length === ASSET_GROUPS.length ? null : list;
}

function sameSelection(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Resolve the sync selection from flags and the manifest's recorded value.
 * @param {{ preset?: string | null, only?: Set<string> | null, exclude?: Set<string> | null, recorded?: string[] | null }} input
 */
export function resolveSyncSelection(/** @type {{ preset?: string | null, only?: Set<string> | null, exclude?: Set<string> | null, recorded?: string[] | null }} */ { preset = null, only = null, exclude = null, recorded = null } = {}) {
  const flagsGiven = Boolean(preset || (only && only.size > 0) || (exclude && exclude.size > 0));
  let selected;
  /** @type {'all' | 'flags' | 'manifest'} */
  let source = 'all';
  let presetName = preset || null;
  if (preset) {
    selected = new Set(SYNC_PRESETS[preset].groups);
    source = 'flags';
  } else if (only && only.size > 0) {
    selected = new Set([...only].filter((group) => Object.prototype.hasOwnProperty.call(ONLY_GROUPS, group)));
    source = 'flags';
    presetName = null;
  } else if (Array.isArray(recorded) && recorded.length > 0) {
    selected = new Set(recorded.filter((group) => Object.prototype.hasOwnProperty.call(ONLY_GROUPS, group)));
    source = 'manifest';
    presetName = null;
  } else {
    selected = new Set(ASSET_GROUPS);
    source = 'all';
    presetName = 'all';
  }
  if (exclude && exclude.size > 0) {
    for (const group of exclude) selected.delete(group);
    if (source !== 'flags') source = 'flags';
    if (!preset) presetName = null;
  }
  const selectedGroups = ASSET_GROUPS.filter((group) => selected.has(group));
  const stored = selectionForManifest(selectedGroups);
  const recordedStored = Array.isArray(recorded) && recorded.length > 0 ? selectionForManifest(recorded) : null;
  return {
    selectedGroups,
    stored,
    preset: presetName,
    source,
    flagsGiven,
    changed: !sameSelection(stored, recordedStored),
    recorded: Array.isArray(recorded) ? recorded : null,
  };
}

/**
 * The report a sync dry-run, check or apply gives about what it manages and
 * what it would sync. `rows` carries per-group counts filled by the caller.
 * @param {{ selectedGroups: string[], stored: string[] | null, preset: string | null, source: string, changed: boolean, recorded: string[] | null }} selection
 * @param {Array<{ group: string, discovered: number, planned: number, status?: string }>} rows
 */
export function buildSyncSelectionReport(selection, rows) {
  const selected = new Set(selection.selectedGroups);
  const byGroup = new Map(rows.map((row) => [row.group, row]));
  return {
    selected: selection.selectedGroups,
    excluded: ASSET_GROUPS.filter((group) => !selected.has(group)),
    preset: selection.preset,
    source: selection.source,
    changed_from_manifest: selection.changed,
    stored_in_manifest: selection.stored,
    groups: ASSET_GROUPS.map((group) => {
      /** @type {{ group: string, discovered: number, planned: number, status?: string } | undefined} */
      const row = byGroup.get(group);
      const planned = row ? row.planned : 0;
      return {
        group,
        selected: selected.has(group),
        discovered: row ? row.discovered : 0,
        planned,
        status: selected.has(group) ? (planned > 0 ? 'changes' : 'in_sync') : 'excluded',
      };
    }),
    presets: Object.entries(SYNC_PRESETS).map(([name, preset]) => ({
      name,
      description: preset.description,
      groups: [...preset.groups],
    })),
    granular: `--sync-only <groups> or --sync-exclude <groups> with a comma-separated list of: ${ASSET_GROUPS.join(', ')}`,
  };
}
