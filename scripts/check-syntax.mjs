#!/usr/bin/env node
// `node --check a.mjs b.mjs` only parses the first file; the rest become argv.
// Run one check per file so CI actually covers every script.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(process.argv[2] || path.join(scriptDir, '..'));

// Discover every module under the plugin root. A new .mjs file must be checked
// without editing this script.
function discoverModules(dir, relDir = '') {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      found.push(...discoverModules(path.join(dir, entry.name), rel));
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      found.push(rel);
    }
  }
  return found;
}

const files = discoverModules(pluginRoot).sort();

const failures = [];
for (const rel of files) {
  const res = spawnSync(process.execPath, ['--check', path.join(pluginRoot, rel)], {
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    failures.push({ rel, detail: `${res.stdout || ''}${res.stderr || ''}`.trim() });
  }
}

if (failures.length > 0) {
  for (const failure of failures) {
    process.stderr.write(`${failure.rel}: ${failure.detail}\n`);
  }
  process.exitCode = 1;
} else {
  process.stdout.write(`Syntax OK (${files.length} files).\n`);
}
