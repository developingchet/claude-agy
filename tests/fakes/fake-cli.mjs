// Shared behaviour of the fake provider CLIs. Each fake answers `--version`,
// its help command and its model listing like the real CLI, and writes the
// documented event stream of its headless JSON mode for a scenario chosen with
// FAKE_PROVIDER_SCENARIO:
//
//   success (default)  a read tool call and the reply "OK"
//   write-tool         a file-writing tool call (refused in read-only runs)
//   denied             a tool call the CLI's own policy denied
//   auth               the CLI's sign-in error, non-zero exit
//   quota              the CLI's usage-limit error, non-zero exit
//   new-session        resumes report a different session id than requested
//   guard              (gemini) the warning printed when --admin-policy is ignored
//   login              (gemini) the manual sign-in flow, waiting for a code
//   usage-hang         (copilot, opencode) two model requests' usage, then no output until killed
//   hang               no output until killed
//
// FAKE_PROVIDER_LOG names a file that receives one JSON line per invocation:
// argv, stdin, the environment variables a test asserts on and the content of
// the Gemini system settings file the run points at.
// FAKE_PROVIDER_COMMAND_LOG names a file that receives one JSON line per
// version, help or model-listing invocation: argv, working directory and the
// same environment subset.
// FAKE_PROVIDER_HELP_OMIT drops comma-separated flags from the help text.
// FAKE_PROVIDER_LOADER_ERROR=1 makes every invocation fail the way a binary
// fails when the dynamic loader cannot find one of its shared libraries.

import fs from 'node:fs';

const LOGGED_ENV = [
  'OPENAI_API_KEY', 'CODEX_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_SANDBOX',
  'GH_TOKEN', 'GITHUB_TOKEN', 'COPILOT_GITHUB_TOKEN', 'COPILOT_ALLOW_ALL',
  'OPENCODE_CONFIG_CONTENT', 'OPENCODE_DISABLE_PROJECT_CONFIG', 'OPENCODE_CONFIG_PROJECT_DISABLE', 'OPENCODE_PERMISSION',
  'NO_COLOR', 'NO_BROWSER', 'GEMINI_CLI_SYSTEM_SETTINGS_PATH', 'GEMINI_CLI_SYSTEM_DEFAULTS_PATH',
  'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'RIPGREP_CONFIG_PATH', 'GIT_DIR', 'GIT_CONFIG_GLOBAL', 'BASH_ENV', 'ENV',
  'SANDBOX', 'SANDBOX_FLAGS', 'SEATBELT_PROFILE', 'BUILD_SANDBOX', 'GEMINI_SANDBOX_PROXY_COMMAND',
];

function loggedEnv() {
  return Object.fromEntries(LOGGED_ENV.filter((k) => k in process.env).map((k) => [k, process.env[k]]));
}

function logCommand(argv) {
  const file = process.env.FAKE_PROVIDER_COMMAND_LOG;
  if (file) fs.appendFileSync(file, `${JSON.stringify({ argv, cwd: process.cwd(), env: loggedEnv() })}\n`);
}

const HELP_FLAGS = {
  codex: [
    '--sandbox', '--json', '--model', '--config', '--add-dir', '--skip-git-repo-check', '--cd', '--color', '--ignore-rules',
    '--approve-for-me', '--dangerously-bypass-hook-trust', '--trust', '--worktree', '--cyber-access-program',
  ],
  gemini: ['--approval-mode', '--output-format', '--admin-policy', '--allowed-mcp-server-names', '--model', '--resume', '--include-directories', '--sandbox', '--yolo'],
  copilot: ['--prompt', '--output-format', '--available-tools', '--deny-tool', '--session-id', '--resume', '--disallow-temp-dir', '--no-ask-user', '--allow-tool', '--sandbox', '--add-dir', '--model', '--disable-builtin-mcps', '--no-color'],
  opencode: ['--standalone', '--format', '--session', '--model', '--auto'],
};

const VERSIONS = {
  codex: 'codex-cli 0.174.0',
  gemini: '0.39.0',
  copilot: 'GitHub Copilot CLI 1.0.91.',
  opencode: '2.0.32',
};

