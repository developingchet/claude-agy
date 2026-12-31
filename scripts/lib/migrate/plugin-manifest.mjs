/**
 * Builds branded AGY plugin manifests (`plugin.json`) and optionally stages
 * the shared plugin icon at `assets/logo.png` so migrated plugins render with
 * a readable title, description, version, and icon in Antigravity.
 */

import fs from 'node:fs';
import path from 'node:path';

import { PLUGIN_ICON_SOURCE_PATH } from './constants.mjs';
import { isRegularFile, isSameCopy, sha256Hex } from './fs-utils.mjs';

/**
 * @typedef {object} AgyPluginManifestOptions
 * @property {string} pluginDir
 * @property {string} name
 * @property {string} displayName
 * @property {string} description
 * @property {string} [version]
 * @property {string} category
 * @property {string} detail
 * @property {boolean} [includeLogo]
 */

/**
 * Return the first non-empty trimmed string value, or `fallback`.
 * @param {unknown} value
 * @param {string} fallback
 * @returns {string}
 */
export function nonEmptyManifestString(value, fallback) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
}

/**
 * Stage `plugin.json` (and optionally `assets/logo.png`) for a migrated AGY
 * plugin directory.
 *
 * @param {Record<string, any>} ctx
 * @param {AgyPluginManifestOptions} opts
 * @returns {{ manifestStatus: string, logoChanged: boolean }}
 */
export function stageAgyPluginManifest(ctx, opts) {
  const {
    pluginDir,
    name,
    displayName,
    description,
    version = '1.0.0',
    category,
    detail,
    includeLogo = false,
  } = opts;
  const { copiedPluginFiles, stageTextFile, unchangedFiles, unchangedItems } = ctx;

  let hasLogo = false;
  let logoChanged = false;

  if (includeLogo && isRegularFile(PLUGIN_ICON_SOURCE_PATH)) {
    const buf = fs.readFileSync(PLUGIN_ICON_SOURCE_PATH);
    const hash = sha256Hex(buf);
    const logoTarget = path.join(pluginDir, 'assets', 'logo.png');
    hasLogo = true;
    if (isSameCopy(logoTarget, PLUGIN_ICON_SOURCE_PATH, hash)) {
      unchangedItems.push({
        category,
        target: logoTarget,
        plugin_dir: pluginDir,
        detail: `${detail} logo (already up to date)`,
      });
      unchangedFiles.push({
        target: logoTarget,
        category,
        plugin_dir: pluginDir,
        sha256: hash,
      });
    } else {
      copiedPluginFiles.push({
        source: PLUGIN_ICON_SOURCE_PATH,
        target: logoTarget,
        plugin_dir: pluginDir,
        sha256: hash,
        category,
        detail: `Copy plugin icon to ${path.join(path.basename(pluginDir), 'assets', 'logo.png')}`,
      });
      logoChanged = true;
    }
  }

  /** @type {Record<string, string>} */
  const manifest = {
    name,
    displayName,
    description,
    version,
  };
  if (hasLogo) manifest.logo = 'assets/logo.png';

  const manifestStatus = stageTextFile(
    path.join(pluginDir, 'plugin.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    category,
    detail,
  );
  return { manifestStatus, logoChanged };
}
