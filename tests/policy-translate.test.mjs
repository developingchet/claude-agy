// Policy engine output for the permission translators: workspace-relative
// and UNC path targets, PowerShell rule paths, refusal classification, and the
// compiled allow and deny rules the translators rely on.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AGY_ACTIONS,
  compileForAgy,
  evaluate,
  parseClaudeRule,
  translateClaudeRule,
} from '../scripts/lib/policy/index.mjs';

const POSIX = { cwd: '/home/u/proj', home: '/home/u', settingsDir: '/home/u/proj', platform: /** @type {const} */ ('posix') };
const WIN = { cwd: 'C:\\Users\\u\\proj', home: 'C:\\Users\\u', settingsDir: 'C:\\Users\\u\\proj', platform: /** @type {const} */ ('win32') };
const ARG = "[-A-Za-z0-9 _.,:=+@#/\\\\'\"]";

/**
 * @param {import('../scripts/lib/policy/compile-agy.mjs').CompileResult} r
 * @returns {string[]}
 */
const rulesOf = (r) => (r.ok ? r.agyRules : []);

/**
 * @param {import('../scripts/lib/policy/compile-agy.mjs').CompileResult} r
 * @returns {string}
 */
const reasonOf = (r) => (r.ok ? '' : r.reason);

/**
 * @param {string} agyRule
 * @returns {RegExp}
 */
const regexOf = (agyRule) => new RegExp(agyRule.slice('command(regex:'.length, -1));

test('compileForAgy writes workspace-relative path targets when no working directory is fixed', () => {
  /**
   * @param {string} rule
   * @param {'allow'|'deny'} list
   */
  const rel = (rule, list) => compileForAgy(rule, { home: '/home/u', settingsDir: '/home/u/.claude', platform: 'posix', list, workspaceRelative: true });
  assert.deepEqual(rulesOf(rel('Read(src/**)', 'allow')), ['read_file(src)']);
  assert.deepEqual(rulesOf(rel('Read(.env)', 'deny')), ['read_file(**/.env)', 'read_file(.env)']);
  assert.deepEqual(rulesOf(rel('Edit(../sibling/**)', 'deny')), ['write_file(../sibling)']);
  assert.deepEqual(rulesOf(rel('Edit(../../../../x)', 'deny')), ['write_file(../../../../x)']);
  assert.match(reasonOf(rel('Edit(../../../../../../x)', 'deny')), /climbs too far above the workspace root/);
  assert.deepEqual(rulesOf(rel('Read(.)', 'deny')), ['read_file(.)']);
  assert.deepEqual(rulesOf(rel('Read(~/x/**)', 'deny')), ['read_file(/home/u/x)'], 'home rules stay absolute');
  assert.deepEqual(rulesOf(rel('Edit(/agents/**)', 'allow')), ['write_file(/home/u/.claude/agents)'], 'settings rules stay absolute');
  assert.match(reasonOf(rel('Edit(../x)', 'allow')), /climbs above its base directory/);
  assert.match(reasonOf(rel('Read(**)', 'allow')), /covers too much/);
  assert.match(reasonOf(compileForAgy('Read(.env)', { platform: 'posix', list: 'deny' })), /no cwd directory/, 'without workspaceRelative a relative rule needs a working directory');
  const note = compileForAgy('Read(src/**)', { platform: 'posix', list: 'allow', workspaceRelative: true });
  assert.ok(note.ok && note.notes.includes('the working directory is the Antigravity workspace root'));
  const abs = compileForAgy('Read(src/**)', { ...POSIX, list: 'allow', workspaceRelative: true });
  assert.ok(abs.ok && abs.agyRule === 'read_file(/home/u/proj/src)' && abs.notes.length === 0, 'a fixed working directory wins');
});

