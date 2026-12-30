// Permission translation and the --apply-permissions modes.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { applyPermissionMerges } from '../scripts/lib/migrate/apply-steps.mjs';
import { loadClaudePermissions } from '../scripts/lib/permissions.mjs';
import { buildMigrationPlan, translateClaudePermissionRule } from '../scripts/migrate.mjs';
import { managedSettingsPathFor } from '../scripts/lib/migrate/plan-context.mjs';
import {
  buildSyntheticFixture,
  runMigrateCli,
  withTempDir,
  writeJson,
} from './helpers/migrate-fixtures.mjs';

// Characters an argument wildcard of a compiled allow rule may produce.
const ARG = "[-A-Za-z0-9 _.,:=+@#/\\\\'\"]";
const USER_LINUX = { platform: 'linux', home: '/home/u', settingsDir: '/home/u/.claude' };
const USER_WIN = { platform: 'win32', home: 'C:\\Users\\u', settingsDir: 'C:\\Users\\u\\.claude' };
const REPO_LINUX = { platform: 'linux', cwd: '/home/u/project', settingsDir: '/home/u/project', home: '/home/u' };

/** Absolute path as an AGY target on this host: Windows targets keep an upper-case drive letter. */
function hostTarget(p) {
  const posix = p.replace(/\\/g, '/');
  return process.platform === 'win32' ? posix.replace(/^([A-Za-z]):/, (_, d) => `${d.toUpperCase()}:`) : posix;
}

/** Drive-letter path as an AGY target on this host. */
function driveTarget(drive, rest) {
  return process.platform === 'win32' ? `${drive.toUpperCase()}:${rest}` : `/${drive}${rest}`;
}

function regexOf(agyRule) {
  assert.ok(agyRule?.startsWith('command(regex:'), `not a regex command rule: ${agyRule}`);
  return new RegExp(agyRule.slice('command(regex:'.length, -1));
}

