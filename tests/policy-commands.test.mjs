import assert from 'node:assert/strict';
import test from 'node:test';

import { compileForAgy, evaluate } from '../scripts/lib/policy/index.mjs';
import { unknownOption } from '../scripts/lib/policy/safe-options.mjs';
import { parseSedArgs, readSedScript } from '../scripts/lib/policy/sed.mjs';

const POSIX = { cwd: '/home/u/proj', home: '/home/u', settingsDir: '/home/u/proj', platform: /** @type {const} */ ('posix') };
const WIN = { cwd: 'C:\\Users\\u\\proj', home: 'C:\\Users\\u', settingsDir: 'C:\\Users\\u\\proj', platform: /** @type {const} */ ('win32'), shell: /** @type {const} */ ('powershell') };

/**
 * @param {string} line
 * @param {import('../scripts/lib/policy/evaluate.mjs').RuleInput} rules
 * @param {import('../scripts/lib/policy/evaluate.mjs').EvalContext} [ctx]
 */
const decision = (line, rules, ctx = POSIX) => evaluate(line, rules, ctx).decision;

/**
 * @param {Array<[string, string[]]>} cases allow rule and the lines it must not or must cover
 * @param {'allow'|'ask'} expected
 */
function check(cases, expected) {
  for (const [rule, lines] of cases) {
    for (const line of lines) {
      const r = evaluate(line, { allow: rule.split(' + ') }, POSIX);
      assert.equal(r.decision, expected, `${rule}: ${line}: ${r.reasons}`);
    }
  }
}

test('a launcher started by a path of its own is the program that runs', () => {
  check([['Bash(ls:*)', ['./timeout 5 ls', '/tmp/x/nice ls', 'build/nohup ls', './xargs ls', './command ls', 'nice ./timeout 5 ls']]], 'ask');
  check([['Bash(ls:*)', ['timeout 5 ls', '/usr/bin/time ls', '/bin/nice -n 5 ls', 'command ls']], ['Bash(./timeout 5 ls:*)', ['./timeout 5 ls -l']]], 'allow');
  for (const line of ['.\\timeout.exe 5 ls', 'C:\\x\\nice ls']) assert.equal(decision(line, { allow: ['PowerShell(ls:*)'] }, WIN), 'ask', line);
  assert.equal(decision('./timeout 5 rm -rf x', { deny: ['Bash(rm *)'] }), 'deny', 'a deny rule still sees what it runs');
});

test('an expansion that can become an option of a guarded program is asked about', () => {
  check([
    ['Bash(find:*)', ["find . {-exec,touch,x,';'}", 'find . -delete$E', 'find $DIR -name x', 'find *']],
    ['Bash(git fetch:*)', ["git fetch --upload-pack$E='touch x' .", 'git fetch {--upload-pack=touch,.}', 'git fetch "$X"']],
    ['Bash(tar:*)', ['tar -cf a.tar *', 'tar -cf a.tar $FILES', 'tar -cf a.tar -*/x']],
    ['Bash(sed:*)', ['sed "s/a/$X/" f', 'sed s/*/x f']],
    ['Bash(ls:*)', ['timeout {5,./other} ls', 'nice -n $N ls']],
  ], 'ask');
  check([
    ['Bash(find:*)', ["find . -name '*.js'", 'find ~/src -type f']],
    ['Bash(tar:*)', ['tar -cf a.tar src/*.js', 'tar -cf a.tar src/{a,b}', 'tar -xf ~/a.tar']],
    ['Bash(sed:*)', ["sed -n 's/a/b/p' src/*.js", 'sed -i -e s/a/b/ src/*.js']],
    ['Bash(git fetch:*)', ['git fetch origin main']],
    ['Bash(git add:*)', ['git add *.js', 'git add $FILES']],
    ['Bash(npm test:*)', ['npm test -- $ARGS']],
  ], 'allow');
});

