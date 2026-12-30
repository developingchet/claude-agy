/**
 * Plans machine-local state: credentials and sessions are only counted, home
 * auto-memory migrates with --include-user-memory, custom agents with --include-agents.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  chunkUserMemoryMarkdown,
  convertCustomAgentMarkdown,
  encodeClaudeProjectPath,
} from './asset-convert.mjs';
import { AGENT_DROPPED_FIELDS, AGY_RULE_MAX_BYTES } from './constants.mjs';
import { allocateUniqueSlug, parseFrontmatter } from './frontmatter.mjs';
import {
  isDirectory,
  normalizePathForCompare,
  pathExists,
  readUtf8Safe,
  safeRealpath,
  safeSlug,
  toPosixPath,
} from './fs-utils.mjs';
import { isDeniedName, resolveContainedRealpath } from './path-guard.mjs';
import { walkSafeContainedDirectory } from './plugin-discovery.mjs';

/**
 * Credentials and session histories are only counted; home auto-memory migrates
 * with --include-user-memory, and repository auto-memory always stays behind.
 */
export function planCredentialsAndSessions(ctx) {
  const { claudeJson, claudeUserPluginDir, flags, options, parity, paths, stageTextFile,
    staysBehind, usedUserRuleSlugs, warnings } = ctx;
  // Credentials (existence check ONLY — never open or read!)
  const credCandidates = [
    path.join(paths.claudeDir, '.credentials.json'),
    path.join(paths.claudeDir, 'credentials.json'),
    path.join(paths.claudeDir, 'auth.json'),
  ];
  const foundCreds = credCandidates.filter((p) => pathExists(p));
  parity.credentials.discovered = foundCreds.length;
  if (foundCreds.length > 0) {
    staysBehind.push({
      category: 'credentials',
      paths: foundCreds,
      count: foundCreds.length,
      reason: 'Credentials and OAuth tokens are never opened, read, or migrated.',
    });
  }

  // Session histories (~/.claude/projects/*/*.jsonl) & private auto-memory (~/.claude/projects/*/memory/)
  const claudeProjectsDir = path.join(paths.claudeDir, 'projects');
  if (isDirectory(claudeProjectsDir)) {
    const projectsDirReal = safeRealpath(claudeProjectsDir);
    let sessionCount = 0;
    const allMemoryBuckets = []; // { bucket, bucketDir, memDir }
    let projectBuckets = [];
    try {
      projectBuckets = fs.readdirSync(claudeProjectsDir).sort();
    } catch {
      projectBuckets = [];
    }

    for (const bucket of projectBuckets) {
      const bucketDir = path.join(claudeProjectsDir, bucket);
      if (!isDirectory(bucketDir)) continue;
      let items = [];
      try {
        items = fs.readdirSync(bucketDir);
      } catch {
        continue;
      }
      for (const item of items) {
        if (item.endsWith('.jsonl')) {
          sessionCount += 1;
        }
      }
      const memDir = path.join(bucketDir, 'memory');
      if (isDirectory(memDir)) {
        allMemoryBuckets.push({ bucket, bucketDir, memDir });
      }
    }

    parity.sessions.discovered = sessionCount;
    if (sessionCount > 0) {
      staysBehind.push({
        category: 'session_histories',
        path: claudeProjectsDir,
        count: sessionCount,
        reason: 'Claude Code session transcript (.jsonl) files stay behind (counted only; never opened or migrated).',
      });
    }

    const stayingMemoryDirs = [];
    if (!options.includeUserMemory) {
      for (const mb of allMemoryBuckets) stayingMemoryDirs.push(mb.memDir);
      parity.user_memory.discovered = allMemoryBuckets.length;
    } else {
      // Forward-only path encoding matching ONLY the home-directory bucket; decline ambiguous collisions!
      const homeResolved = path.resolve(paths.homeDir);
      const homeReal = safeRealpath(paths.homeDir);
      const homeNormSet = new Set([normalizePathForCompare(homeResolved), normalizePathForCompare(homeReal)]);
      const homeEncodedLowerSet = new Set([
        encodeClaudeProjectPath(homeResolved).toLowerCase(),
        encodeClaudeProjectPath(homeReal).toLowerCase(),
      ]);

      const matchingAllBuckets = projectBuckets.filter((b) => homeEncodedLowerSet.has(b.toLowerCase()));
      const matchingMemBuckets = allMemoryBuckets.filter((mb) => homeEncodedLowerSet.has(mb.bucket.toLowerCase()));

      // Check for ambiguous path-encoding collision against any distinct recorded/explicit project path
      const knownOtherPaths = [];
      if (claudeJson && claudeJson.projects && typeof claudeJson.projects === 'object') {
        knownOtherPaths.push(...Object.keys(claudeJson.projects));
      }
      if (Array.isArray(options.projects)) {
        knownOtherPaths.push(...options.projects);
      }
      let ambiguousCollision = matchingAllBuckets.length > 1;
      let collidingPath = null;
      if (!ambiguousCollision) {
        for (const p of knownOtherPaths) {
          const pNorm = normalizePathForCompare(p);
          const pRealNorm = normalizePathForCompare(safeRealpath(p));
          if (homeNormSet.has(pNorm) || homeNormSet.has(pRealNorm)) continue;
          const encodedOther = encodeClaudeProjectPath(p).toLowerCase();
          if (homeEncodedLowerSet.has(encodedOther)) {
            ambiguousCollision = true;
            collidingPath = p;
            break;
          }
        }
      }

      if (ambiguousCollision && matchingMemBuckets.length > 0) {
        parity.user_memory.collision = true;
        parity.user_memory.discovered = matchingMemBuckets.length;
        warnings.push({
          category: 'user_memory_collision',
          target: claudeProjectsDir,
          message: collidingPath
            ? `Declined --include-user-memory migration due to ambiguous path-encoding collision between home directory (${paths.homeDir}) and project path (${collidingPath}).`
            : `Declined --include-user-memory migration due to ambiguous duplicate home memory buckets (${matchingAllBuckets.join(', ')}).`,
        });
        for (const mb of allMemoryBuckets) stayingMemoryDirs.push(mb.memDir);
      } else {
        const homeMemBucket = matchingMemBuckets.length === 1 ? matchingMemBuckets[0] : null;
        for (const mb of allMemoryBuckets) {
          if (homeMemBucket && mb.bucket === homeMemBucket.bucket) continue;
          // HARD INVARIANT: Repo auto-memory ALWAYS stays behind and is NEVER copied into <repo>/.agents/rules/
          stayingMemoryDirs.push(mb.memDir);
        }

        if (homeMemBucket) {
          const bucketReal = resolveContainedRealpath(projectsDirReal, homeMemBucket.bucketDir);
          const memReal = bucketReal ? resolveContainedRealpath(bucketReal, homeMemBucket.memDir) : null;
          if (!memReal) {
            warnings.push({
              category: 'user_memory_symlink',
              target: homeMemBucket.memDir,
              message: 'Skipped external/escaping symlink for home user memory directory.',
            });
            stayingMemoryDirs.push(homeMemBucket.memDir);
          } else {
            const visitedMemDirs = new Set([bucketReal, memReal]);
            const memFiles = [];
            walkSafeContainedDirectory(
              memReal,
              memReal,
              '',
              memFiles,
              warnings,
              visitedMemDirs,
              'user_memory_symlink',
              'home user memory directory',
              0
            );
            const mdMemFiles = memFiles.filter((mf) => mf.relPath.toLowerCase().endsWith('.md'));
            for (const mf of mdMemFiles) {
              parity.user_memory.discovered += 1;
              const relNoExt = mf.relPath.slice(0, -3);
              const baseSlug = safeSlug(relNoExt);
              const chunkedResult = chunkUserMemoryMarkdown(baseSlug, mf.relPath, readUtf8Safe(mf.source));
              if (chunkedResult.chunked) {
                warnings.push({
                  category: 'user_memory_chunked',
                  target: mf.source,
                  message: `Home user memory "${mf.relPath}" (${chunkedResult.totalBytes} bytes) exceeded ${AGY_RULE_MAX_BYTES} bytes and was chunked cleanly on line boundaries into ${chunkedResult.files.length} claude-user rule files.`,
                });
              }

              flags.needsClaudeUserPlugin = true;
              for (const chunkFile of chunkedResult.files) {
                const chunkRuleBase = chunkFile.filename.slice(0, -3);
                const { slug: finalRuleSlug } = allocateUniqueSlug(chunkRuleBase, usedUserRuleSlugs);
                const st = stageTextFile(
                  path.join(claudeUserPluginDir, 'rules', `${finalRuleSlug}.md`),
                  chunkFile.content,
                  'user_memory',
                  `Migrate machine-local home user memory ${mf.relPath} -> claude-user/rules/${finalRuleSlug}.md`
                );
                if (st === 'unchanged') parity.user_memory.unchanged += 1;
                else parity.user_memory.planned += 1;
              }
            }
          }
        }
      }
    }

    if (stayingMemoryDirs.length > 0) {
      staysBehind.push({
        category: 'private_auto_memory',
        paths: stayingMemoryDirs,
        count: stayingMemoryDirs.length,
        reason: options.includeUserMemory
          ? 'Repository private Claude auto-memory directories stay behind and are NEVER copied into git-tracked <repo>/.agents/rules/.'
          : 'Private Claude auto-memory directories stay behind and are never copied into git-tracked <repo>/.agents/rules/. Pass --include-user-memory to migrate ONLY machine-local home memory into claude-user/rules/.',
      });
    }
  }
}