// ---------------------------------------------------------------------------
// 11. Permissions parity: off (untouched), deny-ask (tightening-only), all (scoped + wildcard guard) + surgical uninstall
// ---------------------------------------------------------------------------
test('migrate 11: permissions translator + --apply-permissions off, deny-ask, all (blocking broad wildcards) & surgical uninstall', async () => {
  // Unit checks for the translator, Windows normalization and broad wildcard refusal
  assert.equal(translateClaudePermissionRule('Read(C:\\Users\\alice\\.env)', 'deny', USER_WIN).rule, 'read_file(C:/Users/alice/.env)');
  assert.equal(translateClaudePermissionRule('Read(C:\\Users\\alice\\.env)', 'deny', USER_LINUX).rule, 'read_file(/c/Users/alice/.env)');
  assert.equal(translateClaudePermissionRule('Read(//c/Users/alice/secrets/**)', 'deny', USER_WIN).rule, 'read_file(C:/Users/alice/secrets)');
  assert.equal(translateClaudePermissionRule('Edit(src/**/*.ts)', 'allow', USER_LINUX).rule, 'write_file(src/**/*.ts)', 'user rules stay relative to the workspace root');
  assert.equal(translateClaudePermissionRule('Edit(src/app.ts)', 'allow', REPO_LINUX).rule, 'write_file(/home/u/project/src/app.ts)', 'repository rules resolve against the repository');
  assert.equal(translateClaudePermissionRule('Edit(//d/work/**)', 'ask', USER_WIN).rule, 'write_file(D:/work)');
  assert.equal(translateClaudePermissionRule('Edit(~/notes/**)', 'allow', USER_LINUX).rule, 'write_file(/home/u/notes)');
  assert.equal(translateClaudePermissionRule('Edit(/agents/**)', 'allow', USER_LINUX).rule, 'write_file(/home/u/.claude/agents)', '/path anchors at the user settings directory');
  assert.deepEqual(translateClaudePermissionRule('Read(.env)', 'deny', USER_LINUX).rules, ['read_file(**/.env)', 'read_file(.env)']);
  const escapingAllow = translateClaudePermissionRule('Edit(/../etc/*)', 'allow', USER_LINUX);
  assert.equal(escapingAllow.ok, false, 'A relative allow rule climbing out of its settings directory must be refused');
  assert.equal(escapingAllow.blocked_wildcard, true);
  assert.equal(translateClaudePermissionRule('Edit(/../etc/*)', 'deny', USER_LINUX).rule, 'write_file(/home/u/etc/*)');
  assert.equal(translateClaudePermissionRule('Bash(git status)', 'allow').rule, 'command(regex:^git status$)');
  assert.equal(translateClaudePermissionRule('Bash(git status:*)', 'allow').rule, `command(regex:^git status(?: ${ARG}*)?$)`);
  assert.equal(translateClaudePermissionRule('PowerShell(Get-ChildItem *)', 'allow').rule, `command(regex:^Get-ChildItem(?: ${ARG}*)?$)`);
  assert.equal(translateClaudePermissionRule('mcp__github__list_issues', 'allow').rule, 'mcp(github/list_issues)');
  assert.equal(translateClaudePermissionRule('mcp__github', 'ask').rule, 'mcp(github/*)');
  assert.equal(
    translateClaudePermissionRule('mcp__my_server__my_tool', 'allow').rule,
    'mcp(my_server/my_tool)',
    'MCP server and tool names may contain underscores',
  );
  assert.equal(translateClaudePermissionRule('mcp__my_server', 'ask').rule, 'mcp(my_server/*)');
  for (const rule of ['Skill(deploy)', 'Agent(reviewer)']) {
    const res = translateClaudePermissionRule(rule, 'allow');
    assert.equal(res.ok, false, rule);
    assert.equal(res.blocked_wildcard, undefined, `${rule} has no Antigravity action and is not a refused allow`);
    assert.match(res.reason, /No Antigravity permission rule equivalent/);
  }
  assert.equal(translateClaudePermissionRule('Bash', 'allow').ok, false);
  assert.deepEqual(translateClaudePermissionRule('Bash', 'deny').rules, ['command(*)']);

  for (const broad of ['Bash(*)', 'PowerShell(*)', 'Edit(*)', 'Write(*)', 'command(*)', 'write_file(*)']) {
    const res = translateClaudePermissionRule(broad, 'allow');
    assert.equal(res.ok, false, `Broad wildcard "${broad}" MUST be refused in allow`);
    assert.equal(res.blocked_wildcard, true, `Broad wildcard "${broad}" must set blocked_wildcard=true`);
    assert.match(res.reason, /^Refused allow rule: \S/);
  }

  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const agySettingsPath = path.join(root, 'agy-cli', 'settings.json');
    const repoReal = fs.realpathSync.native(fx.repoNormal);

    // Pre-existing user AGY settings (must NEVER be lost!)
    writeJson(agySettingsPath, {
      theme: 'dark',
      permissions: {
        allow: ['read_file(README.md)'],
        deny: ['read_file(.env)'], // overlaps Claude's Read(.env) -> must be preserved on uninstall!
      },
    });

    // Populate rich allow, ask, deny (including Windows paths, MCP, unconvertible, and broad wildcard allow bypasses!)
    writeJson(path.join(fx.claudeDir, 'settings.json'), {
      permissions: {
        allow: [
          'Bash(git status)',
          'PowerShell(Get-ChildItem *)',
          'Read(src/**)',
          'Edit(C:\\work\\app\\*.ts)',
          'mcp__github__list_issues',
          'Bash(timeout 60 npm test:*)',
          'Bash(*)',
          'PowerShell(*)',
          'Edit(*)',
          'Write(*)',
          'command(*)',
          'write_file(*)',
          'Bash(node:*)',
          'WebFetch(domain:example.com)',
          'Skill(deploy)',
        ],
        ask: [
          'Bash(git push:*)',
          'mcp__postgres',
        ],
        deny: [
          'Bash(rm -rf:*)',
          'Read(//c/Users/alice/secrets/**)',
          'Read(.env)',
          'Read(!.env.example)',
        ],
      },
    });
    // Also add repo-level settings.json permissions
    writeJson(path.join(fx.repoNormal, '.claude', 'settings.json'), {
      permissions: {
        allow: ['Edit(src/app.ts)'],
        deny: ['Edit(.git/**)'],
      },
    });
    const repoAllow = `write_file(${hostTarget(`${repoReal}/src/app.ts`)})`;
    const repoDeny = [`write_file(${hostTarget(`${repoReal}/**/.git/**`)})`, `write_file(${hostTarget(`${repoReal}/.git`)})`];
    const workAllow = `write_file(${driveTarget('c', '/work/app/*.ts')})`;
    const secretsDeny = `read_file(${driveTarget('c', '/Users/alice/secrets')})`;
    const timeoutAllow = `command(regex:^timeout 60 npm test(?: ${ARG}*)?$)`;

    const commonArgs = [
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--gemini-settings', agySettingsPath,
      '--include-repos',
    ];

    // --- 11a. Default --apply-permissions off: NEVER touches settings.json ---
    const beforeSettings = fs.readFileSync(agySettingsPath, 'utf8');
    const dryOff = runMigrateCli(commonArgs);
    assert.equal(dryOff.code, 0);
    const applyOff = runMigrateCli([...commonArgs, '--apply', '--plan-id', dryOff.json.plan_id]);
    assert.equal(applyOff.code, 0);
    assert.equal(fs.readFileSync(agySettingsPath, 'utf8'), beforeSettings, 'Default off must NEVER modify settings.json');

    const proposedPath = path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'proposed-permissions.json');
    assert.equal(fs.existsSync(proposedPath), true);
    const proposed = JSON.parse(fs.readFileSync(proposedPath, 'utf8'));
    assert.ok(proposed.allow.includes('command(regex:^git status$)'));
    assert.ok(proposed.allow.includes(timeoutAllow), 'a launcher named in full translates');
    assert.ok(proposed.allow.includes('read_file(src)'));
    assert.ok(proposed.allow.includes(workAllow));
    assert.ok(proposed.allow.includes('mcp(github/list_issues)'));
    assert.ok(proposed.ask.includes('command(git push)'));
    assert.ok(regexOf(proposed.ask.find((r) => r.startsWith('command(regex:'))).test('cd x && git push origin'));
    assert.ok(proposed.ask.includes('mcp(postgres/*)'));
    assert.ok(proposed.deny.includes(secretsDeny));
    assert.ok(proposed.deny.includes('read_file(**/.env)'));
    for (const rule of repoDeny) assert.ok(proposed.deny.includes(rule), rule);
    assert.deepEqual(proposed.project_allow_review_only, [repoAllow]);
    const reasonOf = (rule) => proposed.unconvertible.find((u) => u.rule === rule)?.reason ?? '';
    assert.match(reasonOf('Bash(*)'), /matches every command/);
    assert.match(reasonOf('Bash(node:*)'), /the wildcard reaches what runs/);
    assert.match(reasonOf('WebFetch(domain:example.com)'), /read_url also matches subdomains/);
    assert.match(reasonOf('command(*)'), /Antigravity syntax/);
    assert.match(reasonOf('Read(!.env.example)'), /carve-out/);
    assert.match(reasonOf('Skill(deploy)'), /No Antigravity permission rule equivalent/);
    const offWarnings = dryOff.json?.compatibility_warnings ?? [];
    assert.ok(offWarnings.some((w) => w.category === 'permissions_broad_wildcard' && w.message.startsWith('Refused allow permission "Bash(node:*)"')));
    assert.ok(offWarnings.some((w) => w.category === 'permissions_unconvertible' && w.message.includes('"Read(!.env.example)"')));

    const notesText = fs.readFileSync(
      path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'MIGRATION_NOTES.md'),
      'utf8',
    );
    assert.match(notesText, /userConfig\.sync_claude_permissions/);
    assert.match(notesText, /- `Read\(\.env\)` -> `read_file\(\*\*\/\.env\)`, `read_file\(\.env\)`/);
    assert.match(notesText, /- `Bash\(node:\*\)` -> _\(unconverted: Refused allow rule: /);

    // --- 11b. --apply-permissions deny-ask: merges ONLY deny & ask, leaves allow untouched ---
    const denyAskArgs = [...commonArgs, '--apply-permissions', 'deny-ask'];
    const dryDA = runMigrateCli(denyAskArgs);
    assert.equal(dryDA.code, 0, `Dry deny-ask failed: ${dryDA.stdout}`);
    const applyDA = runMigrateCli([...denyAskArgs, '--apply', '--plan-id', dryDA.json.plan_id]);
    assert.equal(applyDA.code, 0, `Apply deny-ask failed: ${applyDA.stdout}`);

    const afterDA = JSON.parse(fs.readFileSync(agySettingsPath, 'utf8'));
    assert.equal(afterDA.theme, 'dark');
    assert.deepEqual(afterDA.permissions.allow, ['read_file(README.md)'], 'deny-ask must NEVER add allow rules');
    assert.ok(afterDA.permissions.ask.includes('command(git push)'));
    assert.ok(afterDA.permissions.ask.includes('mcp(postgres/*)'));
    assert.ok(afterDA.permissions.deny.includes('read_file(.env)'));
    assert.ok(afterDA.permissions.deny.includes('read_file(**/.env)'));
    assert.ok(afterDA.permissions.deny.includes(secretsDeny));
    assert.ok(afterDA.permissions.deny.includes('command(rm -rf)'));
    for (const rule of repoDeny) assert.ok(afterDA.permissions.deny.includes(rule), rule);
    // No duplicate read_file(.env)
    assert.equal(afterDA.permissions.deny.filter((r) => r === 'read_file(.env)').length, 1);

    // Surgical --uninstall removes ONLY migrator-added rules, preserving user's theme, allow, and read_file(.env)!
    const unDADry = runMigrateCli(['--uninstall', '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--gemini-settings', agySettingsPath]);
    assert.equal(unDADry.code, 0);
    const unDAApply = runMigrateCli([
      '--uninstall', '--apply', '--plan-id', unDADry.json.plan_id,
      '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--gemini-settings', agySettingsPath,
    ]);
    assert.equal(unDAApply.code, 0, `Uninstall deny-ask failed: ${unDAApply.stdout}`);

    const restoredAfterDA = JSON.parse(fs.readFileSync(agySettingsPath, 'utf8'));
    assert.deepEqual(restoredAfterDA, {
      theme: 'dark',
      permissions: {
        allow: ['read_file(README.md)'],
        deny: ['read_file(.env)'],
      },
    });

    // --- 11c. --apply-permissions all: merges scoped allow+ask+deny, refuses broad wildcards, warns on widening, rolls back cleanly ---
    const allArgs = [...commonArgs, '--apply-permissions', 'all'];
    const dryAll = runMigrateCli(allArgs);
    assert.equal(dryAll.code, 0, `Dry all failed: ${dryAll.stdout}`);
    assert.ok(
      (dryAll.json?.compatibility_warnings ?? []).some((w) => w.category === 'permissions_widening'),
      'Expected explicit permissions_widening warning for --apply-permissions all',
    );
    assert.ok(
      (dryAll.json?.compatibility_warnings ?? []).some((w) => w.category === 'permissions_broad_wildcard'),
      'Expected permissions_broad_wildcard warning refusing overly broad allow rules',
    );

    const applyAll = runMigrateCli([...allArgs, '--apply', '--plan-id', dryAll.json.plan_id]);
    assert.equal(applyAll.code, 0, `Apply all failed: ${applyAll.stdout}`);

    const afterAll = JSON.parse(fs.readFileSync(agySettingsPath, 'utf8'));
    assert.ok(afterAll.permissions.allow.includes('read_file(README.md)'));
    assert.ok(afterAll.permissions.allow.includes('command(regex:^git status$)'));
    assert.ok(afterAll.permissions.allow.includes(`command(regex:^Get-ChildItem(?: ${ARG}*)?$)`));
    const gciRe = regexOf(afterAll.permissions.allow.find((r) => r.startsWith('command(regex:^Get-ChildItem')));
    assert.equal(gciRe.test('Get-ChildItem -Force'), true);
    assert.equal(gciRe.test('Get-ChildItem\nRemove-Item C:\\important'), false, 'migration allow prefix must not cross a line break');
    assert.ok(afterAll.permissions.allow.includes(workAllow));
    assert.ok(afterAll.permissions.allow.includes(timeoutAllow));
    assert.ok(afterAll.permissions.allow.includes('mcp(github/list_issues)'));
    // A repository-only allow rule is proposed for review but never promoted user-wide.
    const proposedAll = JSON.parse(fs.readFileSync(proposedPath, 'utf8'));
    assert.deepEqual(proposedAll.project_allow_review_only, [repoAllow]);
    for (const rule of proposedAll.project_allow_review_only) {
      assert.equal(afterAll.permissions.allow.includes(rule), false, `repo-only allow "${rule}" must not be merged user-wide`);
    }
    // Broad wildcards MUST NEVER appear in settings.json!
    for (const forbidden of ['command(*)', 'command(regex:^.*$)', 'write_file(*)', 'write_file(**)', 'read_url(example.com)']) {
      assert.equal(afterAll.permissions.allow.includes(forbidden), false, `Forbidden wildcard "${forbidden}" must never be merged`);
    }
    assert.equal(afterAll.permissions.allow.some((r) => /node/.test(r)), false);

    // Surgical --uninstall restores exact original user settings.json
    const unAllDry = runMigrateCli(['--uninstall', '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--gemini-settings', agySettingsPath]);
    assert.equal(unAllDry.code, 0);
    const unAllApply = runMigrateCli([
      '--uninstall', '--apply', '--plan-id', unAllDry.json.plan_id,
      '--home', fx.homeDir, '--gemini-config', fx.geminiConfigDir, '--gemini-settings', agySettingsPath,
    ]);
    assert.equal(unAllApply.code, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(agySettingsPath, 'utf8')), {
      theme: 'dark',
      permissions: {
        allow: ['read_file(README.md)'],
        deny: ['read_file(.env)'],
      },
    });
  });
});

