/**
 * Plans MCP servers: user-scoped servers into the claude-user plugin, workspace
 * servers into <repo>/.agents/mcp_config.json, never overwriting existing AGY servers.
 */

import fs from 'node:fs';
import path from 'node:path';

import { MCP_LAUNCHER_SOURCE_PATH } from './constants.mjs';
import { isRegularFile, normalizePathForCompare, readJsonSafe, safeRealpath } from './fs-utils.mjs';
import { getClaudeDesktopConfigCandidates, transformMcpServer } from './mcp-transform.mjs';
import { resolveContainedDestination, resolveContainedRealpath } from './path-guard.mjs';

/**
 * MCP Servers (Safe Selective Reuse -> plugins/claude-user/mcp_config.json)
 */
export function planMcpServers(ctx) {
  const { claudeJson, claudeUserPluginDir, existingAgyServerNames, flags, options, parity, paths,
    resolvedRepos, stageTextFile, warnings, youCheck } = ctx;
  const migratedMcpServers = {};
  const migratedMcpSources = new Map();
  const mcpCtx = { existingAgyServerNames, warnings, youCheck };

  const ingestMcpMap = (serverMap, sourceLabel) => {
    if (!serverMap || typeof serverMap !== 'object' || Array.isArray(serverMap)) return;
    for (const name of Object.keys(serverMap).sort()) {
      parity.mcp_servers.discovered += 1;
      const transformed = transformMcpServer(name, serverMap[name], sourceLabel, mcpCtx, {
        rewritePluginRoot: false,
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
  const stageWorkspaceMcpMap = (repoRoot, serverMap, sourceLabel) => {
    if (!serverMap || typeof serverMap !== 'object' || Array.isArray(serverMap)) return;
    const rootReal = safeRealpath(repoRoot);
    const targetPath = resolveContainedDestination(rootReal, path.join(repoRoot, '.agents', 'mcp_config.json'));
    if (!targetPath) {
      warnings.push({
        category: 'project_containment',
        target: path.join(repoRoot, '.agents', 'mcp_config.json'),
        message: 'Skipped workspace MCP servers because .agents resolves outside the repository root.',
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
      draft = { doc, added: 0 };
      workspaceMcpDrafts.set(targetPath, draft);
    }
    for (const name of Object.keys(serverMap).sort()) {
      parity.mcp_servers.discovered += 1;
      if (Object.prototype.hasOwnProperty.call(draft.doc.mcpServers, name)) {
        warnings.push({
          category: 'mcp_collision',
          target: `${name} (${sourceLabel})`,
          message: `Workspace MCP server "${name}" already exists in ${targetPath}; keeping the existing definition.`,
        });
        continue;
      }
      const transformed = transformMcpServer(name, serverMap[name], sourceLabel, mcpCtx, {
        rewritePluginRoot: false,
      });
      if (!transformed) continue;
      draft.doc.mcpServers[name] = transformed;
      draft.added += 1;
    }
  };

  const flushWorkspaceMcpDrafts = () => {
    for (const [targetPath, draft] of workspaceMcpDrafts) {
      if (draft.added === 0) continue;
      const status = stageTextFile(
        targetPath,
        `${JSON.stringify(draft.doc, null, 2)}\n`,
        'workspace_mcp',
        `Stage ${draft.added} workspace-scoped MCP server(s)`
      );
      if (status === 'unchanged') parity.mcp_servers.unchanged += draft.added;
      else parity.mcp_servers.planned += draft.added;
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
      stageWorkspaceMcpMap(repoRoot, projData.mcpServers, `~/.claude.json#projects[${projKey}]`);
    }
  }

  // ~/.claude/mcp.json
  const userClaudeMcpPath = path.join(paths.claudeDir, 'mcp.json');
  if (isRegularFile(userClaudeMcpPath)) {
    const parsed = readJsonSafe(userClaudeMcpPath);
    if (parsed.ok && parsed.data && parsed.data.mcpServers) {
      ingestMcpMap(parsed.data.mcpServers, '~/.claude/mcp.json');
    } else if (!parsed.ok) {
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
        stageWorkspaceMcpMap(repoRoot, parsed.data.mcpServers, containedMcpPath);
      } else if (!parsed.ok) {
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