test('compileForAgy covers the UNC form of Windows deny rules on non-drive roots', () => {
  /** @param {string} rule */
  const deny = (rule) => rulesOf(compileForAgy(rule, { ...WIN, list: 'deny' }));
  assert.deepEqual(deny('Read(//wsl.localhost/Ubuntu/x/**)'), ['read_file(/wsl.localhost/Ubuntu/x)', 'read_file(//wsl.localhost/Ubuntu/x)']);
  assert.deepEqual(deny('Read(//sv/x/**)'), ['read_file(/sv/x)', 'read_file(//sv/x)'], 'a two-letter server name is not a drive');
  assert.deepEqual(deny('Read(//c/x/**)'), ['read_file(C:/x)']);
  assert.deepEqual(deny('Read(//c)'), ['read_file(C:/)']);
  assert.deepEqual(deny('Read(//**/.env)'), ['read_file(/**/.env)']);
  assert.deepEqual(deny('Read(.env)'), ['read_file(C:/Users/u/proj/**/.env)', 'read_file(C:/Users/u/proj/.env)']);
  assert.deepEqual(rulesOf(compileForAgy('Read(//wsl.localhost/Ubuntu/x/**)', { ...WIN, list: 'allow' })), ['read_file(/wsl.localhost/Ubuntu/x)'], 'allow rules never gain the UNC form');
  assert.deepEqual(rulesOf(compileForAgy('Read(//srv/x/**)', { ...POSIX, list: 'deny' })), ['read_file(/srv/x)']);
});

test('PowerShell rule patterns keep backslashes and drive-relative programs are refused', () => {
  assert.deepEqual(parseClaudeRule('PowerShell(C:\\tools\\rg.exe --version)').literalTokens, ['C:\\tools\\rg.exe', '--version']);
  assert.deepEqual(parseClaudeRule('PowerShell("C:\\a b\\x.exe" -y)').literalTokens, ['C:\\a b\\x.exe', '-y']);
  assert.deepEqual(parseClaudeRule('Bash(a\\ b)').literalTokens, ['a b']);
  assert.deepEqual(parseClaudeRule('Bash("a\\"b")').literalTokens, ['a"b']);
  assert.deepEqual(rulesOf(compileForAgy('PowerShell(C:\\tools\\rg.exe --version)', { ...WIN, list: 'allow' })), ['command(regex:^C:\\\\tools\\\\rg\\.exe --version$)']);
  const psCtx = { ...WIN, shell: /** @type {const} */ ('powershell') };
  assert.equal(evaluate('C:\\tools\\rg.exe --version', { allow: ['PowerShell(C:\\tools\\rg.exe --version)'] }, psCtx).decision, 'allow');
  for (const rule of ['Bash(C:\\Windows\\System32\\cmd.exe *)', 'Bash(C:x.exe)', 'PowerShell(C:x.exe)']) {
    assert.match(reasonOf(compileForAgy(rule, { ...WIN, list: 'allow' })), /drive-relative program path/, rule);
  }
  assert.ok(compileForAgy('Bash(C:/tools/rg.exe --version)', { ...WIN, list: 'allow' }).ok, 'a drive path with a separator names one program');
});

test('translateClaudeRule classifies refusals for reporting', () => {
  /**
   * @param {unknown} rule
   * @param {'allow'|'ask'|'deny'} [list]
   */
  const t = (rule, list = 'allow') => translateClaudeRule(rule, list, POSIX);
  assert.deepEqual(t('Bash(git status)'), { ok: true, rules: ['command(regex:^git status$)'], notes: [] });
  assert.deepEqual(t('Skill(deploy)'), { ok: false, reason: 'Skill rules have no Antigravity equivalent', reportable: false });
  assert.deepEqual(t(7), { ok: false, reason: 'rule is not a string', reportable: false });
  assert.deepEqual(t('  '), { ok: false, reason: 'empty rule', reportable: false });
  for (const action of AGY_ACTIONS) {
    assert.deepEqual(t(`${action}(*)`, 'deny'), { ok: false, reason: `${action}(*) is Antigravity syntax, which Claude Code does not apply`, reportable: true });
  }
  assert.deepEqual(t('Bash(node:*)'), { ok: false, reason: 'the wildcard reaches what runs (the code run by node is not named)', reportable: true });
  assert.deepEqual(t('Bash(*)'), { ok: false, reason: 'Bash(*) matches every command', reportable: true });
  assert.deepEqual(t('Read(!x)', 'deny'), { ok: false, reason: 'Read(!x) is a carve-out that Antigravity cannot express; the rules it narrows stay broader', reportable: true });
  assert.deepEqual(t('Bash(echo "x)', 'allow'), { ok: false, reason: 'unterminated quote in rule', reportable: true });
  const unclosed = t('Bash(echo "x)', 'deny');
  assert.ok(unclosed.ok && unclosed.rules.length === 3, 'a deny rule with an unclosed quote is translated with and without the quote');
  assert.deepEqual(t('Bash(timeout:true)', 'deny'), { ok: false, reason: 'Bash rules have no Antigravity equivalent', reportable: false });
  const deny = t('Bash(rm *)', 'deny');
  assert.ok(deny.ok && deny.rules.length === 2 && deny.notes.length === 1);
});