test('options that run a command are found in every spelling', () => {
  check([
    ['Bash(git fetch:*)', ["git fetch --upload-pac='touch x' ."]],
    ['Bash(git rebase:*)', ["git rebase -ix 'touch x' HEAD~1", "git rebase --exe 'touch x' main"]],
    ['Bash(git clone:*)', ["git clone -qu 'touch x' a b", "git clone --conf core.sshCommand=x a"]],
    ['Bash(git grep:*)', ['git grep -nO./x a']],
    ['Bash(git send-email:*)', ["git send-email --to-c='touch x' a"]],
    ['Bash(tar:*)', [
      "tar -xf a --to-comm='touch x'", "tar -cf a --checkpoint-act='exec=touch x' b", "tar xf -- --to-command='touch x'", "tar xbf 20 -- --to-command='touch x'",
      'tar -cf a -W use-compress-program=./x b', 'tar -cfa -Wuse-compress-program=./x b', 'tar cLWf use-compress-program=./x a b', 'tar -cLWuse-compress-program=./x b',
      'tar -cf a -s -- --use-compress-program=./x b',
    ]],
    ['Bash(sed:*)', ["sed --expr='1e touch x' a", "sed -ne'1e touch x' a", "sed '/x/Ie touch x' a", "sed -i '' '1e touch x' a", 'sed --fil=x a']],
    ['Bash(scp:*)', ["scp -vo ProxyCommand='touch x' a b:", 'scp -qF cfg a b:']],
    ['Bash(vim:*)', ["vim -Nc '!touch x' a", 'vim -es a']],
    ['Bash(zip:*)', ["zip -rTT 'touch x' a b"]],
    ['Bash(make:*)', ["make --ev='x:;touch x'"]],
    ['Bash(rg:*)', ['rg --pre ./x a', 'rg --hostname-bin=./x a']],
    ['Bash(sort:*)', ['sort --compress-program=./x a', 'sort --comp ./x a']],
    ['Bash(split:*)', ["split --filter='touch x' a", "split --filt='touch x' a"]],
    ['Bash(fd:*)', ['fd . -x touch x', 'fd -HX touch x', 'fd --exec-batch touch']],
  ], 'ask');
  check([
    ['Bash(git rebase:*)', ['git rebase -i main', 'git rebase -Xours main', 'git rebase --onto a b']],
    ['Bash(git clone:*)', ['git clone -bcustom --depth 1 a', 'git clone --recurse-submodules a']],
    ['Bash(git grep:*)', ['git grep -n -eTODO', 'git grep -A3 TODO']],
    ['Bash(git send-email:*)', ['git send-email --to=a@example.com --cc b@example.com x']],
    ['Bash(tar:*)', ['tar xf a.tgz', 'tar czf a.tgz -C src b', 'tar xbf 20 a.tar', 'tar xf -- b', 'tar -cf a --verify b', 'tar -czvf a.tgz b', 'tar -xf a --to-stdout', 'tar -cf a --checkpoint=10 b']],
    ['Bash(scp:*)', ['scp -P 22 -r a b:', 'scp -o ConnectTimeout=5 a b:']],
    ['Bash(vim:*)', ['vim -R a', 'vim -o2 a b']],
    ['Bash(gdb:*)', ['gdb -nx ./a.out']],
    ['Bash(cargo test:*)', ['cargo test -- --con']],
    ['Bash(go test:*)', ['go test ./... -run X']],
    ['Bash(rg:*)', ['rg --pretty x', "rg -g '*.js' x src"]],
    ['Bash(sort:*)', ['sort -u -k2 a', 'sort --check a']],
    ['Bash(split:*)', ['split -l 100 a']],
    ['Bash(fd:*)', ['fd -tx -e js x', 'fd --extension js']],
  ], 'allow');
  assert.equal(compileForAgy('Bash(rg:*)', { ...POSIX, list: 'allow' }).ok, false, 'a wildcard after rg can add --pre');
  assert.equal(compileForAgy('Bash(rg TODO src)', { ...POSIX, list: 'allow' }).ok, true);
});

test('GNU programs are modelled under their Homebrew names', () => {
  check([
    ['Bash(gfind:*)', ['gfind . -delete', 'gfind . -exec touch x \\;', 'gfind $X']],
    ['Bash(gtar:*)', ["gtar -xf a --to-command='touch x'", 'gtar -cf a.tar *']],
    ['Bash(gtimeout:*)', ['gtimeout 5 rm x', 'gtimeout 5 bash -c id']],
    ['Bash(gxargs:*)', ['gxargs rm', 'gxargs gfind .']],
    ['Bash(genv:*)', ['genv A=1 rm x', 'genv -S "rm x"']],
    ['Bash(gsed:*)', ["gsed '1e touch x' a"]],
    ['Bash(gmake:*)', ['gmake SHELL=./x']],
    ['Bash(gsort:*)', ['gsort --compress-program=./x a']],
    ['Bash(gsplit:*)', ["gsplit --filter='touch x' a"]],
    ['Bash(gnice:*) + Bash(gnohup:*) + Bash(gstdbuf:*) + Bash(gtime:*) + Bash(gchroot:*)', ['gnice rm x', 'gnohup rm x', 'gstdbuf -oL rm x', 'gtime rm x', 'gchroot . rm x']],
    ['Bash(ls:*)', ['gtimeout 5 ls', 'gnice ls']],
    ['Bash(find:*)', ['gfind . -type f']],
  ], 'ask');
  check([
    ['Bash(gfind:*)', ["gfind . -name '*.js'"]],
    ['Bash(gtar:*)', ['gtar czf a.tgz src']],
    ['Bash(gtimeout 5 ls:*)', ['gtimeout 5 ls -l']],
    ['Bash(gsed:*)', ['gsed -n p a']],
    ['Bash(grep:*) + Bash(gid:*)', ['grep x a', 'gid x']],
  ], 'allow');
  assert.equal(decision('gtimeout 5 rm -rf x', { deny: ['Bash(rm *)'] }), 'deny', 'a deny rule sees what the launcher runs');
  const rules = { allow: ['Bash(gcat:*)', 'Bash(ghead:*)', 'Bash(gtail:*)', 'Bash(gtee:*)'], deny: ['Read(./private.txt)', 'Edit(./private.txt)'] };
  for (const program of ['gcat', 'ghead', 'gtail', 'gtee']) assert.equal(decision(`${program} private.txt`, rules), 'deny', program);
});

