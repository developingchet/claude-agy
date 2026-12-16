import { EXIT, emitJson, fail, stripFormatFlags } from './cli.mjs';
import { resolveCacheDirForIo, validateDirectoryPath } from './host-env.mjs';
import { isConversationId, listRuns } from './journal.mjs';
import { validateNonNegInt } from './plugin-config.mjs';

const RUN_STATUSES = new Set([
  'SUCCESS', 'RUNNING', 'QUOTA_EXHAUSTED', 'AUTH_REQUIRED', 'TIMEOUT', 'PERMISSION_DENIED',
  'AUTO_UNAVAILABLE', 'CLI_FLAG_ERROR', 'AGY_FAILED', 'MODEL_UNAVAILABLE', 'EMPTY_RESPONSE',
  'SCHEMA_VALIDATION_FAILED', 'EXTERNAL_KILL_OR_OOM', 'AGY_MISSING', 'CANCELED', 'KILLED',
  'ABORTED', 'ORPHANED', 'BUDGET_EXCEEDED',
]);

// A missing final record alone cannot establish that the child exited.
const unfinished = new Set(['RUNNING', 'ORPHANED', 'ABORTED', 'KILLED', 'EXTERNAL_KILL_OR_OOM', 'TIMEOUT', 'CANCELED']);

export async function cmdRuns(rest = []) {
  const { args, pretty } = stripFormatFlags(rest, Boolean(process.stdout.isTTY));
  /** @type {string | null} */
  let cwdFilter = null;
  /** @type {string | null} */
  let statusFilter = null;
  let limit = 20;
  let id = '';
  let incomplete = false;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (!tok.startsWith('-')) fail(`Unexpected argument for runs: ${tok}`);
    const eq = tok.indexOf('=');
    const flag = eq === -1 ? tok : tok.slice(0, eq);
    const nextVal = () => {
      if (eq !== -1) return tok.slice(eq + 1);
      if (i + 1 >= args.length) fail(`Missing value for ${flag}`);
      i += 1;
      return args[i];
    };
    if (flag === '--id') {
      id = nextVal();
      if (!isConversationId(id)) fail('Invalid --id. Copy a run ID from the journal.');
    } else if (tok === '--incomplete') {
      incomplete = true;
    } else if (flag === '--cwd') {
      cwdFilter = validateDirectoryPath(nextVal(), '--cwd');
    } else if (flag === '--limit') {
      limit = validateNonNegInt(nextVal(), '--limit', { rangeDesc: 'an integer >= 0' });
    } else if (flag === '--status') {
      const rawStatus = nextVal();
      const normalized = typeof rawStatus === 'string' ? rawStatus.trim().toUpperCase() : '';
      if (!normalized || rawStatus.includes('\0') || !RUN_STATUSES.has(normalized)) {
        fail(`Invalid --status value "${String(rawStatus)}". Expected one of: ${[...RUN_STATUSES].join(', ')}`);
      }
      statusFilter = normalized;
    } else {
      fail(`Unknown flag for runs: ${flag}. Hint: Run "agy.mjs runs --help".`);
    }
  }
  const cacheDir = resolveCacheDirForIo();
  const history = cacheDir ? listRuns(cacheDir, { cwd: cwdFilter, limit: Infinity, status: statusFilter }) : [];
  const runs = history.filter(entry => (!id || entry.run_id === id)
    && (!incomplete || unfinished.has(entry.status))).slice(0, limit).map(entry => {
    if (!id && !incomplete) return entry;
    const pending = unfinished.has(entry.status);
    const resume = isConversationId(entry.conversation_id) ? entry.conversation_id : null;
    return { ...entry, conversation_id: resume, recovery: pending
      ? 'Check /agy-status and inspect local changes before retrying. '
        + (resume ? 'Once stopped, resume in the original directory.' : 'No resume ID recorded. Review work before starting again.')
      : null };
  });
  emitJson({ ok: true, status: 'SUCCESS', exit_code: EXIT.SUCCESS, runs }, pretty);
  return EXIT.SUCCESS;
}
