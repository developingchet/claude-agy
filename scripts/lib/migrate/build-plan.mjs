/**
 * Builds the read-only, deterministic migration plan by running each planning step
 * over a shared plan context.
 */

import path from 'node:path';

import { resolveAgentSkillReferences } from './asset-convert.mjs';
import { createPlanContext } from './plan-context.mjs';
import { finalizeMigrationPlan } from './plan-finalize.mjs';
import { planCredentialsAndSessions, planCustomAgents } from './plan-local-state.mjs';
import { planMcpServers } from './plan-mcp.mjs';
import { buildParityMatrix, planClaudeSettings } from './plan-parity.mjs';
import { planPermissions, planUserHooks } from './plan-permissions.mjs';
import { planInstalledPlugins } from './plan-plugins.mjs';
import { planProjectAssets } from './plan-projects.mjs';
import {
  planStandaloneSkills,
  planUserClaudeMd,
  planUserCommands,
  planUserRules,
} from './plan-user-assets.mjs';

/**
 * Ensure claude-user/plugin.json whenever claude-user has any planned artifact.
 *
 * @param {Record<string, any>} ctx  plan context
 * @returns {undefined}
 */
function stageClaudeUserManifest(ctx) {
  const { claudeUserPluginDir, flags, stageTextFile } = ctx;
  if (flags.needsClaudeUserPlugin) {
    stageTextFile(
      path.join(claudeUserPluginDir, 'plugin.json'),
      `${JSON.stringify({ name: 'claude-user' }, null, 2)}\n`,
      'claude_user_plugin',
      'Create isolated claude-user plugin manifest'
    );
  }
}

// Order matters: later steps read slugs, repositories and MCP context that
// earlier steps record, and warnings keep the order they were raised in.
const PLAN_STEPS = Object.freeze([
  planStandaloneSkills,
  planUserCommands,
  planUserClaudeMd,
  planUserRules,
  planProjectAssets,
  planMcpServers,
  planInstalledPlugins,
  planUserHooks,
  planPermissions,
  planCredentialsAndSessions,
  planCustomAgents,
  stageClaudeUserManifest,
  planClaudeSettings,
  buildParityMatrix,
]);

/**
 * @param {Record<string, any>} [options]  parsed CLI options
 * @returns {Record<string, any>}
 */
export function buildMigrationPlan(options = {}) {
  /** @type {Record<string, any>} */
  let ctx = createPlanContext(options);
  for (const step of PLAN_STEPS) {
    // A step returns the context fields it adds, or nothing.
    ctx = { ...ctx, .../** @type {Record<string, any> | undefined} */ (step(ctx)) };
  }
  resolveAgentSkillReferences(ctx.skillReferences || [], ctx.knownSkillNames || new Set(), ctx.warnings);
  return finalizeMigrationPlan(ctx);
}
