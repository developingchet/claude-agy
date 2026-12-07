// Per-run budgets: --max-tokens, --max-cost and --min-quota. The plan is
// settled before the CLI starts (a cost budget needs a priced model, a quota
// minimum is checked against the cached quota); the meter then follows the
// usage the CLI reports and the turn stops the process tree once a limit is
// passed. Usage is reported after the tokens are spent, so a run can end
// above its limit by up to one step.

import { CliError, EXIT } from '../cli.mjs';
import { familyForModel, loadCostTable, ratesForFamily } from './pricing.mjs';
import { readQuotaCache } from './quota.mjs';
import { createBudgetMeter, hasBudget } from './usage.mjs';

export const BUDGET_STATUS = 'BUDGET_EXCEEDED';

/**
 * @typedef {import('./usage.mjs').BudgetLimits} BudgetLimits
 * @typedef {import('./usage.mjs').BudgetMeter} BudgetMeter
 * @typedef {{group: string | null, remaining_percent: number | null, source: 'cache' | 'unknown', age_seconds?: number, reason?: string}} QuotaCheck
 * @typedef {{model: string | null, family: string, usd_per_mtok: import('./usage.mjs').PriceRates, source: string}} PriceInfo
 * @typedef {{limits: BudgetLimits, meter: BudgetMeter, price: PriceInfo | null, quota: QuotaCheck | null}} BudgetPlan
 */

/**
 * @param {BudgetPlan} plan
 */
export function budgetReport(plan) {
  return {
    ...plan.meter.snapshot(),
    ...(plan.price ? { price: plan.price } : {}),
    ...(plan.quota ? { quota: plan.quota } : {}),
  };
}

/**
 * @param {BudgetPlan} plan
 * @param {string} message
 * @returns {never}
 */
function refuseForQuota(plan, message) {
  plan.meter.refuse();
  throw new CliError(message, EXIT.BUDGET_EXCEEDED, BUDGET_STATUS, { budget: budgetReport(plan) });
}

/**
 * @param {number} n
 */
function percent(n) {
  return Math.round(n * 1000) / 10;
}

/**
 * Checks --min-quota against the cached quota of the model's quota group.
 * Unknown quota is a warning, or a refusal under --require-quota.
 * @param {BudgetPlan} plan
 * @param {{family: import('./pricing.mjs').Family | null, model: string | null, maxAgeSeconds: number, requireQuota: boolean, env: NodeJS.ProcessEnv, warnings: string[]}} ctx
 */
function checkMinQuota(plan, { family, model, maxAgeSeconds, requireQuota, env, warnings }) {
  const minimum = /** @type {number} */ (plan.limits.min_quota_percent);
  const group = family?.quota_group ?? null;
  const cache = group ? readQuotaCache(env) : null;
  /** @type {string | null} */
  let reason = null;
  if (!family) {
    reason = model ? `model "${model}" is not in the cost table, so its quota group is unknown` : 'no model was selected, so the quota group is unknown';
  } else if (!cache) {
    reason = 'no quota has been cached yet';
  } else if (cache.ageSeconds > maxAgeSeconds) {
    reason = `the cached quota is ${Math.round(cache.ageSeconds / 60)} minutes old (limit ${Math.round(maxAgeSeconds / 60)})`;
  } else if (!cache.groups[/** @type {string} */ (group)]) {
    reason = `the cached quota has no figure for the ${group} group`;
  }
  if (reason !== null) {
    plan.quota = { group, remaining_percent: null, source: 'unknown', reason };
    if (requireQuota) {
      refuseForQuota(plan, `Quota is unknown (${reason}) and --require-quota refuses to start without it. Hint: Run /agy-quota (node <plugin-root>/scripts/agy.mjs quota) to refresh the cached quota.`);
    }
    warnings.push(`Quota is unknown (${reason}); --min-quota ${minimum}% was not checked. Hint: Run /agy-quota to refresh the cached quota, or pass --require-quota to refuse runs when quota is unknown.`);
    return;
  }
  const entry = /** @type {NonNullable<typeof cache>} */ (cache).groups[/** @type {string} */ (group)];
  const remaining = percent(entry.remaining);
  plan.quota = { group, remaining_percent: remaining, source: 'cache', age_seconds: /** @type {NonNullable<typeof cache>} */ (cache).ageSeconds };
  if (remaining < minimum) {
    refuseForQuota(plan, `The ${group} quota has ${remaining}% left, below the --min-quota minimum of ${minimum}%. The run was not started. Hint: Wait for the quota window to reset, pick a model from another quota group, or lower --min-quota.`);
  }
}

