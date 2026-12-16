#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError, EXIT, emitJson, escapeControlChars, fail, getPluginMetadata } from './lib/cli.mjs';
import { cmdAgents, cmdConversations } from './lib/cmd-agents.mjs';
import { cmdKillPid, cmdKillPids } from './lib/cmd-kill.mjs';
import { cmdModels, cmdQuota } from './lib/cmd-models.mjs';
import { cmdRun } from './lib/cmd-run.mjs';
import { cmdRuns } from './lib/cmd-runs.mjs';
import { cmdStats } from './lib/cmd-stats.mjs';
import { cmdDoctor } from './lib/doctor.mjs';
import { makeEnvelope } from './lib/envelope.mjs';
import { realPathSafe } from './lib/util.mjs';

export { AUTO_UNAVAILABLE_PATTERNS } from './lib/util.mjs';
export { EXIT } from './lib/cli.mjs';
export {
  broadPathKind,
  buildCleanEnv,
  detectAmbientEnvVars,
  getWslInfo,
  isWsl,
  isWslWindowsMount,
  validateDirectoryPath,
  validateFilePath,
} from './lib/host-env.mjs';
export {
  compareSemver,
  evaluateAutoSupport,
  parseSemver,
  probeCliCapabilities,
  readAgyVersion,
  resolveAgyBinary,
} from './lib/binary.mjs';
export {
  loadAndValidateJsonSchema,
  loadPluginUserConfig,
  normalizeTimeout,
} from './lib/plugin-config.mjs';
export {
  READ_ONLY_SETTINGS,
  READ_ONLY_URL_SETTINGS,
  buildAgyArgs,
  parseRunArgs,
} from './lib/run-args.mjs';
export { normalizeStreamEvent } from './lib/progress.mjs';
export { redactAuthUrl } from './lib/envelope.mjs';
export { killProcessTree } from './lib/process-tree.mjs';
export { cmdKillPid, cmdKillPids } from './lib/cmd-kill.mjs';
export { diffGitSnapshots, snapshotGitWorkspace } from './lib/git-snapshot.mjs';
export { classifyOutcome } from './lib/classify.mjs';
export { runAgyTurn } from './lib/turn.mjs';
export { cmdRun } from './lib/cmd-run.mjs';
export { cmdModels, cmdQuota, parseModelsOutput } from './lib/cmd-models.mjs';
export { cmdRuns } from './lib/cmd-runs.mjs';
export { cmdStats } from './lib/cmd-stats.mjs';
export { cmdAgents, cmdConversations, parseAgentsOutput } from './lib/cmd-agents.mjs';
export { cmdDoctor } from './lib/doctor.mjs';

const DIAGNOSTIC_SUBCOMMANDS = new Set(['doctor', 'models', 'quota', 'runs', 'stats', 'agents']);

const ALL_SUBCOMMANDS = [
  'run', 'task', 'fanout', 'review', 'route',
  'models', 'agents', 'conversations', 'quota', 'runs', 'stats', 'doctor', 'kill-pid', 'kill-pids',
];

