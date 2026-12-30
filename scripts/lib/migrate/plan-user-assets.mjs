/**
 * Plans standalone user assets: ~/.claude/skills, ~/.claude/commands,
 * ~/.claude/CLAUDE.md and ~/.claude/rules.
 */

import fs from 'node:fs';
import path from 'node:path';

import { convertCommandMarkdownToSkill, convertRuleToAgyReference } from './asset-convert.mjs';
import { AGY_RULE_MAX_BYTES } from './constants.mjs';
import {
  allocateUniqueSlug,
  extractYamlScalar,
  findClaudeOnlyFrontmatterKeys,
  parseFrontmatter,
} from './frontmatter.mjs';
import {
  isDirectory,
  isRegularFile,
  isSameCopy,
  pathExists,
  readUtf8Safe,
  safeSlug,
  sha256Hex,
  toPosixPath,
} from './fs-utils.mjs';
import { isDeniedName, resolveContainedRealpath } from './path-guard.mjs';
import { walkSafeContainedDirectory } from './plugin-discovery.mjs';

/**
 * Standalone Skills (~/.claude/skills/) -> live entry in skills.json
 */
export function planStandaloneSkills(ctx) {
  const { claudeDirReal, claudeUserPluginDir, copiedPluginFiles, denySetLower, existingAgySkillNames, flags,
    knownSkillNames, parity, paths, skippedDenied, stageJsonArrayPointer, staysBehind, unchangedFiles,
    unchangedItems, useJsonRegistry, warnings } = ctx;
  const claudeSkillsDir = path.join(paths.claudeDir, 'skills');
  if (isDirectory(claudeSkillsDir)) {
    const posixSkillsDir = toPosixPath(claudeSkillsDir);
    let childEntries = [];
    try {
      childEntries = fs.readdirSync(claudeSkillsDir).sort();
    } catch {
      childEntries = [];
    }
    /** @type {Set<string>} */
    const duplicateNames = new Set();
    let eligibleCount = 0;

    for (const entryName of childEntries) {
      const entryPath = path.join(claudeSkillsDir, entryName);
      if (!isDirectory(entryPath)) continue;
      if (!claudeDirReal || !resolveContainedRealpath(claudeDirReal, entryPath)) {
        warnings.push({
          category: 'skill_symlink',
          target: entryPath,
          message: 'Skipped skill directory resolving outside ~/.claude.',
        });
        continue;
      }
      parity.skills.discovered += 1;

      if (isDeniedName(entryName, denySetLower)) {
        skippedDenied.push({
          category: 'standalone_skill',
          name: entryName,
          source: entryPath,
          reason: 'Excluded via self-delegation / recursive-import denylist.',
        });
        continue;
      }

      const skillMdPath = path.join(entryPath, 'SKILL.md');
      if (isRegularFile(skillMdPath)) {
        if (knownSkillNames) knownSkillNames.add(entryName.toLowerCase());
        const parsedFm = parseFrontmatter(readUtf8Safe(skillMdPath));
        const fmName = extractYamlScalar(parsedFm, 'name');
        const existingLoc = existingAgySkillNames
          ? (existingAgySkillNames.get(entryName.toLowerCase())
            || (fmName ? existingAgySkillNames.get(fmName.trim().toLowerCase()) : null))
          : null;
        if (existingLoc) {
          duplicateNames.add(entryName);
          if (staysBehind) {
            staysBehind.push({
              category: 'skill_already_in_agy',
              name: entryName,
              source: entryPath,
              existing_location: existingLoc,
              reason: `Skill "${entryName}" is already natively discovered by AGY in ${existingLoc}; skipped copying into claude-user to avoid duplicate entries.`,
            });
          }
          continue;
        }
        eligibleCount += 1;
        const ignoredKeys = findClaudeOnlyFrontmatterKeys(parsedFm);
        if (ignoredKeys.length > 0) {
          warnings.push({
            category: 'skill_frontmatter',
            target: skillMdPath,
            message: `Skill "${entryName}" uses Claude-only frontmatter ignored by AGY: ${ignoredKeys.join(', ')}.`,
          });
        }
      }
    }

    if (useJsonRegistry) {
      if (eligibleCount > 0) {
        // Deduplicate against existing ~/.gemini/config/skills.json entries
        const ptrStatus = stageJsonArrayPointer(
          paths.skillsJsonPath,
          claudeSkillsDir,
          'standalone_skills',
          `Register live Claude skills directory (${posixSkillsDir}) in skills.json with self-delegation exclude list`,
          'skills_json',
          [...duplicateNames]
        );
        if (ptrStatus === 'planned') parity.skills.planned += 1;
        else parity.skills.unchanged += 1;
      }
    } else {
      const skillsRootReal = claudeDirReal ? resolveContainedRealpath(claudeDirReal, claudeSkillsDir) : null;
      if (!skillsRootReal) {
        warnings.push({
          category: 'skill_symlink',
          target: claudeSkillsDir,
          message: 'Skipped ~/.claude/skills because it resolves outside ~/.claude.',
        });
        childEntries = [];
      }
      for (const entryName of childEntries) {
        const entryPath = path.join(claudeSkillsDir, entryName);
        if (!isDirectory(entryPath) || isDeniedName(entryName, denySetLower)) continue;
        if (duplicateNames.has(entryName)) continue;
        if (!isRegularFile(path.join(entryPath, 'SKILL.md'))) {
          warnings.push({
            category: 'skill_missing_manifest',
            target: entryPath,
            message: `Skill "${entryName}" has no SKILL.md and was not copied into claude-user.`,
          });
          continue;
        }
        const entryReal = resolveContainedRealpath(skillsRootReal, entryPath);
        if (!entryReal) {
          warnings.push({
            category: 'skill_symlink',
            target: entryPath,
            message: 'Skipped skill directory resolving outside ~/.claude/skills.',
          });
          continue;
        }
        const visited = new Set([entryReal]);
        const skillFiles = [];
        walkSafeContainedDirectory(
          entryReal,
          entryReal,
          '',
          skillFiles,
          warnings,
          visited,
          'skill_symlink',
          `skill "${entryName}"`,
        );
        let skillPlanned = false;
        for (const sf of skillFiles) {
          const buf = fs.readFileSync(sf.source);
          const hash = sha256Hex(buf);
          const targetResolved = path.join(claudeUserPluginDir, 'skills', entryName, ...sf.relPath.split('/'));
          if (isSameCopy(targetResolved, sf.source, hash)) {
            unchangedItems.push({
              category: 'standalone_skill',
              target: targetResolved,
              detail: `Standalone skill file ${entryName}/${sf.relPath} already up to date`,
            });
            unchangedFiles.push({ target: targetResolved, category: 'standalone_skill', sha256: hash });
            continue;
          }
          copiedPluginFiles.push({
            source: sf.source,
            target: targetResolved,
            sha256: hash,
            category: 'standalone_skill',
            detail: `Copy standalone skill ${entryName}/${sf.relPath} into claude-user`,
          });
          skillPlanned = true;
        }
        flags.needsClaudeUserPlugin = true;
        if (skillPlanned) parity.skills.planned += 1;
        else parity.skills.unchanged += 1;
      }
    }
  }
}

