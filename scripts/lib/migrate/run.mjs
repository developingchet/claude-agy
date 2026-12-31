/**
 * CLI dispatcher: parses arguments and routes to status, restore, uninstall, sync or migrate.
 */

import { applyMigrationPlan } from './apply.mjs';
import { validateAssistProposals, writeAssistWorkspace } from './assist.mjs';
import { buildMigrationPlan } from './build-plan.mjs';
import { USAGE_TEXT, parseCliArgs } from './cli-args.mjs';
import { applyEnableHooksPlan, buildEnableHooksPlan } from './enable-hooks.mjs';
import {
  buildEnableHooksCommand,
  buildNextCommand,
  buildPromoteCommand,
  buildRepairCommand,
  buildRestoreCommand,
  formatMigrateSummary,
  formatUninstallSummary,
  publicPlanOperations,
  renderMigrationOutput,
} from './output.mjs';
import { applyPromoteProposalPlan, buildPromoteProposalPlan } from './promote-proposal.mjs';
import { applyRepairManifestPlan, buildRepairManifestPlan } from './repair-manifest.mjs';
import { applyRestorePlan, buildRestorePlan } from './restore.mjs';
import { buildStatusReport } from './status.mjs';
import { runSyncApply, runSyncCheck, runSyncDryRun } from './sync-run.mjs';
import { applyUninstallPlan } from './uninstall-apply.mjs';
import { buildUninstallPlan } from './uninstall-plan.mjs';

function runRestoreDryRun(options) {
  const plan = buildRestorePlan(options);
  if (!plan.ok) {
    return {
      exitCode: plan.exitCode,
      stdout: renderMigrationOutput({
        ok: false,
        mode: 'restore-dry-run',
        error: plan.error,
        available_backups: plan.available_backups,
      }, options),
    };
  }
  const envelope = {
    ok: true,
    mode: 'restore-dry-run',
    backup_id: plan.backup_id,
    manifest_integrity: plan.manifest_integrity,
    plan_id: plan.plan_id,
    summary: `Restore DRY-RUN for backup ${plan.backup_id}: ${plan.restorable_count} file(s) restorable, ${plan.planned_changes.length - plan.restorable_count} skipped.`,
    planned_changes: plan.planned_changes,
    backup_dir: plan.backup_dir,
    manifest_path: plan.manifest_path,
    compatibility_warnings: plan.compatibility_warnings,
    next_command: plan.restorable_count > 0 ? buildRestoreCommand(options, plan.plan_id) : null,
  };
  return { exitCode: 0, stdout: renderMigrationOutput(envelope, options) };
}

function runRestoreApply(options) {
  const result = applyRestorePlan(options);
  if (!result.ok) {
    const failure = {
      ok: false,
      mode: 'restore-apply',
      error: result.error,
      expected_plan_id: result.expected_plan_id,
      provided_plan_id: result.provided_plan_id,
      summary: result.error,
    };
    if (result.apply_state === 'partial') {
      failure.apply_state = 'partial';
      failure.applied_changes = result.applied_changes;
      failure.backup_of_restore = result.backup_of_restore;
    } else if (result.plan_id) {
      failure.plan_id = result.plan_id;
      failure.next_command = buildRestoreCommand(options, result.plan_id);
    }
    return { exitCode: result.exitCode, stdout: renderMigrationOutput(failure, options) };
  }
  const envelope = {
    ok: true,
    mode: 'restore-apply',
    backup_id: result.backup_id,
    plan_id: result.plan_id,
    summary: `Restore APPLIED for backup ${result.backup_id}: ${result.applied_changes.length} file(s) restored.`,
    applied_changes: result.applied_changes,
    backup_of_restore: result.backup_of_restore,
    backup_dir: result.backup_dir,
    manifest_path: result.manifest_path,
  };
  return { exitCode: 0, stdout: renderMigrationOutput(envelope, options) };
}

