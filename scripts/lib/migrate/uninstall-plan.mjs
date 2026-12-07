/**
 * Builds the surgical uninstall plan from the migration manifest.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  computePlanId,
  deepEqual,
  isRegularFile,
  normalizePathForCompare,
  readJsonSafe,
  sha256Hex,
} from './fs-utils.mjs';
import { isHookConfigPath } from './hooks.mjs';
import { loadManifest } from './manifest.mjs';
import { resolveRuntimePaths } from './path-guard.mjs';

export function buildUninstallPlan(options = {}) {
  const paths = resolveRuntimePaths(options);
  const warnings = [];

  if (!isRegularFile(paths.manifestPath)) {
    const emptyPayload = { mode: 'uninstall', has_manifest: false };
    return {
      paths,
      has_manifest: false,
      plan_id: computePlanId(emptyPayload),
      operations: {
        files_to_remove: [],
        skipped_modified_files: [],
        skipped_json_files: [],
        already_missing_files: [],
        json_entry_removals: [],
        permission_rule_removals: [],
        agents_line_removals: [],
        dirs_to_cleanup: [],
      },
      planned_changes: [],
      compatibility_warnings: warnings,
    };
  }

  const manifest = loadManifest(paths.manifestPath);

  const filesToRemove = [];
  const skippedModifiedFiles = [];
  const skippedJsonFiles = [];
  const alreadyMissingFiles = [];
  const jsonEntryRemovals = [];
  const permissionRuleRemovals = [];
  const agentsLineRemovals = [];

  // 1. Tracked created_files (verify SHA-256 hash before removing!)
  for (const rec of manifest.created_files) {
    if (!rec || !rec.path) continue;
    const resolved = path.resolve(rec.path);
    if (!isRegularFile(resolved)) {
      alreadyMissingFiles.push(resolved);
      continue;
    }
    const currentHash = sha256Hex(fs.readFileSync(resolved));
    if (rec.sha256 && currentHash !== rec.sha256) {
      skippedModifiedFiles.push({
        path: resolved,
        expected_sha256: rec.sha256,
        actual_sha256: currentHash,
        reason: 'File was modified by user after migration; preserving user edits.',
      });
      warnings.push({
        category: 'uninstall_user_modified',
        target: resolved,
        message: 'Skipped deletion because file contents changed after migration (preserving user edits).',
      });
    } else {
      filesToRemove.push({ path: resolved, sha256: currentHash });
    }
  }

  // 2. Tracked modified_json_entries (e.g. skills.json, agents.json)
  const jsonGroups = new Map();
  for (const item of manifest.modified_json_entries) {
    if (!item || !item.file) continue;
    const resolved = path.resolve(item.file);
    const key = normalizePathForCompare(resolved);
    if (!jsonGroups.has(key)) {
      jsonGroups.set(key, { file: resolved, items: [] });
    }
    jsonGroups.get(key).items.push(item);
  }

  for (const group of jsonGroups.values()) {
    if (!isRegularFile(group.file)) continue;
    const parsed = readJsonSafe(group.file);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      skippedJsonFiles.push({
        file: group.file,
        error: parsed.error || 'invalid JSON',
        reason: 'File could not be parsed as valid JSON during uninstall; preserving file and manifest entry.',
      });
      warnings.push({
        category: 'uninstall_json',
        target: group.file,
        message: `Could not parse ${group.file} during uninstall (${parsed.error}); skipping JSON rollback for this file.`,
      });
      continue;
    }

    const updatedDoc = JSON.parse(JSON.stringify(parsed.data));
    let removedCount = 0;
    let allCreatedByMigrator = true;

    for (const item of group.items) {
      if (!item.created_file) allCreatedByMigrator = false;
      const arr = updatedDoc[item.path_key];
      if (!Array.isArray(arr)) continue;

      const idx = arr.findIndex((candidate) => {
        if (deepEqual(candidate, item.entry)) return true;
        if (
          candidate &&
          typeof candidate === 'object' &&
          item.entry &&
          typeof item.entry === 'object' &&
          typeof candidate.path === 'string' &&
          typeof item.entry.path === 'string' &&
          normalizePathForCompare(candidate.path) === normalizePathForCompare(item.entry.path) &&
          deepEqual(candidate.exclude || [], item.entry.exclude || [])
        ) {
          return true;
        }
        return false;
      });

      if (idx !== -1) {
        arr.splice(idx, 1);
        removedCount += 1;
      }
    }

    if (removedCount === 0) continue;

    const topKeys = Object.keys(updatedDoc);
    const onlyEmptyTrackedArrays = topKeys.every((k) => {
      const wasTrackedKey = group.items.some((i) => i.path_key === k);
      return wasTrackedKey && Array.isArray(updatedDoc[k]) && updatedDoc[k].length === 0;
    });

    const deleteFile = allCreatedByMigrator && onlyEmptyTrackedArrays;
    jsonEntryRemovals.push({
      file: group.file,
      removed_count: removedCount,
      delete_file: deleteFile,
      next_content: deleteFile ? null : `${JSON.stringify(updatedDoc, null, 2)}\n`,
    });
  }

  // 2b. Tracked modified_permission_rules (e.g. ~/.gemini/antigravity-cli/settings.json)
  const permGroups = new Map();
  for (const rec of manifest.modified_permission_rules) {
    if (!rec || !rec.file) continue;
    const resolved = path.resolve(rec.file);
    const key = normalizePathForCompare(resolved);
    if (!permGroups.has(key)) {
      permGroups.set(key, {
        file: resolved,
        created_file: Boolean(rec.created_file),
        allow: [],
        ask: [],
        deny: [],
      });
    }
    const g = permGroups.get(key);
    if (!rec.created_file) g.created_file = false;
    for (const bucket of ['allow', 'ask', 'deny']) {
      if (Array.isArray(rec[bucket])) {
        for (const r of rec[bucket]) {
          if (typeof r === 'string' && !g[bucket].includes(r)) {
            g[bucket].push(r);
          }
        }
      }
    }
  }

  for (const group of permGroups.values()) {
    if (!isRegularFile(group.file)) continue;
    const parsed = readJsonSafe(group.file);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      skippedJsonFiles.push({
        file: group.file,
        error: parsed.error || 'invalid JSON',
        reason: 'Permissions settings file could not be parsed as valid JSON during uninstall; preserving file and manifest entry.',
      });
      warnings.push({
        category: 'uninstall_json',
        target: group.file,
        message: `Could not parse ${group.file} during uninstall (${parsed.error || 'not an object'}); skipping permission rollback for this file.`,
      });
      continue;
    }

    const updatedDoc = JSON.parse(JSON.stringify(parsed.data));
    if (!updatedDoc.permissions || typeof updatedDoc.permissions !== 'object' || Array.isArray(updatedDoc.permissions)) {
      continue;
    }

    let removedCount = 0;
    for (const bucket of ['allow', 'ask', 'deny']) {
      const toRemove = group[bucket];
      if (toRemove.length === 0 || !Array.isArray(updatedDoc.permissions[bucket])) continue;
      for (const rule of toRemove) {
        const idx = updatedDoc.permissions[bucket].indexOf(rule);
        if (idx !== -1) {
          updatedDoc.permissions[bucket].splice(idx, 1);
          removedCount += 1;
        }
      }
      if (updatedDoc.permissions[bucket].length === 0) {
        delete updatedDoc.permissions[bucket];
      }
    }

    if (removedCount === 0) continue;

    if (Object.keys(updatedDoc.permissions).length === 0) {
      delete updatedDoc.permissions;
    }

    const deleteFile = group.created_file && Object.keys(updatedDoc).length === 0;
    permissionRuleRemovals.push({
      file: group.file,
      removed_count: removedCount,
      delete_file: deleteFile,
      next_content: deleteFile ? null : `${JSON.stringify(updatedDoc, null, 2)}\n`,
    });
  }

  // 3. Tracked appended_lines (e.g. AGENTS.md)
  const lineGroups = new Map();
  for (const item of manifest.appended_lines) {
    if (!item || !item.file || typeof item.line !== 'string') continue;
    const resolved = path.resolve(item.file);
    const key = normalizePathForCompare(resolved);
    if (!lineGroups.has(key)) {
      lineGroups.set(key, { file: resolved, lines: [], created_file: true });
    }
    const g = lineGroups.get(key);
    g.lines.push(item.line);
    if (!item.created_file) g.created_file = false;
  }

  for (const group of lineGroups.values()) {
    if (!isRegularFile(group.file)) continue;
    const raw = fs.readFileSync(group.file, 'utf8');
    const hasBom = raw.charCodeAt(0) === 0xfeff;
    const text = hasBom ? raw.slice(1) : raw;
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const splitLines = text.split(/\r?\n/);

    // Track remaining lines to remove (each tracked line removed once)
    const remainingToRemove = [...group.lines];
    const keptLines = [];
    let removedCount = 0;

    for (const line of splitLines) {
      const idx = remainingToRemove.findIndex((target) => target.trim() === line.trim());
      if (idx !== -1) {
        remainingToRemove.splice(idx, 1);
        removedCount += 1;
      } else {
        keptLines.push(line);
      }
    }

    if (removedCount === 0) continue;

    const joined = keptLines.join(eol);
    const isEffectivelyEmpty = joined.trim().length === 0;
    const deleteFile = group.created_file && isEffectivelyEmpty;

    let nextContent = null;
    if (!deleteFile) {
      const trimmedTrailing = joined.replace(/(?:\r?\n)+$/, '');
      nextContent = `${hasBom ? '\uFEFF' : ''}${trimmedTrailing}${trimmedTrailing.length > 0 ? eol : ''}`;
    }

    agentsLineRemovals.push({
      file: group.file,
      removed_lines: group.lines,
      removed_count: removedCount,
      delete_file: deleteFile,
      next_content: nextContent,
    });
  }

  // 4. Candidate directories to clean up if empty (deepest first)
  const dirSet = new Map();
  for (const d of manifest.created_dirs) {
    const resolved = path.resolve(d);
    dirSet.set(normalizePathForCompare(resolved), resolved);
  }
  // Also include parent dirs of removed files inside pluginsDir
  const pluginsNorm = normalizePathForCompare(paths.pluginsDir);
  for (const f of filesToRemove) {
    let cursor = path.dirname(f.path);
    while (cursor && normalizePathForCompare(cursor).startsWith(`${pluginsNorm}/`)) {
      dirSet.set(normalizePathForCompare(cursor), cursor);
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }

  const dirsToCleanup = [...dirSet.values()].sort((a, b) => {
    const depthDiff = b.split(path.sep).length - a.split(path.sep).length;
    return depthDiff !== 0 ? depthDiff : a.localeCompare(b);
  });

  filesToRemove.sort((a, b) => a.path.localeCompare(b.path));
  jsonEntryRemovals.sort((a, b) => a.file.localeCompare(b.file));
  permissionRuleRemovals.sort((a, b) => a.file.localeCompare(b.file));
  agentsLineRemovals.sort((a, b) => a.file.localeCompare(b.file));

  // Files migration overwrote are restored from their backup, not removed. The
  // dry-run has to preview them so its plan_id binds what apply will do.
  const restoreFiles = [];
  for (const rec of manifest.modified_files) {
    if (!rec || !rec.path) continue;
    const resolved = path.resolve(rec.path);
    const currentHash = isRegularFile(resolved) ? sha256Hex(fs.readFileSync(resolved)) : null;
    const backup = manifest.backups
      .flatMap((snapshot) => (Array.isArray(snapshot?.files) ? snapshot.files : []))
      .find((entry) => entry && normalizePathForCompare(entry.original) === normalizePathForCompare(resolved));
    const restorable = currentHash !== null
      && (!rec.sha256 || currentHash === rec.sha256)
      && !isHookConfigPath(resolved)
      && backup
      && isRegularFile(backup.backup);
    restoreFiles.push({
      path: resolved,
      sha256: currentHash,
      backup_path: backup?.backup || null,
      action: restorable ? 'restore' : 'manual',
      reason: restorable
        ? null
        : (currentHash === null
          ? (rec.action === 'quarantined_hooks'
            ? 'active hooks.json was quarantined during migration; re-enable manually if intended'
            : 'file is missing')
          : (rec.sha256 && currentHash !== rec.sha256
            ? 'edited after migration; restore manually'
            : (isHookConfigPath(resolved)
              ? 'hooks stay disabled; re-enable manually'
              : 'no migration backup found; restore manually'))),
    });
  }
  restoreFiles.sort((a, b) => a.path.localeCompare(b.path));

  const hashPayload = {
    mode: 'uninstall',
    restore_files: restoreFiles,
    files_to_remove: filesToRemove,
    json_entry_removals: jsonEntryRemovals.map((j) => ({
      file: j.file,
      delete_file: j.delete_file,
      next_content: j.next_content,
    })),
    permission_rule_removals: permissionRuleRemovals.map((pr) => ({
      file: pr.file,
      delete_file: pr.delete_file,
      next_content: pr.next_content,
    })),
    agents_line_removals: agentsLineRemovals.map((a) => ({
      file: a.file,
      delete_file: a.delete_file,
      next_content: a.next_content,
    })),
    dirs_to_cleanup: dirsToCleanup,
  };

  const planId = computePlanId(hashPayload);

  const plannedChanges = [
    ...filesToRemove.map((f) => ({
      type: 'remove_file',
      target: f.path,
      detail: 'Remove unmodified file created by migrator',
    })),
    ...jsonEntryRemovals.map((j) => ({
      type: j.delete_file ? 'remove_json_file' : 'remove_json_entry',
      target: j.file,
      detail: j.delete_file
        ? `Remove migrator-created ${path.basename(j.file)} (no remaining entries)`
        : `Remove ${j.removed_count} migrator entry(ies) while preserving user entries`,
    })),
    ...permissionRuleRemovals.map((pr) => ({
      type: pr.delete_file ? 'remove_permission_settings_file' : 'remove_permission_rules',
      target: pr.file,
      detail: pr.delete_file
        ? `Remove migrator-created ${path.basename(pr.file)} (no remaining settings)`
        : `Remove ${pr.removed_count} migrator-added permission rule(s) while preserving user settings`,
    })),
    ...agentsLineRemovals.map((a) => ({
      type: a.delete_file ? 'remove_agents_md' : 'remove_agents_lines',
      target: a.file,
      detail: a.delete_file
        ? 'Remove migrator-created AGENTS.md (no remaining lines)'
        : `Remove ${a.removed_count} migrator-appended CLAUDE.md reference line(s) while preserving user content`,
    })),
    ...restoreFiles.map((r) => ({
      type: r.action === 'restore' ? 'restore_file' : 'manual_restore',
      target: r.path,
      detail: r.action === 'restore'
        ? 'Restore the file migration overwrote from its backup'
        : `Restore manually: ${r.reason}`,
    })),
  ];

  return {
    paths,
    has_manifest: true,
    plan_id: planId,
    operations: {
      restore_files: restoreFiles,
      files_to_remove: filesToRemove,
      skipped_modified_files: skippedModifiedFiles,
      skipped_json_files: skippedJsonFiles,
      already_missing_files: alreadyMissingFiles,
      json_entry_removals: jsonEntryRemovals,
      permission_rule_removals: permissionRuleRemovals,
      agents_line_removals: agentsLineRemovals,
      dirs_to_cleanup: dirsToCleanup,
    },
    planned_changes: plannedChanges,
    compatibility_warnings: warnings,
  };
}
