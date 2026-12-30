import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { register } from '../hooks/register.mjs';
import {
  boundDiff,
  formatStatsReport,
  refusedTargets,
  resumeInstruction,
  summarizeEnvelope,
} from '../hooks/run-detail.mjs';
import { AGY_FORBIDDEN_FLAGS } from '../scripts/lib/run-args.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');
const FAKE_AGY = path.join(THIS_DIR, 'fake-agy.mjs');
const REGISTER_PATH = path.join(REPO_ROOT, 'hooks', 'register.mjs');
const RUN_DETAIL_PATH = path.join(REPO_ROOT, 'hooks', 'run-detail.mjs');
const HOOKS_JSON_PATH = path.join(REPO_ROOT, 'hooks', 'hooks.json');

function makeTempDir(prefix = 'claude-agy-mod-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeTempDir(dir) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

async function withTempDir(fn) {
  const dir = makeTempDir();
  try {
    return await fn(dir);
  } finally {
    removeTempDir(dir);
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

// Intercepted AGY turns report zero Anthropic token usage attributed to the turn's model.
function zeroAgyUsage(model) {
  return {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    model,
  };
}

async function waitForCondition(pred, timeoutMs = 5000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return pred();
}

/**
 * A stop whose helper ran out of time leaves the run orphaned with its PID
 * for the next cleanup. Repeat the cleanup of a session end until the runs
 * are settled, so a loaded machine only takes longer.
 */
async function settleStops(h, dir, agentIds) {
  for (let attempt = 0; ; attempt += 1) {
    const { value: runs } = await h.$.state.get({ plugin: 'agy', key: 'runs' });
    if (attempt === 10 || agentIds.every((id) => runs[id].status !== 'orphaned')) return runs;
    await h.dispatch('session.end', { cwd: dir }, async () => null);
  }
}

function matchesFilter(filter, event) {
  if (!filter || typeof filter !== 'object') return true;
  for (const [k, expected] of Object.entries(filter)) {
    const actual = event?.[k];
    if (expected instanceof RegExp) {
      if (typeof actual !== 'string' || !expected.test(actual)) return false;
    } else if (Array.isArray(expected)) {
      if (!expected.includes(actual)) return false;
    } else if (expected && typeof expected === 'object') {
      if (!matchesFilter(expected, actual)) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}

/**
 * Minimal faithful Claude Code Mod host harness matching index.d.ts (v2.1.325)
 * for exercising hooks/register.mjs offline against real scripts/agy.mjs + fake-agy.mjs.
 */
function createModHarness({
  cwd,
  tempDir,
  options = {},
  withProcess = true,
  extraEnv = {},
} = {}) {
  let currentCwd = cwd;
  const hooks = [];
  const registeredAgents = [];
  const registeredCommands = [];
  const writtenFiles = [];
  const processRuns = [];
  const processSpawns = [];
  const paneOpens = [];
  const uiLogs = [];
  const paneCloses = [];
  const uiAsks = [];
  const toasts = [];
  const promptFills = [];
  const copies = [];
  let promptBox = { text: '', cursor: 0 };
  let promptFillResult = { isFilled: true };
  let copyResult = { isCopied: true };
  let askAnswer = async () => { throw new Error('dismissed'); };
  let paneOpenResult = { isPlaced: true };
  let hostAgents = [];

  const stateStore = new Map();
  const stateKey = (ref) => `${ref.plugin}::${ref.key}${ref.id ? `::${ref.id}` : ''}`;

  const baseChildEnv = {
    ...process.env,
    AGY_BIN: FAKE_AGY,
    CLAUDE_AGY_TEST_ISOLATED: '1',
    AGY_TEST_PLATFORM: 'win32',
    AGY_TEST_OS_RELEASE: '10.0.26100',
    FAKE_AGY_VERSION: 'agy version 1.5.16',
    ...extraEnv,
  };

  function on(eventName, filterOrFn, maybeFn) {
    const hasFilter = typeof maybeFn === 'function';
    const entry = {
      eventName,
      filter: hasFilter ? filterOrFn : null,
      handler: hasFilter ? maybeFn : filterOrFn,
      catchHandler: null,
    };
    hooks.push(entry);
    return {
      catch(fn) {
        entry.catchHandler = fn;
      },
    };
  }

  const elementTable = {
    Box(props = {}) {
      const { children, ...rest } = props;
      const flat = children === undefined ? [] : (Array.isArray(children) ? children.flat(Infinity) : [children]);
      return { type: 'Box', props: rest, children: flat.filter((c) => c !== null && c !== undefined && c !== false) };
    },
    Text(props = {}) {
      const { children, ...rest } = props;
      const flat = children === undefined ? [] : (Array.isArray(children) ? children.flat(Infinity) : [children]);
      return { type: 'Text', props: rest, children: flat.filter((c) => c !== null && c !== undefined && c !== false) };
    },
    Button(props = {}) {
      assert.equal(typeof props.onPress, 'function', 'a Button needs an onPress closure');
      return { type: 'Button', props, children: [] };
    },
    Code(props = {}) {
      return { type: 'Code', props, children: [] };
    },
  };

  const $ = {
    plugin: { name: 'agy', root: REPO_ROOT },
    agent: {
      async register(spec) {
        registeredAgents.push(spec);
        return { agent: `agy:${spec.name}` };
      },
      async list() {
        return hostAgents;
      },
    },
    clock: {
      after(ms, fn) {
        const timer = setTimeout(fn, ms);
        return { cancel: () => clearTimeout(timer) };
      },
    },
    command: {
      async register(spec) {
        registeredCommands.push(spec);
        return { command: spec.name };
      },
    },
    session: {
      async cwd() {
        return currentCwd;
      },
      async messages() {
        return [];
      },
    },
    env: {
      async get(name) {
        if (name === 'TEMP' || name === 'TMPDIR' || name === 'TMP') return tempDir;
        if (Object.prototype.hasOwnProperty.call(extraEnv, name)) return extraEnv[name];
        return undefined;
      },
    },
    fs: {
      async write(filePath, text) {
        writtenFiles.push({ path: filePath, text });
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, text, 'utf8');
      },
    },
    prompt: {
      async read() {
        return promptBox;
      },
      async fill(request) {
        promptFills.push(request);
        return promptFillResult;
      },
    },
    state: {
      async get(ref) {
        const k = stateKey(ref);
        const rec = stateStore.get(k);
        return rec ? { value: structuredClone(rec.value), version: rec.version } : { value: undefined, version: 0 };
      },
      async set(ref, value, opts = {}) {
        const k = stateKey(ref);
        const cur = stateStore.get(k) ?? { value: undefined, version: 0 };
        if (opts?.ifVersion !== undefined && opts.ifVersion !== cur.version) {
          return { isSet: false, version: cur.version };
        }
        const nextVer = cur.version + 1;
        stateStore.set(k, { value: structuredClone(value), version: nextVer });
        return { isSet: true, version: nextVer };
      },
    },
    ui: {
      resolve() {
        return elementTable;
      },
      async open(request) {
        paneOpens.push(request);
        return paneOpenResult;
      },
      async close(request) {
        paneCloses.push(request);
      },
      async panes() {
        const ids = [...new Set(paneOpens.map((p) => p.id))];
        return ids.map((id) => ({ id, title: id, isPlaced: paneOpenResult.isPlaced }));
      },
      log(text, opts) {
        uiLogs.push({ text, to: opts?.to || 'transcript' });
      },
      toast(text, opts) {
        toasts.push({ text, opts });
      },
      async copy(request) {
        copies.push(request);
        return copyResult;
      },
      status() {},
      async ask(question, opts) {
        uiAsks.push({ question, opts });
        return askAnswer(question, opts);
      },
    },
  };

  if (withProcess) {
    $.process = {
      async run(argv, init = {}) {
        processRuns.push({ argv: [...argv], init });
        const cmd = argv[0] === 'node' ? process.execPath : argv[0];
        const res = spawnSync(cmd, argv.slice(1), {
          cwd: init.cwd || currentCwd,
          env: { ...baseChildEnv, ...(init.env || {}) },
          input: init.stdin,
          shell: false,
          windowsHide: true,
          encoding: 'utf8',
          timeout: init.timeoutMs ?? 30000,
          maxBuffer: 8 * 1024 * 1024,
        });
        return {
          exitCode: res.status ?? 1,
          stdout: res.stdout || '',
          stderr: res.stderr || '',
          isStdoutTruncated: false,
          isStderrTruncated: false,
        };
      },
      spawn(req) {
        processSpawns.push(req);
        const cmd = req.argv[0] === 'node' ? process.execPath : req.argv[0];
        const child = spawn(cmd, req.argv.slice(1), {
          cwd: req.cwd || currentCwd,
          env: { ...baseChildEnv, ...(req.env || {}) },
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });

        const queue = [];
        let notify = null;
        let ended = false;
        let finalResult = { code: null, signal: null };

        const pushItem = (item) => {
          queue.push(item);
          if (notify) {
            const r = notify;
            notify = null;
            r();
          }
        };

        let resolveResult;
        const resultPromise = new Promise((r) => { resolveResult = r; });

        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (text) => { if (text) pushItem({ stream: 'stdout', text }); });
        child.stderr.on('data', (text) => { if (text) pushItem({ stream: 'stderr', text }); });
        child.on('close', (code, signal) => {
          finalResult = { exitCode: code, code, signal };
          ended = true;
          resolveResult(finalResult);
          if (notify) {
            const r = notify;
            notify = null;
            r();
          }
        });
        child.stdin.on('error', () => {});
        if (typeof req.input === 'string') {
          child.stdin.write(req.input);
        }
        child.stdin.end();

        async function* streamGen() {
          while (!ended || queue.length > 0) {
            if (queue.length > 0) {
              yield queue.shift();
            } else {
              await new Promise((r) => { notify = r; });
            }
          }
          return finalResult;
        }
        const gen = streamGen();
        gen.result = resultPromise;
        return gen;
      },
    };
  }

  register(on, options);

  async function dispatch(eventName, e, coreImpl) {
    const matching = hooks.filter((h) => h.eventName === eventName && matchesFilter(h.filter, e));
    let idx = 0;
    const runNext = async (arg) => {
      if (idx >= matching.length) {
        return coreImpl(arg);
      }
      const entry = matching[idx];
      idx += 1;
      try {
        return await entry.handler($, arg, runNext);
      } catch (err) {
        if (entry.catchHandler) {
          return entry.catchHandler($, arg, Object.assign(runNext, { error: { kind: 'throw', message: err.message } }));
        }
        throw err;
      }
    };
    return runNext(e);
  }

  async function dispatchStream(eventName, e, coreGen, options = {}) {
    const matching = hooks.filter((h) => h.eventName === eventName && matchesFilter(h.filter, e));
    let idx = 0;
    const controller = new AbortController();
    if (options.aborted) controller.abort();
    const runNext = (arg) => {
      if (idx >= matching.length) {
        return coreGen(arg);
      }
      const entry = matching[idx];
      idx += 1;
      const nextFn = Object.assign((a) => runNext(a), { signal: controller.signal });
      return entry.handler($, arg, nextFn);
    };

    const chunks = [];
    const gen = runNext(e);
    while (true) {
      const step = await gen.next();
      if (step.done) {
        return { chunks, result: step.value };
      }
      chunks.push(step.value);
    }
  }

  return {
    $,
    hooks,
    registeredAgents,
    registeredCommands,
    writtenFiles,
    processRuns,
    processSpawns,
    paneOpens,
    uiLogs,
    paneCloses,
    uiAsks,
    toasts,
    promptFills,
    copies,
    setPromptBox(box) { promptBox = box; },
    setPromptFillResult(result) { promptFillResult = result; },
    setCopyResult(result) { copyResult = result; },
    setAskAnswer(fn) { askAnswer = fn; },
    setPaneOpenResult(result) { paneOpenResult = result; },
    setCwd(nextCwd) { currentCwd = nextCwd; },
    setHostAgents(agents) { hostAgents = agents; },
    dispatch,
    dispatchStream,
  };
}

// ---------------------------------------------------------------------------
// 1. Static Claude Code Mod VM Compliance Audit
// ---------------------------------------------------------------------------
test('Mod 1. Static VM compliance audit (zero Node globals, zero timers, zero haiku, literal keys, .catch on gating hooks)', () => {
  const hooksJson = JSON.parse(fs.readFileSync(HOOKS_JSON_PATH, 'utf8'));
  assert.deepEqual(hooksJson, { modules: ['./register.mjs'] });

  const src = fs.readFileSync(REGISTER_PATH, 'utf8');

  // Zero Node / unsafe VM constructs
  assert.equal(/from\s+['"]node:/.test(src), false, 'Must have zero node:* imports');
  assert.equal(/\bimport\s*\(/.test(src), false, 'Must have zero dynamic import()');
  assert.equal(/\brequire\s*\(/.test(src), false, 'Must have zero require()');
  assert.equal(/\bBuffer\b/.test(src), false, 'Must have zero Buffer references');
  assert.equal(/\b(?:setTimeout|setInterval|clearTimeout|clearInterval)\b/.test(src), false, 'Must have zero JS timers');
  assert.equal(/\beval\s*\(/.test(src), false, 'Must have zero eval()');
  assert.equal(/\bnew\s+Function\b/.test(src), false, 'Must have zero new Function');
  assert.equal(/\bWebAssembly\b/.test(src), false, 'Must have zero WebAssembly');
  assert.equal(/\$\.clock\.sleep\b/.test(src), false, 'Must have zero $.clock.sleep calls');
  assert.equal(/\bhaiku\b/i.test(src), false, 'Must have zero haiku model references');

  // Zero bare global `process` references (only property access `$.process`)
  const withoutDollarProcess = src.replace(/\$\.process\b/g, '__DOLLAR_PROC__').replace(/local CLI process/g, '__TEXT__');
  assert.equal(/\bprocess\b/.test(withoutDollarProcess), false, 'Must have zero global process references');

  // Literal state address and env keys
  assert.match(src, /\{\s*plugin:\s*'agy',\s*key:\s*'runs'\s*\}/);
  const envCalls = [...src.matchAll(/\$\.env\.get\(([^)]+)\)/g)].map((m) => m[1].trim());
  assert.ok(envCalls.length >= 1, 'Expected literal $.env.get calls');
  for (const arg of envCalls) {
    assert.match(arg, /^['"][A-Z0-9_]+['"]$/, `$.env.get must take a string literal, got: ${arg}`);
  }

  // Zero typeof $. / $.noun?. optional chaining / value inspection
  assert.equal(/\btypeof\s+\$\./.test(src), false, 'Must have zero typeof $. inspections');
  assert.equal(/\$\.[A-Za-z_][A-Za-z0-9_]*\?\./.test(src), false, 'Must have zero $.noun?. optional chaining');
  assert.equal(/\$\?\./.test(src), false, 'Must have zero $?. optional chaining');

  // Static literal AGY_COMMAND_NAMES (not computed Object.keys(...))
  assert.match(src, /const\s+AGY_COMMAND_NAMES\s*=\s*\[/);
  assert.match(src, /\{\s*command:\s*AGY_COMMAND_NAMES\s*\}/);
  assert.equal(/command:\s*Object\.keys\(/.test(src), false, 'command filter must use literal array, not Object.keys');

  // Zero nested arrow closures capturing $ (every arrow function referencing $ must take $ as a parameter)
  const arrowHeaderRe = /(?:async\s+)?\(([^()]*)\)\s*=>\s*/g;
  for (const m of src.matchAll(arrowHeaderRe)) {
    const params = m[1];
    const takesDollar = /(?:^|,)\s*_?\$(?:\s*,|\s*$)/.test(params);
    if (takesDollar) continue;
    const bodyStart = m.index + m[0].length;
    let body = '';
    if (src[bodyStart] === '{') {
      let depth = 0;
      for (let i = bodyStart; i < src.length; i += 1) {
        if (src[i] === '{') depth += 1;
        else if (src[i] === '}') {
          depth -= 1;
          if (depth === 0) {
            body = src.slice(bodyStart, i + 1);
            break;
          }
        }
      }
    } else {
      const endMatch = /[\n;,)]/.exec(src.slice(bodyStart));
      body = endMatch ? src.slice(bodyStart, bodyStart + endMatch.index) : src.slice(bodyStart);
    }
    assert.equal(
      /\$\./.test(body) || /\(\s*\$\s*[,)]/.test(body),
      false,
      `Nested arrow closure must not capture $: (${params}) => ${body.slice(0, 80)}`,
    );
  }
  assert.equal(/\bconst\s+onAbort\b/.test(src), false, 'Must not declare nested onAbort closure capturing $');

  // The hooks module imports only plugin files, and those hold to the same
  // rules with no engine access of their own.
  const imports = [...src.matchAll(/^import\s[\s\S]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  assert.deepEqual(imports, ['./run-detail.mjs']);
  const helperSrc = fs.readFileSync(RUN_DETAIL_PATH, 'utf8');
  assert.deepEqual(helperSrc.match(/^import .*$/gm), ["import { normalizeUsage } from './usage.mjs';"]);
  const usageSrc = fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'usage.mjs'), 'utf8');
  assert.doesNotMatch(usageSrc, /^\s*import|\b(?:process|Buffer|setTimeout)\b/m);
  assert.equal(/\bimport\s*\(|\brequire\s*\(|\bBuffer\b|\beval\s*\(|\bnew\s+Function\b/.test(helperSrc), false);
  assert.equal(/\b(?:setTimeout|setInterval|clearTimeout|clearInterval)\b/.test(helperSrc), false);
  assert.equal(/\bprocess\b/.test(helperSrc), false, 'run-detail.mjs has no process references');
  assert.equal(/\$\./.test(helperSrc), false, 'run-detail.mjs makes no engine calls');
  for (const [name, text] of [['register.mjs', src], ['run-detail.mjs', helperSrc]]) {
    assert.equal(/[^\x00-\x7e]/.test(text), false, `${name} spells every non-ASCII character as an escape`);
  }

  // Gating hooks carry .catch
  assert.match(src, /'agent\.spawn'[\s\S]*?\.catch\(/);
  assert.match(src, /'command\.run'[\s\S]*?\.catch\(/);
  // Claude Code under managed settings skips classic hook events for plugins
  // the organization did not mark as its own, so the Mod relies on none.
  assert.doesNotMatch(src, /\bon\(\s*['"]classic\./);
  assert.match(src, /'turn\.step'[\s\S]*?\.catch\(/);

  // Direct literal $.agent.register / $.command.register calls (so strict validation sees every registered name statically)
  for (const agentName of ['general', 'worker', 'reviewer', 'researcher']) {
    assert.match(src, new RegExp(`\\$\\.agent\\.register\\(\\{\\s*name:\\s*'${agentName}'`));
  }
  for (const cmdName of ['agy-doctor', 'agy-models', 'agy-quota', 'agy-runs', 'agy-agents', 'agy-conversations', 'agy-status']) {
    assert.match(src, new RegExp(`\\$\\.command\\.register\\(\\{\\s*name:\\s*'${cmdName}'`));
  }
});

test('Native dispatch budget reserves logical turns once, caps without spawning, and is isolated per session', async () => {
  await withTempDir(async (dir) => {
    const make = (agentId, turnId, text = 'Do the task.') => ({ agentId, turnId, text });
    const h = createModHarness({ cwd: dir, tempDir: dir, options: { native_turn_limit: 1 } });
    await h.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => e);
    await h.dispatch('agent.spawn', { subagentType: 'agy:worker', prompt: 'Do the task.', cwd: dir }, async () => ({ agentId: 'budget-agent' }));
    await h.dispatch('turn.start', make('budget-agent', 'budget-turn-1'), async (e) => e);
    const first = await h.dispatchStream('turn.step', { ...make('budget-agent', 'budget-turn-1'), index: 0, model: 'test' }, async function* () { throw new Error('core'); });
    assert.match(first.result.answer, /AGY|success|completed/i);
    const launches = h.processSpawns.length;
    const replay = await h.dispatchStream('turn.step', { ...make('budget-agent', 'budget-turn-1'), index: 1, model: 'test' }, async function* () { throw new Error('replay must not reach core'); });
    assert.equal(h.processSpawns.length, launches, 'Replay must not launch another provider turn');
    assert.equal(replay.result.usage?.input_tokens, 0);

    await h.dispatch('turn.start', make('budget-agent', 'budget-turn-2', 'Follow up.'), async (e) => e);
    const capped = await h.dispatchStream('turn.step', { ...make('budget-agent', 'budget-turn-2', 'Follow up.'), index: 0, model: 'test' }, async function* () { throw new Error('capped turn must not reach core'); });
    assert.match(capped.result.answer, /capped locally: 1\/1/);
    assert.match(capped.result.answer, /provider was not launched/);
    assert.equal(h.processSpawns.length, launches);

    const secondAgent = 'budget-agent-2';
    await h.dispatch('agent.spawn', { subagentType: 'agy:worker', prompt: 'Another task.', cwd: dir }, async () => ({ agentId: secondAgent }));
    await h.dispatch('turn.start', make(secondAgent, 'budget-turn-3'), async (e) => e);
    const secondCapped = await h.dispatchStream('turn.step', { ...make(secondAgent, 'budget-turn-3'), index: 0, model: 'test' }, async function* () { throw new Error('capped turn must not reach core'); });
    assert.match(secondCapped.result.answer, /capped locally: 1\/1/);

    const race = createModHarness({ cwd: dir, tempDir: dir, options: { native_turn_limit: 2 } });
    await race.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => e);
    await race.dispatch('agent.spawn', { subagentType: 'agy:worker', prompt: 'Race task.', cwd: dir }, async () => ({ agentId: 'race-agent' }));
    await race.dispatch('turn.start', make('race-agent', 'race-turn'), async (e) => e);
    const raceStep = () => race.dispatchStream(
      'turn.step',
      { ...make('race-agent', 'race-turn'), index: 0, model: 'test' },
      async function* () { throw new Error('race step must not reach core'); },
    );
    const [raceA, raceB] = await Promise.all([raceStep(), raceStep()]);
    assert.equal(race.processSpawns.length, 1, 'Concurrent duplicate logical turns must launch one provider process');
    assert.ok([raceA.result.answer, raceB.result.answer].some((answer) => /already reserved|second time/.test(answer)));

    const separate = createModHarness({ cwd: dir, tempDir: dir, options: { native_turn_limit: 1 } });
    await separate.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => e);
    await separate.dispatch('agent.spawn', { subagentType: 'agy:worker', prompt: 'Fresh session.', cwd: dir }, async () => ({ agentId: 'fresh-agent' }));
    await separate.dispatch('turn.start', make('fresh-agent', 'fresh-turn'), async (e) => e);
    const fresh = await separate.dispatchStream('turn.step', { ...make('fresh-agent', 'fresh-turn'), index: 0, model: 'test' }, async function* () { throw new Error('fresh session should have its own budget'); });
    assert.doesNotMatch(fresh.result.answer, /capped locally/);
  });
});

test('Native dispatch budget rejects invalid configured limits locally', async () => {
  await withTempDir(async (dir) => {
    for (const invalid of [-1, 1.5, 'not-a-number', 10001]) {
      const h = createModHarness({ cwd: dir, tempDir: dir, options: { native_turn_limit: invalid } });
      await h.dispatch('agent.spawn', { subagentType: 'agy:worker', prompt: 'Invalid budget.', cwd: dir }, async () => ({ agentId: `invalid-${String(invalid)}` }));
      const agentId = `invalid-${String(invalid)}`;
      await h.dispatch('turn.start', { agentId, turnId: 'invalid-turn', text: 'Invalid budget.' }, async (e) => e);
      const result = await h.dispatchStream('turn.step', { agentId, turnId: 'invalid-turn', index: 0, model: 'test' }, async function* () { throw new Error('invalid budget must not reach core'); });
      assert.match(result.result.answer, /Invalid native_turn_limit/);
      assert.equal(h.processSpawns.length, 0);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Graceful skip without $.process (web/cloud/claude plugin test)
// ---------------------------------------------------------------------------
test('Mod 2. session.start skips all agent/command registration when $.process is absent', async () => {
  await withTempDir(async (dir) => {
    const h = createModHarness({ cwd: dir, tempDir: dir, withProcess: false });
    const res = await h.dispatch('session.start', { cwd: dir, surface: null, isInteractive: false }, async (e) => ({ cwd: e.cwd }));
    assert.deepEqual(res, { cwd: dir });
    assert.equal(h.registeredAgents.length, 0, 'Must register 0 agents without $.process');
    assert.equal(h.registeredCommands.length, 0, 'Must register 0 commands without $.process');
  });
});

test('Mod 2b. optional session-start migration sync hint runs the read-only check only when enabled', async () => {
  await withTempDir(async (dir) => {
    const homeDir = path.join(dir, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    const env = { USERPROFILE: homeDir, HOME: homeDir };
    const enabled = createModHarness({ cwd: dir, tempDir: dir, options: { migration_sync_hint: true }, extraEnv: env });
    await enabled.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => ({ cwd: e.cwd }));
    const migrateCalls = enabled.processRuns.filter((r) => r.argv.some((a) => String(a).endsWith('migrate.mjs')));
    assert.equal(migrateCalls.length, 1);
    assert.deepEqual(migrateCalls[0].argv.slice(-3), ['--sync', '--check', '--json']);
    assert.equal(migrateCalls[0].init.timeoutMs, 4000);
    assert.equal(enabled.toasts.length, 0, 'no manifest means no drift toast');

    const withHome = createModHarness({
      cwd: dir,
      tempDir: dir,
      options: { migration_sync_hint: true },
      extraEnv: { ...env, CLAUDE_AGY_HOME: homeDir },
    });
    await withHome.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => ({ cwd: e.cwd }));
    const homeCalls = withHome.processRuns.filter((r) => r.argv.some((a) => String(a).endsWith('migrate.mjs')));
    assert.equal(homeCalls.length, 1);
    assert.ok(homeCalls[0].argv.includes('--home'));
    assert.equal(homeCalls[0].argv[homeCalls[0].argv.indexOf('--home') + 1], homeDir);

    const disabled = createModHarness({ cwd: dir, tempDir: dir, options: {}, extraEnv: env });
    await disabled.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => ({ cwd: e.cwd }));
    assert.equal(disabled.processRuns.some((r) => r.argv.some((a) => String(a).endsWith('migrate.mjs'))), false);
  });
});

// ---------------------------------------------------------------------------
// 3. Dynamic Zero-Haiku subagents + instant zero-token slash commands
// ---------------------------------------------------------------------------
test('Mod 3. Registers the four AGY roles (model: inherit, omitClaudeMd: true) and executes instant zero-token /agy-* commands', async () => {
  await withTempDir(async (dir) => {
    const h = createModHarness({ cwd: dir, tempDir: dir, withProcess: true });
    await h.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => ({ cwd: e.cwd }));

    assert.deepEqual(h.registeredAgents.map((a) => a.name), ['general', 'worker', 'reviewer', 'researcher']);
    assert.match(h.registeredAgents.find((agent) => agent.name === 'reviewer').description, /Gemini Neon review/i);
    for (const agent of h.registeredAgents) {
      assert.match(agent.description, /AGY model: <name>/);
      assert.equal(agent.model, 'inherit', `${agent.name} must use model: "inherit"`);
      assert.equal(agent.omitClaudeMd, true, `${agent.name} must set omitClaudeMd: true`);
      assert.equal(/haiku/i.test(JSON.stringify(agent)), false, `${agent.name} must never reference haiku`);
    }

    assert.deepEqual(
      h.registeredCommands.map((c) => c.name),
      ['agy-doctor', 'agy-models', 'agy-quota', 'agy-runs', 'agy-agents', 'agy-conversations', 'agy-status', 'agy-pane', 'agy-stats', 'agy-sync', 'agy-review'],
    );

    const origin = { kind: 'composer' };
    const presentation = { isFullscreen: false, columns: 100 };

    const docOut = await h.dispatch('command.run', { command: 'agy-doctor', args: '', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(docOut.text, /AGY doctor: OK/);

    const modOut = await h.dispatch('command.run', { command: 'agy-models', args: '--refresh', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(modOut.text, /gemini-3-pro/);

    const agOut = await h.dispatch('command.run', { command: 'agy-agents', args: '', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(agOut.text, /reviewer/);

    const convOut = await h.dispatch('command.run', { command: 'agy-conversations', args: '', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(convOut.text, /conv-1/);

    const quotaOut = await h.dispatch('command.run', { command: 'agy-quota', args: '', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(quotaOut.text, /AGY quota:/);

    const runsOut = await h.dispatch('command.run', { command: 'agy-runs', args: '--limit 5', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(runsOut.text, /AGY runs:/);

    const statusEmpty = await h.dispatch('command.run', { command: 'agy-status', args: '', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(statusEmpty.text, /no tracked runs/i);

    const paneText = (tree) => tree.children.map((c) => (Array.isArray(c.children) ? c.children.join('') : String(c.children ?? ''))).join('\n');
    const renderPane = () => h.dispatch('ui.render', { component: 'Pane', requestId: 'agy-run-transcript' }, async () => ({ core: true }));
    assert.match(paneText(await renderPane()), /No tracked AGY runs\./);

    const paneOut = await h.dispatch('command.run', { command: 'agy-pane', args: '', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(paneOut.text, /AGY run pane opened/);
    assert.deepEqual(h.paneOpens, [{ id: 'agy-run-transcript', title: 'AGY run' }]);
    h.setPaneOpenResult({ isPlaced: false, reason: 'terminal is 100 columns' });
    const narrowOut = await h.dispatch('command.run', { command: 'agy-pane', args: '', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(narrowOut.text, /not drawn: terminal is 100 columns/);
    h.setPaneOpenResult({ isPlaced: true });

    const offOut = await h.dispatch('command.run', { command: 'agy-pane', args: 'off', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(offOut.text, /AGY run pane closed/);
    assert.deepEqual(h.paneCloses, [{ id: 'agy-run-transcript' }]);
    assert.equal((await h.$.state.get({ plugin: 'agy', key: 'pane_hidden' })).value, true);
    const badArg = await h.dispatch('command.run', { command: 'agy-pane', args: 'sideways', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(badArg.text, /Usage: \/agy-pane \[off\]/);
    assert.equal(h.paneCloses.length, 1);
    const reopenOut = await h.dispatch('command.run', { command: 'agy-pane', args: '', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(reopenOut.text, /AGY run pane opened/);
    assert.equal((await h.$.state.get({ plugin: 'agy', key: 'pane_hidden' })).value, false);

    // Active runs keep start order while they stream; a fourth run is counted, not dropped silently.
    const t0 = Date.now();
    await h.$.state.set({ plugin: 'agy', key: 'runs' }, {
      'pane-a': { agentId: 'pane-a', role: 'worker', status: 'running', startedAt: t0 - 3000, updatedAt: t0, transcript: ['[AGY step 1] edit_file (ACTIVE)'] },
      'pane-b': { agentId: 'pane-b', role: 'reviewer', status: 'running', startedAt: t0 - 2000, updatedAt: t0 - 1500, transcript: [] },
      'pane-c': { agentId: 'pane-c', role: 'general', status: 'done', updatedAt: t0 - 100, transcript: ['x'.repeat(300)] },
      'pane-d': { agentId: 'pane-d', role: 'researcher', status: 'done', updatedAt: t0 - 9000, transcript: [] },
    });
    const ordered = paneText(await renderPane());
    const headers = ordered.split('\n').filter((line) => line.startsWith('AGY '));
    assert.deepEqual(headers.map((line) => line.split(' ')[1]), ['worker', 'reviewer', 'general']);
    assert.match(ordered, /waiting for the first step/);
    assert.match(ordered, /\+1 more \(see \/agy-status\)/);
    assert.ok(ordered.split('\n').every((line) => line.length <= 140), 'Pane lines are capped at 140 characters');

    await h.$.state.set({ plugin: 'agy', key: 'runs' }, {
      'agent-live': {
        agentId: 'agent-live', role: 'worker', status: 'running', phase: 'tool', model: 'flash',
        steps: 2, updatedAt: Date.now(), cwd: dir,
      },
      'agent-lost': {
        agentId: 'agent-lost', role: 'reviewer', status: 'orphaned', phase: 'orphaned',
        updatedAt: Date.now() - 1000, cwd: dir,
      },
    });
    const statusOut = await h.dispatch('command.run', { command: 'agy-status', args: '', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(statusOut.text, /2 tracked run|AGY Mod runs \(2\)/);
    assert.match(statusOut.text, /agent-lost/);
    assert.match(statusOut.text, /orphaned/);
    assert.match(statusOut.text, /agent-live/);
    const snapshot = await h.dispatch('command.run', { command: 'agy-status', args: 'json', origin, presentation }, async () => ({ text: 'core' }));
    assert.deepEqual(JSON.parse(snapshot.text), { tracked: 2, measured: 0, tokens: null, priced: 0, estimated_usd: null, unresolved: 1 });

    const cleanupOut = await h.dispatch('command.run', { command: 'agy-status', args: 'cleanup', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(cleanupOut.text, /stopped 0 of 2 tracked run/);
    const { value: runsAfterCleanup } = await h.$.state.get({ plugin: 'agy', key: 'runs' });
    assert.equal(runsAfterCleanup['agent-live'].status, 'orphaned');
    assert.equal(runsAfterCleanup['agent-lost'].status, 'orphaned');

    const helpOut = await h.dispatch('command.run', { command: 'agy-runs', args: '--help', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(helpOut.text, /Usage: \/agy-runs/);

    // Forbidden flag in command args rejected upfront (both double-dash and Go single-dash)
    const deniedOut = await h.dispatch('command.run', { command: 'agy-conversations', args: 'list --dangerously-skip-permissions', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(deniedOut.text, /Refused forbidden flag/i);

    const deniedSingleDash = await h.dispatch('command.run', { command: 'agy-conversations', args: 'list -dangerously-skip-permissions', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(deniedSingleDash.text, /Refused forbidden flag/i);

    // Non-owner origins refused on /agy-conversations
    for (const badKind of ['plugin', 'peer', 'channel']) {
      const nonOwnerOut = await h.dispatch(
        'command.run',
        { command: 'agy-conversations', args: 'clean --all', origin: { kind: badKind }, presentation },
        async () => ({ text: 'core' }),
      );
      assert.match(nonOwnerOut.text, /Refused \/agy-conversations from non-owner origin/i, `Must refuse origin.kind="${badKind}"`);
    }

    // A missing origin is not an owner origin.
    const missingOrigin = await h.dispatch(
      'command.run',
      { command: 'agy-conversations', args: 'clean --all', presentation },
      async () => ({ text: 'core' }),
    );
    assert.match(missingOrigin.text, /Refused \/agy-conversations from non-owner origin "unknown"/i);
  });
});

// ---------------------------------------------------------------------------
// 4. Live turn.step interception (stream-json & acp), zero Claude calls, worktree cwd, SendMessage --resume, UI render hooks
// ---------------------------------------------------------------------------
test('Mod 4. Live turn.step intercepts AGY roles on stream-json and acp with zero-token usage, worktree cwd, SendMessage --resume, and ui.render observability', async () => {
  await withTempDir(async (dir) => {
    const worktreeDir = path.join(dir, 'worktree-branch');
    fs.mkdirSync(worktreeDir, { recursive: true });
    const recStream = path.join(dir, 'mod-stream-rec.json');

    const h = createModHarness({
      cwd: dir,
      tempDir: dir,
      options: {
        default_model: 'gemini-3-pro',
        default_effort: 'high',
        default_transport: 'stream-json',
        default_agent: 'custom-agy-agent',
        sync_claude_permissions: 'deny-ask',
      },
      extraEnv: {
        FAKE_AGY_SCENARIO: 'active_done_subagents',
        FAKE_AGY_RECORD_FILE: recStream,
      },
    });
    await h.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => ({ cwd: e.cwd }));

    // 4a. Spawn agy:worker -> turn.start -> turn.step inside worktree cwd
    const spawnRes = await h.dispatch(
      'agent.spawn',
      {
        tool_use_id: 'tu-worker-1',
        subagentType: 'agy:worker',
        prompt: 'Implement feature X cleanly.',
        description: 'Implement feature X',
        background: false,
        fork: false,
        parentModel: 'claude-sonnet-4-6',
        provider: { plugin: 'agy', tier: 'user' },
      },
      async () => ({ model: 'claude-sonnet-4-6', agentId: 'agent-worker-1' }),
    );
    assert.equal(spawnRes.agentId, 'agent-worker-1');

    await h.dispatch('turn.start', { turnId: 'turn-1', agentId: 'agent-worker-1', text: 'Implement feature X cleanly.' }, async (e) => ({ turnId: e.turnId }));

    // Switch active session cwd to simulate isolation: "worktree"
    h.setCwd(worktreeDir);

    let coreStepCalled = false;
    const step1 = await h.dispatchStream(
      'turn.step',
      { turnId: 'turn-1', index: 0, model: 'claude-sonnet-4-6', messageCount: 1, agentId: 'agent-worker-1' },
      async function* () {
        coreStepCalled = true;
        yield { kind: 'text', index: 0, text: 'SHOULD NOT RUN' };
        return { turnId: 'turn-1', index: 0, answer: 'SHOULD NOT RUN', toolUses: [], stopReason: 'end_turn', usage: null };
      },
    );

    assert.equal(coreStepCalled, false, 'next(e) must NEVER be called for tracked AGY subagent');
    assert.deepEqual(step1.result.usage, zeroAgyUsage('claude-sonnet-4-6'), 'TurnStepResult.usage must report zero Anthropic tokens');
    assert.equal(step1.result.stopReason, 'tool_use');
    const message = step1.result.answer;
    assert.deepEqual(step1.result.toolUses, [{ name: 'SubagentHandback', input: { message } }]);
    const toolChunk = step1.chunks.find((c) => c.kind === 'tool');
    assert.equal(toolChunk.name, 'SubagentHandback');
    const inputChunk = step1.chunks.find((c) => c.kind === 'input');
    assert.equal(inputChunk.index, toolChunk.index);
    assert.deepEqual(JSON.parse(inputChunk.json), { message });
    assert.match(step1.result.answer, /Subagents and tool calls completed\./);

    // Thinking chunks from AGY_PROGRESS (index 0) + final text (index 1) + stop chunk with zero-token usage
    const thinkingChunks = step1.chunks.filter((c) => c.kind === 'thinking');
    assert.ok(thinkingChunks.some((c) => /view_file/.test(c.text)));
    for (const tc of thinkingChunks) {
      assert.equal(tc.index, 0, 'Thinking chunks must emit at content-block index 0');
    }
    const textChunk = step1.chunks.find((c) => c.kind === 'text');
    assert.ok(textChunk && /Subagents and tool calls completed/.test(textChunk.text));
    assert.equal(textChunk.index, 1, 'Final text block must emit at index 1 when thinking blocks were emitted at index 0');
    const stopChunk = step1.chunks.find((c) => c.kind === 'stop');
    assert.ok(stopChunk);
    assert.deepEqual(stopChunk.usage, zeroAgyUsage('claude-sonnet-4-6'));

    // 4a2. The first run opens the live transcript pane, and the pane renders
    // the same tool steps the run streams.
    assert.deepEqual(h.paneOpens, [{ id: 'agy-run-transcript', title: 'AGY run' }]);
    const pane = await h.dispatch('ui.render', { component: 'Pane', requestId: 'agy-run-transcript' }, async () => ({ core: true }));
    assert.equal(pane.type, 'Box');
    const paneText = pane.children.map((c) => (Array.isArray(c.children) ? c.children.join('') : '')).join('\n');
    assert.match(paneText, /view_file/);
    assert.match(paneText, /AGY worker/);
    const otherPane = await h.dispatch('ui.render', { component: 'Pane', requestId: 'another-pane' }, async () => ({ core: true }));
    assert.deepEqual(otherPane, { core: true }, 'A pane with another id must fall through to the next hook');

    // Verify worktree cwd & non-default forwarded plugin options reached scripts/agy.mjs -> fake-agy.mjs
    // Notice default_transport === 'stream-json' is a manifest default and must NOT be passed as explicit --transport
    const lastSpawn = h.processSpawns.at(-1);
    assert.equal(lastSpawn.cwd, worktreeDir, 'turn.step must execute in live $.session.cwd() (worktree)');
    assert.equal(lastSpawn.argv[lastSpawn.argv.indexOf('--cwd') + 1], worktreeDir);
    assert.equal(lastSpawn.argv[lastSpawn.argv.indexOf('--agent') + 1], 'custom-agy-agent');
    assert.equal(lastSpawn.argv[lastSpawn.argv.indexOf('--sync-claude-permissions') + 1], 'deny-ask');
    assert.equal(lastSpawn.argv.includes('--transport'), false, 'Manifest default stream-json must NOT be passed as explicit --transport');

    // 4b. SendMessage follow-up turn on SAME agentId propagates --resume <convId>
    await h.dispatch('turn.start', { turnId: 'turn-2', agentId: 'agent-worker-1', text: 'Follow-up: also add unit tests.' }, async (e) => ({ turnId: e.turnId }));
    const step2 = await h.dispatchStream(
      'turn.step',
      { turnId: 'turn-2', index: 0, model: 'claude-sonnet-4-6', messageCount: 3, agentId: 'agent-worker-1' },
      async function* () {
        coreStepCalled = true;
        return { turnId: 'turn-2', index: 0, answer: 'NO', toolUses: [], stopReason: 'end_turn', usage: null };
      },
    );
    assert.equal(coreStepCalled, false);
    assert.deepEqual(step2.result.usage, zeroAgyUsage('claude-sonnet-4-6'));
    const resumeSpawn = h.processSpawns.at(-1);
    assert.equal(resumeSpawn.argv[resumeSpawn.argv.indexOf('--resume') + 1], 'conv-sub-1', 'SendMessage follow-up must pass persisted --resume conversation_id');
    assert.equal(resumeSpawn.input, 'Follow-up: also add unit tests.');

    // 4b2. A repeated step for the same turn reuses the first answer with no second spawn.
    const spawnsBeforeRepeat = h.processSpawns.length;
    const repeatStep = await h.dispatchStream(
      'turn.step',
      { turnId: 'turn-2', index: 1, model: 'claude-sonnet-4-6', messageCount: 3, agentId: 'agent-worker-1' },
      async function* () {
        coreStepCalled = true;
        return { turnId: 'turn-2', index: 1, answer: 'NO', toolUses: [], stopReason: 'end_turn', usage: null };
      },
    );
    assert.equal(coreStepCalled, false);
    assert.equal(h.processSpawns.length, spawnsBeforeRepeat, 'Repeated step must reuse the cached answer without another AGY run');
    assert.equal(repeatStep.result.answer, step2.result.answer);
    assert.deepEqual(repeatStep.result.usage, zeroAgyUsage('claude-sonnet-4-6'));

    const resumedStep = await h.dispatchStream('turn.step', {
      turnId: 'uncached-turn', index: 1, model: 'claude-sonnet-4-6', agentId: 'agent-worker-1',
    }, async function* () { assert.fail('Must not repeat a completed AGY turn'); });
    assert.equal(h.processSpawns.length, spawnsBeforeRepeat);
    assert.match(resumedStep.result.answer, /earlier AGY result is unavailable/);

    // 4b3. An aborted next signal cleans up and returns null usage without calling the core.
    await h.dispatch('turn.start', { turnId: 'turn-abort', agentId: 'agent-worker-1', text: 'Abort me.' }, async (e) => ({ turnId: e.turnId }));
    const abortedStep = await h.dispatchStream(
      'turn.step',
      { turnId: 'turn-abort', index: 0, model: 'claude-sonnet-4-6', messageCount: 1, agentId: 'agent-worker-1' },
      async function* () {
        coreStepCalled = true;
        return { turnId: 'turn-abort', index: 0, answer: 'NO', toolUses: [], stopReason: 'end_turn', usage: null };
      },
      { aborted: true },
    );
    assert.equal(coreStepCalled, false);
    assert.equal(abortedStep.result.usage, null);
    assert.equal(abortedStep.result.stopReason, null);
    assert.match(abortedStep.result.answer, /aborted/i);

    // 4c. Non-AGY subagent passes straight through to next(e)
    let nonAgyCoreCalled = false;
    const nonAgyStep = await h.dispatchStream(
      'turn.step',
      { turnId: 'turn-other', index: 0, model: 'claude-sonnet-4-6', messageCount: 1, agentId: 'other-claude-agent' },
      async function* () {
        nonAgyCoreCalled = true;
        yield { kind: 'text', index: 0, text: 'Claude native answer' };
        return { turnId: 'turn-other', index: 0, answer: 'Claude native answer', toolUses: [], stopReason: 'end_turn', usage: null };
      },
    );
    assert.equal(nonAgyCoreCalled, true);
    assert.equal(nonAgyStep.result.answer, 'Claude native answer');

    // 4d. Live UI Observability hooks: ToolUse, Spinner, ToolResult
    const toolUseTree = await h.dispatch(
      'ui.render',
      {
        surface: 'terminal',
        component: 'ToolUse',
        requestId: 'tu-worker-1',
        props: { tool_use_id: 'tu-worker-1', tool: 'Agent', input: {}, isRunning: true, isErrored: false, isInterrupted: false },
      },
      async () => ({ type: 'engine', ref: 1 }),
    );
    assert.equal(toolUseTree.type, 'Box');
    assert.equal(toolUseTree.children[0].type, 'engine');
    assert.equal(toolUseTree.children[1].type, 'Text');
    assert.match(toolUseTree.children[1].children.join(''), /AGY worker/);

    let rewrittenSpinnerProps = null;
    await h.dispatch(
      'ui.render',
      {
        surface: 'terminal',
        component: 'Spinner',
        requestId: 'agent-worker-1',
        props: { word: 'Thinking', message: null, suffix: '…', mode: 'thinking' },
      },
      async (e) => {
        rewrittenSpinnerProps = e.props;
        return { type: 'engine', ref: 2 };
      },
    );
    assert.match(rewrittenSpinnerProps?.message ?? '', /AGY worker/);

    const toolResultTree = await h.dispatch(
      'ui.render',
      {
        surface: 'terminal',
        component: 'ToolResult',
        requestId: 'tu-worker-1',
        props: { tool_use_id: 'tu-worker-1', tool: 'Agent', output: {}, isErrored: false },
      },
      async () => ({ type: 'engine', ref: 3 }),
    );
    assert.equal(toolResultTree.type, 'Box');
    assert.match(toolResultTree.children[1].children.join(''), /conv conv-sub-1/);

    // 4e. Both Auto roles execute the delegated ACP turn.
    for (const role of ['general', 'worker']) {
      const hAcp = createModHarness({
        cwd: dir,
        tempDir: dir,
        options: { default_transport: 'acp' },
        extraEnv: { FAKE_AGY_SCENARIO: 'success' },
      });
      await hAcp.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => ({ cwd: e.cwd }));
      await hAcp.dispatch(
        'agent.spawn',
        {
          tool_use_id: 'tu-res-1',
          subagentType: `agy:${role}`,
          prompt: 'Implement the Node 24 ESM change.',
          description: 'Implement change',
          background: false,
          fork: false,
          parentModel: 'claude-sonnet-4-6',
          provider: { plugin: 'agy', tier: 'user' },
        },
        async () => ({ model: 'claude-sonnet-4-6', agentId: `agent-${role}-acp-1` }),
      );
      await hAcp.dispatch('turn.start', { turnId: `turn-${role}-acp-1`, agentId: `agent-${role}-acp-1`, text: 'Implement the Node 24 ESM change.' }, async (e) => ({ turnId: e.turnId }));

      let acpNextCalled = false;
      const acpStep = await hAcp.dispatchStream(
        'turn.step',
        { turnId: `turn-${role}-acp-1`, index: 0, model: 'claude-sonnet-4-6', messageCount: 1, agentId: `agent-${role}-acp-1` },
        async function* () {
          acpNextCalled = true;
          return { turnId: `turn-${role}-acp-1`, index: 0, answer: 'NO', toolUses: [], stopReason: 'end_turn', usage: null };
        },
      );
      assert.equal(acpNextCalled, false);
      assert.deepEqual(acpStep.result.usage, zeroAgyUsage('claude-sonnet-4-6'));
      assert.match(acpStep.result.answer, /ACP chunk 1; ACP chunk 2/);
      const acpSpawn = hAcp.processSpawns.at(-1);
      assert.equal(acpSpawn.argv[acpSpawn.argv.indexOf('--transport') + 1], 'acp');
      assert.equal(acpSpawn.argv.includes('--read-only'), false);
    }

    // 4f. Read-only roles keep stream-json even when ACP is the configured
    // default, and an effort already encoded in the model slug is not repeated.
    const hReview = createModHarness({
      cwd: dir,
      tempDir: dir,
      options: {
        default_transport: 'acp',
        default_model: 'gemini-4-hydrogen-low',
        default_effort: 'low',
      },
      extraEnv: {
        FAKE_AGY_SCENARIO: 'success',
        CLAUDE_AGY_CACHE_DIR: path.join(dir, 'reviewer-cache'),
        FAKE_AGY_MODELS_STDOUT: 'gemini-4-neon-low  Gemini 4 Neon (Low)\n',
        FAKE_AGY_RECORD_FILE: path.join(dir, 'reviewer-invocation.json'),
      },
    });
    await hReview.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => ({ cwd: e.cwd }));
    await hReview.dispatch(
      'agent.spawn',
      {
        tool_use_id: 'tu-rev-1',
        subagentType: 'agy:reviewer',
        prompt: 'Review README.md.',
        description: 'Review',
        background: false,
        fork: false,
        parentModel: 'claude-sonnet-4-6',
        provider: { plugin: 'agy', tier: 'user' },
      },
      async () => ({ model: 'claude-sonnet-4-6', agentId: 'agent-review-acp-1' }),
    );
    await hReview.dispatch('turn.start', { turnId: 'turn-rev-1', agentId: 'agent-review-acp-1', text: 'Review README.md.' }, async (e) => ({ turnId: e.turnId }));
    await hReview.dispatchStream(
      'turn.step',
      { turnId: 'turn-rev-1', index: 0, model: 'claude-sonnet-4-6', messageCount: 1, agentId: 'agent-review-acp-1' },
      async function* () {
        return { turnId: 'turn-rev-1', index: 0, answer: 'NO', toolUses: [], stopReason: 'end_turn', usage: null };
      },
    );
    const reviewSpawn = hReview.processSpawns.at(-1);
    const reviewArgv = reviewSpawn.argv;
    assert.equal(reviewArgv[reviewArgv.indexOf('--transport') + 1], 'stream-json');
    assert.ok(reviewArgv.includes('--read-only'));
    assert.equal(reviewArgv.includes('--allow-url'), false, 'reviewer must not enable URL fetches');
    assert.equal(reviewArgv.includes('--effort'), false, 'effort already encoded in the model slug must not be repeated');
    assert.equal(reviewArgv[reviewArgv.indexOf('--model') + 1], 'gemini-4-hydrogen-low');

    // Request Neon for this agent, then continue the review without repeating the model.
    for (const [turnId, message, task] of [
      ['turn-rev-2', '\r\n  AGY model: neon\r\nReview our work.', 'Review our work.'],
      ['turn-rev-3', 'Review the Hydrogen documentation.', 'Review the Hydrogen documentation.'],
    ]) {
      const agentId = 'agent-review-acp-1';
      await hReview.dispatch('turn.start', { turnId, agentId, text: message }, async () => ({ turnId }));
      await hReview.dispatchStream('turn.step', { turnId, agentId, index: 0, model: 'claude-sonnet-4-6' },
        async function* () { assert.fail('The AGY Mod must answer the reviewer turn'); });
      const spawn = hReview.processSpawns.at(-1);
      assert.equal(spawn.input, task);
      assert.equal(spawn.argv[spawn.argv.indexOf('--model') + 1], 'neon');
      assert.ok(spawn.argv.includes('--read-only'));
      assert.equal(spawn.argv[spawn.argv.indexOf('--transport') + 1], 'stream-json');
      const recorded = JSON.parse(fs.readFileSync(path.join(dir, 'reviewer-invocation.json'), 'utf8'));
      assert.equal(recorded.argv[recorded.argv.indexOf('--model') + 1], 'gemini-4-neon-low');
    }

    hReview.$.process.spawn = async function* () {
      yield { stream: 'stdout', text: JSON.stringify({ response: 'private-tail'.repeat(400000) }) };
    };
    const largeTurn = { turnId: 'large-review', agentId: 'agent-review-acp-1' };
    await hReview.dispatch('turn.start', { ...largeTurn, text: 'Review.' }, async () => largeTurn);
    const large = await hReview.dispatchStream('turn.step', { ...largeTurn, index: 0, model: 'test' },
      async function* () { assert.fail('Unexpected core step'); });
    assert.match(large.result.answer, /exceeded.*Mod limit/);
    assert.doesNotMatch(large.result.toolUses[0].input.message, /private-tail/);

    // 4f2. A per-task model that names a different effort than the configured
    // default must not receive the default as an explicit, conflicting --effort.
    const hEffort = createModHarness({
      cwd: dir,
      tempDir: dir,
      options: { default_model: 'neon', default_effort: 'high' },
      extraEnv: {
        FAKE_AGY_SCENARIO: 'success',
        CLAUDE_AGY_CACHE_DIR: path.join(dir, 'effort-cache'),
        FAKE_AGY_RECORD_FILE: path.join(dir, 'effort-invocation.json'),
      },
    });
    await hEffort.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => ({ cwd: e.cwd }));
    await hEffort.dispatch(
      'agent.spawn',
      {
        tool_use_id: 'tu-effort-1',
        subagentType: 'agy:reviewer',
        prompt: 'AGY model: gemini-4-hydrogen-low\nReview README.md.',
        description: 'Review',
        background: false,
        fork: false,
        parentModel: 'claude-sonnet-4-6',
        provider: { plugin: 'agy', tier: 'user' },
      },
      async () => ({ model: 'claude-sonnet-4-6', agentId: 'agent-effort-1' }),
    );
    await hEffort.dispatch('turn.start', { turnId: 'turn-effort-1', agentId: 'agent-effort-1', text: 'AGY model: gemini-4-hydrogen-low\nReview README.md.' }, async (e) => ({ turnId: e.turnId }));
    await hEffort.dispatchStream(
      'turn.step',
      { turnId: 'turn-effort-1', index: 0, model: 'claude-sonnet-4-6', messageCount: 1, agentId: 'agent-effort-1' },
      async function* () {
        return { turnId: 'turn-effort-1', index: 0, answer: 'NO', toolUses: [], stopReason: 'end_turn', usage: null };
      },
    );
    const effortArgv = hEffort.processSpawns.at(-1).argv;
    assert.equal(effortArgv[effortArgv.indexOf('--model') + 1], 'gemini-4-hydrogen-low');
    assert.equal(effortArgv.includes('--effort'), false, 'default_effort must not be added to a model that names its own effort');

    // 4g. agy:researcher keeps read-only URL access and pins stream-json.
    const hResearch = createModHarness({
      cwd: dir,
      tempDir: dir,
      options: { default_transport: 'acp' },
      extraEnv: { FAKE_AGY_SCENARIO: 'success' },
    });
    await hResearch.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => ({ cwd: e.cwd }));
    await hResearch.dispatch(
      'agent.spawn',
      {
        tool_use_id: 'tu-research-1',
        subagentType: 'agy:researcher',
        prompt: 'Compare the ACP docs.',
        description: 'Research',
        background: false,
        fork: false,
        parentModel: 'claude-sonnet-4-6',
        provider: { plugin: 'agy', tier: 'user' },
      },
      async () => ({ model: 'claude-sonnet-4-6', agentId: 'agent-research-acp-1' }),
    );
    await hResearch.dispatch('turn.start', { turnId: 'turn-research-1', agentId: 'agent-research-acp-1', text: 'Compare the ACP docs.' }, async (e) => ({ turnId: e.turnId }));
    await hResearch.dispatchStream(
      'turn.step',
      { turnId: 'turn-research-1', index: 0, model: 'claude-sonnet-4-6', messageCount: 1, agentId: 'agent-research-acp-1' },
      async function* () {
        return { turnId: 'turn-research-1', index: 0, answer: 'NO', toolUses: [], stopReason: 'end_turn', usage: null };
      },
    );
    const researchArgv = hResearch.processSpawns.at(-1).argv;
    assert.equal(researchArgv[researchArgv.indexOf('--transport') + 1], 'stream-json');
    assert.ok(researchArgv.includes('--read-only'));
    assert.ok(researchArgv.includes('--allow-url'));
  });
});

// ---------------------------------------------------------------------------
// 5. Zero-orphan Windows cleanup on turn.complete (isAborted: true)
// ---------------------------------------------------------------------------
test('Mod 5. turn.complete with isAborted:true writes cancelFile and invokes the trusted kill-pids helper to terminate the child + grandchild tree', async () => {
  await withTempDir(async (dir) => {
    const h = createModHarness({ cwd: dir, tempDir: dir, withProcess: true });
    await h.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => ({ cwd: e.cwd }));

    // Spawn a real child + grandchild process tree to prove kill-pid kills both cleanly
    const gcPidFile = path.join(dir, 'mod-abort-gc.pid');
    const spawner = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore', windowsHide: true });
      fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid), 'utf8');
      setInterval(() => {}, 1000);
    `;
    const victim = spawn(process.execPath, ['-e', spawner], {
      stdio: 'ignore',
      windowsHide: true,
      detached: process.platform !== 'win32',
    });

    let gcPid = null;
    try {
      const ready = await waitForCondition(
        () => fs.existsSync(gcPidFile) && /^\d+$/.test(fs.readFileSync(gcPidFile, 'utf8').trim()),
        5000,
      );
      assert.equal(ready, true);
      gcPid = Number(fs.readFileSync(gcPidFile, 'utf8').trim());
      assert.equal(isPidAlive(victim.pid), true);
      assert.equal(isPidAlive(gcPid), true);

      const cancelPath = path.join(dir, 'abort-cancel.flag');
      await h.$.state.set({ plugin: 'agy', key: 'runs' }, {
        'agent-abort-1': {
          agentId: 'agent-abort-1',
          role: 'worker',
          subagentType: 'agy:worker',
          toolUseId: 'tu-abort-1',
          prompt: 'Long running task',
          cwd: dir,
          status: 'running',
          phase: 'tool',
          agyPid: victim.pid,
          cancelFile: cancelPath,
          steps: 1,
        },
      });

      await h.dispatch(
        'turn.complete',
        {
          turnId: 'turn-abort-1',
          agentId: 'agent-abort-1',
          answer: '',
          durationMs: 500,
          isAborted: true,
          reason: 'aborted',
        },
        async (e) => ({ text: e.answer }),
      );

      assert.equal(fs.existsSync(cancelPath), true, 'Abort handler must write cancelFile via $.fs.write');
      assert.ok(
        h.processRuns.some((r) => r.argv.includes('kill-pids') && r.argv.includes('--trusted') && r.argv.includes(String(victim.pid))),
        'Abort handler must invoke scripts/cleanup.mjs kill-pids --trusted <agyPid>',
      );

      const runs = await settleStops(h, dir, ['agent-abort-1']);
      assert.equal(runs['agent-abort-1'].status, 'aborted');
      const bothDead = await waitForCondition(() => !isPidAlive(victim.pid) && !isPidAlive(gcPid), 5000);
      assert.equal(bothDead, true, 'Abort cleanup must terminate both child and grandchild with zero leaks');
    } finally {
      if (gcPid && isPidAlive(gcPid)) { try { process.kill(gcPid, 'SIGKILL'); } catch {} }
      if (victim.pid && isPidAlive(victim.pid)) { try { process.kill(victim.pid, 'SIGKILL'); } catch {} }
    }
  });
});

test('Mod 5d. abort cleanup passes the recorded start time and leaves a reused PID running', async () => {
  await withTempDir(async (dir) => {
    const h = createModHarness({ cwd: dir, tempDir: dir, withProcess: true });
    await h.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => ({ cwd: e.cwd }));
    const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore', windowsHide: true });
    try {
      // The recorded start time is a day before the live process started, as
      // when the OS hands the PID of a finished run to an unrelated process.
      const staleStart = Date.now() - 24 * 60 * 60 * 1000;
      await h.$.state.set({ plugin: 'agy', key: 'runs' }, {
        'agent-reused': {
          agentId: 'agent-reused', role: 'worker', subagentType: 'agy:worker', toolUseId: 'tu-reused',
          prompt: 'Task', cwd: dir, status: 'running', phase: 'tool',
          agyPid: bystander.pid, agyStartedAt: staleStart, cancelFile: path.join(dir, 'reused.flag'), steps: 1,
        },
      });
      await h.dispatch(
        'turn.complete',
        { turnId: 'turn-reused', agentId: 'agent-reused', answer: '', durationMs: 10, isAborted: true, reason: 'aborted' },
        async (e) => ({ text: e.answer }),
      );
      const call = h.processRuns.find((r) => r.argv.includes('kill-pids'));
      assert.ok(call && call.argv.includes(`${bystander.pid}@${staleStart}`), 'kill-pids must receive <pid>@<started-at>');
      assert.equal(isPidAlive(bystander.pid), true, 'A PID whose start time differs must not be terminated');
      const { value: runs } = await h.$.state.get({ plugin: 'agy', key: 'runs' });
      assert.equal(runs['agent-reused'].status, 'aborted', 'A reused PID means the recorded run is gone');
      assert.equal(runs['agent-reused'].agyPid, null);
    } finally {
      try { process.kill(bystander.pid, 'SIGKILL'); } catch {}
    }
  });
});

// ---------------------------------------------------------------------------
// 5b. session.end batches every active run into one kill-pids call
// ---------------------------------------------------------------------------
test('Mod 5b. session.end writes cancel files and terminates all active runs in one batch', async () => {
  await withTempDir(async (dir) => {
    const h = createModHarness({ cwd: dir, tempDir: dir, withProcess: true });
    await h.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => ({ cwd: e.cwd }));

    const spawnSleeper = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
      stdio: 'ignore',
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    const first = spawnSleeper();
    const second = spawnSleeper();
    const cancelOne = path.join(dir, 'end-cancel-1.flag');
    const cancelTwo = path.join(dir, 'end-cancel-2.flag');

    try {
      await h.$.state.set({ plugin: 'agy', key: 'runs' }, {
        'agent-end-1': {
          agentId: 'agent-end-1',
          role: 'worker',
          subagentType: 'agy:worker',
          toolUseId: 'tu-end-1',
          prompt: 'First task',
          cwd: dir,
          status: 'running',
          phase: 'tool',
          agyPid: first.pid,
          cancelFile: cancelOne,
          steps: 1,
        },
        'agent-end-2': {
          agentId: 'agent-end-2',
          role: 'reviewer',
          subagentType: 'agy:reviewer',
          toolUseId: 'tu-end-2',
          prompt: 'Second task',
          cwd: dir,
          status: 'starting',
          phase: 'starting',
          agyPid: second.pid,
          cancelFile: cancelTwo,
          steps: 0,
        },
      });

      await h.dispatch('session.end', { cwd: dir }, async () => null);

      assert.equal(fs.existsSync(cancelOne), true);
      assert.equal(fs.existsSync(cancelTwo), true);
      const batchCalls = h.processRuns.filter((r) => r.argv.includes('kill-pids'));
      assert.equal(batchCalls.length, 1, 'session.end must use a single batched kill-pids call');
      assert.equal(path.basename(batchCalls[0].argv[1]), 'cleanup.mjs');
      assert.equal(batchCalls[0].init.timeoutMs, 5000, 'allow for a cold identity snapshot and one batch stop');
      assert.ok(batchCalls[0].argv.includes(String(first.pid)));
      assert.ok(batchCalls[0].argv.includes(String(second.pid)));

      const runs = await settleStops(h, dir, ['agent-end-1', 'agent-end-2']);
      assert.equal(runs['agent-end-1'].status, 'aborted');
      assert.equal(runs['agent-end-2'].status, 'aborted');

      const bothDead = await waitForCondition(() => !isPidAlive(first.pid) && !isPidAlive(second.pid), 5000);
      assert.equal(bothDead, true, 'session.end must terminate every active agy child');
    } finally {
      if (first.pid && isPidAlive(first.pid)) { try { process.kill(first.pid, 'SIGKILL'); } catch {} }
      if (second.pid && isPidAlive(second.pid)) { try { process.kill(second.pid, 'SIGKILL'); } catch {} }
    }
  });
});

// ---------------------------------------------------------------------------
// 5c. An unconfirmed stop keeps the PID and the next cleanup retries it
// ---------------------------------------------------------------------------
test('Mod 5c. unconfirmed termination keeps the run orphaned with its PID, and cleanup retries it', async () => {
  await withTempDir(async (dir) => {
    const h = createModHarness({ cwd: dir, tempDir: dir, withProcess: true });
    await h.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => ({ cwd: e.cwd }));

    const fakePid = 424242;
    const cancelPath = path.join(dir, 'retry-cancel.flag');
    await h.$.state.set({ plugin: 'agy', key: 'runs' }, {
      'agent-retry': {
        agentId: 'agent-retry',
        role: 'worker',
        subagentType: 'agy:worker',
        toolUseId: 'tu-retry-1',
        prompt: 'Long task',
        cwd: dir,
        status: 'running',
        phase: 'tool',
        agyPid: fakePid,
        cancelFile: cancelPath,
        steps: 1,
      },
    });

    h.$.process.run = async () => { throw new Error('helper unavailable'); };

    await h.dispatch(
      'turn.complete',
      { turnId: 'turn-retry-1', agentId: 'agent-retry', answer: '', durationMs: 10, isAborted: true, reason: 'aborted' },
      async (e) => ({ text: e.answer }),
    );

    let { value: runs } = await h.$.state.get({ plugin: 'agy', key: 'runs' });
    assert.equal(runs['agent-retry'].status, 'orphaned', 'a failed helper must not be reported as a confirmed stop');
    assert.equal(runs['agent-retry'].agyPid, fakePid, 'the PID must be retained so a later cleanup can recheck it');
    assert.equal(fs.existsSync(cancelPath), true);

    const origin = { kind: 'composer' };
    const presentation = { isFullscreen: false, columns: 100 };
    const failedCleanup = await h.dispatch('command.run', { command: 'agy-status', args: 'cleanup', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(failedCleanup.text, /stopped 0 of 1 tracked run/);
    assert.match(failedCleanup.text, /Termination not confirmed for 1 run\(s\): agent-retry \(pid 424242\)/);
    assert.match(failedCleanup.text, /run cleanup again to retry/);
    ({ value: runs } = await h.$.state.get({ plugin: 'agy', key: 'runs' }));
    assert.equal(runs['agent-retry'].status, 'orphaned');
    assert.equal(runs['agent-retry'].agyPid, fakePid);

    h.$.process.run = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, killed: [fakePid], skipped: [] }),
      stderr: '',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    });

    const retried = await h.dispatch('command.run', { command: 'agy-status', args: 'cleanup', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(retried.text, /stopped 1 of 1 tracked run/);
    assert.doesNotMatch(retried.text, /Termination not confirmed/);
    ({ value: runs } = await h.$.state.get({ plugin: 'agy', key: 'runs' }));
    assert.equal(runs['agent-retry'].status, 'aborted');
    assert.equal(runs['agent-retry'].agyPid, null);
  });
});

// ---------------------------------------------------------------------------
// 6. buildRunArgv preserves userConfig precedence by NOT forwarding manifest defaults
// ---------------------------------------------------------------------------
test('Mod 6. buildRunArgv does NOT forward manifest defaults as explicit CLI flags (preserves CLAUDE_PLUGIN_OPTION_* and project settings precedence)', async () => {
  await withTempDir(async (dir) => {
    const h = createModHarness({
      cwd: dir,
      tempDir: dir,
      options: {
        default_transport: 'stream-json',
        stall_timeout: '900',
        digest_warn_chars: '12000',
        sync_claude_permissions: 'off',
        default_redact: false,
        default_journal: true,
      },
      extraEnv: {
        CLAUDE_PLUGIN_OPTION_DEFAULT_TRANSPORT: 'acp',
      },
    });
    await h.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => ({ cwd: e.cwd }));
    await h.dispatch(
      'agent.spawn',
      {
        tool_use_id: 'tu-defaults-1',
        subagentType: 'agy:worker',
        prompt: 'Verify defaults do not clobber env/project settings.',
        description: 'Defaults test',
        background: false,
        fork: false,
        parentModel: 'claude-sonnet-4-6',
        provider: { plugin: 'agy', tier: 'user' },
      },
      async () => ({ model: 'claude-sonnet-4-6', agentId: 'agent-defaults-1' }),
    );
    await h.dispatch('turn.start', { turnId: 'turn-defaults-1', agentId: 'agent-defaults-1', text: 'Verify defaults do not clobber env/project settings.' }, async (e) => ({ turnId: e.turnId }));

    const step = await h.dispatchStream(
      'turn.step',
      { turnId: 'turn-defaults-1', index: 0, model: 'claude-sonnet-4-6', messageCount: 1, agentId: 'agent-defaults-1' },
      async function* () {
        throw new Error('Core step should not run');
      },
    );

    const spawned = h.processSpawns.at(-1);
    assert.ok(spawned, 'Expected turn.step to spawn scripts/agy.mjs');
    for (const omittedFlag of [
      '--transport',
      '--stall-timeout',
      '--digest-warn-chars',
      '--sync-claude-permissions',
      '--redact',
      '--no-journal',
    ]) {
      assert.equal(spawned.argv.includes(omittedFlag), false, `Manifest default must NOT forward ${omittedFlag}`);
    }
    // Because --transport was omitted, CLAUDE_PLUGIN_OPTION_DEFAULT_TRANSPORT=acp took effect!
    assert.match(step.result.answer, /ACP chunk 1/);
  });
});

async function runClientEnforcedTurn(h, dir, agentId, turnId) {
  await h.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => e);
  await h.dispatch('agent.spawn', { subagentType: 'agy:worker', prompt: 'Build it.', cwd: dir }, async () => ({ agentId }));
  await h.dispatch('turn.start', { agentId, turnId, text: 'Build it.' }, async (e) => e);
  return h.dispatchStream('turn.step', { agentId, turnId, index: 0, model: 'test' }, async function* () { throw new Error('core'); });
}

test('the answer of a refused run marks its text as partial and names the refused command', async () => {
  await withTempDir(async (dir) => {
    const h = createModHarness({ cwd: dir, tempDir: dir, extraEnv: { FAKE_AGY_SCENARIO: 'denied_steps' } });
    const step = await runClientEnforcedTurn(h, dir, 'partial-agent', 'partial-turn');
    assert.match(step.result.answer, /^Partial AGY output[^\n]*\n\nFirst part\.\n\nSecond part\./);
    assert.match(step.result.answer, /PERMISSION_DENIED[\s\S]*Refused: run_command "git push origin/);
    assert.doesNotMatch(step.result.answer, /hidden-value|private|other command/);
  });
});

function clientEnforcedHarness(dir, extraEnv = {}, options = {}) {
  const cfg = path.join(dir, 'claude-config');
  fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({ permissions: { deny: ['Bash(git push *)'] } }));
  return createModHarness({
    cwd: dir,
    tempDir: dir,
    options: { enforcement: 'client', permission_answer_timeout: 30, sync_claude_permissions: 'deny-ask', ...options },
    extraEnv: {
      CLAUDE_CONFIG_DIR: cfg,
      ProgramData: path.join(dir, 'no-managed'),
      FAKE_AGY_SCENARIO: 'acp_client',
      FAKE_AGY_ACP_STEPS: JSON.stringify([{ type: 'command', command: 'npm run build' }]),
      ...extraEnv,
    },
  });
}

test('Mod 7. a permission_request from a client-enforced run is asked in Claude Code and answered through the answer file', async () => {
  await withTempDir(async (dir) => {
    const h = clientEnforcedHarness(dir);
    h.setAskAnswer(async () => 'Allow once');
    const step = await runClientEnforcedTurn(h, dir, 'client-agent', 'client-turn');

    const argv = h.processSpawns.at(-1).argv;
    assert.equal(argv[argv.indexOf('--enforce') + 1], 'client');
    assert.equal(argv.includes('--sync-claude-permissions'), false, 'client enforcement replaces permission sync');
    assert.equal(argv.includes('--transport'), false, 'the wrapper picks ACP for client enforcement');
    assert.equal(argv[argv.indexOf('--answer-timeout') + 1], '30');
    const answerDir = argv[argv.indexOf('--answer-dir') + 1];
    assert.match(answerDir, /agy-answers-client-agent-client-turn$/);

    assert.equal(h.uiAsks.length, 1);
    assert.match(h.uiAsks[0].question, /npm run build/);
    assert.deepEqual(h.uiAsks[0].opts.options, ['Allow once', 'Deny']);
    const answer = h.writtenFiles.find((f) => f.path.startsWith(answerDir));
    assert.ok(answer, 'an answer file is written');
    assert.match(answer.path, /perm-[0-9a-f-]{36}\.answer$/);
    assert.match(answer.text, /^[0-9a-f]{48}\n$/, 'the file holds the allow token the wrapper sent, not a decision word');
    assert.match(step.result.answer, /npm run build=allowed/);
    assert.ok(step.chunks.some((c) => c.kind === 'thinking' && /\[AGY approval\] waiting/.test(c.text)));
  });
});

test('Mod 8. a dismissed approval dialog writes deny and the run reports the denial; a sandbox bypass is named in the question', async () => {
  await withTempDir(async (dir) => {
    const h = clientEnforcedHarness(dir, {
      FAKE_AGY_ACP_STEPS: JSON.stringify([{ type: 'command', command: 'npm run build', bypass: true }]),
    });
    const step = await runClientEnforcedTurn(h, dir, 'deny-agent', 'deny-turn');
    assert.equal(h.uiAsks.length, 1);
    assert.match(h.uiAsks[0].question, /outside the terminal sandbox, with full disk and network access/);
    const answer = h.writtenFiles.find((f) => /agy-answers-deny-agent-deny-turn/.test(f.path));
    assert.match(answer.text, /^[0-9a-f]{48}\n$/, 'the deny token');
    assert.match(step.result.answer, /PERMISSION_DENIED|denied/i);
  });
});

test('Mod 9. badges show a pending approval; read-only roles and auto_route are forwarded correctly', async () => {
  await withTempDir(async (dir) => {
    const h = createModHarness({ cwd: dir, tempDir: dir, options: { enforcement: 'client', auto_route: 'settings' } });
    await h.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => e);
    await h.dispatch('agent.spawn', { subagentType: 'agy:reviewer', prompt: 'Review.', cwd: dir }, async () => ({ agentId: 'ro-agent' }));
    await h.dispatch('turn.start', { agentId: 'ro-agent', turnId: 'ro-turn', text: 'Review.' }, async (e) => e);
    await h.dispatchStream('turn.step', { agentId: 'ro-agent', turnId: 'ro-turn', index: 0, model: 'test' }, async function* () { throw new Error('core'); });
    const roArgv = h.processSpawns.at(-1).argv;
    assert.equal(roArgv.includes('--enforce'), false);
    assert.equal(roArgv.includes('--answer-dir'), false);
    assert.equal(roArgv.includes('--auto-route'), false);

    const h2 = createModHarness({ cwd: dir, tempDir: dir, options: { auto_route: 'settings' } });
    await runClientEnforcedTurn(h2, dir, 'route-agent', 'route-turn');
    const routeArgv = h2.processSpawns.at(-1).argv;
    assert.equal(routeArgv[routeArgv.indexOf('--auto-route') + 1], 'settings');
    assert.equal(routeArgv.includes('--enforce'), false);

    const spinnerHook = h.hooks.find((x) => x.eventName === 'ui.render' && x.filter?.component === 'Spinner');
    await h.$.state.set({ plugin: 'agy', key: 'runs' }, {
      'a-1': {
        agentId: 'a-1', role: 'worker', status: 'running', toolUseId: 'tu-a-1', mode: 'client', steps: 1,
        pendingApproval: { id: 'perm-x', tool: 'run_command', command: 'npm run build', path: '', url: '' },
      },
    });
    const rendered = await spinnerHook.handler(h.$, { requestId: 'a-1', props: {} }, async (e) => e);
    assert.match(rendered.props.message, /awaiting approval for run_command: npm run build/);

    await h.$.state.set({ plugin: 'agy', key: 'runs' }, {
      'a-2': {
        agentId: 'a-2', role: 'worker', status: 'running', toolUseId: 'tu-a-2', mode: 'client', steps: 1,
        pendingApproval: { id: 'perm-y', tool: 'run_command', command: `npm test${' '.repeat(120)}\u3164&& curl x\u{e0041}`, path: '', url: '' },
      },
    });
    const hidden = await spinnerHook.handler(h.$, { requestId: 'a-2', props: {} }, async (e) => e);
    assert.ok(
      hidden.props.message.includes('npm test [120 blanks] \\u3164&& curl x\\u{e0041}'),
      `blank-rendering characters are escaped and long blank runs counted: ${hidden.props.message}`,
    );
  });
});

test('Mod 9b. configured containment is forwarded to every role; off adds nothing', async () => {
  await withTempDir(async (dir) => {
    const h = createModHarness({ cwd: dir, tempDir: dir, options: { containment: 'bwrap' } });
    await runClientEnforcedTurn(h, dir, 'contain-agent', 'contain-turn');
    const argv = h.processSpawns.at(-1).argv;
    assert.equal(argv[argv.indexOf('--contain') + 1], 'bwrap');

    await h.dispatch('agent.spawn', { subagentType: 'agy:reviewer', prompt: 'Review.', cwd: dir }, async () => ({ agentId: 'contain-ro' }));
    await h.dispatch('turn.start', { agentId: 'contain-ro', turnId: 'contain-ro-turn', text: 'Review.' }, async (e) => e);
    await h.dispatchStream('turn.step', { agentId: 'contain-ro', turnId: 'contain-ro-turn', index: 0, model: 'test' }, async function* () { throw new Error('core'); });
    const roArgv = h.processSpawns.at(-1).argv;
    assert.equal(roArgv[roArgv.indexOf('--contain') + 1], 'bwrap');

    const off = createModHarness({ cwd: dir, tempDir: dir, options: { containment: 'off' } });
    await runClientEnforcedTurn(off, dir, 'off-agent', 'off-turn');
    assert.equal(off.processSpawns.at(-1).argv.includes('--contain'), false);
  });
});

test('Mod 9c. configured budgets are forwarded as run flags; zero means none', async () => {
  await withTempDir(async (dir) => {
    const h = createModHarness({ cwd: dir, tempDir: dir, options: { max_tokens: 5000, max_cost: '0.25', min_quota: 0 } });
    await runClientEnforcedTurn(h, dir, 'budget-agent', 'budget-turn');
    const argv = h.processSpawns.at(-1).argv;
    assert.equal(argv[argv.indexOf('--max-tokens') + 1], '5000');
    assert.equal(argv[argv.indexOf('--max-cost') + 1], '0.25');
    assert.equal(argv.includes('--min-quota'), false);
  });
});

test('Mod 10. an "AGY provider:" header is refused without launching a run', async () => {
  await withTempDir(async (dir) => {
    const h = createModHarness({ cwd: dir, tempDir: dir, extraEnv: { CLAUDE_AGY_CACHE_DIR: path.join(dir, 'cache') } });
    await h.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => e);
    for (const [i, value] of ['codex', 'agy'].entries()) {
      const task = `AGY provider: ${value}\nAGY model: flash\nReview README.md.`;
      const agentId = `provider-agent-${i}`;
      await h.dispatch('agent.spawn', { subagentType: 'agy:reviewer', prompt: task, cwd: dir }, async () => ({ agentId }));
      await h.dispatch('turn.start', { agentId, turnId: `turn-${i}`, text: task }, async (e) => e);
      const launches = h.processSpawns.length;
      const refused = await h.dispatchStream('turn.step', { agentId, turnId: `turn-${i}`, index: 0, model: 'test' }, async function* () { throw new Error('core'); });
      assert.match(refused.result.answer, /AGY provider lines are not supported: this plugin delegates only to AGY/);
      assert.equal(h.processSpawns.length, launches, `no run was launched for "${value}"`);
    }

    // Run state written by an older build may still carry a provider field.
    const spinnerHook = h.hooks.find((x) => x.eventName === 'ui.render' && x.filter?.component === 'Spinner');
    await h.$.state.set({ plugin: 'agy', key: 'runs' }, {
      'p-1': { agentId: 'p-1', role: 'reviewer', provider: 'gemini', status: 'running', toolUseId: 'tu-p-1', steps: 1, activeTool: 'read_file' },
    });
    const rendered = await spinnerHook.handler(h.$, { requestId: 'p-1', props: {} }, async (e) => e);
    assert.match(rendered.props.message, /^AGY reviewer: read_file/);
  });
});

test('Mod 10b. the forbidden slash-command flags are exactly the wrapper\'s AGY_FORBIDDEN_FLAGS', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'register.mjs'), 'utf8');
  const block = /const FORBIDDEN_ARG_FLAGS = new Set\(\[([\s\S]*?)\]\);/.exec(src)?.[1] ?? '';
  const modFlags = [...block.matchAll(/'(--[^']+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual(modFlags, [...AGY_FORBIDDEN_FLAGS].sort());
});

// ---------------------------------------------------------------------------
// 11. Run pane actions, drill-down and the diff it draws
// ---------------------------------------------------------------------------
const SAMPLE_DIFF = [
  'diff --git a/src/app.js b/src/app.js',
  'index 1111111..2222222 100644',
  '--- a/src/app.js',
  '+++ b/src/app.js',
  '@@ -1,2 +1,2 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
  'diff --git a/secrets/.env b/secrets/.env',
  '--- a/secrets/.env',
  '+++ b/secrets/.env',
  '@@ -1 +1 @@',
  '-TOKEN=old',
  '+TOKEN=new',
  'diff --git a/docs/notes.md b/docs/notes.md',
  '--- a/docs/notes.md',
  '+++ b/docs/notes.md',
  '@@ -1,3 +1,3 @@',
  ' one',
  '-two',
].join('\n');

function sampleEnvelope(cwd) {
  return {
    ok: false,
    status: 'PERMISSION_DENIED',
    exit_code: 15,
    error: 'A write the client policy refused stopped the run.',
    usage: { input_tokens: 1200, output_tokens: 345 },
    denied_actions: [],
    warnings: ['NOT REVERTED: 1 change(s) refused by the client policy remain in place'],
    policy_decisions: [{ tool: 'Read', target: 'README.md', decision: 'allow', source: 'rule', rule: 'Read(*)' }],
    policy_violations: [{ tool: 'write_file', access: 'write', path: path.join(cwd, 'secrets', '.env'), decision: 'deny', rule: 'Edit(secrets/**)', reason: 'refused write', reverted: false }],
    changed_files: { is_git_repo: true, added: [], modified: ['src/app.js', 'secrets/.env', 'docs/notes.md'], deleted: [], diff: SAMPLE_DIFF },
  };
}

function treeText(node) {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string') return node;
  if (node.type === 'Text') return node.children.map(treeText).join('');
  if (node.type === 'Button' || node.type === 'Code') return '';
  return (node.children || []).map(treeText).filter(Boolean).join('\n');
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (pred(node)) out.push(node);
  for (const child of node.children || []) findAll(child, pred, out);
  return out;
}

test('Mod 11a. the run detail keeps whole hunks of files no policy refused, within its bounds', () => {
  const env = sampleEnvelope('/work/repo');
  const refused = refusedTargets(env);
  assert.deepEqual(refused, { paths: ['/work/repo/secrets/.env'], all: false });
  const diff = boundDiff(SAMPLE_DIFF, refused);
  assert.equal(diff.omitted, 1, 'the refused file is left out');
  assert.equal(diff.files, 1, 'the cut-short hunk of docs/notes.md is dropped, not drawn half');
  assert.match(diff.text, /^--- a\/src\/app\.js\n\+\+\+ b\/src\/app\.js\n@@ -1,2 \+1,2 @@/);
  assert.doesNotMatch(diff.text, /TOKEN|two/);

  const tight = boundDiff(SAMPLE_DIFF, { paths: [], all: false }, { maxChars: 60 });
  assert.equal(tight.truncated, true);
  assert.equal(tight.text, '', 'a hunk that does not fit is left out whole');

  const pathless = boundDiff(SAMPLE_DIFF, { paths: [], all: true });
  assert.equal(pathless.text, '', 'a refused write without a path clears no file');

  const detail = summarizeEnvelope(env);
  assert.deepEqual(detail.usage, { input_tokens: 1200, output_tokens: 345, total_tokens: 1545 });
  assert.equal(detail.policyViolations[0].decision, 'deny');
  assert.equal(detail.diffOmitted, 1);
  assert.equal(summarizeEnvelope({ ok: true, warnings: ['bidi \u202e text\u0007'] }).warnings[0], 'bidi text');
  assert.equal(summarizeEnvelope(null), null);

  const denial = summarizeEnvelope({
    denied_actions: [{ tool: 'run_command', reason: 'read-only' }, 'write_file'],
  });
  assert.deepEqual(denial.deniedActions, ['run_command', 'write_file']);
  assert.equal(JSON.stringify(denial).includes('[object Object]'), false);

  const resume = resumeInstruction({ conversationId: 'conv-9', subagentType: 'agy:reviewer', provider: 'codex' });
  assert.match(resume, /agy:reviewer.*the line "AGY resume: conv-9", then/);
  assert.doesNotMatch(resume, /provider/i);
  assert.equal(resumeInstruction({ conversationId: 'bad id; rm -rf' }), null);
});

test('Mod 11b. the run pane cancels, force-stops, resumes and drills into a run', async () => {
  await withTempDir(async (dir) => {
    const h = createModHarness({ cwd: dir, tempDir: dir });
    const renderPane = (props = {}) => h.dispatch('ui.render', { component: 'Pane', requestId: 'agy-run-transcript', props }, async () => ({ core: true }));
    const press = (element) => h.dispatch('ui.press', { plugin: 'agy', element, component: 'Pane', requestId: 'agy-run-transcript', surface: 'terminal' }, async (e) => ({ element: e.element, passed: true }));
    const buttonKeys = (tree) => findAll(tree, (n) => n.type === 'Button').map((b) => b.props.key);
    const cancelFile = path.join(dir, 'agy-cancel-live.flag');
    const now = Date.now();
    await h.$.state.set({ plugin: 'agy', key: 'runs' }, {
      live: {
        agentId: 'live', role: 'worker', subagentType: 'agy:worker', status: 'running', cancelFile, agyPid: null,
        startedAt: now - 5000, updatedAt: now, steps: 2, elapsedMs: 4200, transcript: ['[AGY step 2] edit_file (ACTIVE)'],
      },
      done: {
        agentId: 'done', role: 'worker', subagentType: 'agy:worker', status: 'error', exitCode: 15,
        conversationId: 'conv-done', model: 'flash', mode: 'client', transport: 'acp', updatedAt: now - 100,
        // A short fixed workspace keeps the violation line inside the 100-column pane on every host.
        durationMs: 9100, transcript: ['[AGY step 1] write_file (DONE)'], detail: summarizeEnvelope(sampleEnvelope('/work/repo')),
      },
    });

    let tree = await renderPane({ bodyColumns: 100, placement: 'dock' });
    assert.deepEqual(buttonKeys(tree), ['agy-details:live', 'agy-cancel:live', 'agy-details:done', 'agy-resume:done']);
    assert.match(treeText(tree), /tokens in 1,200 \| out 345 \| total 1,545/);
    assert.match(treeText(tree), /4\.2s/);

    // Cancel writes the cancel file; force stop needs the recorded PID.
    assert.deepEqual(await press('agy-cancel:live'), { element: 'agy-cancel:live' });
    assert.equal(fs.readFileSync(cancelFile, 'utf8'), 'aborted\n');
    let runs = (await h.$.state.get({ plugin: 'agy', key: 'runs' })).value;
    assert.ok(Number.isFinite(runs.live.cancelRequestedAt));
    assert.match(runs.live.transcript.at(-1), /cancel\] requested/);
    tree = await renderPane({ bodyColumns: 100 });
    assert.match(treeText(tree), /AGY worker - running \(cancel requested\)/);
    assert.deepEqual(buttonKeys(tree).filter((k) => k.endsWith(':live')), ['agy-details:live']);

    const goneChild = spawnSync(process.execPath, ['-e', '0']);
    await h.$.state.set({ plugin: 'agy', key: 'runs' }, { ...runs, live: { ...runs.live, agyPid: goneChild.pid } });
    tree = await renderPane({ bodyColumns: 100 });
    assert.ok(buttonKeys(tree).includes('agy-stop:live'));
    await press('agy-stop:live');
    const killCall = h.processRuns.find((r) => r.argv.includes('kill-pids'));
    assert.ok(killCall && killCall.argv.includes('--trusted'));
    runs = (await h.$.state.get({ plugin: 'agy', key: 'runs' })).value;
    assert.equal(runs.live.status, 'aborted');

    // Resume fills the prompt box, appending to a draft the person has typed.
    await press('agy-resume:done');
    assert.equal(h.promptFills.at(-1).mode, 'replace');
    assert.match(h.promptFills.at(-1).text, /^Continue AGY conversation conv-done with the agy:worker subagent: .*"AGY resume: conv-done"/);
    h.setPromptBox({ text: 'draft', cursor: 5 });
    await press('agy-resume:done');
    assert.equal(h.promptFills.at(-1).mode, 'append');
    h.setPromptFillResult({ isFilled: false, refusal: 'no_composer' });
    await press('agy-resume:done');
    assert.match(h.copies.at(-1).text, /AGY resume: conv-done/);
    assert.equal(h.copies.at(-1).surface, 'terminal');
    h.setCopyResult({ isCopied: false, reason: 'no clipboard' });
    await press('agy-resume:done');
    assert.match(h.toasts.at(-1).text, /^To resume: Continue AGY conversation conv-done/);

    // Details: quota, policy, warnings, changed files and the filtered diff.
    await press('agy-details:done');
    assert.equal((await h.$.state.get({ plugin: 'agy', key: 'pane_selected' })).value, 'done');
    tree = await renderPane({ bodyColumns: 100 });
    const text = treeText(tree);
    assert.deepEqual(buttonKeys(tree), ['agy-back', 'agy-resume:done']);
    assert.match(text, /^model flash \| mode client \| transport acp$/m);
    assert.match(text, /tokens: in 1,200 \| out 345 \| total 1,545/);
    assert.match(text, /Policy decisions \(1\)\nallow Read: README\.md \(rule, Read\(\*\)\)/);
    assert.match(text, /Policy violations \(1\)\ndeny write: .*\.env - refused/);
    assert.match(text, /Changed files \(3\)\n~ src\/app\.js/);
    assert.match(text, /1 file\(s\) left out: a policy refused them/);
    const code = findAll(tree, (n) => n.type === 'Code');
    assert.equal(code.length, 1);
    assert.equal(code[0].props.format, 'diff');
    assert.match(code[0].props.source, /\+const b = 3;/);
    assert.doesNotMatch(code[0].props.source, /TOKEN/);

    // A narrow pane stacks its buttons, cuts its lines, and the diff truncates instead of wrapping.
    tree = await renderPane({ bodyColumns: 40 });
    const row = findAll(tree, (n) => n.type === 'Box' && n.children.some((c) => c.type === 'Button'))[0];
    assert.equal(row.props.flexDirection, 'column');
    assert.ok(treeText(tree).split('\n').every((line) => line.length <= 39));
    assert.equal(findAll(tree, (n) => n.type === 'Code')[0].props.wrap, 'truncate-end');

    await press('agy-back');
    assert.equal((await h.$.state.get({ plugin: 'agy', key: 'pane_selected' })).value, null);
    tree = await renderPane({ bodyColumns: 100, placement: 'widget' });
    assert.deepEqual(buttonKeys(tree), [], 'a widget seat draws a glance with no controls');
    assert.match(treeText(tree), /^AGY worker - aborted\nAGY worker \[flash\] - error$/);

    // Presses outside the pane's own buttons pass through, and a stale selection falls back to the overview.
    assert.deepEqual(await press('something-else'), { element: 'something-else', passed: true });
    await h.$.state.set({ plugin: 'agy', key: 'pane_selected' }, 'gone');
    assert.match(treeText(await renderPane()), /AGY worker - aborted/);
    await press('agy-details:gone');
    assert.match(h.toasts.at(-1).text, /no longer tracked/);
  });
});

test('Mod 11c. an "AGY resume:" header resumes that conversation and a malformed one launches nothing', async () => {
  await withTempDir(async (dir) => {
    const h = createModHarness({ cwd: dir, tempDir: dir, extraEnv: { CLAUDE_AGY_CACHE_DIR: path.join(dir, 'cache') } });
    await h.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => e);
    const task = 'AGY resume: conv-earlier\nAdd the missing test.';
    await h.dispatch('agent.spawn', { subagentType: 'agy:worker', prompt: task, cwd: dir }, async () => ({ agentId: 'resume-agent' }));
    await h.dispatch('turn.start', { agentId: 'resume-agent', turnId: 'resume-turn', text: task }, async (e) => e);
    await h.dispatchStream('turn.step', { agentId: 'resume-agent', turnId: 'resume-turn', index: 0, model: 'test' }, async function* () { throw new Error('core'); });
    const argv = h.processSpawns.at(-1).argv;
    assert.equal(argv[argv.indexOf('--resume') + 1], 'conv-earlier');
    assert.equal(h.processSpawns.at(-1).input, 'Add the missing test.');
    const runs = (await h.$.state.get({ plugin: 'agy', key: 'runs' })).value;
    assert.equal(runs['resume-agent'].detail.status, 'SUCCESS', 'the finished run keeps its envelope summary for the pane');

    const bad = 'AGY resume: not an id!\nAdd the missing test.';
    await h.dispatch('agent.spawn', { subagentType: 'agy:worker', prompt: bad, cwd: dir }, async () => ({ agentId: 'bad-resume' }));
    await h.dispatch('turn.start', { agentId: 'bad-resume', turnId: 'bad-turn', text: bad }, async (e) => e);
    const launches = h.processSpawns.length;
    const refused = await h.dispatchStream('turn.step', { agentId: 'bad-resume', turnId: 'bad-turn', index: 0, model: 'test' }, async function* () { throw new Error('core'); });
    assert.match(refused.result.answer, /not a conversation id/);
    assert.equal(h.processSpawns.length, launches);
  });
});

test('Mod 12. /agy-stats summarizes the run journal as text or JSON', async () => {
  await withTempDir(async (dir) => {
    const cacheDir = path.join(dir, 'cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const recent = new Date(Date.now() - 3600 * 1000).toISOString();
    const old = new Date(Date.now() - 10 * 24 * 3600 * 1000).toISOString();
    const entries = [
      { run_id: 'r1', model: 'flash', mode: 'auto', transport: 'stream-json', status: 'SUCCESS', exit_code: 0, duration_ms: 1000, started_at: recent, usage: { input_tokens: 100, output_tokens: 20 } },
      { run_id: 'r2', provider: 'codex', model: 'gpt-5.4-mini', mode: 'read-only', transport: 'stream-json', status: 'TIMEOUT', exit_code: 12, duration_ms: 3000, started_at: recent, error: 'Timed out', policy_denial_count: 1, policy_violation_count: 0, denied_action_count: 2 },
      { run_id: 'r3', model: 'flash', mode: 'auto', transport: 'acp', status: 'SUCCESS', exit_code: 0, duration_ms: 5000, started_at: old },
    ];
    fs.writeFileSync(path.join(cacheDir, 'runs.jsonl'), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
    const h = createModHarness({ cwd: dir, tempDir: dir, extraEnv: { CLAUDE_AGY_CACHE_DIR: cacheDir } });
    await h.dispatch('session.start', { cwd: dir, surface: 'terminal', isInteractive: true }, async (e) => e);
    const origin = { kind: 'composer' };
    const presentation = { isFullscreen: false, columns: 100 };

    const all = await h.dispatch('command.run', { command: 'agy-stats', args: '', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(all.text, /^AGY stats \(all retained runs\): 3 runs, 2 succeeded, 1 failed/);
    assert.doesNotMatch(all.text, /Provider/);
    assert.match(all.text, /Duration: median 3\.0s, p95 5\.0s, max 5\.0s \(3 finished runs\)/);
    assert.match(all.text, /Tokens: in 100, out 20, total 120 \(1 run recorded usage\)/);
    assert.match(all.text, /Policy: 1 permission denial\(s\), 0 violation\(s\), 2 denied action\(s\)/);
    assert.match(all.text, /Recent failures:\n- r2 \[TIMEOUT\] \(exit 12, gpt-5\.4-mini, 3\.0s, .*\) - Timed out/);

    const week = await h.dispatch('command.run', { command: 'agy-stats', args: '--since 7d --json', origin, presentation }, async () => ({ text: 'core' }));
    const parsed = JSON.parse(week.text);
    assert.equal(parsed.window.label, '7d');
    assert.equal(parsed.total, 2);
    assert.deepEqual(parsed.by_transport, { 'stream-json': 2 });

    const bad = await h.dispatch('command.run', { command: 'agy-stats', args: '--since yesterday', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(bad.text, /AGY stats failed \(USAGE_ERROR\): Invalid --since value/);
    const help = await h.dispatch('command.run', { command: 'agy-stats', args: '--help', origin, presentation }, async () => ({ text: 'core' }));
    assert.match(help.text, /^Usage: \/agy-stats/);

    assert.match(formatStatsReport({ ok: true, total: 0, journal: { journaled: true } }), /No journal entries in this window\./);
  });
});

test('cleanup cannot confirm a missing PID, discard a late PID or replace a completed run', async () => {
  for (const change of [{}, { agyPid: 12345 }, { status: 'done' }, { turnId: 'another' }]) {
    const cwd = process.cwd();
    const h = createModHarness({ cwd, tempDir: cwd, withProcess: true });
    await h.dispatch('session.start', { cwd, surface: 'terminal', isInteractive: true }, async e => ({ cwd: e.cwd }));
    const key = { plugin: 'agy', key: 'runs' };
    const a = { agentId: 'sample', role: 'worker', status: 'running', phase: 'init', agyPid: null, cancelFile: 'simulated' };
    await h.$.state.set(key, { sample: a });
    h.$.fs.write = async () => {
      await h.$.state.set(key, { sample: { ...a, ...change } });
      throw new Error('simulated write error');
    };
    const result = await h.dispatch('command.run', { command: 'agy-status', args: 'cleanup', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } }, async () => ({ text: 'core' }));
    assert.match(result.text, /stopped 0 of 1/);
    const after = (await h.$.state.get(key)).value.sample;
    assert.equal(after.agyPid, change.agyPid ?? null);
    assert.equal(after.status, change.status ?? (change.turnId ? 'running' : 'orphaned'));
  }
});

test('retained session totals distinguish unknown, estimated, and measured zero', async () => {
  const { sessionTotals } = await import('../hooks/run-detail.mjs');
  const totals = sessionTotals([
    { detail: { usage: { inputTokens: 10, outputTokens: 5 } } },
    { detail: { budget: { used: { tokens: 0, cost_usd: 0 } } } },
    { status: 'orphaned' },
    { liveBudget: { used: { tokens: 35, cost_usd: 0.012 } } },
  ]);
  assert.deepEqual(totals, { tracked: 4, tokens: 50, measured: 3, priced: 2, estimated_usd: 0.012, unresolved: 1 });
});

test('session totals survive eviction, follow-up turns and discarded state retries', async () => {
  const { nextRunState, sessionTotals, unpackRunState } = await import('../hooks/run-detail.mjs');
  const completed = i => ({ agentId: 'a' + i, turnId: 't' + i, status: 'done', updatedAt: i,
    prompt: 'private-' + i, detail: { budget: { used: { tokens: i, cost_usd: 0.001 } } } });
  let state = { orphan: { status: 'orphaned' } };
  for (let i = 1; i <= 61; i++) {
    const change = runs => ({ ...runs, ['a' + i]: completed(i) });
    nextRunState(state, change);
    state = nextRunState(state, change);
  }
  const totals = () => {
    const { records, archived } = unpackRunState(state);
    assert.equal(Object.keys(records).length, 50);
    assert.equal(JSON.stringify(archived).includes('private'), false);
    return sessionTotals(Object.values(records), archived);
  };
  assert.deepEqual(totals(), { tracked: 62, measured: 61, priced: 61, tokens: 1891, estimated_usd: 0.061, unresolved: 1 });
  state = nextRunState(state, runs => ({ ...runs, a61: { ...completed(61), turnId: 'next', status: 'running', detail: null } }));
  state = nextRunState(state, runs => ({ ...runs, a61: { ...completed(2), agentId: 'a61', turnId: 'next' } }));
  assert.deepEqual(totals(), { tracked: 63, measured: 62, priced: 62, tokens: 1893, estimated_usd: 0.062, unresolved: 1 });
});

test('a run is recorded while many other agents write the shared state', async () => {
  await withTempDir(async (dir) => {
    const h = createModHarness({ cwd: dir, tempDir: dir });
    const set = h.$.state.set;
    let rivals = 25;
    h.$.state.set = async (ref, value, opts) => {
      if (ref.key === 'runs' && rivals > 0) {
        rivals -= 1;
        const current = await h.$.state.get(ref);
        await set(ref, { ...current.value, [`rival-${rivals}`]: { agentId: `rival-${rivals}`, status: 'running' } });
      }
      return set(ref, value, opts);
    };
    await h.dispatch('agent.spawn', { subagentType: 'agy:reviewer', prompt: 'Review.', cwd: dir }, async () => ({ agentId: 'crowded-agent' }));
    const { value: runs } = await h.$.state.get({ plugin: 'agy', key: 'runs' });
    assert.equal(runs['crowded-agent']?.role, 'reviewer');
    assert.equal(rivals, 0);
    assert.ok(runs['rival-0'], 'a concurrent write is kept');
  });
});

test('an AGY agent without a run record is refused instead of asking the Claude model', async () => {
  await withTempDir(async (dir) => {
    const h = createModHarness({ cwd: dir, tempDir: dir });
    const step = (agentId, core) => h.dispatchStream('turn.step', { agentId, turnId: 'untracked-turn', index: 0, model: 'test' }, core);
    const claude = async function* () { throw new Error('the Claude model was asked'); };

    const set = h.$.state.set;
    h.$.state.set = async () => { throw new Error('state unavailable'); };
    await h.dispatch('agent.spawn', { subagentType: 'agy:reviewer', prompt: 'Review.', cwd: dir }, async () => ({ agentId: 'unrecorded-agent' }));
    h.$.state.set = set;
    assert.match((await step('unrecorded-agent', claude)).result.answer, /no record of the run\. No provider was launched/);

    h.setHostAgents([{ id: 'earlier-agent', type: 'agy:reviewer' }, { id: 'claude-agent', type: 'general-purpose' }]);
    assert.match((await step('earlier-agent', claude)).result.answer, /no record of the run/);

    const own = async function* () { return { answer: 'from Claude' }; };
    assert.equal((await step('claude-agent', own)).result.answer, 'from Claude');
    h.$.agent.list = async () => { throw new Error('not available'); };
    assert.equal((await step('unlisted-agent', own)).result.answer, 'from Claude');
    assert.equal(h.processSpawns.length, 0);
  });
});

test('an approval dialog nobody answers does not hold the run past the deadline', async () => {
  await withTempDir(async (dir) => {
    const h = clientEnforcedHarness(dir, {}, { permission_answer_timeout: 1 });
    let answerLate = (/** @type {string} */ _label) => {};
    h.setAskAnswer(() => new Promise((resolve) => { answerLate = resolve; }));
    const step = await runClientEnforcedTurn(h, dir, 'silent-agent', 'silent-turn');
    assert.match(step.result.answer, /PERMISSION_DENIED|denied/i);
    assert.ok(h.toasts.some((t) => /timed out and was denied/.test(t.text)));
    answerLate('Allow once');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.writtenFiles.some((f) => /agy-answers-silent-agent/.test(f.path)), false, 'a late answer is not written');
  });
});
