/**
 * Minimal YAML frontmatter reading for Claude Code markdown assets.
 */

import { CLAUDE_ONLY_FRONTMATTER_KEYS } from './constants.mjs';
import { stripBom } from './fs-utils.mjs';

export function parseFrontmatter(markdown) {
  const normalized = stripBom(markdown);
  const match = normalized.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!match) {
    return { hasFrontmatter: false, rawFrontmatter: '', body: normalized, keys: [], fields: {} };
  }

  const rawFrontmatter = match[1];
  const body = normalized.slice(match[0].length);
  const lines = rawFrontmatter.split(/\r?\n/);
  /** @type {string[]} */
  const keys = [];
  /** @type {Record<string, string[]>} */
  const fields = {};

  /** @type {string | null} */
  let currentKey = null;
  // An open `[` list may continue on lines that are not indented.
  let openList = false;
  for (const line of lines) {
    const keyMatch = line.match(/^(["']?)([A-Za-z0-9_-]+)\1[ \t]*:[ \t]*(.*)$/);
    if (keyMatch) {
      currentKey = keyMatch[2];
      keys.push(currentKey);
      fields[currentKey] = [keyMatch[3]];
      openList = isOpenFlowList(fields[currentKey]);
    } else if (currentKey !== null && openList) {
      fields[currentKey].push(line);
      openList = isOpenFlowList(fields[currentKey]);
    } else if (currentKey !== null && (/^[ \t]+/.test(line) || /^[ \t]*-[ \t]+/.test(line) || line.trim() === '')) {
      fields[currentKey].push(line);
    } else {
      currentKey = null;
    }
  }

  return { hasFrontmatter: true, rawFrontmatter, body, keys, fields };
}

function unquoteYamlScalar(raw) {
  const s = String(raw || '').trim();
  if ((s.startsWith('"') && s.endsWith('"') && s.length >= 2) || (s.startsWith("'") && s.endsWith("'") && s.length >= 2)) {
    return s.slice(1, -1).trim();
  }
  return s;
}

const BLOCK_SCALAR_RE = /^([|>])(?:[1-9][+-]?|[+-][1-9]?)?(?:[ \t]+#.*)?$/;

/**
 * Text between the brackets of a flow list that may span lines, without its
 * comments, or null when the closing bracket is missing.
 * @param {string[]} rawLines  a field's lines, the first one starting with `[`
 * @returns {string | null}
 */
function flowListBody(rawLines) {
  const text = rawLines.join('\n').trim();
  let body = '';
  let depth = 0;
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote && text[i - 1] !== '\\') quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && /\s/.test(text[i - 1] || ' ')) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i += 1;
      continue;
    } else if (ch === '[') {
      depth += 1;
      if (depth === 1) continue;
    } else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return body;
    }
    body += ch === '\n' ? ' ' : ch;
  }
  return null;
}

function isOpenFlowList(rawLines) {
  return rawLines[0].trim().startsWith('[') && flowListBody(rawLines) === null;
}

/**
 * Lines of a folded scalar as one text: a line break is a space and a blank
 * line is a line break.
 * @param {string[]} lines
 */
function foldLines(lines) {
  return lines.map((line) => line.trim()).join('\n').trim()
    .replace(/\n+/g, (breaks) => (breaks.length === 1 ? ' ' : '\n'.repeat(breaks.length - 1)));
}

/**
 * Text of a `|` or `>` block scalar, without the common indentation and the
 * trailing line breaks.
 * @param {string} style
 * @param {string[]} lines
 */
function blockScalarText(style, lines) {
  if (style === '>') return foldLines(lines);
  const indents = lines.filter((line) => line.trim()).map((line) => line.length - line.trimStart().length);
  const indent = indents.length > 0 ? Math.min(...indents) : 0;
  return lines.map((line) => line.slice(indent).trimEnd()).join('\n').replace(/^\n+|\n+$/g, '');
}