function runUninstallDryRun(options) {
  const plan = buildUninstallPlan(options);
  const envelope = {
    ok: true,
    mode: 'uninstall-dry-run',
    has_manifest: plan.has_manifest,
    manifest_integrity: plan.manifest_integrity,
    unverified_records: plan.unverified_records,
    plan_id: plan.plan_id,
    summary: formatUninstallSummary('uninstall-dry-run', plan, null, options),
    planned_changes: plan.planned_changes,
    skipped_modified_files: plan.operations.skipped_modified_files,
    skipped_json_files: plan.operations.skipped_json_files,
    compatibility_warnings: plan.compatibility_warnings,
    manifest_path: plan.paths.manifestPath,
    next_command: plan.has_manifest ? buildNextCommand(options, plan.plan_id, true) : null,
  };
  if (options.json) {
    envelope.operations = publicPlanOperations(plan.operations);
  }
  return { exitCode: 0, stdout: renderMigrationOutput(envelope, options) };
}

function runUninstallApply(options) {
  const result = applyUninstallPlan(options);
  if (!result.ok) {
    const failure = {
      ok: false,
      mode: 'uninstall-apply',
      error: result.error,
      expected_plan_id: result.expected_plan_id,
      provided_plan_id: result.provided_plan_id,
      summary: result.error,
    };
    if (result.apply_state === 'partial') {
      failure.apply_state = 'partial';
      failure.applied_changes = result.applied_changes;
      failure.removed_dirs = result.removed_dirs;
      failure.backup_dir = result.backup_dir;
    } else if (result.plan) {
      failure.plan_id = result.plan.plan_id;
      failure.current_plan_summary = formatUninstallSummary('uninstall-dry-run', result.plan, null, options);
      failure.next_command = buildNextCommand(options, result.plan.plan_id, true);
    }
    return {
      exitCode: result.exitCode,
      stdout: renderMigrationOutput(failure, options),
    };
  }

  const envelope = {
    ok: true,
    mode: 'uninstall-apply',
    has_manifest: result.plan.has_manifest,
    plan_id: result.plan.plan_id,
    summary: formatUninstallSummary('uninstall-apply', result.plan, result, options),
    applied_changes: result.applied_changes,
    removed_dirs: result.removed_dirs || [],
    restored_files: result.restored_files || [],
    manual_restores: result.manual_restores || [],
    skipped_modified_files: result.plan.operations.skipped_modified_files,
    skipped_json_files: result.plan.operations.skipped_json_files,
    compatibility_warnings: result.plan.compatibility_warnings,
    backup_dir: result.backup_dir,
    manifest_path: result.plan.paths.manifestPath,
  };
  if (options.json) {
    envelope.operations = publicPlanOperations(result.plan.operations);
  }
  return { exitCode: 0, stdout: renderMigrationOutput(envelope, options) };
}

function canApply(plan) {
  return plan.planned_changes.length > 0 && plan.refused_destinations.length === 0;
}

function runMigrateDryRun(options) {
  const plan = buildMigrationPlan(options);
  /** @type {Record<string, any> | null} */
  let assist = null;
  if (options.assist) {
    const workspace = writeAssistWorkspace(plan);
    const validation = validateAssistProposals(workspace.dir, { runFixtures: options.runFixtures === true });
    assist = {
      proposals_dir: workspace.dir,
      gaps_path: workspace.gaps_path,
      prompt_path: workspace.prompt_path,
      gaps: {
        hooks: workspace.gaps.hooks.length,
        permissions: workspace.gaps.permissions.length,
        agents: workspace.gaps.agents.length,
      },
      validation,
    };
  }
  const envelope = {
    ok: true,
    mode: 'dry-run',
    agents_mode: plan.agents_mode,
    apply_permissions: plan.apply_permissions,
    use_native_import: plan.use_native_import,
    plan_id: plan.plan_id,
    summary: formatMigrateSummary('dry-run', plan, null, options),
    planned_changes: plan.planned_changes,
    refused_destinations: plan.refused_destinations,
    unchanged: plan.unchanged,
    compatibility_warnings: plan.compatibility_warnings,
    you_check: plan.you_check,
    permissions_synopsis: plan.permissions_synopsis || null,
    agent_decisions: plan.agent_decisions || [],
    stays_behind: plan.stays_behind,
    skipped_denied: plan.skipped_denied,
    parity_matrix: plan.parity_matrix,
    manifest_path: plan.paths.manifestPath,
    next_command: canApply(plan) ? buildNextCommand(options, plan.plan_id, false) : null,
  };
  if (assist) envelope.assist = assist;
  if (options.json) {
    envelope.operations = publicPlanOperations(plan.operations);
    envelope.exclude_list = plan.exclude_list;
    envelope.paths = plan.paths;
  }
  return { exitCode: 0, stdout: renderMigrationOutput(envelope, options) };
}

