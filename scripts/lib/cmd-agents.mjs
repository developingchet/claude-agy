import { resolveAgyBinary, runQuickSync } from './binary.mjs';
import { CLI_FLAG_ERROR_RE } from './classify.mjs';
import { ANSI_ESCAPE_RE, EXIT, emitJson, fail, stripFormatFlags } from './cli.mjs';
import { buildCleanEnv } from './host-env.mjs';
import { AGY_STATE_DIR_RE, AUTH_RE, HOST_SANDBOX_RE } from './util.mjs';

export function parseAgentsOutput(rawText) {
  const cleaned = String(rawText || '').replace(ANSI_ESCAPE_RE, '');
  const agents = [];
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (
      !line
      || /^Available agents:?$/i.test(line)
      || /^Agents:?$/i.test(line)
      || /^NAME\s+DESCRIPTION/i.test(line)
      || /^[-=]+$/.test(line)
    ) {
      continue;
    }
    const cleanedLine = line.replace(/^[-*•]\s+/, '').trim();
    if (!cleanedLine) continue;
    const pair = /^([A-Za-z0-9][A-Za-z0-9._:/-]*)(?:\t+|\s{2,}|\s+[-—:]\s+)(.+)$/.exec(cleanedLine);
    if (pair) {
      agents.push({ name: pair[1].trim(), description: pair[2].trim() });
    } else if (!/\s/.test(cleanedLine)) {
      agents.push({ name: cleanedLine, description: '' });
    } else {
      const firstSpace = cleanedLine.indexOf(' ');
      agents.push({
        name: cleanedLine.slice(0, firstSpace).trim(),
        description: cleanedLine.slice(firstSpace + 1).trim(),
      });
    }
  }
  return agents;
}

export async function cmdAgents(rest = []) {
  const { args, pretty } = stripFormatFlags(rest, Boolean(process.stdout.isTTY));
  if (args.length > 0) fail(`Unexpected arguments for agents: ${args.join(' ')}`);
  const resolved = resolveAgyBinary();
  const res = runQuickSync(resolved, ['agents'], buildCleanEnv(), 15000);
  if (res.error?.code === 'ENOENT') fail(res.error.message, EXIT.AGY_MISSING, 'AGY_MISSING');
  const raw = `${res.stdout || ''}`;
  const errText = `${res.stderr || ''}`.trim();
  if (res.error?.code === 'ETIMEDOUT') {
    emitJson({ ok: false, status: 'TIMEOUT', exit_code: EXIT.TIMEOUT, agents: [], raw, error: 'agy agents timed out' }, pretty);
    return EXIT.TIMEOUT;
  }
  if (res.status !== 0) {
    const combined = `${raw}\n${errText}`;
    const sandboxDenied = HOST_SANDBOX_RE.test(errText) && AGY_STATE_DIR_RE.test(errText);
    const auth = !sandboxDenied && AUTH_RE.test(combined);
    const exitCode = auth ? EXIT.AUTH_REQUIRED : EXIT.AGY_FAILED;
    const status = auth ? 'AUTH_REQUIRED' : 'AGY_FAILED';
    const baseErr = sandboxDenied
      ? 'HOST_SANDBOX_DENIED: host blocked access to Antigravity CLI state directory'
      : (errText || res.error?.message || `agy agents exited ${res.status}`);
    const error = auth ? `${baseErr}. Hint: Run "agy login" in an interactive terminal to authenticate.` : baseErr;
    emitJson({ ok: false, status, exit_code: exitCode, agents: [], raw, error }, pretty);
    return exitCode;
  }
  const agents = parseAgentsOutput(raw);
  emitJson({ ok: true, status: 'SUCCESS', exit_code: EXIT.SUCCESS, agents, raw }, pretty);
  return EXIT.SUCCESS;
}

