/**
 * Plans project assets (only with --include-repos): repository CLAUDE.md pointers in
 * AGENTS.md, .claude/rules, .claude/commands and .claude/agents.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  convertCommandMarkdownToSkill,
  convertCustomAgentMarkdown,
  convertRuleToAgyReference,
} from './asset-convert.mjs';
import { AGY_RULE_MAX_BYTES } from './constants.mjs';
import { isBroadDirectory, linkBelowRoot, unsafeDestinationReason } from './destination-guard.mjs';
import { allocateUniqueSlug, hasCircularAgentsReference } from './frontmatter.mjs';
import {
  isDirectory,
  isRegularFile,
  normalizePathForCompare,
  pathExists,
  readUtf8Safe,
  safeRealpath,
  safeSlug,
} from './fs-utils.mjs';
import {
  isDangerousRecordPath,
  isDeniedName,
  resolveContainedDestination,
  resolveContainedRealpath,
  validateCliPath,
} from './path-guard.mjs';
import { walkSafeContainedDirectory } from './plugin-discovery.mjs';

const AGENTS_LINE_CATEGORY = Object.freeze({ claude_md: 'project_claude_md', rule: 'project_claude_rule' });

/**
 * @param {string[]} lines
 * @param {boolean} fileExists
 */
export function agentsMdDetail(lines, fileExists) {
  return fileExists
    ? `Append ${lines.join(', ')} to existing AGENTS.md`
    : `Create AGENTS.md referencing ${lines.join(', ')}`;
}

// Whether two paths name one file, through a symlink or a hard link.
function isSameFile(a, b) {
  try {
    const [left, right] = [a, b].map((file) => fs.statSync(file, { bigint: true }));
    return left.dev === right.dev && left.ino === right.ino && left.ino !== 0n;
  } catch {
    return false;
  }
}

/**
 * Project Assets (ONLY when --include-repos is passed)
 */
