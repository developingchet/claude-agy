/**
 * The write steps of an apply: registry JSON merges, AGY permission merges,
 * generated text files, copied plugin files and AGENTS.md appends. Each step
 * records what it wrote in the manifest before moving on.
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
import { ensureDirTracked } from './manifest.mjs';
import { resolveContainedDestination } from './path-guard.mjs';
import { recordWorkspaceServers } from './workspace-mcp.mjs';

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

// skills.json / agents.json pointer entries. Pre-existing status is captured
// before any write so several entries merged into a brand-new file all record
// created_file: true, which lets uninstall delete the file again.
export function applyJsonMerges(ctx) {
  const { operations, manifest, paths, appliedChanges, checkpointManifest, assertUnchanged } = ctx;
  const preExistingJsonFiles = new Map();
  for (const merge of operations.json_merges) {
    const norm = normalizePathForCompare(merge.path);
    if (!preExistingJsonFiles.has(norm)) {
      assertSafeDestination(merge.path, paths, 'merge into');
      preExistingJsonFiles.set(norm, isRegularFile(merge.path));
      assertUnchanged(merge.path);
    }
  }

  for (const merge of operations.json_merges) {
    const normPath = normalizePathForCompare(merge.path);
    const fileExistedBeforeRun = preExistingJsonFiles.get(normPath) === true;
    ensureDirTracked(path.dirname(merge.path), manifest, paths.manifestPath);

    const doc = isRegularFile(merge.path) ? readJsonObjectForMerge(merge.path, 'JSON') : {};
    if (!Array.isArray(doc[merge.path_key])) {
      doc[merge.path_key] = [];
    }
    doc[merge.path_key].push(merge.entry);
    atomicWriteFileSync(merge.path, `${JSON.stringify(doc, null, 2)}\n`);

    const alreadyTracked = manifest.modified_json_entries.some(
      (e) =>
        normalizePathForCompare(e.file) === normPath &&
        e.path_key === merge.path_key &&
        deepEqual(e.entry, merge.entry)
    );
    if (!alreadyTracked) {
      manifest.modified_json_entries.push({
        file: merge.path,
        path_key: merge.path_key,
        entry: merge.entry,
        created_file: !fileExistedBeforeRun,
      });
    }
    checkpointManifest();
    appliedChanges.push({ type: 'json_merge', target: merge.path, detail: merge.detail });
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

// AGY settings.json permission merges (--apply-permissions deny-ask | all).
export function applyPermissionMerges(ctx) {
  const { operations, manifest, paths, appliedChanges, checkpointManifest, assertUnchanged } = ctx;
  for (const pm of operations.permission_merges) {
    assertSafeDestination(pm.path, paths, 'merge permissions into');
    assertUnchanged(pm.path);
    const fileExisted = isRegularFile(pm.path);
    ensureDirTracked(path.dirname(pm.path), manifest, paths.manifestPath);

    const doc = fileExisted ? readJsonObjectForMerge(pm.path, 'permissions') : {};
    if (!doc.permissions || typeof doc.permissions !== 'object' || Array.isArray(doc.permissions)) {
      doc.permissions = {};
    }

    const addedBuckets = { allow: [], ask: [], deny: [] };
    for (const bucket of ['allow', 'ask', 'deny']) {
      const rulesToAdd = Array.isArray(pm[bucket]) ? pm[bucket] : [];
      if (rulesToAdd.length === 0) continue;
      if (!Array.isArray(doc.permissions[bucket])) {
        doc.permissions[bucket] = [];
      }
      const existingSet = new Set(doc.permissions[bucket]);
      for (const r of rulesToAdd) {
        if (!existingSet.has(r)) {
          doc.permissions[bucket].push(r);
          existingSet.add(r);
          addedBuckets[bucket].push(r);
        }
      }
    }

    atomicWriteFileSync(pm.path, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    recordPermissionRules(manifest, pm, fileExisted, addedBuckets);
    checkpointManifest();
    appliedChanges.push({
      type: 'permission_merge',
      target: pm.path,
      mode: pm.mode,
      allow_added: addedBuckets.allow.length,
      ask_added: addedBuckets.ask.length,
      deny_added: addedBuckets.deny.length,
      detail: pm.detail,
    });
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
    recordWrite(fileOp.path, sha256Hex(Buffer.from(fileOp.content, 'utf8')));
    if (fileOp.workspace_servers) recordWorkspaceServers(manifest, fileOp.path, fileOp.workspace_servers);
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
    recordWrite(copyOp.target, hash);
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

// Project AGENTS.md reference lines (zero symlinks).
export function appendAgentsMd(ctx) {
  const { operations, manifest, paths, appliedChanges, checkpointManifest, assertUnchanged } = ctx;
  for (const appendOp of operations.agents_md_appends) {
    assertContained(appendOp, 'update');
    assertSafeDestination(appendOp.path, paths, 'update');
    assertUnchanged(appendOp.path);
    const fileExisted = isRegularFile(appendOp.path);
    ensureDirTracked(path.dirname(appendOp.path), manifest, paths.manifestPath);

    let nextContent;
    if (fileExisted) {
      const existing = fs.readFileSync(appendOp.path, 'utf8');
      const eol = existing.includes('\r\n') ? '\r\n' : '\n';
      const separator = existing.length === 0 || existing.endsWith('\n') ? '' : eol;
      nextContent = `${existing}${separator}${appendOp.lines.join(eol)}${eol}`;
    } else {
      nextContent = `${appendOp.lines.join('\n')}\n`;
    }

    atomicWriteFileSync(appendOp.path, nextContent);

    for (const line of appendOp.lines) {
      const existsInManifest = manifest.appended_lines.some(
        (a) => normalizePathForCompare(a.file) === normalizePathForCompare(appendOp.path) && a.line === line
      );
      if (!existsInManifest) {
        manifest.appended_lines.push({ file: appendOp.path, line, created_file: !fileExisted });
      }
    }
    checkpointManifest();
    appliedChanges.push({
      type: fileExisted ? 'append_agents_md' : 'create_agents_md',
      target: appendOp.path,
      lines: appendOp.lines,
      detail: appendOp.detail,
    });
  }
  checkpointManifest(true);
}
