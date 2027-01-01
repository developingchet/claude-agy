/**
 * Sorts the operations of a fresh migration plan against the manifest of the
 * last apply, for `--sync`.
 *
 * Three hashes decide each file: the content the fresh plan would write now
 * (the current source), the content the last apply wrote (the manifest), and
 * the destination as it is on disk. A source change shows as a fresh hash that
 * differs from the recorded one; a user edit shows as a destination that
 * differs from the recorded one. A recorded hash the manifest key does not
 * vouch for is ignored: a destination that differs from the fresh content is
 * then a conflict, and a file whose source is gone is kept.
 */

import fs from 'node:fs';
import path from 'node:path';

import { removableNamespaceRoot, unsafeDestinationReason } from './destination-guard.mjs';
import {
  executeBits,
  isDirectory,
  isRegularFile,
  normalizePathForCompare,
  safeRealpath,
  sha256Hex,
} from './fs-utils.mjs';
import { shellQuote } from './output.mjs';
import { isInsideRoot } from './path-guard.mjs';

/**
 * Return POSIX path segments when `targetPath` lies strictly inside `rootDir`,
 * or null otherwise. Uses `normalizePathForCompare` so Windows casing and
 * separator differences compare consistently. Rejects `.` and `..` segments.
 * @param {string} rootDir
 * @param {string} targetPath
 * @returns {string[] | null}
 */
export function relativeSegmentsUnder(rootDir, targetPath) {
  const base = normalizePathForCompare(rootDir).replace(/\\/g, '/').replace(/\/+$/, '');
  const full = normalizePathForCompare(targetPath).replace(/\\/g, '/');
  if (!base || !full.startsWith(`${base}/`)) return null;
  const rel = full.slice(base.length + 1);
  if (!rel) return null;
  const segments = rel.split('/').filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => seg === '.' || seg === '..')) return null;
  return segments;
}

/**
 * Check whether `relSegments` points to a regular file matching `sha256` inside
 * a valid native AGY skill directory under `nativeRoot`, without matching
 * `target` itself or resolving back into `excludedPluginDir`.
 * @param {string} nativeRoot
 * @param {string} label
 * @param {string[]} relSegments
 * @param {string} target
 * @param {string} sha256
 * @param {string | null} excludedPluginDir
 * @returns {string | null}
 */
function matchesNativeRoot(nativeRoot, label, relSegments, target, sha256, excludedPluginDir) {
  if (relSegments.length < 2 || !isDirectory(nativeRoot)) return null;
  const skillMd = path.join(nativeRoot, relSegments[0], 'SKILL.md');
  const candidate = path.join(nativeRoot, ...relSegments);
  if (!isRegularFile(skillMd) || !isRegularFile(candidate)) return null;
  if (normalizePathForCompare(candidate) === normalizePathForCompare(target)) return null;
  const candidateReal = safeRealpath(candidate);
  if (normalizePathForCompare(candidateReal) === normalizePathForCompare(safeRealpath(target))) return null;
  if (excludedPluginDir && isInsideRoot(safeRealpath(excludedPluginDir), candidateReal)) return null;
  try {
    return sha256Hex(fs.readFileSync(candidate)) === sha256 ? label : null;
  } catch {
    return null;
  }
}

/**
 * When a migrated skill file under `claude-user/skills/` or
 * `<repo>/.agents/plugins/claude-project/skills/` matches a native AGY skill
 * file byte-for-byte, return the native location label so `--sync` can prune
 * the duplicate copy safely even under mixed or edited manifests.
 * @param {string} target
 * @param {string | null} sha256
 * @param {any} paths
 * @param {string[]} planRepos
 * @returns {string | null}
 */