test('arguments xargs adds are unknown to a guarded program', () => {
  check([
    ['Bash(echo:*) + Bash(find:*)', ['echo . -delete | xargs find']],
    ['Bash(echo:*) + Bash(git:*)', ['echo status | xargs git']],
    ['Bash(xargs find:*)', ['xargs find .']],
    ['Bash(echo:*) + Bash(sed:*)', ['echo a | xargs sed -n p']],
  ], 'ask');
  check([
    ['Bash(echo:*) + Bash(ls:*)', ['echo a | xargs ls -l']],
    ['Bash(git ls-files) + Bash(git add:*)', ['git ls-files | xargs git add']],
    ['Bash(xargs sed -i s/a/b/)', ['xargs sed -i s/a/b/']],
  ], 'allow');
});

test('sed arguments are split into scripts and files', () => {
  assert.deepEqual(parseSedArgs(['-n', 'p', 'a', 'b']), { scripts: ['p'], scriptFiles: [], files: [2, 3], inPlace: false });
  assert.deepEqual(parseSedArgs(['a', '-e', 'p', '--expr=x', '-i.bak']), { scripts: ['p', 'x'], scriptFiles: [], files: [0], inPlace: true });
  assert.deepEqual(parseSedArgs(['-Ef', 'x.sed', '-l', '5', 'a']), { scripts: [], scriptFiles: [1], files: [4], inPlace: false });
  assert.deepEqual(parseSedArgs(['-i', '', 's/a/b/', 'a']), { scripts: ['s/a/b/'], scriptFiles: [], files: [3], inPlace: true });
  assert.deepEqual(parseSedArgs(['--', '-p', 'a']), { scripts: ['-p'], scriptFiles: [], files: [2], inPlace: false });
});

test('a sed script that reaches a program is told from one that does not', () => {
  for (const script of [
    'e', '1e id', '$!e id', '/x/Ie id', '/x/,/y/MIe id', '\\%x%e id', '1~2e id', '1,+3e id', 'p;e id', '{e id}', 's/a/b/e', 's|a|b|gew x',
    '#c\ne id', '#c\\\ne id', 'r f\ne id', 'a x\ne id', 'a x\\\\\ne id', ':a;e id', 'ba;e id', 'y/a/b/;e id', 's/a\\/b/c/;e id', '5q;e id',
    's/a/b', '/x', 'k', '1,p',
  ]) assert.equal(readSedScript(script).runs, true, script);
  for (const script of [
    '', 'p', '$p', '1,5p', '/start/,/end/p', '/e /d', 's/a/e/', 's/ e /x/g', 's#a#b#2p', '/x/{s/a/b/;p}', '$!N;P;D', ':a;N;$!ba;s/\\n/ /g',
    'y/abc/xyz/', 'a\\\n e id', 'i e id', '5q', '/x/!d', '1!G;h;$!d', '# e id', 's/a/b/w out', '=',
  ]) assert.equal(readSedScript(script).runs, false, script);
});

test('a delimiter inside the brackets of a sed expression does not end it', () => {
  for (const [script, writes] of /** @type {Array<[string, string[]]>} */ ([
    ['s/[/]/x/w f', ['f']], ['s/[]/]/x/w f', ['f']], ['s/[^]/]/x/w f', ['f']], ['s/[[:alpha:]/]/x/w f', ['f']], ['s/[[.].]/]/x/w f', ['f']],
    ['s/[\\]/x/w f', ['f']], ['/[/]/w f', ['f']], ['\\,[,],w f', ['f']], ['1,/[/]/w f', ['f']], ['s/a/[/w f', ['f']], ['s/\\[/x/w f', ['f']],
    ['s[a[b[w f', ['f']], ['s/a/b/g w f', ['f']], ['s/[^/]*$//', []], ['/[/]/p', []], ['s/["/]//g', []], ['s/a/b/ I', []],
  ])) assert.deepEqual(readSedScript(script), { runs: false, reads: [], writes }, script);
  for (const script of ['s/[/]/x/e', 's/[/]/x/ e', '/[/]/e id', 's/[/x/', 's/[[:alpha:/]/x/', 's/a/b/k']) assert.equal(readSedScript(script).runs, true, script);
});