function migrateApplyFailure(result, options) {
  const failure = {
    ok: false,
    mode: 'apply',
    error: result.error,
    expected_plan_id: result.expected_plan_id,
    provided_plan_id: result.provided_plan_id,
    summary: result.error,
  };
  if (result.apply_state === 'partial') {
    failure.apply_state = 'partial';
    failure.applied_changes = result.applied_changes;
    failure.backup_dir = result.backup_dir;
  } else if (result.plan) {
    failure.plan_id = result.plan.plan_id;
    failure.current_plan_summary = formatMigrateSummary('dry-run', result.plan, null, options);
    failure.refused_destinations = result.plan.refused_destinations;
    failure.next_command = canApply(result.plan) ? buildNextCommand(options, result.plan.plan_id, false) : null;
  }
  return {
    exitCode: result.exitCode,
    stdout: renderMigrationOutput(failure, options),
  };
}

function runMigrateApply(options) {
  const result = applyMigrationPlan(options);
  if (!result.ok) return migrateApplyFailure(result, options);

  const envelope = {
    ok: true,
    mode: 'apply',
    agents_mode: result.plan.agents_mode,
    apply_permissions: result.plan.apply_permissions,
    use_native_import: result.plan.use_native_import,
    plan_id: result.plan.plan_id,
    summary: formatMigrateSummary('apply', result.plan, result, options),
    applied_changes: result.applied_changes,
    unchanged: result.plan.unchanged,
    compatibility_warnings: result.plan.compatibility_warnings,
    you_check: result.plan.you_check,
    permissions_synopsis: result.plan.permissions_synopsis || null,
    agent_decisions: result.plan.agent_decisions || [],
    stays_behind: result.plan.stays_behind,
    skipped_denied: result.plan.skipped_denied,
    parity_matrix: result.plan.parity_matrix,
    backup_dir: result.backup_dir,
    manifest_path: result.plan.paths.manifestPath,
    uninstall_command: buildNextCommand(options, null, true),
  };
  if (options.json) {
    envelope.operations = publicPlanOperations(result.plan.operations);
    envelope.exclude_list = result.plan.exclude_list;
    envelope.paths = result.plan.paths;
  }
  return { exitCode: 0, stdout: renderMigrationOutput(envelope, options) };
}

function runPromoteProposalDryRun(options) {
  const plan = buildPromoteProposalPlan(options);
  if (!plan.ok) {
    return {
      exitCode: plan.exitCode,
      stdout: renderMigrationOutput({
        ok: false,
        mode: 'promote-proposal-dry-run',
        error: plan.error,
        validation_errors: plan.validation_errors || [],
        summary: plan.error,
      }, options),
    };
  }
  const envelope = {
    ok: true,
    mode: 'promote-proposal-dry-run',
    proposal_id: plan.proposal_id,
    target_plugin: plan.target_plugin,
    target_dir: plan.target_dir,
    plan_id: plan.plan_id,
    summary: `Promote proposal DRY-RUN (${plan.proposal_id} -> ${plan.target_plugin}): ${plan.planned_changes.length} file(s) planned (hooks stay disabled).`,
    planned_changes: plan.planned_changes,
    compatibility_warnings: plan.compatibility_warnings,
    manifest_path: plan.paths.manifestPath,
    next_command: plan.planned_changes.length > 0 ? buildPromoteCommand(options, plan.plan_id) : null,
  };
  return { exitCode: 0, stdout: renderMigrationOutput(envelope, options) };
}