/**
 * Builds the budget plan of a run, or null when no budget is set. Throws a
 * usage error when a cost budget has no price to estimate from, and a
 * BUDGET_EXCEEDED error when the cached quota is below the minimum.
 * @param {{opts: Record<string, any>, providerId: string, env?: NodeJS.ProcessEnv, warnings: string[]}} input
 * @returns {BudgetPlan | null}
 */
export function resolveBudgetPlan({ opts, providerId, env = process.env, warnings }) {
  /** @type {BudgetLimits} */
  const limits = {
    tokens: Number.isFinite(opts.maxTokens) ? opts.maxTokens : null,
    cost_usd: Number.isFinite(opts.maxCost) ? opts.maxCost : null,
    min_quota_percent: Number.isFinite(opts.minQuota) ? opts.minQuota : null,
  };
  if (!hasBudget(limits)) return null;
  const model = typeof opts.model === 'string' && opts.model.trim() ? opts.model.trim() : null;
  const needsTable = limits.cost_usd !== null || limits.min_quota_percent !== null;
  const config = needsTable ? loadCostTable(env) : null;
  const family = config ? familyForModel(config, model, providerId) : null;
  /** @type {PriceInfo | null} */
  let price = null;
  /** @type {import('./usage.mjs').PriceRates | null} */
  let rates = null;
  if (limits.cost_usd !== null) {
    rates = ratesForFamily(family);
    if (!rates || !family) {
      const subject = model ? `model "${model}"` : 'the default model (no --model or default_model)';
      const why = family ? `its family "${family.id}" has no price_usd_per_mtok` : 'it matches no family';
      throw new CliError(
        `--max-cost needs a price to estimate from, and ${subject} has none: ${why} in the cost table (scripts/lib/orchestrate/models.json). The cost is not guessed. Hint: Pass --model with a priced family, add price_usd_per_mtok to the family, or use --max-tokens.`,
        EXIT.USAGE_ERROR,
        'USAGE_ERROR',
      );
    }
    price = { model, family: family.id, usd_per_mtok: rates, source: 'models.json' };
  }
  /** @type {BudgetPlan} */
  const plan = { limits, meter: createBudgetMeter({ limits, rates }), price, quota: null };
  if (limits.min_quota_percent !== null && config) {
    checkMinQuota(plan, {
      family,
      model,
      maxAgeSeconds: config.quota.budget_cache_seconds,
      requireQuota: Boolean(opts.requireQuota),
      env,
      warnings,
    });
  }
  return plan;
}

// A policy stop, a cancel or a refused Auto mode says more about the run than
// the budget does; every other outcome of a run that passed a limit is
// reported as BUDGET_EXCEEDED.
const OUTCOMES_KEPT_OVER_BUDGET = new Set(['CANCELED', 'AUTO_UNAVAILABLE', 'PERMISSION_DENIED']);

/**
 * @param {{status: string, exitCode: number, error: string | null, [key: string]: any}} outcome
 * @param {BudgetPlan | null} plan
 * @param {{budgetStopped?: boolean, conversationId?: string | null}} run
 */
export function applyBudgetOutcome(outcome, plan, run) {
  const which = plan?.meter.exceeded() ?? null;
  if (!plan || (which !== 'tokens' && which !== 'cost') || OUTCOMES_KEPT_OVER_BUDGET.has(outcome.status)) return outcome;
  const used = plan.meter.snapshot().used;
  const what = which === 'tokens'
    ? `Token budget exceeded: ${used.tokens} tokens (input + output + thinking) used against --max-tokens ${plan.limits.tokens}.`
    : `Cost budget exceeded: an estimated $${used.cost_usd} used against --max-cost $${plan.limits.cost_usd} (prices of the ${plan.price?.family} family in models.json).`;
  const how = run.budgetStopped
    ? ' The process tree was stopped. Usage is reported after each step, so the last step can overshoot the limit.'
    : ' The usage arrived only after the turn had finished, so the budget could not stop it.';
  const hint = run.conversationId
    ? ` Hint: Re-run with --resume ${run.conversationId} and a larger budget to continue.`
    : ' Hint: Re-run with a larger budget.';
  return { ...outcome, status: BUDGET_STATUS, exitCode: EXIT.BUDGET_EXCEEDED, error: `${what}${how}${hint}` };
}
