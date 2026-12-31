#!/usr/bin/env node
// Structural checks for the plugin manifest, Mod registration and skill frontmatter.
// The Claude Code CLI's `plugin validate --strict` is authoritative; this script covers
// the same failure modes in CI, where the CLI is not installed.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(process.argv[2] || path.join(scriptDir, '..'));
const errors = [];
const warnings = [];

const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const PLUGIN_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SKILL_KEYS = new Set(['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools']);
const USER_CONFIG_TYPES = new Set(['string', 'boolean', 'number']);
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FORBIDDEN_PNG_CHUNKS = new Set(['tEXt', 'iTXt', 'zTXt', 'eXIf', 'tIME', 'oFFs']);
const FORBIDDEN_WEBP_CHUNKS = new Set(['EXIF', 'XMP ']);
const checkedImagePaths = new Set();

function realOrResolved(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function validateImageMetadata(filePath, label) {
  const key = realOrResolved(filePath);
  if (checkedImagePaths.has(key)) return;
  checkedImagePaths.add(key);

  let buf;
  try {
    buf = fs.readFileSync(filePath);
  } catch (err) {
    addError(`${label}: cannot read image (${err.code || err.message})`);
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') {
    if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) {
      addError(`${label}: invalid PNG signature`);
      return;
    }
    let off = 8;
    let sawIend = false;
    while (off < buf.length) {
      if (off + 12 > buf.length) {
        addError(`${label}: truncated PNG chunk header at offset ${off}`);
        return;
      }
      const len = buf.readUInt32BE(off);
      const type = buf.subarray(off + 4, off + 8).toString('ascii');
      const end = off + 12 + len;
      if (end > buf.length) {
        addError(`${label}: truncated PNG chunk "${type}" at offset ${off}`);
        return;
      }
      if (FORBIDDEN_PNG_CHUNKS.has(type)) {
        addError(`${label}: forbidden PNG metadata chunk "${type}" (strip ancillary metadata before committing)`);
      }
      off = end;
      if (type === 'IEND') {
        sawIend = true;
        break;
      }
    }
    if (!sawIend) {
      addError(`${label}: missing PNG IEND chunk`);
    } else if (off !== buf.length) {
      addError(`${label}: trailing bytes after PNG IEND chunk`);
    }
    return;
  }

  if (ext === '.webp') {
    if (buf.length < 12 || buf.subarray(0, 4).toString('ascii') !== 'RIFF' || buf.subarray(8, 12).toString('ascii') !== 'WEBP') {
      addError(`${label}: invalid WebP RIFF header`);
      return;
    }
    let off = 12;
    while (off < buf.length) {
      if (off + 8 > buf.length) {
        addError(`${label}: truncated WebP chunk header at offset ${off}`);
        return;
      }
      const fourcc = buf.subarray(off, off + 4).toString('ascii');
      const size = buf.readUInt32LE(off + 4);
      const next = off + 8 + size + (size % 2);
      if (next > buf.length) {
        addError(`${label}: truncated WebP chunk "${fourcc.trim()}" at offset ${off}`);
        return;
      }
      if (FORBIDDEN_WEBP_CHUNKS.has(fourcc)) {
        addError(`${label}: forbidden WebP metadata chunk "${fourcc.trim()}" (strip metadata before committing)`);
      }
      off = next;
    }
  }
}

function rel(filePath) {
  return path.relative(pluginRoot, filePath) || '.';
}

function isContained(base, target) {
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p;
    }
  };
  const relative = path.relative(real(base), real(target));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function addError(message) {
  errors.push(message);
}

function addWarning(message) {
  warnings.push(message);
}

