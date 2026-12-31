// Prices and quota groups for a model, from the families in the router's cost
// table (scripts/lib/orchestrate/models.json). A family may carry
// price_usd_per_mtok: {input, output, thinking?, cache_read?}. A missing
// thinking rate is the output rate (both Gemini and Claude bill thinking as
// output); a missing cache_read rate is the input rate, which can only
// overstate the cost. A model with no priced family has no estimate: cost
// budgets refuse it instead of guessing.
//
// Every price names where it comes from in price_source: the vendor's model
// name and API model id, the price tier, the vendor's pricing page and the
// date it was read. The rates are API list prices. A run signed in to AGY
// draws on a subscription or quota, so the estimate is a yardstick for a
// budget, not the amount the account is charged.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { fail } from '../cli.mjs';
import { ROUTER_CONFIG_FILE, assignCostTiers, loadRouterConfig, validateFamily } from '../orchestrate/router.mjs';
import { getEnvCaseInsensitive, isTestIsolation, readJsonSafe } from '../util.mjs';

/**
 * @typedef {import('../orchestrate/router.mjs').Family} Family
 * @typedef {import('../orchestrate/router.mjs').RouterConfig} RouterConfig
 * @typedef {import('./usage.mjs').PriceRates} PriceRates
 * @typedef {{model: string, api_model: string, tier: string, url: string, checked: string}} PriceSource
 * @typedef {{
 *   model: string | null,
 *   family: string,
 *   usd_per_mtok: PriceRates,
 *   source: string,
 *   basis: 'api_list_price',
 *   api_model: string,
 *   price_url: string,
 *   price_checked: string,
 *   note: string,
 * }} PriceInfo
 */

export const PRICE_BASIS_NOTE = 'Estimate at the vendor\'s API list prices. An AGY sign-in bills by subscription or quota, so this is not the amount charged.';

const SOURCE_TEXT_KEYS = /** @type {const} */ (['model', 'api_model', 'tier']);
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * @param {string} text
 */
function isIsoDate(text) {
  const m = ISO_DATE_RE.exec(text);
  if (!m) return false;
  const date = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return date.getUTCFullYear() === Number(m[1]) && date.getUTCMonth() === Number(m[2]) - 1 && date.getUTCDate() === Number(m[3]);
}

/**
 * @param {unknown} text
 */
function isHttpsUrl(text) {
  if (typeof text !== 'string') return false;
  try {
    const url = new URL(text);
    return url.protocol === 'https:' && url.hostname.includes('.') && !url.username && !url.password;
  } catch {
    return false;
  }
}

/**
 * Why a priced family's price_source is unusable, or null when it is sound.
 * Unpriced families need no source.
 * @param {Family} family
 * @returns {string | null}
 */
export function priceSourceProblem(family) {
  if (family.price_usd_per_mtok === undefined) return null;
  const source = /** @type {Record<string, unknown> | undefined} */ (/** @type {any} */ (family).price_source);
  if (!source || typeof source !== 'object' || Array.isArray(source)) return 'a price needs a price_source object';
  for (const key of SOURCE_TEXT_KEYS) {
    if (typeof source[key] !== 'string' || !String(source[key]).trim()) return `price_source.${key} must be a non-empty string`;
  }
  if (!isHttpsUrl(source.url)) return 'price_source.url must be an https URL of the vendor\'s pricing page';
  if (typeof source.checked !== 'string' || !isIsoDate(source.checked)) return 'price_source.checked must be the date the price was read, as YYYY-MM-DD';
  return null;
}

/**
 * Resolve optional user pricing override JSON path, or null when none applies.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function resolveUserPricingFile(env = process.env) {
  const explicit = getEnvCaseInsensitive(env, 'AGY_MODELS_PRICING_FILE');
  if (typeof explicit === 'string' && explicit.trim()) return path.resolve(explicit.trim());
  const homeOverride = getEnvCaseInsensitive(env, 'CLAUDE_AGY_HOME');
  if (typeof homeOverride === 'string' && homeOverride.trim() && !isTestIsolation(env)) {
    return path.join(path.resolve(homeOverride.trim()), 'models-pricing.json');
  }
  if (!isTestIsolation(env)) {
    return path.join(os.homedir(), '.claude', 'agy-models.json');
  }
  return null;
}

/**
 * The cost table. Under test isolation AGY_TEST_MODELS_FILE points at another
 * copy, so tests can price models without editing the shipped table. Optional
 * user overrides merge by family id and fail closed on invalid JSON or missing
 * `price_source`.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {RouterConfig}
 */
export function loadCostTable(env = process.env) {
  const override = isTestIsolation(env) ? getEnvCaseInsensitive(env, 'AGY_TEST_MODELS_FILE') : undefined;
  const config = loadRouterConfig(typeof override === 'string' && override.trim() ? override.trim() : ROUTER_CONFIG_FILE);
  const userFile = resolveUserPricingFile(env);
  if (userFile && fs.existsSync(userFile)) {
    const res = readJsonSafe(userFile, { requireObject: true });
    if (!res.ok || !res.exists || res.empty) {
      fail(`Cannot read user pricing override ${userFile}: ${res.message || 'missing or empty'}`);
    }
    const extraFamilies = /** @type {any} */ (res.data)?.families;
    if (!Array.isArray(extraFamilies) || extraFamilies.length === 0) {
      fail(`User pricing override ${userFile} needs a non-empty "families" array`);
    }
    const mergedById = new Map(config.families.map((f) => [f.id, { ...f }]));
    for (const raw of extraFamilies) {
      validateFamily(raw);
      const problem = priceSourceProblem(raw);
      if (problem) fail(`User pricing override family ${raw.id}: ${problem}`);
      mergedById.set(raw.id, { ...raw });
    }
    const mergedFamilies = [...mergedById.values()];
    assignCostTiers(mergedFamilies);
    config.families = mergedFamilies;
  }
  for (const family of config.families) {
    const problem = priceSourceProblem(family);
    if (problem) fail(`Router family ${family.id}: ${problem}`);
  }
  return config;
}

/**
 * @param {string} text
 */
function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The family a model name belongs to: its slug with one of the family's
 * efforts, or the family id itself.
 * @param {RouterConfig} config
 * @param {string | null} model
 * @returns {Family | null}
 */
export function familyForModel(config, model) {
  if (typeof model !== 'string' || !model.trim()) return null;
  const name = model.trim().toLowerCase();
  for (const family of config.families) {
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

/**
 * The price a run's envelope reports: the rates, where they come from and a
 * note that they are list prices, not the bill.
 * @param {Family} family  a priced family from loadCostTable
 * @param {string | null} model
 * @param {PriceRates} rates
 * @returns {PriceInfo}
 */
export function priceInfoForFamily(family, model, rates) {
  const source = /** @type {PriceSource} */ (/** @type {any} */ (family).price_source);
  return {
    model,
    family: family.id,
    usd_per_mtok: rates,
    source: 'models.json',
    basis: 'api_list_price',
    api_model: source.api_model,
    price_url: source.url,
    price_checked: source.checked,
    note: PRICE_BASIS_NOTE,
  };
}
