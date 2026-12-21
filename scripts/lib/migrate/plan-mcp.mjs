/**
 * Plans MCP servers: user-scoped servers into the claude-user plugin, workspace
 * servers into <repo>/.agents/mcp_config.json, never overwriting existing AGY servers.
 */

import fs from 'node:fs';
import path from 'node:path';

import { MCP_LAUNCHER_SOURCE_PATH } from './constants.mjs';
import { unsafeDestinationReason } from './destination-guard.mjs';
import { isRegularFile, normalizePathForCompare, readJsonSafe, safeRealpath, sha256Hex } from './fs-utils.mjs';
import { getClaudeDesktopConfigCandidates, transformMcpServer } from './mcp-transform.mjs';
import { resolveContainedDestination, resolveContainedRealpath } from './path-guard.mjs';
import { isIgnoredByGit, recordedWorkspaceServers, workspaceServerHash } from './workspace-mcp.mjs';

const WORKSPACE_MCP_REL = '.agents/mcp_config.json';

/**
 * A stager for one workspace server definition. Adding a server to a file is
 * safe whatever else the file holds, and one that is already there is replaced
 * only when it is still as migration wrote it. A server without a record is
 * taken over when it equals the conversion and stands in a file migration
 * created without recording servers and nobody changed since. `privateSource`
 * marks definitions git does not share. A credential can sit anywhere in one
 * (a header argument, a shell line, a URL path), so they go only to a file git
 * ignores, whatever they hold.
 */
function createWorkspaceServerStager({ mcpCtx, options, warnings, youCheck }) {
  const ignoredTargets = new Map();
  const isTargetIgnored = (repoRoot) => {
    if (!ignoredTargets.has(repoRoot)) ignoredTargets.set(repoRoot, isIgnoredByGit(repoRoot, WORKSPACE_MCP_REL));
    return ignoredTargets.get(repoRoot);
  };

  return (draft, { name, config, repoRoot, sourceLabel, privateSource, targetPath }) => {
    const target = `${name} (${sourceLabel})`;
    const servers = draft.doc.mcpServers;
    const current = Object.prototype.hasOwnProperty.call(servers, name) ? servers[name] : null;
    const recordedHash = draft.recorded.get(name) || null;
    const collision = () => warnings.push({
      category: 'mcp_collision',
      target,
      message: `Workspace MCP server "${name}" already exists in ${targetPath}; keeping the existing definition.`,
    });
    if (draft.claimed.has(name)) {
      if (current) collision();
      return;
    }
    draft.claimed.add(name);
    if (options.sync && recordedHash && !current) {
      warnings.push({
        category: 'mcp',
        target,
        message: `Workspace MCP server "${name}" was removed from ${targetPath} after migration, so --sync leaves it out.`,
      });
      return;
    }
    const mayStore = !privateSource || isTargetIgnored(repoRoot);
    const reportUnignored = () => {
      const item = {
        category: 'mcp_private_server',
        target,
        message: `Workspace MCP server "${name}" ${current ? 'was left as it is' : 'was not migrated'}: only your own configuration has it, it may hold a credential, and git does not ignore ${targetPath}. Add ${WORKSPACE_MCP_REL} to the repository's .gitignore or .git/info/exclude (and untrack the file if git tracks it), then run the migration again.`,
      };
      warnings.push(item);
      youCheck.push({ ...item });
    };
    const convert = (ctx) => transformMcpServer(name, config, sourceLabel, ctx, {
      rewritePluginRoot: false,
      destination: targetPath,
    });
    if (current) {
      const next = convert({ existingAgyServerNames: mcpCtx.existingAgyServerNames, warnings: [], youCheck: [] });
      const currentHash = workspaceServerHash(current);
      if (next && workspaceServerHash(next) === currentHash) {
        if (!recordedHash && draft.asMigrated) draft.adopted.push({ name, sha256: currentHash });
        if (!mayStore) reportUnignored();
        return;
      }
      if (recordedHash !== currentHash) {
        collision();
        return;
      }
    }
    if (!mayStore) {
      reportUnignored();
      return;
    }
    const transformed = convert(mcpCtx);
    if (!transformed) return;
    servers[name] = transformed;
    draft.written.push({ name, sha256: workspaceServerHash(transformed) });
  };
}

/**
 * MCP Servers (Safe Selective Reuse -> plugins/claude-user/mcp_config.json)
 */
