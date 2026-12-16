// Per-run budgets: --max-tokens, --max-cost and --min-quota. The plan is
// settled before the CLI starts (a cost budget needs a priced model, a quota
// minimum is checked against the cached quota and refuses the run when that
// quota is unknown); the meter then follows the
// usage the CLI reports and the turn stops the process tree once a limit is
// passed. Usage is reported after the tokens are spent, so a run can end
// above its limit by up to one step.

import { CliError, EXIT } from '../cli.mjs';
import { familyForModel, loadCostTable, priceInfoForFamily, ratesForFamily } from './pricing.mjs';
import { readQuotaCache } from './quota.mjs';
import { createBudgetMeter, hasBudget } from './usage.mjs';

export const BUDGET_STATUS = 'BUDGET_EXCEEDED';

/**
 * @typedef {import('./usage.mjs').BudgetLimits} BudgetLimits
 * @typedef {import('./usage.mjs').BudgetMeter} BudgetMeter
 * @typedef {{group: string | null, remaining_percent: number | null, source: 'cache' | 'unknown', age_seconds?: number, reason?: string, groups_checked?: string[]}} QuotaCheck
 * @typedef {import('./pricing.mjs').PriceInfo} PriceInfo
 * @typedef {{limits: BudgetLimits, meter: BudgetMeter, price: PriceInfo | null, quota: QuotaCheck | null}} BudgetPlan
 */

/**
 * @param {BudgetPlan} plan
 * @param {boolean} dispatched Whether a prompt was sent to the provider.
 */