function readJson(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    addError(`${rel(filePath)}: cannot read (${err.code || err.message})`);
    return null;
  }
  try {
    const parsed = JSON.parse(raw.replace(/^﻿/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      addError(`${rel(filePath)}: root must be a JSON object`);
      return null;
    }
    return parsed;
  } catch (err) {
    addError(`${rel(filePath)}: invalid JSON (${err.message})`);
    return null;
  }
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function validateUserConfig(config) {
  if (config === undefined) return;
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    addError('.claude-plugin/plugin.json: userConfig must be an object');
    return;
  }
  for (const [key, entry] of Object.entries(config)) {
    const label = `userConfig.${key}`;
    if (!/^[a-z0-9_]+$/.test(key)) {
      addError(`${label}: key must be lower_snake_case`);
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      addError(`${label}: must be an object`);
      continue;
    }
    if (!USER_CONFIG_TYPES.has(entry.type)) {
      addError(`${label}.type: expected one of ${[...USER_CONFIG_TYPES].join(', ')}`);
    }
    if (!isNonEmptyString(entry.title)) addError(`${label}.title: must be a non-empty string`);
    if (!isNonEmptyString(entry.description)) addError(`${label}.description: must be a non-empty string`);

    const options = entry.options;
    if (options !== undefined) {
      if (!Array.isArray(options) || options.length === 0) {
        addError(`${label}.options: must be a non-empty array when present`);
      } else {
        const seen = new Set();
        for (const option of options) {
          if (!isNonEmptyString(option)) {
            addError(`${label}.options: every option must be a non-empty string`);
            continue;
          }
          if (seen.has(option)) addError(`${label}.options: duplicate option "${option}"`);
          seen.add(option);
        }
        if (typeof entry.default === 'string' && entry.default !== '' && !seen.has(entry.default)) {
          addError(`${label}.default: "${entry.default}" is not one of the declared options`);
        }
      }
    }

    if (entry.default !== undefined) {
      const expected = entry.type === 'number' ? 'number' : entry.type;
      if (expected && typeof entry.default !== expected) {
        addError(`${label}.default: expected ${expected}, got ${typeof entry.default}`);
      }
    }
  }
}

function validatePluginManifest() {
  const manifestPath = path.join(pluginRoot, '.claude-plugin', 'plugin.json');
  const manifest = readJson(manifestPath);
  if (!manifest) return;

  if (!isNonEmptyString(manifest.name) || !PLUGIN_NAME_RE.test(manifest.name)) {
    addError('plugin.json: name must be a lowercase hyphenated slug');
  } else if (path.basename(pluginRoot) !== manifest.name) {
    addWarning(`plugin.json: name "${manifest.name}" differs from directory name "${path.basename(pluginRoot)}"`);
  }
  if (!isNonEmptyString(manifest.version) || !SEMVER_RE.test(manifest.version)) {
    addError('plugin.json: version must be semver (for example 0.2.0)');
  }
  if (!isNonEmptyString(manifest.description)) {
    addError('plugin.json: description must be a non-empty string');
  }
  if (manifest.author !== undefined && (!isNonEmptyString(manifest.author?.name) && !isNonEmptyString(manifest.author))) {
    addError('plugin.json: author must name an author');
  }
  if (manifest.icon !== undefined) {
    if (!isNonEmptyString(manifest.icon)) {
      addError('plugin.json: icon must be a relative path string');
    } else {
      const iconPath = path.resolve(pluginRoot, manifest.icon);
      if (path.isAbsolute(manifest.icon) || !isContained(pluginRoot, iconPath)) {
        addError('plugin.json: icon must stay inside the plugin directory');
      } else if (!fs.existsSync(iconPath) || !fs.statSync(iconPath).isFile()) {
        addError(`plugin.json: icon file not found (${manifest.icon})`);
      } else {
        validateImageMetadata(iconPath, manifest.icon);
      }
    }
  }
  if (manifest.types !== undefined) {
    if (!isNonEmptyString(manifest.types)) {
      addError('plugin.json: types must be a relative path string');
    } else {
      const typesPath = path.resolve(pluginRoot, manifest.types);
      if (path.isAbsolute(manifest.types) || !isContained(pluginRoot, typesPath)) {
        addError('plugin.json: types must stay inside the plugin directory');
      } else if (!fs.existsSync(typesPath) || !fs.statSync(typesPath).isFile()) {
        addError(`plugin.json: types file not found (${manifest.types})`);
      }
    }
  }
  validateUserConfig(manifest.userConfig);
}

function validateHooksManifest() {
  const hooksPath = path.join(pluginRoot, 'hooks', 'hooks.json');
  if (!fs.existsSync(hooksPath)) return;
  const hooks = readJson(hooksPath);
  if (!hooks) return;
  if (!Array.isArray(hooks.modules) || hooks.modules.length === 0) {
    addError('hooks/hooks.json: modules must be a non-empty array');
    return;
  }
  for (const entry of hooks.modules) {
    if (!isNonEmptyString(entry)) {
      addError('hooks/hooks.json: every module entry must be a non-empty string');
      continue;
    }
    if (path.isAbsolute(entry)) {
      addError(`hooks/hooks.json: module path must be relative (${entry})`);
      continue;
    }
    const hooksDir = path.join(pluginRoot, 'hooks');
    const resolved = path.resolve(hooksDir, entry);
    if (!isContained(hooksDir, resolved)) {
      addError(`hooks/hooks.json: module path must stay inside hooks/ (${entry})`);
    } else if (!fs.existsSync(resolved)) {
      addError(`hooks/hooks.json: module not found (${entry})`);
    }
  }
}

