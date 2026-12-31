// Offline workloads. Timing depends on the machine and filesystem.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBudgetMeter } from '../scripts/lib/budget/usage.mjs';
import { loadManifest, manifestIntegrity, recordCreatedFile, saveManifest } from '../scripts/lib/migrate/manifest.mjs';

const meter = createBudgetMeter({ limits: { tokens: null, cost_usd: null, min_quota_percent: null } });
const started = performance.now();
for (let i = 0; i < 100000; i++) meter.observeStep(i % 50000, { inputTokens: i < 50000 ? 1 : 2 });
assert.equal(meter.snapshot().used.tokens, 100000);
console.log('100000 budget updates including 50000 replacements, ms', Math.round(performance.now() - started));

const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-benchmark-'));
try {
  const stateDir = path.join(homeDir, 'state');
  fs.mkdirSync(stateDir);
  const paths = { homeDir, stateDir, geminiConfigDir: path.join(homeDir, '.gemini'),
    manifestKeyPath: path.join(homeDir, 'key'), manifestPath: path.join(stateDir, 'manifest.json') };
  const manifest = loadManifest(paths);
  const index = new Map();
  const start = performance.now();
  for (let i = 1; i <= 1500; i++) {
    recordCreatedFile(manifest, path.join(stateDir, 'item-' + i), 'a'.repeat(64), index);
    if (i % 25 === 0) saveManifest(paths.manifestPath, manifest);
  }
  const loaded = loadManifest(paths);
  assert.equal(manifestIntegrity(loaded).status, 'verified');
  assert.equal(loaded.created_files.length, 1500);
  console.log('1500 entries, 60 signed checkpoints and verified reload, ms', Math.round(performance.now() - start));
} finally {
  fs.rmSync(homeDir, { recursive: true, force: true });
}
