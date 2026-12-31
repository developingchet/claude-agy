#!/usr/bin/env node
// Offline documentation checks: relative links resolve, community files exist,
// issue forms carry the structure GitHub needs, the declared versions agree,
// and docs/compatibility.md matches what scripts/gen-compat.mjs generates from
// the capability baseline. It deliberately does not fetch external links (CI has no network
// guarantee and unauthenticated link checks are rate-limited), and the
// issue-form check is structural rather than the full GitHub form schema.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCompatibilityDoc } from './gen-compat.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const errors = [];
let markdownFiles = 0;
let checkedLinks = 0;
let checkedForms = 0;

const REQUIRED_FILES = [
  'README.md',
  'LICENSE',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'SUPPORT.md',
  'CODE_OF_CONDUCT.md',
  'AGENTS.md',
  'CHANGELOG.md',
  'package.json',
  '.gitattributes',
  '.gitignore',
  '.github/PULL_REQUEST_TEMPLATE.md',
  '.github/dependabot.yml',
  '.github/ISSUE_TEMPLATE/bug_report.yml',
  '.github/ISSUE_TEMPLATE/feature_request.yml',
  '.github/ISSUE_TEMPLATE/config.yml',
  '.claude-plugin/plugin.json',
  '.claude-plugin/marketplace.json',
  '.claude-plugin/icon.png',
  'docs/compatibility.md',
  'docs/containment.md',
  'docs/client-enforcement.md',
  'docs/migration.md',
  'docs/mcp-and-profiles.md',
  'docs/models.md',
  'docs/native-cli.md',
];

function rel(target) {
  return path.relative(ROOT, target).replace(/\\/g, '/');
}

function readJson(relativePath) {
  const file = path.join(ROOT, relativePath);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    errors.push(`${relativePath}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function walkMarkdown(dir, results) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdown(full, results);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      results.push(full);
    }
  }
}

function stripCode(text) {
  return text
    .replace(/```[\s\S]*?```/g, '')
    .replace(/~~~[\s\S]*?~~~/g, '')
    .replace(/`[^`\n]*`/g, '');
}

function checkLinks(file) {
  const text = stripCode(fs.readFileSync(file, 'utf8'));
  const linkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  for (const match of text.matchAll(linkRe)) {
    let target = match[1];
    if (!target || target.startsWith('#')) continue;
    if (/^(?:https?:|mailto:|tel:)/i.test(target)) continue;
    target = target.replace(/^<|>$/g, '');
    const hashIndex = target.indexOf('#');
    if (hashIndex !== -1) target = target.slice(0, hashIndex);
    if (!target) continue;
    try {
      target = decodeURIComponent(target);
    } catch {
      // Keep the literal target when it is not valid percent-encoding.
    }
    checkedLinks += 1;
    const resolved = path.resolve(path.dirname(file), target);
    if (!fs.existsSync(resolved)) {
      errors.push(`${rel(file)}: relative link does not resolve: ${match[1]}`);
    }
  }
}

function checkIssueForm(relativePath) {
  const file = path.join(ROOT, relativePath);
  const text = fs.readFileSync(file, 'utf8');
  checkedForms += 1;
  for (const [label, pattern] of /** @type {Array<[string, RegExp]>} */ ([
    ['name', /^name:\s*\S/m],
    ['description', /^description:\s*\S/m],
    ['body', /^body:\s*$/m],
  ])) {
    if (!pattern.test(text)) errors.push(`${relativePath}: missing top-level "${label}"`);
  }
  const allowedTypes = new Set(['markdown', 'input', 'textarea', 'dropdown', 'checkboxes']);
  const types = [...text.matchAll(/^\s*-\s*type:\s*([a-z]+)\s*$/gm)].map((m) => m[1]);
  if (types.length === 0) errors.push(`${relativePath}: no form elements found`);
  for (const type of types) {
    if (!allowedTypes.has(type)) errors.push(`${relativePath}: unsupported form element type "${type}"`);
  }
  const ids = [...text.matchAll(/^\s*id:\s*([A-Za-z0-9_-]+)\s*$/gm)].map((m) => m[1]);
  if (new Set(ids).size !== ids.length) errors.push(`${relativePath}: duplicate element ids`);
}

function checkContactLinks() {
  const relativePath = '.github/ISSUE_TEMPLATE/config.yml';
  const text = fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
  if (!/^contact_links:/m.test(text)) errors.push(`${relativePath}: missing contact_links`);
  for (const match of text.matchAll(/^\s*url:\s*(\S+)\s*$/gm)) {
    if (!/^https:\/\//i.test(match[1])) errors.push(`${relativePath}: contact link is not https: ${match[1]}`);
  }
}

function checkVersions() {
  const plugin = readJson('.claude-plugin/plugin.json');
  const pkg = readJson('package.json');
  if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME !== `v${plugin?.version}`) {
    errors.push(`Release tag ${process.env.GITHUB_REF_NAME} does not match plugin version ${plugin?.version}`);
  }
  if (plugin && pkg && plugin.version !== pkg.version) {
    errors.push(`package.json version ${pkg.version} differs from plugin.json version ${plugin.version}`);
  }
  if (pkg) {
    const enginesMatch = /^>=\s*(\d+)/.exec(String(pkg.engines?.node ?? ''));
    if (!enginesMatch || Number(enginesMatch[1]) < 22) {
      errors.push('package.json: engines.node must declare Node.js 22 or later');
    }
  }
}

function checkSkillFrontmatter() {
  const portableKeys = new Set(['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools']);
  const skills = [
    { relativePath: 'skills/delegate/SKILL.md', expectUserOnly: false },
    { relativePath: 'skills/migrate/SKILL.md', expectUserOnly: true },
  ];
  for (const { relativePath, expectUserOnly } of skills) {
    const file = path.join(ROOT, relativePath);
    if (!fs.existsSync(file)) {
      errors.push(`missing skill: ${relativePath}`);
      continue;
    }
    const text = fs.readFileSync(file, 'utf8');
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
    if (!match) {
      errors.push(`${relativePath}: missing YAML frontmatter`);
      continue;
    }
    const skillVersion = /^  version:\s*"([^"]+)"\s*$/m.exec(match[1])?.[1];
    const pluginVersion = readJson('.claude-plugin/plugin.json')?.version;
    if (skillVersion !== pluginVersion) errors.push(`${relativePath}: metadata.version must match ${pluginVersion}`);
    const keys = [...match[1].matchAll(/^([A-Za-z0-9_-]+):/gm)].map((m) => m[1]);
    const userOnly = /^disable-model-invocation:\s*true\s*$/m.test(match[1]);
    for (const key of keys) {
      if (!portableKeys.has(key) && key !== 'disable-model-invocation') {
        errors.push(`${relativePath}: unsupported frontmatter field "${key}"`);
      }
    }
    const folder = path.basename(path.dirname(file));
    if (!keys.includes('name')) errors.push(`${relativePath}: missing name`);
    if (!keys.includes('description')) errors.push(`${relativePath}: missing description`);
    if (expectUserOnly && !userOnly) {
      errors.push(`${relativePath}: must keep the Claude Code disable-model-invocation: true extension`);
    }
    if (!expectUserOnly && keys.includes('disable-model-invocation')) {
      errors.push(`${relativePath}: must stay portable; remove disable-model-invocation`);
    }
    // A skill's name is its directory name; this is what makes /agy:<skill> resolve.
    const nameMatch = /^name:\s*["']?([A-Za-z0-9-]+)["']?\s*$/m.exec(match[1]);
    if (nameMatch && nameMatch[1] !== folder) {
      errors.push(`${relativePath}: name "${nameMatch[1]}" differs from directory "${folder}"`);
    }
  }
}