function runPromoteProposalApply(options) {
  const result = applyPromoteProposalPlan(options);
  if (!result.ok) {
    const failure = {
      ok: false,
      mode: 'promote-proposal-apply',
      error: result.error,
      expected_plan_id: result.expected_plan_id,
      provided_plan_id: result.provided_plan_id,
      summary: result.error,
    };
    if (result.apply_state === 'partial') {
      failure.apply_state = 'partial';
      failure.applied_changes = result.applied_changes;
      failure.backup_dir = result.backup_dir;
    } else if (result.plan) {
      failure.plan_id = result.plan.plan_id;
      failure.next_command = buildPromoteCommand(options, result.plan.plan_id);
    }
    return { exitCode: result.exitCode, stdout: renderMigrationOutput(failure, options) };
  }
  const envelope = {
    ok: true,
    mode: 'promote-proposal-apply',
    proposal_id: result.plan.proposal_id,
    target_plugin: result.plan.target_plugin,
    target_dir: result.plan.target_dir,
    plan_id: result.plan.plan_id,
    summary: `Promote proposal APPLIED (${result.plan.proposal_id} -> ${result.plan.target_plugin}): ${result.applied_changes.length} file(s) updated (hooks stay disabled).`,
    applied_changes: result.applied_changes,
    backup_dir: result.backup_dir,
    compatibility_warnings: result.plan.compatibility_warnings,
    manifest_path: result.plan.paths.manifestPath,
  };
  return { exitCode: 0, stdout: renderMigrationOutput(envelope, options) };
}

function runEnableHooksDryRun(options) {
  const plan = buildEnableHooksPlan(options);
  if (!plan.ok) {
    return {
      exitCode: plan.exitCode,
      stdout: renderMigrationOutput({
        ok: false,
        mode: 'enable-hooks-dry-run',
        error: plan.error,
        validation_errors: plan.validation_errors || [],
        smoke_test_run: plan.smoke_test_run === true,
        summary: plan.error,
      }, options),
    };
  }
  const envelope = {
    ok: true,
    mode: 'enable-hooks-dry-run',
    target_plugin: plan.target_plugin,
    active_hooks_path: plan.active_hooks_path,
    hook_ids: plan.hook_ids,
    smoke_test_run: plan.smoke_test_run,
    fixtures_run: plan.fixtures_run,
    plan_id: plan.plan_id,
    summary: `Enable hooks DRY-RUN (${plan.target_plugin}: ${plan.hook_ids.join(', ')}): ${plan.planned_changes.length} file(s) planned.`,
    planned_changes: plan.planned_changes,
    manifest_path: plan.paths.manifestPath,
    next_command: plan.changed ? buildEnableHooksCommand(options, plan.plan_id) : null,
  };
  return { exitCode: 0, stdout: renderMigrationOutput(envelope, options) };
}

function runEnableHooksApply(options) {
  const result = applyEnableHooksPlan(options);
  if (!result.ok) {
    const failure = {
      ok: false,
      mode: 'enable-hooks-apply',
      error: result.error,
      expected_plan_id: result.expected_plan_id,
      provided_plan_id: result.provided_plan_id,
      validation_errors: result.validation_errors || [],
      summary: result.error,
    };
    if (result.plan) {
      failure.plan_id = result.plan.plan_id;
      failure.next_command = buildEnableHooksCommand(options, result.plan.plan_id);
    }
    return { exitCode: result.exitCode, stdout: renderMigrationOutput(failure, options) };
  }
  const envelope = {
    ok: true,
    mode: 'enable-hooks-apply',
    target_plugin: result.plan.target_plugin,
    active_hooks_path: result.plan.active_hooks_path,
    hook_ids: result.plan.hook_ids,
    smoke_test_run: result.plan.smoke_test_run,
    fixtures_run: result.plan.fixtures_run,
    plan_id: result.plan.plan_id,
    summary: `Enable hooks APPLIED (${result.plan.target_plugin}: ${result.plan.hook_ids.join(', ')}): ${result.applied_changes.length} file(s) updated.`,
    applied_changes: result.applied_changes,
    backup_dir: result.backup_dir,
    manifest_path: result.plan.paths.manifestPath,
  };
  return { exitCode: 0, stdout: renderMigrationOutput(envelope, options) };
}