export function usageText() {
  return [
    'Usage: node agy.mjs <run|task|fanout|review|route|models|agents|conversations|quota|runs|stats|doctor|kill-pid|kill-pids> [options]',
    '  Global flags: --help (-h), --version (-v), --json (with --help/--version), --pretty, --compact',
    '  run --prompt-file <path> | --stdin | --prompt <text> | --diff [base-ref] [options]',
    '    (--prompt-file is preferred for long or untrusted text; --prompt is for short direct terminal invocations)',
    '    Options: --cwd <dir> --add-dir <dir> --read-only --allow-url --diff [base-ref] --isolated',
    '             --model <name> --effort <level> --agent <name> --resume <id> --conversation <id> --resume-last',
    '             --sync-claude-permissions <off|deny-ask|all> --enforce <agy|client> --auto-route <flag|settings>',
    '             --contain <off|bwrap> --answer-dir <dir> --answer-timeout <sec> --allow-unsandboxed',
    '             --json-schema <json-or-file> --output-file <path> --progress <path>',
    '             --stream-progress --cancel-file <path>',
    '             --digest-warn-chars <N> --redact --no-redact --nonce-fence --transport <stream-json|acp>',
    '             --timeout <duration> --stall-timeout <sec> --no-git-diff --journal --no-journal',
    '             --max-tokens <N> --max-cost <usd> --min-quota <percent> --require-quota',
    '             --allow-slash-commands --disable-slash-commands --pretty --compact',
    '  task (--prompt-file <path> | --prompt <text>) [--verify <cmd>]... [--retries N] [-- run flags]',
    '                                             Run with handed-over context, verify, retry, roll back',
    '  fanout --tasks <tasks.json> [--concurrency N] [--merge-plan] [--keep]',
    '                                             Run independent tasks in their own git worktrees',
    '  review --diff <base> [--reviewers <model,...>]',
    '                                             Read-only review by several reviewers, with similar findings grouped',
    '  route --task <text> [--json]               Recommend model, effort and mode for a task',
    '  models [--refresh]                         List available agy models (24h local cache)',
    '  agents                                     List native agy agents',
    '  conversations <list|compact|clean> [args]  Manage agy conversations',
    '  quota                                      Run zero-quota /usage, /credits, and /quota checks',
    '  runs [--id ID] [--incomplete] [--cwd <dir>] [--status <S>] [--limit N]  List recent delegation journal entries',
    '  stats [--since <window>] [--cwd <dir>] [--failures N] [--json]',
    '                                             Summarize the run journal: outcomes, durations, tokens, policy',
    '  doctor [--support]                         Run diagnostics or emit shareable support JSON',
    '  kill-pid <pid> [--started-at <ms>]         Internal process-tree cleanup for a spawned agy PID',
    '  kill-pids [--trusted] <pid[@ms]...>        Batch process-tree cleanup for aborted runs',
  ].join('\n');
}