/**
 * Custom agents (~/.claude/agents/*.md) — opt-in via --include-agents (--agents-mode convert|link)
 */
export function planCustomAgents(ctx) {
  const { agentDecisions, claudeDirReal, claudeUserPluginDir, deferredRepoStayAgents, denySetLower,
    effectiveAgentsMode, existingAgyAgentNames, flags, options, parity, paths, skillReferences, skippedDenied,
    stageJsonArrayPointer, stageTextFile, staysBehind, usedUserAgentSlugs, warnings, youCheck } = ctx;
  const agentsDir = path.join(paths.claudeDir, 'agents');
  const stayingAgentPaths = [...deferredRepoStayAgents];
  if (claudeDirReal && pathExists(agentsDir)) {
    const agentsReal = resolveContainedRealpath(claudeDirReal, agentsDir);
    if (!agentsReal) {
      warnings.push({
        category: 'agent_symlink',
        target: agentsDir,
        message: 'Skipped external/escaping symlink for ~/.claude/agents pointing outside ~/.claude.',
      });
    } else if (isDirectory(agentsReal)) {
      const visitedAgentDirs = new Set([claudeDirReal, agentsReal]);
      const agentFiles = [];
      walkSafeContainedDirectory(
        agentsReal,
        agentsReal,
        '',
        agentFiles,
        warnings,
        visitedAgentDirs,
        'agent_symlink',
        '~/.claude/agents',
        0
      );
      const mdAgentFiles = agentFiles.filter((af) => af.relPath.toLowerCase().endsWith('.md'));

      if (!options.includeAgents) {
        for (const af of mdAgentFiles) {
          parity.agents.discovered += 1;
          stayingAgentPaths.push(af.source);
        }
      } else if (effectiveAgentsMode === 'link') {
        const droppedLowerMap = new Map(AGENT_DROPPED_FIELDS.map((f) => [f.toLowerCase(), f]));
        const foundIgnoredFields = new Set();
        /** @type {string[]} */
        const duplicateAgentExcludes = [];
        let nonDeniedCount = 0;

        for (const af of mdAgentFiles) {
          parity.agents.discovered += 1;
          const relNoExt = af.relPath.slice(0, -3);
          const baseSlug = safeSlug(relNoExt);
          if (isDeniedName(baseSlug, denySetLower)) {
            skippedDenied.push({
              category: 'custom_agent',
              name: relNoExt,
              source: af.source,
              reason: 'Excluded via self-delegation / recursive-import denylist.',
            });
            continue;
          }
          const existingLoc = existingAgyAgentNames ? existingAgyAgentNames.get(baseSlug.toLowerCase()) : null;
          if (existingLoc) {
            duplicateAgentExcludes.push(relNoExt, path.basename(af.relPath));
            staysBehind.push({
              category: 'agent_already_in_agy',
              name: relNoExt,
              source: af.source,
              existing_location: existingLoc,
              reason: `Agent "${relNoExt}" is already natively discovered by AGY in ${existingLoc}; excluded from agents.json to avoid duplicate entries.`,
            });
            continue;
          }
          nonDeniedCount += 1;
          const parsed = parseFrontmatter(readUtf8Safe(af.source));
          for (const key of parsed.keys) {
            const canonical = droppedLowerMap.get(key.toLowerCase());
            if (canonical) foundIgnoredFields.add(canonical);
          }
        }

        if (nonDeniedCount > 0) {
          const posixAgentsDir = toPosixPath(agentsDir);
          const ignoredList =
            foundIgnoredFields.size > 0
              ? [...foundIgnoredFields].sort().join(', ')
              : 'disallowedTools, permissionMode, hooks, mcpServers';
          warnings.push({
            category: 'agent_link_frontmatter',
            target: paths.agentsJsonPath,
            message: `Live-linking ~/.claude/agents via agents.json avoids duplication, but Claude-specific frontmatter keys (${ignoredList}) are ignored by AGY.`,
          });

          const ptrStatus = stageJsonArrayPointer(
            paths.agentsJsonPath,
            agentsDir,
            'custom_agents_link',
            `Register live Claude custom agents directory (${posixAgentsDir}) in agents.json with self-delegation exclude list (zero copy)`,
            'agents_json',
            duplicateAgentExcludes
          );
          if (ptrStatus === 'planned') parity.agents.planned += nonDeniedCount;
          else parity.agents.unchanged += nonDeniedCount;
        }
      } else {
        for (const af of mdAgentFiles) {
          parity.agents.discovered += 1;
          const relNoExt = af.relPath.slice(0, -3);
          const baseSlug = safeSlug(relNoExt);
          if (isDeniedName(baseSlug, denySetLower)) {
            skippedDenied.push({
              category: 'custom_agent',
              name: relNoExt,
              source: af.source,
              reason: 'Excluded via self-delegation / recursive-import denylist.',
            });
            continue;
          }
          const existingLoc = existingAgyAgentNames ? existingAgyAgentNames.get(baseSlug.toLowerCase()) : null;
          if (existingLoc) {
            staysBehind.push({
              category: 'agent_already_in_agy',
              name: relNoExt,
              source: af.source,
              existing_location: existingLoc,
              reason: `Agent "${relNoExt}" is already natively discovered by AGY in ${existingLoc}; skipped copying into claude-user to avoid duplicate entries.`,
            });
            continue;
          }
          const { slug: finalSlug, collided } = allocateUniqueSlug(baseSlug, usedUserAgentSlugs);
          if (collided) {
            warnings.push({
              category: 'agent_collision',
              target: af.source,
              message: `Custom agent "${af.relPath}" collided with "${baseSlug}"; written as agents/${finalSlug}.md.`,
            });
          }
          const converted = convertCustomAgentMarkdown(
            finalSlug,
            readUtf8Safe(af.source),
            af.source,
            warnings,
            youCheck,
            { skillReferences, agentDecisions, category: 'custom_agent' }
          );
          if (!converted) continue;
          flags.needsClaudeUserPlugin = true;
          const st = stageTextFile(
            path.join(claudeUserPluginDir, 'agents', `${finalSlug}.md`),
            converted.agentMd,
            'custom_agent',
            `Translate custom agent ${af.relPath} -> claude-user/agents/${finalSlug}.md`
          );
          if (st === 'unchanged') parity.agents.unchanged += 1;
          else parity.agents.planned += 1;
        }
      }
    }
  }

  if (stayingAgentPaths.length > 0) {
    stayingAgentPaths.sort((a, b) => a.localeCompare(b));
    staysBehind.push({
      category: 'custom_agents',
      paths: stayingAgentPaths,
      count: stayingAgentPaths.length,
      reason:
        'Custom Claude agents stay behind by default because fields such as disallowedTools, permissionMode, hooks, and mcpServers do not translate 1:1 to AGY without lossy behavior. Pass --include-agents (with --agents-mode convert or --agents-mode link) to opt in.',
    });
  }
}
