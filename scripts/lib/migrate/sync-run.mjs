/**
 * The `--sync` dry-run and apply commands: result envelopes, summaries and the
 * follow-up command line.
 */

import { MIGRATE_SCRIPT_PATH } from './constants.mjs';
import {
  buildNextCommand,
  publicPlanOperations,
  renderMigrationOutput,
  scopeFlagArgs,
  shellQuote,
} from './output.mjs';
import { applySyncPlan } from './sync-apply.mjs';
import { buildSyncPlan } from './sync-plan.mjs';

/**
 * The command that applies (or, without a plan_id, re-plans) a sync. Scope
 * flags appear only when the manifest does not record them.
 * @param {Record<string, any>} options  the options the sync planned with
 * @param {string} flagsSource  'manifest' or 'command_line'
 * @param {string | null} planId
 */
export function buildSyncCommand(options, flagsSource, planId) {
  const parts = ['node', shellQuote(MIGRATE_SCRIPT_PATH), '--sync'];
  if (flagsSource === 'command_line') {
    parts.push('--original-flags', ...scopeFlagArgs(options));
    for (const name of options.excludes || []) parts.push('--exclude', shellQuote(name));
  } else if (options.applyPermissions && options.applyPermissions !== 'off') {
    // Only an explicit --apply-permissions makes a sync merge permissions.
    parts.push('--apply-permissions', options.applyPermissions);
  }
  if (options.syncPreset) parts.push('--sync-preset', options.syncPreset);
  if (options.syncOnly && options.syncOnly.size > 0) {
    parts.push('--sync-only', shellQuote([...options.syncOnly].sort().join(',')));
  }
  if (options.syncExclude && options.syncExclude.size > 0) {
    parts.push('--sync-exclude', shellQuote([...options.syncExclude].sort().join(',')));
  }
  if (options.pruneAllowPermissions) parts.push('--prune-allow-permissions');
  if (options.pruneAllPermissions) parts.push('--prune-all-permissions');
  for (const target of options.takeSource || []) parts.push('--take-source', shellQuote(target));
  if (options.home) parts.push('--home', shellQuote(options.home));
  if (options.geminiConfig) parts.push('--gemini-config', shellQuote(options.geminiConfig));
  if (options.geminiSettings) parts.push('--gemini-settings', shellQuote(options.geminiSettings));
  if (planId) parts.push('--apply', '--plan-id', planId);
  return parts.join(' ');
}

function countLine(report) {
  return [
    `added ${report.added.length}`,
    `updated ${report.updated.length}`,
    `recreated ${report.recreated.length}`,
    `taken from source ${report.taken_from_source.length}`,
    `removed ${report.removed.length}`,
    `conflicts ${report.conflicts.length}`,
    `destinations deleted ${report.destination_deleted.length}`,
    `kept user edits ${report.kept_user_edits.length}`,
    `records verified again ${report.reverified.length}`,
  ].join(', ');
}

function formatSyncSummary(mode, plan, result, options) {
  const lines = [];
  if (mode === 'sync-dry-run') {
    lines.push(`Sync DRY-RUN complete (plan_id: ${plan.plan_id}). No files were modified.`);
    lines.push(`Flags from ${plan.flags_source === 'manifest' ? 'the manifest' : 'the command line (--original-flags)'}.`);
    lines.push(`Since the last migration: ${countLine(plan.sync)}.`);
    if (plan.manifest_integrity !== 'verified' || plan.unverified_records > 0) {
      lines.push(`WARNING: manifest integrity ${plan.manifest_integrity}, ${plan.unverified_records} unverified file record(s); destinations that differ from the new conversion are conflicts. See compatibility_warnings.`);
    }
    if (plan.sync.conflicts.length > 0) {
      lines.push('Conflicting destinations are kept as they are; see you_check.');
    }
    lines.push(plan.planned_changes.length > 0
      ? `To apply after review: ${buildSyncCommand(options, plan.flags_source, plan.plan_id)}`
      : 'Nothing to change since the last migration.');
  } else {
    lines.push(`Sync APPLIED (plan_id: ${plan.plan_id}).`);
    lines.push(`Applied changes: ${result.applied_changes.length}`);
    if (result.backup_dir) lines.push(`Backup snapshot: ${result.backup_dir}`);
    lines.push(`Manifest recorded at: ${plan.paths.manifestPath}`);
    lines.push(`To preview surgical rollback: ${buildNextCommand(options, null, true)}`);
  }
  return lines.join('\n');
}