export function planProjectAssets(ctx) {
  const { agentsMdAppends, claudeJson, deferredRepoStayAgents, denySetLower, options, parity, paths,
    skippedDenied, stageTextFile, unchangedItems, warnings, youCheck } = ctx;
  const resolvedRepos = [];
  if (options.includeRepos) {
    const rawRepoCandidates = [];
    if (Array.isArray(options.projects) && options.projects.length > 0) {
      for (const p of options.projects) rawRepoCandidates.push({ path: validateCliPath(p, '--project'), explicit: true });
    } else if (claudeJson && claudeJson.projects && typeof claudeJson.projects === 'object') {
      for (const key of Object.keys(claudeJson.projects)) {
        if (isDangerousRecordPath(key)) {
          warnings.push({
            category: 'repos',
            target: key,
            message: 'Skipped ~/.claude.json project path with an unsafe UNC/device form.',
          });
          continue;
        }
        rawRepoCandidates.push({ path: key, explicit: false });
      }
    }

    const seenRepos = new Set();
    for (const candidate of rawRepoCandidates) {
      const resolved = path.resolve(candidate.path);
      const norm = normalizePathForCompare(resolved);
      if (seenRepos.has(norm)) continue;
      seenRepos.add(norm);

      if (!isDirectory(resolved) || !pathExists(path.join(resolved, '.git'))) {
        if (candidate.explicit) {
          warnings.push({
            category: 'repos',
            target: resolved,
            message: 'Skipped --project path because it is not a git repository root (.git not found).',
          });
        }
        continue;
      }
      if (isBroadDirectory(resolved, paths.homeDir)) {
        warnings.push({
          category: 'repos',
          target: resolved,
          message: 'Skipped this repository: migration never writes into the filesystem root, the home directory or a directory that holds it.',
        });
        continue;
      }
      resolvedRepos.push(resolved);
    }

    resolvedRepos.sort((a, b) => a.localeCompare(b));

    for (const repoRoot of resolvedRepos) {
      const repoRootReal = safeRealpath(repoRoot);
      const repoProjectPluginDir = resolveContainedDestination(
        repoRootReal,
        path.join(repoRoot, '.agents', 'plugins', 'claude-project'),
      );
      if (!repoProjectPluginDir) {
        warnings.push({
          category: 'project_containment',
          target: path.join(repoRoot, '.agents'),
          message: 'Skipped project assets because .agents resolves outside the repository root (symlink or junction).',
        });
        continue;
      }
      const projectPluginRefusal = unsafeDestinationReason(
        path.join(repoRootReal, '.agents', 'plugins', 'claude-project'),
        paths,
      );
      if (projectPluginRefusal) {
        warnings.push({
          category: 'project_containment',
          target: path.join(repoRoot, '.agents'),
          message: `Skipped project assets of ${repoRoot}: ${projectPluginRefusal}.`,
        });
        continue;
      }
      let needsRepoProjectPlugin = false;
      const repoAgentsMd = path.join(repoRootReal, 'AGENTS.md');
      const skipAgentsMdItself = (file, refLine) => {
        if (!isSameFile(file, repoAgentsMd)) return false;
        warnings.push({
          category: 'circular_include',
          target: file,
          message: `Skipped ${refLine}: the file and AGENTS.md are the same file.`,
        });
        return true;
      };
      const usedRepoCmdSlugs = new Set();
      const usedRepoRuleSlugs = new Set();
      const usedRepoAgentSlugs = new Set();

      const claudeMdSources = [
        { file: path.join(repoRoot, 'CLAUDE.md'), refLine: '@[CLAUDE.md](CLAUDE.md)', kind: 'claude_md' },
        { file: path.join(repoRoot, '.claude', 'CLAUDE.md'), refLine: '@[.claude/CLAUDE.md](.claude/CLAUDE.md)', kind: 'claude_md' },
      ];

      const linesToEnsure = []; // { refLine, kind: 'claude_md'|'rule' }
      for (const src of claudeMdSources) {
        if (!isRegularFile(src.file)) continue;
        parity.claude_md.discovered += 1;
        if (skipAgentsMdItself(src.file, src.refLine)) continue;
        const content = readUtf8Safe(src.file);
        if (hasCircularAgentsReference(content)) {
          warnings.push({
            category: 'circular_include',
            target: src.file,
            message: `Skipped ${src.refLine}: file already references AGENTS.md (circular-include guard).`,
          });
          continue;
        }
        const byteSize = Buffer.byteLength(content, 'utf8');
        if (byteSize > AGY_RULE_MAX_BYTES) {
          warnings.push({
            category: 'claude_md_size',
            target: src.file,
            message: `${src.file} is ${byteSize} bytes, exceeding AGY 1.4.1+'s ${AGY_RULE_MAX_BYTES}-byte (24 KB) rule limit.`,
          });
        }
        linesToEnsure.push({ refLine: src.refLine, kind: 'claude_md' });
      }

      // Project rules (<repo>/.claude/rules/**/*.md, symlink-contained!)
      const repoRulesDir = path.join(repoRoot, '.claude', 'rules');
      if (pathExists(repoRulesDir)) {
        const repoRulesReal = resolveContainedRealpath(repoRootReal, repoRulesDir);
        if (!repoRulesReal) {
          warnings.push({
            category: 'rule_symlink',
            target: repoRulesDir,
            message: 'Skipped external/escaping symlink for <repo>/.claude/rules pointing outside repository root.',
          });
        } else if (isDirectory(repoRulesReal)) {
          const visitedRepoRuleDirs = new Set([repoRootReal, repoRulesReal]);
          const repoRuleFiles = [];
          walkSafeContainedDirectory(
            repoRulesReal,
            repoRulesReal,
            '',
            repoRuleFiles,
            warnings,
            visitedRepoRuleDirs,
            'rule_symlink',
            '<repo>/.claude/rules'
          );

          for (const rf of repoRuleFiles) {
            if (!rf.relPath.toLowerCase().endsWith('.md')) continue;
            parity.rules.discovered += 1;
            const rawRule = readUtf8Safe(rf.source);
            const relRef = `.claude/rules/${rf.relPath}`;
            const converted = convertRuleToAgyReference(relRef, relRef, rawRule);

            if (converted.byteSize > AGY_RULE_MAX_BYTES) {
              warnings.push({
                category: 'claude_rule_size',
                target: rf.source,
                message: `${rf.source} is ${converted.byteSize} bytes, exceeding AGY 1.4.1+'s ${AGY_RULE_MAX_BYTES}-byte (24 KB) rule limit.`,
              });
            }

            if (converted.isScoped) {
              const relNoExt = rf.relPath.slice(0, -3);
              const baseRuleSlug = `claude-rule-${safeSlug(relNoExt.replace(/\//g, '-'))}`;
              const { slug: finalRuleSlug, collided } = allocateUniqueSlug(baseRuleSlug, usedRepoRuleSlugs);
              if (collided) {
                warnings.push({
                  category: 'rule_collision',
                  target: rf.source,
                  message: `Project rule "${rf.relPath}" collided with "${baseRuleSlug}"; written as ${finalRuleSlug}.md.`,
                });
              }
              needsRepoProjectPlugin = true;
              const st = stageTextFile(
                path.join(repoProjectPluginDir, 'rules', `${finalRuleSlug}.md`),
                converted.ruleMd,
                'project_claude_rule',
                `Create glob-scoped project rule (${converted.globs.join(', ')}) referencing ${relRef}`
              );
              if (st === 'unchanged') parity.rules.unchanged += 1;
              else parity.rules.planned += 1;
            } else {
              if (converted.hasCircularRef) {
                warnings.push({
                  category: 'circular_include',
                  target: rf.source,
                  message: `Skipped @[${relRef}](${relRef}): rule file already references AGENTS.md (circular-include guard).`,
                });
                continue;
              }
              if (skipAgentsMdItself(rf.source, `@[${relRef}](${relRef})`)) continue;
              linesToEnsure.push({ refLine: `@[${relRef}](${relRef})`, kind: 'rule' });
            }
          }
        }
      }

      if (linesToEnsure.length > 0) {
        const agentsMdPath = resolveContainedDestination(repoRootReal, path.join(repoRoot, 'AGENTS.md'));
        if (!agentsMdPath) {
          warnings.push({
            category: 'project_containment',
            target: path.join(repoRoot, 'AGENTS.md'),
            message: 'Skipped AGENTS.md updates because the file resolves outside the repository root (symlink or junction).',
          });
        } else if (linkBelowRoot(repoRootReal, repoAgentsMd)) {
          warnings.push({
            category: 'project_containment',
            target: path.join(repoRoot, 'AGENTS.md'),
            message: `Skipped AGENTS.md updates because AGENTS.md is a link, which migration does not write through. Add ${linesToEnsure.map((item) => item.refLine).join(', ')} by hand where AGY should read it.`,
          });
        } else {
        const agentsExists = isRegularFile(agentsMdPath);
        const existingLines = new Set();
        if (agentsExists) {
          const existingText = readUtf8Safe(agentsMdPath);
          for (const line of existingText.split(/\r?\n/)) {
            existingLines.add(line.trim());
          }
        }

        const missingItems = linesToEnsure.filter((item) => !existingLines.has(item.refLine.trim()));
        const unchangedItemsForRepo = linesToEnsure.filter((item) => existingLines.has(item.refLine.trim()));
        for (const item of unchangedItemsForRepo) {
          if (item.kind === 'rule') parity.rules.unchanged += 1;
          else parity.claude_md.unchanged += 1;
        }
        for (const item of missingItems) {
          if (item.kind === 'rule') parity.rules.planned += 1;
          else parity.claude_md.planned += 1;
        }

        const missingLines = missingItems.map((item) => item.refLine);
        if (missingLines.length === 0) {
          for (const kind of new Set(unchangedItemsForRepo.map((item) => item.kind))) {
            unchangedItems.push({
              category: AGENTS_LINE_CATEGORY[kind],
              target: agentsMdPath,
              detail: `AGENTS.md already references all project ${kind === 'rule' ? 'always-on rule' : 'CLAUDE.md'} files`,
            });
          }
        } else {
          agentsMdAppends.push({
            path: path.resolve(agentsMdPath),
            lines: missingLines,
            create_if_missing: !agentsExists,
            line_categories: missingItems.map((item) => AGENTS_LINE_CATEGORY[item.kind]),
            category: AGENTS_LINE_CATEGORY[missingItems[0].kind],
            detail: agentsMdDetail(missingLines, agentsExists),
          });
        }
        }
      }

      // Project Slash Commands (<repo>/.claude/commands/**/*.md -> <repo>/.agents/plugins/claude-project/skills/<slug>/SKILL.md)
      const repoCommandsDir = path.join(repoRoot, '.claude', 'commands');
      if (pathExists(repoCommandsDir)) {
        const repoCommandsReal = resolveContainedRealpath(repoRootReal, repoCommandsDir);
        if (!repoCommandsReal) {
          warnings.push({
            category: 'command_symlink',
            target: repoCommandsDir,
            message: 'Skipped external/escaping symlink for <repo>/.claude/commands pointing outside repository root.',
          });
        } else if (isDirectory(repoCommandsReal)) {
          const visitedRepoCmdDirs = new Set([repoRootReal, repoCommandsReal]);
          const repoCmdFiles = [];
          walkSafeContainedDirectory(
            repoCommandsReal,
            repoCommandsReal,
            '',
            repoCmdFiles,
            warnings,
            visitedRepoCmdDirs,
            'command_symlink',
            '<repo>/.claude/commands'
          );

          for (const cf of repoCmdFiles) {
            if (!cf.relPath.toLowerCase().endsWith('.md')) continue;
            parity.commands.discovered += 1;
            const cmdRelNoExt = cf.relPath.slice(0, -3);
            const rawSlug = safeSlug(cmdRelNoExt.replace(/\//g, '-'));
            const baseSlug = `cmd-${rawSlug}`;

            if (isDeniedName(rawSlug, denySetLower) || isDeniedName(baseSlug, denySetLower)) {
              skippedDenied.push({
                category: 'project_command',
                name: cmdRelNoExt,
                source: cf.source,
                reason: 'Excluded via self-delegation / recursive-import denylist.',
              });
              continue;
            }

            const { slug: finalSlug, collided } = allocateUniqueSlug(baseSlug, usedRepoCmdSlugs);
            if (collided) {
              warnings.push({
                category: 'project_command_collision',
                target: cf.source,
                message: `Project command "${cmdRelNoExt}" collided with "${baseSlug}"; migrated as skills/${finalSlug}/SKILL.md.`,
              });
            }

            const converted = convertCommandMarkdownToSkill(finalSlug, cmdRelNoExt, readUtf8Safe(cf.source));
            if (converted.ignoredKeys.length > 0) {
              warnings.push({
                category: 'project_command_frontmatter',
                target: cf.source,
                message: `Converted project command "${cmdRelNoExt}" dropped Claude-only frontmatter: ${converted.ignoredKeys.join(', ')}.`,
              });
            }
            if (converted.usesArguments) {
              warnings.push({
                category: 'project_command_syntax',
                target: cf.source,
                message: `Converted project command "${cmdRelNoExt}" references Claude $ARGUMENTS/$1 placeholders; note blockquote added.`,
              });
            }

            needsRepoProjectPlugin = true;
            const st = stageTextFile(
              path.join(repoProjectPluginDir, 'skills', finalSlug, 'SKILL.md'),
              converted.skillMd,
              'project_command',
              `Convert project command ${cf.relPath} -> claude-project/skills/${finalSlug}/SKILL.md`
            );
            if (st === 'unchanged') parity.commands.unchanged += 1;
            else parity.commands.planned += 1;
          }
        }
      }

      // Project Custom Agents (<repo>/.claude/agents/*.md -> <repo>/.agents/plugins/claude-project/agents/<slug>.md when --include-agents)
      const repoAgentsDir = path.join(repoRoot, '.claude', 'agents');
      if (pathExists(repoAgentsDir)) {
        const repoAgentsReal = resolveContainedRealpath(repoRootReal, repoAgentsDir);
        if (!repoAgentsReal) {
          warnings.push({
            category: 'agent_symlink',
            target: repoAgentsDir,
            message: 'Skipped external/escaping symlink for <repo>/.claude/agents pointing outside repository root.',
          });
        } else if (isDirectory(repoAgentsReal)) {
          const visitedRepoAgentDirs = new Set([repoRootReal, repoAgentsReal]);
          const repoAgentFiles = [];
          walkSafeContainedDirectory(
            repoAgentsReal,
            repoAgentsReal,
            '',
            repoAgentFiles,
            warnings,
            visitedRepoAgentDirs,
            'agent_symlink',
            '<repo>/.claude/agents',
            0
          );

          const mdAgentFiles = repoAgentFiles.filter((af) => af.relPath.toLowerCase().endsWith('.md'));
          for (const af of mdAgentFiles) {
            parity.agents.discovered += 1;
            if (!options.includeAgents) {
              deferredRepoStayAgents.push(af.source);
              continue;
            }
            const relNoExt = af.relPath.slice(0, -3);
            const baseSlug = safeSlug(relNoExt);
            if (isDeniedName(baseSlug, denySetLower)) {
              skippedDenied.push({
                category: 'project_agent',
                name: relNoExt,
                source: af.source,
                reason: 'Excluded via self-delegation / recursive-import denylist.',
              });
              continue;
            }
            const { slug: finalSlug, collided } = allocateUniqueSlug(baseSlug, usedRepoAgentSlugs);
            if (collided) {
              warnings.push({
                category: 'agent_collision',
                target: af.source,
                message: `Project agent "${af.relPath}" collided with "${baseSlug}"; written as agents/${finalSlug}.md.`,
              });
            }
            const converted = convertCustomAgentMarkdown(finalSlug, readUtf8Safe(af.source), af.source, warnings, youCheck);
            if (!converted) continue;
            needsRepoProjectPlugin = true;
            const st = stageTextFile(
              path.join(repoProjectPluginDir, 'agents', `${finalSlug}.md`),
              converted.agentMd,
              'project_agent',
              `Translate project custom agent ${af.relPath} -> claude-project/agents/${finalSlug}.md`
            );
            if (st === 'unchanged') parity.agents.unchanged += 1;
            else parity.agents.planned += 1;
          }
        }
      }

      if (needsRepoProjectPlugin) {
        stageTextFile(
          path.join(repoProjectPluginDir, 'plugin.json'),
          `${JSON.stringify({ name: 'claude-project' }, null, 2)}\n`,
          'claude_project_plugin',
          `Create isolated repo-scoped claude-project plugin manifest in ${repoRoot}`
        );
      }
    }
  }
  return { resolvedRepos };
}
