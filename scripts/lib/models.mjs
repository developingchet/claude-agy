import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFile } from './journal.mjs';

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const EFFORT_DISPLAY_MAP = Object.freeze({
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
});
const EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh|max)$/i;
const DISPLAY_EFFORT_RE = /\s*\((low|medium|high|xhigh|max)\)\s*$/i;
const FAMILY_ALIASES = new Set([
  'flash', 'pro', 'neon', 'carbon', 'argon', 'hydrogen',
  'orchestrator', 'opus', 'sonnet', 'gpt',
]);
const VENDOR_PREFIX_RE = /^(?:gemini|claude|openai|anthropic|google|agy)[-\s]+/i;
const DEFAULT_EFFORT_RANK = Object.freeze({
  high: 5,
  '': 4,
  medium: 3,
  xhigh: 2,
  max: 1,
  low: 0,
});

export function getCacheDir({ platform = process.platform, env = process.env, homeDir = os.homedir() } = {}) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const override = typeof env?.CLAUDE_AGY_CACHE_DIR === 'string' ? env.CLAUDE_AGY_CACHE_DIR.trim() : '';
  if (override) {
    return pathApi.isAbsolute(override) ? pathApi.normalize(override) : pathApi.resolve(override);
  }
  if (platform === 'win32') {
    const localAppData = typeof env?.LOCALAPPDATA === 'string' ? env.LOCALAPPDATA.trim() : '';
    const base = localAppData || pathApi.join(homeDir, 'AppData', 'Local');
    return pathApi.join(base, 'claude-agy');
  }
  const xdg = typeof env?.XDG_CACHE_HOME === 'string' ? env.XDG_CACHE_HOME.trim() : '';
  const base = xdg || pathApi.join(homeDir, '.cache');
  return pathApi.join(base, 'claude-agy');
}

