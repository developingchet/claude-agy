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
import {
  AGY_RULE_MAX_BYTES,
  CLAUDE_PROJECT_PLUGIN_DESCRIPTION,
  CLAUDE_PROJECT_PLUGIN_DISPLAY_NAME,
} from './constants.mjs';
import { isBroadDirectory, linkBelowRoot, unsafeDestinationReason } from './destination-guard.mjs';
import {
  allocateUniqueSlug,
  findClaudeOnlyFrontmatterKeys,
  hasCircularAgentsReference,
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
} from './fs-utils.mjs';
import { runGitSync } from '../git-snapshot.mjs';
import { convertHooksObject, createHookBridge, stageHookBridgeFiles } from './hooks.mjs';
import { collectMcpPreToolUseMatchers } from '../policy/compile-agy.mjs';
import { loadManifest, manifestIntegrity } from './manifest.mjs';
import {
  isDangerousRecordPath,
  isDeniedName,
  resolveContainedDestination,
  resolveContainedRealpath,
  validateCliPath,
} from './path-guard.mjs';
import { stageAgyPluginManifest } from './plugin-manifest.mjs';
import { walkSafeContainedDirectory } from './plugin-discovery.mjs';
import { isIgnoredByGit } from './workspace-mcp.mjs';

const AGENTS_LINE_CATEGORY = Object.freeze({ claude_md: 'project_claude_md', rule: 'project_claude_rule' });
const NESTED_SCAN_SKIP_DIRS = new Set(['.git', 'node_modules', '.agents', '.serena', '.claude']);

/**
 * Add one repository-relative path from a git file listing to the nested
 * instruction lists. Symlinked instruction files are reported, not followed;
 * paths in the directories the scan skips and root CLAUDE.md are ignored.
 * @param {string} relPath
 * @param {string} repoRootReal
 * @param {object[]} warnings
 * @param {object[]} nested
 * @param {object[]} local
 */
function addNestedClaudeCandidate(relPath, repoRootReal, warnings, nested, local) {
  const rel = String(relPath).replace(/\\/g, '/');
  if (!rel || rel.endsWith('/')) return;
  const parts = rel.split('/');
  if (parts.slice(0, -1).some((segment) => NESTED_SCAN_SKIP_DIRS.has(segment))) return;
  const name = parts[parts.length - 1];
  if (name !== 'CLAUDE.md' && name !== 'CLAUDE.local.md') return;
  const full = path.join(repoRootReal, ...parts);
  let lstat;
  try {
    lstat = fs.lstatSync(full);
  } catch {
    return;
  }
  if (lstat.isSymbolicLink()) {
    warnings.push({
      category: 'claude_md_symlink',
      target: full,
      message: `Skipped ${rel}: it is a symbolic link or junction.`,
    });
    return;
  }
  if (!lstat.isFile()) return;
  if (!resolveContainedRealpath(repoRootReal, full)) {
    warnings.push({
      category: 'claude_md_symlink',
      target: full,
      message: `Skipped ${rel}: its path resolves outside the repository root or through a link.`,
    });
    return;
  }
  if (name === 'CLAUDE.md') {
    if (parts.length === 1) return;
    nested.push({ source: full, relPosix: rel });
  } else {
    local.push({ source: full, relPosix: rel });
  }
}

/**
 * Filesystem walk for repositories where git cannot list files (for example
 * tests with a bare .git directory). Git repositories use two batched
 * ls-files calls instead, so ignored directories are neither walked nor
 * checked with one process per directory.
 * @param {string} repoRootReal
 * @param {object[]} warnings
 */
