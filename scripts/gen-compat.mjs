#!/usr/bin/env node
// Generates docs/compatibility.md from scripts/lib/compat/baseline.json, the
// provider adapters and scripts/lib/compat/notes.mjs. With --check it writes
// nothing and exits 1 when the committed page differs from the output.
//
// Usage: node scripts/gen-compat.mjs [--check]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASELINE_FILE, loadBaseline } from './lib/compat/drift.mjs';
import { COMPAT_DOC, renderCompatibility } from './lib/compat/render.mjs';
import { atomicWriteFile } from './lib/journal.mjs';
import { listProviders } from './lib/providers/index.mjs';
import { realPathSafe } from './lib/util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The page the generator produces from the committed inputs.
 *
 * @returns {{ ok: true, markdown: string } | { ok: false, error: string }}
 */
export function generateCompatibility() {
  const loaded = loadBaseline(BASELINE_FILE);
  if (!loaded.ok) return { ok: false, error: loaded.error };
  if (!loaded.exists) return { ok: false, error: `Baseline ${BASELINE_FILE} does not exist; run node scripts/canary.mjs --update-baseline` };
  return { ok: true, markdown: renderCompatibility(loaded.baseline, listProviders()) };
}

/**
 * Whether the committed page matches the generator. Line endings are
 * compared as LF, the form .gitattributes stores.
 *
 * @returns {{ ok: boolean, error: string | null }}
 */
export function checkCompatibilityDoc() {
  const generated = generateCompatibility();
  if (!generated.ok) return { ok: false, error: generated.error };
  const file = path.join(ROOT, COMPAT_DOC);
  let committed;
  try {
    committed = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  } catch (err) {
    return { ok: false, error: `${COMPAT_DOC} cannot be read: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (committed !== generated.markdown) {
    return { ok: false, error: `${COMPAT_DOC} is out of date; run node scripts/gen-compat.mjs` };
  }
  return { ok: true, error: null };
}

function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== '--check');
  if (unknown.length > 0) {
    console.error(`gen-compat: unknown argument ${unknown[0]}. Usage: node scripts/gen-compat.mjs [--check]`);
    return 1;
  }
  if (args.includes('--check')) {
    const res = checkCompatibilityDoc();
    if (!res.ok) {
      console.error(`gen-compat: ${res.error}`);
      return 1;
    }
    console.log(`${COMPAT_DOC} is up to date.`);
    return 0;
  }
  const generated = generateCompatibility();
  if (!generated.ok) {
    console.error(`gen-compat: ${generated.error}`);
    return 1;
  }
  atomicWriteFile(path.join(ROOT, COMPAT_DOC), generated.markdown);
  console.log(`Wrote ${COMPAT_DOC}.`);
  return 0;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  /** @param {string} p */
  const real = (p) => { try { return realPathSafe(p); } catch { return path.resolve(p); } };
  const self = real(fileURLToPath(import.meta.url));
  const invoked = real(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === invoked.toLowerCase() : self === invoked;
}

if (isMainModule()) {
  process.exitCode = main();
}
