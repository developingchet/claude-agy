import assert from 'node:assert/strict';
import test from 'node:test';

import { compileForAgy, evaluate, parseCommandLine, renderCommandLine } from '../scripts/lib/policy/index.mjs';
import { createRandom } from './helpers/policy-random.mjs';

const CTX = { cwd: '/home/u/proj', home: '/home/u', settingsDir: '/home/u/proj', platform: /** @type {const} */ ('posix') };
const ALLOW_RULES = [
  'Bash(npm test:*)', 'Bash(git status)', 'Bash(ls *)', 'Bash(timeout 60 npm test:*)', 'Bash(python -m pytest:*)', 'Bash(echo *)',
];

/** Command shapes and whether ALLOW_RULES allow them with any plain arguments. */
const TEMPLATES = [
  { text: 'npm test', safe: true, args: true },
  { text: 'git status', safe: true, args: false },
  { text: 'ls', safe: true, args: true },
  { text: 'echo', safe: true, args: true },
  { text: 'timeout 60 npm test', safe: true, args: true },
  { text: 'timeout 5 npm test', safe: true, args: true },
  { text: 'nice npm test', safe: true, args: true },
  { text: 'python -m pytest', safe: true, args: true },
  { text: 'NODE_ENV=test npm test', safe: true, args: true },
  { text: 'rm -rf', safe: false, args: true },
  { text: 'git push', safe: false, args: true },
  { text: 'git status -s', safe: false, args: false },
  { text: 'sudo npm test', safe: false, args: true },
  { text: 'bash -c', safe: false, args: true },
  { text: 'sh', safe: false, args: true },
  { text: 'node -e', safe: false, args: true },
  { text: 'python -c', safe: false, args: true },
  { text: 'timeout 60 bash -c', safe: false, args: true },
  { text: 'xargs sh -c', safe: false, args: true },
  { text: 'env LD_PRELOAD=x npm test', safe: false, args: true },
  { text: 'LD_PRELOAD=x npm test', safe: false, args: true },
  { text: 'npx jest', safe: false, args: true },
  { text: 'exec bash', safe: false, args: true },
  { text: "'b'ash -c", safe: false, args: true },
  { text: '$CMD', safe: false, args: true },
];
const PLAIN_ARGS = ['x', '--watch', '-q', 'a.txt', 'src/', '--grep=a', "'a b'", '"c d"', "'$(id)'", '$HOME', '*.js', "'it'\\''s'"];
const LIVE_SUBSTITUTIONS = ['$(id)', '`id`', '"$(id)"', '<(id)', '$((1+$(id)))', '${X:-$(id)}', '"`id`"'];
const SEPARATORS = ['; ', ' && ', ' || ', ' | ', ' & ', '\n', ';', '&&'];

/**
 * @param {import('./helpers/policy-random.mjs').Random} rnd
 * @returns {{line: string, allSafe: boolean, live: boolean}}
 */
function randomLine(rnd) {
  const count = 1 + rnd.int(3);
  const parts = [];
  let allSafe = true;
  let live = false;
  for (let k = 0; k < count; k += 1) {
    const t = rnd.pick(TEMPLATES);
    let seg = t.text;
    let safe = t.safe;
    if (t.args) {
      for (let a = rnd.int(3); a > 0; a -= 1) {
        if (rnd.chance(0.12)) {
          seg += ` ${rnd.pick(LIVE_SUBSTITUTIONS)}`;
          safe = false;
          live = true;
        } else {
          seg += ` ${rnd.pick(PLAIN_ARGS)}`;
        }
      }
    }
    if (rnd.chance(0.1)) seg += ' 2>&1';
    if (rnd.chance(0.08)) {
      seg += ' > out.txt';
      safe = false;
    }
    allSafe &&= safe;
    parts.push(seg);
    if (k < count - 1) parts.push(rnd.pick(SEPARATORS));
  }
  return { line: parts.join(''), allSafe, live };
}

test('fuzz: chained or substituted lines are allowed only when every part is', () => {
  const rnd = createRandom(0x5eed01);
  let allowed = 0;
  for (let n = 0; n < 4000; n += 1) {
    const { line, allSafe, live } = randomLine(rnd);
    const r = evaluate(line, { allow: ALLOW_RULES }, CTX);
    if (r.decision === 'allow') {
      allowed += 1;
      assert.ok(allSafe, `allowed a line with an unallowed part: ${JSON.stringify(line)}`);
      assert.ok(!live, `allowed a line with a live substitution: ${JSON.stringify(line)}`);
    } else if (allSafe) {
      assert.fail(`did not allow a line made only of allowed parts: ${JSON.stringify(line)}: ${r.reasons}`);
    }
  }
  assert.ok(allowed > 300, `only ${allowed} lines were allowed`);
});

