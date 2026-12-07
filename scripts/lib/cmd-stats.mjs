import { EXIT, emitJson, fail, stripFormatFlags } from './cli.mjs';
import { resolveCacheDirForIo, validateDirectoryPath } from './host-env.mjs';
import { journalCwdMatches, readRecentRuns } from './journal.mjs';
import { validateNonNegInt } from './plugin-config.mjs';
import { computeRunStats, parseSince } from './run-stats.mjs';

const MAX_FAILURES = 50;

/**
 * `stats [--since <window>] [--cwd <dir>] [--failures N] [--json]`: a summary
 * of the run journal. Output is always JSON; `--json` is accepted so callers
 * can ask for it explicitly.
 * @param {string[]} [rest]
 * @returns {Promise<number>}
 */
export async function cmdStats(rest = []) {
  const { args, pretty } = stripFormatFlags(rest, Boolean(process.stdout.isTTY));
  const now = Date.now();
  /** @type {{sinceMs: number, label: string} | null} */
  let since = null;
  /** @type {string | null} */
  let cwdFilter = null;
  let failureLimit = 10;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (!tok.startsWith('-')) fail(`Unexpected argument for stats: ${tok}`);
    const eq = tok.indexOf('=');
    const flag = eq === -1 ? tok : tok.slice(0, eq);
    const nextVal = () => {
      if (eq !== -1) return tok.slice(eq + 1);
      if (i + 1 >= args.length) fail(`Missing value for ${flag}`);
      i += 1;
      return args[i];
    };
    if (flag === '--since') {
      const raw = nextVal();
      since = parseSince(raw, now);
      if (!since) {
        fail(`Invalid --since value "${String(raw)}". Expected <N>m, <N>h, <N>d or <N>w (up to 3650 days), or an ISO 8601 date in the past.`);
      }
    } else if (flag === '--cwd') {
      cwdFilter = validateDirectoryPath(nextVal(), '--cwd');
    } else if (flag === '--failures') {
      failureLimit = validateNonNegInt(nextVal(), '--failures', { max: MAX_FAILURES, rangeDesc: `an integer from 0 to ${MAX_FAILURES}` });
    } else if (flag === '--json') {
      if (eq !== -1) fail('Flag --json does not accept a value');
    } else {
      fail(`Unknown flag for stats: ${flag}. Hint: Run "agy.mjs stats --help".`);
    }
  }

  const cacheDir = resolveCacheDirForIo();
  const { entries, truncated } = cacheDir ? readRecentRuns(cacheDir) : { entries: [], truncated: false };
  const scoped = cwdFilter ? entries.filter((e) => journalCwdMatches(e.cwd, cwdFilter)) : entries;
  const stats = computeRunStats(scoped, { sinceMs: since ? since.sinceMs : null, now, failureLimit });
  emitJson({
    ok: true,
    status: 'SUCCESS',
    exit_code: EXIT.SUCCESS,
    window: {
      since: since ? new Date(since.sinceMs).toISOString() : null,
      until: new Date(now).toISOString(),
      label: since ? since.label : 'all',
    },
    ...(cwdFilter ? { cwd: cwdFilter } : {}),
    journal: { entries_read: entries.length, truncated, journaled: Boolean(cacheDir) },
    ...stats,
  }, pretty);
  return EXIT.SUCCESS;
}