function walkNestedClaudeInstructionFiles(repoRootReal, warnings) {
  const nested = [];
  const local = [];
  /** @type {Array<{ dir: string, rel: string }>} */
  const stack = [{ dir: repoRootReal, rel: '' }];
  while (stack.length > 0) {
    const frame = stack.pop();
    if (!frame) break;
    const { dir, rel } = frame;
    let entries;
    try {
      entries = fs.readdirSync(dir).sort();
    } catch {
      continue;
    }
    for (const name of entries) {
      const full = path.join(dir, name);
      const relNext = rel ? `${rel}/${name}` : name;
      const isInstructionName = name === 'CLAUDE.md' || name === 'CLAUDE.local.md';
      let lstat;
      try {
        lstat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (lstat.isSymbolicLink()) {
        if (isInstructionName) {
          warnings.push({
            category: 'claude_md_symlink',
            target: full,
            message: `Skipped ${relNext}: it is a symbolic link or junction.`,
          });
        }
        continue;
      }
      if (lstat.isDirectory()) {
        if (NESTED_SCAN_SKIP_DIRS.has(name)) continue;
        stack.push({ dir: full, rel: relNext });
        continue;
      }
      if (!lstat.isFile()) continue;
      if (name === 'CLAUDE.md') {
        if (rel === '') continue;
        nested.push({ source: full, relPosix: relNext });
      } else if (name === 'CLAUDE.local.md') {
        local.push({ source: full, relPosix: relNext });
      }
    }
  }
  nested.sort((a, b) => a.relPosix.localeCompare(b.relPosix));
  local.sort((a, b) => a.relPosix.localeCompare(b.relPosix));
  return { nested, local };
}

/**
 * Nested CLAUDE.md and CLAUDE.local.md files below a repository root. The
 * repository-root CLAUDE.md is handled separately; symlinked instruction files
 * are reported, not followed. In a git work tree one batched listing finds
 * tracked and untracked non-ignored instruction files, and one finds ignored
 * CLAUDE.local.md files outside ignored directories; a non-git repository uses
 * the filesystem walk.
 * @param {string} repoRoot
 * @param {string} repoRootReal
 * @param {object[]} warnings
 */
function discoverNestedClaudeInstructionFiles(repoRoot, repoRootReal, warnings) {
  const probe = runGitSync(repoRoot, ['rev-parse', '--is-inside-work-tree'], process.env);
  if (probe.status === 0 && String(probe.stdout || '').trim() === 'true') {
    const listed = runGitSync(repoRoot, [
      'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
      'CLAUDE.md', 'CLAUDE.local.md', ':(glob)**/CLAUDE.md', ':(glob)**/CLAUDE.local.md',
    ], process.env);
    if (listed.status === 0) {
      const ignored = runGitSync(repoRoot, [
        'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory', '--',
        'CLAUDE.local.md', ':(glob)**/CLAUDE.local.md',
      ], process.env);
      const paths = new Set();
      for (const output of [listed.stdout, ignored.status === 0 ? ignored.stdout : '']) {
        for (const entry of String(output || '').split('\0')) {
          if (entry) paths.add(entry);
        }
      }
      const nested = [];
      const local = [];
      for (const rel of [...paths].sort()) {
        addNestedClaudeCandidate(rel, repoRootReal, warnings, nested, local);
      }
      nested.sort((a, b) => a.relPosix.localeCompare(b.relPosix));
      local.sort((a, b) => a.relPosix.localeCompare(b.relPosix));
      return { nested, local };
    }
  }
  return walkNestedClaudeInstructionFiles(repoRootReal, warnings);
}
/**
 * Hook sources in a repository's .claude/settings.json and, unless it is
 * gitignored, .claude/settings.local.json. Gitignored local settings hold
 * machine-local hooks and are reported instead of copied into the repository.
 * @param {string} repoRoot
 * @param {string} repoRootReal
 * @param {object[]} warnings
 * @param {object[]} youCheck
 */
function collectRepoHookSources(repoRoot, repoRootReal, warnings, youCheck) {
  const sources = [];
  for (const relName of ['settings.json', 'settings.local.json']) {
    const filePath = path.join(repoRoot, '.claude', relName);
    const relFromRepo = `.claude/${relName}`;
    if (!pathExists(filePath)) continue;
    const contained = resolveContainedRealpath(repoRootReal, filePath);
    if (!contained || !isRegularFile(contained)) continue;
    const parsed = readJsonSafe(contained);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) continue;
    const hooks = parsed.data.hooks;
    if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) continue;
    if (Object.keys(hooks).length === 0) continue;
    if (relName === 'settings.local.json' && isIgnoredByGit(repoRoot, relFromRepo)) {
      const item = {
        category: 'project_hooks_local',
        target: filePath,
        message: `Hooks in ${relFromRepo} stay behind: the file is gitignored, so its hooks are local to this machine and are not copied into the repository's claude-project plugin. Port them into your own AGY hooks by hand if you want them in AGY.`,
      };
      warnings.push(item);
      youCheck.push({ ...item });
      continue;
    }
    sources.push({ source: relFromRepo, hooks });
  }
  return sources;
}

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
  const { agentDecisions, agentsMdAppends, claudeJson, copiedPluginFiles, deferredRepoStayAgents, denySetLower,
    expectedAgentsMdLines, guardedMcpMatchers, knownSkillNames, options, parity, paths, skillReferences,
    skippedDenied, stageTextFile, staysBehind, unchangedFiles, unchangedItems, warnings, youCheck } = ctx;
  const resolvedRepos = [];
  if (options.includeRepos) {
    const rawRepoCandidates = [];
    const hasRegisterProject = Array.isArray(options.registerProjects) && options.registerProjects.length > 0;
    if (hasRegisterProject) {
      try {
        const manifest = loadManifest(paths);
        if (manifestIntegrity(manifest).status === 'verified'
          && manifest.migration_options && Array.isArray(manifest.migration_options.projects)) {
          for (const p of manifest.migration_options.projects) {
            if (typeof p !== 'string' || !p.trim()) continue;
            try {
              rawRepoCandidates.push({ path: validateCliPath(p, 'recorded project'), explicit: false });
            } catch (err) {
              warnings.push({
                category: 'repos',
                target: p,
                message: `Skipped recorded project path: ${err instanceof Error ? err.message : String(err)}`,
              });
            }
          }
        }
      } catch {
        // An unreadable manifest refuses an apply later; the dry-run still
        // plans the projects named on this command line.
      }
    }
    if ((Array.isArray(options.projects) && options.projects.length > 0) || hasRegisterProject) {
      for (const p of options.projects || []) rawRepoCandidates.push({ path: validateCliPath(p, '--project'), explicit: true });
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

      // Nested CLAUDE.md files become glob-scoped rules; CLAUDE.local.md is
      // wired only into a gitignored target, because it stays local.
      const nestedClaude = discoverNestedClaudeInstructionFiles(repoRoot, repoRootReal, warnings);
      for (const nestedMd of nestedClaude.nested) {
        parity.claude_md.discovered += 1;
        if (skipAgentsMdItself(nestedMd.source, nestedMd.relPosix)) continue;
        const content = readUtf8Safe(nestedMd.source);
        if (hasCircularAgentsReference(content)) {
          warnings.push({
            category: 'circular_include',
            target: nestedMd.source,
            message: `Skipped nested ${nestedMd.relPosix}: file already references AGENTS.md (circular-include guard).`,
          });
          continue;
        }
        const relDir = path.posix.dirname(nestedMd.relPosix);
        const globs = [`${relDir}/**`];
        const converted = convertRuleToAgyReference(nestedMd.relPosix, nestedMd.relPosix, content, { globs });
        if (converted.byteSize > AGY_RULE_MAX_BYTES) {
          warnings.push({
            category: 'claude_md_size',
            target: nestedMd.source,
            message: `${nestedMd.source} is ${converted.byteSize} bytes, exceeding AGY 1.4.1+'s ${AGY_RULE_MAX_BYTES}-byte (24 KB) rule limit.`,
          });
        }
        const baseRuleSlug = `claude-md-${safeSlug(relDir.replace(/\//g, '-'))}`;
        const { slug: finalRuleSlug, collided } = allocateUniqueSlug(baseRuleSlug, usedRepoRuleSlugs);
        if (collided) {
          warnings.push({
            category: 'rule_collision',
            target: nestedMd.source,
            message: `Nested CLAUDE.md "${nestedMd.relPosix}" collided with "${baseRuleSlug}"; written as ${finalRuleSlug}.md.`,
          });
        }
        needsRepoProjectPlugin = true;
        const st = stageTextFile(
          path.join(repoProjectPluginDir, 'rules', `${finalRuleSlug}.md`),
          converted.ruleMd,
          'project_nested_claude_md',
          `Create glob-scoped rule (${globs.join(', ')}) referencing nested ${nestedMd.relPosix}`
        );
        if (st === 'unchanged') parity.claude_md.unchanged += 1;
        else parity.claude_md.planned += 1;
      }
      for (const localMd of nestedClaude.local) {
        parity.claude_md.discovered += 1;
        if (skipAgentsMdItself(localMd.source, localMd.relPosix)) continue;
        const content = readUtf8Safe(localMd.source);
        const relDir = path.posix.dirname(localMd.relPosix);
        const isRoot = relDir === '.';
        const globs = isRoot ? [] : [`${relDir}/**`];
        const converted = convertRuleToAgyReference(localMd.relPosix, localMd.relPosix, content, { globs });
        if (converted.hasCircularRef) {
          warnings.push({
            category: 'circular_include',
            target: localMd.source,
            message: `Skipped ${localMd.relPosix}: file already references AGENTS.md (circular-include guard).`,
          });
          continue;
        }
        if (converted.byteSize > AGY_RULE_MAX_BYTES) {
          warnings.push({
            category: 'claude_md_size',
            target: localMd.source,
            message: `${localMd.source} is ${converted.byteSize} bytes, exceeding AGY 1.4.1+'s ${AGY_RULE_MAX_BYTES}-byte (24 KB) rule limit.`,
          });
        }
        const baseRuleSlug = isRoot ? 'claude-local-md' : `claude-md-${safeSlug(relDir.replace(/\//g, '-'))}-local`;
        const { slug: finalRuleSlug } = allocateUniqueSlug(baseRuleSlug, usedRepoRuleSlugs);
        const relTargetPosix = `.agents/plugins/claude-project/rules/${finalRuleSlug}.md`;
        if (!isIgnoredByGit(repoRoot, relTargetPosix)) {
          const item = {
            category: 'claude_local_md',
            target: localMd.source,
            message: `CLAUDE.local.md at ${localMd.relPosix} was not wired into claude-project: it is local to this machine, and ${relTargetPosix} is not gitignored. Add ${relTargetPosix} to the repository's .gitignore (or point an AGY rule at ${localMd.relPosix} by hand), then run the migration again.`,
          };
          warnings.push(item);
          youCheck.push({ ...item });
          continue;
        }
        needsRepoProjectPlugin = true;
        const st = stageTextFile(
          path.join(repoProjectPluginDir, 'rules', `${finalRuleSlug}.md`),
          converted.ruleMd,
          'project_local_claude_md',
          isRoot
            ? `Create always_on rule referencing ${localMd.relPosix}`
            : `Create glob-scoped rule (${globs.join(', ')}) referencing ${localMd.relPosix}`
        );
        if (st === 'unchanged') parity.claude_md.unchanged += 1;
        else parity.claude_md.planned += 1;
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
        if (expectedAgentsMdLines) {
          const normAgentsMd = normalizePathForCompare(agentsMdPath);
          const set = expectedAgentsMdLines.get(normAgentsMd) || new Set();
          for (const item of linesToEnsure) set.add(item.refLine.trim());
          expectedAgentsMdLines.set(normAgentsMd, set);
        }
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

      // Project Skills (<repo>/.claude/skills/<name>/SKILL.md) -> <repo>/.agents/plugins/claude-project/skills/<name>/
      const repoSkillsDir = path.join(repoRoot, '.claude', 'skills');
      if (pathExists(repoSkillsDir)) {
        const repoSkillsReal = resolveContainedRealpath(repoRootReal, repoSkillsDir);
        if (!repoSkillsReal) {
          warnings.push({
            category: 'skill_symlink',
            target: repoSkillsDir,
            message: 'Skipped external/escaping symlink for <repo>/.claude/skills pointing outside repository root.',
          });
        } else if (isDirectory(repoSkillsReal)) {
          const visitedRepoSkillDirs = new Set([repoRootReal, repoSkillsReal]);
          const repoSkillFiles = [];
          walkSafeContainedDirectory(
            repoSkillsReal,
            repoSkillsReal,
            '',
            repoSkillFiles,
            warnings,
            visitedRepoSkillDirs,
            'skill_symlink',
            '<repo>/.claude/skills'
          );
          const skillsByName = new Map();
          for (const sf of repoSkillFiles) {
            const parts = sf.relPath.split('/');
            if (parts.length < 2 || !parts[0]) continue;
            const top = parts[0];
            if (!skillsByName.has(top)) skillsByName.set(top, []);
            skillsByName.get(top).push(sf);
          }
          for (const top of [...skillsByName.keys()].sort()) {
            const skillFiles = skillsByName.get(top);
            parity.skills.discovered += 1;
            if (isDeniedName(top, denySetLower)) {
              skippedDenied.push({
                category: 'project_skill',
                name: top,
                source: repoSkillsDir,
                reason: 'Excluded via self-delegation / recursive-import denylist.',
              });
              continue;
            }
            const skillMd = skillFiles.find((f) => f.relPath === `${top}/SKILL.md`);
            if (!skillMd) {
              warnings.push({
                category: 'project_skill_missing_manifest',
                target: path.join(repoSkillsReal, top),
                message: `Project skill "${top}" has no SKILL.md and was not copied into claude-project.`,
              });
              continue;
            }
            if (knownSkillNames) knownSkillNames.add(top.toLowerCase());
            usedRepoCmdSlugs.add(top.toLowerCase());
            const existingProjSkill = path.join(repoRootReal, '.agents', 'skills', top, 'SKILL.md');
            if (isRegularFile(existingProjSkill)) {
              staysBehind.push({
                category: 'project_skill_already_in_agy',
                name: top,
                source: path.join(repoSkillsDir, top),
                existing_location: path.join(repoRoot, '.agents', 'skills', top),
                reason: `Project skill "${top}" already exists in .agents/skills; skipped copying into claude-project to avoid duplicate entries.`,
              });
              continue;
            }
            const parsedFm = parseFrontmatter(readUtf8Safe(skillMd.source));
            const ignoredKeys = findClaudeOnlyFrontmatterKeys(parsedFm);
            if (ignoredKeys.length > 0) {
              warnings.push({
                category: 'project_skill_frontmatter',
                target: skillMd.source,
                message: `Project skill "${top}" uses Claude-only frontmatter ignored by AGY: ${ignoredKeys.join(', ')}.`,
              });
            }
            needsRepoProjectPlugin = true;
            let changed = false;
            for (const sf of skillFiles) {
              const buf = fs.readFileSync(sf.source);
              const hash = sha256Hex(buf);
              const targetResolved = path.join(repoProjectPluginDir, 'skills', ...sf.relPath.split('/'));
              if (isSameCopy(targetResolved, sf.source, hash)) {
                unchangedItems.push({
                  category: 'project_skill',
                  target: targetResolved,
                  detail: `Project skill file ${sf.relPath} already up to date`,
                });
                unchangedFiles.push({ target: targetResolved, category: 'project_skill', sha256: hash });
              } else {
                copiedPluginFiles.push({
                  source: sf.source,
                  target: targetResolved,
                  sha256: hash,
                  category: 'project_skill',
                  detail: `Copy project skill ${sf.relPath} into claude-project/skills/${top}`,
                });
                changed = true;
              }
            }
            if (changed) parity.skills.planned += 1;
            else parity.skills.unchanged += 1;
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
            if (knownSkillNames) {
              knownSkillNames.add(finalSlug.toLowerCase());
              knownSkillNames.add(rawSlug.toLowerCase());
            }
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
            const existingProjAgent = path.join(repoRootReal, '.agents', 'agents', `${finalSlug}.md`);
            if (isRegularFile(existingProjAgent)) {
              staysBehind.push({
                category: 'project_agent_already_in_agy',
                name: finalSlug,
                source: af.source,
                existing_location: path.join(repoRoot, '.agents', 'agents', `${finalSlug}.md`),
                reason: `Project agent "${finalSlug}" already exists in .agents/agents; skipped copying into claude-project to avoid duplicate entries.`,
              });
              continue;
            }
            const converted = convertCustomAgentMarkdown(
              finalSlug,
              readUtf8Safe(af.source),
              af.source,
              warnings,
              youCheck,
              { skillReferences, agentDecisions, category: 'project_agent' }
            );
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

      // Project hooks (<repo>/.claude/settings*.json) -> <repo>/.agents/plugins/claude-project/hooks.proposed.json (disabled)
      const repoSettingsHookSources = collectRepoHookSources(repoRoot, repoRootReal, warnings, youCheck);
      if (repoSettingsHookSources.length > 0) {
        if (guardedMcpMatchers) {
          for (const src of repoSettingsHookSources) {
            for (const matcher of collectMcpPreToolUseMatchers(src.hooks)) guardedMcpMatchers.add(matcher);
          }
        }
        const bridge = createHookBridge();
        const convertedHooks = convertHooksObject(
          repoSettingsHookSources,
          warnings,
          path.join(repoProjectPluginDir, 'hooks.proposed.json'),
          { hookId: 'claude-project', bridge }
        );
        parity.hooks.discovered += 1;
        let hooksChanged = false;
        if (convertedHooks.mapped) {
          needsRepoProjectPlugin = true;
          const stagedBridge = stageHookBridgeFiles(
            { stageTextFile, stagedBridgePaths: ctx.stagedBridgePaths },
            repoProjectPluginDir,
            bridge,
            'claude-project hooks',
            'project',
            { serverPrefixMap: { 'claude-user_': '' } }
          );
          if (stagedBridge.changed) hooksChanged = true;
          const st = stageTextFile(
            path.join(repoProjectPluginDir, 'hooks.proposed.json'),
            `${JSON.stringify(convertedHooks.mapped, null, 2)}\n`,
            'project_hooks',
            'Write disabled hooks.proposed.json for project settings hooks'
          );
          if (st !== 'unchanged') hooksChanged = true;
        }
        if (convertedHooks.unmapped) {
          needsRepoProjectPlugin = true;
          const st = stageTextFile(
            path.join(repoProjectPluginDir, 'hooks.unmapped.proposed.json'),
            `${JSON.stringify(convertedHooks.unmapped, null, 2)}\n`,
            'project_hooks_unmapped',
            'Write review-only hooks.unmapped.proposed.json for project settings hooks without an AGY event'
          );
          if (st !== 'unchanged') hooksChanged = true;
        }
        if (hooksChanged) parity.hooks.planned += 1;
        else parity.hooks.unchanged += 1;
      }

      if (needsRepoProjectPlugin) {
        stageAgyPluginManifest(ctx, {
          pluginDir: repoProjectPluginDir,
          name: 'claude-project',
          displayName: CLAUDE_PROJECT_PLUGIN_DISPLAY_NAME,
          description: CLAUDE_PROJECT_PLUGIN_DESCRIPTION,
          version: '1.0.0',
          category: 'claude_project_plugin',
          detail: `Create isolated repo-scoped claude-project plugin manifest in ${repoRoot}`,
          includeLogo: true,
        });
      }
    }
  }
  return { resolvedRepos };
}
