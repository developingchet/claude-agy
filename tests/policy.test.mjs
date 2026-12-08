import assert from 'node:assert/strict';
import test from 'node:test';

import {
  compileForAgy,
  evaluate,
  parseClaudeRule,
  parseCommandLine,
  renderCommandLine,
  resolveRequestPath,
  unwrapCommand,
} from '../scripts/lib/policy/index.mjs';
import { agyPathTarget, globMatchesPath, resolveRulePath, toPosixForm } from '../scripts/lib/policy/paths.mjs';

const POSIX = { cwd: '/home/u/proj', home: '/home/u', settingsDir: '/home/u/proj', platform: /** @type {const} */ ('posix') };
const WIN = { cwd: 'C:\\Users\\u\\proj', home: 'C:\\Users\\u', settingsDir: 'C:\\Users\\u\\proj', platform: /** @type {const} */ ('win32') };

/**
 * @param {import('../scripts/lib/policy/words.mjs').ParsedLine} parsed
 * @returns {string[][]}
 */
const argvs = (parsed) => parsed.commands.map((c) => c.argv);

test('POSIX tokenizer splits commands and flags constructs', () => {
  const cases = [
    { line: 'npm test && rm -rf /', argv: [['npm', 'test'], ['rm', '-rf', '/']], chain: true, sub: false, redir: false },
    { line: "git commit -m 'a b' \"c d\"", argv: [['git', 'commit', '-m', 'a b', 'c d']], chain: false, sub: false, redir: false },
    { line: 'echo $(id) `whoami`', argv: [['id'], ['whoami'], ['echo', '$(id)', '`whoami`']], chain: false, sub: true, redir: false },
    { line: 'diff <(ls a) <(ls b)', argv: [['ls', 'a'], ['ls', 'b'], ['diff', '<(ls a)', '<(ls b)']], chain: false, sub: true, redir: false },
    { line: 'make 2>&1 | tee log', argv: [['make'], ['tee', 'log']], chain: true, sub: false, redir: true },
    { line: 'a; b\nc & d || e', argv: [['a'], ['b'], ['c'], ['d'], ['e']], chain: true, sub: false, redir: false },
    { line: 'FOO=1 BAR="x y" npm test', argv: [['npm', 'test']], chain: false, sub: false, redir: false },
    { line: 'echo $((1 + $(id)))', argv: [['id'], ['echo', '$((1 + $(id)))']], chain: false, sub: true, redir: false },
    { line: 'echo ${X:-$(id)}', argv: [['id'], ['echo', '${X:-$(id)}']], chain: false, sub: true, redir: false },
    { line: "echo $'a\\tb'", argv: [['echo', 'a\tb']], chain: false, sub: false, redir: false },
    { line: 'echo a\\;b', argv: [['echo', 'a;b']], chain: false, sub: false, redir: false },
  ];
  for (const c of cases) {
    const p = parseCommandLine(c.line, 'posix');
    assert.equal(p.unparseable, false, `${c.line}: ${p.reasons}`);
    assert.deepEqual(argvs(p), c.argv, c.line);
    assert.equal(p.hasChaining, c.chain, `${c.line} chaining`);
    assert.equal(p.hasSubstitution, c.sub, `${c.line} substitution`);
    assert.equal(p.hasRedirection, c.redir, `${c.line} redirection`);
  }
  const assigned = parseCommandLine('FOO=1 BAR="x y" npm test', 'posix').commands[0].assignments;
  assert.deepEqual(assigned.map((a) => [a.name, a.value]), [['FOO', '1'], ['BAR', 'x y']]);
});

test('POSIX tokenizer fails closed on syntax it does not model', () => {
  for (const line of [
    'npm test &&', 'for x in a; do rm $x; done', 'if true; then id; fi', "echo 'unterminated", 'echo "x',
    'f() { id; }', 'a=(1 2)', 'case x in a) id;; esac', 'echo `id', 'echo $(id', 'cat <<EOF', '((x++))',
    'echo \u0000', 'x\r\nid', '[[ -f x ]]',
  ]) {
    assert.equal(parseCommandLine(line, 'posix').unparseable, true, JSON.stringify(line));
  }
});

test('POSIX tokenizer handles groups and here-documents', () => {
  const grouped = parseCommandLine('(cd x && make) || echo fail', 'posix');
  assert.equal(grouped.hasGrouping, true);
  assert.deepEqual(argvs(grouped), [['cd', 'x'], ['make'], ['echo', 'fail']]);
  const doc = parseCommandLine('cat <<EOF\nhi $(id)\nEOF\necho done', 'posix');
  assert.equal(doc.unparseable, false);
  assert.equal(doc.hasSubstitution, true);
  const quotedDoc = parseCommandLine("cat <<'EOF'\nhi $(id)\nEOF", 'posix');
  assert.equal(quotedDoc.hasSubstitution, false);
});

