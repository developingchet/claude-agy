// Run-level setup and reporting for `--enforce client`: loads the Claude Code
// rules, copies the workspace, opens the answer channel and builds the ACP
// policy broker; afterwards reverts refused writes and turns the broker's
// record into the envelope's policy fields and outcome.

import fs from 'node:fs';
import { createAcpPolicyBroker } from './acp-policy.mjs';
import { EXIT } from './cli.mjs';
import { loadClientRules } from './client-rules.mjs';
import { validateFilePath } from './host-env.mjs';
import { writeProgressLine } from './progress.mjs';
import { createWorkspaceGuard } from './workspace-guard.mjs';

/**
 * @typedef {object} ClientEnforcementOptions
 * @property {string|null} answerDir
 * @property {number} answerTimeout seconds
 * @property {boolean} isolated
 *
 * @typedef {object} ClientPolicyReport
 * @property {import('./acp-policy.mjs').PolicyViolation[]} violations
 * @property {import('./acp-policy.mjs').DecisionRecord[]} decisions
 * @property {{sources: string[], counts: {allow: number, ask: number, deny: number}, answer_channel: boolean, workspace_copy: {files: number, copied: number, truncated: boolean}}} provenance
 */

/**
 * Prepare client enforcement for one ACP run.
 * @param {object} args
 * @param {ClientEnforcementOptions} args.opts
 * @param {string} args.cwd workspace the session runs in
 * @param {string[]} args.addDirs
 * @param {string} args.homeDir
 * @param {NodeJS.ProcessEnv} args.env
 * @param {string[]} args.preWarnings
 */
export function prepareClientEnforcement({ opts, cwd, addDirs, homeDir, env, preWarnings }) {
  const platform = process.platform === 'win32' ? 'win32' : 'posix';
  const rules = loadClientRules({ cwd, env, homeDir, includeProjectSettings: !opts.isolated, platform: process.platform });
  preWarnings.push(...rules.warnings);
  /** @type {string|null} */
  let answerDir = null;
  if (opts.answerDir !== null) {
    answerDir = validateFilePath(opts.answerDir, '--answer-dir');
    fs.mkdirSync(answerDir, { recursive: true });
  } else {
    preWarnings.push('No --answer-dir: requests that need a person are denied under client enforcement');
  }
  const guard = createWorkspaceGuard({ roots: [cwd, ...addDirs], env });
  if (guard.stats.truncated) {
    preWarnings.push(`The pre-run workspace copy is partial (${guard.stats.copied} of ${guard.stats.files} files); a refused write to an uncopied file cannot be reverted`);
  }
  const broker = createAcpPolicyBroker({
    rules,
    ctx: { cwd, home: homeDir, platform },
    guard,
    answerDir,
    answerTimeoutMs: opts.answerTimeout * 1000,
    emit: writeProgressLine,
  });

  return {
    broker,
    /**
     * Revert refused writes and release the workspace copy. Call once the
     * AGY process tree has stopped.
     * @returns {ClientPolicyReport}
     */
    finish() {
      try {
        const violations = broker.finalize();
        return {
          violations,
          decisions: broker.decisions(),
          provenance: {
            sources: rules.sources,
            counts: rules.counts,
            answer_channel: answerDir !== null,
            workspace_copy: { files: guard.stats.files, copied: guard.stats.copied, truncated: guard.stats.truncated },
          },
        };
      } finally {
        guard.cleanup();
      }
    },
  };
}

/**
 * Outcome of a client-enforced run: a policy violation is a permission
 * failure whatever AGY reported, and a denial names the client policy.
 * @param {{status: string, exitCode: number, error: string|null}} outcome
 * @param {ClientPolicyReport|null} report
 */
export function applyClientOutcome(outcome, report) {
  if (!report) return outcome;
  if (report.violations.length > 0) {
    const unreverted = report.violations.filter((v) => !v.reverted);
    const first = report.violations[0];
    const what = first.path ? `write to ${first.path}` : `command ${first.command}`;
    const tail = unreverted.length > 0
      ? ` ${unreverted.length} change(s) could NOT be reverted; inspect policy_violations and the workspace before continuing.`
      : ' The refused change(s) were reverted.';
    return {
      ...outcome,
      status: 'PERMISSION_DENIED',
      exitCode: EXIT.PERMISSION_DENIED,
      error: `Client policy stopped the run: ${what} was refused (${first.decision}${first.rule ? `, rule ${first.rule}` : ''}).${tail}`,
    };
  }
  if (outcome.exitCode === EXIT.PERMISSION_DENIED) {
    return {
      ...outcome,
      error: 'Action denied by the client-side Claude Code policy. Hint: Check the deny/ask rules in your Claude settings, or answer the permission question when the run asks.',
    };
  }
  return outcome;
}