test('a sed script counts for what it does in any implementation of sed', () => {
  for (const [script, writes] of /** @type {Array<[string, string[]]>} */ ([
    // A label ends at a blank, `;`, `}` or `#` (GNU), a blank or `;` (busybox), `;` (OpenBSD) or the end of the line (other BSDs).
    [':a w f', ['f']], [':a;w f', ['f']], ['b a;w f', ['f']], ['ta w f', ['f']], ['/x/{ba}\nw f', ['f']], [':a}w f', ['f']], [':a#b w f', ['f']], [':a#b;w f', ['f']],
    [':a w f;w g', ['f;w g', 'g']],
    // Brackets are ordinary characters in y, except in busybox and NetBSD.
    ['y/[/]/;w f', ['f']], ['y/[/]/abc/;w f', ['f']],
    // In busybox the `]` of `[:alpha:]` closes the expression.
    ['s/[[:alpha:][]/x/w f]/y/w g', ['f]/y/w g', 'g']],
    // In GNU sed `..]` does not end a collating element.
    ['s/[[...]]/x/w f/;s/.]]/y/w g', ['f/;s/.]]/y/w g', 'g']],
  ])) assert.deepEqual(readSedScript(script).writes.sort(), writes, script);
  for (const script of [
    ':a e id', ':a;e id', 'ta}e id', 'y/[/]/e id', 'y/[/]/abc/;e id', 's/[[:alpha:][]/x/w f]/y/e', 's/[[...]]/x/w f/;s/.]]/y/e',
  ]) assert.equal(readSedScript(script).runs, true, script);
  assert.deepEqual(readSedScript('w f\ns/[/x/'), { runs: true, reads: [], writes: ['f'] }, 'sed opens a file before it finds a later error');

  const rules = { allow: ['Bash(sed:*)'], deny: ['Edit(./keep/**)'] };
  for (const line of ["sed 's/[/]/x/w keep/a' b", "sed ':a w keep/a' b", "sed 's/[[:alpha:][]/x/w a]/y/w keep/a' b"]) assert.equal(decision(line, rules), 'deny', line);
  for (const line of [
    "sed 's/[^/]*$//' b", "sed -n '/[/]/p' b", "sed ':a;N;$!ba;s/[\\n/]/ /g' b", "sed ':a w out' b", "sed 's/ e /x/' b", "sed 's/a/e/;s/e/a/' b",
  ]) assert.equal(decision(line, rules), 'allow', line);
});

test('file targets are resolved where a cd earlier in the line left the shell', () => {
  const rules = {
    allow: ['Bash(cd:*)', 'Bash(pushd:*)', 'Bash(popd)', 'Bash(echo:*)', 'Bash(true)', 'Edit(./**)'],
    deny: ['Edit(~/notes.txt)', 'Read(~/notes.txt)'],
  };
  for (const line of [
    'cd /home/u && echo x >> notes.txt', 'cd .. && echo x >> notes.txt', 'cd ~ && echo x > notes.txt', 'cd; echo x > notes.txt',
    'cd -- "/home/u"; echo x > notes.txt', 'pushd .. && echo x > notes.txt', 'cd src && cd ../.. && echo x > notes.txt',
    'cd /home/u && echo < notes.txt', '(cd ..; echo x > notes.txt)', 'cd .. && (echo x > notes.txt)', 'builtin cd .. && echo x > ./notes.txt',
    'cd src; echo x > ../../notes.txt', 'cd nowhere; echo x > ../notes.txt', 'echo x > ~/notes.txt', 'cd "$D"; echo x > ../notes.txt',
  ]) assert.equal(decision(line, rules), 'deny', line);
  for (const line of [
    'cd .. && echo x > other.txt', 'cd "$DIR" && echo x > a.txt', 'cd - && echo x > a.txt', 'true || cd .. && echo x > a.txt',
    '(cd src) && cd .. && echo x > a.txt', 'cd .. ; cd proj ; echo x > a.txt', 'pushd .. && popd && echo x > a.txt',
  ]) assert.equal(decision(line, rules), 'ask', line);
  for (const line of [
    'cd src && echo x > a.txt', 'cd src; echo x > a.txt', 'cd .. && cd proj && echo x > a.txt', 'cd /tmp && echo x > /home/u/proj/a.txt',
    'cd "$DIR" && echo x > /dev/null', 'cd .. && echo x',
  ]) assert.equal(decision(line, rules), 'allow', line);
  const many = `${Array.from({ length: 60 }, (_, k) => `cd d${k}`).join('; ')}; echo x > a.txt`;
  assert.equal(decision(many, rules), 'ask', 'too many possible directories to follow');
  assert.equal(decision('Set-Location ..; Write-Output x > notes.txt', { deny: ['Edit(~/notes.txt)'] }, WIN), 'deny');
  assert.equal(decision('cd C:\\Users\\u; echo x > notes.txt', { deny: ['Edit(~/notes.txt)'] }, WIN), 'deny');
});

test('only the null device of the shell counts as empty input or discarded output', () => {
  const allow = ['Bash(sqlite3:*)', 'Bash(echo:*)'];
  const cmd = { ...WIN, shell: /** @type {const} */ ('cmd') };
  for (const line of ['sqlite3 a.db < /dev/null', "sqlite3 a.db < '/dev/null'", 'sqlite3 a.db < "/dev/null"', 'echo x > /dev/null']) {
    assert.equal(decision(line, { allow }), 'allow', line);
  }
  for (const line of ['sqlite3 a.db < nul', 'sqlite3 a.db < NUL', 'sqlite3 a.db < "nul"', 'sqlite3 a.db < /DEV/NULL', 'sqlite3 a.db < /dev/null$X', 'sqlite3 a.db < $null',
    '(sqlite3 a.db) < nul', 'exec < nul; sqlite3 a.db', 'echo x > nul', 'echo x > /dev/NULL', "echo x > '$null'"]) {
    assert.equal(decision(line, { allow }), 'ask', line);
  }
  assert.equal(decision('echo x > nul', { allow, deny: ['Edit(./nul)'] }), 'deny');

  for (const line of ['sqlite3 a.db < nul', 'sqlite3 a.db < NUL', 'sqlite3 a.db < "nul"', 'echo x > nul']) assert.equal(decision(line, { allow }, cmd), 'allow', line);
  for (const line of ['sqlite3 a.db < /dev/null', 'sqlite3 a.db < nul.txt', 'sqlite3 a.db < %X%', 'sqlite3 a.db < nul%X%', 'echo x > /dev/null']) {
    assert.equal(decision(line, { allow }, cmd), 'ask', line);
  }

  assert.equal(decision('sqlite3 a.db < nul', { allow }, { ...WIN, shell: 'posix' }), 'ask', 'Git Bash');

  const psAllow = { allow: ['PowerShell(echo:*)', 'PowerShell(sqlite3:*)'] };
  for (const line of ['echo x > $null', 'echo x > $NULL', 'echo x > nul']) assert.equal(decision(line, psAllow, WIN), 'allow', line);
  for (const line of ["echo x > '$null'", 'echo x > /dev/null', 'sqlite3 a.db < nul', 'sqlite3 a.db < $null']) assert.equal(decision(line, psAllow, WIN), 'ask', line);
});