const SUBCOMMAND_USAGE = Object.freeze({
  run: [
    'Usage: node agy.mjs run (--prompt-file <path> | --stdin | --prompt <text> | --diff [base-ref]) [options]',
    '  --cwd <dir>                          Workspace root directory (default: cwd)',
    '  --add-dir <dir>                      Additional directory grant (repeatable)',
    '  --read-only                          Plan mode + request-review write/command gating',
    '  --allow-url                          Allow URL fetch in --read-only mode',
    '  --diff [base-ref]                    Auto-enable --read-only and attach repo diff context',
    '  --isolated                           Run in clean temp snapshot stripping instructions & .git',
    '  --model <name> --effort <level>      Target model slug/alias & reasoning effort (low|medium|high|xhigh|max)',
    '  --agent <name>                       Native agy agent name',
    '  --resume <id> | --resume-last        Resume explicit conversation or last journaled run in cwd',
    '  --conversation <id>                  Same as --resume <id>',
    '  --sync-claude-permissions <mode>     off | deny-ask | all',
    '  --enforce <agy|client>               client: ACP in AGY default mode, every request decided by the Claude Code rules',
    '  --answer-dir <dir>                   Where answers to client-enforcement permission questions arrive',
    '  --answer-timeout <sec>               How long a permission question waits before it is denied (1-3600, default 120)',
    '  --allow-unsandboxed                  Under --enforce client, run unsandboxed where the AGY terminal sandbox is unavailable',
    '  --auto-route <flag|settings>         Request stream-json Auto with --mode auto (flag) or in the generated --settings',
    '  --contain <off|bwrap>                Run AGY under bubblewrap (Linux and WSL2; filesystem and process boundary, shared network)',
    '  --json-schema <json-or-file>         Validate structured output against bounded JSON schema',
    '  --output-file <path>                 Write envelope JSON atomically to file on output',
    '  --progress <path> --stream-progress  Write atomic progress snapshot / emit AGY_PROGRESS stderr lines',
    '  --cancel-file <path>                 Poll cancel flag file for cooperative abort',
    '  --digest-warn-chars <N>              Warn if response exceeds N chars (0 disables)',
    '  --redact | --no-redact               Redact detected secrets from output/errors',
    '  --nonce-fence                        Wrap response with UUID begin/end markers',
    '  --transport <stream-json|acp>        Select agy transport (stream-json default)',
    '  --timeout <dur> --stall-timeout <s>  Hard wall-clock / stall watchdog limits',
    '  --max-tokens <N>                     Stop the run once input + output + thinking tokens pass N (exit 18)',
    '  --max-cost <usd>                     Stop the run once its estimated cost passes <usd> (needs a priced model)',
    '  --min-quota <percent>                Refuse to start below this cached quota, or when the quota is unknown (exit 18)',
    '  --require-quota                      Accepted for compatibility; needs a quota minimum (exit 1 without one)',
    '  --no-git-diff --journal --no-journal --allow-slash-commands --disable-slash-commands',
    '  --pretty | --compact                 Pretty-print or compact JSON output',
  ].join('\n'),
  task: [
    'Usage: node agy.mjs task (--prompt-file <path> | --prompt <text>) [options] [-- <run flags>]',
    '  --cwd <dir>                          Workspace (default: cwd)',
    '  --files <a,b>                        Add these workspace files to the context bundle (repeatable)',
    '  --diff-files                         Add the files the current git diff touches',
    '  --with-diff [--diff-base <ref>]      Add the current diff (against HEAD, or <ref>...HEAD)',
    '  --summary-file <path>                Add a conversation summary written by the caller',
    '  --budget-chars <N> --no-rules        Bundle size budget; leave out project instruction files',
    '  --verify <command>                   Check to run after each attempt (repeatable; one program, no shell syntax)',
    '  --verify-timeout <sec>               Per-check time limit (default 600)',
    '  --retries <N>                        Resume the conversation with the failures up to N times (0-5, default 1)',
    '  --rollback-on-fail [--allow-dirty]   Restore the pre-task workspace when the task does not pass',
    '  --context-mcp                        Attach the read-only workspace context MCP server (ACP)',
    '  --route auto | --model <m> --effort <e>',
    '  --budget-tokens <N> --budget-cost <usd>  Budget shared by every attempt; none starts once it is spent',
    '  --review-diff-chars <N> --keep-bundle --dry-run --pretty | --compact',
  ].join('\n'),
  fanout: [
    'Usage: node agy.mjs fanout --tasks <tasks.json> [options] [-- <run flags>]',
    '  tasks.json: [{"id", "prompt" | "prompt_file", "files"?, "verify"?, "model"?, "effort"?, "retries"?}]',
    '  --cwd <dir>                          Repository (default: cwd); worktrees start from HEAD',
    '  --concurrency <N>                    Tasks at a time (1-8, default 2)',
    '  --retries <N> --route auto --context-mcp',
    '  --budget-tokens <N> --budget-cost <usd>  Budget shared by every task; no task starts once it is spent',
    '  --merge-plan                         Report a merge order and conflicts (git merge-tree); never merges',
    '  --keep                               Keep the worktrees of tasks that passed (failed ones are always kept)',
  ].join('\n'),
  review: [
    'Usage: node agy.mjs review --diff <base> [options] [-- <run flags>]',
    '  --reviewers <model,...>              One read-only review per model (default: one, default model)',
    '  --cwd <dir> --focus <text> --max-diff-chars <N> --concurrency <N>',
    '  --budget-tokens <N> --budget-cost <usd>  Budget shared by every reviewer; none starts once it is spent',
  ].join('\n'),
  route: [
    'Usage: node agy.mjs route (--task <text> | --task-file <path>) [options]',
    '  --type <review|research|implement|refactor|test-fix|docs>  Skip classification',
    '  --read-only --verify <cmd>           Hints for classification',
    '  --no-quota                           Do not call quota',
    '  --config <models.json>               Cost table (default scripts/lib/orchestrate/models.json)',
    '  --json                               JSON envelope (default when stdout is not a terminal)',
  ].join('\n'),
  models: 'Usage: node agy.mjs models [--refresh] [--pretty | --compact]\n  List available agy models (24h fingerprinted local cache).',
  agents: 'Usage: node agy.mjs agents [--pretty | --compact]\n  List native agy agents.',
  conversations: 'Usage: node agy.mjs conversations <list|compact|clean> [args...] [--pretty | --compact]\n  Manage agy conversations.',
  quota: 'Usage: node agy.mjs quota [--pretty | --compact]\n  Run zero-quota /usage, /credits, and /quota checks.',
  runs: 'Usage: node agy.mjs runs [--id ID] [--incomplete] [--cwd <dir>] [--status <STATUS>] [--limit <N>] [--pretty | --compact]\n  List recent delegation journal entries.',
  stats: [
    'Usage: node agy.mjs stats [--since <window>] [--cwd <dir>] [--failures <N>] [--json] [--pretty | --compact]',
    '  Summarize the run journal: counts by status, exit code, model, mode and transport,',
    '  median and p95 duration, token usage and policy denials where recorded, and the latest failures.',
    '  --since <window>                     <N>m, <N>h, <N>d or <N>w, or an ISO 8601 date (default: every retained entry)',
    '  --cwd <dir>                          Only runs in this workspace',
    '  --failures <N>                       Failures to list (0-50, default 10)',
  ].join('\n'),
  doctor: 'Usage: node agy.mjs doctor [--support] [--pretty | --compact]\n  Run zero-quota diagnostics & configuration audits.',
  'kill-pid': 'Usage: node agy.mjs kill-pid <pid> [--started-at <epoch-ms>] [--pretty | --compact]\n  Terminate a verified agy or node process tree. With --started-at, refuse a PID whose process start time differs from the recorded one (PID reuse).',
  'kill-pids': 'Usage: node agy.mjs kill-pids [--trusted] <pid[@started-at-ms]...> [--pretty | --compact]\n  Batch process-tree cleanup for aborted runs. A PID given as <pid>@<epoch-ms> is skipped as "pid-reused" when its process start time differs from the recorded one.',
});

