/**
 * Plans installed Claude Code plugins as claude-<slug> AGY plugins, or as native
 * imports with --use-native-import.
 */

import fs from 'node:fs';
import path from 'node:path';

import { convertCommandMarkdownToSkill, convertCustomAgentMarkdown } from './asset-convert.mjs';
import { AGY_PLUGIN_ROOT_TOKEN } from './constants.mjs';
import { unsafeDestinationReason } from './destination-guard.mjs';
import {
  allocateUniqueSlug,
  findClaudeOnlyFrontmatterKeys,
  parseFrontmatter,
} from './frontmatter.mjs';
import {
  isDirectory,
  isRegularFile,
  isSameCopy,
  normalizePathForCompare,
  pathExists,
  readJsonSafe,
  readUtf8Safe,
  safeRealpath,
  safeSlug,
  sha256Hex,
  toPosixPath,
} from './fs-utils.mjs';
import {
  convertHooksObject,
  createHookBridge,
  findPreExistingActiveHookFiles,
  stageHookBridgeFiles,
} from './hooks.mjs';
import { transformMcpServer } from './mcp-transform.mjs';
import { collectMcpPreToolUseMatchers } from '../policy/compile-agy.mjs';
import { isDeniedName, isInsideRoot, resolveContainedDestination, resolveContainedRealpath } from './path-guard.mjs';
import { nonEmptyManifestString, stageAgyPluginManifest } from './plugin-manifest.mjs';
import {
  computePluginTreeSha256,
  discoverInstalledPlugins,
  isSafeRelativePath,
  walkSafePluginDirectory,
} from './plugin-discovery.mjs';

/**
 * Whether a bundled server script loads other files that sit beside it. Only
 * the script itself is copied, so such a server fails to start in AGY.
 * @param {string} file
 */