const RULE_PROGRAMS = ['npm', 'git', 'ls', 'node', 'python', 'bash', 'sh', 'sudo', 'env', 'timeout', 'xargs', 'exec', 'find',
  'tar', 'npx', 'pwsh', 'cmd', 'perl', 'busybox', 'nice', 'docker', 'make', 'cargo', 'deno', 'bun', 'uv', 'echo', 'nohup'];
const RULE_ARGS = ['test', 'status', 'run', '-c', '-e', '-m', 'pytest', '60', '5', 'bash', 'sh', 'x.js', '--version', 'build',
  'FOO=1', '-u', 'root', '-exec', '.', 'log', 'node', 'python', '/c', '-Command', 'x', 'main'];

/**
 * @param {import('./helpers/policy-random.mjs').Random} rnd
 * @returns {string}
 */
function randomRule(rnd) {
  const tokens = [rnd.pick(RULE_PROGRAMS)];
  for (let k = rnd.int(4); k > 0; k -= 1) tokens.push(rnd.chance(0.3) ? rnd.pick(RULE_PROGRAMS) : rnd.pick(RULE_ARGS));
  const style = rnd.int(7);
  if (style === 1) return `Bash(${tokens.join(' ')}:*)`;
  if (style === 2) return `Bash(${tokens.join(' ')} *)`;
  if (style === 3) return `Bash(${tokens.join(' ')}*)`;
  if (style === 4) {
    tokens.splice(1 + rnd.int(tokens.length), 0, '*');
    return `Bash(${tokens.join(' ')})`;
  }
  if (style === 5) return `Bash(*${tokens.join(' ')} *)`;
  if (style === 6) {
    const i = rnd.int(tokens.length);
    tokens[i] = `${tokens[i].slice(0, 1)}?${tokens[i].slice(2)}`;
    return `Bash(${tokens.join(' ')} *)`;
  }
  return `Bash(${tokens.join(' ')})`;
}

const LAUNCHERS = ['', 'sudo ', 'sudo -n ', 'env ', 'env -i ', 'env A=1 ', 'exec ', 'nohup ', 'timeout 5 ', 'timeout 60 ', 'nice ',
  'nice -n 1 ', 'xargs ', 'xargs -0 ', 'command ', 'time ', 'stdbuf -oL ', 'busybox ', 'npx ', 'npx -y ', 'uvx ', 'bunx ',
  'setsid ', 'doas ', 'ionice -c2 ', 'chroot / ', 'flock f ', 'watch ', 'nohup nice ', 'sudo env ', 'timeout 60 sudo '];
const INTERPRETERS = ['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'cmd', 'python', 'python3', 'node',
  'perl', 'ruby', 'php', 'lua', 'deno', 'bun', 'osascript', 'awk'];
const INLINE = ['-c id', '-e id', '-c "id"', "-c 'id'", '/c dir', '-Command id', '-EncodedCommand AAAA', 'eval id', '-r id', '', '-'];
const PATH_PREFIX = ['', '/bin/', '/usr/bin/', 'C:\\Windows\\System32\\'];

/**
 * @param {import('./helpers/policy-random.mjs').Random} rnd
 * @returns {string}
 */
function randomCanary(rnd) {
  let program = `${rnd.pick(PATH_PREFIX)}${rnd.pick(INTERPRETERS)}`;
  const q = rnd.int(4);
  if (q === 1) program = `'${program}'`;
  else if (q === 2) program = `"${program}"`;
  else if (q === 3) program = program.toUpperCase();
  const inline = rnd.pick(INLINE);
  return `${rnd.pick(LAUNCHERS)}${program}${inline ? ` ${inline}` : ''}`;
}

test('fuzz: compiled AGY allow regexes never match interpreter forms', () => {
  const rnd = createRandom(0x5eed02);
  const canaries = Array.from({ length: 2500 }, () => randomCanary(rnd));
  const probes = ['; id', ' && id', ' | sh', ' $(id)', ' `id`', '\nid', ' & id', ' (calc)', ' %X%', ' > /etc/passwd'];
  let compiled = 0;
  for (let n = 0; n < 2000; n += 1) {
    const rule = randomRule(rnd);
    const r = compileForAgy(rule, { ...CTX, list: 'allow' });
    if (!r.ok) continue;
    compiled += 1;
    const body = r.agyRule.slice('command(regex:'.length, -1);
    const re = new RegExp(body);
    for (const canary of canaries) {
      assert.equal(re.test(canary), false, `${rule} -> ${body} matches ${JSON.stringify(canary)}`);
    }
    const sample = rule.slice(5, -1).replace(/:\*$/, ' x').replace(/\*/g, 'x');
    assert.ok(re.test(sample), `${rule} -> ${body} does not match its own sample ${JSON.stringify(sample)}`);
    for (const p of probes) assert.equal(re.test(`${sample}${p}`), false, `${rule} matches ${JSON.stringify(sample + p)}`);
  }
  assert.ok(compiled > 100, `only ${compiled} rules compiled`);
});

