// Project instruction files a delegated agent should follow: CLAUDE.md and
// AGENTS.md at the workspace root, .claude/CLAUDE.md, and the Markdown files
// directly under .claude/rules/. Only files inside the workspace are read;
// CLAUDE.local.md stays out because it holds one person's private notes.

import fs from 'node:fs';
import path from 'node:path';
import { readWorkspaceText, resolveWorkspacePath } from './workspace-fs.mjs';

export const RULE_LIMITS = Object.freeze({
  maxRuleFiles: 24,
  maxBytesPerFile: 32 * 1024,
});

const ROOT_RULE_FILES = ['AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md'];

/**
 * @typedef {import('./workspace-fs.mjs').Workspace} Workspace
 * @typedef {import('./workspace-fs.mjs').FileText} FileText
 */

/**
 * Workspace-relative paths of the instruction files that exist.
 * @param {Workspace} ws
 * @returns {string[]}
 */
export function listProjectRuleFiles(ws) {
  /** @type {string[]} */
  const found = [];
  for (const rel of ROOT_RULE_FILES) {
    try {
      const r = resolveWorkspacePath(ws, rel);
      if (r.exists && fs.statSync(r.real).isFile()) found.push(r.rel);
    } catch {}
  }
  let entries = [];
  try {
    const rulesDir = resolveWorkspacePath(ws, '.claude/rules');
    if (rulesDir.exists) entries = fs.readdirSync(rulesDir.real, { withFileTypes: true });
  } catch {}
  const ruleNames = entries
    .filter((e) => e.isFile() && /\.md$/i.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
  for (const name of ruleNames) found.push(path.posix.join('.claude/rules', name));
  return found.slice(0, RULE_LIMITS.maxRuleFiles);
}

/**
 * Read the project instruction files, bounded and redacted.
 * @param {Workspace} ws
 * @param {{maxBytesPerFile?: number}} [opts]
 * @returns {{files: FileText[], skipped: {path: string, reason: string}[]}}
 */
export function readProjectRules(ws, { maxBytesPerFile = RULE_LIMITS.maxBytesPerFile } = {}) {
  /** @type {FileText[]} */
  const files = [];
  /** @type {{path: string, reason: string}[]} */
  const skipped = [];
  for (const rel of listProjectRuleFiles(ws)) {
    try {
      files.push(readWorkspaceText(ws, rel, { maxBytes: maxBytesPerFile }));
    } catch (err) {
      skipped.push({ path: rel, reason: err?.reason || 'unreadable' });
    }
  }
  return { files, skipped };
}
