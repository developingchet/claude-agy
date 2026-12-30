// `fanout`: run independent tasks side by side, each in its own git worktree
// on its own branch (agy/fanout/<run-id>/<task-id>) started from HEAD, each
// with `task` semantics (context bundle, verification, retries). The result
// of every task is committed to its branch; nothing is merged. --merge-plan
// adds a merge order and the conflicts git merge-tree finds.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXIT, emitJson, fail } from '../cli.mjs';
import { resolveCacheDirForIo, validateDirectoryPath, validateFilePath } from '../host-env.mjs';
import { assertNotPrivateFile } from '../context/workspace-fs.mjs';
import { atomicWriteFile } from '../journal.mjs';
import { isInsideRoot } from '../util.mjs';
import { resolveRealPath } from '../workspace-guard.mjs';
import { inspectRunPassthrough, parseFlags } from './args.mjs';
import { BUDGET_FLAG_SPECS, assertBudgetWithoutContextMcp, assertNoRunBudgetConflict, createSharedBudget } from './budget.mjs';
import { runAgySubcommand } from './child-run.mjs';
import {
  GitIntegrityError,
  assertRepoUnchanged,
  captureRepoGuard,
  changedBetween,
  diffStat,
  git,
  gitOk,
  guardChanges,
  pathInRepo,
  repoState,
  workTreeTree,
} from './git-ops.mjs';
import { computeMergePlan } from './merge-plan.mjs';
import { parseVerifyCommand } from './verify.mjs';

export const FANOUT_LIMITS = Object.freeze({
  maxTasks: 16,
  maxConcurrency: 8,
  defaultConcurrency: 2,
  maxTasksFileBytes: 1024 * 1024,
});

const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FANOUT_FLAGS = {
  '--tasks': { type: 'string', key: 'tasks' },
  '--cwd': { type: 'string', key: 'cwd' },
  '--concurrency': { type: 'int', key: 'concurrency', min: 1, max: FANOUT_LIMITS.maxConcurrency },
  '--retries': { type: 'int', key: 'retries', min: 0, max: 5 },
  '--route': { type: 'string', key: 'route' },
  '--context-mcp': { type: 'bool', key: 'contextMcp' },
  '--merge-plan': { type: 'bool', key: 'mergePlan' },
  '--keep': { type: 'bool', key: 'keep' },
  ...BUDGET_FLAG_SPECS,
};

/**
 * @typedef {import('./git-ops.mjs').RepoGuard} RepoGuard
 * @typedef {{id: string, prompt: string|null, promptFile: string|null, files: string[], verify: string[], model: string|null, effort: string|null, retries: number|null}} FanoutTask
 */

/**
 * @param {unknown} v
 * @param {string} label
 * @returns {string[]}
 */
function stringList(v, label) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim())) fail(`${label} must be an array of non-empty strings`);
  return /** @type {string[]} */ (v);
}

/**
 * @param {unknown} v
 * @param {string} label
 * @returns {string|null}
 */
function optString(v, label) {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || !v.trim() || v.includes('\0')) fail(`${label} must be a non-empty string`);
  return /** @type {string} */ (v);
}

/**
 * Read and check a tasks file.
 * @param {string} file
 * @returns {{tasks: FanoutTask[], dir: string}}
 */