function runRepairManifestDryRun(options) {
  const plan = buildRepairManifestPlan(options);
  if (!plan.ok) {
    return {
      exitCode: plan.exitCode,
      stdout: renderMigrationOutput({ ok: false, mode: 'repair-manifest-dry-run', error: plan.error, summary: plan.error }, options),
    };
  }
  const envelope = {
    ok: true,
    mode: 'repair-manifest-dry-run',
    plan_id: plan.plan_id,
    manifest_integrity: plan.manifest_integrity,
    prune_stale: plan.prune_stale,
    summary: `Repair manifest DRY-RUN: reverify ${plan.reverified.length}, forget ${plan.forgotten.length}, remove ${plan.removals.length}, stale kept ${plan.stale_unverified.length}, manual review ${plan.manual_review.length}.`,
    reverified: plan.reverified,
    forgotten: plan.forgotten,
    removals: plan.removals,
    stale_unverified: plan.stale_unverified,
    manual_review: plan.manual_review,
    you_check: plan.you_check,
    planned_changes: plan.planned_changes,
    manifest_path: plan.paths.manifestPath,
    next_command: plan.planned_changes.length > 0 ? buildRepairCommand(options, plan.plan_id) : null,
  };
  return { exitCode: 0, stdout: renderMigrationOutput(envelope, options) };
}

function runRepairManifestApply(options) {
  const result = applyRepairManifestPlan(options);
  if (!result.ok) {
    const failure = {
      ok: false,
      mode: 'repair-manifest-apply',
      error: result.error,
      expected_plan_id: result.expected_plan_id,
      provided_plan_id: result.provided_plan_id,
      summary: result.error,
    };
    if (result.plan) {
      failure.plan_id = result.plan.plan_id;
      failure.next_command = buildRepairCommand(options, result.plan.plan_id);
    }
    return { exitCode: result.exitCode, stdout: renderMigrationOutput(failure, options) };
  }
  const envelope = {
    ok: true,
    mode: 'repair-manifest-apply',
    plan_id: result.plan.plan_id,
    summary: `Repair manifest APPLIED: ${result.applied_changes.length} action(s) completed.`,
    applied_changes: result.applied_changes,
    removed_dirs: result.removed_dirs,
    backup_dir: result.backup_dir,
    manual_review: result.plan.manual_review,
    manifest_path: result.plan.paths.manifestPath,
  };
  return { exitCode: 0, stdout: renderMigrationOutput(envelope, options) };
}

function dispatch(options) {
  if (options.status) {
    return { exitCode: 0, stdout: renderMigrationOutput(buildStatusReport(options), options) };
  }
  if (options.enableHooks) {
    return options.apply ? runEnableHooksApply(options) : runEnableHooksDryRun(options);
  }
  if (options.repairManifest) {
    return options.apply ? runRepairManifestApply(options) : runRepairManifestDryRun(options);
  }
  if (options.promoteProposal) {
    return options.apply ? runPromoteProposalApply(options) : runPromoteProposalDryRun(options);
  }
  if (options.restore) {
    return options.apply ? runRestoreApply(options) : runRestoreDryRun(options);
  }
  if (options.uninstall) {
    return options.apply ? runUninstallApply(options) : runUninstallDryRun(options);
  }
  if (options.sync) {
    if (options.check) return runSyncCheck(options);
    return options.apply ? runSyncApply(options) : runSyncDryRun(options);
  }
  // Standard migrate flow (dry-run by default)
  return options.apply ? runMigrateApply(options) : runMigrateDryRun(options);
}

export function runMigrate(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseCliArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      exitCode: 1,
      stdout: `${JSON.stringify({ ok: false, error: message, summary: `Error: ${message}\nRun with --help for usage.` }, null, 2)}\n`,
    };
  }

  if (options.help) {
    return { exitCode: 0, stdout: USAGE_TEXT };
  }

  try {
    return dispatch(options);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      exitCode: 1,
      stdout: renderMigrationOutput({ ok: false, error: message, summary: `Migration error: ${message}` }, options),
    };
  }
}