test('Read and Edit deny and ask rules apply to the operands of file commands', () => {
  const rules = {
    allow: ['Bash(cat:*)', 'Bash(head:*)', 'Bash(tail:*)', 'Bash(sed:*)', 'Bash(echo:*)', 'Bash(cd:*)'],
    ask: ['Read(drafts/**)'],
    deny: ['Read(./private.txt)', 'Edit(./locked.txt)'],
  };
  for (const line of [
    'cat private.txt', 'cat -n a.txt ./private.txt', 'cat -- private.txt', 'timeout 5 cat private.txt', 'head -n 5 private.txt', 'tail -f private.txt',
    "sed -n '1p' private.txt", 'sed -e p private.txt', 'cat a.txt | head private.txt', 'cd src && cat ../private.txt', 'sed -i s/a/b/ locked.txt',
    'sed -i s/a/b/ private.txt',
  ]) assert.equal(decision(line, rules), 'deny', line);
  for (const line of ['cat drafts/a.md', 'cat $FILE', 'cat p*.txt', 'echo private.txt | xargs cat']) assert.equal(decision(line, rules), 'ask', line);
  for (const line of [
    'cat a.txt', 'cat /etc/hosts', 'cat ~/a.txt', 'head -n5 a.txt', 'sed s/private.txt/x/ a.txt', 'sed -n p locked.txt', 'cat locked.txt', 'echo private.txt',
  ]) assert.equal(decision(line, rules), 'allow', line);
  assert.equal(decision('cat *.js $X', { allow: ['Bash(cat:*)'], deny: ['Bash(rm:*)'] }), 'allow', 'without a file rule nothing is asked');
  assert.deepEqual(evaluate('cat $FILE', rules, POSIX).matched, ['Read(./private.txt)']);

  const ps = { allow: ['PowerShell(Get-Content:*)', 'PowerShell(Set-Content:*)'], deny: ['Read(./private.txt)', 'Edit(./locked.txt)'] };
  for (const line of [
    'cat private.txt', 'Get-Content -Path private.txt', 'gc -LiteralPath:private.txt', 'Get-Content -TotalCount 5 private.txt', 'gc a.txt,private.txt',
    'Set-Content locked.txt x', 'sc -Value x -Path locked.txt',
  ]) assert.equal(decision(line, ps, WIN), 'deny', line);
  for (const line of ['gc a.txt', 'Get-Content -Raw a.txt', 'Set-Content a.txt private.txt', 'gc locked.txt']) assert.equal(decision(line, ps, WIN), 'allow', line);
});

test('the file time writes its report to needs an Edit rule', () => {
  const rules = { allow: ['Bash(ls:*)', 'Edit(./logs/**)'], deny: ['Edit(~/.profile)'] };
  for (const line of ['command time -a -o /home/u/.profile ls', 'time -ao ~/.profile ls', 'time --output=../.profile ls']) assert.equal(decision(line, rules), 'deny', line);
  for (const line of ['/usr/bin/time -o out.txt -f TEXT ls', 'time -oout.txt ls', 'time --output out.txt ls', 'time -vo $F ls', 'time --outp=out.txt ls']) assert.equal(decision(line, rules), 'ask', line);
  for (const line of ['time -p ls', 'time -f -o ls', 'time -o logs/t.txt ls -o x']) assert.equal(decision(line, rules), 'allow', line);
});

test('the files a sed script names are read from its r, R, w and W commands and the w flag', () => {
  assert.deepEqual(readSedScript('1r a b;c\n/x/{R d\n}\ns/a/b/gw e\n$!w f\n2W g\nw /dev/stdout\na w no\n# r no\ns/w x/r y/'), {
    runs: false, reads: ['a b;c', 'd'], writes: ['e', 'f', 'g'],
  });
  const rules = { allow: ['Bash(sed:*)', 'Bash(cd:*)'], ask: ['Read(drafts/**)'], deny: ['Read(./private.txt)', 'Edit(./locked.txt)'] };
  for (const line of [
    "sed 'r private.txt' a.txt", "sed -n 's/a/b/w locked.txt' a.txt", "sed -e p -e 'w ./locked.txt' a.txt", "cd src && sed '1R ../private.txt' a.txt",
  ]) assert.equal(decision(line, rules), 'deny', line);
  assert.equal(decision("sed 'r drafts/a.md' a.txt", rules), 'ask');
  for (const line of ["sed -n 'w out.txt' a.txt", "sed 's/r private.txt/x/' a.txt"]) assert.equal(decision(line, rules), 'allow', line);
});