// Standalone slash commands (~/.claude/commands/**/*.md) become claude-user skills.
export function planUserCommands(ctx) {
  const { claudeDirReal, claudeUserPluginDir, denySetLower, flags, knownSkillNames, parity, paths,
    skippedDenied, stageTextFile, usedUserCmdSlugs, warnings } = ctx;
  const userCommandsDir = path.join(paths.claudeDir, 'commands');
  if (claudeDirReal && pathExists(userCommandsDir)) {
    const commandsReal = resolveContainedRealpath(claudeDirReal, userCommandsDir);
    if (!commandsReal) {
      warnings.push({
        category: 'command_symlink',
        target: userCommandsDir,
        message: 'Skipped external/escaping symlink for ~/.claude/commands pointing outside ~/.claude.',
      });
    } else if (isDirectory(commandsReal)) {
      const visitedCmdDirs = new Set([claudeDirReal, commandsReal]);
      const cmdFiles = [];
      walkSafeContainedDirectory(
        commandsReal,
        commandsReal,
        '',
        cmdFiles,
        warnings,
        visitedCmdDirs,
        'command_symlink',
        '~/.claude/commands'
      );

      for (const cf of cmdFiles) {
        if (!cf.relPath.toLowerCase().endsWith('.md')) continue;
        parity.commands.discovered += 1;
        const cmdRelNoExt = cf.relPath.slice(0, -3);
        const rawSlug = safeSlug(cmdRelNoExt.replace(/\//g, '-'));
        const baseSlug = `cmd-${rawSlug}`;

        if (isDeniedName(rawSlug, denySetLower) || isDeniedName(baseSlug, denySetLower)) {
          skippedDenied.push({
            category: 'standalone_command',
            name: cmdRelNoExt,
            source: cf.source,
            reason: 'Excluded via self-delegation / recursive-import denylist.',
          });
          continue;
        }

        const { slug: finalSlug, collided } = allocateUniqueSlug(baseSlug, usedUserCmdSlugs);
        if (knownSkillNames) {
          knownSkillNames.add(finalSlug.toLowerCase());
          knownSkillNames.add(rawSlug.toLowerCase());
        }
        if (collided) {
          warnings.push({
            category: 'standalone_command_collision',
            target: cf.source,
            message: `Standalone command "${cmdRelNoExt}" collided with "${baseSlug}"; migrated as skills/${finalSlug}/SKILL.md.`,
          });
        }

        const converted = convertCommandMarkdownToSkill(finalSlug, cmdRelNoExt, readUtf8Safe(cf.source));
        if (converted.ignoredKeys.length > 0) {
          warnings.push({
            category: 'standalone_command_frontmatter',
            target: cf.source,
            message: `Converted standalone command "${cmdRelNoExt}" dropped Claude-only frontmatter: ${converted.ignoredKeys.join(', ')}.`,
          });
        }
        if (converted.usesArguments) {
          warnings.push({
            category: 'standalone_command_syntax',
            target: cf.source,
            message: `Converted standalone command "${cmdRelNoExt}" references Claude $ARGUMENTS/$1 placeholders; note blockquote added.`,
          });
        }

        flags.needsClaudeUserPlugin = true;
        const st = stageTextFile(
          path.join(claudeUserPluginDir, 'skills', finalSlug, 'SKILL.md'),
          converted.skillMd,
          'standalone_command',
          `Convert standalone command ${cf.relPath} -> claude-user/skills/${finalSlug}/SKILL.md`
        );
        if (st === 'unchanged') parity.commands.unchanged += 1;
        else parity.commands.planned += 1;
      }
    }
  }
}

/**
 * User Global CLAUDE.md (~/.claude/CLAUDE.md)
 */
export function planUserClaudeMd(ctx) {
  const { claudeUserPluginDir, flags, parity, paths, stageTextFile, warnings } = ctx;
  const globalClaudeMdPath = path.join(paths.claudeDir, 'CLAUDE.md');
  if (isRegularFile(globalClaudeMdPath)) {
    parity.claude_md.discovered += 1;
    const content = readUtf8Safe(globalClaudeMdPath);
    const byteSize = Buffer.byteLength(content, 'utf8');
    if (byteSize > AGY_RULE_MAX_BYTES) {
      warnings.push({
        category: 'claude_md_size',
        target: globalClaudeMdPath,
        message: `~/.claude/CLAUDE.md is ${byteSize} bytes, exceeding AGY 1.4.1+'s ${AGY_RULE_MAX_BYTES}-byte (24 KB) rule limit; content may be truncated.`,
      });
    }

    flags.needsClaudeUserPlugin = true;
    const ruleContent = [
      '---',
      'trigger: always_on',
      '---',
      '@[Claude Code user memory](~/.claude/CLAUDE.md)',
      '',
    ].join('\n');
    const st = stageTextFile(
      path.join(claudeUserPluginDir, 'rules', 'claude-user-memory.md'),
      ruleContent,
      'user_claude_md',
      'Create always_on rule referencing ~/.claude/CLAUDE.md'
    );
    if (st === 'unchanged') parity.claude_md.unchanged += 1;
    else parity.claude_md.planned += 1;
  }
}

// User Claude rules (~/.claude/rules/**/*.md) become live claude-user rule pointers.
export function planUserRules(ctx) {
  const { claudeDirReal, claudeUserPluginDir, flags, parity, paths, stageTextFile,
    usedUserRuleSlugs, warnings } = ctx;
  const userRulesDir = path.join(paths.claudeDir, 'rules');
  if (claudeDirReal && pathExists(userRulesDir)) {
    const rulesReal = resolveContainedRealpath(claudeDirReal, userRulesDir);
    if (!rulesReal) {
      warnings.push({
        category: 'rule_symlink',
        target: userRulesDir,
        message: 'Skipped external/escaping symlink for ~/.claude/rules pointing outside ~/.claude.',
      });
    } else if (isDirectory(rulesReal)) {
      const visitedRuleDirs = new Set([claudeDirReal, rulesReal]);
      const ruleFiles = [];
      walkSafeContainedDirectory(
        rulesReal,
        rulesReal,
        '',
        ruleFiles,
        warnings,
        visitedRuleDirs,
        'rule_symlink',
        '~/.claude/rules'
      );

      for (const rf of ruleFiles) {
        if (!rf.relPath.toLowerCase().endsWith('.md')) continue;
        parity.rules.discovered += 1;
        const relNoExt = rf.relPath.slice(0, -3);
        const baseRuleSlug = `claude-rule-${safeSlug(relNoExt.replace(/\//g, '-'))}`;
        const { slug: finalRuleSlug, collided } = allocateUniqueSlug(baseRuleSlug, usedUserRuleSlugs);
        if (collided) {
          warnings.push({
            category: 'rule_collision',
            target: rf.source,
            message: `User rule "${rf.relPath}" collided with "${baseRuleSlug}"; written as ${finalRuleSlug}.md.`,
          });
        }

        const converted = convertRuleToAgyReference(
          `Claude rule ${rf.relPath}`,
          `~/.claude/rules/${rf.relPath}`,
          readUtf8Safe(rf.source)
        );
        if (converted.byteSize > AGY_RULE_MAX_BYTES) {
          warnings.push({
            category: 'claude_rule_size',
            target: rf.source,
            message: `~/.claude/rules/${rf.relPath} is ${converted.byteSize} bytes, exceeding AGY 1.4.1+'s ${AGY_RULE_MAX_BYTES}-byte (24 KB) rule limit; content may be truncated.`,
          });
        }

        flags.needsClaudeUserPlugin = true;
        const st = stageTextFile(
          path.join(claudeUserPluginDir, 'rules', `${finalRuleSlug}.md`),
          converted.ruleMd,
          'user_claude_rule',
          converted.isScoped
            ? `Create glob-scoped rule (${converted.globs.join(', ')}) referencing ~/.claude/rules/${rf.relPath}`
            : `Create always_on rule referencing ~/.claude/rules/${rf.relPath}`
        );
        if (st === 'unchanged') parity.rules.unchanged += 1;
        else parity.rules.planned += 1;
      }
    }
  }
}