test('compiled allow rules hold only the named command and safe argument text', () => {
  /** @param {string} rule */
  const allow = (rule) => compileForAgy(rule, { ...POSIX, list: 'allow' });
  assert.deepEqual(rulesOf(allow('Bash(git log * main)')), [`command(regex:^git log ${ARG}* main$)`]);
  assert.deepEqual(rulesOf(allow('Bash(npm run build:*)')), [`command(regex:^npm run build(?: ${ARG}*)?$)`]);
  assert.deepEqual(rulesOf(allow('Bash(ls -la)')), ['command(regex:^ls -la$)']);
  const midRe = regexOf(rulesOf(allow('Bash(git log * main)'))[0]);
  assert.ok(midRe.test('git log --oneline main'));
  for (const line of ['git log x; id main', 'git log $(id) main', 'git log main', 'git log x main; id']) assert.equal(midRe.test(line), false, line);
  const npmRe = regexOf(rulesOf(allow('Bash(npm run build:*)'))[0]);
  for (const line of ['npm run build', 'npm run build --prod', "npm run build -- 'a b'"]) assert.ok(npmRe.test(line), line);
  for (const line of ['npm run builder', 'npm run build|sh', 'npm run build\nid', 'npm run  build', ' npm run build']) assert.equal(npmRe.test(line), false, JSON.stringify(line));
  const psRe = regexOf(rulesOf(compileForAgy('PowerShell(Get-ChildItem *)', { ...WIN, list: 'allow' }))[0]);
  assert.ok(psRe.test('Get-ChildItem C:\\x'), 'a PowerShell wildcard may carry a Windows path');
  for (const line of ['Get-ChildItem $x', 'Get-ChildItem @(1)', 'Get-ChildItem `n', 'Get-ChildItem x|iex']) assert.equal(psRe.test(line), false, line);
  for (const rule of ['Bash(FOO=1 npm test)', 'Bash(env FOO=1 npm test)', 'Bash(env LD_PRELOAD=x npm test)', 'Bash(git -c core.pager=x log)']) {
    assert.equal(allow(rule).ok, rule === 'Bash(git -c core.pager=x log)' ? allow(rule).ok : false, rule);
  }
  assert.match(reasonOf(allow('Bash(FOO=1 npm test)')), /starts with an environment assignment/);
  assert.match(reasonOf(allow('Bash(env LD_PRELOAD=x npm test)')), /sets LD_PRELOAD/);
  assert.ok(allow('Bash(env NODE_ENV=test npm test)').ok, 'a safe variable set through env is allowed');
  assert.match(reasonOf(allow('Bash(timeout 60 *)')), /wildcard reaches what runs/);
  assert.deepEqual(rulesOf(allow('Bash(timeout 60)')), ['command(regex:^timeout 60$)'], 'an exact rule matches only itself');
  assert.match(reasonOf(allow('Bash(npm test && rm -rf /)')), /contains shell operators or expansions/);
  assert.match(reasonOf(allow('Bash(echo ?)')), /"\?" contains characters a shell interprets/);
  assert.match(reasonOf(allow('Bash(bash -c id)')), /bash -c|code|runs/);
});

