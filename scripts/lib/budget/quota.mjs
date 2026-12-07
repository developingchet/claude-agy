// The remaining-quota cache shared by `route`, `quota` and `run --min-quota`.
// `agy quota` reports usage windows per model group (Gemini, and Claude/GPT);
// the cache keeps the smallest remaining fraction of each group with the
// time it was read, so later commands can check quota without probing again.

import path from 'node:path';
import { resolveCacheDirForIo } from '../host-env.mjs';
import { atomicWriteFile } from '../journal.mjs';
import { readJsonSafe } from '../util.mjs';

export const QUOTA_CACHE_NAME = 'router-quota.json';

/**
 * @typedef {Record<string, {name: string, remaining: number}>} QuotaGroups
 */

/**
 * Map a usage group name from `agy quota` to a quota_group key.
 * @param {string} name
 * @returns {string|null}
 */
function quotaGroupKey(name) {
  if (/gemini/i.test(name)) return 'gemini';
  if (/claude|gpt/i.test(name)) return 'claude';
  return null;
}

/**
 * Remaining quota per group from a `quota` envelope: the smallest remaining
 * fraction across the group's windows.
 * @param {any} envelope
 * @returns {QuotaGroups}
 */
export function parseQuotaGroups(envelope) {
  /** @type {QuotaGroups} */
  const out = {};
  const groups = envelope?.usage?.parsed?.command?.data?.groups;
  if (!Array.isArray(groups)) return out;
  for (const g of groups) {
    const key = typeof g?.name === 'string' ? quotaGroupKey(g.name) : null;
    if (!key || !Array.isArray(g.buckets)) continue;
    const fractions = g.buckets.map((/** @type {any} */ b) => b?.remaining_fraction).filter((/** @type {any} */ v) => typeof v === 'number');
    if (fractions.length === 0) continue;
    const remaining = Math.min(...fractions);
    if (!out[key] || remaining < out[key].remaining) out[key] = { name: g.name, remaining };
  }
  return out;
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function quotaCacheFile(env = process.env) {
  try {
    const dir = resolveCacheDirForIo(env);
    return dir ? path.join(dir, QUOTA_CACHE_NAME) : null;
  } catch {
    return null;
  }
}

/**
 * The cached groups and their age, or null when there is no readable cache.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {number} [now]
 * @returns {{groups: QuotaGroups, fetchedAt: number, ageSeconds: number} | null}
 */
export function readQuotaCache(env = process.env, now = Date.now()) {
  const file = quotaCacheFile(env);
  if (!file) return null;
  const res = readJsonSafe(file, { requireObject: true });
  const data = res.ok && res.exists && !res.empty ? res.data : null;
  if (!data || typeof data.fetched_at !== 'number' || !data.groups || typeof data.groups !== 'object') return null;
  /** @type {QuotaGroups} */
  const groups = {};
  for (const [key, g] of Object.entries(data.groups)) {
    if (g && typeof g === 'object' && typeof g.remaining === 'number' && Number.isFinite(g.remaining)) {
      groups[key] = { name: typeof g.name === 'string' ? g.name : key, remaining: g.remaining };
    }
  }
  return { groups, fetchedAt: data.fetched_at, ageSeconds: Math.max(0, Math.round((now - data.fetched_at) / 1000)) };
}

/**
 * Store freshly read groups; an empty result leaves the cache unchanged.
 * @param {QuotaGroups} groups
 * @param {NodeJS.ProcessEnv} [env]
 */
export function writeQuotaCache(groups, env = process.env) {
  const file = quotaCacheFile(env);
  if (!file || Object.keys(groups).length === 0) return;
  try { atomicWriteFile(file, `${JSON.stringify({ fetched_at: Date.now(), groups })}\n`); } catch {}
}