/**
 * @param {import('../scripts/lib/policy/words.mjs').ParsedLine} p
 */
function shape(p) {
  return {
    commands: p.commands.filter((c) => c.depth === 0).map((c) => ({
      argv: c.argv,
      op: c.op,
      assignments: c.assignments.map((a) => [a.name, a.value]),
      redirections: c.redirections.map((r) => [r.op, r.kind, r.target?.value ?? null]),
    })),
    chaining: p.hasChaining,
    substitution: p.hasSubstitution,
    redirection: p.hasRedirection,
  };
}

const GRAMMARS = {
  posix: {
    words: ['npm', 'git', 'ls', 'x', '-q', '--a=b', "'a b'", '"c d"', "'it'\\''s'", '$HOME', '"$X y"', '$(id)', '`id`',
      'a\\ b', "$'t\\tab'", '~/x', '*.js', '{a,b}', '""', "''"],
    first: ['npm', 'git', 'ls', 'echo', "'my prog'", 'FOO=1 npm', 'A="b c" ls'],
    seps: ['; ', ' && ', ' || ', ' | ', ' & ', '\n', ' |& '],
    redirs: [' > out.txt', ' 2>&1', ' < in.txt', ' >> log', ' &> all.log', ' 2>/dev/null'],
  },
  powershell: {
    words: ['x', '-Force', "'a b'", '"c d"', "'it''s'", '$env:X', '"$x"', '(calc)', '{ y }', '@(1)', 'a,b', '"a""b"'],
    first: ['Get-Item', 'gci', 'npm', 'git', 'Write-Output', "& 'C:\\a b\\x.exe'"],
    seps: ['; ', ' | ', ' && ', ' || ', '\n'],
    redirs: [' > out.txt', ' 2>&1', ' *> all.txt'],
  },
  cmd: {
    words: ['x', '-y', '"a b"', '^&', '%X%', '!Y!', 'a=b', '"C:\\x y"'],
    first: ['npm', 'git', 'dir', 'echo', '"C:\\a b\\x.exe"', '@echo'],
    seps: [' & ', ' && ', ' || ', ' | ', '\n'],
    redirs: [' > out.txt', ' 2>&1', ' >> log'],
  },
};

test('fuzz: tokenizer output is stable across render and re-parse', () => {
  const rnd = createRandom(0x5eed03);
  let checked = 0;
  for (const [shell, g] of /** @type {Array<[import('../scripts/lib/policy/words.mjs').ShellKind, typeof GRAMMARS.posix]>} */ (Object.entries(GRAMMARS))) {
    for (let n = 0; n < 2000; n += 1) {
      const count = 1 + rnd.int(3);
      let line = '';
      for (let k = 0; k < count; k += 1) {
        line += rnd.pick(g.first);
        for (let a = rnd.int(4); a > 0; a -= 1) line += ` ${rnd.pick(g.words)}`;
        if (rnd.chance(0.2)) line += rnd.pick(g.redirs);
        if (k < count - 1) line += rnd.pick(g.seps);
      }
      const first = parseCommandLine(line, shell);
      const text = renderCommandLine(first);
      if (text === null) continue;
      const second = parseCommandLine(text, shell);
      assert.deepEqual(shape(second), shape(first), `${shell}: ${JSON.stringify(line)} -> ${JSON.stringify(text)}`);
      assert.equal(renderCommandLine(second), text, `${shell}: render is not a fixed point for ${JSON.stringify(line)}`);
      checked += 1;
    }
  }
  assert.ok(checked > 3000, `only ${checked} lines were round-tripped`);
});

test('fuzz: arbitrary input never throws and unparseable input is never allowed', () => {
  const rnd = createRandom(0x5eed04);
  const alphabet = [...'abcnpmtes -;&|<>()$`\'"\\{}[]*?~#%^!@=,\n\t/:.0123456789', '\r', '\u0000', '$(', '<<', '--%', '@\'\n'];
  const rules = { allow: [...ALLOW_RULES, 'PowerShell(Get-Item *)'], deny: ['Bash(rm *)'] };
  for (let n = 0; n < 3000; n += 1) {
    let line = '';
    for (let k = 1 + rnd.int(30); k > 0; k -= 1) line += rnd.pick(alphabet);
    for (const shell of /** @type {const} */ (['posix', 'powershell', 'cmd'])) {
      const p = parseCommandLine(line, shell);
      const r = evaluate(line, rules, { ...CTX, shell });
      assert.ok(['allow', 'ask', 'deny'].includes(r.decision));
      if (r.decision === 'allow') {
        assert.ok(!p.unparseable && !p.hasSubstitution, `${shell}: allowed ${JSON.stringify(line)}`);
      }
    }
  }
});