test('gdb, sqlite3 and the ssh clients ask for options and commands that can run a program', () => {
  check([
    ['Bash(gdb:*)', ['gdb -command=x a', 'gdb -comm x a', 'gdb -init-command x a', 'gdb --init-e x a', 'gdb -init-eval-command=x a', 'gdb -eval x a', 'gdb -ex x a', 'gdb -x f a', 'gdb -P f', 'gdb --data-dir=d a']],
    ['Bash(scp:*)', ['scp -D ./x a b:', 'scp -oPKCS11Provider=./x a b:', "scp -o 'securitykeyprovider ./x' a b:", 'scp -o Include=x a b:', 'scp -o "Match exec x" a b:', 'scp -o NoSuchOption=x a b:']],
    ['Bash(sftp:*)', ['sftp -D ./x h', 'sftp -b x h', 'sftp -oKnownHostsCommand=x h']],
    ['Bash(sqlite3:*)', [
      'sqlite3 a.db ".sh id"', 'sqlite3 a.db ".sy id"', 'sqlite3 a.db ".lo ./x"', "sqlite3 a.db '. shell id'", 'sqlite3 a.db ".once |id"', 'sqlite3 a.db ".output |id"',
      "sqlite3 a.db '.import \"\\174id\" t'", 'sqlite3 a.db ".read f"', 'sqlite3 a.db ".o x"', "sqlite3 a.db \"select load_extension('./x')\"",
      "sqlite3 a.db \"SELECT Edit ('a','id')\"", "sqlite3 a.db \"select edit/**/('a','id')\"", 'sqlite3 -cmd .x a.db',
    ]],
  ], 'ask');
  check([
    ['Bash(gdb:*)', ['gdb -q -tui ./a.out core', 'gdb -p 12', 'gdb --args ./a.out --verbose', 'gdb -cd=d -core c ./a.out']],
    ['Bash(scp:*)', ['scp -o StrictHostKeyChecking=no -oBatchMode=yes -i k a b:', "scp -o 'ServerAliveInterval 5' a b:", 'scp -J jump a b:']],
    ['Bash(sftp:*)', ['sftp -P 22 h', 'sftp h:a b']],
    ['Bash(sqlite3:*)', [
      'sqlite3 a.db .tables', 'sqlite3 a.db ".schema t"', 'sqlite3 a.db ".separator ," "select a.short, b.shell from a"', 'sqlite3 .cache/a.db "select edited from t"',
      'sqlite3 a.db ".import data.csv t"', 'sqlite3 -json a.db .dump',
    ]],
  ], 'allow');
  const unsafe = ['ssh -I ./x h', 'ssh -oSecurityKeyProvider=x h'];
  for (const line of unsafe) assert.match(evaluate(line, { allow: ['Bash(ssh:*)'] }, POSIX).reasons[0], /not known to run nothing/, line);
});

test('a program that reads commands from its input asks when the line feeds it', () => {
  const allow = ['sqlite3', 'gdb', 'vim', 'ex', 'sftp', 'ssh', 'echo', 'cat', 'ls', 'wc', 'head', 'exec', 'cd', 'find'].map((p) => `Bash(${p}:*)`);
  for (const line of [
    'echo ".shell id" | sqlite3 a.db', 'cat f |& sqlite3 a.db', 'sqlite3 a.db < f', "sqlite3 a.db <<'EOF'\n.shell id\nEOF", "sqlite3 a.db <<< '.shell id'",
    'cat f | timeout 5 sqlite3 a.db', '(echo x) | sqlite3 a.db', '((echo x)) | sqlite3 a.db', '(echo x) 2>/dev/null | sqlite3 a.db', 'cat f | (cd src; sqlite3 a.db)',
    '(cd src && sqlite3 a.db) < f', '{ sqlite3 a.db; } < f', 'exec < f; sqlite3 a.db', 'exec 3< f; sqlite3 a.db <&3', 'cat f | find . -exec sqlite3 a.db \\;',
    'echo "shell id" | gdb -q ./a.out', "echo ':!id' | vim a", 'ex a < f', "echo '!id' | sftp h", 'echo id | ssh h',
  ]) assert.equal(decision(line, { allow: [...allow, 'Bash(find . -exec sqlite3 a.db \\;)'] }), 'ask', line);
  for (const line of [
    'sqlite3 a.db .tables', 'sqlite3 a.db .tables | head', 'ls | wc -l; sqlite3 a.db .tables', 'ls | wc -l && sqlite3 a.db .tables', '(cd src && sqlite3 a.db .tables) | head',
    'sqlite3 a.db .tables < /dev/null', 'sqlite3 a.db .tables <&-', 'sqlite3 a.db .tables 2>&1', 'echo a | cat', 'ssh h < /dev/null',
  ]) assert.equal(decision(line, { allow }), 'allow', line);
  assert.match(evaluate('cat f | sqlite3 a.db', { allow }, POSIX).reasons[0], /sqlite3 runs the commands it reads/);
  const ps = { allow: ['PowerShell(sqlite3:*)', 'PowerShell(Get-Content:*)'] };
  assert.equal(decision('Get-Content f | sqlite3 a.db', ps, WIN), 'ask');
  assert.equal(decision('sqlite3 a.db .tables', ps, WIN), 'allow');
  const cmd = { ...WIN, shell: /** @type {const} */ ('cmd') };
  for (const line of ['type f | sqlite3 a.db', '(type f) | sqlite3 a.db', 'sqlite3 a.db < f']) assert.equal(decision(line, { allow: ['Bash(sqlite3:*)', 'Bash(type:*)', 'Read(./**)'] }, cmd), 'ask', line);
  assert.equal(decision('sqlite3 a.db .tables', { allow: ['Bash(sqlite3:*)'] }, cmd), 'allow');
});