function nativeSkillDuplicateLocation(target, sha256, paths, planRepos) {
  if (!sha256 || !paths) return null;
  if (paths.pluginsDir) {
    const claudeUserDir = path.join(paths.pluginsDir, 'claude-user');
    const rel = relativeSegmentsUnder(path.join(claudeUserDir, 'skills'), target)
      || relativeSegmentsUnder(path.join(safeRealpath(claudeUserDir), 'skills'), safeRealpath(target));
    if (rel && rel.length >= 2) {
      /** @type {Array<[string, string]>} */
      const roots = [
        [path.join(paths.homeDir, '.agents', 'skills'), '~/.agents/skills'],
        [path.join(paths.geminiConfigDir, 'skills'), '~/.gemini/config/skills'],
        [path.join(paths.homeDir, '.gemini', 'antigravity', 'skills'), '~/.gemini/antigravity/skills'],
      ];
      if (isDirectory(paths.pluginsDir)) {
        let pluginEntries = [];
        try {
          pluginEntries = fs.readdirSync(paths.pluginsDir).sort();
        } catch {
          pluginEntries = [];
        }
        for (const pluginName of pluginEntries) {
          if (pluginName.toLowerCase().startsWith('claude-')) continue;
          roots.push([path.join(paths.pluginsDir, pluginName, 'skills'), `plugin:${pluginName}`]);
        }
      }
      for (const [rootDir, label] of roots) {
        const hit = matchesNativeRoot(rootDir, label, rel, target, sha256, claudeUserDir);
        if (hit) return hit;
      }
    }
  }
  for (const repo of planRepos || []) {
    const repoRoot = safeRealpath(repo);
    const projPluginDir = path.join(repoRoot, '.agents', 'plugins', 'claude-project');
    const rel = relativeSegmentsUnder(path.join(projPluginDir, 'skills'), target)
      || relativeSegmentsUnder(path.join(projPluginDir, 'skills'), safeRealpath(target))
      || relativeSegmentsUnder(path.join(path.resolve(repo), '.agents', 'plugins', 'claude-project', 'skills'), target);
    if (rel && rel.length >= 2) {
      const hit = matchesNativeRoot(path.join(repoRoot, '.agents', 'skills'), '.agents/skills', rel, target, sha256, projPluginDir);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * @typedef {{ kind: 'missing' | 'file' | 'other', sha256: string | null }} DestinationState
 * @typedef {import('./sync-manifest.mjs').TrackedFile} TrackedFile
 */

/**
 * What is at a destination now. A symlink, junction or directory is "other":
 * sync never writes through or removes one.
 * @param {string} target
 * @returns {DestinationState}
 */
export function destinationState(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return { kind: 'missing', sha256: null };
  }
  if (!stat.isFile()) return { kind: 'other', sha256: null };
  return { kind: 'file', sha256: sha256Hex(fs.readFileSync(target)) };
}

/** Hash form of a destination state, as bound into the plan. */
export function stateFingerprint(state) {
  if (state.kind === 'file') return state.sha256;
  return state.kind === 'missing' ? null : 'not-a-regular-file';
}

/** @returns {Record<string, object[]>} */
function emptyReport() {
  return {
    added: [],
    updated: [],
    recreated: [],
    taken_from_source: [],
    removed: [],
    conflicts: [],
    destination_deleted: [],
    kept_user_edits: [],
    reverified: [],
    source_removed_kept: [],
    user_removed_entries: [],
    forgotten: [],
  };
}

/**
 * Decide one planned file write.
 * @returns {{ status: string, write: boolean, reason?: string, takeAllowed?: boolean }}
 */
function decideFile(freshHash, state, rec, take, unsafe) {
  if (unsafe) {
    return { status: 'conflict', write: false, reason: `not written: ${unsafe}`, takeAllowed: false };
  }
  if (state.kind === 'other') {
    return { status: 'conflict', write: false, reason: 'the destination is not a regular file', takeAllowed: false };
  }
  if (!rec) {
    if (state.kind === 'missing') return { status: 'added', write: true };
    return take
      ? { status: 'taken_from_source', write: true }
      : { status: 'conflict', write: false, reason: 'a file the migration did not write is already at the destination', takeAllowed: true };
  }
  if (state.kind === 'missing') {
    if (freshHash === rec.sha256) {
      return { status: 'destination_deleted', write: false, reason: 'deleted after migration; the source is unchanged, so it is not recreated' };
    }
    if (rec.kind === 'modified') {
      return { status: 'destination_deleted', write: false, reason: 'a file the migration overwrote was deleted; it is not recreated' };
    }
    return { status: 'recreated', write: true };
  }
  if (!rec.trusted) {
    // The recorded hash is not vouched for by the manifest key, so it cannot
    // tell a destination migration wrote from one the user edited.
    if (freshHash === state.sha256) return { status: 'unchanged', write: false };
    return take
      ? { status: 'taken_from_source', write: true }
      : { status: 'conflict', write: false, reason: 'the manifest could not be verified, so its recorded hash is not trusted, and the destination differs from the new conversion', takeAllowed: true };
  }
  if (state.sha256 === rec.sha256) {
    return freshHash === state.sha256 ? { status: 'unchanged', write: false } : { status: 'updated', write: true };
  }
  if (freshHash === rec.sha256 || freshHash === state.sha256) {
    return { status: 'kept_user_edits', write: false };
  }
  return take
    ? { status: 'taken_from_source', write: true }
    : { status: 'conflict', write: false, reason: 'edited after migration and its source changed too', takeAllowed: true };
}

const YOU_CHECK_MESSAGES = Object.freeze({
  conflict: (target, reason, takeAllowed) => (takeAllowed
    ? `${target}: ${reason}. It was kept as it is. To replace it with the new conversion (the current file is backed up), add --take-source ${shellQuote(target)} to --sync.`
    : `${target}: ${reason}. It was kept as it is; resolve it by hand.`),
  recreated: (target) => `${target} was deleted after migration and its source changed since, so --sync recreates it from the new source. Drop it from the plan by deleting or moving the source if that is not wanted.`,
});

/**
 * Sort the file writes of a fresh plan into added, updated, recreated,
 * conflicting and kept files. Only the writes sync should perform are returned.
 *
 * Every item carries the destination's current hash, the hash the manifest
 * recorded and the hash the write would produce, so each overwrite can be
 * checked in the dry-run: the recorded hash comes from the writable manifest.
 *
 * An untrusted record whose destination already holds exactly the new
 * conversion is returned in `reverified`: its hash can be recorded again
 * without trusting the manifest, which clears the record's unverified mark.
 *
 * @param {Record<string, any>} operations  the fresh plan's operations
 * @param {Map<string, TrackedFile>} tracked
 * @param {Set<string>} takeSource  normalized --take-source paths
 * @param {any} paths  runtime paths
 * @param {Array<{ target: string, category?: string, sha256: string }>} [unchangedFiles]
 */
export function classifyFileWrites(operations, tracked, takeSource, paths, unchangedFiles = []) {
  const report = emptyReport();
  const youCheck = [];
  const filesToWrite = [];
  const copiedFiles = [];
  /** @type {Map<string, { path: string, sha256: string | null }>} */
  const expected = new Map();
  const takenSources = new Set();
  const reverified = [];
  const seenTargets = new Set();

  const candidates = [
    ...operations.files_to_write.map((op) => ({ op, target: op.path, freshHash: sha256Hex(Buffer.from(op.content, 'utf8')), list: filesToWrite })),
    ...operations.copied_plugin_files.map((op) => ({ op, target: op.target, freshHash: op.sha256, list: copiedFiles })),
  ];
  for (const { op, target, freshHash, list } of candidates) {
    const norm = normalizePathForCompare(target);
    seenTargets.add(norm);
    const state = destinationState(target);
    const rec = tracked.get(norm);
    // Content that starts from the file as it is replaces no edit, so the
    // current hash takes the place of the recorded one.
    const base = op.merges_existing && state.kind === 'file' && (!rec || rec.trusted)
      ? /** @type {TrackedFile} */ ({ path: target, kind: 'modified', trusted: true, sha256: state.sha256 })
      : rec;
    let decision = decideFile(freshHash, state, base, takeSource.has(norm), unsafeDestinationReason(target, paths));
    if (decision.status === 'unchanged' && rec?.trusted && op.execute_bits && executeBits(target) === 0) {
      decision = { status: 'updated', write: true };
    }
    if (decision.status === 'unchanged') {
      if (rec && !rec.trusted) {
        reverified.push({ path: target, sha256: freshHash });
        report.reverified.push({ target, category: op.category, current_sha256: state.sha256, recorded_sha256: rec.sha256 });
        expected.set(norm, { path: target, sha256: stateFingerprint(state) });
      }
      continue;
    }
    const item = {
      target,
      category: op.category,
      detail: op.detail,
      current_sha256: state.sha256,
      recorded_sha256: rec ? rec.sha256 : null,
      new_sha256: freshHash,
    };
    if (decision.status === 'conflict') {
      report.conflicts.push({ ...item, reason: decision.reason, take_source_allowed: decision.takeAllowed === true });
      youCheck.push({ category: 'sync_conflict', target, message: YOU_CHECK_MESSAGES.conflict(target, decision.reason, decision.takeAllowed) });
    } else if (decision.status === 'destination_deleted') {
      report.destination_deleted.push({ ...item, reason: decision.reason });
    } else if (decision.status === 'kept_user_edits') {
      report.kept_user_edits.push(item);
    } else {
      report[decision.status].push(item);
    }
    if (decision.status === 'recreated') {
      youCheck.push({ category: 'sync_recreated', target, message: YOU_CHECK_MESSAGES.recreated(target) });
    }
    if (decision.status === 'taken_from_source') takenSources.add(norm);
    if (!decision.write) continue;
    const action = state.kind === 'missing' ? 'create' : 'update';
    const digests = { current_sha256: state.sha256, recorded_sha256: item.recorded_sha256, new_sha256: freshHash };
    list.push(list === filesToWrite
      ? { ...op, ...digests, action, sync_status: decision.status }
      : { ...op, ...digests, sync_status: decision.status });
    expected.set(norm, { path: target, sha256: stateFingerprint(state) });
  }
  for (const item of unchangedFiles) {
    if (!item || typeof item.target !== 'string' || typeof item.sha256 !== 'string') continue;
    const norm = normalizePathForCompare(item.target);
    if (seenTargets.has(norm)) continue;
    seenTargets.add(norm);
    const rec = tracked.get(norm);
    if (!rec || rec.trusted) continue;
    if (unsafeDestinationReason(item.target, paths)) continue;
    const state = destinationState(item.target);
    if (state.kind === 'file' && state.sha256 === item.sha256) {
      reverified.push({ path: item.target, sha256: item.sha256 });
      report.reverified.push({ target: item.target, category: item.category, current_sha256: state.sha256, recorded_sha256: rec.sha256 });
      expected.set(norm, { path: item.target, sha256: stateFingerprint(state) });
    }
  }
  return { filesToWrite, copiedFiles, expected, report, youCheck, takenSources, reverified };
}

function sameEntryPath(a, b) {
  return typeof a === 'string' && typeof b === 'string' && normalizePathForCompare(a) === normalizePathForCompare(b);
}

/**
 * Drop staged registry entries, permission rules and AGENTS.md lines the last
 * apply already added and the user has since removed. The fresh plan stages
 * only what is missing at the destination, so a recorded item staged again was
 * removed by hand and stays removed.
 *
 * @param {Record<string, any>} operations
 * @param {Record<string, any>} manifest
 */
export function filterEntryOperations(operations, manifest) {
  const userRemoved = [];
  const jsonMerges = operations.json_merges.filter((merge) => {
    const recorded = manifest.modified_json_entries.some((e) => e && sameEntryPath(e.file, merge.path)
      && e.path_key === merge.path_key && e.entry && sameEntryPath(e.entry.path, merge.entry.path));
    if (recorded) userRemoved.push({ type: 'json_entry', target: merge.path, value: merge.entry.path });
    return !recorded;
  });

  // Only allow rules honour a removal. The record that marks a rule as
  // removed comes from the writable manifest, so trusting it for deny and ask
  // rules would let a tampered manifest drop a tightening rule; missing deny
  // and ask rules are always merged again.
  const permissionMerges = [];
  for (const pm of operations.permission_merges) {
    const records = manifest.modified_permission_rules.filter((rec) => rec && sameEntryPath(rec.file, pm.path));
    const recordedAllow = new Set(records.flatMap((rec) => (Array.isArray(rec.allow) ? rec.allow : [])));
    const next = { ...pm, ask: [...(pm.ask || [])], deny: [...(pm.deny || [])] };
    next.allow = (pm.allow || []).filter((rule) => {
      if (recordedAllow.has(rule)) userRemoved.push({ type: 'permission_allow', target: pm.path, value: rule });
      return !recordedAllow.has(rule);
    });
    if (next.allow.length + next.ask.length + next.deny.length === 0) continue;
    next.detail = `Merge ${next.allow.length} allow, ${next.ask.length} ask and ${next.deny.length} deny rule(s) missing from ${pm.path}`;
    permissionMerges.push(next);
  }

  const agentsMdAppends = [];
  for (const append of operations.agents_md_appends) {
    const recorded = new Set(manifest.appended_lines
      .filter((rec) => rec && sameEntryPath(rec.file, append.path))
      .map((rec) => String(rec.line).trim()));
    const lines = append.lines.filter((line) => {
      if (recorded.has(line.trim())) userRemoved.push({ type: 'agents_md_line', target: append.path, value: line });
      return !recorded.has(line.trim());
    });
    if (lines.length > 0) agentsMdAppends.push({ ...append, lines });
  }
  return { jsonMerges, permissionMerges, agentsMdAppends, userRemoved };
}

/**
 * Files the last apply created that the fresh plan no longer produces: their
 * source was removed or no longer qualifies. A recorded path is only a
 * candidate: it is removed when it lies in a migration-owned namespace
 * (plugins/claude-* or a resolved repository's .agents/plugins/claude-project),
 * has no link on the way, and still hashes to the recorded content. An edited
 * one is kept and reported. Files migration overwrote are never removed here,
 * because the original belongs to the user. While a Claude Code file that names
 * sources cannot be read, a missing source proves nothing, so every file stays.
 *
 * @param {{ created: TrackedFile[], modified: TrackedFile[], produced: Set<string>,
 *   paths: any, planRepos: string[], mixed: boolean, unreadableSources: string[] }} input
 */
export function classifyRemovals({ created, modified, produced, paths, planRepos, mixed, unreadableSources }) {
  const removals = [];
  const forgotten = [];
  /** @type {{ removed: object[], source_removed_kept: object[], forgotten: object[] }} */
  const report = { removed: [], source_removed_kept: [], forgotten: [] };
  const youCheck = [];
  const keep = (target, reason) => {
    report.source_removed_kept.push({ target, reason });
    youCheck.push({ category: 'sync_source_removed', target, message: `${target}: ${reason}. It was kept.` });
  };

  for (const rec of created) {
    if (rec.category === 'enabled_hooks') continue;
    if (produced.has(normalizePathForCompare(rec.path))) continue;
    const target = rec.path;
    const namespace = removableNamespaceRoot(target, paths, planRepos);
    if (!namespace) {
      keep(target, 'the manifest lists it as migrated, but it is not in a migration-owned directory (plugins/claude-*, .agents/plugins/claude-project) or its path holds a link');
      continue;
    }
    const state = destinationState(target);
    if (unreadableSources.length > 0) {
      if (state.kind !== 'missing') {
        keep(target, `this plan does not produce it, but ${unreadableSources.join(', ')} could not be read, so its source may still exist; repair that file and run --sync again`);
      }
      continue;
    }
    if (state.kind === 'missing') {
      forgotten.push({ path: target });
      report.forgotten.push({ target });
    } else if (!rec.trusted) {
      keep(target, 'its source is gone, but the manifest could not be verified, so the file cannot be shown to be as migration wrote it; remove it by hand if it is no longer wanted');
    } else if (state.kind === 'other') {
      keep(target, 'its source is gone, but the destination is no longer a regular file');
    } else {
      const nativeDup = nativeSkillDuplicateLocation(target, state.sha256, paths, planRepos);
      if (nativeDup) {
        const detail = `Remove duplicate migrated skill copy identical to native AGY skill in ${nativeDup}`;
        removals.push({ path: target, sha256: state.sha256, containment_root: namespace, detail });
        report.removed.push({ target, current_sha256: state.sha256, detail, duplicate_native_skill: nativeDup });
      } else if (state.sha256 !== rec.sha256) {
        keep(target, 'its source is gone, but the file was edited after migration');
      } else if (mixed) {
        keep(target, 'its source is gone from this plan, but the manifest holds migrations applied with different flags, so the file may belong to another one; remove it by hand if it is no longer wanted');
      } else {
        removals.push({ path: target, sha256: state.sha256, containment_root: namespace });
        report.removed.push({ target, current_sha256: state.sha256, detail: 'Remove unmodified file whose Claude Code source is gone' });
      }
    }
  }

  for (const rec of modified) {
    if (rec.action !== 'overwritten') continue;
    if (produced.has(normalizePathForCompare(rec.path)) || unreadableSources.length > 0) continue;
    youCheck.push({
      category: 'sync_source_removed',
      target: rec.path,
      message: `${rec.path}: its source is gone. Migration overwrote this file, so --sync leaves it; --uninstall or --restore brings back the original.`,
    });
  }
  return { removals, forgotten, report, youCheck };
}