test('compiled deny and ask rules match at least what Claude Code matches', () => {
  /**
   * @param {string} rule
   * @param {object} [ctx]
   */
  const restrict = (rule, ctx = POSIX) => rulesOf(compileForAgy(rule, { ...ctx, list: 'ask' }));
  assert.deepEqual(restrict('Bash(*)'), ['command(*)']);
  const mid = restrict('Bash(git * --force)');
  assert.equal(mid.length, 2);
  assert.equal(mid[0], 'command(git)');
  const midRe = regexOf(mid[1]);
  for (const line of ['git push --force', 'cd x && git push origin --force', 'git push --force; echo']) assert.ok(midRe.test(line), line);
  for (const line of ['git push', 'git push --force-with-lease']) assert.equal(midRe.test(line), false, line);
  const inner = regexOf(restrict('Bash(npm run *build)').at(-1) ?? '');
  assert.ok(inner.test('npm run prebuild'));
  assert.equal(inner.test('npm run prebuildx'), false, 'a literal end must end a word');
  const open = regexOf(restrict('Bash(npm run build*)').at(-1) ?? '');
  assert.ok(open.test('npm run builder'), 'a token ending in a wildcard matches longer words');
  assert.ok(open.test('npm run build-all x'));
  const exact = restrict('Bash(make)');
  assert.deepEqual(exact.slice(0, 1), ['command(make)']);
  const exactRe = regexOf(exact[1]);
  for (const line of ['make', 'make all', 'x;make', 'sudo make']) assert.ok(exactRe.test(line), line);
  for (const line of ['cmake', 'make.sh', 'makefile']) assert.equal(exactRe.test(line), false, line);
  assert.deepEqual(restrict('Bash(echo "a b" *)').length, 1, 'a quoted word with a space has no literal word target');
  assert.deepEqual(restrict('Bash(a * b * c * d * e * f)'), ['command(a)'], 'too many wildcards keep only the literal prefix');
  assert.match(reasonOf(compileForAgy('Bash(* x * y * z * w * v)', { ...POSIX, list: 'deny' })), /cannot be represented/);
  const ps = restrict('PowerShell(Remove-Item *)', WIN);
  assert.ok(regexOf(ps[1]).test('REMOVE-ITEM x'));
  assert.equal(regexOf(restrict('Bash(Make)')[1]).test('make'), false, 'Bash deny rules keep case');
  const notes = compileForAgy('Bash(rm *)', { ...POSIX, list: 'deny' });
  assert.ok(notes.ok && notes.notes[0].includes('at least what Claude Code matches'));
});

test('compileForAgy maps MCP and WebFetch rules by list', () => {
  /**
   * @param {string} rule
   * @param {'allow'|'deny'} list
   */
  const c = (rule, list) => compileForAgy(rule, { ...POSIX, list });
  assert.deepEqual(rulesOf(c('mcp__github', 'allow')), ['mcp(github/*)']);
  assert.deepEqual(rulesOf(c('mcp__*', 'deny')), ['mcp(*)']);
  assert.match(reasonOf(c('mcp__*', 'allow')), /has no fixed server/);
  assert.match(reasonOf(c('mcp__a b', 'deny')), /unsupported server name/);
  assert.match(reasonOf(c('mcp__x__get_*', 'allow')), /only supports server\/\* wildcards/);
  assert.deepEqual(rulesOf(c('WebFetch', 'deny')), ['read_url(*)']);
  assert.deepEqual(rulesOf(c('WebFetch(domain:*)', 'deny')), ['read_url(*)']);
  assert.deepEqual(rulesOf(c('WebFetch(domain:Docs.Example.com:8443)', 'deny')), ['read_url(docs.example.com:8443)']);
  assert.match(reasonOf(c('WebFetch(domain:ex*.com)', 'deny')), /wildcard Antigravity cannot express/);
  assert.match(reasonOf(c('WebFetch(domain:a_b.com)', 'deny')), /wildcard Antigravity cannot express/);
  assert.match(reasonOf(c('WebFetch(domain:example.com)', 'allow')), /read_url also matches subdomains/);
  assert.match(reasonOf(c('Read', 'allow')), /covers every file/);
  assert.deepEqual(rulesOf(c('Edit', 'deny')), ['write_file(*)']);
  assert.match(reasonOf(c('Write(src/**)', 'allow')), /does not match Write\(path\) rules/);
  assert.match(reasonOf(c('Edit(src/(x)/**)', 'allow')), /characters Antigravity targets cannot hold/);
  const write = c('Edit(src/**)', 'allow');
  assert.ok(write.ok && write.notes[0].includes('write_file also grants read_file'));
  const read = c('Read(src/**)', 'allow');
  assert.ok(read.ok && read.notes.length === 0);
});

test('compileForAgy limits for literal text, exact program rules and deny wildcards', () => {
  /**
   * @param {string} rule
   * @param {'allow'|'deny'} [list]
   */
  const c = (rule, list = 'allow') => compileForAgy(rule, { ...POSIX, list });
  assert.match(reasonOf(c('Bash(tool "a\\\\b")')), /contains characters a shell interprets/, 'a backslash is shell syntax in a Bash rule');
  assert.deepEqual(rulesOf(c('Bash(git)')), ['command(regex:^git$)'], 'an exact rule may name a program that dispatches');
  assert.deepEqual(rulesOf(c('Bash(npm)')), ['command(regex:^npm$)']);
  assert.match(reasonOf(c('Bash(git *)')), /wildcard reaches what runs/);
  assert.equal(rulesOf(c('Bash(a * b * c * d *)', 'deny')).length, 2, 'four wildcards still compile to a regex');
  assert.deepEqual(rulesOf(c('Bash(a * b * c * d * e *)', 'deny')), ['command(a)'], 'five wildcards keep only the literal prefix');
});