const HELP_VALUE_FLAGS = new Set([
  '--prompt', '--prompt-file', '--cwd', '--add-dir', '--model', '--effort', '--agent',
  '--sync-claude-permissions', '--resume', '--conversation', '--progress', '--cancel-file',
  '--digest-warn-chars', '--transport', '--timeout', '--stall-timeout', '--json-schema',
  '--output-file', '--limit', '--status', '--mode', '--settings',
  '--files', '--diff-base', '--summary-file', '--budget-chars', '--verify', '--verify-timeout', '--retries',
  '--route', '--review-diff-chars', '--tasks', '--concurrency', '--reviewers', '--focus',
  '--max-diff-chars', '--task', '--task-file', '--type', '--config', '--since', '--failures',
  '--max-tokens', '--max-cost', '--min-quota', '--budget-tokens', '--budget-cost',
  '--enforce', '--auto-route', '--contain', '--answer-dir', '--answer-timeout',
]);

function extractSubcommandHelpFlags(rest) {
  let help = false;
  let json = false;
  let pretty = false;
  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i];
    if (tok === '--help' || tok === '-h') help = true;
    else if (tok === '--json') json = true;
    else if (tok === '--pretty') pretty = true;
    else if (tok === '--compact') pretty = false;
    else if (!tok.includes('=') && HELP_VALUE_FLAGS.has(tok) && i + 1 < rest.length) i += 1;
  }
  return { help, json, pretty };
}

