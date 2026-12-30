/**
 * Conversion of Claude Code commands, rules, agents and home memory into AGY
 * skills, rules and subagents.
 */

import path from 'node:path';

import {
  AGENT_DROPPED_FIELDS,
  AGENT_FIELD_DROP_REASONS,
  AGENT_MODEL_MAP,
  AGENT_TOOL_DROP_REASONS,
  AGENT_TOOL_MAP,
  AGY_RULE_MAX_BYTES,
} from './constants.mjs';
import {
  extractYamlScalar,
  extractYamlStringList,
  findClaudeOnlyFrontmatterKeys,
  hasCircularAgentsReference,
  parseFrontmatter,
} from './frontmatter.mjs';
import { stripBom } from './fs-utils.mjs';

export function convertCommandMarkdownToSkill(slug, cmdName, rawContent) {
  const parsed = parseFrontmatter(rawContent);
  const ignoredKeys = findClaudeOnlyFrontmatterKeys(parsed);
  if (parsed.hasFrontmatter) {
    for (const key of parsed.keys) {
      const lower = key.toLowerCase();
      if (lower !== 'name' && lower !== 'description' && !ignoredKeys.includes(lower)) {
        ignoredKeys.push(lower);
      }
    }
  }

  let description = `Migrated from Claude Code command /${cmdName}.`;
  const parsedDesc = extractYamlScalar(parsed, 'description');
  if (parsedDesc) {
    description = parsedDesc;
  }

  const safeDesc = JSON.stringify(description);
  const headerLines = ['---', `name: ${slug}`, `description: ${safeDesc}`, '---'];
  const body = parsed.hasFrontmatter ? parsed.body : stripBom(rawContent);
  const trimmedBody = body.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/^\n+/, '');
  const usesArguments = /\$ARGUMENTS\b|\$[1-9]\b/.test(trimmedBody);

  const argNote = usesArguments
    ? `> **Note:** Migrated from Claude Code command \`/${cmdName}\`. Interpret \`$ARGUMENTS\` / \`$1\` placeholders from the user's request context when running in Antigravity (\`agy\`).\n\n`
    : '';
  const bodySection = `${argNote}${trimmedBody}`;
  const skillMd = `${headerLines.join('\n')}\n\n${bodySection}${bodySection.endsWith('\n') ? '' : '\n'}`;

  return { skillMd, ignoredKeys, usesArguments };
}

export function convertRuleToAgyReference(label, targetRefPath, rawContent, options = {}) {
  const normalized = stripBom(rawContent);
  const byteSize = Buffer.byteLength(normalized, 'utf8');
  const parsed = parseFrontmatter(normalized);
  const globs = Array.isArray(options.globs) ? options.globs : extractYamlStringList(parsed, 'paths');
  const isScoped = globs.length > 0;
  const hasCircularRef = hasCircularAgentsReference(normalized);

  const frontmatterLines = isScoped
    ? ['---', 'trigger: glob', `globs: ${JSON.stringify(globs.join(', '))}`, '---']
    : ['---', 'trigger: always_on', '---'];
  const ruleMd = `${frontmatterLines.join('\n')}\n@[${label}](${targetRefPath})\n`;

  return { globs, isScoped, byteSize, hasCircularRef, ruleMd };
}

/**
 * The skill name a Claude agent reference points at, lowercased: the last
 * path or plugin-namespace segment of a plain name or `skills/<name>` path.
 * @param {unknown} rawSkill
 * @returns {string}
 */
export function normalizeSkillReferenceName(rawSkill) {
  const text = String(rawSkill || '').trim().replace(/\\/g, '/');
  if (!text) return '';
  const withoutPrefix = text.startsWith('skills/') ? text.slice('skills/'.length) : text;
  const segments = withoutPrefix.split('/').filter(Boolean);
  let name = segments.length > 0 ? segments[segments.length - 1] : withoutPrefix;
  if (name.includes(':')) name = name.slice(name.lastIndexOf(':') + 1);
  return name.toLowerCase();
}

/**
 * An AGY `skills:` entry for a Claude agent `skills:` reference.
 * @param {unknown} rawSkill
 * @returns {string | null}
 */
export function mapAgentSkillReference(rawSkill) {
  const text = String(rawSkill || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!text) return null;
  if (text.startsWith('skills/')) return text.replace(/\/+$/, '');
  const name = normalizeSkillReferenceName(text);
  return name ? `skills/${name}` : null;
}