function splitPreservingBracesAndQuotes(text) {
  const items = [];
  let current = '';
  let braceDepth = 0;
  let parenDepth = 0;
  let quote = null;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote && text[i - 1] !== '\\') {
        quote = null;
      }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      current += ch;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) braceDepth -= 1;
      current += ch;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth -= 1;
      current += ch;
      continue;
    }
    if (ch === ',' && braceDepth === 0 && parenDepth === 0) {
      const cleaned = unquoteYamlScalar(current);
      if (cleaned) items.push(cleaned);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = unquoteYamlScalar(current);
  if (tail) items.push(tail);
  return items;
}

export function extractYamlScalar(parsed, keyName) {
  if (!parsed || !parsed.hasFrontmatter) return null;
  const target = keyName.toLowerCase();
  const matchedKey = parsed.keys.find((k) => k.toLowerCase() === target);
  if (!matchedKey || !Array.isArray(parsed.fields[matchedKey])) return null;
  const [firstLine, ...rest] = parsed.fields[matchedKey];
  const block = BLOCK_SCALAR_RE.exec(firstLine.trim());
  if (block) return blockScalarText(block[1], rest) || null;
  // A quoted or plain scalar may continue on indented lines.
  const continued = rest.filter((line) => !line.trim().startsWith('#'));
  const isList = !firstLine.trim() && continued.some((line) => /^\s*-(?:\s|$)/.test(line));
  const val = unquoteYamlScalar(isList ? '' : foldLines([firstLine, ...continued]));
  return val || null;
}

export function extractYamlStringList(parsed, keyName) {
  if (!parsed || !parsed.hasFrontmatter) return [];
  const target = keyName.toLowerCase();
  const matchedKey = parsed.keys.find((k) => k.toLowerCase() === target);
  if (!matchedKey || !Array.isArray(parsed.fields[matchedKey])) return [];

  const rawLines = parsed.fields[matchedKey].filter((line) => !line.trim().startsWith('#'));
  const text = rawLines.join('\n').trim();
  if (text.startsWith('[')) {
    return splitPreservingBracesAndQuotes(flowListBody(rawLines) || '');
  }

  const first = parsed.fields[matchedKey][0].trim();
  const block = BLOCK_SCALAR_RE.exec(first);
  if (!rawLines.some((line) => /^\s*-[ \t]+/.test(line))) {
    // One comma-separated value, which may start or continue on a later line.
    const value = block ? blockScalarText(block[1], rawLines.slice(1)) : unquoteYamlScalar(foldLines(rawLines));
    return splitPreservingBracesAndQuotes(value.replace(/\n/g, ' '));
  }

  const items = [];
  if (first && !block && !first.startsWith('#')) items.push(...splitPreservingBracesAndQuotes(unquoteYamlScalar(first)));
  for (const line of rawLines) {
    const itemMatch = line.trim().match(/^-[ \t]+(.+)$/);
    if (itemMatch) {
      const val = unquoteYamlScalar(itemMatch[1]);
      if (val) items.push(val);
    }
  }

  return items;
}

export function findClaudeOnlyFrontmatterKeys(parsed) {
  const found = [];
  for (const key of parsed.keys) {
    const lower = key.toLowerCase();
    if (CLAUDE_ONLY_FRONTMATTER_KEYS.includes(lower) && !found.includes(lower)) {
      found.push(lower);
    }
  }
  return found;
}

export function hasCircularAgentsReference(claudeMdText) {
  const text = stripBom(claudeMdText);
  // Match @[...](AGENTS.md) or @[...](./AGENTS.md) or @[...](path/AGENTS.md)
  if (/@\[[^\]]*\]\(\s*(?:\.\/)?(?:[^)\s]*\/)?AGENTS\.md\s*\)/i.test(text)) {
    return true;
  }
  // Match @AGENTS.md or @./AGENTS.md
  if (/(?:^|[\s(>'"`])@(?:\.\/)?AGENTS\.md(?=$|[\s.,;:!?)\]}'"`])/im.test(text)) {
    return true;
  }
  return false;
}

export function allocateUniqueSlug(baseSlug, usedSet) {
  let candidate = baseSlug;
  let suffix = 2;
  while (usedSet.has(candidate)) {
    candidate = `${baseSlug}-${suffix}`;
    suffix += 1;
  }
  usedSet.add(candidate);
  return { slug: candidate, collided: candidate !== baseSlug };
}