export function computeModelsFingerprint({ agyBinPath = '', homeDir = os.homedir() } = {}) {
  let binStatStr = 'missing';
  if (agyBinPath) {
    try {
      const st = fs.statSync(agyBinPath);
      binStatStr = `${st.mtimeMs}:${st.size}`;
    } catch {
      binStatStr = 'unreadable';
    }
  }

  let settingsHash = 'missing';
  if (homeDir) {
    const settingsPath = path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');
    try {
      const raw = fs.readFileSync(settingsPath);
      settingsHash = crypto.createHash('sha256').update(raw).digest('hex');
    } catch {
      settingsHash = 'unreadable';
    }
  }

  const payload = JSON.stringify({
    agyBinPath: String(agyBinPath || ''),
    binStat: binStatStr,
    settingsHash,
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

export function loadModelsCache(cacheFile, fingerprint, ttlMs = 24 * 60 * 60 * 1000) {
  let raw;
  try {
    raw = fs.readFileSync(cacheFile, 'utf8');
  } catch {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (parsed.fingerprint !== fingerprint) return null;
  if (!Array.isArray(parsed.models) || parsed.models.length === 0) return null;
  const savedAt = typeof parsed.savedAt === 'number' ? parsed.savedAt : Date.parse(String(parsed.savedAt || ''));
  if (!Number.isFinite(savedAt)) return null;
  const ageMs = Date.now() - savedAt;
  if (ageMs < 0 && Math.abs(ageMs) > 60_000) return null;
  if (ageMs > ttlMs) return null;
  return parsed.models;
}

export function saveModelsCache(cacheFile, fingerprint, models) {
  const payload = {
    version: 1,
    fingerprint: String(fingerprint || ''),
    savedAt: Date.now(),
    models: Array.isArray(models) ? models : [],
  };
  atomicWriteFile(cacheFile, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
}

function normalizeModelEntry(entry) {
  if (typeof entry === 'string') {
    const s = entry.trim();
    return { id: s, name: s, entry };
  }
  if (!entry || typeof entry !== 'object') return null;
  const id = String(entry.id ?? entry.slug ?? entry.name ?? '').trim();
  const name = String(entry.name ?? entry.displayName ?? entry.slug ?? entry.id ?? '').trim();
  if (!id && !name) return null;
  return { id: id || name, name: name || id, entry };
}

function collapseWhitespace(str) {
  return String(str || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function extractEffortFromCandidate(item) {
  const idMatch = EFFORT_SUFFIX_RE.exec(item.id);
  if (idMatch) return idMatch[2].toLowerCase();
  const nameMatch = DISPLAY_EFFORT_RE.exec(item.name);
  if (nameMatch) return nameMatch[1].toLowerCase();
  return '';
}

// Preview snapshots end in a release date (`-05-06`, `-2025-05-06`), which
// would otherwise read as version 5.6 and outrank a newer model generation.
const DATE_SUFFIX_RE = /(^|[-_\s/])(?:\d{4}[-_])?(?:0[1-9]|1[0-2])[-_](?:0[1-9]|[12]\d|3[01])(?=$|[-_\s/()])/g;

function extractVersionTuple(text) {
  const str = String(text || '').replace(DATE_SUFFIX_RE, '$1');
  const re = /(?:^|[-_\s/])v?(\d{1,2})(?:[.-](\d{1,2}))?(?:[.-](\d{1,2}))?(?=$|[-_\s/()])/gi;
  let best = [0, 0, 0];
  let m;
  while ((m = re.exec(str)) !== null) {
    const tuple = [Number(m[1] || 0), Number(m[2] || 0), Number(m[3] || 0)];
    if (compareVersionTuples(tuple, best) > 0) best = tuple;
  }
  return best;
}

function compareVersionTuples(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/**
 * @param {Array<{ id: string, name: string, entry: unknown }>} candidates
 * @param {string | null} [requestedEffort]
 */
function rankCandidates(candidates, requestedEffort = null) {
  const scored = candidates.map((item, idx) => {
    const ver = extractVersionTuple(`${item.id} ${item.name}`);
    const eff = extractEffortFromCandidate(item);
    let effScore;
    if (requestedEffort) {
      effScore = eff === requestedEffort ? 100 : (DEFAULT_EFFORT_RANK[eff] ?? 0);
    } else {
      effScore = DEFAULT_EFFORT_RANK[eff] ?? 0;
    }
    return { item, ver, effScore, idx };
  });

  scored.sort((a, b) => {
    const vCmp = compareVersionTuples(b.ver, a.ver);
    if (vCmp !== 0) return vCmp;
    if (b.effScore !== a.effScore) return b.effScore - a.effScore;
    return a.idx - b.idx;
  });
  return scored[0]?.item ?? null;
}

/**
 * @param {string} requested
 * @returns {{ family: string, requestedEffort: string | null } | null}
 */
export function parseModelFamilyAlias(requested) {
  let core = requested.trim().toLowerCase();
  /** @type {string | null} */
  let requestedEffort = null;

  const parenEffort = DISPLAY_EFFORT_RE.exec(core);
  if (parenEffort) {
    requestedEffort = parenEffort[1].toLowerCase();
    core = core.slice(0, parenEffort.index).trim();
  } else {
    const dashEffort = /^(.+?)[-\s]+(low|medium|high|xhigh|max)$/i.exec(core);
    if (dashEffort) {
      requestedEffort = dashEffort[2].toLowerCase();
      core = dashEffort[1].trim();
    }
  }

  core = core.replace(VENDOR_PREFIX_RE, '').trim();
  if (FAMILY_ALIASES.has(core)) {
    return { family: core, requestedEffort };
  }
  return null;
}

/**
 * @param {unknown} requested
 * @param {unknown} models catalog entries: strings or objects with id, slug or name
 * @param {{ effort?: string | null }} [options]
 */
export function resolveModelAlias(requested, models, { effort = null } = {}) {
  const miss = { matched: false, id: null, name: null, entry: null, matchType: null };
  if (typeof requested !== 'string' || !requested.trim() || !Array.isArray(models) || models.length === 0) {
    return miss;
  }

  const normalized = models.map(normalizeModelEntry).filter((item) => item !== null);
  if (normalized.length === 0) return miss;

  const optEffort = typeof effort === 'string' && effort.trim() ? effort.trim().toLowerCase() : null;
  const reqTrim = requested.trim();
  const reqLower = reqTrim.toLowerCase();
  const reqCollapsed = collapseWhitespace(reqTrim);

  // 1. Exact id (case-insensitive)
  for (const item of normalized) {
    if (item.id.toLowerCase() === reqLower) {
      return { matched: true, id: item.id, name: item.name, entry: item.entry, matchType: 'exact_id' };
    }
  }

  // 2. Exact display name (case-insensitive, collapsed whitespace)
  for (const item of normalized) {
    if (collapseWhitespace(item.name) === reqCollapsed) {
      return { matched: true, id: item.id, name: item.name, entry: item.entry, matchType: 'exact_name' };
    }
  }

  // 3. Exact base slug without trailing -(low|medium|high|xhigh|max)
  const reqEffortMatch = EFFORT_SUFFIX_RE.exec(reqLower);
  if (reqEffortMatch) {
    const baseSlug = reqEffortMatch[1];
    for (const item of normalized) {
      if (item.id.toLowerCase() === baseSlug) {
        return { matched: true, id: item.id, name: item.name, entry: item.entry, matchType: 'base_slug' };
      }
    }
  } else {
    const baseMatches = normalized.filter((item) => {
      const m = EFFORT_SUFFIX_RE.exec(item.id.toLowerCase());
      return Boolean(m && m[1] === reqLower);
    });
    if (baseMatches.length > 0) {
      const best = rankCandidates(baseMatches, optEffort);
      if (best) {
        return { matched: true, id: best.id, name: best.name, entry: best.entry, matchType: 'base_slug' };
      }
    }
  }

  // 4. Dynamic family aliases — NEVER downgrade an explicitly versioned request
  if (/\d/.test(reqLower)) {
    return miss;
  }

  const familyReq = parseModelFamilyAlias(reqLower);
  if (!familyReq) return miss;

  const tokenRe = new RegExp(`(?:^|[^a-z0-9])${familyReq.family}(?:$|[^a-z0-9])`, 'i');
  const familyMatches = normalized.filter((item) => tokenRe.test(item.id) || tokenRe.test(item.name));
  if (familyMatches.length === 0) return miss;

  const best = rankCandidates(familyMatches, familyReq.requestedEffort ?? optEffort);
  if (!best) return miss;
  return { matched: true, id: best.id, name: best.name, entry: best.entry, matchType: 'family_alias' };
}

/**
 * @typedef {{ model: string | null, effort: string | null, conflict: false, note?: string }} ModelEffortAgreement
 * @typedef {{ model: string, effort: string | null | undefined, conflict: true, error: string }} ModelEffortConflict
 */

/**
 * Settles an effort encoded in the model name against --effort.
 *
 * @param {string | null | undefined} model
 * @param {string | null | undefined} effort
 * @returns {ModelEffortAgreement | ModelEffortConflict}
 */
export function reconcileModelAndEffort(model, effort) {
  if (!model || typeof model !== 'string') {
    return { model: model ?? null, effort: effort ?? null, conflict: false };
  }
  const trimmedModel = model.trim();
  const effLower = typeof effort === 'string' && effort.trim() ? effort.trim().toLowerCase() : null;

  // Case A: Display name ending with (Low|Medium|High|XHigh|Max)
  const displayMatch = DISPLAY_EFFORT_RE.exec(trimmedModel);
  if (displayMatch) {
    if (!effLower) {
      return { model: trimmedModel, effort: null, conflict: false };
    }
    const targetDisplay = EFFORT_DISPLAY_MAP[effLower];
    if (!targetDisplay) {
      return {
        model: trimmedModel,
        effort,
        conflict: true,
        error: `Unsupported effort level "${effort}"`,
      };
    }
    const baseName = trimmedModel.slice(0, displayMatch.index).trimEnd();
    const rewritten = `${baseName} (${targetDisplay})`;
    const prevDisplay = displayMatch[1];
    const note = prevDisplay.toLowerCase() === effLower
      ? `Omitted redundant --effort "${effLower}" already specified in model "${trimmedModel}"`
      : `Rewrote model effort suffix from "(${prevDisplay})" to "(${targetDisplay})" and omitted --effort`;
    return { model: rewritten, effort: null, conflict: false, note };
  }

  // Case B: Slug ending with -(low|medium|high|xhigh|max) (no whitespace)
  if (!/\s/.test(trimmedModel)) {
    const slugMatch = EFFORT_SUFFIX_RE.exec(trimmedModel);
    if (slugMatch) {
      const slugEffort = slugMatch[2].toLowerCase();
      if (!effLower) {
        return { model: trimmedModel, effort: null, conflict: false };
      }
      if (slugEffort !== effLower) {
        return {
          model: trimmedModel,
          effort,
          conflict: true,
          error: `Conflicting effort: model "${trimmedModel}" encodes "${slugEffort}" but --effort is "${effLower}"`,
        };
      }
      return {
        model: trimmedModel,
        effort: null,
        conflict: false,
        note: `Omitted redundant --effort "${effLower}" already encoded in model "${trimmedModel}"`,
      };
    }
  }

  return { model: trimmedModel, effort: effLower, conflict: false };
}

export function extractAvailableModels(text) {
  const cleaned = String(text || '').replace(ANSI_ESCAPE_RE, '');
  const headerMatch = /Available\s+models\s*:/i.exec(cleaned);
  if (!headerMatch) return [];

  let tail = cleaned.slice(headerMatch.index + headerMatch[0].length);
  // Stop at double newline or a JSON/diagnostic header block if present
  const stopIdx = tail.search(/\r?\n\s*\r?\n|\r?\n(?:Usage|Error|AGY_ERROR|Note|Hint|Try)\b/i);
  if (stopIdx !== -1) {
    tail = tail.slice(0, stopIdx);
  }

  const seen = new Set();
  const out = [];
  for (const part of tail.split(/[,;\r\n]+/)) {
    let tok = part.trim();
    tok = tok.replace(/^[-*•\u2022]+\s*/, '');
    tok = tok.replace(/^["'`[\](){}]+|["'`[\](){}.,]+$/g, '').trim();
    if (!tok) continue;
    if (/^(?:or|and)$/i.test(tok)) continue;
    const key = tok.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tok);
  }
  return out;
}