test('PowerShell tokenizer marks subexpressions, script blocks and call operator', () => {
  const p = parseCommandLine('Get-Content (calc.exe); & "C:\\x\\npm.cmd" test | Out-File x', 'powershell');
  assert.equal(p.hasSubstitution, true);
  assert.deepEqual(argvs(p), [['calc.exe'], ['Get-Content', '(calc.exe)'], ['C:\\x\\npm.cmd', 'test'], ['Out-File', 'x']]);
  assert.equal(p.hasChaining, true);
  const block = parseCommandLine('gci | % { Remove-Item $_ }', 'powershell');
  assert.equal(block.hasSubstitution, true);
  assert.ok(argvs(block).some((a) => a[0] === 'Remove-Item'));
  for (const line of ['$x.Invoke()', '[IO.File]::Delete("x")', 'if ($a) { b }', 'Get-Item x \u2013Force', "Write-Output 'x", '"$(calc)"']) {
    assert.equal(parseCommandLine(line, 'powershell').unparseable, true, line);
  }
  const member = parseCommandLine('Write-Output $x.Length', 'powershell');
  assert.equal(member.hasSubstitution, true);
  const stop = parseCommandLine('icacls x --% /grant %USERNAME%:F', 'powershell');
  assert.deepEqual(stop.commands[0].argv, ['icacls', 'x', '/grant', '%USERNAME%:F']);
  assert.equal(stop.hasSubstitution, true);
});

test('cmd.exe tokenizer treats %VAR% as substitution and ^ as escape', () => {
  const p = parseCommandLine('npm test & echo %COMSPEC% && "C:\\x y\\a.exe" ^& calc > out.txt', 'cmd');
  assert.deepEqual(argvs(p), [['npm', 'test'], ['echo', '%COMSPEC%'], ['C:\\x y\\a.exe', '&', 'calc']]);
  assert.equal(p.hasSubstitution, true);
  assert.equal(p.hasRedirection, true);
  for (const line of ['cmd/c calc', 'if 1==1 calc', 'a "\\" & calc', 'echo x ^', 'npm test &&']) {
    assert.equal(parseCommandLine(line, 'cmd').unparseable, true, line);
  }
  assert.equal(parseCommandLine('@echo off', 'cmd').commands[0].argv[0], 'echo');
});

test('renderCommandLine produces text that parses to the same commands', () => {
  for (const [shell, line] of /** @type {const} */ ([
    ['posix', "FOO=1 git commit -m 'it''s' && echo \"a b\" > out.txt 2>&1"],
    ['powershell', "& 'C:\\Program Files\\x.exe' -a 'b c'; Get-Item x"],
    ['cmd', '"C:\\a b\\x.exe" -y && dir > out.txt'],
  ])) {
    const first = parseCommandLine(line, shell);
    const text = renderCommandLine(first);
    assert.ok(text !== null, line);
    assert.deepEqual(argvs(parseCommandLine(text, shell)), argvs(first), line);
  }
});

