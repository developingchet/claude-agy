/**
 * The migration flags an apply records in the manifest, so `--sync` can plan
 * against the same asset selection later.
 *
 * Only the flags that choose which assets migrate and how are recorded. Path
 * overrides (--home, --gemini-config, --gemini-settings) locate the manifest
 * itself and always come from the command line.
 */

import { VALID_AGENTS_MODES, VALID_APPLY_PERMISSIONS } from './constants.mjs';
import { isBroadDirectory } from './destination-guard.mjs';
import { deepEqual } from './fs-utils.mjs';
import { validateCliPath } from './path-guard.mjs';

/** Command-line flags that select or shape the migrated assets. */
export const SCOPE_FLAGS = Object.freeze([
  '--include-repos',
  '--include-agents',
  '--agents-mode',
  '--include-user-memory',
  '--apply-permissions',
  '--use-native-import',
  '--experimental-json-registry',
  '--link-mode',
  '--project',
  '--register-project',
  '--exclude',
  '--only',
]);

/**
 * @typedef {object} RecordedMigrationOptions
 * @property {boolean} include_repos
 * @property {boolean} include_agents
 * @property {string} agents_mode
 * @property {boolean} agents_mode_explicit
 * @property {boolean} include_user_memory
 * @property {string} apply_permissions
 * @property {boolean} use_native_import
 * @property {boolean} experimental_json_registry
 * @property {string[]} projects
 * @property {string[]} excludes
 * @property {string[] | null} only
 */

/**
 * Serializable copy of the scope flags in parsed CLI options.
 * @param {Record<string, any>} options
 * @returns {RecordedMigrationOptions}
 */
export function pickMigrationOptions(options) {
  return {
    include_repos: options.includeRepos === true,
    include_agents: options.includeAgents === true,
    agents_mode: VALID_AGENTS_MODES.includes(options.agentsMode) ? options.agentsMode : 'convert',
    agents_mode_explicit: options.agentsModeExplicit === true,
    include_user_memory: options.includeUserMemory === true,
    apply_permissions: VALID_APPLY_PERMISSIONS.includes(options.applyPermissions) ? options.applyPermissions : 'off',
    use_native_import: options.useNativeImport === true,
    experimental_json_registry: options.experimentalJsonRegistry === true,
    projects: Array.isArray(options.projects) ? options.projects.map(String) : [],
    excludes: Array.isArray(options.excludes) ? options.excludes.map(String) : [],
    only: options.only instanceof Set && options.only.size > 0 ? [...options.only].sort() : null,
  };
}

/**
 * Record the flags of an apply. A manifest that has already recorded a
 * different set is marked mixed: its files may come from more than one asset
 * selection, so a file missing from one plan is not proof its source is gone.
 * @param {Record<string, any>} manifest
 * @param {RecordedMigrationOptions} recorded
 */
export function recordMigrationOptions(manifest, recorded) {
  const previous = manifest.migration_options;
  if (previous && !deepEqual(previous, recorded)) {
    const previousProjects = Array.isArray(previous.projects) ? previous.projects : [];
    const recordedProjects = Array.isArray(recorded.projects) ? recorded.projects : [];
    const { projects: _previousProjects, apply_permissions: _previousPerms, ...previousScope } = previous;
    const { projects: _recordedProjects, apply_permissions: _recordedPerms, ...recordedScope } = recorded;
    const expandedProjectsOnly = deepEqual(previousScope, recordedScope)
      && previousProjects.every((project) => recordedProjects.includes(project));
    if (!expandedProjectsOnly) {
      manifest.migration_options_mixed = true;
    }
  }
  manifest.migration_options = recorded;
}

function requireBoolean(record, key) {
  if (typeof record[key] !== 'boolean') {
    throw new Error(`Recorded migration flag "${key}" must be true or false`);
  }
  return record[key];
}

function requireStringArray(record, key) {
  const value = record[key];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`Recorded migration flag "${key}" must be a list of strings`);
  }
  return value;
}

/**
 * Turn a recorded flag set back into parsed CLI option fields. Recorded paths
 * pass the same UNC, device and DOS-name checks as command-line paths and may
 * not name the filesystem root, the home directory or an ancestor of it; the
 * --only groups are parsed by the CLI's own parser.
 * @param {unknown} raw
 * @param {(value: string) => Set<string>} parseOnly
 * @param {string} homeDir
 * @returns {Record<string, any>}
 */
export function restoreMigrationOptions(raw, parseOnly, homeDir) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Recorded migration flags are not an object');
  }
  const record = /** @type {Record<string, any>} */ (raw);
  if (!VALID_AGENTS_MODES.includes(record.agents_mode)) {
    throw new Error(`Recorded --agents-mode "${record.agents_mode}" is not valid`);
  }
  if (!VALID_APPLY_PERMISSIONS.includes(record.apply_permissions)) {
    throw new Error(`Recorded --apply-permissions "${record.apply_permissions}" is not valid`);
  }
  /** @type {Set<string> | null} */
  let only = null;
  if (record.only !== null && record.only !== undefined) {
    only = parseOnly(requireStringArray(record, 'only').join(','));
  }
  return {
    includeRepos: requireBoolean(record, 'include_repos'),
    includeAgents: requireBoolean(record, 'include_agents'),
    agentsMode: record.agents_mode,
    agentsModeExplicit: requireBoolean(record, 'agents_mode_explicit'),
    includeUserMemory: requireBoolean(record, 'include_user_memory'),
    applyPermissions: record.apply_permissions,
    useNativeImport: requireBoolean(record, 'use_native_import'),
    experimentalJsonRegistry: requireBoolean(record, 'experimental_json_registry'),
    projects: requireStringArray(record, 'projects').map((p) => {
      const resolved = validateCliPath(p, 'recorded --project');
      if (isBroadDirectory(resolved, homeDir)) {
        throw new Error(`Recorded --project ${resolved} is the filesystem root, the home directory or an ancestor of it`);
      }
      return resolved;
    }),
    excludes: requireStringArray(record, 'excludes'),
    only,
  };
}