function checkMarketplace() {
  const market = readJson('.claude-plugin/marketplace.json');
  const plugin = readJson('.claude-plugin/plugin.json');
  if (!market || !plugin) return;
  if (typeof market.name !== 'string' || !market.name) errors.push('marketplace.json: missing name');
  if (!market.owner || typeof market.owner.name !== 'string' || !market.owner.name) {
    errors.push('marketplace.json: missing owner.name');
  }
  if (!Array.isArray(market.plugins) || market.plugins.length === 0) {
    errors.push('marketplace.json: plugins must be a non-empty array');
    return;
  }
  const entry = market.plugins.find((item) => item && item.name === plugin.name);
  if (!entry) {
    errors.push(`marketplace.json: no entry for plugin "${plugin.name}"`);
  } else if (entry.source !== './') {
    errors.push(`marketplace.json: plugin "${plugin.name}" source must be "./" for a root plugin`);
  }
}

for (const relativePath of REQUIRED_FILES) {
  if (!fs.existsSync(path.join(ROOT, relativePath))) {
    errors.push(`missing required file: ${relativePath}`);
  }
}

const markdown = [];
walkMarkdown(ROOT, markdown);
for (const file of markdown) {
  markdownFiles += 1;
  checkLinks(file);
}
for (const form of ['.github/ISSUE_TEMPLATE/bug_report.yml', '.github/ISSUE_TEMPLATE/feature_request.yml']) {
  if (fs.existsSync(path.join(ROOT, form))) checkIssueForm(form);
}
if (fs.existsSync(path.join(ROOT, '.github/ISSUE_TEMPLATE/config.yml'))) checkContactLinks();
checkSkillFrontmatter();
checkMarketplace();
checkVersions();
if (fs.existsSync(path.join(ROOT, 'docs/compatibility.md'))) {
  const compat = checkCompatibilityDoc();
  if (!compat.ok) errors.push(compat.error);
}

if (errors.length > 0) {
  for (const error of errors) console.error(`check-docs: ${error}`);
  console.error(`Documentation check failed (${errors.length} problem(s)).`);
  process.exit(1);
}

console.log(
  `Documentation OK (${markdownFiles} Markdown files, ${checkedLinks} relative links, ${checkedForms} issue forms).`
);
