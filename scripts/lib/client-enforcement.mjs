// Run-level setup and reporting for `--enforce client`: loads the Claude Code
// rules, copies the workspace, opens the answer channel and builds the ACP
// policy broker; afterwards reverts refused writes and turns the broker's
// record into the envelope's policy fields and outcome.

import fs from 'node:fs';
import path from 'node:path';
import { createAcpPolicyBroker } from './acp-policy.mjs';
import { CliError, EXIT } from './cli.mjs';
import { loadClientRules } from './client-rules.mjs';
import { validateFilePath } from './host-env.mjs';
import { ANSWER_FILE_SUFFIX } from './permission-answers.mjs';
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
  // A settings file that exists but cannot be read may hold deny rules; the
  // run does not start without them.
  if (rules.errors.length > 0) {
    throw new CliError(`${rules.errors.join('; ')}. Client enforcement does not run without every Claude settings file's rules; fix or remove the file.`);
  }
  /** @type {string|null} */
  let answerDir = null;
  if (opts.answerDir !== null) {
    answerDir = openAnswerDir(validateFilePath(opts.answerDir, '--answer-dir'));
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
        if (answerDir) closeAnswerDir(answerDir);
      }
    },
  };
}

/**
 * Create the answer directory owner-only, or accept an existing one only when
 * it is a real directory this user owns that nobody else can write to. A
 * directory someone else made in a shared temporary folder could otherwise
 * carry answers they wrote.
 * @param {string} dir
 * @returns {string}
 */
function openAnswerDir(dir) {
  try {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== 'EEXIST') throw err;
  }
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new CliError(`--answer-dir ${dir} is not a plain directory`);
  }
  if (process.platform !== 'win32') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    if ((uid !== null && st.uid !== uid) || (st.mode & 0o022) !== 0) {
      throw new CliError(`--answer-dir ${dir} must be owned by this user and not writable by others`);
    }
  }
  return dir;
}

/**
 * Remove answers nobody collected, and the directory once it is empty.
 * @param {string} dir
 */
function closeAnswerDir(dir) {
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith('perm-') && name.endsWith(ANSWER_FILE_SUFFIX)) fs.rmSync(path.join(dir, name), { force: true });
    }
    fs.rmdirSync(dir);
  } catch {}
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
    const what = first.access === 'command' ? `command ${first.command}`
      : first.access === 'fetch' ? `fetch of ${first.url}`
        : `${first.access} ${first.path ? `of ${first.path}` : 'with no path'}`;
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