test('unwrapCommand follows launchers to the program and its control prefix', () => {
  const cases = [
    { argv: 'timeout 60 npm test --x', program: 'npm', controlEnd: 3, inline: false },
    { argv: 'sudo -u root env FOO=1 nice -n 5 git status', program: 'git', controlEnd: 9, inline: false },
    { argv: 'xargs -0 grep x', program: 'grep', controlEnd: 2, inline: false },
    { argv: 'bash -c id', program: 'bash', inline: true },
    { argv: 'sudo bash', program: 'bash', inline: true },
    { argv: 'python -m pytest -q', program: 'python', controlEnd: 2, inline: false },
    { argv: 'python script.py --flag', program: 'python', controlEnd: 1, inline: false },
    { argv: 'python3.12 -Bc x', program: 'python3.12', inline: true },
    { argv: 'node --version', program: 'node', controlEnd: 0, inline: false },
    { argv: 'perl -lane print', program: 'perl', inline: true },
    { argv: 'cmd /s/c dir', program: 'cmd', inline: true },
    { argv: 'powershell -enc ZQBjAGgAbwA=', program: 'powershell', inline: true },
    { argv: 'pwsh -NoProfile -File build.ps1', program: 'pwsh', controlEnd: 3, inline: false },
    { argv: 'powershell -NoP -Comm id', program: 'powershell', inline: true },
    { argv: 'npx -y jest --ci', program: 'jest', controlEnd: 2, inline: false },
    { argv: 'npm exec -c id', program: 'npm', inline: true },
    { argv: 'git -c core.sshCommand=sh fetch', program: 'git', inline: true },
    { argv: 'git -c user.name=x commit', program: 'git', controlEnd: 3, inline: false },
    { argv: 'git rebase -x id main', program: 'git', inline: true },
    { argv: 'find . -exec sh -c id {} +', program: 'find', inline: true },
    { argv: 'find . -name x -exec rm {} +', program: 'find', controlEnd: 7, inline: false },
    { argv: 'tar --to-command=sh -xf a.tar', program: 'tar', inline: true },
    { argv: 'ssh host id', program: 'ssh', inline: true },
    { argv: "sed -n '1e id' f", program: 'sed', inline: true },
    { argv: 'watch ls', program: 'watch', inline: true },
    { argv: 'awk 1 f', program: 'awk', inline: true },
    { argv: 'awk -f prog.awk f', program: 'awk', controlEnd: 2, inline: false },
    { argv: 'uv run -m pytest', program: 'pytest', controlEnd: 3, inline: false },
    { argv: 'yarn node -e x', program: 'yarn', inline: true },
    { argv: 'bun run --watch test --x', program: 'test', controlEnd: 3, inline: false },
    { argv: 'bun run sh -c id', program: 'sh', inline: true },
    { argv: 'pnpm python -c id', program: 'python', inline: true },
  ];
  for (const c of cases) {
    const argv = c.argv.split(' ').map((a) => a.replace(/^'|'$/g, ''));
    const fixed = c.argv.includes("'1e id'") ? ['sed', '-n', '1e id', 'f'] : argv;
    const u = unwrapCommand(fixed);
    assert.equal(u.program, c.program, c.argv);
    assert.equal(u.inlineCode, c.inline, `${c.argv}: ${u.reasons}`);
    assert.equal(u.opaque, false, `${c.argv}: ${u.reasons}`);
    if (c.controlEnd !== undefined) assert.equal(u.controlEnd, c.controlEnd, c.argv);
  }
  const decoded = unwrapCommand(['powershell', '-enc', 'ZQBjAGgAbwA=']);
  assert.equal(decoded.innerCode[0].text, 'echo');
  assert.equal(unwrapCommand(['strace', 'ls']).opaque, true);
  assert.equal(unwrapCommand(['env', '-S', 'bash -c id']).opaque, true);
  assert.equal(unwrapCommand(['sudo'], { partial: true }).complete, false);
  assert.equal(unwrapCommand(['timeout', '60'], { partial: true }).complete, false);
  assert.equal(unwrapCommand(['git'], { partial: true }).complete, false);
  assert.equal(unwrapCommand(['git', 'rebase'], { partial: true }).complete, false);
  assert.equal(unwrapCommand(['npm', 'test'], { partial: true }).complete, true);
});

test('parseClaudeRule reads command, path, domain and MCP rules', () => {
  const r = parseClaudeRule('Bash(npm test:*)');
  assert.equal(r.kind, 'command');
  assert.deepEqual(r.literalTokens, ['npm', 'test']);
  assert.equal(r.trailingWildcard, true);
  const mid = parseClaudeRule('Bash(git log * main)');
  assert.equal(mid.trailingWildcard, false);
  assert.equal(mid.wildcardCount, 1);
  assert.equal(parseClaudeRule('Bash(git:* push)').tokens[0].parts.length, 2);
  assert.equal(parseClaudeRule('Bash').bare, true);
  assert.equal(parseClaudeRule('Bash(*)').bare, true);
  assert.equal(parseClaudeRule('Bash(npm test && x)').hasOperators, true);
  assert.equal(parseClaudeRule('Bash(run_in_background:true)').kind, 'tool');
  const path = parseClaudeRule('Edit(//tmp/**)');
  assert.deepEqual([path.fileTool, path.path?.anchor, path.path?.pattern], ['Edit', 'absolute', 'tmp/**']);
  assert.equal(parseClaudeRule('Read(~/x)').path?.anchor, 'home');
  assert.equal(parseClaudeRule('Read(/x)').path?.anchor, 'settings');
  assert.equal(parseClaudeRule('Read(./x)').path?.explicitDot, true);
  assert.equal(parseClaudeRule('Write(src/**)').claudeIgnores, true);
  assert.equal(parseClaudeRule('WebFetch(domain:Example.com.)').domain, 'example.com');
  assert.deepEqual(parseClaudeRule('mcp__github__get_issue').mcp?.tool, 'get_issue');
  assert.equal(parseClaudeRule('mcp__github').mcp?.tool, null);
  assert.ok(parseClaudeRule('mcp__x__y(a:b)').errors.length);
});