export function planMcpServers(ctx) {
  const { claudeJson, claudeUserPluginDir, existingAgyServerNames, filesToWrite, flags, options, parity,
    paths, resolvedRepos, stageTextFile, unchangedItems, unreadableSources, warnings, youCheck } = ctx;
  const migratedMcpServers = {};
  const migratedMcpSources = new Map();
  const mcpCtx = { existingAgyServerNames, warnings, youCheck };

  const ingestMcpMap = (serverMap, sourceLabel) => {
    if (!serverMap || typeof serverMap !== 'object' || Array.isArray(serverMap)) return;
    for (const name of Object.keys(serverMap).sort()) {
      parity.mcp_servers.discovered += 1;
      const transformed = transformMcpServer(name, serverMap[name], sourceLabel, mcpCtx, {
        rewritePluginRoot: false,
        destination: path.join(claudeUserPluginDir, 'mcp_config.json'),
      });
      if (!transformed) continue;
      if (Object.prototype.hasOwnProperty.call(migratedMcpServers, name)) {
        warnings.push({
          category: 'mcp_collision',
          target: `${name} (${sourceLabel})`,
          message: `Duplicate MCP server name "${name}" already staged from ${migratedMcpSources.get(name)}; keeping first definition.`,
        });
        continue;
      }
      migratedMcpServers[name] = transformed;
      migratedMcpSources.set(name, sourceLabel);
    }
  };

  // Workspace MCP definitions stay with their repository; only user-scoped
  // servers belong in the global claude-user plugin. Both project sources feed
  // one draft per target so the second source cannot overwrite the first.
  const workspaceMcpDrafts = new Map();
  const recordedServers = options.includeRepos ? recordedWorkspaceServers(paths) : new Map();
  const stageWorkspaceServer = createWorkspaceServerStager({ mcpCtx, options, warnings, youCheck });
  const stageWorkspaceMcpMap = (repoRoot, serverMap, sourceLabel, privateSource) => {
    if (!serverMap || typeof serverMap !== 'object' || Array.isArray(serverMap)) return;
    const rootReal = safeRealpath(repoRoot);
    const targetPath = resolveContainedDestination(rootReal, path.join(repoRoot, '.agents', 'mcp_config.json'));
    const refusal = targetPath
      ? unsafeDestinationReason(path.join(rootReal, '.agents', 'mcp_config.json'), paths)
      : '.agents resolves outside the repository root';
    if (!targetPath || refusal) {
      warnings.push({
        category: 'project_containment',
        target: path.join(repoRoot, '.agents', 'mcp_config.json'),
        message: `Skipped workspace MCP servers: ${refusal}.`,
      });
      return;
    }
    let draft = workspaceMcpDrafts.get(targetPath);
    if (!draft) {
      let doc = { mcpServers: {} };
      if (isRegularFile(targetPath)) {
        const parsed = readJsonSafe(targetPath, { allowEmptyObject: true });
        if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
          warnings.push({
            category: 'mcp',
            target: targetPath,
            message: `Cannot merge workspace MCP servers into unreadable ${targetPath}; skipping ${sourceLabel}.`,
          });
          return;
        }
        doc = parsed.data;
      }
      if (!doc.mcpServers || typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers)) {
        doc.mcpServers = {};
      }
      const record = recordedServers.get(normalizePathForCompare(targetPath));
      draft = {
        doc,
        written: [],
        adopted: [],
        claimed: new Set(),
        recorded: record?.servers || new Map(),
        // Once servers are recorded, one without a record is the user's.
        asMigrated: Boolean(record) && record.servers.size === 0 && isRegularFile(targetPath)
          && record.fileHashes.has(sha256Hex(fs.readFileSync(targetPath))),
      };
      workspaceMcpDrafts.set(targetPath, draft);
    }
    for (const name of Object.keys(serverMap).sort()) {
      parity.mcp_servers.discovered += 1;
      stageWorkspaceServer(draft, { name, config: serverMap[name], repoRoot, sourceLabel, privateSource, targetPath });
    }
  };

  const flushWorkspaceMcpDrafts = () => {
    for (const [targetPath, draft] of workspaceMcpDrafts) {
      if (draft.written.length === 0) {
        if (isRegularFile(targetPath)) {
          unchangedItems.push({
            category: 'workspace_mcp',
            target: targetPath,
            detail: 'No workspace-scoped MCP server to add or update',
          });
        }
        continue;
      }
      stageTextFile(
        targetPath,
        `${JSON.stringify(draft.doc, null, 2)}\n`,
        'workspace_mcp',
        `Stage ${draft.written.length} workspace-scoped MCP server(s)`
      );
      // The content starts from the file as it is, so writing it keeps every
      // server and setting the user has there.
      Object.assign(filesToWrite[filesToWrite.length - 1], {
        workspace_servers: [...draft.written, ...draft.adopted],
        merges_existing: true,
      });
      parity.mcp_servers.planned += draft.written.length;
    }
  };

  // ~/.claude.json top-level mcpServers
  if (claudeJson && claudeJson.mcpServers) {
    ingestMcpMap(claudeJson.mcpServers, '~/.claude.json');
  }

  // ~/.claude.json scoped projects[<repo>].mcpServers -> <repo>/.agents/mcp_config.json
  if (options.includeRepos && claudeJson && claudeJson.projects && typeof claudeJson.projects === 'object') {
    const repoByNorm = new Map(resolvedRepos.map((repo) => [normalizePathForCompare(repo), repo]));
    for (const [projKey, projData] of Object.entries(claudeJson.projects)) {
      if (!projData || typeof projData !== 'object' || !projData.mcpServers) continue;
      const repoRoot = repoByNorm.get(normalizePathForCompare(projKey));
      if (!repoRoot) {
        warnings.push({
          category: 'mcp_scope',
          target: `~/.claude.json#projects[${projKey}]`,
          message: 'Skipped project-scoped MCP servers for a project that was not selected; pass --project to migrate them into that workspace.',
        });
        continue;
      }
      stageWorkspaceMcpMap(repoRoot, projData.mcpServers, `~/.claude.json#projects[${projKey}]`, true);
    }
  }

  // ~/.claude/mcp.json
  const userClaudeMcpPath = path.join(paths.claudeDir, 'mcp.json');
  if (isRegularFile(userClaudeMcpPath)) {
    const parsed = readJsonSafe(userClaudeMcpPath);
    if (parsed.ok && parsed.data && parsed.data.mcpServers) {
      ingestMcpMap(parsed.data.mcpServers, '~/.claude/mcp.json');
    } else if (!parsed.ok) {
      unreadableSources.push(userClaudeMcpPath);
      warnings.push({
        category: 'mcp',
        target: userClaudeMcpPath,
        message: `Could not parse ~/.claude/mcp.json: ${parsed.error}`,
      });
    }
  }

  // Claude Desktop configs (Windows / macOS / Linux)
  for (const desktopPath of getClaudeDesktopConfigCandidates(paths)) {
    if (!isRegularFile(desktopPath)) continue;
    const parsed = readJsonSafe(desktopPath);
    if (parsed.ok && parsed.data && parsed.data.mcpServers) {
      ingestMcpMap(parsed.data.mcpServers, desktopPath);
    } else if (!parsed.ok) {
      unreadableSources.push(desktopPath);
      warnings.push({
        category: 'mcp',
        target: desktopPath,
        message: `Could not parse Claude Desktop config: ${parsed.error}`,
      });
    }
  }

  // <repo>/.mcp.json (ONLY when --include-repos is passed)
  if (options.includeRepos) {
    for (const repoRoot of resolvedRepos) {
      const repoMcpPath = path.join(repoRoot, '.mcp.json');
      if (!isRegularFile(repoMcpPath)) continue;
      const repoRootReal = safeRealpath(repoRoot);
      const containedMcpPath = resolveContainedRealpath(repoRootReal, repoMcpPath);
      if (!containedMcpPath) {
        warnings.push({
          category: 'mcp',
          target: repoMcpPath,
          message: 'Skipped repo .mcp.json because it resolves outside the repository root.',
        });
        continue;
      }
      const parsed = readJsonSafe(containedMcpPath);
      if (parsed.ok && parsed.data && parsed.data.mcpServers) {
        stageWorkspaceMcpMap(repoRoot, parsed.data.mcpServers, containedMcpPath, isIgnoredByGit(repoRoot, '.mcp.json'));
      } else if (!parsed.ok) {
        unreadableSources.push(containedMcpPath);
        warnings.push({
          category: 'mcp',
          target: containedMcpPath,
          message: `Could not parse repo .mcp.json: ${parsed.error}`,
        });
      }
    }
  }

  flushWorkspaceMcpDrafts();

  if (Object.keys(migratedMcpServers).length > 0) {
    flags.needsClaudeUserPlugin = true;

    // AGY spawns stdio MCP servers without a hidden console on Windows, so
    // every local server flashes a window. Route each through a small launcher
    // that starts the real command with windowsHide and inherited stdio.
    if (process.platform === 'win32') {
      const stdioNames = Object.keys(migratedMcpServers).filter(
        (name) => typeof migratedMcpServers[name]?.command === 'string' && migratedMcpServers[name].command.length > 0
      );
      if (stdioNames.length > 0) {
        const launcherSource = MCP_LAUNCHER_SOURCE_PATH;
        const launcherTarget = path.join(claudeUserPluginDir, 'mcp-hidden.mjs');
        const launcherBody = fs.readFileSync(launcherSource, 'utf8');
        stageTextFile(
          launcherTarget,
          launcherBody,
          'mcp_launcher',
          'Stage hidden launcher for migrated stdio MCP servers'
        );
        for (const name of stdioNames) {
          const server = migratedMcpServers[name];
          const originalCommand = server.command;
          const originalArgs = Array.isArray(server.args) ? server.args : [];
          server.command = process.execPath;
          server.args = [launcherTarget, originalCommand, ...originalArgs];
        }
        warnings.push({
          category: 'mcp_windows_launcher',
          target: path.join(claudeUserPluginDir, 'mcp_config.json'),
          message: `Wrapped ${stdioNames.length} stdio MCP server(s) in a hidden launcher so AGY does not open console windows for them.`,
        });
      }
    }

    const mcpJsonContent = `${JSON.stringify({ mcpServers: migratedMcpServers }, null, 2)}\n`;
    const st = stageTextFile(
      path.join(claudeUserPluginDir, 'mcp_config.json'),
      mcpJsonContent,
      'mcp_servers',
      `Write ${Object.keys(migratedMcpServers).length} compatible MCP server(s) to isolated claude-user plugin`
    );
    const serverCount = Object.keys(migratedMcpServers).length;
    if (st === 'unchanged') parity.mcp_servers.unchanged += serverCount;
    else parity.mcp_servers.planned += serverCount;
  }
  return { mcpCtx };
}
