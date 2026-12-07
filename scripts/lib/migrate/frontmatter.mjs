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
  for (const line of lines) {
    const keyMatch = line.match(/^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/);
    if (keyMatch) {
      currentKey = keyMatch[1];
      keys.push(currentKey);
      fields[currentKey] = [keyMatch[2]];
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

function splitPreservingBracesAndQuotes(text) {
  const items = [];
  let current = '';
  let braceDepth = 0;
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
    if (ch === ',' && braceDepth === 0) {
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
  const first = parsed.fields[matchedKey][0].trim();
  if (!first || first === '|' || first === '>') return null;
  const val = unquoteYamlScalar(first);
  return val || null;
}

export function extractYamlStringList(parsed, keyName) {
  if (!parsed || !parsed.hasFrontmatter) return [];
  const target = keyName.toLowerCase();
  const matchedKey = parsed.keys.find((k) => k.toLowerCase() === target);
  if (!matchedKey || !Array.isArray(parsed.fields[matchedKey])) return [];

  const rawLines = parsed.fields[matchedKey];
  const first = (rawLines[0] || '').trim();
  const items = [];

  if (first.startsWith('[') && first.endsWith(']')) {
    const inner = first.slice(1, -1).trim();
    if (inner) {
      items.push(...splitPreservingBracesAndQuotes(inner));
    }
    return items;
  }

  if (first && first !== '|' && first !== '>') {
    const unquoted = unquoteYamlScalar(first);
    if (unquoted) {
      items.push(...splitPreservingBracesAndQuotes(unquoted));
    }
  }

  for (let i = 1; i < rawLines.length; i += 1) {
    const line = rawLines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const itemMatch = line.match(/^-[ \t]+(.+)$/);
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