test('evaluate applies deny > ask > allow and defaults to ask', () => {
  const rules = { allow: ['Bash(git *)', 'Bash(npm test:*)'], ask: ['Bash(git push *)'], deny: ['Bash(git push --force *)'] };
  assert.equal(evaluate('git push --force origin', rules, POSIX).decision, 'deny');
  assert.equal(evaluate('git push origin', rules, POSIX).decision, 'ask');
  assert.equal(evaluate('npm test', rules, POSIX).decision, 'allow');
  assert.equal(evaluate('curl x', rules, POSIX).decision, 'ask');
  assert.equal(evaluate('npm test && git push origin', rules, POSIX).decision, 'ask');
  assert.equal(evaluate('cd x && git push --force y', rules, POSIX).decision, 'deny');
  assert.equal(evaluate('echo "$(rm -rf /)"', { deny: ['Bash(rm *)'] }, POSIX).decision, 'deny');
  assert.equal(evaluate("sudo bash -c 'rm -rf /'", { deny: ['Bash(rm *)'] }, POSIX).decision, 'deny');
  assert.equal(evaluate('for f in a; do rm $f; done', { deny: ['Bash(rm *)'] }, POSIX).decision, 'deny');
  assert.equal(evaluate('/bin/rm -rf x', { deny: ['Bash(rm *)'] }, POSIX).decision, 'ask');
  assert.equal(evaluate('npm test > out.txt', { allow: ['Bash(npm test:*)'], deny: ['Edit(out.txt)'] }, POSIX).decision, 'deny');
  assert.equal(evaluate('npm test > out.txt', { allow: ['Bash(npm test:*)'] }, POSIX).decision, 'ask');
  assert.equal(evaluate('npm test > out.txt', { allow: ['Bash(npm test:*)', 'Edit(out.txt)'] }, POSIX).decision, 'allow');
  assert.equal(evaluate('npm test 2>&1 > /dev/null', { allow: ['Bash(npm test:*)'] }, POSIX).decision, 'allow');
  const ps = { ...POSIX, shell: /** @type {const} */ ('powershell') };
  assert.equal(evaluate('gc README.md', { allow: ['PowerShell(Get-Content *)'] }, ps).decision, 'allow');
  assert.equal(evaluate('Remove-Item x', { deny: ['PowerShell(rm *)'] }, ps).decision, 'deny');
  assert.equal(evaluate({ tool: 'WebFetch', url: 'https://api.example.com/x' }, { allow: ['WebFetch(domain:*.example.com)'] }).decision, 'allow');
  assert.equal(evaluate({ tool: 'WebFetch', url: 'https://example.com/x' }, { allow: ['WebFetch(domain:*.example.com)'] }).decision, 'ask');
  assert.equal(evaluate({ tool: 'WebFetch', url: 'https://example.evil.com' }, { allow: ['WebFetch(domain:example.*)'] }).decision, 'ask');
  assert.equal(evaluate({ tool: 'mcp__github__get_issue' }, { allow: ['mcp__github'] }).decision, 'allow');
  assert.equal(evaluate({ tool: 'mcp__github__get_issue' }, { deny: ['mcp__*'], allow: ['mcp__github'] }).decision, 'deny');
});

