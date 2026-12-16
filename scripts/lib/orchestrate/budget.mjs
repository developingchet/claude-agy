// A token or cost budget shared by the child runs of one orchestration
// command (task, fanout, review). Each child starts with a share of what is
// left as its own --max-tokens / --max-cost (or, for a fanout task, as its own
// --budget-tokens / --budget-cost), so the children together stay within the
// budget up to the overshoot of each child's last step. Children running at
// the same time split what is left between them; a child's unused share
// returns to the pool when it ends. A child whose usage cannot be read (it
// was killed or crashed before reporting) is counted as having spent its
// whole share, so retries of a failing child cannot each spend a share
// unaccounted. Once nothing is left no child starts.

import { fail } from '../cli.mjs';
import { MAX_TOKEN_BUDGET, validateCostBudget } from '../plugin-config.mjs';
import { normalizeUsage } from '../budget/usage.mjs';

export const BUDGET_FLAG_SPECS = Object.freeze({
  '--budget-tokens': { type: 'int', key: 'budgetTokens', min: 1, max: MAX_TOKEN_BUDGET },
  '--budget-cost': { type: 'string', key: 'budgetCost' },
});

/**
 * @typedef {{tokens: number | null, cost_usd: number | null}} Amounts
 * @typedef {{id: number, tokens: number | null, cost_usd: number | null}} Reservation
 */

/**
 * @param {number} n
 */
function floorMicro(n) {
  return Math.floor(n * 1e6) / 1e6;
}

/**
 * Usage a child reported: the run or task envelope's budget block, or the
 * run's raw usage when it ran without one.
 * @param {any} envelope
 * @returns {Amounts}
 */
export function childUsage(envelope) {
  const used = envelope?.budget?.used;
  if (used && typeof used === 'object') {
    return {
      tokens: Number.isSafeInteger(used.tokens) && used.tokens >= 0 ? used.tokens : null,
      cost_usd: Number.isFinite(used.cost_usd) && used.cost_usd >= 0 ? used.cost_usd : null,
    };
  }
  const u = normalizeUsage(envelope?.usage);
  return { tokens: u ? u.tokens : null, cost_usd: null };
}

/**
 * @param {{budgetTokens?: number | null, budgetCost?: string | null}} opts
 */