// ---------------------------------------------------------------------------
// 14. Broad allow refusal, deny parity for Bash(cmd *), and path targets
// ---------------------------------------------------------------------------
test('migrate 14: broad and unsafe allow rules are refused, deny rules match at least what Claude Code matches, and path targets keep their roots', () => {
  const mustBlockInAllow = [
    'Read(*)',
    'Read(**)',
    'read_file(*)',
    'read_file(src/**)',
    'Edit(~)',
    'Edit(~/*)',
    'Edit(~/**)',
    'Edit(../**)',
    'Edit(../*)',
    'Edit(./**/*)',
    'Edit(**/*)',
    'Edit(/**/)',
    'Write(src/**)',
    'MultiEdit(src/**)',
    'Bash(* * *)',
    'Bash(?*)',
    'Bash(:*)',
    'Bash(**:*)',
    'Bash(bash:*)',
    'Bash(sh -c *)',
    'Bash(pwsh:*)',
    'Bash(cmd /c *)',
    'Bash(/usr/bin/bash *)',
    'Bash(npm ** test)',
    'Bash(npm test; curl x)',
    'mcp__*__*',
    'mcp__*',
    'mcp__x__get_*',
    'mcp(*/*)',
    'mcp(github/*)',
    'read_url(https://*)',
    'read_url(https://docs.example.com/*)',
    'command(regex:[\\s\\S]+)',
    'command(regex:^git (?:status|diff)(?:\\s[^;&|`$<>]*)?$)',
    'Bash(regex:^(a+)+$)',
    'WebFetch(domain:docs.example.com)',
  ];

  for (const rule of mustBlockInAllow) {
    const res = translateClaudePermissionRule(rule, 'allow', USER_LINUX);
    assert.equal(res.ok, false, `Broad/unsafe allow rule "${rule}" MUST be refused`);
    assert.equal(res.blocked_wildcard, true, `Broad/unsafe allow rule "${rule}" MUST set blocked_wildcard=true`);
  }

  // Trailing " *" in Bash(git push *) MUST match bare "git push" so deny cannot be bypassed
  const denyGitPush = translateClaudePermissionRule('Bash(git push *)', 'deny');
  assert.equal(denyGitPush.ok, true);
  assert.equal(denyGitPush.rule, 'command(git push)');
  const denyRe = regexOf(denyGitPush.rules[1]);
  for (const line of ['git push', 'git push origin main', 'cd x && git push -f', 'sudo git push']) {
    assert.equal(denyRe.test(line), true, line);
  }
  assert.equal(denyRe.test('git pull'), false);
  assert.equal(denyRe.test('git pushy'), false);
  assert.deepEqual(translateClaudePermissionRule('mcp__x__get_*', 'deny').rules, ['mcp(x/*)'], 'a deny over a tool-name wildcard covers the whole server');
  assert.deepEqual(translateClaudePermissionRule('WebFetch(domain:*.example.com)', 'deny').rules, ['read_url(example.com)']);

  // Paths keep their roots; a deny on a non-drive Windows root also covers the UNC form.
  assert.equal(translateClaudePermissionRule('Read(//wsl.localhost/Ubuntu/home/dev/app/**)', 'allow', USER_WIN).rule, 'read_file(/wsl.localhost/Ubuntu/home/dev/app)');
  assert.deepEqual(
    translateClaudePermissionRule('Read(//wsl$/Ubuntu/srv/app/)', 'deny', USER_WIN).rules,
    ['read_file(/wsl$/Ubuntu/srv/app)', 'read_file(//wsl$/Ubuntu/srv/app)'],
  );
  assert.deepEqual(translateClaudePermissionRule('Read(//etc/hosts)', 'deny', USER_LINUX).rules, ['read_file(/etc/hosts)']);
  assert.equal(translateClaudePermissionRule('Read(src/app/)', 'allow', USER_LINUX).rule, 'read_file(src/app)');
  assert.equal(translateClaudePermissionRule('Read(~/x)', 'deny', { platform: 'linux' }).ok, false, '~/ rules need a home directory');
});

