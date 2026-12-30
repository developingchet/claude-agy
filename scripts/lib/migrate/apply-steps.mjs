/**
 * The write steps of an apply: registry JSON merges and removals, AGY
 * permission merges and removals, generated text files, copied plugin files
 * and AGENTS.md appends and line removals. Each step records what it wrote in
 * the manifest before moving on.
 *
 * A step context carries:
 *   operations          the plan's operation lists
 *   manifest, paths     the manifest being updated and the runtime paths
 *   appliedChanges      the list each step appends its results to
 *   checkpointManifest  saves the manifest every 25 records, or now with true
 *   recordWrite         records a written file as created or overwritten
 *   assertUnchanged     throws when a target changed after the plan was built
 *
 * Every target must be a migration destination with no symlink or junction
 * below its root (destination-guard.mjs), so a link planted inside the AGY
 * configuration or a repository cannot redirect a write.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  atomicWriteFileSync,
  deepEqual,
  isRegularFile,
  normalizePathForCompare,
  readJsonSafe,
  safeRealpath,
  sha256Hex,
} from './fs-utils.mjs';
import { assertSafeDestination } from './destination-guard.mjs';
import { isGuardedMcpAgyRule } from '../policy/compile-agy.mjs';
import { ensureDirTracked } from './manifest.mjs';
import { resolveContainedDestination } from './path-guard.mjs';
import { recordWorkspaceServers, removeWorkspaceServers } from './workspace-mcp.mjs';

function readJsonObjectForMerge(filePath, what) {
  const parsed = readJsonSafe(filePath, { allowEmptyObject: true });
  if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
    throw new Error(`Cannot merge ${what} into unreadable file: ${filePath}`);
  }
  return parsed.data;
}

function assertContained(op, verb) {
  if (!op.containment_root) return;
  const root = safeRealpath(op.containment_root);
  if (!resolveContainedDestination(root, op.path)) {
    throw new Error(`Refusing to ${verb} ${op.path}: destination resolves outside ${op.containment_root}`);
  }
}

// skills.json / agents.json pointer entries and entry removals. Pre-existing
// status is captured before any write so several entries merged into a
// brand-new file all record created_file: true, which lets uninstall delete
// the file again.
export function applyJsonMerges(ctx) {
  const { operations, manifest, paths, appliedChanges, checkpointManifest, assertUnchanged } = ctx;
  const groups = new Map();
  const groupFor = (filePath) => {
    const key = normalizePathForCompare(filePath);
    if (!groups.has(key)) groups.set(key, { file: path.resolve(filePath), merges: [], removals: [] });
    return groups.get(key);
  };
  for (const merge of operations.json_merges || []) groupFor(merge.path).merges.push(merge);
  for (const removal of operations.json_entry_removals || []) groupFor(removal.file).removals.push(removal);

  for (const group of groups.values()) {
    assertSafeDestination(group.file, paths, 'merge into');
    const fileExistedBeforeRun = isRegularFile(group.file);
    assertUnchanged(group.file);
    ensureDirTracked(path.dirname(group.file), manifest, paths.manifestPath);

    const doc = fileExistedBeforeRun ? readJsonObjectForMerge(group.file, 'JSON') : {};
    let fileChanged = false;
    const removalResults = [];
    for (const removal of group.removals) {
      let removedCount = 0;
      if (Array.isArray(doc[removal.path_key])) {
        const arr = doc[removal.path_key];
        for (const entry of removal.entries || []) {
          const idx = arr.findIndex((candidate) => deepEqual(candidate, entry));
          if (idx !== -1) {
            arr.splice(idx, 1);
            removedCount += 1;
            fileChanged = true;
          }
        }
      }
      removalResults.push({ removal, removedCount });
      // The manifest records of the requested entries are no longer needed,
      // whether the entry was still in the file or already gone.
      manifest.modified_json_entries = manifest.modified_json_entries.filter((e) => !(e
        && normalizePathForCompare(e.file) === normalizePathForCompare(group.file)
        && e.path_key === removal.path_key
        && (removal.entries || []).some((entry) => deepEqual(e.entry, entry))));
    }

    const guardedMatchers = Array.isArray(operations.guarded_mcp_matchers) ? operations.guarded_mcp_matchers : [];
    const mergedResults = [];
    for (const merge of group.merges) {
      if (!Array.isArray(doc[merge.path_key])) doc[merge.path_key] = [];
      doc[merge.path_key].push(merge.entry);
      fileChanged = true;
      mergedResults.push(merge);
      const alreadyTracked = manifest.modified_json_entries.some(
        (e) =>
          normalizePathForCompare(e.file) === normalizePathForCompare(group.file) &&
          e.path_key === merge.path_key &&
          deepEqual(e.entry, merge.entry)
      );
      if (!alreadyTracked) {
        manifest.modified_json_entries.push({
          file: group.file,
          path_key: merge.path_key,
          entry: merge.entry,
          created_file: !fileExistedBeforeRun,
          category: merge.category || null,
        });
      }
    }

    if (fileChanged) {
      atomicWriteFileSync(group.file, `${JSON.stringify(doc, null, 2)}\n`);
    }
    for (const merge of mergedResults) {
      appliedChanges.push({ type: 'json_merge', target: group.file, detail: merge.detail });
    }
    for (const { removal, removedCount } of removalResults) {
      appliedChanges.push({
        type: 'remove_json_entry',
        target: group.file,
        removed_count: removedCount,
        detail: removal.detail || `Remove ${removedCount} stale registry entry(ies)`,
      });
    }
    checkpointManifest();
  }
  checkpointManifest(true);
}

function recordPermissionRules(manifest, pm, fileExisted, addedBuckets) {
  const normTarget = normalizePathForCompare(pm.path);
  let existingRec = manifest.modified_permission_rules.find(
    (rec) => rec && rec.file && normalizePathForCompare(rec.file) === normTarget
  );
  if (!existingRec) {
    existingRec = { file: pm.path, created_file: !fileExisted, allow: [], ask: [], deny: [] };
    manifest.modified_permission_rules.push(existingRec);
  }
  for (const bucket of ['allow', 'ask', 'deny']) {
    if (!Array.isArray(existingRec[bucket])) existingRec[bucket] = [];
    const seen = new Set(existingRec[bucket]);
    for (const r of addedBuckets[bucket]) {
      if (!seen.has(r)) {
        existingRec[bucket].push(r);
        seen.add(r);
      }
    }
  }
}

// AGY settings.json permission merges and stale-rule removals.
export function applyPermissionMerges(ctx) {
  const { operations, manifest, paths, appliedChanges, checkpointManifest, assertUnchanged } = ctx;
  const groups = new Map();
  const groupFor = (filePath) => {
    const key = normalizePathForCompare(filePath);
    if (!groups.has(key)) groups.set(key, { file: path.resolve(filePath), merges: [], removals: [] });
    return groups.get(key);
  };
  for (const pm of operations.permission_merges || []) groupFor(pm.path).merges.push(pm);
  for (const pr of operations.permission_rule_removals || []) groupFor(pr.path).removals.push(pr);

  for (const group of groups.values()) {
    assertSafeDestination(group.file, paths, 'merge permissions into');
    assertUnchanged(group.file);
    const fileExisted = isRegularFile(group.file);
    ensureDirTracked(path.dirname(group.file), manifest, paths.manifestPath);

    const doc = fileExisted ? readJsonObjectForMerge(group.file, 'permissions') : {};
    if (!doc.permissions || typeof doc.permissions !== 'object' || Array.isArray(doc.permissions)) {
      doc.permissions = {};
    }
    let fileChanged = false;
    const removalResults = [];

    for (const removal of group.removals) {
      const removedBuckets = { allow: [], ask: [], deny: [] };
      for (const bucket of ['allow', 'ask', 'deny']) {
        const rules = Array.isArray(removal[bucket]) ? [...new Set(removal[bucket])] : [];
        for (const r of rules) {
          if (Array.isArray(doc.permissions[bucket])) {
            const idx = doc.permissions[bucket].indexOf(r);
            if (idx !== -1) {
              doc.permissions[bucket].splice(idx, 1);
              fileChanged = true;
            }
          }
          removedBuckets[bucket].push(r);
        }
        if (Array.isArray(doc.permissions[bucket]) && doc.permissions[bucket].length === 0) {
          delete doc.permissions[bucket];
        }
      }
      removalResults.push({ removal, removedBuckets });
      const normTarget = normalizePathForCompare(group.file);
      for (const rec of manifest.modified_permission_rules) {
        if (!rec || normalizePathForCompare(rec.file) !== normTarget) continue;
        for (const bucket of ['allow', 'ask', 'deny']) {
          const dropped = new Set(removedBuckets[bucket]);
          if (Array.isArray(rec[bucket])) rec[bucket] = rec[bucket].filter((r) => !dropped.has(r));
        }
      }
    }

    const guardedMatchers = Array.isArray(operations.guarded_mcp_matchers) ? operations.guarded_mcp_matchers : [];
    const mergedResults = [];
    for (const pm of group.merges) {
      const addedBuckets = { allow: [], ask: [], deny: [] };
      for (const bucket of ['allow', 'ask', 'deny']) {
        const rulesToAdd = Array.isArray(pm[bucket]) ? pm[bucket] : [];
        if (rulesToAdd.length === 0) continue;
        if (!Array.isArray(doc.permissions[bucket])) {
          doc.permissions[bucket] = [];
        }
        const existingSet = new Set(doc.permissions[bucket]);
        for (const r of rulesToAdd) {
          if (bucket === 'allow' && isGuardedMcpAgyRule(r, guardedMatchers)) {
            throw new Error(`Refusing to merge allow rule "${r}" for an MCP server guarded by a PreToolUse hook into ${group.file}`);
          }
          if (!existingSet.has(r)) {
            doc.permissions[bucket].push(r);
            existingSet.add(r);
            addedBuckets[bucket].push(r);
            fileChanged = true;
          }
        }
      }
      recordPermissionRules(manifest, { ...pm, path: group.file }, fileExisted, addedBuckets);
      mergedResults.push({ pm, addedBuckets });
    }
    if (Object.keys(doc.permissions).length === 0) delete doc.permissions;

    if (fileChanged) atomicWriteFileSync(group.file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    for (const { pm, addedBuckets } of mergedResults) {
      appliedChanges.push({
        type: 'permission_merge',
        target: group.file,
        mode: pm.mode,
        allow_added: addedBuckets.allow.length,
        ask_added: addedBuckets.ask.length,
        deny_added: addedBuckets.deny.length,
        detail: pm.detail,
      });
    }
    for (const { removal, removedBuckets } of removalResults) {
      appliedChanges.push({
        type: 'remove_permission_rules',
        target: group.file,
        allow_removed: removedBuckets.allow.length,
        ask_removed: removedBuckets.ask.length,
        deny_removed: removedBuckets.deny.length,
        detail: removal.detail || `Remove ${removedBuckets.allow.length + removedBuckets.ask.length + removedBuckets.deny.length} stale permission rule(s)`,
      });
    }
    checkpointManifest();
  }
  checkpointManifest(true);
}

// Generated text files: claude-user assets, converted commands, plugin
// manifests, proposed hooks and notes.
export function writeTextFiles(ctx) {
  const { operations, manifest, paths, appliedChanges, checkpointManifest, recordWrite, assertUnchanged } = ctx;
  for (const fileOp of operations.files_to_write) {
    assertContained(fileOp, 'write');
    assertSafeDestination(fileOp.path, paths, 'write');
    assertUnchanged(fileOp.path);
    ensureDirTracked(path.dirname(fileOp.path), manifest, paths.manifestPath);
    const writeOpts = path.basename(fileOp.path).toLowerCase() === 'mcp_config.json' ? { mode: 0o600 } : {};
    atomicWriteFileSync(fileOp.path, fileOp.content, writeOpts);
    recordWrite(fileOp.path, sha256Hex(Buffer.from(fileOp.content, 'utf8')), fileOp.category || null);
    if (fileOp.workspace_servers) recordWorkspaceServers(manifest, fileOp.path, fileOp.workspace_servers);
    if (Array.isArray(fileOp.workspace_server_removals) && fileOp.workspace_server_removals.length > 0) {
      removeWorkspaceServers(manifest, fileOp.path, fileOp.workspace_server_removals);
    }
    checkpointManifest();
    appliedChanges.push({
      type: fileOp.action === 'create' ? 'create_file' : 'update_file',
      target: fileOp.path,
      detail: fileOp.detail,
    });
  }
  checkpointManifest(true);
}

// Files copied verbatim from Claude Code sources. The source must still hash
// to what the plan bound, so a source edited after the plan is never copied.
export function copyPluginFiles(ctx) {
  const { operations, manifest, paths, appliedChanges, checkpointManifest, recordWrite, assertUnchanged } = ctx;
  for (const copyOp of operations.copied_plugin_files) {
    assertSafeDestination(copyOp.target, paths, 'copy to');
    assertUnchanged(copyOp.target);
    const buf = fs.readFileSync(copyOp.source);
    const hash = sha256Hex(buf);
    if (copyOp.sha256 && hash !== copyOp.sha256) {
      throw new Error(`Refusing to copy ${copyOp.source}: it changed after the plan was built`);
    }
    ensureDirTracked(path.dirname(copyOp.target), manifest, paths.manifestPath);
    atomicWriteFileSync(copyOp.target, buf, { executeBits: copyOp.execute_bits });
    recordWrite(copyOp.target, hash, copyOp.category || null);
    checkpointManifest();
    appliedChanges.push({
      type: 'copy_file',
      target: copyOp.target,
      source: copyOp.source,
      detail: copyOp.detail,
    });
  }
  checkpointManifest(true);
}

// Project AGENTS.md reference lines: appends and stale-line removals, combined
// per file so one write leaves the user's other content and EOL style alone.
export function appendAgentsMd(ctx) {
  const { operations, manifest, paths, appliedChanges, checkpointManifest, assertUnchanged } = ctx;
  const files = new Map();
  const fileFor = (filePath) => {
    const key = normalizePathForCompare(filePath);
    if (!files.has(key)) files.set(key, { path: path.resolve(filePath), appends: [], removals: [] });
    return files.get(key);
  };
  for (const append of operations.agents_md_appends || []) fileFor(append.path).appends.push(append);
  for (const removal of operations.agents_line_removals || []) fileFor(removal.file).removals.push(removal);

  for (const group of files.values()) {
    const appendOp = group.appends[0] || null;
    const containment = appendOp || group.removals[0];
    assertContained({ path: group.path, containment_root: containment?.containment_root }, 'update');
    assertSafeDestination(group.path, paths, 'update');
    assertUnchanged(group.path);
    const fileExisted = isRegularFile(group.path);
    ensureDirTracked(path.dirname(group.path), manifest, paths.manifestPath);

    const original = fileExisted ? fs.readFileSync(group.path, 'utf8') : '';
    const hasBom = original.charCodeAt(0) === 0xfeff;
    const originalBody = hasBom ? original.slice(1) : original;
    const eol = fileExisted ? (original.includes('\r\n') ? '\r\n' : '\n') : '\n';

    const removalLines = [];
    let body = originalBody;
    if (group.removals.length > 0 && fileExisted) {
      const targets = [];
      for (const removal of group.removals) {
        for (const line of removal.lines || []) targets.push(String(line));
      }
      const split = body.split(/\r?\n/);
      const kept = [];
      let removedCount = 0;
      for (const line of split) {
        const idx = targets.findIndex((target) => target.trim() === line.trim());
        if (idx !== -1) {
          removalLines.push(targets[idx]);
          targets.splice(idx, 1);
          removedCount += 1;
        } else {
          kept.push(line);
        }
      }
      if (removedCount > 0) body = kept.join(eol);
    }

    let nextContent = body;
    const appendedLines = [];
    if (appendOp) {
      const lines = appendOp.lines || [];
      if (!fileExisted) {
        nextContent = `${lines.join('\n')}\n`;
      } else {
        const separator = nextContent.length === 0 || nextContent.endsWith('\n') ? '' : eol;
        nextContent = `${nextContent}${separator}${lines.join(eol)}${eol}`;
      }
      if (hasBom || !fileExisted) nextContent = `${hasBom ? '\uFEFF' : ''}${nextContent}`;
      for (const line of lines) appendedLines.push(line);
    } else if (hasBom && fileExisted) {
      nextContent = `\uFEFF${nextContent}`;
    }

    if (nextContent !== original) atomicWriteFileSync(group.path, nextContent);

    // Manifest: drop the records of lines pruned, add the lines appended.
    if (removalLines.length > 0) {
      const normFile = normalizePathForCompare(group.path);
      let drop = removalLines.map((line) => line.trim());
      for (let i = manifest.appended_lines.length - 1; i >= 0; i -= 1) {
        const rec = manifest.appended_lines[i];
        if (!rec || normalizePathForCompare(rec.file) !== normFile) continue;
        const idx = drop.indexOf(String(rec.line).trim());
        if (idx !== -1) {
          manifest.appended_lines.splice(i, 1);
          drop.splice(idx, 1);
          if (drop.length === 0) break;
        }
      }
    }
    const lineCategories = Array.isArray(appendOp?.line_categories) ? appendOp.line_categories : null;
    appendedLines.forEach((line, index) => {
      const existsInManifest = manifest.appended_lines.some(
        (a) => normalizePathForCompare(a.file) === normalizePathForCompare(group.path) && a.line === line
      );
      if (!existsInManifest) {
        manifest.appended_lines.push({
          file: group.path,
          line,
          created_file: !fileExisted,
          category: lineCategories ? lineCategories[index] : (appendOp?.category || null),
        });
      }
    });
    checkpointManifest();
    if (removalLines.length > 0) {
      appliedChanges.push({ type: 'remove_agents_lines', target: group.path, lines: removalLines });
    }
    if (appendOp) {
      appliedChanges.push({
        type: fileExisted ? 'append_agents_md' : 'create_agents_md',
        target: group.path,
        lines: appendedLines,
        detail: appendOp.detail,
      });
    }
  }
  checkpointManifest(true);
}