function loadsSiblingFiles(file) {
  if (/\.(?:[cm]?js|[cm]?ts)$/i.test(file)) {
    return /(?:\bfrom|\bimport|\bimport\s*\(|\brequire\s*\()\s*['"]\.{1,2}\//.test(readUtf8Safe(file));
  }
  if (!/\.py$/i.test(file)) return false;
  return [...readUtf8Safe(file).matchAll(/^[ \t]*(?:from|import)[ \t]+(\.*)([A-Za-z_]\w*)?/gm)].some(([, dots, name]) => (
    dots !== '' || (name && ['.py', ''].some((suffix) => pathExists(path.join(path.dirname(file), `${name}${suffix}`))))
  ));
}

// The selected repository a project- or local-scoped plugin belongs to, or
// null when its repository was not selected.
function pluginRepository(plugin, resolvedRepos) {
  const candidates = [];
  if (plugin.projectPath) candidates.push(plugin.projectPath);
  let cursor = path.resolve(plugin.installPath);
  for (let i = 0; i < 16; i += 1) {
    if (pathExists(path.join(cursor, '.git'))) {
      candidates.push(cursor);
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  for (const repo of resolvedRepos || []) {
    const repoNorm = normalizePathForCompare(safeRealpath(repo));
    if (candidates.some((c) => normalizePathForCompare(safeRealpath(c)) === repoNorm)) return repo;
  }
  return null;
}

/**
 * Installed Claude Plugins (~/.claude/plugins/)
 */
export function planInstalledPlugins(ctx) {
  const { agentDecisions, copiedPluginFiles, denySetLower, enabledPluginsMap, guardedMcpMatchers, knownSkillNames,
    mcpCtx, migratedMcpPrefixMap, migratedMcpServerAliases, nativePluginImports, parity, paths, resolvedRepos,
    skillReferences, skippedDenied, stageTextFile, staysBehind, unchangedFiles, unchangedItems,
    unreadableSources, useNativeImport, warnings, youCheck } = ctx;
  const installedPlugins = discoverInstalledPlugins(paths, enabledPluginsMap, warnings, unreadableSources);
  parity.plugins.discovered = installedPlugins.length;
  const usedPluginSlugsByDir = new Map();
  usedPluginSlugsByDir.set(normalizePathForCompare(paths.pluginsDir), new Set(['claude-user']));
  const slugSetFor = (dir) => {
    const key = normalizePathForCompare(dir);
    if (!usedPluginSlugsByDir.has(key)) usedPluginSlugsByDir.set(key, new Set());
    return usedPluginSlugsByDir.get(key);
  };
  const stagedSupportFiles = new Set();

  for (const plugin of installedPlugins) {
    if (!plugin.enabled) {
      staysBehind.push({
        category: 'disabled_plugin',
        path: plugin.installPath,
        name: plugin.fullKey,
        reason: 'Explicitly disabled in Claude Code enabledPlugins settings.',
      });
      continue;
    }

    const pluginRootReal = safeRealpath(plugin.installPath);
    const pluginManifestPath = path.join(plugin.installPath, '.claude-plugin', 'plugin.json');
    /** @type {Record<string, any> | null} */
    let pluginManifest = null;
    if (pathExists(pluginManifestPath)) {
      const containedManifest = resolveContainedRealpath(pluginRootReal, pluginManifestPath);
      if (!containedManifest) {
        warnings.push({
          category: 'plugin_symlink',
          target: pluginManifestPath,
          message: 'Skipped external/escaping symlink for plugin manifest outside plugin root.',
        });
      } else if (isRegularFile(containedManifest)) {
        const parsed = readJsonSafe(containedManifest);
        if (parsed.ok && parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)) {
          pluginManifest = parsed.data;
        }
      }
    }

    // A project- or local-scoped plugin stays with its repository: it maps
    // into <repo>/.agents/plugins/ only when that repository was selected, and
    // is never promoted to the global AGY plugin directory.
    let targetPluginsBaseDir = paths.pluginsDir;
    if (plugin.scope && plugin.scope !== 'user') {
      const repo = pluginRepository(plugin, resolvedRepos);
      if (!repo) {
        warnings.push({
          category: 'plugin_scope',
          target: plugin.fullKey,
          message: `Skipped ${plugin.scope}-scoped plugin "${plugin.fullKey}": promoting it would make a project-local plugin global. Pass --include-repos or --project for its repository to map it into that repository's .agents/plugins/ directory.`,
        });
        continue;
      }
      const repoRootReal = safeRealpath(repo);
      const repoPluginsDir = resolveContainedDestination(repoRootReal, path.join(repo, '.agents', 'plugins'));
      const refusal = repoPluginsDir
        ? unsafeDestinationReason(path.join(repoRootReal, '.agents', 'plugins', 'plugin'), paths)
        : 'it resolves outside the repository root';
      if (!repoPluginsDir || refusal) {
        warnings.push({
          category: 'plugin_scope',
          target: plugin.fullKey,
          message: `Skipped ${plugin.scope}-scoped plugin "${plugin.fullKey}": its repository destination ${path.join(repo, '.agents', 'plugins')} is not safe (${refusal}).`,
        });
        continue;
      }
      if (useNativeImport) {
        warnings.push({
          category: 'plugin_scope',
          target: plugin.fullKey,
          message: `Skipped ${plugin.scope}-scoped plugin "${plugin.fullKey}" under --use-native-import: native import covers user-scoped plugins only; run without --use-native-import to map it into its repository.`,
        });
        continue;
      }
      targetPluginsBaseDir = repoPluginsDir;
    }

    const denyCandidates = [
      plugin.fullKey,
      plugin.pluginName,
      plugin.dirName,
      pluginManifest && pluginManifest.name,
      path.basename(plugin.installPath),
    ].filter(Boolean);

    if (denyCandidates.some((c) => isDeniedName(c, denySetLower))) {
      skippedDenied.push({
        category: 'claude_plugin',
        name: plugin.fullKey,
        source: plugin.installPath,
        reason: 'Excluded via self-delegation / recursive-import denylist.',
      });
      continue;
    }

    // Build collision-free slug keyed by <name>@<marketplace>
    const baseSlug =
      plugin.marketplace && plugin.marketplace !== 'local'
        ? `${safeSlug(plugin.pluginName)}-${safeSlug(plugin.marketplace)}`
        : safeSlug(plugin.pluginName);
    const prefixedSlug = baseSlug.startsWith('claude-') ? baseSlug : `claude-${baseSlug}`;
    let agyPluginName = prefixedSlug;
    const usedPluginSlugs = slugSetFor(targetPluginsBaseDir);
    if (usedPluginSlugs.has(agyPluginName)) {
      agyPluginName = `${prefixedSlug}-${sha256Hex(plugin.fullKey).slice(0, 6)}`;
    }
    usedPluginSlugs.add(agyPluginName);

    const targetPluginDir = path.join(targetPluginsBaseDir, agyPluginName);

    if (useNativeImport) {
      nativePluginImports.push({
        fullKey: plugin.fullKey,
        pluginName: plugin.pluginName,
        marketplace: plugin.marketplace || '',
        installPath: plugin.installPath,
        targetPluginName: agyPluginName,
        targetPluginDir,
        contentSha256: computePluginTreeSha256(plugin.installPath),
        category: 'native_plugin_import',
        detail: `Stage ${plugin.fullKey} into isolated temp HOME/USERPROFILE, import via official \`agy plugin import claude\`, enforce self-delegation denylist, and rewrite any imported hooks.json to disabled hooks.proposed.json`,
      });
      parity.plugins.planned += 1;
      for (const hook of findPreExistingActiveHookFiles(targetPluginDir, new Set())) {
        const item = {
          category: 'plugin_hooks',
          target: hook.path,
          message: `Apply backs up and removes the active hook file ${hook.path}: hooks of a migrated plugin stay disabled.`,
        };
        warnings.push(item);
        youCheck.push({ ...item });
      }
      continue;
    }

    let pluginArtifactCount = 0;
    let pluginPlannedCount = 0;
    /** @type {Record<string, string> | null} */
    let pluginMcpPrefix = null;
    const createdSkillSlugs = new Set();

    // Plugin skills are copied into the migrated AGY plugin directory.
    const pluginSkillsSrc = path.join(plugin.installPath, 'skills');
    if (pathExists(pluginSkillsSrc)) {
      const skillsReal = resolveContainedRealpath(pluginRootReal, pluginSkillsSrc);
      if (!skillsReal) {
        warnings.push({
          category: 'plugin_symlink',
          target: pluginSkillsSrc,
          message: 'Skipped external/escaping symlink for plugin skills directory pointing outside plugin root.',
        });
      } else if (isDirectory(skillsReal)) {
        const visitedDirs = new Set([pluginRootReal, skillsReal]);
        const skillFiles = [];
        walkSafePluginDirectory(
          skillsReal,
          pluginRootReal,
          path.join(targetPluginDir, 'skills'),
          '',
          skillFiles,
          warnings,
          visitedDirs
        );

        const nonDeniedSkillFiles = [];
        const seenDeniedSkillNames = new Set();
        for (const sf of skillFiles) {
          const topSegment = sf.relPath.split('/')[0];
          if (isDeniedName(topSegment, denySetLower)) {
            if (!seenDeniedSkillNames.has(topSegment.toLowerCase())) {
              seenDeniedSkillNames.add(topSegment.toLowerCase());
              skippedDenied.push({
                category: 'plugin_skill',
                name: `${plugin.fullKey}:${topSegment}`,
                source: sf.source,
                reason: 'Excluded via self-delegation / recursive-import denylist.',
              });
            }
            continue;
          }
          createdSkillSlugs.add(topSegment.toLowerCase());
          if (knownSkillNames) knownSkillNames.add(topSegment.toLowerCase());

          if (path.basename(sf.source) === 'SKILL.md') {
            const parsedFm = parseFrontmatter(readUtf8Safe(sf.source));
            const ignoredKeys = findClaudeOnlyFrontmatterKeys(parsedFm);
            if (ignoredKeys.length > 0) {
              warnings.push({
                category: 'plugin_skill_frontmatter',
                target: sf.source,
                message: `Plugin skill "${plugin.fullKey}:${topSegment}" uses Claude-only frontmatter ignored by AGY: ${ignoredKeys.join(', ')}.`,
              });
            }
          }
          nonDeniedSkillFiles.push(sf);
        }

        for (const sf of nonDeniedSkillFiles) {
          const buf = fs.readFileSync(sf.source);
          const hash = sha256Hex(buf);
          const targetResolved = path.resolve(sf.target);
          if (isSameCopy(targetResolved, sf.source, hash)) {
            unchangedItems.push({
              category: 'plugin_skill',
              target: targetResolved,
              detail: `Plugin skill file ${sf.relPath} already up to date`,
            });
            unchangedFiles.push({ target: targetResolved, category: 'plugin_skill', sha256: hash });
            pluginArtifactCount += 1;
          } else {
            copiedPluginFiles.push({
              source: sf.source,
              target: targetResolved,
              sha256: hash,
              category: 'plugin_skill',
              detail: `Copy plugin skill file ${sf.relPath} from ${plugin.fullKey}`,
            });
            pluginArtifactCount += 1;
            pluginPlannedCount += 1;
          }
        }
      }
    }

    // Convert commands/*.md -> skills/<slug>/SKILL.md
    const pluginCommandsSrc = path.join(plugin.installPath, 'commands');
    if (pathExists(pluginCommandsSrc)) {
      const commandsReal = resolveContainedRealpath(pluginRootReal, pluginCommandsSrc);
      if (!commandsReal) {
        warnings.push({
          category: 'plugin_symlink',
          target: pluginCommandsSrc,
          message: 'Skipped external/escaping symlink for plugin commands directory pointing outside plugin root.',
        });
      } else if (isDirectory(commandsReal)) {
        const visitedCmdDirs = new Set([pluginRootReal, commandsReal]);
        const cmdFiles = [];
        walkSafePluginDirectory(
          commandsReal,
          pluginRootReal,
          path.join(targetPluginDir, '_commands_staging'),
          '',
          cmdFiles,
          warnings,
          visitedCmdDirs
        );

        for (const cf of cmdFiles) {
          if (!cf.relPath.toLowerCase().endsWith('.md')) continue;
          const cmdRelNoExt = cf.relPath.slice(0, -3);
          const rawCmdSlug = safeSlug(cmdRelNoExt.replace(/\//g, '-'));
          if (isDeniedName(rawCmdSlug, denySetLower)) {
            skippedDenied.push({
              category: 'plugin_command',
              name: `${plugin.fullKey}:${rawCmdSlug}`,
              source: cf.source,
              reason: 'Excluded via self-delegation / recursive-import denylist.',
            });
            continue;
          }

          let finalSlug = rawCmdSlug;
          if (createdSkillSlugs.has(finalSlug)) {
            const allocated = allocateUniqueSlug(`cmd-${rawCmdSlug}`, createdSkillSlugs);
            finalSlug = allocated.slug;
            warnings.push({
              category: 'plugin_command_collision',
              target: cf.source,
              message: `Command "${rawCmdSlug}" collided with an existing skill in ${plugin.fullKey}; migrated as skills/${finalSlug}/SKILL.md.`,
            });
          } else {
            createdSkillSlugs.add(finalSlug);
          }
          if (knownSkillNames) {
            knownSkillNames.add(finalSlug.toLowerCase());
            knownSkillNames.add(rawCmdSlug.toLowerCase());
          }

          const converted = convertCommandMarkdownToSkill(finalSlug, cmdRelNoExt, readUtf8Safe(cf.source));
          if (converted.ignoredKeys.length > 0) {
            warnings.push({
              category: 'plugin_command_frontmatter',
              target: cf.source,
              message: `Converted command "${cmdRelNoExt}" stripped Claude-only frontmatter: ${converted.ignoredKeys.join(', ')}.`,
            });
          }
          if (converted.usesArguments) {
            warnings.push({
              category: 'plugin_command_syntax',
              target: cf.source,
              message: `Converted command "${cmdRelNoExt}" references Claude $ARGUMENTS/$1 placeholders; verify prompt instructions in AGY.`,
            });
          }

          const st = stageTextFile(
            path.join(targetPluginDir, 'skills', finalSlug, 'SKILL.md'),
            converted.skillMd,
            'plugin_command',
            `Convert command ${cf.relPath} from ${plugin.fullKey} -> skills/${finalSlug}/SKILL.md`
          );
          pluginArtifactCount += 1;
          if (st !== 'unchanged') pluginPlannedCount += 1;
        }
      }
    }

    // Plugin agents (agents/*.md) -> converted AGY subagents
    const pluginAgentsSrc = path.join(plugin.installPath, 'agents');
    if (pathExists(pluginAgentsSrc)) {
      const pluginAgentsReal = resolveContainedRealpath(pluginRootReal, pluginAgentsSrc);
      if (!pluginAgentsReal) {
        warnings.push({
          category: 'plugin_symlink',
          target: pluginAgentsSrc,
          message: 'Skipped external/escaping symlink for plugin agents directory pointing outside plugin root.',
        });
      } else if (isDirectory(pluginAgentsReal)) {
        const visitedAgentDirs = new Set([pluginRootReal, pluginAgentsReal]);
        const agentFiles = [];
        walkSafePluginDirectory(
          pluginAgentsReal,
          pluginRootReal,
          path.join(targetPluginDir, 'agents'),
          '',
          agentFiles,
          warnings,
          visitedAgentDirs
        );
        const usedPluginAgentSlugs = new Set();
        for (const af of agentFiles) {
          if (!af.relPath.toLowerCase().endsWith('.md')) continue;
          parity.agents.discovered += 1;
          const relNoExt = af.relPath.slice(0, -3);
          const baseSlug = safeSlug(relNoExt.replace(/\//g, '-'));
          if (isDeniedName(baseSlug, denySetLower) || isDeniedName(relNoExt, denySetLower)) {
            skippedDenied.push({
              category: 'plugin_agent',
              name: `${plugin.fullKey}:${relNoExt}`,
              source: af.source,
              reason: 'Excluded via self-delegation / recursive-import denylist.',
            });
            continue;
          }
          const { slug: finalSlug, collided } = allocateUniqueSlug(baseSlug, usedPluginAgentSlugs);
          if (collided) {
            warnings.push({
              category: 'agent_collision',
              target: af.source,
              message: `Plugin agent "${relNoExt}" from ${plugin.fullKey} collided with "${baseSlug}"; written as agents/${finalSlug}.md.`,
            });
          }
          const converted = convertCustomAgentMarkdown(
            finalSlug,
            readUtf8Safe(af.source),
            af.source,
            warnings,
            youCheck,
            { skillReferences, agentDecisions, category: 'plugin_agent' }
          );
          if (!converted) continue;
          const st = stageTextFile(
            path.join(targetPluginDir, 'agents', `${finalSlug}.md`),
            converted.agentMd,
            'plugin_agent',
            `Translate plugin agent ${af.relPath} from ${plugin.fullKey} -> agents/${finalSlug}.md`
          );
          pluginArtifactCount += 1;
          if (st === 'unchanged') {
            parity.agents.unchanged += 1;
          } else {
            parity.agents.planned += 1;
            pluginPlannedCount += 1;
          }
        }
      }
    }

    // Compatible plugin .mcp.json (rewriting ${CLAUDE_PLUGIN_ROOT} -> ${PLUGIN_ROOT})
    let pluginRawMcp = null;
    const pluginMcpFile = path.join(plugin.installPath, '.mcp.json');
    if (pathExists(pluginMcpFile)) {
      const mcpReal = resolveContainedRealpath(pluginRootReal, pluginMcpFile);
      if (!mcpReal) {
        warnings.push({
          category: 'plugin_symlink',
          target: pluginMcpFile,
          message: 'Skipped external/escaping symlink for plugin .mcp.json pointing outside plugin root.',
        });
      } else if (isRegularFile(mcpReal)) {
        const parsed = readJsonSafe(mcpReal);
        if (parsed.ok && parsed.data) {
          pluginRawMcp = parsed.data.mcpServers || parsed.data;
        } else if (!parsed.ok) {
          warnings.push({
            category: 'plugin_mcp',
            target: pluginMcpFile,
            message: `Could not parse plugin .mcp.json: ${parsed.error}`,
          });
        }
      }
    } else if (pluginManifest && pluginManifest.mcpServers && typeof pluginManifest.mcpServers === 'object') {
      pluginRawMcp = pluginManifest.mcpServers;
    }

    if (pluginRawMcp && typeof pluginRawMcp === 'object' && !Array.isArray(pluginRawMcp)) {
      // A server whose command or args point at a bundled script only works if
      // that script is staged alongside the rewritten ${PLUGIN_ROOT} config.
      // Support files are collected first and committed only after every server
      // has been validated, so a rejected server leaves no partial staging.
      const pendingSupportFiles = [];
      // A bundled command must never be able to replace the migrated plugin's
      // own manifest, MCP config or hook config.
      const isReservedPluginDestination = (rel) => {
        const lower = rel.toLowerCase();
        return (
          lower === 'plugin.json' ||
          lower === 'mcp_config.json' ||
          lower === '.mcp.json' ||
          lower === 'hooks/hooks.json' ||
          lower.startsWith('.claude-plugin/')
        );
      };
      const stagePluginRootReferences = (srvName, transformed) => {
        const values = [
          transformed.command,
          ...(Array.isArray(transformed.args) ? transformed.args : []),
          ...Object.values(transformed.env || {}),
        ];
        for (const value of values) {
          if (typeof value !== 'string' || !/\$\{(?:CLAUDE_)?PLUGIN_ROOT\}/.test(value)) continue;
          let rel = value.replace(/^\$\{(?:CLAUDE_)?PLUGIN_ROOT\}/, '');
          // On Windows the plugin writes backslash separators; on POSIX a
          // backslash is an ordinary file-name character and stays put.
          if (process.platform === 'win32') rel = rel.replace(/\\/g, '/');
          rel = rel.replace(/^\/+/, '');
          if (!rel || !isSafeRelativePath(rel)) {
            return `${srvName}: unsafe bundled path "${value}"`;
          }
          if (isReservedPluginDestination(rel)) {
            return `${srvName}: bundled path "${rel}" would overwrite a plugin control file`;
          }
          const source = path.resolve(plugin.installPath, rel);
          const sourceReal = resolveContainedRealpath(pluginRootReal, source);
          if (!sourceReal || !isRegularFile(sourceReal)) {
            return `${srvName}: bundled file "${rel}" does not exist`;
          }
          const dest = path.join(targetPluginDir, rel.split('/').join(path.sep));
          if (!isInsideRoot(path.resolve(targetPluginDir), path.resolve(dest))) {
            return `${srvName}: bundled path "${rel}" escapes the migrated plugin directory`;
          }
          const key = normalizePathForCompare(dest);
          if (!stagedSupportFiles.has(key)) {
            const supportHash = sha256Hex(fs.readFileSync(sourceReal));
            if (isSameCopy(dest, sourceReal, supportHash)) {
              unchangedItems.push({
                category: 'plugin_mcp_support',
                target: dest,
                detail: `Support file ${rel} required by ${srvName} MCP server already up to date`,
              });
              unchangedFiles.push({ target: dest, category: 'plugin_mcp_support', sha256: supportHash });
            } else {
              pendingSupportFiles.push({
                source: sourceReal,
                target: dest,
                sha256: supportHash,
                category: 'plugin_mcp_support',
                detail: `Copy ${rel} required by ${srvName} MCP server`,
              });
            }
            if (loadsSiblingFiles(sourceReal)) {
              warnings.push({
                category: 'plugin_mcp_support',
                target: `${plugin.fullKey}/${srvName}`,
                message: `Only ${rel} is copied for MCP server "${srvName}", but it loads other files of the plugin. Copy those to ${path.dirname(dest)} by hand, or the server will not start.`,
              });
            }
          }
        }
        return null;
      };

      const pluginMcpOut = {};
      for (const srvName of Object.keys(pluginRawMcp).sort()) {
        const transformed = transformMcpServer(
          srvName,
          pluginRawMcp[srvName],
          `${plugin.fullKey}/.mcp.json`,
          mcpCtx,
          {
            rewritePluginRoot: true,
            declareVariables: true,
            destination: path.join(targetPluginDir, 'mcp_config.json'),
          }
        );
        if (transformed) {
          const missing = stagePluginRootReferences(srvName, transformed);
          if (missing) {
            warnings.push({
              category: 'plugin_mcp_entry',
              target: `${plugin.fullKey}/${srvName}`,
              message: `Skipped MCP server: ${missing}. The rewritten ${AGY_PLUGIN_ROOT_TOKEN} path would not resolve in the migrated plugin.`,
            });
            continue;
          }
          pluginMcpOut[srvName] = transformed;
        }
      }
      for (const support of pendingSupportFiles) {
        const key = normalizePathForCompare(support.target);
        if (stagedSupportFiles.has(key)) continue;
        stagedSupportFiles.add(key);
        copiedPluginFiles.push(support);
      }
      if (Object.keys(pluginMcpOut).length > 0) {
        const claudePlugName = safeSlug((pluginManifest && pluginManifest.name) || plugin.pluginName);
        const claudePlugPrefix = `plugin_${claudePlugName}_`;
        pluginMcpPrefix = { [`${agyPluginName}_`]: claudePlugPrefix };
        if (migratedMcpPrefixMap) {
          migratedMcpPrefixMap[`${agyPluginName}_`] = claudePlugPrefix;
        }
        if (migratedMcpServerAliases) {
          for (const srvName of Object.keys(pluginMcpOut)) {
            const agyAlias = `${agyPluginName}_${srvName}`;
            for (const claudeKey of [srvName, `${claudePlugPrefix}${srvName}`]) {
              const set = migratedMcpServerAliases.get(claudeKey) || new Set();
              set.add(agyAlias);
              migratedMcpServerAliases.set(claudeKey, set);
            }
          }
        }
        const st = stageTextFile(
          path.join(targetPluginDir, 'mcp_config.json'),
          `${JSON.stringify({ mcpServers: pluginMcpOut }, null, 2)}\n`,
          'plugin_mcp',
          `Migrate ${Object.keys(pluginMcpOut).length} MCP server(s) from ${plugin.fullKey}`
        );
        pluginArtifactCount += 1;
        if (st !== 'unchanged') pluginPlannedCount += 1;
      }
    }

    // Plugin hooks -> strictly disabled hooks.proposed.json (NEVER active hooks.json)
    const pluginHookSources = [];
    const pluginHooksFile = path.join(plugin.installPath, 'hooks', 'hooks.json');
    if (pathExists(pluginHooksFile)) {
      const hooksReal = resolveContainedRealpath(pluginRootReal, pluginHooksFile);
      if (!hooksReal) {
        warnings.push({
          category: 'plugin_symlink',
          target: pluginHooksFile,
          message: 'Skipped external/escaping symlink for plugin hooks.json pointing outside plugin root.',
        });
      } else if (isRegularFile(hooksReal)) {
        const parsed = readJsonSafe(hooksReal);
        if (parsed.ok && parsed.data) {
          const hObj = parsed.data.hooks && typeof parsed.data.hooks === 'object' ? parsed.data.hooks : parsed.data;
          pluginHookSources.push({ source: `${plugin.fullKey}/hooks/hooks.json`, hooks: hObj });
        } else if (!parsed.ok) {
          warnings.push({
            category: 'plugin_hooks',
            target: pluginHooksFile,
            message: `Could not parse plugin hooks.json: ${parsed.error}`,
          });
        }
      }
    }
    if (pluginManifest && pluginManifest.hooks && typeof pluginManifest.hooks === 'object') {
      pluginHookSources.push({ source: `${plugin.fullKey}/.claude-plugin/plugin.json`, hooks: pluginManifest.hooks });
    }

    if (pluginHookSources.length > 0) {
      if (guardedMcpMatchers) {
        for (const src of pluginHookSources) {
          for (const matcher of collectMcpPreToolUseMatchers(src.hooks)) guardedMcpMatchers.add(matcher);
        }
      }
      const parentPluginsDir = path.dirname(targetPluginDir);
      const isUserPlugin = normalizePathForCompare(parentPluginsDir) === normalizePathForCompare(paths.pluginsDir);
      const sharedBridgeDir = isUserPlugin ? ctx.claudeUserPluginDir : path.join(parentPluginsDir, 'claude-project');
      const bridgeScriptRef = isUserPlugin ? '../claude-user/hook-bridge.mjs' : '../claude-project/hook-bridge.mjs';
      const bridge = createHookBridge();
      const proposedPluginHooks = convertHooksObject(
        pluginHookSources,
        warnings,
        path.join(targetPluginDir, 'hooks.proposed.json'),
        { hookId: agyPluginName, pluginRoot: toPosixPath(plugin.installPath), bridge, bridgeScriptRef }
      );
      if (proposedPluginHooks.mapped || proposedPluginHooks.unmapped) {
        parity.hooks.discovered += 1;
        let hooksChanged = false;
        if (proposedPluginHooks.mapped) {
          const stagedBridge = stageHookBridgeFiles(
            { stageTextFile, stagedBridgePaths: ctx.stagedBridgePaths },
            targetPluginDir,
            bridge,
            plugin.fullKey,
            'plugin',
            {
              serverPrefixMap: { 'claude-user_': '', ...(pluginMcpPrefix || {}) },
              sharedBridgeTarget: path.join(sharedBridgeDir, 'hook-bridge.mjs'),
            }
          );
          if (stagedBridge.files > 0) {
            pluginArtifactCount += stagedBridge.files;
            if (stagedBridge.changed) pluginPlannedCount += 1;
          }
          const st = stageTextFile(
            path.join(targetPluginDir, 'hooks.proposed.json'),
            `${JSON.stringify(proposedPluginHooks.mapped, null, 2)}\n`,
            'plugin_hooks',
            `Write disabled hooks.proposed.json for ${plugin.fullKey}`
          );
          pluginArtifactCount += 1;
          if (st !== 'unchanged') {
            hooksChanged = true;
            pluginPlannedCount += 1;
          }
        }
        if (proposedPluginHooks.unmapped) {
          const st = stageTextFile(
            path.join(targetPluginDir, 'hooks.unmapped.proposed.json'),
            `${JSON.stringify(proposedPluginHooks.unmapped, null, 2)}\n`,
            'plugin_hooks_unmapped',
            `Write review-only hooks.unmapped.proposed.json for ${plugin.fullKey}`
          );
          pluginArtifactCount += 1;
          if (st !== 'unchanged') {
            hooksChanged = true;
            pluginPlannedCount += 1;
          }
        }
        if (hooksChanged) parity.hooks.planned += 1;
        else parity.hooks.unchanged += 1;
      }
    }

    if (pluginArtifactCount > 0) {
      const { manifestStatus, logoChanged } = stageAgyPluginManifest(ctx, {
        pluginDir: targetPluginDir,
        name: agyPluginName,
        displayName: nonEmptyManifestString(pluginManifest?.displayName, `AGY Claude Sync: ${plugin.pluginName}`),
        description: nonEmptyManifestString(pluginManifest?.description, `Migrated from Claude Code plugin ${plugin.fullKey} by claude-agy.`),
        version: nonEmptyManifestString(pluginManifest?.version, '1.0.0'),
        category: 'claude_plugin',
        detail: `Create isolated AGY plugin manifest for ${plugin.fullKey} (${agyPluginName})`,
        includeLogo: false,
      });
      if (manifestStatus !== 'unchanged' || logoChanged || pluginPlannedCount > 0) {
        parity.plugins.planned += 1;
      } else {
        parity.plugins.unchanged += 1;
      }
    } else {
      staysBehind.push({
        category: 'claude_plugin',
        path: plugin.installPath,
        name: plugin.fullKey,
        reason: 'Plugin had no compatible skills, commands, MCP servers, or hooks to migrate.',
      });
    }
  }

  if (nativePluginImports.length > 0) {
    youCheck.push({
      category: 'native_plugin_import',
      target: paths.pluginsDir,
      message: `--use-native-import will stage ${nativePluginImports.length} enabled non-denied Claude plugin(s) into an isolated temp HOME/USERPROFILE, run official \`agy plugin import claude\`, enforce the self-delegation denylist, and rewrite any imported active hooks.json to disabled hooks.proposed.json ("enabled": false) before installing into ${paths.pluginsDir}.`,
    });
  }
}