test('migrate 25: allow rules that can start a shell, interpreter or command wrapper are refused', () => {
  const refused = [
    'Bash(b*)',
    'Bash(ba*)',
    'Bash(*sh:*)',
    'Bash(?ash *)',
    'Bash(/bin/b*)',
    'Bash(* -c *)',
    'Bash(c*d.exe /c *)',
    'Bash(sudo bash:*)',
    'Bash(sudo -u root bash)',
    'Bash(exec bash *)',
    'Bash(timeout 5 bash *)',
    'Bash(timeout 60 *)',
    'Bash(xargs sh *)',
    'Bash(sudo:*)',
    'Bash("bash" -c *)',
    'Bash(node:*)',
    'Bash(python *)',
    'Bash(npx:*)',
    'Bash(env FOO=1 *)',
    'PowerShell(iex *)',
    'PowerShell(Invoke-Expression *)',
    'command(regex:^b.*$)',
    'command(regex:^(?:sudo|doas) .*$)',
  ];
  for (const rule of refused) {
    const res = translateClaudePermissionRule(rule, 'allow');
    assert.equal(res.ok, false, `"${rule}" must be refused in allow`);
    assert.equal(res.blocked_wildcard, true, `"${rule}" must set blocked_wildcard`);
    assert.match(res.reason, /^Refused allow rule: /);
  }
  assert.match(translateClaudePermissionRule('Bash(b*)', 'allow').reason, /wildcard in the program name/);
  assert.match(translateClaudePermissionRule('Bash(node:*)', 'allow').reason, /the wildcard reaches what runs/);

  for (const rule of ['Bash(b*)', 'Bash(sudo bash:*)', 'Bash(node:*)']) {
    assert.equal(translateClaudePermissionRule(rule, 'deny').ok, true, `"${rule}" still translates as deny`);
  }

  const translated = {
    'Bash(npm test:*)': `command(regex:^npm test(?: ${ARG}*)?$)`,
    'Bash(git status)': 'command(regex:^git status$)',
    'Bash(python -m pytest:*)': `command(regex:^python -m pytest(?: ${ARG}*)?$)`,
    'Bash(timeout 60 npm test)': 'command(regex:^timeout 60 npm test$)',
    'Bash(timeout 60 npm test:*)': `command(regex:^timeout 60 npm test(?: ${ARG}*)?$)`,
    'Bash(shellcheck *)': `command(regex:^shellcheck(?: ${ARG}*)?$)`,
  };
  for (const [rule, expected] of Object.entries(translated)) {
    assert.equal(translateClaudePermissionRule(rule, 'allow').rule, expected, rule);
  }

  const gciRe = regexOf(translateClaudePermissionRule('PowerShell(Get-ChildItem *)', 'allow').rule);
  assert.equal(gciRe.test('Get-ChildItem -Force src'), true);
  assert.equal(gciRe.test('Get-ChildItem (Remove-Item x)'), false, 'PowerShell evaluates (...) inside arguments');
  assert.equal(gciRe.test('Get-ChildItem {x}'), false);
});