function parseFrontmatter(text) {
  if (!text.startsWith('---')) return null;
  const end = text.indexOf('\n---', 3);
  if (end === -1) return null;
  const block = text.slice(3, end);
  const fields = new Map();
  const lines = block.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(lines[i]);
    if (!match) continue;
    let value = match[2];
    if (/^[>|][+-]?$/.test(value.trim())) {
      // Block scalar: keep its indented lines as the value's text.
      const parts = [];
      let j = i + 1;
      while (j < lines.length && (/^\s+/.test(lines[j]) || lines[j].trim() === '')) {
        if (lines[j].trim()) parts.push(lines[j].trim());
        j += 1;
      }
      value = parts.join(' ') || value.trim();
      i = j - 1;
    }
    fields.set(match[1], value);
  }
  return fields;
}

function unquote(value) {
  const trimmed = String(value ?? '').trim();
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function validateSkills() {
  const skillsDir = path.join(pluginRoot, 'skills');
  if (!fs.existsSync(skillsDir)) return;
  for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillFile = path.join(skillsDir, entry.name, 'SKILL.md');
    if (!fs.existsSync(skillFile)) {
      addError(`skills/${entry.name}: missing SKILL.md`);
      continue;
    }
    const fields = parseFrontmatter(fs.readFileSync(skillFile, 'utf8'));
    if (!fields) {
      addError(`skills/${entry.name}/SKILL.md: missing YAML frontmatter`);
      continue;
    }
    for (const key of fields.keys()) {
      if (entry.name === 'migrate' && key === 'disable-model-invocation') continue;
      if (!SKILL_KEYS.has(key)) {
        addError(`skills/${entry.name}/SKILL.md: unsupported frontmatter key "${key}"`);
      }
    }
    if (entry.name === 'migrate' && fields.get('disable-model-invocation') !== 'true') {
      addError('skills/migrate/SKILL.md: disable-model-invocation must be true');
    }
    const name = unquote(fields.get('name'));
    if (!name) {
      addError(`skills/${entry.name}/SKILL.md: name is required`);
    } else if (name !== entry.name) {
      addError(`skills/${entry.name}/SKILL.md: name "${name}" must match the directory name`);
    }
    const description = unquote(fields.get('description'));
    if (!description) {
      addError(`skills/${entry.name}/SKILL.md: description is required`);
    } else if (description.length > 1024) {
      addError(`skills/${entry.name}/SKILL.md: description exceeds 1024 characters`);
    }

    // Relative reference links must stay inside the skill and exist on disk.
    const skillDir = path.join(skillsDir, entry.name);
    const skillDirReal = path.resolve(skillDir);
    for (const match of fs.readFileSync(skillFile, 'utf8').matchAll(/\]\((references\/[^)#\s]+)(?:#[^)]*)?\)/g)) {
      const target = path.resolve(skillDirReal, match[1]);
      if (!isContained(skillDirReal, target)) {
        addError(`skills/${entry.name}/SKILL.md: reference link escapes the skill directory: ${match[1]}`);
      } else if (!fs.existsSync(target)) {
        addError(`skills/${entry.name}/SKILL.md: reference link targets a missing file: ${match[1]}`);
      }
    }
  }
}

function validateMediaAssets() {
  for (const dirName of ['.claude-plugin', '.github']) {
    const dirPath = path.join(pluginRoot, dirName);
    if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) continue;
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (ext !== '.png' && ext !== '.webp') continue;
      const filePath = path.join(dirPath, entry.name);
      validateImageMetadata(filePath, `${dirName}/${entry.name}`);
    }
  }
}

validatePluginManifest();
validateHooksManifest();
validateSkills();
validateMediaAssets();

for (const warning of warnings) process.stderr.write(`warning: ${warning}\n`);
if (errors.length > 0) {
  for (const error of errors) process.stderr.write(`error: ${error}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`Plugin structure is valid (${rel(pluginRoot)}).\n`);
}