const CONVERSATIONS_ACTIONS = new Set(['list', 'compact', 'clean']);
const ALLOWED_CONVERSATION_FLAGS = Object.freeze({
  list: new Set(['--limit', '--sort', '--help']),
  compact: new Set(['--delete-backups', '--dry-run', '--undo', '--yes', '--help']),
  clean: new Set(['--dry-run', '--keep-recent', '--min-size', '--older-than', '--yes', '--help']),
});
const FORBIDDEN_CONVERSATION_FLAGS = new Set([
  '--dangerously-skip-permissions',
  '--yolo',
  '--settings',
  '--mode',
]);

export async function cmdConversations(rest = []) {
  const { args, pretty } = stripFormatFlags(rest, false);
  if (args.length < 1) {
    fail('Usage: node agy.mjs conversations <list|compact|clean> [args...]');
  }
  const [action, ...extraArgs] = args;
  if (!CONVERSATIONS_ACTIONS.has(action)) {
    fail(`Invalid conversations action "${action}" (expected "list", "compact", or "clean")`);
  }
  for (const arg of extraArgs) {
    if (typeof arg !== 'string' || arg.includes('\0')) {
      fail('Invalid argument for conversations: contains NUL byte');
    }
    if (arg.startsWith('-')) {
      const eq = arg.indexOf('=');
      const rawFlag = eq === -1 ? arg : arg.slice(0, eq);
      if (rawFlag === '-h') continue;
      let normFlag = rawFlag.replace(/^-+/, '--').toLowerCase();
      if (normFlag === '--y') normFlag = '--yes';
      if (FORBIDDEN_CONVERSATION_FLAGS.has(normFlag)) {
        fail(`Forbidden flag for conversations: ${rawFlag}`);
      }
      if (!ALLOWED_CONVERSATION_FLAGS[action].has(normFlag)) {
        fail(`Unsupported flag for conversations ${action}: ${rawFlag}`);
      }
    }
  }
  const resolved = resolveAgyBinary();
  const res = runQuickSync(resolved, ['conversations', action, ...extraArgs], buildCleanEnv(), 30000);
  if (res.error?.code === 'ENOENT') fail(res.error.message, EXIT.AGY_MISSING, 'AGY_MISSING');
  const stdout = `${res.stdout || ''}`;
  const stderr = `${res.stderr || ''}`;
  if (res.error?.code === 'ETIMEDOUT') {
    emitJson({
      ok: false,
      status: 'TIMEOUT',
      exit_code: EXIT.TIMEOUT,
      action,
      stdout,
      stderr,
      error: `agy conversations ${action} timed out`,
    }, pretty);
    return EXIT.TIMEOUT;
  }
  if (res.status !== 0) {
    const errText = stderr.trim();
    const combined = `${stdout}\n${errText}`;
    const sandboxDenied = HOST_SANDBOX_RE.test(errText) && AGY_STATE_DIR_RE.test(errText);
    const auth = !sandboxDenied && AUTH_RE.test(combined);
    const cliFlagErr = !sandboxDenied && !auth && CLI_FLAG_ERROR_RE.test(errText);
    const exitCode = auth ? EXIT.AUTH_REQUIRED : (cliFlagErr ? EXIT.CLI_FLAG_ERROR : EXIT.AGY_FAILED);
    const status = auth ? 'AUTH_REQUIRED' : (cliFlagErr ? 'CLI_FLAG_ERROR' : 'AGY_FAILED');
    const baseErr = sandboxDenied
      ? 'HOST_SANDBOX_DENIED: host blocked access to Antigravity CLI state directory'
      : (errText || res.error?.message || `agy conversations ${action} exited ${res.status}`);
    const error = auth ? `${baseErr}. Hint: Run "agy login" in an interactive terminal to authenticate.` : baseErr;
    emitJson({ ok: false, status, exit_code: exitCode, action, stdout, stderr, error }, pretty);
    return exitCode;
  }
  emitJson({ ok: true, status: 'SUCCESS', exit_code: EXIT.SUCCESS, action, stdout, stderr }, pretty);
  return EXIT.SUCCESS;
}