export function createSharedBudget(opts) {
  /** @type {Amounts} */
  const limits = {
    tokens: Number.isInteger(opts.budgetTokens) ? /** @type {number} */ (opts.budgetTokens) : null,
    cost_usd: opts.budgetCost !== null && opts.budgetCost !== undefined ? validateCostBudget(opts.budgetCost, '--budget-cost') : null,
  };
  const active = limits.tokens !== null || limits.cost_usd !== null;
  const used = { tokens: 0, cost_usd: 0 };
  /** @type {Map<number, Reservation>} */
  const running = new Map();
  let nextId = 1;
  let exhausted = false;
  let stopped = 0;
  let costUnknown = false;
  let usageUnknown = false;
  /** @type {string[]} */
  const skipped = [];

  const reservedTotal = (/** @type {'tokens' | 'cost_usd'} */ key) => {
    let sum = 0;
    for (const r of running.values()) sum += r[key] ?? 0;
    return sum;
  };

  return {
    active,
    limits,
    /**
     * A share of the budget for a child about to start, or null when the
     * budget is spent. `slots` is how many children could start now,
     * this one included.
     * @param {number} [slots]
     * @returns {Reservation | null}
     */
    reserve(slots = 1) {
      if (!active) return { id: 0, tokens: null, cost_usd: null };
      const n = Math.max(1, Math.floor(slots));
      /** @type {Reservation} */
      const r = { id: nextId, tokens: null, cost_usd: null };
      if (limits.tokens !== null) {
        const left = limits.tokens - used.tokens - reservedTotal('tokens');
        const share = Math.floor(left / n);
        if (share < 1) { exhausted = true; return null; }
        r.tokens = share;
      }
      if (limits.cost_usd !== null) {
        const left = limits.cost_usd - used.cost_usd - reservedTotal('cost_usd');
        const share = floorMicro(left / n);
        if (share <= 0) { exhausted = true; return null; }
        r.cost_usd = share;
      }
      nextId += 1;
      running.set(r.id, r);
      return r;
    },
    /**
     * Release a reservation and count what the child used. Usage the child
     * did not report counts as its whole share.
     * @param {Reservation | null} r
     * @param {any} envelope the child's envelope
     */
    settle(r, envelope) {
      if (!active || !r) return;
      running.delete(r.id);
      const u = childUsage(envelope);
      // Incomplete run measurements are lower bounds. Nested tasks have
      // already retained the affected share and must not be charged twice.
      if (envelope?.budget?.usage_incomplete && envelope.budget.measurement === 'live') {
        if (r.tokens !== null) u.tokens = Math.max(u.tokens ?? 0, r.tokens);
        if (r.cost_usd !== null) u.cost_usd = Math.max(u.cost_usd ?? 0, r.cost_usd);
      }
      // Nested tasks have already charged missing reservations in their totals.
      if (envelope?.budget?.usage_incomplete) usageUnknown = true;
      if (envelope?.budget?.cost_incomplete) costUnknown = true;
      if (u.tokens !== null) used.tokens += u.tokens;
      else if (r.tokens !== null) {
        used.tokens += r.tokens;
        usageUnknown = true;
      }
      if (u.cost_usd !== null) used.cost_usd = floorMicro(used.cost_usd + u.cost_usd + 1e-9);
      else if (r.cost_usd !== null && (u.tokens === null || u.tokens > 0)) {
        used.cost_usd = floorMicro(used.cost_usd + r.cost_usd + 1e-9);
        costUnknown = true;
      }
      // A child stopped by its share, or a task whose own children were.
      if (envelope?.exit_code === 18 || envelope?.budget?.exhausted || envelope?.budget?.children_stopped) stopped += 1;
    },
    /** @param {string} id */
    skip(id) {
      exhausted = true;
      skipped.push(id);
    },
    /**
     * `run` flags for a reservation.
     * @param {Reservation | null} r
     * @returns {string[]}
     */
    runArgs(r) {
      if (!r) return [];
      return [
        ...(r.tokens !== null ? ['--max-tokens', String(r.tokens)] : []),
        ...(r.cost_usd !== null ? ['--max-cost', String(r.cost_usd)] : []),
      ];
    },
    /**
     * Budget flags for a child orchestration command (`task` under `fanout`).
     * @param {Reservation | null} r
     * @returns {string[]}
     */
    taskArgs(r) {
      if (!r) return [];
      return [
        ...(r.tokens !== null ? ['--budget-tokens', String(r.tokens)] : []),
        ...(r.cost_usd !== null ? ['--budget-cost', String(r.cost_usd)] : []),
      ];
    },
    /** The budget stopped a child or kept one from starting. */
    get limited() { return exhausted || stopped > 0; },
    report() {
      if (!active) return null;
      const spent = (limits.tokens !== null && used.tokens >= limits.tokens)
        || (limits.cost_usd !== null && used.cost_usd >= limits.cost_usd);
      return {
        limits: { ...limits },
        used: { tokens: used.tokens, cost_usd: limits.cost_usd !== null ? used.cost_usd : null },
        remaining: {
          tokens: limits.tokens !== null ? Math.max(0, limits.tokens - used.tokens) : null,
          cost_usd: limits.cost_usd !== null ? Math.max(0, floorMicro(limits.cost_usd - used.cost_usd)) : null,
        },
        exhausted: exhausted || spent,
        children_stopped: stopped,
        ...(skipped.length ? { skipped } : {}),
        ...(costUnknown ? { cost_incomplete: true } : {}),
        ...(usageUnknown ? { usage_incomplete: true } : {}),
      };
    },
  };
}

/** @typedef {ReturnType<typeof createSharedBudget>} SharedBudget */

/**
 * Refuses a budget flag given both to the orchestration command and after
 * "--", where it would apply to every child in full.
 * @param {string[]} passthrough
 */
export function assertNoRunBudgetConflict(passthrough) {
  for (const tok of passthrough) {
    if (tok === '--budget-tokens' || tok.startsWith('--budget-tokens=') || tok === '--budget-cost' || tok.startsWith('--budget-cost=')) {
      fail('--budget-tokens and --budget-cost belong before "--"; after it they would be passed to every run');
    }
  }
}

/**
 * Refuses a shared budget with --context-mcp. The context server runs each
 * child over ACP, where AGY reports usage only after the turn, so every
 * child would refuse its share.
 * @param {SharedBudget} budget
 * @param {{contextMcp?: boolean}} opts
 * @param {{transport?: string | null}} seen run flags found after "--"
 */
export function assertBudgetWithoutContextMcp(budget, opts, seen) {
  if (budget.active && opts.contextMcp && (!seen.transport || seen.transport === 'acp')) {
    fail('--budget-tokens and --budget-cost cannot be combined with --context-mcp: the context server needs ACP, which reports usage only after the turn has ended');
  }
}