/**
 * Report agent skill references that match no skill discovered in the
 * migrated Claude Code sources.
 * @param {Array<{agentName: string, sourcePath: string, rawSkill: string, mappedRef: string, skillName: string}>} references
 * @param {Set<string>} knownSkillNames
 * @param {object[]} warnings
 */
export function resolveAgentSkillReferences(references, knownSkillNames, warnings) {
  for (const ref of references) {
    if (!ref || !ref.skillName || knownSkillNames.has(ref.skillName)) continue;
    warnings.push({
      category: 'agent_skill_unresolved',
      target: ref.sourcePath,
      message: `Custom agent "${ref.agentName}" preloads skill "${ref.rawSkill}", which matches no skill found in the migrated Claude Code sources; AGY will look for it at "${ref.mappedRef}".`,
    });
  }
}

/**
 * Explain why a Claude agent tool entry has no AGY subagent equivalent.
 * @param {string} rawTool
 * @returns {string}
 */
export function explainDroppedAgentTool(rawTool) {
  if (Object.prototype.hasOwnProperty.call(AGENT_TOOL_DROP_REASONS, rawTool)) {
    return AGENT_TOOL_DROP_REASONS[rawTool];
  }
  if (/^(?:Agent|Task)\(/.test(rawTool)) {
    return 'Scoped Claude subagent allowlist cannot be narrowed in AGY invoke_subagent without widening access.';
  }
  if (/^Workflow\(/.test(rawTool)) {
    return 'Scoped Claude Workflow tool has no AGY subagent tool equivalent.';
  }
  if (/^mcp__/.test(rawTool)) {
    return 'Claude MCP tool restriction has no AGY subagent tools entry.';
  }
  if (/^[A-Za-z0-9_-]+:[A-Za-z0-9_:-]+$/.test(rawTool)) {
    return 'Claude plugin or namespaced tool has no AGY subagent tool equivalent.';
  }
  return 'No AGY subagent tool equivalent.';
}

/**
 * Translate a Claude Code agent into an AGY subagent, or return null when its
 * tool restriction cannot be carried over: AGY gives an agent without a
 * `tools` field its default tools, so an agent whose listed tools have no
 * equivalent would come out with more access than it had.
 * @param {string} slug
 * @param {string} rawContent
 * @param {string} sourcePath
 * @param {object[]} warnings
 * @param {object[]} [youCheck]
 * @param {{ skillReferences?: any[], knownSkills?: Set<string>, agentDecisions?: any[], category?: string }} [options]
 */
export function convertCustomAgentMarkdown(slug, rawContent, sourcePath, warnings, youCheck = [], options = {}) {
  const normalized = stripBom(rawContent);
  const parsed = parseFrontmatter(normalized);

  const agentName = extractYamlScalar(parsed, 'name') || slug;
  const description = extractYamlScalar(parsed, 'description') || `Migrated from Claude Code custom agent ${agentName}.`;
  const decisionList = Array.isArray(options.agentDecisions) ? options.agentDecisions : null;
  const decisionCategory = typeof options.category === 'string' && options.category ? options.category : 'custom_agent';
  const recordDecision = (kind, item, decision, reason) => {
    if (!decisionList) return;
    decisionList.push({
      agent: agentName,
      source: sourcePath,
      category: decisionCategory,
      kind,
      item,
      decision,
      reason,
    });
  };

  // Map tools. `*` stands for every tool, like leaving the field out.
  const listedTools = extractYamlStringList(parsed, 'tools');
  const restrictsTools = parsed.keys.some((key) => key.toLowerCase() === 'tools') && !listedTools.includes('*');
  const rawTools = restrictsTools ? listedTools : [];
  const mappedTools = [];
  const seenTools = new Set();
  for (const rawTool of rawTools) {
    const mapped = Object.prototype.hasOwnProperty.call(AGENT_TOOL_MAP, rawTool)
      ? AGENT_TOOL_MAP[rawTool]
      : null;
    if (mapped) {
      if (!seenTools.has(mapped)) {
        seenTools.add(mapped);
        mappedTools.push(mapped);
      }
    } else {
      const reason = explainDroppedAgentTool(rawTool);
      recordDecision('tool', rawTool, 'drop', reason);
      warnings.push({
        category: 'agent_tool',
        target: sourcePath,
        message: `Custom agent "${agentName}" dropped unknown/unmapped Claude tool "${rawTool}": ${reason}`,
      });
    }
  }

  if (restrictsTools && mappedTools.length === 0) {
    const reason = rawTools.length > 0
      ? `Limited to tools AGY has no equivalent for (${rawTools.join(', ')}); without a tools list AGY would grant default tools.`
      : 'Declares an empty tools list; without a tools list AGY would grant default tools.';
    recordDecision('agent_skipped', agentName, 'skip_agent', reason);
    const item = {
      category: 'agent_tools_unmapped',
      target: sourcePath,
      message: `Custom agent "${agentName}" was not migrated: it is limited to ${rawTools.length > 0 ? `tools AGY has no equivalent for (${rawTools.join(', ')})` : 'no tools'}, and without a tools list AGY would give it its default tools. Write an AGY agent for it by hand if you need it.`,
    };
    warnings.push(item);
    youCheck.push({ ...item });
    return null;
  }

  // Map model (short aliases plus standard Claude family model IDs).
  const rawModel = extractYamlScalar(parsed, 'model');
  /** @type {string | null} */
  let mappedModel = null;
  if (rawModel) {
    const lowerModel = rawModel.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(AGENT_MODEL_MAP, lowerModel)) {
      mappedModel = AGENT_MODEL_MAP[lowerModel];
    } else if (/^claude-(?:opus-|(?:\d+(?:[.-]\d+)*)-opus(?:-|$))/.test(lowerModel)) {
      mappedModel = AGENT_MODEL_MAP.opus;
    } else if (/^claude-(?:haiku-|(?:\d+(?:[.-]\d+)*)-haiku(?:-|$))/.test(lowerModel)) {
      mappedModel = AGENT_MODEL_MAP.haiku;
    } else if (/^claude-(?:sonnet-|(?:\d+(?:[.-]\d+)*)-sonnet(?:-|$))/.test(lowerModel)) {
      mappedModel = AGENT_MODEL_MAP.sonnet;
    } else {
      const reason = `Model ID "${rawModel}" is not in the Claude-to-AGY model alias map; AGY will inherit its default model.`;
      recordDecision('model', rawModel, 'omit_model', reason);
      warnings.push({
        category: 'agent_model',
        target: sourcePath,
        message: `Custom agent "${agentName}" uses unmapped custom model ID "${rawModel}"; omitting model field so AGY inherits default.`,
      });
    }
  }

  // Map preloaded skills. Claude lists skill names; AGY lists skill paths.
  const rawSkills = extractYamlStringList(parsed, 'skills');
  const mappedSkills = [];
  const seenSkillRefs = new Set();
  for (const rawSkill of rawSkills) {
    const mappedRef = mapAgentSkillReference(rawSkill);
    if (!mappedRef) continue;
    const skillName = normalizeSkillReferenceName(rawSkill);
    if (Array.isArray(options.skillReferences)) {
      options.skillReferences.push({ agentName, sourcePath, rawSkill, mappedRef, skillName });
    } else if (options.knownSkills instanceof Set && !options.knownSkills.has(skillName)) {
      warnings.push({
        category: 'agent_skill_unresolved',
        target: sourcePath,
        message: `Custom agent "${agentName}" preloads skill "${rawSkill}", which matches no skill found in the migrated Claude Code sources; AGY will look for it at "${mappedRef}".`,
      });
    }
    if (!seenSkillRefs.has(mappedRef)) {
      seenSkillRefs.add(mappedRef);
      mappedSkills.push(mappedRef);
    }
  }

  // Warn explicitly on every dropped Claude-only field
  const droppedLowerMap = new Map(AGENT_DROPPED_FIELDS.map((f) => [f.toLowerCase(), f]));
  const emittedDropped = new Set();
  for (const key of parsed.keys) {
    const canonical = droppedLowerMap.get(key.toLowerCase());
    if (canonical && !emittedDropped.has(canonical)) {
      emittedDropped.add(canonical);
      const reason = AGENT_FIELD_DROP_REASONS[canonical] || 'Unsupported Claude-only frontmatter field.';
      recordDecision('field', canonical, 'drop', reason);
      warnings.push({
        category: 'agent_field',
        target: sourcePath,
        message: `Custom agent "${agentName}" dropped unsupported Claude-only field "${canonical}" during AGY translation: ${reason}`,
      });
    }
  }

  const headerLines = [
    '---',
    `name: ${agentName}`,
    `description: ${JSON.stringify(description)}`,
    'subagent: true',
  ];
  if (mappedModel) {
    headerLines.push(`model: ${mappedModel}`);
  }
  if (mappedTools.length > 0) {
    headerLines.push('tools:');
    for (const t of mappedTools) {
      headerLines.push(`  - ${t}`);
    }
  }
  if (mappedSkills.length > 0) {
    headerLines.push('skills:');
    for (const s of mappedSkills) {
      headerLines.push(`  - ${s}`);
    }
  }
  headerLines.push('---');

  const body = parsed.hasFrontmatter ? parsed.body : normalized;
  const trimmedBody = body.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/^\n+/, '');
  const agentMd = `${headerLines.join('\n')}\n\n${trimmedBody}${trimmedBody.endsWith('\n') ? '' : '\n'}`;

  return { agentName, agentMd, mappedTools, mappedModel, mappedSkills };
}