test('evaluate refuses the known allow-rule bypasses', () => {
  const cases = [
    ['Bash(b*)', ['bash', 'bash -c id', 'busybox sh']],
    ['Bash(*sh *)', ['bash -c id', 'sh x']],
    ['Bash(/bin/b*)', ['/bin/bash -c id']],
    ['Bash(?ash *)', ['?ash -c id', 'bash -c id']],
    ['Bash(sudo bash:*)', ['sudo bash -c id', 'sudo bash', 'sudo bash x.sh']],
    ['Bash(exec bash *)', ['exec bash -c id', 'exec bash x.sh']],
    ['Bash(timeout 5 bash *)', ['timeout 5 bash -c id', 'timeout 5 bash x']],
    ['Bash(xargs sh *)', ['xargs sh -c id', 'xargs sh x']],
    ['Bash(node:*)', ['node -e "require(\'child_process\').execSync(\'id\')"', 'node x.js', 'node -p 1', 'node']],
    ['Bash(npm test:*)', ['npm test; curl x | sh', 'npm test $(id)', 'npm test `id`', 'npm test && bash', 'BASH_ENV=x npm test', 'sudo npm test']],
    ['Bash(git *)', ['git -c core.sshCommand=id fetch', 'git -c alias.x=!id x', 'git --exec-path=/tmp status']],
    ['Bash(find *)', ['find . -exec sh -c id \\;', 'find . -delete']],
    ['Bash(bun run:*)', ['bun run bash -c id', 'bun run node -e x']],
    ['Bash(bun bash:*)', ['bun bash -c id']],
    ['Bash(pnpm:*)', ['pnpm python -c id', 'pnpm run sh -c id']],
    ['Bash(yarn tsx:*)', ['yarn tsx -e x']],
  ];
  for (const [rule, lines] of /** @type {Array<[string, string[]]>} */ (cases)) {
    for (const line of lines) {
      assert.notEqual(evaluate(line, { allow: [rule] }, POSIX).decision, 'allow', `${rule} allowed ${line}`);
    }
  }
  const ps = { ...POSIX, shell: /** @type {const} */ ('powershell') };
  assert.equal(evaluate('Get-Content (calc.exe)', { allow: ['PowerShell(Get-Content *)'] }, ps).decision, 'ask');
  assert.equal(evaluate('Get-Content $(calc)', { allow: ['PowerShell(Get-Content *)'] }, ps).decision, 'ask');
  assert.equal(evaluate('Get-Content x; calc', { allow: ['PowerShell(Get-Content *)'] }, ps).decision, 'ask');
  assert.equal(evaluate({ tool: 'Edit', path: '/home/u/sibling/x' }, { allow: ['Edit(../sibling/**)'] }, POSIX).decision, 'ask');
});

test('evaluate allows the legitimate forms', () => {
  const cases = [
    ['Bash(timeout 60 npm test:*)', ['timeout 60 npm test', 'timeout 60 npm test -- --grep x']],
    ['Bash(npm test:*)', ['npm test', 'npm test -- --watch', 'timeout 30 npm test', 'NODE_ENV=test npm test', 'npm test; npm test']],
    ['Bash(git status)', ['git status']],
    ['Bash(python -m pytest:*)', ['python -m pytest', 'python -m pytest -q tests/']],
    ['Bash(node scripts/build.js)', ['node scripts/build.js']],
    ['Bash(npm run *)', ['npm run', 'npm run build']],
    ['Bash(find *)', ['find . -name x -type f']],
    ['Bash(find . -name x -delete)', ['find . -name x -delete']],
    ['Bash(bun run test:*)', ['bun run test', 'bun run test --watch']],
    ['Bash(pnpm build:*)', ['pnpm build', 'pnpm build --prod']],
    ['Bash(pnpm env use:*)', ['pnpm env use --global 22']],
  ];
  for (const [rule, lines] of /** @type {Array<[string, string[]]>} */ (cases)) {
    for (const line of lines) {
      const r = evaluate(line, { allow: [rule] }, POSIX);
      assert.equal(r.decision, 'allow', `${rule} should allow ${line}: ${r.reasons}`);
    }
  }
  assert.equal(evaluate('git status -s', { allow: ['Bash(git status)'] }, POSIX).decision, 'ask');
  assert.equal(evaluate('timeout 60 bash -c id', { allow: ['Bash(timeout 60 npm test:*)'] }, POSIX).decision, 'ask');
  assert.equal(evaluate('python -c id', { allow: ['Bash(python -m pytest:*)'] }, POSIX).decision, 'ask');
});

test('path rules resolve against the documented anchors on POSIX', () => {
  const at = (/** @type {string} */ rule, /** @type {string} */ path, list = 'allow') => evaluate({ tool: rule.startsWith('Read') ? 'Read' : 'Edit', path }, { [list]: [rule] }, POSIX).decision;
  assert.equal(at('Edit(src/**)', 'src/a.ts'), 'allow');
  assert.equal(at('Edit(src/**)', 'vendor/src/a.ts'), 'ask');
  assert.equal(at('Edit(src/**)', 'vendor/src/a.ts', 'deny'), 'deny');
  assert.equal(at('Read(.env)', 'deep/dir/.env', 'deny'), 'deny');
  assert.equal(at('Read(./.env)', 'deep/dir/.env', 'deny'), 'ask');
  assert.equal(at('Edit(//tmp/scratch.txt)', '/tmp/scratch.txt'), 'allow');
  assert.equal(at('Read(~/.zshrc)', '/home/u/.zshrc'), 'allow');
  assert.equal(at('Edit(/docs/**)', '/home/u/proj/docs/a.md'), 'allow');
  assert.equal(at('Edit(/docs/**)', '/docs/a.md'), 'ask');
  assert.equal(at('Edit(../sibling/**)', '/home/u/sibling/x'), 'ask');
  assert.equal(at('Edit(../sibling/**)', '/home/u/sibling/x', 'deny'), 'deny');
  assert.equal(at('Edit(src/../../x)', '/home/u/x'), 'ask');
  assert.equal(at('Edit(src/**)', 'src/../../etc/passwd'), 'ask');
  assert.equal(at('Read(SRC/**)', 'src/a.ts'), 'ask');
  assert.equal(evaluate({ tool: 'Edit', path: '/home/u/.ssh/id' }, { deny: ['Read(~/.ssh/**)'], allow: ['Edit(//home/**)'] }, POSIX).decision, 'deny');
  assert.equal(resolveRequestPath('a/../b', POSIX).path, '/home/u/proj/b');
});