test('a parameter of a file cmdlet never hides the file it is followed by', () => {
  const rules = { allow: ['PowerShell(Get-Content:*)', 'PowerShell(Set-Content:*)'], deny: ['Read(./private.txt)', 'Edit(./locked.txt)'] };
  for (const line of [
    'gc -Verbose private.txt', 'gc -Debug private.txt', 'gc -Forc private.txt', 'gc -Ra private.txt', 'gc -NoSuchSwitch private.txt', 'gc -Lit private.txt',
    "gc -Path:'private.txt'", "gc 'a.txt','private.txt'", 'gc -Path a.txt, private.txt', 'Set-Content a.txt, b.txt, locked.txt x', 'gc -ErrorAction Stop private.txt',
    'Set-Content -Verb locked.txt x', 'gc -Path: private.txt', 'gc -Raw:$false private.txt',
  ]) assert.equal(decision(line, rules, WIN), 'deny', line);
  for (const line of ['gc -NoSuchParameter x a.txt', 'gc @options', "gc 'p*.txt'", 'gc -Path [p]rivate.txt', 'gc -P a.txt']) assert.equal(decision(line, rules, WIN), 'ask', line);
  for (const line of [
    'gc a.txt -ErrorAction SilentlyContinue -Tail 5', 'gc a.txt -Enc utf8', 'gc -TotalCount 3 a.txt, b.txt', 'Set-Content -Path a.txt -Value private.txt -Force',
  ]) assert.equal(decision(line, rules, WIN), 'allow', line);
  assert.equal(decision('gc -NoSuchParameter x a.txt', { allow: rules.allow }, WIN), 'allow', 'without a file rule nothing is asked');
});

test('an option that is not known to be harmless is asked about', () => {
  check([
    ['Bash(gdb:*)', ['gdb -eix f a', 'gdb -eiex x a', 'gdb --early-init-command=f a', 'gdb -early-init-eval-command x a', 'gdb -no-such-option a', 'gdb -core --args -ex x']],
    ['Bash(sqlite3:*)', ['sqlite3 a.db ".once -e"', 'sqlite3 a.db ".once -x"', 'sqlite3 a.db ".output -e"', 'sqlite3 a.db ".excel"', 'sqlite3 a.db ".nosuch"', 'sqlite3 a.db ".separator |"', 'sqlite3 -no-such-option a.db .tables']],
    ['Bash(tar:*)', ['tar -T list -cf a.tar', 'tar cfI a.tar ./x b', 'tar --no-such-option -cf a b', 'tar -cM b']],
    ['Bash(rsync:*)', ['rsync -ave ./x a b:', 'rsync --rsh=x a b:', 'rsync -M--x a b:', 'rsync --config=x a b:']],
    ['Bash(make:*)', ['make -f x.mk', 'make -I dir', 'make CC=./x', "make V='$(shell id)'", "make V!='id'", 'make -E x', 'make --no-such-option']],
    ['Bash(vim:*)', ['vim -i file a', 'vim -W out a', 'vim --servername x a', 'vim +x a']],
    ['Bash(zip:*)', ['zip -r a.zip b -TT ./x', 'zip --unzip-command ./x a.zip b', 'zip --no-such-option a.zip b']],
    ['Bash(sort:*)', ['sort --no-such-option a']],
    ['Bash(rg:*)', ['rg --no-such-option a', 'rg -e -- --pre=./x a']],
    ['Bash(go test:*)', ['go test -vettool=./x ./...', 'go test -exec ./x ./...', 'go test -overlay=x.json ./...', 'go test -no-such-flag ./...']],
    ['Bash(go build:*)', ['go build -ldflags=-extld=./x .', "go build -ldflags '-s -extld ./x' .", 'go build -toolexec ./x .']],
    ['Bash(git pull:*)', ['git pull -s x', 'git pull --strategy=x']],
    ['Bash(git push:*)', ['git push --rece=x', 'git push --no-such-option']],
    ['Bash(git archive:*)', ['git archive --remote=x HEAD']],
    ['Bash(git config:*)', ['git config credential.x.helper y', 'git config set gpg.program ./x', 'git config no.such ./x']],
    ['Bash(git filter-branch:*)', ['git filter-branch --tree-filter x HEAD']],
  ], 'ask');
  assert.equal(unknownOption(['-ab', '-c3', '--one', '--two', 'v', '--', '-z'], { short: 'ab', valued: 'c', long: 'one two=' }), null);
  assert.equal(unknownOption(['-az'], { short: 'a' }), '-az');
  assert.equal(unknownOption(['--two', '--', '-z'], { long: 'two=' }), '-z', 'a value is not the end of the options');
  assert.equal(unknownOption(['--no-one'], { long: 'one' }), null);
});