export async function main(argv = process.argv.slice(2)) {
  /** @type {boolean | null} */
  let explicitPretty = null;
  /** @type {string | null} */
  let sub = null;
  try {
    let idx = 0;
    let wantHelp = false;
    let wantVersion = false;
    let wantJson = false;
    while (idx < argv.length && argv[idx].startsWith('-')) {
      const tok = argv[idx];
      const eq = tok.indexOf('=');
      const flag = eq === -1 ? tok : tok.slice(0, eq);
      const noVal = () => { if (eq !== -1) fail(`Flag ${flag} does not accept a value`); };
      if (flag === '--help' || flag === '-h') { noVal(); wantHelp = true; idx += 1; }
      else if (flag === '--version' || flag === '-v') { noVal(); wantVersion = true; idx += 1; }
      else if (flag === '--json') { noVal(); wantJson = true; idx += 1; }
      else if (flag === '--pretty') { noVal(); explicitPretty = true; idx += 1; }
      else if (flag === '--compact') { noVal(); explicitPretty = false; idx += 1; }
      else break;
    }

    const remaining = argv.slice(idx);
    if (wantVersion && remaining.length === 0) {
      const meta = getPluginMetadata();
      if (wantJson) {
        emitJson({ ok: true, status: 'SUCCESS', exit_code: EXIT.SUCCESS, name: meta.name, version: meta.version }, Boolean(explicitPretty));
      } else {
        process.stdout.write(`${meta.version}\n`);
      }
      return EXIT.SUCCESS;
    }

    if (remaining.length === 0 || (wantHelp && !ALL_SUBCOMMANDS.includes(remaining[0]))) {
      if (wantJson) {
        emitJson({
          ok: true,
          status: 'SUCCESS',
          exit_code: EXIT.SUCCESS,
          usage: usageText(),
          subcommands: ALL_SUBCOMMANDS,
        }, Boolean(explicitPretty));
      } else {
        process.stdout.write(`${usageText()}\n`);
      }
      return EXIT.SUCCESS;
    }

    const [firstSub, ...rawRest] = remaining;
    sub = firstSub;
    const rest = explicitPretty === null
      ? rawRest
      : [...rawRest, explicitPretty ? '--pretty' : '--compact'];

    if (!ALL_SUBCOMMANDS.includes(sub)) {
      if (sub.startsWith('-')) {
        fail(`Unknown global flag: ${sub}. Hint: Run "agy.mjs --help" to list available flags and subcommands.`);
      }
      fail(`Unknown subcommand: ${sub}. Hint: Run "agy.mjs --help" to list available subcommands.`);
    }

    const subHelp = extractSubcommandHelpFlags(rest);
    if (wantHelp || subHelp.help) {
      const subUsage = SUBCOMMAND_USAGE[sub] || usageText();
      if (wantJson || subHelp.json) {
        const helpPretty = explicitPretty !== null ? explicitPretty : subHelp.pretty;
        emitJson({
          ok: true,
          status: 'SUCCESS',
          exit_code: EXIT.SUCCESS,
          subcommand: sub,
          usage: subUsage,
        }, helpPretty);
      } else {
        process.stdout.write(`${subUsage}\n`);
      }
      return EXIT.SUCCESS;
    }

    if (sub === 'run') return await cmdRun(rest);
    if (sub === 'task') return await (await import('./lib/orchestrate/task.mjs')).cmdTask(rest);
    if (sub === 'fanout') return await (await import('./lib/orchestrate/fanout.mjs')).cmdFanout(rest);
    if (sub === 'review') return await (await import('./lib/orchestrate/second-opinion.mjs')).cmdReview(rest);
    if (sub === 'route') return await (await import('./lib/orchestrate/router.mjs')).cmdRoute(rest);
    if (sub === 'models') return await cmdModels(rest);
    if (sub === 'agents') return await cmdAgents(rest);
    if (sub === 'conversations') return await cmdConversations(rest);
    if (sub === 'quota') return await cmdQuota(rest);
    if (sub === 'runs') return await cmdRuns(rest);
    if (sub === 'stats') return await cmdStats(rest);
    if (sub === 'doctor') return await cmdDoctor(rest);
    if (sub === 'kill-pid') return await cmdKillPid(rest);
    if (sub === 'kill-pids') return await cmdKillPids(rest);
    fail(`Unknown subcommand: ${sub}`);
  } catch (err) {
    const exitCode = err instanceof CliError ? err.exitCode : EXIT.AGY_FAILED;
    const status = err instanceof CliError ? err.status : 'AGY_FAILED';
    if (sub === 'run' && !argv.includes('--json') && explicitPretty === null && Boolean(process.stdout.isTTY)) {
      process.stderr.write(`agy.mjs run: ${escapeControlChars(err?.message || String(err))}\n`);
      return exitCode;
    }
    let errPretty = explicitPretty !== null
      ? explicitPretty
      : (((sub !== null && DIAGNOSTIC_SUBCOMMANDS.has(sub)) || sub === 'run') && Boolean(process.stdout.isTTY));
    for (const tok of argv) {
      if (tok === '--pretty') errPretty = true;
      else if (tok === '--compact') errPretty = false;
    }
    if (sub === 'doctor' && argv.includes('--support')) {
      emitJson({ support_report: true, ok: false, status, exit_code: exitCode }, errPretty);
    } else {
      const details = err instanceof CliError && err.details ? err.details : {};
      emitJson(makeEnvelope({ ...details, status, exit_code: exitCode, error: err?.message || String(err) }), errPretty);
    }
    return exitCode;
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const resolveReal = (p) => { try { return realPathSafe(p); } catch { return path.resolve(p); } };
  const a = resolveReal(fileURLToPath(import.meta.url));
  const b = resolveReal(process.argv[1]);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isMainModule()) {
  main().then((code) => {
    process.exitCode = code;
  });
}
