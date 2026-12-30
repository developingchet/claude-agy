// End-to-end migrate/sync/permission/hook-bridge test executed automatically by npm test and CI.

import assert from 'node:assert/strict';
import test from 'node:test';

import { runMigrateSyncE2e } from './e2e-migrate-sync.mjs';

test('end-to-end migrate, sync, dynamic MCP guard, plugin aliases, and bridge matcher gating', () => {
  const result = runMigrateSyncE2e();
  assert.equal(result.ok, true);
  assert.ok(result.steps.every((step) => step.ok === true));
  assert.equal(result.steps.length, 8);
});