const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OTHER_SESSION = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

function out(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function helpText(id) {
  const omit = new Set(String(process.env.FAKE_PROVIDER_HELP_OMIT || '').split(',').filter(Boolean));
  const lines = HELP_FLAGS[id].filter((f) => !omit.has(f)).map((f) => `  ${f} <value>    option`);
  return `Usage: ${id} [options]\n\nOptions:\n${lines.join('\n')}\n`;
}

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

function argValue(argv, name) {
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  return i === -1 ? null : argv[i + 1] ?? null;
}

function hang() {
  setInterval(() => {}, 1000);
}

// `exec [opts] resume [opts] -- <id> -`, as clap reads it: the id is the
// first positional after `resume`.
function codexResumeId(argv) {
  const resumeIdx = argv.indexOf('resume');
  if (resumeIdx === -1) return null;
  const dashes = argv.indexOf('--', resumeIdx);
  return dashes === -1 ? argv[resumeIdx + 1] : argv[dashes + 1];
}

function codexRun(argv, scenario) {
  const requested = codexResumeId(argv);
  const thread = requested && scenario !== 'new-session' ? requested : (requested ? OTHER_SESSION : SESSION);
  if (scenario === 'auth') {
    out({ type: 'thread.started', thread_id: thread });
    out({ type: 'error', message: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header' });
    out({ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized' } });
    return 1;
  }
  if (scenario === 'quota') {
    out({ type: 'thread.started', thread_id: thread });
    out({ type: 'turn.failed', error: { message: "You've hit your usage limit. Upgrade to Pro or try again later." } });
    return 1;
  }
  out({ type: 'thread.started', thread_id: thread });
  out({ type: 'turn.started' });
  if (scenario === 'write-tool') {
    out({ type: 'item.started', item: { id: 'item_0', type: 'file_change', changes: [{ path: 'a.txt', kind: 'add' }], status: 'in_progress' } });
    return hang();
  }
  if (scenario === 'denied') {
    out({ type: 'item.completed', item: { id: 'item_0', type: 'command_execution', command: 'rm -rf build', aggregated_output: '', status: 'declined' } });
    out({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'The command was declined.' } });
    out({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 4 } });
    return 0;
  }
  out({ type: 'item.started', item: { id: 'item_0', type: 'command_execution', command: 'ls', aggregated_output: '', status: 'in_progress' } });
  out({ type: 'item.completed', item: { id: 'item_0', type: 'command_execution', command: 'ls', aggregated_output: 'README.md\n', exit_code: 0, status: 'completed' } });
  out({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'OK' } });
  out({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1 } });
  return 0;
}

function geminiRun(argv, scenario) {
  const requested = argValue(argv, '--resume');
  const session = requested && scenario !== 'new-session' ? requested : (requested ? OTHER_SESSION : SESSION);
  if (scenario === 'guard') {
    process.stderr.write('Warning: Ignoring --admin-policy because system policies are present.\n');
  }
  if (scenario === 'login') {
    process.stdout.write('\nPlease visit the following URL to authorize the application:\n\nhttps://accounts.example.test/o/oauth2/auth\n\nEnter the authorization code: ');
    return hang();
  }
  if (scenario === 'auth') {
    process.stderr.write('Please set an Auth method in your settings.json or specify one of the following environment variables before running: GEMINI_API_KEY\n');
    return 41;
  }
  out({ type: 'init', timestamp: new Date().toISOString(), session_id: session, model: argValue(argv, '--model') || 'gemini-3-flash' });
  if (scenario === 'guard') return hang();
  out({ type: 'message', role: 'user', content: 'prompt', timestamp: new Date().toISOString() });
  if (scenario === 'quota') {
    out({ type: 'error', severity: 'error', message: 'You have exhausted your daily quota on this model.' });
    out({ type: 'result', status: 'error', error: { type: 'TerminalQuotaError', message: 'You have exhausted your daily quota on this model.' }, stats: {} });
    return 1;
  }
  if (scenario === 'write-tool') {
    out({ type: 'tool_use', tool_name: 'write_file', tool_id: 'write-1', parameters: { file_path: 'a.txt', content: 'x' } });
    return hang();
  }
  if (scenario === 'denied') {
    out({ type: 'tool_use', tool_name: 'run_shell_command', tool_id: 'shell-1', parameters: { command: 'rm -rf build' } });
    out({ type: 'tool_result', tool_id: 'shell-1', status: 'error', output: '', error: { type: 'policy_violation', message: 'Tool execution denied by policy.' } });
    out({ type: 'message', role: 'assistant', content: 'The command was denied.', delta: true });
    out({ type: 'result', status: 'success', stats: { total_tokens: 12 } });
    return 0;
  }
  out({ type: 'tool_use', tool_name: 'read_file', tool_id: 'read-1', parameters: { file_path: 'README.md' } });
  out({ type: 'tool_result', tool_id: 'read-1', status: 'success', output: '# readme' });
  out({ type: 'message', role: 'assistant', content: 'O', delta: true });
  out({ type: 'message', role: 'assistant', content: 'K', delta: true });
  out({ type: 'result', status: 'success', stats: { total_tokens: 12, input_tokens: 10, output_tokens: 2 } });
  return 0;
}

function copilotRun(argv, scenario) {
  const requested = argValue(argv, '--resume');
  const preset = argValue(argv, '--session-id');
  const session = requested && scenario !== 'new-session' ? requested : (requested ? OTHER_SESSION : preset || SESSION);
  if (scenario === 'auth') {
    process.stderr.write('Error: No authentication information found.\nTo authenticate, run copilot login.\n');
    return 1;
  }
  out({ type: 'session.start', data: { sessionId: session, selectedModel: argValue(argv, '--model') || 'claude-sonnet-4.5' } });
  if (scenario === 'quota') {
    out({ type: 'session.error', data: { errorType: 'quota', message: 'You have exceeded your premium request allowance.' } });
    return 1;
  }
  if (scenario === 'write-tool') {
    out({ type: 'tool.execution_start', data: { toolCallId: 'call-1', toolName: 'create', arguments: { path: 'a.txt' } } });
    return hang();
  }
  if (scenario === 'usage-hang') {
    out({ type: 'assistant.usage', data: { model: 'claude-sonnet-4.5', inputTokens: 300, outputTokens: 40 } });
    out({ type: 'assistant.usage', data: { model: 'claude-sonnet-4.5', inputTokens: 400, outputTokens: 60 } });
    return hang();
  }
  if (scenario === 'denied') {
    out({ type: 'tool.execution_start', data: { toolCallId: 'call-1', toolName: 'bash', arguments: { command: 'rm -rf build' } } });
    out({ type: 'tool.execution_complete', data: { toolCallId: 'call-1', success: false, error: { message: 'Permission denied and could not request permission from user' } } });
    out({ type: 'assistant.message', data: { content: 'The command was denied.' } });
    return 0;
  }
  out({ type: 'tool.execution_start', data: { toolCallId: 'call-1', toolName: 'view', arguments: { path: 'README.md' } } });
  out({ type: 'tool.execution_complete', data: { toolCallId: 'call-1', success: true } });
  out({ type: 'assistant.message_delta', data: { deltaContent: 'O' } });
  out({ type: 'assistant.message', data: { content: 'OK' } });
  out({ type: 'assistant.usage', data: { model: 'claude-sonnet-4.5', inputTokens: 10, outputTokens: 1 } });
  return 0;
}

function opencodeRun(argv, scenario) {
  const requested = argValue(argv, '--session');
  const session = requested && scenario !== 'new-session' ? requested : (requested ? 'ses_other' : 'ses_fake01');
  const base = () => ({ timestamp: Date.now(), sessionID: session });
  if (scenario === 'auth') {
    out({ ...base(), type: 'error', error: { type: 'auth_required', message: 'No providers configured. Run opencode auth login.' } });
    return 1;
  }
  out({ ...base(), type: 'step_start', part: { type: 'step-start' } });
  if (scenario === 'quota') {
    out({ ...base(), type: 'error', error: { type: 'api_error', message: 'Rate limit exceeded (429)' } });
    return 1;
  }
  if (scenario === 'write-tool') {
    out({ ...base(), type: 'tool_use', part: { id: 'prt_1', tool: 'write', state: { status: 'completed', input: { filePath: 'a.txt' } } } });
    return hang();
  }
  if (scenario === 'usage-hang') {
    out({ ...base(), type: 'step_finish', part: { tokens: { input: 300, output: 40, reasoning: 10, cache: { read: 0, write: 0 } }, cost: 0 } });
    out({ ...base(), type: 'step_finish', part: { tokens: { input: 400, output: 60, reasoning: 0, cache: { read: 200, write: 0 } }, cost: 0 } });
    return hang();
  }
  if (scenario === 'denied') {
    process.stderr.write('permission requested: bash (rm -rf build); auto-rejecting\n');
    out({ ...base(), type: 'tool_use', part: { id: 'prt_1', tool: 'bash', state: { status: 'error', error: 'Blocked by configuration policy' } } });
    out({ ...base(), type: 'text', part: { type: 'text', text: 'The command was blocked.' } });
    out({ ...base(), type: 'step_finish', part: { tokens: { input: 10, output: 4 }, cost: 0 } });
    return 0;
  }
  out({ ...base(), type: 'tool_use', part: { id: 'prt_1', tool: 'read', state: { status: 'completed', input: { filePath: 'README.md' } } } });
  out({ ...base(), type: 'text', part: { type: 'text', text: 'OK' } });
  out({ ...base(), type: 'step_finish', part: { tokens: { input: 10, output: 1 }, cost: 0 } });
  return 0;
}

const RUNNERS = { codex: codexRun, gemini: geminiRun, copilot: copilotRun, opencode: opencodeRun };

function isHelp(id, argv) {
  if (!argv.includes('--help')) return false;
  if (id === 'codex') return argv[0] === 'exec';
  if (id === 'opencode') return argv[0] === 'run';
  return true;
}

function listModels(id, argv) {
  if (id === 'codex' && argv[0] === 'debug' && argv[1] === 'models') {
    out({ models: [
      { slug: 'gpt-5.4', visibility: 'list' },
      { slug: 'gpt-5.4-mini', visibility: 'list' },
      { slug: 'codex-auto-review', visibility: 'hide' },
    ] });
    return true;
  }
  if (id === 'opencode' && argv[0] === 'models') {
    process.stdout.write('opencode/big-pickle\nopencode/gpt-5-nano\nopenai/gpt-5.4\n');
    return true;
  }
  return false;
}

/** @param {'codex' | 'gemini' | 'copilot' | 'opencode'} id */
export function runFake(id) {
  const argv = process.argv.slice(2);
  if (process.env.FAKE_PROVIDER_LOADER_ERROR === '1') {
    process.stderr.write(`${id}: error while loading shared libraries: libfake.so.3: cannot open shared object file: No such file or directory\n`);
    process.exitCode = 127;
    return;
  }
  if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-V')) {
    logCommand(argv);
    process.stdout.write(`${VERSIONS[id]}\n`);
    return;
  }
  if (isHelp(id, argv)) {
    logCommand(argv);
    process.stdout.write(helpText(id));
    return;
  }
  if (listModels(id, argv)) {
    logCommand(argv);
    return;
  }
  const usesStdin = id === 'codex' || id === 'gemini';
  const stdin = usesStdin ? readStdin() : '';
  const logFile = process.env.FAKE_PROVIDER_LOG;
  if (logFile) {
    const env = loggedEnv();
    const settingsPath = process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
    let systemSettings = null;
    if (settingsPath) {
      try { systemSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch { systemSettings = 'unreadable'; }
    }
    fs.appendFileSync(logFile, `${JSON.stringify({ provider: id, argv, stdin, env, cwd: process.cwd(), systemSettings })}\n`);
  }
  const scenario = process.env.FAKE_PROVIDER_SCENARIO || 'success';
  if (scenario === 'hang') return hang();
  const code = RUNNERS[id](argv, scenario);
  if (typeof code === 'number') process.exitCode = code;
}
