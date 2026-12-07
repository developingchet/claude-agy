// Merge plan for fan-out branches, computed in memory with
// `git merge-tree --write-tree`: which pairs of branches conflict, and in
// which order the branches merge one after another onto the base. Only
// unreferenced commit objects are written; no ref, index or file changes.

import { gitOk, mergeTree } from './git-ops.mjs';

/**
 * @typedef {{id: string, ref: string, changed: number}} PlanBranch
 */

/**
 * @param {string} root
 * @param {string} base commit the branches started from
 * @param {PlanBranch[]} branches
 * @param {{repo?: import('./git-ops.mjs').RepoGuard|null}} [opts]
 */
export function computeMergePlan(root, base, branches, { repo = null } = {}) {
  const order = [...branches].sort((a, b) => a.changed - b.changed || a.id.localeCompare(b.id));
  /** @type {{a: string, b: string, conflicts: string[]}[]} */
  const pairwise = [];
  for (let i = 0; i < order.length; i += 1) {
    for (let j = i + 1; j < order.length; j += 1) {
      const m = mergeTree(root, order[i].ref, order[j].ref, { repo });
      if (!m.clean) pairwise.push({ a: order[i].id, b: order[j].id, conflicts: m.error ? [`(merge-tree failed: ${m.error})`] : m.conflicts });
    }
  }
  let accum = base;
  /** @type {{id: string, ref: string, merges_cleanly: boolean, conflicts: string[], error?: string}[]} */
  const steps = [];
  for (const b of order) {
    const m = mergeTree(root, accum, b.ref, { repo });
    if (m.error) {
      steps.push({ id: b.id, ref: b.ref, merges_cleanly: false, conflicts: [], error: m.error });
      continue;
    }
    if (m.clean && m.tree) {
      accum = gitOk(root, [
        '-c', 'user.name=claude-agy', '-c', 'user.email=claude-agy@localhost',
        'commit-tree', m.tree, '-p', accum, '-p', b.ref, '-m', `merge plan: ${b.id}`,
      ], { repo }).trim();
      steps.push({ id: b.id, ref: b.ref, merges_cleanly: true, conflicts: [] });
    } else {
      steps.push({ id: b.id, ref: b.ref, merges_cleanly: false, conflicts: m.conflicts });
    }
  }
  const clean = steps.filter((s) => s.merges_cleanly);
  return {
    base,
    order: order.map((b) => b.id),
    steps,
    pairwise_conflicts: pairwise,
    all_merge_cleanly: clean.length === steps.length,
    suggested_commands: clean.map((s) => `git merge --no-ff ${s.ref}`),
    note: 'Nothing was merged. Branches are ordered by the number of files they change; a step that conflicts is skipped and later steps are planned without it.',
  };
}