export function loadFanoutTasks(file) {
  const abs = validateFilePath(file, '--tasks');
  let raw;
  try {
    if (fs.statSync(abs).size > FANOUT_LIMITS.maxTasksFileBytes) fail(`--tasks file is larger than ${FANOUT_LIMITS.maxTasksFileBytes} bytes`);
    raw = fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    if (err?.status) throw err;
    fail(`Cannot read --tasks: ${err.message}`);
  }
  let data;
  try { data = JSON.parse(/** @type {string} */ (raw)); } catch (err) { fail(`--tasks is not valid JSON: ${err.message}`); }
  const list = Array.isArray(data) ? data : data?.tasks;
  if (!Array.isArray(list) || list.length === 0) fail('--tasks must hold a non-empty array of tasks (or {"tasks": [...]})');
  if (list.length > FANOUT_LIMITS.maxTasks) fail(`--tasks holds more than ${FANOUT_LIMITS.maxTasks} tasks`);
  const ids = new Set();
  const tasks = list.map((t, i) => {
    if (!t || typeof t !== 'object' || Array.isArray(t)) fail(`task ${i + 1} must be an object`);
    const id = t.id;
    if (typeof id !== 'string' || !TASK_ID_RE.test(id)) fail(`task ${i + 1}: id must match ${TASK_ID_RE}`);
    if (ids.has(id.toLowerCase())) fail(`duplicate task id: ${id}`);
    ids.add(id.toLowerCase());
    const prompt = optString(t.prompt, `task ${id}: prompt`);
    const promptFile = optString(t.prompt_file, `task ${id}: prompt_file`);
    if ((prompt === null) === (promptFile === null)) fail(`task ${id}: give exactly one of prompt and prompt_file`);
    if (t.provider !== undefined) fail(`task ${id}: "provider" is not supported: this plugin delegates only to AGY. Hint: Remove the field.`);
    const verify = stringList(t.verify, `task ${id}: verify`);
    for (const v of verify) parseVerifyCommand(v);
    if (t.retries !== undefined && t.retries !== null && (!Number.isInteger(t.retries) || t.retries < 0 || t.retries > 5)) {
      fail(`task ${id}: retries must be an integer from 0 to 5`);
    }
    return {
      id,
      prompt,
      promptFile: promptFile
        ? assertNotPrivateFile(validateFilePath(path.resolve(path.dirname(abs), promptFile), `task ${id}: prompt_file`), `task ${id}: prompt_file`)
        : null,
      files: stringList(t.files, `task ${id}: files`),
      verify,
      model: optString(t.model, `task ${id}: model`),
      effort: optString(t.effort, `task ${id}: effort`),
      retries: Number.isInteger(t.retries) ? t.retries : null,
    };
  });
  return { tasks, dir: path.dirname(abs) };
}

/**
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
async function mapPool(items, limit, fn) {
  /** @type {R[]} */
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Commit whatever the task left in its worktree to the task branch, without
 * running hooks. The worktree's guard is checked first (workTreeTree), and
 * git reaches the worktree through the git directory recorded in it.
 * @param {RepoGuard} repo guard captured right after the worktree was added
 * @param {string} id
 * @param {string} branch assigned branch name
 * @param {string} base starting commit
 * @returns {string|null} resulting tip, or null when the branch did not advance
 */
function commitWorktree(repo, id, branch, base) {
  const dir = repo.root;
  assertRepoUnchanged(repo);
  const ref = 'refs/heads/' + branch;
  const current = git(dir, ['symbolic-ref', '--quiet', 'HEAD'], { repo });
  if (current.status !== 0 || current.stdout.trim() !== ref) {
    throw new Error('The worktree is no longer on its assigned branch ' + branch);
  }
  const head = gitOk(dir, ['rev-parse', 'HEAD'], { repo }).trim();
  const headTree = gitOk(dir, ['rev-parse', 'HEAD^{tree}'], { repo }).trim();
  const tree = workTreeTree(dir, head, { repo });
  if (tree === headTree) return head === base ? null : head;
  const email = git(dir, ['config', '--get', 'user.email'], { repo });
  const identity = email.status === 0 && email.stdout.trim()
    ? []
    : ['-c', 'user.name=claude-agy', '-c', 'user.email=claude-agy@localhost'];
  const commit = gitOk(dir, [...identity, 'commit-tree', tree, '-p', head, '-m', `agy fanout: ${id}`], { repo }).trim();
  gitOk(dir, ['update-ref', '-m', `agy fanout: ${id}`, ref, commit, head], { repo });
  gitOk(dir, ['read-tree', 'HEAD'], { repo });
  return commit;
}

/**
 * Run the fan-out and build the envelope.
 * @param {Record<string, any>} opts
 * @param {string[]} passthrough
 * @param {{env?: NodeJS.ProcessEnv}} [ctx]
 */
