/**
 * Output shaping: public plan operations without file contents, follow-up commands,
 * and the JSON or human-readable rendering of results.
 */

import { MIGRATE_SCRIPT_PATH } from './constants.mjs';
import { sha256Hex, toFileUri } from './fs-utils.mjs';

// The plan needs file contents to apply, but stdout must not carry MCP env
// secrets or auth headers. Keep hashes and metadata, drop the bytes.
export function publicPlanOperations(operations) {
  const clone = JSON.parse(JSON.stringify(operations));
  for (const file of clone.files_to_write || []) {
    if (typeof file.content === 'string') {
      file.sha256 = sha256Hex(file.content);
      delete file.content;
    }
  }
  for (const removal of clone.json_entry_removals || []) delete removal.next_content;
  for (const removal of clone.permission_rule_removals || []) delete removal.next_content;
  for (const removal of clone.agents_line_removals || []) delete removal.next_content;
  for (const removal of clone.mcp_server_removals || []) delete removal.next_content;
  return clone;
}

export function shellQuote(value) {
  const s = String(value);
  // PowerShell and POSIX shells both accept a single-quoted argument; only the
  // escape for an embedded quote differs. cmd.exe is not targeted.
  if (process.platform === 'win32') return `'${s.replace(/'/g, "''")}'`;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

// The flags that select which assets migrate, rendered for a command line.
export function scopeFlagArgs(options) {
  const parts = [];
  if (options.includeRepos) parts.push('--include-repos');
  if (options.includeAgents) parts.push('--include-agents');
  if (options.agentsMode && options.agentsMode !== 'convert') {
    parts.push('--agents-mode', options.agentsMode);
  }
  if (options.includeUserMemory) parts.push('--include-user-memory');
  if (options.applyPermissions && options.applyPermissions !== 'off') {
    parts.push('--apply-permissions', options.applyPermissions);
  }
  if (options.useNativeImport) parts.push('--use-native-import');
  if (options.only) parts.push('--only', [...options.only].join(','));
  if (Array.isArray(options.projects)) {
    for (const p of options.projects) parts.push('--project', shellQuote(p));
  }
  return parts;
}

function locationArgs(options) {
  const parts = [];
  if (options.home) parts.push('--home', shellQuote(options.home));
  if (options.geminiConfig) parts.push('--gemini-config', shellQuote(options.geminiConfig));
  if (options.geminiSettings) parts.push('--gemini-settings', shellQuote(options.geminiSettings));
  return parts;
}

export function buildNextCommand(options, planId, forUninstall = false) {
  const parts = ['node', shellQuote(MIGRATE_SCRIPT_PATH)];
  if (forUninstall) parts.push('--uninstall');
  if (!forUninstall) parts.push(...scopeFlagArgs(options));
  parts.push(...locationArgs(options));
  if (!forUninstall && Array.isArray(options.excludes)) {
    for (const e of options.excludes) parts.push('--exclude', shellQuote(e));
  }
  if (planId) {
    parts.push('--apply', '--plan-id', planId);
  }
  return parts.join(' ');
}

export function buildRestoreCommand(options, planId) {
  const parts = ['node', shellQuote(MIGRATE_SCRIPT_PATH), '--restore', shellQuote(options.restore)];
  parts.push(...locationArgs(options));
  if (planId) parts.push('--apply', '--plan-id', planId);
  return parts.join(' ');
}

export function buildPromoteCommand(options, planId) {
  const parts = ['node', shellQuote(MIGRATE_SCRIPT_PATH), '--promote-proposal', shellQuote(options.promoteProposal)];
  parts.push(...locationArgs(options));
  if (planId) parts.push('--apply', '--plan-id', planId);
  return parts.join(' ');
}

export function buildEnableHooksCommand(options, planId) {
  const parts = ['node', shellQuote(MIGRATE_SCRIPT_PATH), '--enable-hooks', shellQuote(options.enableHooks)];
  if (options.plugin) parts.push('--plugin', shellQuote(options.plugin));
  if (options.smokeTest) parts.push('--smoke-test');
  parts.push(...locationArgs(options));
  if (planId) parts.push('--apply', '--plan-id', planId);
  return parts.join(' ');
}

export function buildRepairCommand(options, planId) {
  const parts = ['node', shellQuote(MIGRATE_SCRIPT_PATH), '--repair-manifest'];
  if (options.pruneStale) parts.push('--prune-stale');
  parts.push(...locationArgs(options));
  if (planId) parts.push('--apply', '--plan-id', planId);
  return parts.join(' ');
}

function shouldUseHumanOutput(options) {
  return !options.json && (options.human || Boolean(process.stdout.isTTY));
}

function formatHumanEnvelope(envelope, options) {
  const lines = [];
  if (envelope.ok === false) {
    lines.push(`Error: ${envelope.error || 'migration failed'}`);
    if (envelope.apply_state === 'partial') {
      const applied = envelope.applied_changes || [];
      lines.push('Changes completed before the failure (' + applied.length + '):');
      for (const change of applied) lines.push('- ' + change.type + ': ' + change.target);
      const backup = envelope.backup_of_restore || envelope.backup_dir;
      if (backup) lines.push('Backup: ' + backup);
      lines.push('Check status: ' + ['node', shellQuote(MIGRATE_SCRIPT_PATH), '--status', ...locationArgs(options)].join(' '));
    }
    if (envelope.next_command) lines.push(`Next: ${envelope.next_command}`);
    return `${lines.join('\n')}\n`;
  }
  if (envelope.mode === 'status') {
    lines.push(envelope.summary);
    return `${lines.join('\n')}\n`;
  }
  if (envelope.summary) lines.push(envelope.summary);
  if (envelope.assist) {
    lines.push(`Assist proposals: ${envelope.assist.proposals_dir}`);
    const validation = envelope.assist.validation;
    lines.push(`Assist validation: ${validation.ok ? 'ok' : `${validation.errors.length} error(s)`} (${validation.permissions_checked} permission(s), ${validation.hooks_checked} hook(s), ${validation.fixtures_run} fixture run(s))`);
    for (const error of validation.errors || []) lines.push(`- ${error}`);
  }
  const changes = Array.isArray(envelope.planned_changes) ? envelope.planned_changes : [];
  if (changes.length > 0) {
    lines.push(`Planned changes (${changes.length}):`);
    for (const change of changes.slice(0, 50)) {
      lines.push(`- ${change.type}: ${change.target}${change.detail ? ` — ${change.detail}` : ''}`);
    }
    if (changes.length > 50) lines.push(`- ... and ${changes.length - 50} more`);
  }
  const applied = Array.isArray(envelope.applied_changes) ? envelope.applied_changes : [];
  if (applied.length > 0) {
    lines.push(`Applied changes (${applied.length}):`);
    for (const change of applied.slice(0, 50)) {
      lines.push(`- ${change.type}: ${change.target}`);
    }
    if (applied.length > 50) lines.push(`- ... and ${applied.length - 50} more`);
  }
  const list = (title, items, limit, render) => {
    if (!Array.isArray(items) || items.length === 0) return;
    lines.push(`${title} (${items.length}):`);
    for (const item of items.slice(0, limit)) lines.push(`- ${render(item)}`);
    if (items.length > limit) lines.push(`- ... and ${items.length - limit} more; --json lists all of them`);
  };
  list('Refused destinations', envelope.refused_destinations, 20, (item) => `${item.path}: ${item.reason}`);
  list('Restore by hand', envelope.manual_restores, Infinity, (item) => `${item.path}: ${item.reason}`);
  if (envelope.permissions_synopsis && Array.isArray(envelope.permissions_synopsis.critical_gaps) && envelope.permissions_synopsis.critical_gaps.length > 0) {
    list(
      'Permissions synopsis (most important gaps)',
      envelope.permissions_synopsis.critical_gaps,
      10,
      (item) => `[${item.severity}] ${item.summary}`,
    );
  }
  list('Warnings', envelope.compatibility_warnings, 20, (item) => `[${item.category || 'warning'}] ${item.message || ''}`);
  list('Review items', envelope.you_check, 20, (item) => item.message || item.target || JSON.stringify(item));
  list('Known agent drops', envelope.agent_decisions, 20, (item) => `[${item.kind}] ${item.agent}: ${item.item} (${item.decision}) — ${item.reason}`);
  if (envelope.next_command) lines.push(`Next: ${envelope.next_command}`);
  return `${lines.join('\n')}\n`;
}

export function renderMigrationOutput(envelope, options) {
  return shouldUseHumanOutput(options)
    ? formatHumanEnvelope(envelope, options)
    : `${JSON.stringify(envelope, null, 2)}\n`;
}

export function formatMigrateSummary(mode, plan, applyResult, options) {
  const lines = [];
  if (mode === 'dry-run') {
    lines.push(`Migration DRY-RUN complete (plan_id: ${plan.plan_id}). No files were modified.`);
    lines.push(`Planned changes: ${plan.planned_changes.length} (unchanged: ${plan.unchanged.length})`);
    if (plan.compatibility_warnings.length > 0) {
      lines.push(`Compatibility warnings: ${plan.compatibility_warnings.length}`);
    }
    if (plan.you_check.length > 0) {
      lines.push(`Items for your review (you_check): ${plan.you_check.length}`);
    }
    if (plan.stays_behind.length > 0) {
      lines.push(`Stays behind untouched: ${plan.stays_behind.length} category(ies)`);
    }
    if (plan.refused_destinations.length > 0) {
      lines.push(`An apply would refuse this plan: ${plan.refused_destinations.length} destination(s) are not safe to write. See refused_destinations.`);
    } else if (plan.planned_changes.length > 0) {
      lines.push(`To apply after review: ${buildNextCommand(options, plan.plan_id, false)}`);
    } else {
      lines.push('Nothing to change; all compatible Claude Code assets are already migrated or absent.');
    }
  } else {
    lines.push(`Migration APPLIED (plan_id: ${plan.plan_id}).`);
    lines.push(`Applied changes: ${applyResult.applied_changes.length}`);
    if (applyResult.backup_dir) {
      lines.push(`Backup snapshot: ${applyResult.backup_dir} (${toFileUri(applyResult.backup_dir)})`);
    }
    lines.push(`Manifest recorded at: ${plan.paths.manifestPath}`);
    lines.push(`To preview surgical rollback: ${buildNextCommand(options, null, true)}`);
  }
  return lines.join('\n');
}

export function formatUninstallSummary(mode, plan, applyResult, options) {
  const lines = [];
  if (plan.already_uninstalled) {
    lines.push(`Nothing to uninstall: the manifest at ${plan.paths.manifestPath} records only backups, which --restore can bring back.`);
    return lines.join('\n');
  }
  if (!plan.has_manifest) {
    lines.push(`No migration manifest found at ${plan.paths.manifestPath}; nothing to uninstall.`);
    return lines.join('\n');
  }
  if (mode === 'uninstall-dry-run') {
    lines.push(`Uninstall DRY-RUN complete (plan_id: ${plan.plan_id}). No files were modified.`);
    lines.push(`Planned removals/edits: ${plan.planned_changes.length}`);
    if (plan.manifest_integrity !== 'verified' || plan.unverified_records > 0) {
      lines.push(`WARNING: manifest integrity ${plan.manifest_integrity}, ${plan.unverified_records} unverified file record(s); see compatibility_warnings.`);
    }
    if (plan.operations.skipped_modified_files.length > 0) {
      lines.push(
        `Preserved user-modified files (will NOT be deleted): ${plan.operations.skipped_modified_files.length}`
      );
    }
    lines.push(`To execute rollback after review: ${buildNextCommand(options, plan.plan_id, true)}`);
  } else {
    lines.push(`Uninstall APPLIED (plan_id: ${plan.plan_id}).`);
    lines.push(`Executed rollback actions: ${applyResult.applied_changes.length}`);
    if (applyResult.removed_dirs && applyResult.removed_dirs.length > 0) {
      lines.push(`Removed empty directories: ${applyResult.removed_dirs.length}`);
    }
    if (plan.operations.skipped_modified_files.length > 0) {
      lines.push(`Preserved user-modified files: ${plan.operations.skipped_modified_files.length}`);
    }
    if (applyResult.backup_dir) {
      lines.push(`Pre-uninstall backup: ${applyResult.backup_dir}`);
    }
  }
  return lines.join('\n');
}
