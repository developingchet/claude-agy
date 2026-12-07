#!/usr/bin/env node
/**
 * Standalone, dry-run-first, reversible migration utility from Claude Code
 * to Antigravity CLI (agy).
 *
 * Strictly zero coupling to scripts/agy.mjs; Node.js stdlib ESM only. The
 * implementation lives in scripts/lib/migrate/. Cross-platform safe on Linux,
 * WSL, and Windows 11 (zero os.symlink usage).
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { safeRealpath } from './lib/migrate/fs-utils.mjs';
import { runMigrate } from './lib/migrate/run.mjs';

export { applyMigrationPlan } from './lib/migrate/apply.mjs';
export { encodeClaudeProjectPath } from './lib/migrate/asset-convert.mjs';
export { buildMigrationPlan } from './lib/migrate/build-plan.mjs';
export { parseCliArgs } from './lib/migrate/cli-args.mjs';
export { SELF_DELEGATION_DENYLIST } from './lib/migrate/constants.mjs';
export { computePlanId, stripBom } from './lib/migrate/fs-utils.mjs';
export { normalizeAgyPathPattern, resolveClaudePathPattern } from './lib/migrate/permission-patterns.mjs';
export { translateClaudePermissionRule } from './lib/migrate/permission-rules.mjs';
export { applyRestorePlan, buildRestorePlan } from './lib/migrate/restore.mjs';
export { runMigrate } from './lib/migrate/run.mjs';
export { applyUninstallPlan } from './lib/migrate/uninstall-apply.mjs';
export { buildUninstallPlan } from './lib/migrate/uninstall-plan.mjs';

export function isMainModule(metaUrl = import.meta.url, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const selfPath = safeRealpath(fileURLToPath(metaUrl));
  const invokedPath = safeRealpath(path.resolve(argv1));
  if (process.platform === 'win32') {
    return selfPath.toLowerCase() === invokedPath.toLowerCase();
  }
  return selfPath === invokedPath;
}

if (isMainModule()) {
  const { exitCode, stdout } = runMigrate(process.argv.slice(2));
  process.stdout.write(stdout);
  process.exitCode = exitCode;
}