test('migrate 26: allow path rules that climb above their base are refused', () => {
  for (const rule of ['Edit(../sibling/**)', 'Read(src/../../secrets/*)', 'Edit(./a/../../b)']) {
    for (const ctx of [REPO_LINUX, USER_LINUX]) {
      const res = translateClaudePermissionRule(rule, 'allow', ctx);
      assert.equal(res.ok, false, `"${rule}" must be refused`);
      assert.equal(res.blocked_wildcard, true);
      assert.match(res.reason, /climbs above its base directory/);
    }
  }
  assert.equal(translateClaudePermissionRule('Edit(../sibling/**)', 'deny', USER_LINUX).rule, 'write_file(../sibling)');
  assert.equal(translateClaudePermissionRule('Edit(../sibling/**)', 'deny', REPO_LINUX).rule, 'write_file(/home/u/sibling)');
  assert.equal(translateClaudePermissionRule('Edit(src/..config/*)', 'allow', USER_LINUX).rule, 'write_file(src/..config/*)');
  assert.equal(translateClaudePermissionRule('Edit(src/../lib/x.ts)', 'allow', USER_LINUX).rule, 'write_file(lib/x.ts)');
});

test('managed settings are read-only: translated for review, never merged', async () => {
  assert.equal(
    managedSettingsPathFor({ ProgramData: 'C:\\ProgramData' }, 'win32'),
    'C:\\ProgramData\\ClaudeCode\\managed-settings.json'
  );
  assert.equal(managedSettingsPathFor({}, 'darwin'), '/Library/Application Support/ClaudeCode/managed-settings.json');
  assert.equal(managedSettingsPathFor({}, 'linux'), '/etc/claude-code/managed-settings.json');

  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    writeJson(path.join(fx.claudeDir, 'settings.json'), {});
    writeJson(path.join(fx.claudeDir, 'settings.local.json'), {});
    const managedPath = path.join(root, 'managed-settings.json');
    writeJson(managedPath, {
      permissions: {
        allow: ['Bash(git log:*)'],
        ask: ['Read(//vault/**)'],
        deny: ['Bash(shutdown:*)'],
      },
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo enforce' }] }] },
    });
    const plan = buildMigrationPlan({
      home: fx.homeDir,
      geminiConfig: fx.geminiConfigDir,
      managedSettingsPath: managedPath,
      applyPermissions: 'off',
    });
    const proposedFile = plan.operations.files_to_write.find((f) => path.basename(f.path) === 'proposed-permissions.json');
    const proposed = JSON.parse(proposedFile.content);
    assert.ok(proposed.managed_read_only.allow.some((r) => r.startsWith('command(regex:^git log')));
    assert.ok(proposed.managed_read_only.ask.some((r) => r.startsWith('read_file(')));
    assert.ok(proposed.managed_read_only.deny.some((r) => r.startsWith('command(shutdown')));
    assert.deepEqual(proposed.deny, [], 'managed deny rules do not enter the user permission set');
    assert.deepEqual(proposed.allow, []);
    assert.ok(plan.you_check.some((item) => item.category === 'permissions_managed' && /read-only/i.test(item.message)));
    assert.ok(plan.stays_behind.some((s) => s.category === 'managed_settings_hooks'));
    const notesFile = plan.operations.files_to_write.find((f) => path.basename(f.path) === 'MIGRATION_NOTES.md');
    assert.match(notesFile.content, /Managed Settings Rules \(Read-Only\)/);

    const mergePlan = buildMigrationPlan({
      home: fx.homeDir,
      geminiConfig: fx.geminiConfigDir,
      managedSettingsPath: managedPath,
      applyPermissions: 'deny-ask',
    });
    assert.deepEqual(mergePlan.operations.permission_merges, [], 'managed rules are never merged into AGY settings');
  });
});