export async function runFanout(opts, passthrough, { env = process.env } = {}) {
  if (opts.tasks === null) fail('Missing --tasks <tasks.json>');
  if (opts.route !== null && opts.route !== 'auto' && opts.route !== 'off') fail('--route must be "auto" or "off"');
  const seen = inspectRunPassthrough(passthrough);
  assertNoRunBudgetConflict(passthrough);
  const budget = createSharedBudget(opts);
  assertBudgetWithoutContextMcp(budget, opts, seen);
  const { tasks } = loadFanoutTasks(opts.tasks);
  const cwd = validateDirectoryPath(opts.cwd ?? process.cwd(), '--cwd');
  const found = repoState(cwd);
  if (!found || !found.head) return fail('fanout needs a git repository with at least one commit');
  const state = found;
  const mainGuard = /** @type {RepoGuard} */ (captureRepoGuard(cwd));
  /** @type {string[]} */
  const warnings = [];
  if (!state.clean) warnings.push('the working tree has uncommitted changes; worktrees start from HEAD and do not include them');

  const runId = `${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
  const cacheDir = resolveCacheDirForIo(env) || path.join(os.tmpdir(), 'claude-agy');
  const runRoot = path.join(cacheDir, 'fanout', runId);
  if (isInsideRoot(runRoot, state.root) || isInsideRoot(resolveRealPath(runRoot), state.root)) {
    fail('the fan-out cache directory is inside the repository; set CLAUDE_AGY_CACHE_DIR elsewhere');
  }
  fs.mkdirSync(runRoot, { recursive: true });
  const subdir = pathInRepo(state.root, cwd);
  const base = /** @type {string} */ (state.head);

  /**
   * @param {FanoutTask} task
   * @param {import('./budget.mjs').Reservation} share
   * @param {(envelope: any) => void} reportUsage
   * @returns {Promise<Record<string, any>>}
   */
  const runOne = async (task, share, reportUsage) => {
    const branch = `agy/fanout/${runId}/${task.id}`;
    const dir = path.join(runRoot, task.id);
    /** @type {Record<string, any>} */
    const out = { id: task.id, branch, ok: false, status: 'NOT_STARTED' };
    /** @type {RepoGuard} */
    let wtGuard;
    try {
      // Tasks already running share the common git directory, so its
      // configuration is checked again before each checkout.
      assertRepoUnchanged(mainGuard);
      gitOk(state.root, ['worktree', 'add', '--quiet', '-b', branch, dir, base], { repo: mainGuard, timeout: 300000 });
      wtGuard = /** @type {RepoGuard} */ (captureRepoGuard(dir));
    } catch (err) {
      return { ...out, status: 'WORKTREE_FAILED', error: err.message, ...(err instanceof GitIntegrityError ? { git_config_changed: err.changed } : {}) };
    }
    const taskCwd = subdir ? path.join(dir, subdir) : dir;
    let promptFile = task.promptFile;
    if (!promptFile) {
      promptFile = path.join(runRoot, `${task.id}.prompt.md`);
      atomicWriteFile(promptFile, /** @type {string} */ (task.prompt));
    }
    const args = [
      '--prompt-file', promptFile,
      '--cwd', taskCwd,
      ...(task.files.length ? ['--files', task.files.join(',')] : []),
      ...task.verify.flatMap((v) => ['--verify', v]),
      '--retries', String(task.retries ?? opts.retries ?? 1),
      ...(opts.route ? ['--route', opts.route] : []),
      ...(opts.contextMcp ? ['--context-mcp'] : []),
      ...(task.model ? ['--model', task.model] : []),
      ...(task.effort ? ['--effort', task.effort] : []),
      ...budget.taskArgs(share),
      ...(passthrough.length ? ['--', ...passthrough] : []),
    ];
    const res = await runAgySubcommand('task', args, { cwd: taskCwd, env, forwardPermissions: true, taskId: task.id });
    reportUsage(res.json);
    const t = res.json && typeof res.json === 'object' ? res.json : null;
    out.status = t?.status ?? (res.timedOut ? 'TIMEOUT' : 'AGY_FAILED');
    out.ok = Boolean(t?.ok);
    out.exit_code = t?.exit_code ?? res.code;
    out.conversation_id = t?.conversation_id ?? null;
    out.attempts = Array.isArray(t?.attempts) ? t.attempts.length : 0;
    out.verification = Array.isArray(t?.verification)
      ? t.verification.map((/** @type {any} */ v) => ({ command: v.command, ok: v.ok, exit_code: v.exit_code }))
      : [];
    out.final_response = t?.review_request?.final_response ?? null;
    if (t?.budget) out.budget = t.budget;
    if (t?.error) out.error = t.error;
    else if (!t) out.error = res.spawnError || `task printed no JSON envelope${res.stderr ? `: ${res.stderr.trim().slice(-500)}` : ''}`;
    try {
      out.commit = commitWorktree(wtGuard, task.id, branch, base);
      out.changed_files = changedBetween(state.root, base, branch, { repo: mainGuard });
      out.diff_stat = diffStat(state.root, base, branch, { repo: mainGuard });
    } catch (err) {
      out.commit_error = err.message;
      out.error = `Could not finalize ${branch}. Recover the work in ${dir}. ${err.message}`;
      out.ok = false;
      out.exit_code = out.exit_code || EXIT.AGY_FAILED;
      out.status = 'COMMIT_FAILED';
      if (err instanceof GitIntegrityError) {
        out.git_config_changed = err.changed;
        out.status = 'GIT_CONFIG_CHANGED';
      }
    }
    if (out.ok && !opts.keep && guardChanges(mainGuard).length === 0) {
      const rm = git(state.root, ['worktree', 'remove', '--force', dir], { repo: mainGuard, timeout: 120000 });
      out.worktree = rm.status === 0 ? null : dir;
      if (rm.status !== 0) out.cleanup_error = rm.stderr.trim();
    } else {
      out.worktree = dir;
    }
    return out;
  };

  // Tasks that start together split what is left of the budget; a task
  // that cannot get a share is not started.
  const concurrency = opts.concurrency ?? FANOUT_LIMITS.defaultConcurrency;
  let running = 0;
  const results = await mapPool(tasks, concurrency, async (task, index) => {
    const share = budget.reserve(Math.min(concurrency - running, tasks.length - index));
    if (!share) {
      budget.skip(task.id);
      return { id: task.id, branch: null, ok: false, status: 'NOT_STARTED', error: 'the fanout budget was spent before this task started' };
    }
    running += 1;
    /** @type {any} */
    let envelope = null;
    try {
      return await runOne(task, share, (json) => { envelope = json; });
    } finally {
      running -= 1;
      budget.settle(share, envelope);
    }
  });

  /** @type {any} */
  let mergePlan = null;
  if (opts.mergePlan) {
    const branches = results
      .filter((r) => r.ok && r.commit)
      .map((r) => ({ id: r.id, ref: r.branch, changed: (r.changed_files?.added?.length || 0) + (r.changed_files?.modified?.length || 0) + (r.changed_files?.deleted?.length || 0) }));
    const changed = guardChanges(mainGuard);
    if (changed.length > 0) {
      mergePlan = { error: new GitIntegrityError(changed).message, git_config_changed: changed };
    } else {
      mergePlan = computeMergePlan(state.root, base, branches, { repo: mainGuard });
      const left = results.filter((r) => !(r.ok && r.commit)).map((r) => r.id);
      if (left.length) mergePlan.excluded = left;
    }
  }
  try {
    if (!results.some((r) => r.worktree)) fs.rmSync(runRoot, { recursive: true, force: true });
  } catch {}

  const passed = results.filter((r) => r.ok).length;
  const status = passed === results.length ? 'SUCCESS' : passed === 0 ? 'FAILED' : 'PARTIAL';
  if (budget.limited) warnings.push('the fanout budget stopped a task or kept one from starting (see budget)');
  return {
    ok: status === 'SUCCESS',
    status,
    exit_code: status === 'SUCCESS' ? EXIT.SUCCESS : (budget.limited ? EXIT.BUDGET_EXCEEDED : EXIT.AGY_FAILED),
    run_id: runId,
    repository: state.root,
    base,
    tasks: results,
    ...(mergePlan ? { merge_plan: mergePlan } : {}),
    ...(budget.active ? { budget: budget.report() } : {}),
    review_request: {
      instructions: 'Review committed branches with git diff <base>..<branch>. A task with a commit_error keeps its worktree for recovery.',
      branches: results.filter((r) => r.commit).map((r) => ({ id: r.id, branch: r.branch, ok: r.ok, diff_stat: r.diff_stat ?? null })),
    },
    warnings,
  };
}

/**
 * `fanout` subcommand.
 * @param {string[]} rest
 * @returns {Promise<number>}
 */
export async function cmdFanout(rest) {
  const { opts, passthrough, pretty } = parseFlags(rest, /** @type {any} */ (FANOUT_FLAGS), 'fanout');
  const envelope = await runFanout(opts, passthrough);
  emitJson(envelope, pretty);
  return envelope.exit_code;
}
