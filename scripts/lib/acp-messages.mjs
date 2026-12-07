// Readers for the untyped JSON an `agy acp` session sends: the modes and
// configuration options a session advertises, the mode it reports, the text
// of a message chunk, and the sign-in details of an error.

import { AUTH_RE, AUTH_URL_RE } from './util.mjs';

/**
 * Mode configuration a `session/new` or `session/resume` response advertises.
 *
 * @typedef {object} AcpModeConfig
 * @property {boolean} hasConfigMode     The session offers a `mode` config option.
 * @property {string} modeConfigId       Id to send with `session/set_config_option`.
 * @property {boolean} hasLegacyModes    The session lists modes the `session/set_mode` way.
 * @property {string[]} advertisedModes  Every mode value either form names.
 */

/**
 * @param {unknown} options
 * @returns {string[]}
 */
function flattenConfigOptionValues(options) {
  if (!Array.isArray(options)) return [];
  /** @type {string[]} */
  const values = [];
  for (const item of options) {
    if (typeof item === 'string') {
      values.push(item);
    } else if (item && typeof item === 'object') {
      if (Array.isArray(item.options)) {
        values.push(...flattenConfigOptionValues(item.options));
      } else {
        const val = item.value ?? item.id ?? item.modeId ?? item.name;
        if (typeof val === 'string' && val.trim()) values.push(val.trim());
      }
    }
  }
  return values;
}

/**
 * @param {any} sessionRes session response (untyped JSON)
 * @returns {AcpModeConfig}
 */
export function extractModeConfig(sessionRes) {
  const configOptions = Array.isArray(sessionRes?.configOptions) ? sessionRes.configOptions : [];
  const modeOpt = configOptions.find(
    (/** @type {any} */ opt) => opt && typeof opt === 'object'
      && ((opt.id ?? opt.configId) === 'mode' || opt.category === 'mode'),
  );
  const configModeValues = modeOpt ? flattenConfigOptionValues(modeOpt.options) : [];

  const availableModesRaw = Array.isArray(sessionRes?.modes?.availableModes)
    ? sessionRes.modes.availableModes
    : (Array.isArray(sessionRes?.availableModes) ? sessionRes.availableModes : []);
  const legacyModeValues = flattenConfigOptionValues(availableModesRaw);

  /** @type {Set<string>} */
  const advertisedSet = new Set();
  for (const v of [...configModeValues, ...legacyModeValues]) {
    advertisedSet.add(v);
  }

  return {
    hasConfigMode: Boolean(modeOpt),
    modeConfigId: modeOpt ? (modeOpt.id ?? modeOpt.configId ?? 'mode') : 'mode',
    hasLegacyModes: Boolean(sessionRes?.modes) || legacyModeValues.length > 0,
    advertisedModes: [...advertisedSet],
  };
}

/**
 * @param {any} sessionRes session response (untyped JSON)
 * @param {string[]} targetIds lower-case option ids or categories to look for
 * @param {string} fallbackId
 * @returns {string}
 */
export function findConfigOptionId(sessionRes, targetIds, fallbackId) {
  const configOptions = Array.isArray(sessionRes?.configOptions) ? sessionRes.configOptions : [];
  for (const opt of configOptions) {
    if (!opt || typeof opt !== 'object') continue;
    const id = String(opt.id ?? opt.configId ?? '').trim();
    const cat = String(opt.category ?? '').trim().toLowerCase();
    if (targetIds.includes(id.toLowerCase()) || targetIds.includes(cat)) {
      return id || fallbackId;
    }
  }
  return fallbackId;
}

/**
 * @param {any} res response to a mode or config request (untyped JSON)
 * @param {string} [modeConfigId]
 * @returns {string | null}
 */
export function extractReportedMode(res, modeConfigId = 'mode') {
  if (!res || typeof res !== 'object') return null;
  if (Array.isArray(res.configOptions)) {
    const modeOpt = res.configOptions.find(
      (/** @type {any} */ opt) => opt && typeof opt === 'object'
        && ((opt.id ?? opt.configId) === modeConfigId || (opt.id ?? opt.configId) === 'mode' || opt.category === 'mode'),
    );
    if (modeOpt) {
      const optVal = modeOpt.currentValue ?? modeOpt.value ?? modeOpt.currentModeId ?? modeOpt.modeId;
      if (typeof optVal === 'string' && optVal.trim()) return optVal.trim();
    }
  }
  const direct = res.currentModeId ?? res.modeId ?? res.currentValue ?? res.mode ?? res.modes?.currentModeId;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  return null;
}

/**
 * @param {any} update `agent_message_chunk` update (untyped JSON)
 * @returns {string}
 */
export function extractChunkText(update) {
  if (!update || typeof update !== 'object') return '';
  if (typeof update.text === 'string') return update.text;
  const content = update.content;
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    if (content.type === 'text' || content.type === undefined) {
      return typeof content.text === 'string' ? content.text : '';
    }
    return '';
  }
  if (Array.isArray(content)) {
    return content
      .filter((c) => c && typeof c === 'object' && (c.type === 'text' || c.type === undefined) && typeof c.text === 'string')
      .map((c) => c.text)
      .join('');
  }
  return '';
}

/**
 * @param {any} errObj AGY or JSON-RPC error object (untyped JSON), or null
 * @param {string} stderrText
 * @returns {{ authRequired: boolean, authUrl: string | null }}
 */
export function extractAuthDetails(errObj, stderrText) {
  const parts = [];
  if (errObj) {
    if (typeof errObj.message === 'string') parts.push(errObj.message);
    if (errObj.data && typeof errObj.data === 'object') {
      if (typeof errObj.data.authUrl === 'string') return { authRequired: true, authUrl: errObj.data.authUrl };
      if (typeof errObj.data.loginUrl === 'string') return { authRequired: true, authUrl: errObj.data.loginUrl };
      if (typeof errObj.data.url === 'string' && AUTH_RE.test(JSON.stringify(errObj))) {
        return { authRequired: true, authUrl: errObj.data.url };
      }
      parts.push(JSON.stringify(errObj.data));
    }
  }
  if (stderrText) parts.push(stderrText);
  const combined = parts.join('\n');
  const isAuthCode = errObj?.code === -32000 && /auth/i.test(String(errObj?.message || ''));
  const authRequired = isAuthCode || AUTH_RE.test(combined);
  if (!authRequired) return { authRequired: false, authUrl: null };
  const urlMatch = AUTH_URL_RE.exec(combined);
  return { authRequired: true, authUrl: urlMatch ? urlMatch[0] : null };
}