test('evaluate reads shells, redirect targets and tool rules as Claude Code does', () => {
  const allowEcho = { allow: ['Bash(echo *)'] };
  assert.equal(evaluate({ tool: 'Bash', command: 'echo %COMSPEC%' }, allowEcho, { ...POSIX, shell: 'cmd' }).decision, 'ask', 'cmd.exe expands %VAR%');
  assert.equal(evaluate({ tool: 'Bash', command: 'echo %COMSPEC%' }, allowEcho, POSIX).decision, 'allow');
  const tee = evaluate('npm test | tee -a log.txt', { allow: ['Bash(npm test:*)', 'Bash(tee *)', 'Edit(log.txt)'] }, POSIX);
  assert.deepEqual(tee, { decision: 'allow', matched: ['Bash(npm test:*)', 'Bash(tee *)'], reasons: [] });
  assert.equal(evaluate('npm test | tee log.txt', { allow: ['Bash(npm test:*)', 'Bash(tee *)'] }, POSIX).decision, 'ask', 'tee writes its file argument');
  assert.equal(evaluate('echo x', { allow: ['Bash(echo "x)'] }, POSIX).decision, 'ask', 'a rule Claude Code cannot parse allows nothing');
  assert.deepEqual(evaluate('npm test && npm test', { allow: ['Bash(npm test:*)'] }, POSIX).matched, ['Bash(npm test:*)']);
  const npm = { allow: ['Bash(npm test:*)'] };
  assert.equal(evaluate('npm test < in.txt', npm, POSIX).decision, 'allow', 'reads inside the working directory need no rule');
  assert.equal(evaluate('npm test < /home/u/proj', npm, POSIX).decision, 'allow');
  assert.equal(evaluate('npm test < /etc/passwd', npm, POSIX).decision, 'ask');
  assert.equal(evaluate('npm test < /home/u/projx/a', npm, POSIX).decision, 'ask', 'a sibling with the same prefix is outside');
  assert.equal(evaluate('npm test < in.txt', { ...npm, ask: ['Read(in.txt)'] }, POSIX).decision, 'ask');
  assert.equal(evaluate('npm test < in.txt', { ...npm, deny: ['Read(in.txt)'] }, POSIX).decision, 'deny');
  const sub = { allow: ['WebFetch(domain:*.example.com)'] };
  /** @param {string} host */
  const fetch = (host) => evaluate({ tool: 'WebFetch', url: `https://${host}/` }, sub).decision;
  assert.equal(fetch('a.example.com'), 'allow');
  assert.equal(fetch('a.b.example.com'), 'allow', 'a subdomain wildcard covers every depth');
  assert.equal(fetch('.example.com'), 'ask');
  assert.equal(fetch('badexample.com'), 'ask');
  assert.equal(evaluate({ tool: 'WebSearch' }, { allow: ['WebSearch'] }).decision, 'allow');
  assert.equal(evaluate({ tool: 'Skill', specifier: 'deploy' }, { allow: ['Skill(deploy)'] }).decision, 'allow');
  assert.equal(evaluate({ tool: 'Skill', specifier: 'other' }, { allow: ['Skill(deploy)'] }).decision, 'ask');
  assert.equal(evaluate({ tool: 'Agent' }, { allow: ['Skill'] }).decision, 'ask');
  assert.equal(evaluate({ tool: 'Agent' }, { deny: ['Agent'], allow: ['Agent'] }).decision, 'deny');
});