export function encodeClaudeProjectPath(dirPath) {
  const resolved = path.resolve(dirPath);
  const trimmed = resolved.length > 1 ? resolved.replace(/[\\/]+$/, '') : resolved;
  return trimmed.replace(/[/\\_.:]/g, '-');
}

function splitLongLineByUtf8Bytes(line, maxBytes) {
  const pieces = [];
  let current = '';
  let currentBytes = 0;
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (currentBytes + chBytes > maxBytes && current.length > 0) {
      pieces.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) pieces.push(current);
  return pieces;
}

export function chunkUserMemoryMarkdown(slug, sourceFilename, rawContent) {
  const normalized = stripBom(rawContent).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const trimmed = normalized.replace(/^\n+/, '');
  const bodyWithTrailingNewline = trimmed.endsWith('\n') ? trimmed : `${trimmed}\n`;
  const singleHeader = [
    '---',
    'trigger: always_on',
    '---',
    '<!-- generated by claude-agy migrate -->',
    '',
  ].join('\n');

  const singleFull = `${singleHeader}${bodyWithTrailingNewline}`;
  const totalBytes = Buffer.byteLength(normalized, 'utf8');
  if (Buffer.byteLength(singleFull, 'utf8') <= AGY_RULE_MAX_BYTES) {
    return {
      files: [{ filename: `claude-memory-${slug}.md`, content: singleFull }],
      chunked: false,
      totalBytes,
    };
  }

  // Reserve space for multi-part header (generous allowance for part count digits)
  const makePartHeader = (partNum, totalParts) =>
    [
      '---',
      'trigger: always_on',
      '---',
      '<!-- generated by claude-agy migrate -->',
      `<!-- source: ${sourceFilename} (part ${partNum}/${totalParts}) -->`,
      '',
    ].join('\n');

  const reserveHeaderBytes = Buffer.byteLength(makePartHeader(9999, 9999), 'utf8');
  const maxBodyBytes = Math.max(1024, AGY_RULE_MAX_BYTES - reserveHeaderBytes);

  const lines = bodyWithTrailingNewline.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const rawChunks = [];
  let currentLines = [];
  let currentBytes = 0;

  for (const line of lines) {
    const lineWithNl = `${line}\n`;
    const lineBytes = Buffer.byteLength(lineWithNl, 'utf8');

    if (lineBytes > maxBodyBytes) {
      if (currentLines.length > 0) {
        rawChunks.push(`${currentLines.join('\n')}\n`);
        currentLines = [];
        currentBytes = 0;
      }
      const subPieces = splitLongLineByUtf8Bytes(line, maxBodyBytes - 1);
      for (const piece of subPieces) {
        rawChunks.push(`${piece}\n`);
      }
      continue;
    }

    if (currentBytes + lineBytes > maxBodyBytes && currentLines.length > 0) {
      rawChunks.push(`${currentLines.join('\n')}\n`);
      currentLines = [line];
      currentBytes = lineBytes;
    } else {
      currentLines.push(line);
      currentBytes += lineBytes;
    }
  }

  if (currentLines.length > 0) {
    rawChunks.push(`${currentLines.join('\n')}\n`);
  }

  const totalParts = rawChunks.length;
  const files = rawChunks.map((chunkBody, idx) => {
    const partNum = idx + 1;
    return {
      filename: `claude-memory-${slug}-part-${partNum}.md`,
      content: `${makePartHeader(partNum, totalParts)}${chunkBody}`,
    };
  });

  return { files, chunked: true, totalBytes };
}