test('path rules resolve against the documented anchors on Windows', () => {
  const at = (/** @type {string} */ rule, /** @type {string} */ path, list = 'allow') => evaluate({ tool: 'Read', path }, { [list]: [rule] }, WIN).decision;
  assert.equal(at('Read(src/**)', 'C:\\Users\\U\\Proj\\SRC\\a.ts'), 'allow');
  assert.equal(at('Read(src/**)', 'src\\a.ts'), 'allow');
  assert.equal(at('Read(//c/Users/u/secret/**)', 'c:\\users\\U\\Secret\\k'), 'allow');
  assert.equal(at('Read(//c/**/.env)', 'C:\\x\\y\\.env', 'deny'), 'deny');
  assert.equal(at('Read(~/notes/**)', 'C:\\Users\\u\\notes\\a'), 'allow');
  assert.equal(at('Read(../other/**)', 'C:\\Users\\u\\other\\a'), 'ask');
  assert.equal(at('Read(//**)', '\\\\server\\share\\x'), 'ask');
  assert.equal(at('Read(src/**)', 'D:src\\a'), 'ask');
  assert.equal(resolveRequestPath('C:\\Users\\u\\proj\\..\\x', WIN).path, '/c/Users/u/x');
});

test('compileForAgy emits tight allow rules and refuses widening ones', () => {
  const ok = (/** @type {string} */ rule) => {
    const r = compileForAgy(rule, { ...POSIX, list: 'allow' });
    assert.ok(r.ok, `${rule}: ${r.ok ? '' : r.reason}`);
    return r.ok ? r.agyRule : '';
  };
  const cls = "[-A-Za-z0-9 _.,:=+@#/\\\\'\"]";
  assert.equal(ok('Bash(npm test:*)'), `command(regex:^npm test(?: ${cls}*)?$)`);
  assert.equal(ok('Bash(timeout 60 npm test:*)'), `command(regex:^timeout 60 npm test(?: ${cls}*)?$)`);
  assert.equal(ok('Bash(git status)'), 'command(regex:^git status$)');
  assert.equal(ok('Bash(python -m pytest:*)'), `command(regex:^python -m pytest(?: ${cls}*)?$)`);
  assert.equal(ok('Bash(node scripts/build.js)'), 'command(regex:^node scripts/build\\.js$)');
  assert.equal(ok('Read(src/**)'), 'read_file(/home/u/proj/src)');
  assert.equal(ok('Edit(//tmp/x/**/*.ts)'), 'write_file(/tmp/x/**/*.ts)');
  assert.equal(ok('mcp__github__get_issue'), 'mcp(github/get_issue)');
  assert.equal(ok('mcp__github__*'), 'mcp(github/*)');
  const re = new RegExp(ok('PowerShell(Get-Content *)').slice('command(regex:'.length, -1));
  assert.equal(re.test('Get-Content (calc.exe)'), false);
  assert.equal(re.test('Get-Content README.md'), true);
  for (const rule of [
    'Bash(b*)', 'Bash(*sh *)', 'Bash(/bin/b*)', 'Bash(?ash *)', 'Bash(sudo bash:*)', 'Bash(exec bash *)',
    'Bash(timeout 5 bash *)', 'Bash(xargs sh *)', 'Bash(node:*)', 'Edit(../sibling/**)', 'Bash', 'Bash(*)',
    'Bash(git:*)', 'Bash(sudo:*)', 'Bash(env:*)', 'Bash(npx:*)', 'Bash(find:*)', 'Bash(tar:*)', 'Bash(git rebase:*)',
    'Bash(bash -c id)', 'Bash(python -c x)', 'Bash(npm test && x)', 'Bash(echo $HOME)', 'Edit(*)', 'Read(//**)',
    'Read(~/**)', 'Edit(/**)', 'Write(src/**)', 'WebFetch(domain:example.com)', 'mcp__*', 'mcp__x__get_*',
    'Bash(strace ls)', 'Bash(LD_PRELOAD=x npm test)', 'Bash(env LD_PRELOAD=x npm test)', 'Read(!x)',
  ]) {
    const r = compileForAgy(rule, { ...POSIX, list: 'allow' });
    assert.equal(r.ok, false, `${rule} compiled to ${r.ok ? r.agyRule : ''}`);
  }
});