test('evaluate keeps network reads and other-case paths in their place and names what it could not allow', () => {
  const npm = { allow: ['Bash(npm test:*)'] };
  assert.equal(evaluate("npm test < '//server/share/x'", npm, WIN).decision, 'ask', 'a network path is never inside the working directory');
  assert.equal(evaluate("npm test < 'C:/USERS/u/Proj/in.txt'", npm, WIN).decision, 'allow', 'Windows paths compare without case');
  assert.equal(evaluate("npm test < '/HOME/u/proj/in.txt'", npm, POSIX).decision, 'ask', 'POSIX paths compare with case');
  assert.deepEqual(evaluate({ tool: 'Read', path: '//server/share/x' }, {}, WIN).reasons, ['network paths are never pre-approved']);
  assert.deepEqual(evaluate({ tool: 'WebFetch', url: 'not a url' }, {}).reasons, ['URL has no host']);
  assert.deepEqual(evaluate({ tool: 'WebFetch', url: 'https://example.com/' }, {}).reasons, ['no rule covers example.com']);
  assert.deepEqual(evaluate('curl x', {}, POSIX).reasons, ['no allow rule names curl and what it runs']);
});

test('deny and ask file rules that compile only to wildcard patterns are flagged as possibly unenforced', () => {
  const pem = translateClaudeRule('Read(//**/*.pem)', 'deny', WIN);
  assert.ok(pem.ok && pem.rules.length > 0 && /literal path or directory/.test(pem.unmatched ?? ''), JSON.stringify(pem));
  const ask = translateClaudeRule('Edit(src/*.ts)', 'ask', POSIX);
  assert.ok(ask.ok && ask.unmatched, JSON.stringify(ask));
  for (const rule of ['Read(.env)', 'Read(//c/x/**)', 'Read(~/.ssh/**)']) {
    const res = translateClaudeRule(rule, 'deny', WIN);
    assert.ok(res.ok && res.unmatched === undefined, `${rule}: ${JSON.stringify(res)}`);
  }
  const allow = translateClaudeRule('Read(src/*.ts)', 'allow', POSIX);
  assert.ok(allow.ok && allow.unmatched === undefined, 'a pattern allow can only fail to widen');
});

test('MCP allow rules matched by PreToolUse MCP hooks are refused and plugin aliases emit alongside unprefixed rules', () => {
  const guardedMcpMatchers = ['^mcp__(?:plugin_)?(?:payments|billing).*$'];
  const mcpServerAliases = new Map([
    ['github', new Set(['claude-user_github'])],
    ['billing', new Set(['claude-user_billing'])],
    ['api', new Set(['claude-billing-mkt_api'])],
  ]);
  const c = (rule, list, extra = {}) => compileForAgy(rule, { list, guardedMcpMatchers, ...extra });

  assert.match(reasonOf(c('mcp__payments__charge', 'allow')), /PreToolUse hook's ask on payments/);
  assert.match(reasonOf(c('mcp__plugin_billing__execute', 'allow')), /PreToolUse hook's ask/);
  assert.match(reasonOf(c('mcp__claude-user_billing__execute', 'allow')), /PreToolUse hook's ask/);
  assert.match(reasonOf(c('mcp__payments', 'allow')), /PreToolUse hook's ask/);
  assert.match(reasonOf(c('mcp__payments__*', 'allow')), /PreToolUse hook's ask/);
  // Without a matching PreToolUse hook, allow rules compile normally.
  assert.deepEqual(rulesOf(compileForAgy('mcp__payments__charge', { list: 'allow' })), ['mcp(payments/charge)']);
  // Ask and deny rules always compile, emitting plugin-prefixed aliases when present.
  assert.deepEqual(rulesOf(c('mcp__billing__execute', 'ask', { mcpServerAliases })), ['mcp(billing/execute)', 'mcp(claude-user_billing/execute)']);
  assert.deepEqual(rulesOf(c('mcp__billing__execute', 'deny', { mcpServerAliases })), ['mcp(billing/execute)', 'mcp(claude-user_billing/execute)']);
  assert.deepEqual(rulesOf(c('mcp__github__list_issues', 'allow', { mcpServerAliases })), ['mcp(github/list_issues)', 'mcp(claude-user_github/list_issues)']);
  // Refuses allow when a plugin-prefixed alias matches a hook matcher.
  assert.match(
    reasonOf(c('mcp__api__post', 'allow', { mcpServerAliases, guardedMcpMatchers: ['^mcp__claude-billing-mkt_api__.*$'] })),
    /PreToolUse hook's ask on api/
  );
  // Catch-all `*` or non-MCP hook matchers do not block MCP allow rules.
  assert.deepEqual(rulesOf(compileForAgy('mcp__github__list_issues', { list: 'allow', guardedMcpMatchers: ['*', 'Bash'] })), ['mcp(github/list_issues)']);
});