test('hook-guarded MCP allow rules are refused dynamically and migrated MCP rules emit plugin-prefixed aliases', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const agySettingsPath = path.join(root, 'agy-cli', 'settings.json');
    const claudeSettingsPath = path.join(fx.claudeDir, 'settings.json');
    const guardMatcher = '^mcp__(?:plugin_)?(?:payments|billing|dns-admin).*$';
    writeJson(path.join(fx.homeDir, '.claude.json'), {
      mcpServers: {
        github: { type: 'http', url: 'https://mcp.example.com/github' },
        billing: { type: 'http', url: 'https://mcp.example.com/billing' },
      },
    });
    writeJson(claudeSettingsPath, {
      hooks: {
        PreToolUse: [
          {
            matcher: guardMatcher,
            hooks: [{ type: 'command', command: 'echo guard' }],
          },
        ],
      },
      permissions: {
        allow: [
          'mcp__billing__execute',
          'mcp__plugin_payments-api__charge',
          'mcp__claude-user_payments-api__list',
          'mcp__dns-admin__execute',
          'mcp__github__list_issues',
        ],
        ask: ['mcp__billing__execute'],
        deny: ['mcp__dns-admin__execute'],
      },
    });
    writeJson(path.join(fx.claudeDir, 'settings.local.json'), {});
    writeJson(path.join(fx.repoNormal, '.claude', 'settings.json'), {
      permissions: {
        allow: ['mcp__billing__execute'],
      },
    });

    const args = [
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--gemini-settings', agySettingsPath,
      '--include-repos',
      '--apply-permissions', 'all',
    ];
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, dry.stdout);
    const applied = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 0, applied.stdout);

    const agySettings = JSON.parse(fs.readFileSync(agySettingsPath, 'utf8'));
    assert.deepEqual(agySettings.permissions.allow, [
      'mcp(github/list_issues)',
      'mcp(claude-user_github/list_issues)',
    ]);
    assert.deepEqual(agySettings.permissions.ask, [
      'mcp(billing/execute)',
      'mcp(claude-user_billing/execute)',
    ]);
    assert.deepEqual(agySettings.permissions.deny, ['mcp(dns-admin/execute)']);

    const pluginDir = path.join(fx.geminiConfigDir, 'plugins', 'claude-user');
    const proposed = JSON.parse(fs.readFileSync(path.join(pluginDir, 'proposed-permissions.json'), 'utf8'));
    assert.deepEqual(proposed.allow, [
      'mcp(github/list_issues)',
      'mcp(claude-user_github/list_issues)',
    ]);
    assert.deepEqual(proposed.project_allow_review_only, []);

    const guide = fs.readFileSync(path.join(pluginDir, 'DESKTOP_PERMISSIONS_GUIDE.md'), 'utf8');
    const allowSection = guide.slice(guide.indexOf('### Allow'), guide.indexOf('### Ask'));
    assert.match(allowSection, /mcp\(github\/list_issues\)/);
    assert.match(allowSection, /mcp\(claude-user_github\/list_issues\)/);
    assert.equal(/billing|payments|dns-admin/i.test(allowSection), false, allowSection);

    const syncDry = runMigrateCli([
      '--home', fx.homeDir,
      '--gemini-config', fx.geminiConfigDir,
      '--gemini-settings', agySettingsPath,
      '--sync',
      '--apply-permissions', 'all',
    ]);
    assert.equal(syncDry.code, 0, syncDry.stdout);
    assert.equal(syncDry.json.planned_changes.filter((c) => c.type === 'permission_merge').length, 0);

    const live = loadClaudePermissions({
      cwd: fx.repoNormal,
      homeDir: fx.homeDir,
      env: { ...process.env, CLAUDE_AGY_HOME: fx.homeDir },
      mode: 'all',
    });
    assert.deepEqual(live.allow, ['mcp(github/list_issues)']);
    assert.ok(live.ask.includes('mcp(billing/execute)'));
    assert.ok(live.deny.includes('mcp(dns-admin/execute)'));

    const settingsFile = path.join(fx.homeDir, '.gemini', 'antigravity-cli', 'settings.json');
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    assert.throws(
      () => applyPermissionMerges({
        operations: {
          guarded_mcp_matchers: [guardMatcher],
          permission_merges: [{
            path: settingsFile,
            mode: 'all',
            allow: ['mcp(billing/execute)'],
            ask: [],
            deny: [],
          }],
          permission_rule_removals: [],
        },
        manifest: { modified_permission_rules: [] },
        paths: {
          homeDir: fx.homeDir,
          geminiConfigDir: fx.geminiConfigDir,
          geminiCliSettingsPath: settingsFile,
          manifestPath: path.join(fx.geminiRoot, '.claude-agy-migrate', 'manifest.json'),
        },
        appliedChanges: [],
        checkpointManifest: () => {},
        assertUnchanged: () => {},
      }),
      /guarded by a PreToolUse hook/
    );
  });
});