test('everyday command lines of these programs need no approval', () => {
  check([
    ['Bash(gdb:*)', ['gdb ./a.out', 'gdb --args ./a.out -x y', 'gdb -tui -p 1']],
    ['Bash(sqlite3:*)', ['sqlite3 -header -column a.db "select * from t"', 'sqlite3 a.db ".mode csv" ".headers on" "select 1"', 'sqlite3 a.db ".backup b.db"', 'sqlite3 a.db ".indexes t"', 'sqlite3 -separator , a.db .schema']],
    ['Bash(tar:*)', ['tar xzf a.tgz', 'tar -xzvf a.tgz -C out --strip-components=1', "tar --exclude='*.o' -czf a.tgz src", 'tar tvf a.tar', 'tar -cJf a.txz -- src', 'tar --no-same-owner -xf a.tar', 'tar --zstd -cf a.zst b']],
    ['Bash(rsync:*)', ['rsync -avz --delete a/ b:/c/', 'rsync -aP --exclude node_modules a b', 'rsync -rtvn --stats a b', 'rsync -a --no-perms --info=progress2 a b']],
    ['Bash(scp:*)', ['scp a.txt host:b', 'scp -rp -P 2222 a host:', 'scp -C -i key a host:']],
    ['Bash(ssh:*)', ['ssh host', 'ssh -p 22 -i key -N -L 8080:localhost:80 host']],
    ['Bash(make:*)', ['make', 'make -j8 all', 'make -j 8 -C sub test', 'make V=1 build', 'make DESTDIR=/tmp/x PREFIX=/usr install', 'make -n', 'make --silent -k clean']],
    ['Bash(vim:*)', ['vim a b', 'vim -d a b', 'vim -p a b', 'vim --clean a']],
    ['Bash(zip:*)', ['zip -r a.zip src', "zip -rq9 a.zip src -x '*.o'", 'zip -j a.zip b/c', 'zip -T a.zip']],
    ['Bash(sort:*)', ['sort -t, -k2,2n -r a', 'sort -rn a', 'sort -h', 'sort --unique --field-separator=, a', 'sort -V -o out a']],
    ['Bash(split:*)', ['split -b 10m a part-', 'split -d -n 4 a', 'split -1000 a']],
    ['Bash(rg:*)', ['rg TODO', 'rg -n --hidden foo src', "rg -tjs -A3 -B 2 'a b'", 'rg -il --no-ignore x', 'rg -uu --files', 'rg -- --pre src', 'rg --json -e a -e b']],
    ['Bash(fd:*)', ['fd', 'fd -HI name src', 'fd -e js -E dist', 'fd --type f --max-depth 2']],
    ['Bash(go test:*)', ['go test ./...', 'go test -race -count=1 -run TestX -v ./pkg', 'go test -coverprofile=c.out ./...', 'go test ./... -args -custom x']],
    ['Bash(go build:*)', ['go build -o bin/x ./cmd/x', "go build -ldflags '-s -w -X main.version=1.2' .", 'go build -ldflags=-w -tags netgo -trimpath .']],
    ['Bash(go run ./cmd/x:*)', ['go run ./cmd/x -exec y --custom']],
    ['Bash(go mod:*)', ['go mod tidy', 'go mod download -json']],
    ['Bash(git fetch:*)', ['git fetch', 'git fetch --all --prune', 'git fetch origin main --depth=1', 'git fetch --no-tags -q']],
    ['Bash(git pull:*)', ['git pull --rebase origin main', 'git pull --ff-only', 'git pull --no-rebase']],
    ['Bash(git push:*)', ['git push -u origin main', 'git push --force-with-lease', 'git push origin --delete x', 'git push --tags --no-verify']],
    ['Bash(git clone:*)', ['git clone --depth=1 --branch v1 https://example.com/a.git b', 'git clone --filter=blob:none x']],
    ['Bash(git rebase:*)', ['git rebase --continue', 'git rebase -i HEAD~3', 'git rebase --onto main a b --autostash', 'git rebase --abort']],
    ['Bash(git grep:*)', ['git grep -n foo', "git grep -il --untracked 'a b' -- src", 'git grep -E -3 x HEAD']],
    ['Bash(git archive:*)', ['git archive --format=tar.gz -o a.tgz HEAD', 'git archive --prefix=x/ HEAD']],
    ['Bash(git ls-remote:*)', ['git ls-remote --heads origin', 'git ls-remote --tags']],
    ['Bash(git config:*)', ['git config --list', 'git config user.name', 'git config user.name "A B"', 'git config --get remote.origin.url', 'git config --local core.autocrlf false', 'git config branch.main.remote origin']],
  ], 'allow');
});