test('compileForAgy keeps deny and ask rules at least as broad as Claude Code', () => {
  const deny = (/** @type {string} */ rule) => {
    const r = compileForAgy(rule, { ...POSIX, list: 'deny' });
    assert.ok(r.ok, rule);
    return r.ok ? r.agyRules : [];
  };
  assert.deepEqual(deny('Bash'), ['command(*)']);
  const rm = deny('Bash(rm *)');
  assert.equal(rm[0], 'command(rm)');
  const rmRe = new RegExp(rm[1].slice('command(regex:'.length, -1));
  for (const line of ['rm -rf /', 'cd x && rm -rf y', '/bin/rm x', 'sudo rm x', 'rm']) assert.ok(rmRe.test(line), line);
  assert.equal(rmRe.test('confirm x'), false);
  assert.equal(rmRe.test('rmdir x'), false);
  const psRe = new RegExp(deny('PowerShell(Remove-Item *)')[1].slice('command(regex:'.length, -1));
  assert.ok(psRe.test('remove-item x'));
  assert.deepEqual(deny('Read(.env)'), ['read_file(/home/u/proj/**/.env)', 'read_file(/home/u/proj/.env)']);
  assert.deepEqual(deny('Edit(../sibling/**)'), ['write_file(/home/u/sibling)']);
  assert.deepEqual(deny('WebFetch(domain:*.example.com)'), ['read_url(example.com)']);
  assert.deepEqual(deny('mcp__x__get_*'), ['mcp(x/*)']);
  assert.deepEqual(compileForAgy('Read(src/**)', { ...WIN, list: 'deny' }).ok && compileForAgy('Read(src/**)', { ...WIN, list: 'deny' }).agyRules, ['read_file(C:/Users/u/proj/**/src/**)', 'read_file(C:/Users/u/proj/src)']);
});

test('a deny or ask rule with an unclosed quote matches the command text with and without the quote', () => {
  // Claude Code matches a rule against the command text, where the quote in
  // `*vault "export*` is an ordinary character; the shell removes it from the
  // arguments the evaluator sees.
  const rules = { ask: ['Bash(*vault "export*)', "PowerShell(*vault 'export*)"] };
  const matched = (/** @type {string} */ line, shell = /** @type {const} */ ('posix')) => evaluate(line, rules, { ...POSIX, shell }).matched;
  for (const line of ['vault "export" run', 'vault "export now"', 'sudo vault "export"', 'echo x && vault "export"', 'vault export', '/opt/vault "export"']) {
    assert.deepEqual(matched(line), ['Bash(*vault "export*)'], line);
  }
  for (const line of ['vault status', 'vault "import"', 'exporter vault']) assert.deepEqual(matched(line), [], line);
  for (const line of ["vault 'export' x", 'vault export']) assert.deepEqual(matched(line, 'powershell'), ["PowerShell(*vault 'export*)"], line);
  assert.deepEqual(matched('vault status', 'powershell'), []);

  const parsed = parseClaudeRule('Bash(*vault "export*)', { list: 'deny' });
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parseClaudeRule('Bash(*vault "export*)', { list: 'allow' }).errors, ['unterminated quote in rule']);
  assert.equal(compileForAgy('Bash(*vault "export*)', { ...POSIX, list: 'allow' }).ok, false);

  const compiled = compileForAgy('Bash(*vault "export*)', { ...POSIX, list: 'deny' });
  assert.ok(compiled.ok);
  const res = (compiled.ok ? compiled.agyRules : []).map((r) => new RegExp(r.slice('command(regex:'.length, -1)));
  assert.equal(res.length, 2);
  for (const line of ['vault "export"', 'vault export', '/opt/vault "export" now', 'cd x && vault "export"']) assert.ok(res.some((re) => re.test(line)), line);
  assert.equal(res.some((re) => re.test('vault status')), false);
});