export function budgetReport(plan, dispatched = true) {
  const snapshot = plan.meter.snapshot();
  const unknown = dispatched && !plan.meter.observed();
  const partial = dispatched && snapshot.live && !plan.meter.finalObserved();
  const costUnknown = plan.limits.cost_usd !== null && (unknown || partial || snapshot.used.cost_usd === null);
  return {
    ...snapshot,
    used: unknown
      ? { tokens: null, input_tokens: null, output_tokens: null, thinking_tokens: null, cache_read_tokens: null, cost_usd: null }
      : snapshot.used,
    measurement: !dispatched ? 'not_started' : unknown ? 'unknown' : snapshot.live ? 'live' : 'final',
    ...(unknown || partial ? { usage_incomplete: true } : {}),
    ...(costUnknown ? { cost_incomplete: true } : {}),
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
  throw new CliError(message, EXIT.BUDGET_EXCEEDED, BUDGET_STATUS, { budget: budgetReport(plan, false) });
}

/**
 * @param {number} n
 */
function percent(n) {
  return Math.round(n * 1000) / 10;
}

/**
 * The quota groups a run may draw on: the group of the model's family, or,
 * when no model is selected, every group in the cost table, since the CLI's
 * default model is not known before the turn starts.
 * @param {import('./pricing.mjs').RouterConfig} config
 * @param {import('./pricing.mjs').Family | null} family
 * @param {string | null} model
 * @returns {{groups: string[], reason: string | null}}
 */
function quotaGroupsForRun(config, family, model) {
  if (model) {
    return family?.quota_group
      ? { groups: [family.quota_group], reason: null }
      : { groups: [], reason: `model "${model}" is not in the cost table, so its quota group is unknown` };
  }
  const groups = [...new Set(config.families
    .filter((f) => typeof f.quota_group === 'string' && f.quota_group)
    .map((f) => f.quota_group))];
  return groups.length > 0
    ? { groups, reason: null }
    : { groups, reason: 'no model was selected and the cost table has no quota group' };
}

/**
 * Checks --min-quota against the cached quota of every group the run may
 * draw on. Unknown quota refuses the run: the minimum was configured or
 * passed to protect that quota, and an unchecked run could spend it.
 * @param {BudgetPlan} plan
 * @param {{config: import('./pricing.mjs').RouterConfig, family: import('./pricing.mjs').Family | null, model: string | null, maxAgeSeconds: number, env: NodeJS.ProcessEnv}} ctx
 */
function checkMinQuota(plan, { config, family, model, maxAgeSeconds, env }) {
  const minimum = /** @type {number} */ (plan.limits.min_quota_percent);
  const { groups, reason: groupReason } = quotaGroupsForRun(config, family, model);
  const cache = groups.length > 0 ? readQuotaCache(env) : null;
  /** @type {string | null} */
  let reason = groupReason;
  if (reason === null && !cache) {
    reason = 'no quota has been cached yet';
  } else if (reason === null && cache && cache.ageSeconds > maxAgeSeconds) {
    reason = `the cached quota is ${Math.round(cache.ageSeconds / 60)} minutes old (limit ${Math.round(maxAgeSeconds / 60)})`;
  } else if (reason === null && cache) {
    const missing = groups.filter((g) => !cache.groups[g]);
    if (missing.length > 0) reason = `the cached quota has no figure for the ${missing.join(' and ')} group${missing.length > 1 ? 's' : ''}`;
  }
  const checked = groups.length > 1 ? { groups_checked: groups } : {};
  if (reason !== null || !cache) {
    plan.quota = { group: groups.length === 1 ? groups[0] : null, remaining_percent: null, source: 'unknown', reason: reason ?? 'unknown', ...checked };
    refuseForQuota(plan, `Quota is unknown (${reason}), so the ${minimum}% quota minimum cannot be checked and the run was not started. Hint: Refresh the cached quota with /agy-quota (node <plugin-root>/scripts/agy.mjs quota)${model ? '' : ', pass --model with a model of a known quota group'}, or lower the minimum: clear min_quota in user settings or CLAUDE_PLUGIN_OPTION_MIN_QUOTA, or drop --min-quota.`);
  }
  // The group with the least quota left decides.
  const lowest = groups
    .map((g) => ({ group: g, remaining: percent(cache.groups[g].remaining) }))
    .reduce((a, b) => (b.remaining < a.remaining ? b : a));
  plan.quota = { group: lowest.group, remaining_percent: lowest.remaining, source: 'cache', age_seconds: cache.ageSeconds, ...checked };
  if (lowest.remaining < minimum) {
    const scope = groups.length > 1 ? ` No model was selected, so every quota group in the cost table was checked.` : '';
    refuseForQuota(plan, `The ${lowest.group} quota has ${lowest.remaining}% left, below the --min-quota minimum of ${minimum}%. The run was not started.${scope} Hint: Wait for the quota window to reset, pick a model from another quota group, or lower --min-quota.`);
  }
}

/**
 * Builds the budget plan of a run, or null when no budget is set. Throws a
 * usage error when a cost budget has no price to estimate from, and a
 * BUDGET_EXCEEDED error when the cached quota is below the minimum.
 * @param {{opts: Record<string, any>, env?: NodeJS.ProcessEnv, warnings: string[]}} input
 * @returns {BudgetPlan | null}
 */
export function resolveBudgetPlan({ opts, env = process.env, warnings }) {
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
  const family = config ? familyForModel(config, model) : null;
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
        `--max-cost needs a price to estimate from, and ${subject} has none: ${why} in the cost table (scripts/lib/orchestrate/models.json). The cost is not guessed. Hint: Pass --model with a priced family, add price_usd_per_mtok with its price_source to the family, or use --max-tokens.`,
        EXIT.USAGE_ERROR,
        'USAGE_ERROR',
      );
    }
    price = priceInfoForFamily(family, model, rates);
  }
  /** @type {BudgetPlan} */
  const plan = { limits, meter: createBudgetMeter({ limits, rates }), price, quota: null };
  if (limits.min_quota_percent !== null && config) {
    checkMinQuota(plan, {
      config,
      family,
      model,
      maxAgeSeconds: config.quota.budget_cache_seconds,
      env,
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
    : `Cost budget exceeded: an estimated $${used.cost_usd} used against --max-cost $${plan.limits.cost_usd} (API list prices of the ${plan.price?.family} family in models.json, not the amount charged).`;
  const how = run.budgetStopped
    ? ' The process tree was stopped. Usage is reported after each step, so the last step can overshoot the limit.'
    : ' The usage arrived only after the turn had finished, so the budget could not stop it.';
  const hint = run.conversationId
    ? ` Hint: Re-run with --resume ${run.conversationId} and a larger budget to continue.`
    : ' Hint: Re-run with a larger budget.';
  return { ...outcome, status: BUDGET_STATUS, exitCode: EXIT.BUDGET_EXCEEDED, error: `${what}${how}${hint}` };
}
