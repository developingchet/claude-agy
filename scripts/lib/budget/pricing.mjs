// Prices and quota groups for a model, from the families in the router's cost
// table (scripts/lib/orchestrate/models.json). A family may carry
// price_usd_per_mtok: {input, output, thinking?, cache_read?}. A missing
// thinking rate is the output rate (both Gemini and Claude bill thinking as
// output); a missing cache_read rate is the input rate, which can only
// overstate the cost. A model with no priced family has no estimate: cost
// budgets refuse it instead of guessing.

import { ROUTER_CONFIG_FILE, loadRouterConfig } from '../orchestrate/router.mjs';
import { getEnvCaseInsensitive, isTestIsolation } from '../util.mjs';

/**
 * @typedef {import('../orchestrate/router.mjs').Family} Family
 * @typedef {import('../orchestrate/router.mjs').RouterConfig} RouterConfig
 * @typedef {import('./usage.mjs').PriceRates} PriceRates
 */

/**
 * The cost table. Under test isolation AGY_TEST_MODELS_FILE points at another
 * copy, so tests can price models without editing the shipped table.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {RouterConfig}
 */
export function loadCostTable(env = process.env) {
  const override = isTestIsolation(env) ? getEnvCaseInsensitive(env, 'AGY_TEST_MODELS_FILE') : undefined;
  return loadRouterConfig(typeof override === 'string' && override.trim() ? override.trim() : ROUTER_CONFIG_FILE);
}

/**
 * @param {string} text
 */
function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The family a model name belongs to: its slug with one of the family's
 * efforts, or the family id itself. Only families of the given provider match.
 * @param {RouterConfig} config
 * @param {string | null} model
 * @param {string} provider
 * @returns {Family | null}
 */
export function familyForModel(config, model, provider) {
  if (typeof model !== 'string' || !model.trim()) return null;
  const name = model.trim().toLowerCase();
  for (const family of config.families) {
    if ((family.provider || config.default_provider) !== provider) continue;
    if (name === family.id.toLowerCase()) return family;
    const [before, after = ''] = family.slug.toLowerCase().split('{effort}');
    const efforts = family.efforts.map((e) => escapeRe(e)).join('|');
    const re = family.slug.includes('{effort}')
      ? new RegExp(`^${escapeRe(before)}(?:${efforts})${escapeRe(after)}$`)
      : new RegExp(`^${escapeRe(family.slug.toLowerCase())}$`);
    if (re.test(name)) return family;
  }
  return null;
}

/**
 * @param {Family | null} family
 * @returns {PriceRates | null}
 */
export function ratesForFamily(family) {
  const p = family?.price_usd_per_mtok;
  if (!p) return null;
  return {
    input: p.input,
    output: p.output,
    thinking: typeof p.thinking === 'number' ? p.thinking : p.output,
    cache_read: typeof p.cache_read === 'number' ? p.cache_read : p.input,
  };
}