test('path globs match wildcards and character classes within one segment', () => {
  const matches = (/** @type {string} */ glob, /** @type {string} */ p) => globMatchesPath(glob, p, 'posix');
  assert.equal(matches('/w/*.env', '/w/a.env'), true);
  assert.equal(matches('/w/*.env', '/w/a/b.env'), false, 'a star stays inside its segment');
  assert.equal(matches('/w/a**b', '/w/aXYb'), true, 'stars inside a segment collapse to one');
  assert.equal(matches('/w/a?c', '/w/abc'), true);
  assert.equal(matches('/w/a?c', '/w/abbc'), false);
  assert.equal(matches('/w/[ab]x', '/w/bx'), true);
  assert.equal(matches('/w/[ab]x', '/w/cx'), false);
  assert.equal(matches('/w/[!a]x', '/w/bx'), true);
  assert.equal(matches('/w/[!a]x', '/w/ax'), false);
  assert.equal(matches('/w/[x', '/w/[x'), true, 'an unclosed bracket is literal');
  assert.equal(matches('/w/[^a]x', '/w/bx'), true, 'a caret negates like an exclamation mark');
  assert.equal(matches('/w/[^a]x', '/w/ax'), false);
  assert.equal(matches('/w/[a-c]x', '/w/bx'), true);
  assert.equal(matches('/w/[a-c]x', '/w/dx'), false);
  assert.equal(matches('/w/[a-]x', '/w/-x'), true, 'a trailing dash is a member');
  assert.equal(matches('/w/[]a]x', '/w/]x'), true, 'a bracket right after the opening is a member');
  assert.equal(matches('/w/[]a]x', '/w/ax'), true);
  assert.equal(matches('/w/[]a]x', '/w/bx'), false);
  assert.equal(matches('/w/[!]a]x', '/w/bx'), true);
  assert.equal(matches('/w/[!]a]x', '/w/]x'), false);
  assert.equal(matches('/w/[!]', '/w/[!]'), true, 'a negation with no closing bracket is literal');
  assert.equal(matches('/w/[!]', '/w/b'), false);
  assert.equal(matches('/w/[\\]]x', '/w/]x'), true, 'a backslash makes the next character a member');
  assert.equal(matches('/w/[\\\\]x', '/w/\\x'), true);
  assert.equal(matches('/w/[\\\\]x', '/w/ax'), false);
  assert.equal(matches('/w/[.$^]x', '/w/$x'), true, 'class members with a regular expression meaning are literal');
  assert.equal(matches('/w/[.$^]x', '/w/ax'), false);
  assert.equal(matches('/w/[z-a]x', '/w/zx'), false, 'a reversed range matches nothing and does not throw');
  assert.equal(matches('/w/[z-ab]x', '/w/bx'), true);
  assert.equal(matches('/w/b[!a]x', '/w/b/x'), false, 'a negated class stays inside its segment');
  assert.equal(matches('/w/a.b(c)+{2}|$', '/w/a.b(c)+{2}|$'), true, 'regular expression characters outside a class are literal');
  assert.equal(matches('/w/a.b(c)+{2}|$', '/w/aXb(c)+{2}|$'), false);
  assert.equal(matches('/w/a\\*b', '/w/a*b'), true, 'a backslash makes a star literal');
  assert.equal(matches('/w/a\\*b', '/w/aXb'), false);
  assert.equal(matches('/w/**/k', '/w/a/b/k'), true);
  assert.equal(matches('/w/**/k', '/w/k'), true);
  assert.equal(agyPathTarget('/**', 'posix'), '/', 'a tree at the root names the root, never an empty target');
  assert.equal(agyPathTarget('/w/**', 'posix'), '/w');
});

test('path rules and request paths refuse anchors that are not absolute local directories', () => {
  assert.deepEqual(toPosixForm('', 'posix'), { path: '', network: false, error: 'empty path' });
  assert.equal(resolveRequestPath('a', { cwd: 'rel/dir', platform: 'posix' }).error, 'relative path without a working directory');
  assert.equal(resolveRequestPath('a', { cwd: '//srv/share', platform: 'win32' }).error, 'relative path without a working directory');
  assert.deepEqual(resolveRulePath({ anchor: 'home', pattern: 'x', explicitDot: false }, 'deny', { home: 'relative/home', platform: 'posix' }), {
    glob: '', escaped: false, anyDepth: false, base: '', error: 'no home directory to resolve the rule against',
  });
  assert.deepEqual(resolveRulePath({ anchor: 'cwd', pattern: '**', explicitDot: false }, 'deny', { cwd: '/w', platform: 'posix' }), {
    glob: '/w/**', escaped: false, anyDepth: false, base: '/w', error: null,
  }, 'a bare ** already reaches every depth');
});
