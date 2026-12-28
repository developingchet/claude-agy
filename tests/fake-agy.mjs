#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const env = process.env;

// Assembled at runtime so no provider-shaped token sits in a repository blob.
const FAKE_GH_TOKEN = ['ghp_', 'abcdefghijklmnopqrstuvwxyz1234567890'].join('');
const FAKE_GCP_KEY = ['AIza', 'SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe'].join('');

if (env.FAKE_AGY_SPAWN_MARKER) {
  fs.mkdirSync(path.dirname(env.FAKE_AGY_SPAWN_MARKER), { recursive: true });
  fs.appendFileSync(env.FAKE_AGY_SPAWN_MARKER, `${JSON.stringify({ pid: process.pid, argv, cwd: process.cwd() })}\n`, 'utf8');
}

// Concurrent runs (review reviewers, fanout tasks) can share one record
// file. A plain write truncates and rewrites in place, so a shorter record
// written over a longer one would keep the longer one's tail; each record
// is written to its own file and renamed over the target instead, so a
// reader sees one whole record (the last to land).
function recordInvocation(extra = {}) {
  if (!env.FAKE_AGY_RECORD_FILE) return;
  const target = env.FAKE_AGY_RECORD_FILE;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, argv, cwd: process.cwd(), ...extra }, null, 2), 'utf8');
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(tmp, target);
      return;
    } catch (err) {
      // Windows refuses a rename while another process renames over or
      // reads the same target; retry briefly.
      if (attempt >= 50 || !['EPERM', 'EBUSY', 'EACCES'].includes(err?.code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

function applyMutations() {
  if (!env.FAKE_AGY_MUTATE_JSON) return;
  const ops = JSON.parse(env.FAKE_AGY_MUTATE_JSON);
  for (const op of ops) {
    if (op.op === 'git') {
      const res = spawnSync('git', op.args, { cwd: process.cwd(), shell: false, windowsHide: true, encoding: 'utf8' });
      if (res.status !== 0) {
        throw new Error(`fake-agy git ${op.args.join(' ')} failed: ${res.stderr || res.stdout}`);
      }
      continue;
    }
    const target = path.resolve(process.cwd(), op.path);
    if (op.op === 'write') {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, op.content ?? '', 'utf8');
    } else if (op.op === 'append') {
      fs.appendFileSync(target, op.content ?? '', 'utf8');
    } else if (op.op === 'delete') {
      fs.rmSync(target, { force: true });
    }
  }
}

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function writeJsonLine(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function getArgValue(flag) {
  const idx = argv.indexOf(flag);
  return idx !== -1 && idx + 1 < argv.length ? argv[idx + 1] : null;
}

if (argv[0] === 'acp' && argv.includes('--help')) {
  const defaultAcpHelp = [
    'Usage: agy acp [flags]',
    '',
    'Start the Agent Client Protocol (ACP) stdio server',
    '',
    'Flags:',
    '  --add-dir                       Add a directory to the workspace',
    '  --agent                         Agent for the ACP session',
    '  --dangerously-skip-permissions  Auto-approve all tool permission requests',
    '  --sandbox                       Run in a sandbox with terminal restrictions enabled',
  ].join('\n');
  process.stdout.write(`${env.FAKE_AGY_ACP_HELP_TEXT ?? defaultAcpHelp}\n`);
  process.exit(Number(env.FAKE_AGY_ACP_HELP_EXIT ?? 0));
} else if (argv[0] === 'acp') {
  runAcpServer().catch((err) => {
    process.stderr.write(`fake-agy acp error: ${err?.stack || err}\n`);
    process.exit(1);
  });
} else if (argv.includes('--version')) {
  if (env.FAKE_AGY_VERSION_STDERR) process.stderr.write(env.FAKE_AGY_VERSION_STDERR);
  if (env.FAKE_AGY_VERSION_EXIT && Number(env.FAKE_AGY_VERSION_EXIT) !== 0) {
    process.exit(Number(env.FAKE_AGY_VERSION_EXIT));
  }
  process.stdout.write(`${env.FAKE_AGY_VERSION ?? 'agy version 1.5.16'}\n`);
  process.exit(0);
} else if (argv.includes('--help')) {
  const defaultHelp = [
    'Usage of agy:',
    '  --mode string',
    '  --input-format string',
    '  --output-format string',
    '  --settings string',
    '  --sandbox',
    '  --print-timeout duration',
    '  --add-dir string',
    '  --disable-slash-commands',
    '  --model string',
    '  --effort string',
    '  --resume string',
    '  --json-schema string',
  ].join('\n');
  process.stdout.write(`${env.FAKE_AGY_HELP_TEXT ?? defaultHelp}\n`);
  process.exit(Number(env.FAKE_AGY_HELP_EXIT ?? 0));
} else if (argv.includes('-p') && argv.includes('/config')) {
  if (env.FAKE_AGY_CONFIG_SANDBOX_DENIED === '1') {
    process.stderr.write('Error: open C:\\Users\\test\\.gemini\\antigravity-cli\\config.json: Access is denied.\n');
    process.exit(1);
  }
  if (env.FAKE_AGY_CONFIG_STDERR) process.stderr.write(env.FAKE_AGY_CONFIG_STDERR);
  let defaultCfg = { mode: 'auto', auto_available: true, auth: 'subscription', ok: true };
  if (env.FAKE_AGY_CONFIG_AUTO_UNAVAILABLE_REASON) {
    defaultCfg = {
      mode: 'default',
      auto_available: false,
      auto_unavailable_reason: env.FAKE_AGY_CONFIG_AUTO_UNAVAILABLE_REASON,
      auth: 'subscription',
      ok: true,
    };
  }
  const cfgOut = env.FAKE_AGY_CONFIG_STDOUT ?? JSON.stringify(defaultCfg);
  process.stdout.write(`${cfgOut}\n`);
  process.exit(Number(env.FAKE_AGY_CONFIG_EXIT ?? 0));
} else if (argv.includes('-p') && (argv.includes('/usage') || argv.includes('/credits') || argv.includes('/quota'))) {
  const cmd = argv.includes('/usage') ? '/usage' : argv.includes('/credits') ? '/credits' : '/quota';
  const key = cmd.slice(1).toUpperCase();
  const qScenario = env.FAKE_AGY_QUOTA_SCENARIO ?? '';

  if (qScenario === 'sandbox_denied') {
    process.stderr.write('Error: open C:\\Users\\test\\.gemini\\antigravity-cli\\quota.json: Access is denied.\n');
    process.exit(1);
  }
  if (qScenario === 'auth_required') {
    process.stderr.write('UNAUTHENTICATED: Authentication required\n');
    process.exit(1);
  }
  if (qScenario === 'all_fail') {
    process.stderr.write(`Error: ${cmd} failed\n`);
    process.exit(1);
  }
  if (qScenario === 'partial_fail' && cmd === '/credits') {
    process.stderr.write('Error: /credits temporarily unavailable\n');
    process.exit(1);
  }

  const stderrOverride = env[`FAKE_AGY_${key}_STDERR`];
  if (stderrOverride) process.stderr.write(stderrOverride);
  const exitOverride = env[`FAKE_AGY_${key}_EXIT`];
  if (exitOverride !== undefined && Number(exitOverride) !== 0) {
    if (env[`FAKE_AGY_${key}_STDOUT`]) process.stdout.write(`${env[`FAKE_AGY_${key}_STDOUT`]}\n`);
    process.exit(Number(exitOverride));
  }

  const defaults = {
    '/usage': { command: '/usage', requests_used: 12, requests_limit: 500, period: 'daily' },
    '/credits': { command: '/credits', balance_usd: 25.5, currency: 'USD', tier: 'pro' },
    '/quota': { command: '/quota', status: 'ok', remaining_pct: 94, reset_at: '2026-12-02T00:00:00Z' },
  };
  const out = env[`FAKE_AGY_${key}_STDOUT`] ?? JSON.stringify(defaults[cmd]);
  process.stdout.write(`${out}\n`);
  process.exit(0);
} else if (argv[0] === 'agents') {
  recordInvocation({ subcommand: 'agents' });
  if (env.FAKE_AGY_AGENTS_STDERR) process.stderr.write(env.FAKE_AGY_AGENTS_STDERR);
  const exitCode = Number(env.FAKE_AGY_AGENTS_EXIT ?? 0);
  if (exitCode !== 0) {
    if (env.FAKE_AGY_AGENTS_STDOUT) process.stdout.write(env.FAKE_AGY_AGENTS_STDOUT);
    process.exit(exitCode);
  }
  const defaultAgents = [
    'Available agents:',
    'default  General coding assistant',
    'reviewer  Read-only security and architecture reviewer',
    'researcher  Web and documentation researcher',
  ].join('\n') + '\n';
  process.stdout.write(env.FAKE_AGY_AGENTS_STDOUT ?? defaultAgents);
  process.exit(0);
} else if (argv[0] === 'conversations') {
  recordInvocation({ subcommand: 'conversations', action: argv[1] ?? null });
  if (env.FAKE_AGY_CONVERSATIONS_STDERR) process.stderr.write(env.FAKE_AGY_CONVERSATIONS_STDERR);
  const exitCode = Number(env.FAKE_AGY_CONVERSATIONS_EXIT ?? 0);
  if (exitCode !== 0) {
    if (env.FAKE_AGY_CONVERSATIONS_STDOUT) process.stdout.write(env.FAKE_AGY_CONVERSATIONS_STDOUT);
    process.exit(exitCode);
  }
  const action = argv[1] ?? 'list';
  const defaultOut = {
    list: 'conv-1  2026-12-01  Initial task\nconv-2  2026-12-02  Follow-up task\n',
    compact: 'Compacted conversation successfully.\n',
    clean: 'Cleaned 2 old conversations.\n',
  }[action] ?? `conversations ${action} ok\n`;
  process.stdout.write(env.FAKE_AGY_CONVERSATIONS_STDOUT ?? defaultOut);
  process.exit(0);
} else if (argv[0] === 'models') {
  if (env.FAKE_AGY_MODELS_HANG_MS) {
    const ms = Number(env.FAKE_AGY_MODELS_HANG_MS);
    setTimeout(() => process.exit(0), Number.isFinite(ms) && ms > 0 ? ms : 30000);
  } else {
    if (env.FAKE_AGY_MODELS_STDERR) process.stderr.write(env.FAKE_AGY_MODELS_STDERR);
    const exitCode = Number(env.FAKE_AGY_MODELS_EXIT ?? 0);
    if (exitCode !== 0) {
      if (env.FAKE_AGY_MODELS_STDOUT) process.stdout.write(env.FAKE_AGY_MODELS_STDOUT);
      process.exit(exitCode);
    }
    const defaultModels = [
      'Fetching available models...',
      'gemini-3-pro  Gemini 3 Pro',
      'claude-sonnet-4-6  Claude Sonnet 4.6',
      'Gemini 3 Flash Preview',
    ].join('\r\n') + '\r\n';
    process.stdout.write(env.FAKE_AGY_MODELS_STDOUT ?? defaultModels);
    process.exit(0);
  }
} else {
  runScenario().catch((err) => {
    process.stderr.write(`fake-agy error: ${err?.stack || err}\n`);
    process.exit(1);
  });
}

async function runAcpServer() {
  const scenario = env.FAKE_AGY_SCENARIO ?? 'success';
  const acpState = {
    launchCwd: process.cwd(),
    launchArgs: argv.slice(argv.indexOf('acp') + 1),
    sessionCwd: null,
    sessionId: null,
    sessionIds: [],
    resumedSessionId: null,
    methodsCalled: [],
    appliedConfigs: [],
    appliedModes: [],
    permissionDecisions: [],
    canceled: false,
    promptText: null,
  };

  const persist = () => {
    recordInvocation({ scenario, acp: acpState });
  };

  let sessionCounter = 0;
  let pendingPermission = null;
  let pendingHangPrompt = null;
  const clientPermissionWaiters = new Map();
  let clientRpcCounter = 0;

  const sessionUpdate = (sessionId, update) => {
    writeJsonLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
  };

  // Models AGY's ACP `default` mode as measured on 1.5.25: commands and some
  // reads are announced as a tool call and then asked through
  // session/request_permission (options allow/deny with string ids); writes
  // are not asked, they run and are reported as tool_call (in_progress) then
  // tool_call_update (completed) with args.Path and locations.
  const askClientPermission = (sessionId, toolCall) => {
    clientRpcCounter += 1;
    const rpcId = String(clientRpcCounter);
    return new Promise((resolve) => {
      clientPermissionWaiters.set(rpcId, resolve);
      writeJsonLine({
        jsonrpc: '2.0',
        id: rpcId,
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { sessionUpdate: 'tool_call', ...toolCall, status: 'pending' },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
    });
  };

  const runClientSteps = async (reqId, sessionId) => {
    const steps = JSON.parse(env.FAKE_AGY_ACP_STEPS || '[]');
    const outcomes = [];
    let n = 0;
    for (const step of steps) {
      n += 1;
      const toolCallId = `call_client_${n}`;
      if (step.type === 'command' || step.type === 'read') {
        const isCommand = step.type === 'command';
        const commandInput = { CommandLine: step.command, ...(step.bypass ? { BypassSandbox: true } : {}) };
        const toolCall = isCommand
          ? { toolCallId, name: 'run_command', kind: 'execute', title: step.command, args: commandInput, rawInput: commandInput }
          : { toolCallId, name: 'view_file', kind: 'read', title: step.path, args: { AbsolutePath: step.path }, rawInput: { AbsolutePath: step.path } };
        sessionUpdate(sessionId, { sessionUpdate: 'tool_call', ...toolCall, status: 'in_progress' });
        const outcome = await askClientPermission(sessionId, toolCall);
        acpState.permissionDecisions.push(outcome);
        persist();
        const allowed = outcome?.optionId === 'allow';
        outcomes.push(`${step.command ?? step.path}=${allowed ? 'allowed' : 'denied'}`);
        sessionUpdate(sessionId, {
          sessionUpdate: 'tool_call_update',
          ...toolCall,
          status: allowed ? 'completed' : 'failed',
          rawOutput: allowed ? { output: 'ok', exit_code: 0 } : { error: 'user denied permission' },
        });
      } else if (step.type === 'mcp') {
        // A session MCP server tool, named as AGY names it: mcp_<server>_<tool>.
        // `server: "attached"` stands for the first server given in session/new.
        const server = step.server === 'attached' ? (acpState.mcpServerNames?.[0] ?? 'none') : step.server;
        const input = step.path !== undefined ? { path: step.path } : {};
        const toolCall = { toolCallId, name: `mcp_${server}_${step.tool}`, kind: 'other', title: `${server}/${step.tool}`, args: input, rawInput: input };
        sessionUpdate(sessionId, { sessionUpdate: 'tool_call', ...toolCall, status: 'in_progress' });
        const outcome = await askClientPermission(sessionId, toolCall);
        acpState.permissionDecisions.push(outcome);
        persist();
        const allowed = outcome?.optionId === 'allow';
        outcomes.push(`${step.tool}=${allowed ? 'allowed' : 'denied'}`);
        sessionUpdate(sessionId, { sessionUpdate: 'tool_call_update', ...toolCall, status: allowed ? 'completed' : 'failed' });
      } else if (step.type === 'unasked_command') {
        const toolCall = { toolCallId, name: 'run_command', kind: 'execute', title: step.command, rawInput: { CommandLine: step.command, ...(step.bypass ? { BypassSandbox: true } : {}) } };
        sessionUpdate(sessionId, { sessionUpdate: 'tool_call', ...toolCall, status: 'in_progress' });
        sessionUpdate(sessionId, { sessionUpdate: 'tool_call_update', ...toolCall, status: 'completed' });
        outcomes.push(`${step.command}=ran`);
      } else if (step.type === 'oversized_write') {
        const target = path.resolve(process.cwd(), step.path);
        fs.writeFileSync(target, 'x');
        const input = { TargetFile: target, CodeContent: 'x'.repeat(9 * 1024 * 1024) };
        sessionUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId, name: 'write_to_file', kind: 'edit', title: 'write', status: 'completed', rawInput: input });
        outcomes.push(`${step.path}=written`);
      } else if (step.type === 'write') {
        const target = path.resolve(process.cwd(), step.path);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, step.content ?? '', 'utf8');
        acpState.writes = [...(acpState.writes ?? []), target];
        persist();
        const toolCall = {
          toolCallId,
          name: 'write_file',
          kind: 'edit',
          title: `File ${step.path}`,
          args: { Path: target, Content: step.content ?? '', Overwrite: true },
          rawInput: { Path: target, Content: step.content ?? '', Overwrite: true },
        };
        sessionUpdate(sessionId, { sessionUpdate: 'tool_call', ...toolCall, status: 'in_progress', locations: [{ path: target }] });
        await new Promise((r) => setTimeout(r, 10));
        const slashForm = `/${target.replace(/\\/g, '/')}`;
        sessionUpdate(sessionId, { sessionUpdate: 'tool_call_update', ...toolCall, status: 'completed', locations: [{ path: slashForm }] });
        outcomes.push(`${step.path}=written`);
      }
      await new Promise((r) => setTimeout(r, Number(env.FAKE_AGY_ACP_STEP_GAP_MS ?? 150)));
    }
    sessionUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Client steps: ${outcomes.join('; ') || 'none'}.` } });
    persist();
    writeJsonLine({ jsonrpc: '2.0', id: reqId, result: { stopReason: 'end_turn', usage: { input_tokens: 9, output_tokens: 3 } } });
  };

  const finishPromptNormally = (reqId, promptText, targetSessionId = acpState.sessionId) => {
    writeJsonLine({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: targetSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: `acp-tc-${reqId}`,
          title: 'view_file',
          status: 'ACTIVE',
        },
      },
    });
    writeJsonLine({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: targetSessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: `acp-tc-${reqId}`,
          title: 'view_file',
          status: 'DONE',
        },
      },
    });
    if (typeof env.FAKE_AGY_ACP_RESPONSE === 'string') {
      writeJsonLine({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: targetSessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: env.FAKE_AGY_ACP_RESPONSE },
          },
        },
      });
    } else {
      writeJsonLine({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: targetSessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'ACP chunk 1; ' },
          },
        },
      });
      writeJsonLine({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: targetSessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `ACP chunk 2 (${promptText.length} chars).` },
          },
        },
      });
    }
    writeJsonLine({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: targetSessionId,
        update: {
          sessionUpdate: 'usage_update',
          usage: { input_tokens: 15, output_tokens: 7 },
        },
      },
    });
    persist();
    writeJsonLine({
      jsonrpc: '2.0',
      id: reqId,
      result: {
        stopReason: 'end_turn',
        usage: { input_tokens: 15, output_tokens: 7 },
      },
    });
  };

  const handleMessage = (msg) => {
    if (!msg || typeof msg !== 'object') return;

    // Client response to server-to-client request (permission or ask_question)
    if (!msg.method && Object.prototype.hasOwnProperty.call(msg, 'id')) {
      if (clientPermissionWaiters.has(msg.id)) {
        const resolveAnswer = clientPermissionWaiters.get(msg.id);
        clientPermissionWaiters.delete(msg.id);
        resolveAnswer(msg.result?.outcome ?? null);
        return;
      }
      if (pendingPermission && msg.id === pendingPermission.rpcId) {
        const outcome = msg.result?.outcome ?? null;
        acpState.permissionDecisions.push(outcome);
        const promptReqId = pendingPermission.promptReqId;
        const promptText = pendingPermission.promptText;
        const targetSess = pendingPermission.sessionId;
        pendingPermission = null;
        persist();

        const denied = outcome?.outcome === 'cancelled' || outcome?.optionId === 'reject_once';
        writeJsonLine({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: targetSess,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: denied ? 'Edit rejected by permission policy.' : `Edit allowed (${promptText.length} chars).`,
              },
            },
          },
        });
        writeJsonLine({
          jsonrpc: '2.0',
          id: promptReqId,
          result: {
            stopReason: denied ? 'permission_denied' : 'end_turn',
            usage: { input_tokens: 12, output_tokens: 4 },
          },
        });
        return;
      }
      return;
    }

    const method = msg.method;
    const params = msg.params ?? {};
    acpState.methodsCalled.push(method);

    if (method === 'initialize') {
      persist();
      writeJsonLine({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'fake-agy', version: '1.5.21' },
        },
      });
      return;
    }

    if (method === 'session/new') {
      sessionCounter += 1;
      acpState.sessionCwd = params.cwd ?? null;
      acpState.mcpServerNames = Array.isArray(params.mcpServers) ? params.mcpServers.map((s) => s?.name) : null;
      acpState.sessionId = `acp-sess-${sessionCounter}`;
      acpState.sessionIds.push(acpState.sessionId);
      if (scenario === 'acp_empty_modes') {
        persist();
        writeJsonLine({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: acpState.sessionId,
            configOptions: [],
          },
        });
        return;
      }
      const modeOptions = scenario === 'acp_no_auto' || env.FAKE_AGY_ACP_NO_SANDBOX === '1'
        ? [{ value: 'plan' }, { value: 'default' }]
        : [{ value: 'auto' }, { value: 'plan' }, { value: 'default' }];
      persist();
      writeJsonLine({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId: acpState.sessionId,
          configOptions: [
            { id: 'mode', category: 'mode', options: modeOptions },
            { id: 'model', category: 'model', options: ['gemini-3-pro', 'gemini-3-flash'] },
            { id: 'effort', category: 'effort', options: ['low', 'medium', 'high'] },
          ],
        },
      });
      return;
    }

    if (method === 'session/resume') {
      acpState.sessionCwd = params.cwd ?? null;
      acpState.sessionId = params.sessionId || 'acp-resumed-1';
      acpState.resumedSessionId = acpState.sessionId;
      acpState.sessionIds.push(acpState.sessionId);
      const modeOptions = scenario === 'acp_no_auto' || env.FAKE_AGY_ACP_NO_SANDBOX === '1'
        ? [{ value: 'plan' }, { value: 'default' }]
        : [{ value: 'auto' }, { value: 'plan' }, { value: 'default' }];
      persist();
      writeJsonLine({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId: acpState.sessionId,
          configOptions: [
            { id: 'mode', category: 'mode', options: modeOptions },
            { id: 'model', category: 'model', options: ['gemini-3-pro', 'gemini-3-flash'] },
            { id: 'effort', category: 'effort', options: ['low', 'medium', 'high'] },
          ],
        },
      });
      return;
    }

    if (method === 'session/set_config_option') {
      acpState.appliedConfigs.push({ sessionId: params.sessionId, configId: params.configId, value: params.value });
      persist();
      // The session drops out of Auto right after accepting it; the
      // notification precedes the reply on the same stream.
      if (scenario === 'acp_mode_drift_on_set' && params.configId === 'mode') {
        writeJsonLine({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: params.sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' } },
        });
      }
      writeJsonLine({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
      return;
    }

    if (method === 'session/set_mode') {
      acpState.appliedModes.push({ sessionId: params.sessionId, modeId: params.modeId });
      persist();
      writeJsonLine({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
      return;
    }

    if (method === 'shutdown') {
      persist();
      process.exit(0);
    }

    if (method === 'session/cancel') {
      acpState.canceled = true;
      persist();
      if (pendingHangPrompt) {
        const reqId = pendingHangPrompt.reqId;
        clearTimeout(pendingHangPrompt.timer);
        pendingHangPrompt = null;
        writeJsonLine({
          jsonrpc: '2.0',
          id: reqId,
          result: { stopReason: 'cancelled' },
        });
      }
      return;
    }

    if (method === 'session/prompt') {
      const targetSess = params.sessionId || acpState.sessionId;
      const promptText = Array.isArray(params.prompt)
        ? params.prompt.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('')
        : '';
      acpState.promptText = promptText;
      persist();

      if (scenario === 'acp_client') {
        runClientSteps(msg.id, targetSess).catch((err) => {
          process.stderr.write(`fake-agy client steps failed: ${err?.stack || err}\n`);
          process.exit(1);
        });
        return;
      }

      if (scenario === 'acp_hang') {
        const timer = setTimeout(() => process.exit(0), 30000);
        pendingHangPrompt = { reqId: msg.id, timer };
        return;
      }

      if (scenario === 'acp_permission_write') {
        const rpcId = 9001;
        pendingPermission = { rpcId, promptReqId: msg.id, promptText, sessionId: targetSess };
        const toolCall = { toolCallId: 'acp-edit-1', kind: 'edit', title: 'edit_file' };
        writeJsonLine({
          jsonrpc: '2.0',
          id: rpcId,
          method: 'session/request_permission',
          params: {
            sessionId: targetSess,
            toolCall,
            options: [
              { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
              { optionId: 'allow_always', kind: 'allow_always', name: 'Allow always' },
              { optionId: 'reject_once', kind: 'reject_once', name: 'Reject once' },
            ],
          },
        });
        return;
      }

      finishPromptNormally(msg.id, promptText, targetSess);
      return;
    }

    if (Object.prototype.hasOwnProperty.call(msg, 'id')) {
      writeJsonLine({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  };

  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.replace(/\r$/, '').trim();
      if (!trimmed) continue;
      try { handleMessage(JSON.parse(trimmed)); } catch {}
    }
  });
  process.stdin.on('end', () => {
    if (buf.trim()) {
      try { handleMessage(JSON.parse(buf.trim())); } catch {}
    }
    persist();
    process.exit(0);
  });
}

// Agent steps that each report their own usage, in the nested stream-json
// shape AGY writes: an agent_response step with input, output, thinking and
// cache-read tokens, reported once more for the same step index, and a tool
// step without usage in between. Returns the sum for the result event.
async function emitUsageSteps(convId, usages) {
  const sum = { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0 };
  let index = 1;
  for (const usage of usages) {
    const step = { conversation_id: convId, step_index: index, state: 'DONE', step_type: 'agent_response', usage };
    writeJsonLine({ event: 'step_update', step_update: step });
    writeJsonLine({ event: 'step_update', step_update: step });
    writeJsonLine({
      event: 'step_update',
      step_update: { conversation_id: convId, step_index: index + 1, state: 'DONE', step_type: 'tool', tool_name: 'read_file' },
    });
    for (const key of Object.keys(sum)) sum[key] += Number(usage[key] ?? 0);
    index += 2;
    await new Promise((r) => setTimeout(r, Number(env.FAKE_AGY_STEP_GAP_MS ?? 20)));
  }
  return { ...sum, total_tokens: sum.input_tokens + sum.output_tokens };
}

async function runScenario() {
  const scenario = env.FAKE_AGY_SCENARIO ?? 'success';
  const model = getArgValue('--model') ?? 'gemini-3-pro';

  // A real stream-json session reports init (and any Auto fallback warning)
  // before it accepts the task. Scenarios that model a pre-init failure emit
  // that first and never read a prompt; the rest handshake, then read it.
  if (scenario === 'auto_fallback_before_step' || scenario === 'auto_fallback_then_tool') {
    recordInvocation({ scenario, promptLength: 0, promptReceived: false });
    process.stderr.write('warning: --mode auto is not available for this account; continuing in the default mode.\n');
    if (scenario === 'auto_fallback_then_tool') {
      setTimeout(() => {
        writeJsonLine({
          event: 'step_update',
          step_update: { conversation_id: 'conv-fallback-1', step_index: 0, state: 'running', step_type: 'tool', tool_name: 'write_to_file' },
        });
      }, 1000);
    }
    setTimeout(() => process.exit(0), 30000);
    return;
  }

  // A sign-in prompt and the init event in one write: the wrapper stops the
  // run on the prompt and then reads init while that stop is in flight.
  if (scenario === 'auth_line_then_init') {
    recordInvocation({ scenario, promptLength: 0, promptReceived: false });
    process.stdout.write(
      `Authentication required: https://accounts.google.com/o/oauth2/auth?state=s3cr3t&code_challenge=abc\n${JSON.stringify({ event: 'init', mode: 'auto', conversation_id: 'conv-auth-init-1', model })}\n`,
    );
    const rawStdin = await readStdinText();
    recordInvocation({ scenario, promptLength: rawStdin.length, promptReceived: rawStdin.trim().length > 0 });
    setTimeout(() => process.exit(1), 30000);
    return;
  }

  if (scenario === 'init_default_mode') {
    recordInvocation({ scenario, promptLength: 0, promptReceived: false });
    writeJsonLine({ event: 'init', mode: 'default', conversation_id: 'conv-mode-def-1', model });
    setTimeout(() => process.exit(0), 30000);
    return;
  }

  writeJsonLine({ event: 'init', mode: 'auto', model });
  const rawStdin = await readStdinText();
  let promptContent = '';
  for (const line of rawStdin.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed?.event === 'user' && typeof parsed?.message?.content === 'string') {
        promptContent = parsed.message.content;
        break;
      }
    } catch {}
  }

  const extraRecord = { scenario, promptLength: promptContent.length };
  if (env.FAKE_AGY_RECORD_PROMPT === '1') {
    extraRecord.promptText = promptContent;
  }
  if (env.FAKE_AGY_RECORD_FILES === '1') {
    const entries = [];
    const walk = (rel) => {
      const full = rel ? path.join(process.cwd(), rel) : process.cwd();
      for (const ent of fs.readdirSync(full, { withFileTypes: true })) {
        const nextRel = rel ? `${rel}/${ent.name}` : ent.name;
        entries.push(nextRel);
        if (ent.isDirectory()) walk(nextRel);
      }
    };
    try { walk(''); } catch {}
    extraRecord.workspaceEntries = entries.sort();
  }
  recordInvocation(extraRecord);

  if (scenario === 'auto_fallback_after_prompt' || scenario === 'mode_change_after_prompt') {
    writeJsonLine({ event: 'init', conversation_id: 'conv-late-change-1', model });
    writeJsonLine({
      event: 'step_update',
      step_update: { conversation_id: 'conv-late-change-1', step_index: 0, state: 'running', step_type: 'tool', tool_name: 'write_to_file' },
    });
    if (scenario === 'auto_fallback_after_prompt') {
      process.stderr.write('warning: --mode auto is not available for this account; continuing in the default mode.\n');
    } else {
      writeJsonLine({ event: 'init', mode: 'default', conversation_id: 'conv-late-change-1', model });
    }
    setTimeout(() => process.exit(0), 30000);
    return;
  }

  if (scenario === 'nested_envelope') {
    writeJsonLine({
      event: 'init',
      conversation_id: 'conv-nested-1',
      init: {
        cwd: process.cwd(),
        tools: ['read_file', 'grep_search'],
        permission_mode: 'request-review',
        model,
        agent: 'default',
        json_schema: null,
      },
    });
    writeJsonLine({
      event: 'step_update',
      step_update: {
        conversation_id: 'conv-nested-1',
        step_index: 0,
        state: 'running',
        step_type: 'thinking',
        text_delta: 'Considering the request.',
      },
    });
    writeJsonLine({
      event: 'step_update',
      step_update: {
        conversation_id: 'conv-nested-1',
        step_index: 1,
        state: 'completed',
        step_type: 'tool',
        tool_name: 'read_file',
        tool_info: { id: 'call-1', name: 'read_file', status: 'COMPLETED' },
      },
    });
    writeJsonLine({
      event: 'result',
      result: {
        conversation_id: 'conv-nested-1',
        status: 'SUCCESS',
        response: 'Nested envelope works.',
        error: null,
        duration_seconds: 1.2,
        num_turns: 1,
        structured_output: null,
        json_schema: null,
        usage: { input_tokens: 5, output_tokens: 7 },
      },
    });
    process.exit(0);
  }

  if (scenario === 'soft_denied_success') {
    process.stderr.write('auto-denied: action blocked by permissions.allow policy\n');
    writeJsonLine({ event: 'init', conversation_id: 'conv-softdeny-1', model });
    writeJsonLine({
      event: 'result',
      status: 'SUCCESS',
      conversation_id: 'conv-softdeny-1',
      model,
      response: 'Completed the readable part.',
    });
    process.exit(0);
  }

  if (scenario === 'post_step_stderr_false_positive') {
    writeJsonLine({ event: 'init', conversation_id: 'conv-fp-1', model });
    writeJsonLine({ event: 'step_update', step: 1, status: 'running' });
    await new Promise((r) => setTimeout(r, 80));
    process.stderr.write('tool stdout/stderr: note says auto mode is not available in legacy doc\n');
    await new Promise((r) => setTimeout(r, 80));
    writeJsonLine({
      event: 'result',
      status: 'SUCCESS',
      conversation_id: 'conv-fp-1',
      model,
      response: 'Completed after step_update despite stderr substring.',
    });
    process.exit(0);
  }

  // One of two commands is refused, and the result carries no response.
  if (scenario === 'denied_steps') {
    writeJsonLine({ event: 'init', conversation_id: 'conv-denied-steps', model });
    const step = (step_index, fields) => writeJsonLine({
      event: 'step_update', step_update: { step_index, state: 'DONE', ...fields },
    });
    step(0, { step_type: 'user_input', text_delta: 'private prompt' });
    step(1, { step_type: 'thinking', text_delta: 'private thought' });
    step(2, { step_type: 'agent_response', text_delta: 'First ' });
    step(2, { step_type: 'agent_response', text_delta: 'part.' });
    step(3, {
      step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command',
      tool_info: { parameters: { CommandLine: 'git push origin --token hidden-value' } },
    });
    step(4, { step_type: 'tool', tool_info: { name: 'run_command', parameters: { CommandLine: 'other command' }, output: 'private output' } });
    step(3, { step_type: 'tool', tool_info: { error: { type: 'PERMISSION_DENIED', message: 'private diagnostic' } } });
    step(5, { step_type: 'agent_response', text_delta: 'Second part.' });
    writeJsonLine({ event: 'result', result: { status: 'SUCCESS', response: '', denied_actions: ['command'] } });
    process.exit(0);
  }

  if (scenario === 'permission_denied_actions') {
    writeJsonLine({ event: 'init', conversation_id: 'conv-perm-a', model });
    writeJsonLine({ event: 'step_update', step: 1, status: 'running' });
    writeJsonLine({
      event: 'result',
      status: 'SUCCESS',
      conversation_id: 'conv-perm-a',
      model,
      denied_actions: env.FAKE_AGY_DENIED_ACTIONS_JSON ? JSON.parse(env.FAKE_AGY_DENIED_ACTIONS_JSON) : ['run_command'],
      response: 'Partial explanation before command was denied.',
    });
    process.exit(0);
  }

  // The refusal ended the turn: AGY reports an ERROR result and exits non-zero.
  if (scenario === 'permission_denied_stopped') {
    writeJsonLine({ event: 'init', conversation_id: 'conv-perm-c', model });
    writeJsonLine({ event: 'step_update', step: 1, status: 'running' });
    writeJsonLine({
      event: 'result',
      status: 'ERROR',
      conversation_id: 'conv-perm-c',
      model,
      denied_actions: ['run_command'],
      response: 'Stopped when the command was denied.',
    });
    process.exit(1);
  }

  if (scenario === 'permission_soft_denied_empty') {
    writeJsonLine({ event: 'init', conversation_id: 'conv-perm-b', model });
    process.stderr.write('jetski: no output produced — a tool required permission, so it was auto-denied\n');
    writeJsonLine({
      event: 'result',
      status: 'SUCCESS',
      conversation_id: 'conv-perm-b',
      model,
      response: '',
    });
    process.exit(0);
  }

  if (scenario === 'cli_flag_error') {
    process.stderr.write('Usage of agy:\n  --dangerously-skip-permissions\n  --print-timeout\n');
    process.exit(2);
  }

  if (scenario === 'chunked_utf8_stream') {
    const lines = [
      JSON.stringify({ event: 'init', conversation_id: 'conv-utf8-1', model }),
      JSON.stringify({ event: 'step_update', step: 1, detail: 'reading café 🚀 日本語' }),
      JSON.stringify({
        event: 'result',
        status: 'SUCCESS',
        conversation_id: 'conv-utf8-1',
        model,
        response: 'Done: 🚀 日本語 café — ∑',
        structured_output: { ok: true, greeting: 'こんにちは 🚀', count: 42 },
        usage: { input_tokens: 123, output_tokens: 45, total_tokens: 168 },
      }),
    ].join('\n') + '\n';
    const buf = Buffer.from(lines, 'utf8');
    // Slice at odd 3-byte boundaries to split 4-byte emojis and lines mid-sequence.
    for (let offset = 0; offset < buf.length; offset += 3) {
      process.stdout.write(buf.subarray(offset, Math.min(offset + 3, buf.length)));
      if (offset % 30 === 0) await new Promise((r) => setTimeout(r, 2));
    }
    process.exit(0);
  }

  if (scenario === 'agy_error_quota') {
    process.stderr.write('AGY_ERROR: {"code":429,"reason":"RESOURCE_EXHAUSTED","message":"Weekly limit reached"}\n');
    process.exit(1);
  }

  if (scenario === 'agy_error_auth') {
    process.stderr.write('AGY_ERROR: {"code":401,"reason":"UNAUTHENTICATED","message":"Authentication required"}\n');
    process.exit(1);
  }

  if (scenario === 'agy_error_model') {
    process.stderr.write('AGY_ERROR: {"code":404,"reason":"MODEL_NOT_FOUND","message":"Requested model not found. Available models: gemini-3-pro"}\n');
    process.exit(1);
  }

  if (scenario === 'invalid_model_selection') {
    process.stderr.write('error: invalid model selection (--model "nope" --effort ""): model nope is not recognized as a known model or custom model in settings\n');
    process.exit(1);
  }

  if (scenario === 'agy_error_secret') {
    process.stderr.write(`AGY_ERROR: {"code":500,"reason":"INTERNAL","message":"Upstream token ${FAKE_GH_TOKEN} failed"}\n`);
    process.exit(1);
  }

  if (scenario === 'host_sandbox_denied') {
    process.stderr.write('Error: open C:\\Users\\test\\.gemini\\antigravity-cli\\state.db: Access is denied.\n');
    process.exit(1);
  }

  if (scenario === 'empty_response') {
    writeJsonLine({ event: 'init', conversation_id: 'conv-empty-1', model });
    writeJsonLine({ event: 'result', status: 'SUCCESS', conversation_id: 'conv-empty-1', model, response: '' });
    process.exit(0);
  }

  if (scenario === 'print_timeout') {
    writeJsonLine({ event: 'init', conversation_id: 'conv-timeout-123', model });
    writeJsonLine({ event: 'step_update', step: 1 });
    writeJsonLine({
      event: 'result',
      status: 'ERROR',
      conversation_id: 'conv-timeout-123',
      model,
      finished_reason: 'print_timeout',
      response: 'Partial progress before timeout.',
    });
    process.exit(3);
  }

  // Usage steps from FAKE_AGY_STEP_USAGE_JSON, then a hang that only a kill
  // ends; with FAKE_AGY_GRANDCHILD_PID_FILE a grandchild shares the hang.
  if (scenario === 'usage_steps_hang') {
    if (env.FAKE_AGY_GRANDCHILD_PID_FILE) {
      const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore', windowsHide: true });
      fs.writeFileSync(env.FAKE_AGY_GRANDCHILD_PID_FILE, String(grandchild.pid), 'utf8');
    }
    if (env.FAKE_AGY_CHILD_PID_FILE) fs.writeFileSync(env.FAKE_AGY_CHILD_PID_FILE, String(process.pid), 'utf8');
    writeJsonLine({ event: 'init', conversation_id: 'conv-usage-1', model });
    await emitUsageSteps('conv-usage-1', JSON.parse(env.FAKE_AGY_STEP_USAGE_JSON ?? '[]'));
    setTimeout(() => process.exit(0), 60000);
    return;
  }

  if (scenario === 'stall_hang') {
    writeJsonLine({ event: 'init', conversation_id: 'conv-stall-456', model });
    setTimeout(() => process.exit(0), 60000);
    return;
  }

  if (scenario === 'spawn_grandchild_hang') {
    const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    if (env.FAKE_AGY_CHILD_PID_FILE) {
      fs.writeFileSync(env.FAKE_AGY_CHILD_PID_FILE, String(process.pid), 'utf8');
    }
    if (env.FAKE_AGY_GRANDCHILD_PID_FILE) {
      fs.writeFileSync(env.FAKE_AGY_GRANDCHILD_PID_FILE, String(grandchild.pid), 'utf8');
    }
    writeJsonLine({ event: 'init', conversation_id: 'conv-tree-789', model });
    setTimeout(() => process.exit(0), 60000);
    return;
  }

  if (scenario === 'echo_prompt_hash') {
    const sha256 = crypto.createHash('sha256').update(promptContent, 'utf8').digest('hex');
    const byteLength = Buffer.byteLength(promptContent, 'utf8');
    const hasBom = promptContent.startsWith('\uFEFF');
    writeJsonLine({ event: 'init', conversation_id: 'conv-hash-1', model });
    writeJsonLine({
      event: 'result',
      status: 'SUCCESS',
      conversation_id: 'conv-hash-1',
      model,
      response: `sha256=${sha256} bytes=${byteLength}`,
      structured_output: { sha256, byteLength, hasBom },
    });
    process.exit(0);
  }

  if (scenario === 'inspect_env') {
    const checkedKeys = [
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'GOOGLE_GEMINI_BASE_URL',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'GOOGLE_GENAI_USE_VERTEXAI',
      'AGY_ADC_AUTH',
      'GOOGLE_GENAI_USE_ENTERPRISE',
      'ANTIGRAVITY_PROJECT_ID',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'CLAUDE_CODE_OAUTH_TOKEN',
    ];
    const upperKeys = new Set(Object.keys(process.env).map((k) => k.toUpperCase()));
    const presentScrubbed = checkedKeys.filter((k) => upperKeys.has(k));
    writeJsonLine({ event: 'init', conversation_id: 'conv-env-1', model });
    writeJsonLine({
      event: 'result',
      status: 'SUCCESS',
      conversation_id: 'conv-env-1',
      model,
      response: 'env inspected',
      structured_output: {
        presentScrubbed,
        msys2ArgConvExcl: process.env.MSYS2_ARG_CONV_EXCL ?? null,
      },
    });
    process.exit(0);
  }

  if (scenario === 'non_object_and_no_trailing_nl') {
    process.stdout.write('null\n');
    process.stdout.write('42\n');
    process.stdout.write('["unexpected-array"]\n');
    writeJsonLine({ event: 'init', conversation_id: 'conv-nonobj-1', model });
    // Intentionally omit trailing newline on final NDJSON line
    process.stdout.write(JSON.stringify({
      event: 'result',
      status: 'SUCCESS',
      conversation_id: 'conv-nonobj-1',
      model,
      response: 'Parsed final line without trailing newline.',
    }));
    process.exit(0);
  }

  if (scenario === 'structured_only_empty_response') {
    writeJsonLine({ event: 'init', conversation_id: 'conv-struct-1', model });
    writeJsonLine({
      event: 'result',
      status: 'SUCCESS',
      conversation_id: 'conv-struct-1',
      model,
      response: '',
      structured_output: { answer: 42, ok: true },
    });
    process.exit(0);
  }

  if (scenario === 'whitespace_only_response') {
    writeJsonLine({ event: 'init', conversation_id: 'conv-ws-1', model });
    writeJsonLine({
      event: 'result',
      status: 'SUCCESS',
      conversation_id: 'conv-ws-1',
      model,
      response: '   \n\t  ',
    });
    process.exit(0);
  }

  if (scenario === 'success_with_unknown_flag_stderr') {
    writeJsonLine({ event: 'init', conversation_id: 'conv-flag-ok-1', model });
    writeJsonLine({ event: 'step_update', step: 1 });
    process.stderr.write('subtool warning: unknown flag --legacy-opt\n');
    writeJsonLine({
      event: 'result',
      status: 'SUCCESS',
      conversation_id: 'conv-flag-ok-1',
      model,
      response: 'Turn completed cleanly despite tool stderr mentioning unknown flag.',
    });
    process.exit(0);
  }

  if (scenario === 'post_result_hang_salvage') {
    writeJsonLine({ event: 'init', conversation_id: 'conv-salvage-1', model });
    writeJsonLine({ event: 'step_update', step: 1 });
    writeJsonLine({
      event: 'result',
      status: 'SUCCESS',
      conversation_id: 'conv-salvage-1',
      model,
      response: 'Completed before exit hang.',
    });
    process.stderr.write('benign post-result note mentioning permission denied on optional telemetry\n');
    setTimeout(() => process.exit(0), 60000);
    return;
  }

  if (scenario === 'post_result_hang_denied') {
    writeJsonLine({ event: 'init', conversation_id: 'conv-denied-hang-1', model });
    writeJsonLine({ event: 'step_update', step: 1 });
    writeJsonLine({
      event: 'result',
      status: 'SUCCESS',
      conversation_id: 'conv-denied-hang-1',
      model,
      response: 'Partial explanation before the command was denied.',
      denied_actions: ['run_command'],
    });
    setTimeout(() => process.exit(0), 60000);
    return;
  }

  if (scenario === 'posix_host_sandbox_denied') {
    process.stderr.write(`${env.FAKE_AGY_POSIX_SANDBOX_ERR ?? 'Error: open /home/user/.gemini/antigravity-cli/state.db: permission denied'}\n`);
    process.exit(1);
  }

  if (scenario === 'auth_prompt') {
    const authMsg = 'Authentication required: https://accounts.google.com/o/oauth2/auth?fake=1\n';
    if (env.FAKE_AGY_AUTH_STREAM === 'stdout') {
      process.stdout.write(authMsg);
    } else {
      process.stderr.write(authMsg);
    }
    setTimeout(() => process.exit(1), 30000);
    return;
  }

  // A failed tool step and an answer that both quote the sign-in phrase; the
  // result line arrives in two writes.
  if (scenario === 'auth_text_in_events') {
    writeJsonLine({ event: 'init', mode: 'auto', conversation_id: 'conv-auth-text-1', model });
    writeJsonLine({ event: 'step_update', step_index: 1, step_type: 'tool', tool_name: 'run_command', status: 'ERROR', error: 'npm: Authentication required' });
    const line = JSON.stringify({ event: 'result', status: 'SUCCESS', conversation_id: 'conv-auth-text-1', response: 'login.js answers "Authentication required" without a token.' });
    const cut = line.indexOf('without');
    process.stdout.write(line.slice(0, cut));
    setTimeout(() => { process.stdout.write(`${line.slice(cut)}\n`); }, 300);
    setTimeout(() => process.exit(0), 600);
    return;
  }

  if (scenario === 'error_848_salvage') {
    writeJsonLine({ event: 'init', conversation_id: 'conv-848-1', model });
    writeJsonLine({
      event: 'result',
      status: 'ERROR',
      conversation_id: 'conv-848-1',
      model,
      error: 'orphaned subtask cleanup failed',
      structured_output: env.FAKE_AGY_STRUCTURED_JSON
        ? JSON.parse(env.FAKE_AGY_STRUCTURED_JSON)
        : { summary: 'ok', items: ['a'] },
    });
    process.exit(1);
  }

  if (scenario === 'exit_137_oom') {
    process.exit(137);
  }

  if (scenario === 'active_done_subagents') {
    writeJsonLine({ event: 'init', conversation_id: 'conv-sub-1', model });
    writeJsonLine({
      event: 'step_update',
      tool_call_id: 'tc-1',
      tool_name: 'view_file',
      status: 'ACTIVE',
    });
    writeJsonLine({
      event: 'step_update',
      tool_call_id: 'tc-1',
      tool_name: 'view_file',
      status: 'ACTIVE',
    });
    writeJsonLine({
      event: 'step_update',
      tool_call_id: 'tc-1',
      tool_name: 'view_file',
      status: 'DONE',
    });
    writeJsonLine({
      event: 'step_update',
      tool_call_id: 'tc-2',
      tool_name: 'grep_search',
      status: 'ACTIVE',
      subagent_info: {
        subagents: [
          { id: 'sa-1', name: 'researcher', status: 'ACTIVE' },
          { id: 'sa-2', name: 'verifier', status: 'DONE' },
        ],
      },
    });
    writeJsonLine({
      event: 'step_update',
      tool_call_id: 'tc-2',
      tool_name: 'grep_search',
      status: 'DONE',
      subagent_info: {
        subagents: [
          { id: 'sa-1', name: 'researcher', status: 'DONE' },
        ],
      },
    });
    writeJsonLine({
      event: 'result',
      status: 'SUCCESS',
      conversation_id: 'conv-sub-1',
      model,
      response: 'Subagents and tool calls completed.',
    });
    process.exit(0);
  }

  if (scenario === 'model_unavailable_list') {
    process.stderr.write(
      'AGY_ERROR: {"code":404,"reason":"MODEL_NOT_FOUND","message":"model not found. Available models: gemini-4-neon-high, gemini-4-hydrogen-high"}\n'
      + 'Error: model not found. Available models: gemini-4-neon-high, gemini-4-hydrogen-high\n',
    );
    process.exit(3);
  }

  if (scenario === 'secret_leak_output') {
    const awsKey = 'AKIAIOSFODNN7EXAMPLE';
    const ghToken = FAKE_GH_TOKEN;
    const gcpKey = FAKE_GCP_KEY;
    const bearerJwt = 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345';
    const pemKey = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEFAKEPRIVATEKEYDATA0123456789ABCDEF',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');
    const leaked = [
      `AWS: ${awsKey}`,
      `GitHub: ${ghToken}`,
      `GCP: ${gcpKey}`,
      `Auth: ${bearerJwt}`,
      pemKey,
    ].join('\n');
    writeJsonLine({ event: 'init', conversation_id: 'conv-secret-1', model });
    writeJsonLine({
      event: 'result',
      status: 'SUCCESS',
      conversation_id: 'conv-secret-1',
      model,
      response: leaked,
      structured_output: { leaked_gh: ghToken },
    });
    process.exit(0);
  }

  // Default success scenario (supports optional workspace mutations and,
  // with FAKE_AGY_STEP_USAGE_JSON, agent steps that report usage)
  applyMutations();
  const convId = env.FAKE_AGY_CONVERSATION_ID ?? 'conv-ok-1';
  writeJsonLine({ event: 'init', conversation_id: convId, model });
  writeJsonLine({ event: 'step_update', step: 1 });
  const stepUsage = env.FAKE_AGY_STEP_USAGE_JSON ? await emitUsageSteps(convId, JSON.parse(env.FAKE_AGY_STEP_USAGE_JSON)) : null;
  writeJsonLine({
    event: 'result',
    status: 'SUCCESS',
    conversation_id: convId,
    model,
    response: env.FAKE_AGY_RESPONSE ?? 'Task completed successfully.',
    structured_output: env.FAKE_AGY_STRUCTURED_JSON ? JSON.parse(env.FAKE_AGY_STRUCTURED_JSON) : null,
    usage: env.FAKE_AGY_NO_USAGE === '1' ? undefined : env.FAKE_AGY_FINAL_USAGE_JSON ? JSON.parse(env.FAKE_AGY_FINAL_USAGE_JSON) : stepUsage ?? { input_tokens: 10, output_tokens: 5 },
  });
  process.exit(0);
}