export function runSyncDryRun(options) {
  const plan = buildSyncPlan(options);
  if (!plan.ok) {
    return {
      exitCode: plan.exitCode,
      stdout: renderMigrationOutput({ ok: false, mode: 'sync-dry-run', error: plan.error, summary: plan.error }, options),
    };
  }
  const envelope = {
    ok: true,
    mode: 'sync-dry-run',
    plan_id: plan.plan_id,
    manifest_integrity: plan.manifest_integrity,
    unverified_records: plan.unverified_records,
    flags_source: plan.flags_source,
    migration_flags: plan.migration_flags,
    summary: formatSyncSummary('sync-dry-run', plan, null, plan.options),
    planned_changes: plan.planned_changes,
    sync: plan.sync,
    sync_selection: plan.sync_selection,
    compatibility_warnings: plan.compatibility_warnings,
    you_check: plan.you_check,
    permissions_synopsis: plan.permissions_synopsis || null,
    agent_decisions: plan.agent_decisions || [],
    stays_behind: plan.stays_behind,
    skipped_denied: plan.skipped_denied,
    manifest_path: plan.paths.manifestPath,
    next_command: plan.planned_changes.length > 0 ? buildSyncCommand(plan.options, plan.flags_source, plan.plan_id) : null,
  };
  if (options.json) envelope.operations = publicPlanOperations(plan.operations);
  return { exitCode: 0, stdout: renderMigrationOutput(envelope, options) };
}

/**
 * `--sync --check`: report whether the migration is in sync without writing.
 * Exit 0 in sync, 2 when drift or a conflict exists, 1 on error.
 * @param {Record<string, any>} options
 */
export function runSyncCheck(options) {
  const plan = buildSyncPlan(options);
  if (!plan.ok) {
    return {
      exitCode: plan.exitCode,
      stdout: renderMigrationOutput({ ok: false, mode: 'sync-check', error: plan.error, summary: plan.error }, options),
    };
  }
  const syncReport = /** @type {any} */ (plan.sync);
  const inSync = plan.planned_changes.length === 0 && syncReport.conflicts.length === 0;
  const agentDecisions = plan.agent_decisions || [];
  const envelope = {
    ok: true,
    mode: 'sync-check',
    in_sync: inSync,
    plan_id: plan.plan_id,
    manifest_integrity: plan.manifest_integrity,
    unverified_records: plan.unverified_records,
    flags_source: plan.flags_source,
    migration_flags: plan.migration_flags,
    summary: inSync
      ? (agentDecisions.length > 0
        ? `Sync check: in sync (no changes; ${agentDecisions.length} known agent drop(s)).`
        : 'Sync check: in sync (no changes).')
      : `Sync check: drift detected (${countLine(plan.sync)}); ${plan.planned_changes.length} planned change(s).`,
    planned_changes: plan.planned_changes,
    sync: plan.sync,
    sync_selection: plan.sync_selection,
    compatibility_warnings: plan.compatibility_warnings,
    you_check: plan.you_check,
    permissions_synopsis: plan.permissions_synopsis || null,
    agent_decisions: agentDecisions,
    known_gaps: { agents: agentDecisions },
    stays_behind: plan.stays_behind,
    skipped_denied: plan.skipped_denied,
    manifest_path: plan.paths.manifestPath,
    next_command: inSync ? null : buildSyncCommand(plan.options, plan.flags_source, plan.plan_id),
  };
  if (options.json) envelope.operations = publicPlanOperations(plan.operations);
  return { exitCode: inSync ? 0 : 2, stdout: renderMigrationOutput(envelope, options) };
}

function syncApplyFailure(result, options) {
  const failure = {
    ok: false,
    mode: 'sync-apply',
    error: result.error,
    expected_plan_id: result.expected_plan_id,
    provided_plan_id: result.provided_plan_id,
    summary: result.error,
  };
  if (result.apply_state === 'partial') {
    failure.apply_state = 'partial';
    failure.applied_changes = result.applied_changes;
    failure.backup_dir = result.backup_dir;
  } else if (result.plan && result.plan.ok) {
    failure.plan_id = result.plan.plan_id;
    failure.sync = result.plan.sync;
    failure.next_command = result.plan.planned_changes.length > 0
      ? buildSyncCommand(result.plan.options, result.plan.flags_source, result.plan.plan_id)
      : null;
  }
  return { exitCode: result.exitCode, stdout: renderMigrationOutput(failure, options) };
}

export function runSyncApply(options) {
  const result = applySyncPlan(options);
  if (!result.ok) return syncApplyFailure(result, options);
  const plan = /** @type {Record<string, any>} */ (result.plan);
  const envelope = {
    ok: true,
    mode: 'sync-apply',
    plan_id: plan.plan_id,
    manifest_integrity: plan.manifest_integrity,
    flags_source: plan.flags_source,
    summary: formatSyncSummary('sync-apply', plan, result, plan.options),
    applied_changes: result.applied_changes,
    sync: plan.sync,
    sync_selection: plan.sync_selection,
    compatibility_warnings: plan.compatibility_warnings,
    you_check: plan.you_check,
    permissions_synopsis: plan.permissions_synopsis || null,
    agent_decisions: plan.agent_decisions || [],
    backup_dir: result.backup_dir,
    manifest_path: plan.paths.manifestPath,
    uninstall_command: buildNextCommand(plan.options, null, true),
  };
  if (options.json) envelope.operations = publicPlanOperations(plan.operations);
  return { exitCode: 0, stdout: renderMigrationOutput(envelope, options) };
}
