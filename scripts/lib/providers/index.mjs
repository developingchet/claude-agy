import agy from './agy.mjs';
import codex from './codex.mjs';
import copilot from './copilot.mjs';
import gemini from './gemini.mjs';
import opencode from './opencode.mjs';
import { EXIT, fail } from '../cli.mjs';
import { PROVIDER_IDS } from './forbidden-flags.mjs';

export { DEFAULT_PROVIDER, PROVIDER_IDS } from './forbidden-flags.mjs';

/** @type {Readonly<Record<string, import('./interface.mjs').ProviderAdapter>>} */
const REGISTRY = Object.freeze({ agy, codex, gemini, copilot, opencode });

for (const id of PROVIDER_IDS) {
  if (!REGISTRY[id]) throw new Error(`Provider "${id}" has no adapter`);
}

/**
 * @param {string} id
 * @returns {import('./interface.mjs').ProviderAdapter}
 */
export function getProvider(id) {
  const adapter = Object.prototype.hasOwnProperty.call(REGISTRY, id) ? REGISTRY[id] : undefined;
  if (!adapter) {
    return fail(`Unknown provider "${id}". Hint: Expected one of ${PROVIDER_IDS.join(', ')}.`, EXIT.USAGE_ERROR, 'USAGE_ERROR');
  }
  return adapter;
}

/** @returns {import('./interface.mjs').ProviderAdapter[]} */
export function listProviders() {
  return PROVIDER_IDS.map((id) => REGISTRY[id]).filter((a) => a !== undefined);
}
