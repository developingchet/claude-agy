// Permission translation and the --apply-permissions modes.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { translateClaudePermissionRule } from '../scripts/migrate.mjs';
import {
  buildSyntheticFixture,
  runMigrateCli,
  withTempDir,
  writeJson,
} from './helpers/migrate-fixtures.mjs';

// ---------------------------------------------------------------------------
// 11. Permissions parity: off (untouched), deny-ask (tightening-only), all (scoped + wildcard guard) + surgical uninstall
// ---------------------------------------------------------------------------
test('migrate 11: permissions translator + --apply-permissions off, deny-ask, all (blocking broad wildcards) & surgical uninstall', async () => {
  // Unit checks for exact translator & Windows normalization + broad wildcard refusal
  assert.equal(translateClaudePermissionRule('Read(C:\\Users\\alice\\.env)', 'deny').rule, 'read_file(/Users/alice/.env)');
  assert.equal(translateClaudePermissionRule('Read(//c/Users/alice/secrets/**)', 'deny').rule, 'read_file(/Users/alice/secrets/**)');
  assert.equal(translateClaudePermissionRule('Edit(src\\**\\*.ts)', 'allow').rule, 'write_file(src/**/*.ts)');
  assert.equal(translateClaudePermissionRule('MultiEdit(//d/work/**)', 'ask').rule, 'write_file(/work/**)');
  const escapingAllow = translateClaudePermissionRule('Write(/../etc/*)', 'allow', '/home/u/.claude');
  assert.equal(escapingAllow.ok, false, 'A relative allow rule climbing out of its settings directory must be refused');
  assert.equal(escapingAllow.blocked_wildcard, true);
  assert.equal(translateClaudePermissionRule('Write(/../etc/*)', 'deny', '/home/u/.claude').rule, 'write_file(/../etc/*)');
  assert.equal(translateClaudePermissionRule('Bash(git status)', 'allow').rule, 'command(regex:^git status$)');
  assert.equal(translateClaudePermissionRule('Bash(git status:*)', 'allow').rule, 'command(regex:^git status(?:[ \\t][^;&|`$<>(){}\\r\\n]*)?$)');
  assert.equal(translateClaudePermissionRule('PowerShell(Get-ChildItem *)', 'allow').rule, 'command(regex:^Get-ChildItem(?:[ \\t][^;&|`$<>(){}\\r\\n]*)?$)');
  assert.equal(translateClaudePermissionRule('mcp__github__list_issues', 'allow').rule, 'mcp(github/list_issues)');
  assert.equal(translateClaudePermissionRule('mcp__github', 'ask').rule, 'mcp(github/*)');
  assert.equal(
    translateClaudePermissionRule('mcp__my_server__my_tool', 'allow').rule,
    'mcp(my_server/my_tool)',
    'MCP server and tool names may contain underscores',
  );
  assert.equal(translateClaudePermissionRule('mcp__my_server', 'ask').rule, 'mcp(my_server/*)');
  assert.equal(translateClaudePermissionRule('Skill(deploy)', 'allow').ok, false);
  assert.equal(translateClaudePermissionRule('Agent(reviewer)', 'allow').ok, false);
  assert.equal(translateClaudePermissionRule('Bash', 'allow').ok, false);

  for (const broad of ['Bash(*)', 'PowerShell(*)', 'Edit(*)', 'Write(*)', 'command(*)', 'write_file(*)']) {
    const res = translateClaudePermissionRule(broad, 'allow');
    assert.equal(res.ok, false, `Broad wildcard "${broad}" MUST be refused in allow`);
    assert.equal(res.blocked_wildcard, true, `Broad wildcard "${broad}" must set blocked_wildcard=true`);
  }

  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const agySettingsPath = path.join(root, 'agy-cli', 'settings.json');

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
          'Bash(*)',
          'PowerShell(*)',
          'Edit(*)',
          'Write(*)',
          'command(*)',
          'write_file(*)',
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
        ],
      },
    });
    // Also add repo-level settings.json permissions
    writeJson(path.join(fx.repoNormal, '.claude', 'settings.json'), {
      permissions: {
        allow: ['Edit(src/app.ts)'],
        deny: ['Write(.git/**)'],
      },
    });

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
    assert.ok(proposed.allow.includes('write_file(/work/app/*.ts)'));
    assert.ok(proposed.allow.includes('mcp(github/list_issues)'));
    assert.ok(proposed.ask.includes('command(regex:^git push(?:\\s.*)?$)'));
    assert.ok(proposed.ask.includes('mcp(postgres/*)'));
    assert.ok(proposed.deny.includes('read_file(/Users/alice/secrets/**)'));
    assert.ok(proposed.deny.includes('write_file(.git/**)'));
    assert.ok(proposed.unconvertible.some((u) => u.rule === 'Bash(*)'));
    assert.ok(proposed.unconvertible.some((u) => u.rule === 'Skill(deploy)'));

    const notesText = fs.readFileSync(
      path.join(fx.geminiConfigDir, 'plugins', 'claude-user', 'MIGRATION_NOTES.md'),
      'utf8',
    );
    assert.match(notesText, /userConfig\.sync_claude_permissions/);

    // --- 11b. --apply-permissions deny-ask: merges ONLY deny & ask, leaves allow untouched ---
    const denyAskArgs = [...commonArgs, '--apply-permissions', 'deny-ask'];
    const dryDA = runMigrateCli(denyAskArgs);
    assert.equal(dryDA.code, 0, `Dry deny-ask failed: ${dryDA.stdout}`);
    const applyDA = runMigrateCli([...denyAskArgs, '--apply', '--plan-id', dryDA.json.plan_id]);
    assert.equal(applyDA.code, 0, `Apply deny-ask failed: ${applyDA.stdout}`);

    const afterDA = JSON.parse(fs.readFileSync(agySettingsPath, 'utf8'));
    assert.equal(afterDA.theme, 'dark');
    assert.deepEqual(afterDA.permissions.allow, ['read_file(README.md)'], 'deny-ask must NEVER add allow rules');
    assert.ok(afterDA.permissions.ask.includes('command(regex:^git push(?:\\s.*)?$)'));
    assert.ok(afterDA.permissions.ask.includes('mcp(postgres/*)'));
    assert.ok(afterDA.permissions.deny.includes('read_file(.env)'));
    assert.ok(afterDA.permissions.deny.includes('read_file(/Users/alice/secrets/**)'));
    assert.ok(afterDA.permissions.deny.includes('command(regex:^rm -rf(?:\\s.*)?$)'));
    assert.ok(afterDA.permissions.deny.includes('write_file(.git/**)'));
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
    assert.ok(afterAll.permissions.allow.includes('command(regex:^Get-ChildItem(?:[ \\t][^;&|`$<>(){}\\r\\n]*)?$)'));
    const gciRule = afterAll.permissions.allow.find((r) => r.startsWith('command(regex:^Get-ChildItem'));
    const gciRe = new RegExp(gciRule.slice('command(regex:'.length, -1));
    assert.equal(gciRe.test('Get-ChildItem -Force'), true);
    assert.equal(gciRe.test('Get-ChildItem\nRemove-Item C:\\important'), false, 'migration allow prefix must not cross a line break');
    assert.ok(afterAll.permissions.allow.includes('write_file(/work/app/*.ts)'));
    assert.ok(afterAll.permissions.allow.includes('mcp(github/list_issues)'));
    // A repository-only allow rule is proposed for review but never promoted user-wide.
    const proposedAll = JSON.parse(fs.readFileSync(proposedPath, 'utf8'));
    assert.ok(Array.isArray(proposedAll.project_allow_review_only));
    assert.ok(
      proposedAll.project_allow_review_only.length > 0,
      'repo-only allow rule should be listed for review',
    );
    for (const rule of proposedAll.project_allow_review_only) {
      assert.equal(afterAll.permissions.allow.includes(rule), false, `repo-only allow "${rule}" must not be merged user-wide`);
    }
    // Broad wildcards MUST NEVER appear in settings.json!
    for (const forbidden of ['command(*)', 'command(regex:^.*$)', 'write_file(*)', 'write_file(**)']) {
      assert.equal(afterAll.permissions.allow.includes(forbidden), false, `Forbidden wildcard "${forbidden}" must never be merged`);
    }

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
// 14. Hardened permission translator & broad-allow bypass regression guards
// ---------------------------------------------------------------------------
test('migrate 14: hardened broad-allow refusal, Bash(cmd *) deny parity, ReDoS collapse, and WSL UNC preservation', () => {
  const mustBlockInAllow = [
    'Read(*)',
    'Read(**)',
    'read_file(*)',
    'Edit(~)',
    'Edit(~/*)',
    'Edit(~/**)',
    'Write(../**)',
    'Write(../*)',
    'Write(./**/*)',
    'Write(**/*)',
    'Write(/**/)',
    'Bash(* * *)',
    'Bash(?*)',
    'Bash(:*)',
    'Bash(**:*)',
    'Bash(bash:*)',
    'Bash(sh -c *)',
    'Bash(pwsh:*)',
    'Bash(cmd /c *)',
    'Bash(/usr/bin/bash *)',
    'mcp__*__*',
    'mcp__*',
    'mcp(*/*)',
    'mcp(**)',
    'read_url(https://*)',
    'read_url(http://*)',
    'command(regex:[\\s\\S]+)',
    'Bash(regex:^(a+)+$)',
    'command(regex:^(foo)\\1$)',
    `command(regex:^${'a'.repeat(260)}$)`,
  ];

  for (const rule of mustBlockInAllow) {
    const res = translateClaudePermissionRule(rule, 'allow');
    assert.equal(res.ok, false, `Broad/unsafe allow rule "${rule}" MUST be refused`);
    assert.equal(res.blocked_wildcard, true, `Broad/unsafe allow rule "${rule}" MUST set blocked_wildcard=true`);
  }

  // Safe scoped regex and scoped read_url rules ARE permitted in allow
  const safeRegex = translateClaudePermissionRule('command(regex:^git (?:status|diff)(?:\\s[^;&|`$<>]*)?$)', 'allow');
  assert.equal(safeRegex.ok, true);
  assert.equal(safeRegex.rule, 'command(regex:^git (?:status|diff)(?:\\s[^;&|`$<>]*)?$)');

  const safeUrl = translateClaudePermissionRule('read_url(https://docs.example.com/*)', 'allow');
  assert.equal(safeUrl.ok, true);
  assert.equal(safeUrl.rule, 'read_url(https://docs.example.com/*)');

  // Trailing " *" in Bash(git push *) MUST match bare "git push" so deny cannot be bypassed
  const denyGitPush = translateClaudePermissionRule('Bash(git push *)', 'deny');
  assert.equal(denyGitPush.ok, true);
  assert.equal(denyGitPush.rule, 'command(regex:^git push(?:\\s.*)?$)');
  const denyRe = new RegExp(denyGitPush.rule.slice('command(regex:'.length, -1));
  assert.equal(denyRe.test('git push'), true, 'Bash(git push *) deny regex must match bare "git push"');
  assert.equal(denyRe.test('git push origin main'), true);
  assert.equal(denyRe.test('git pull'), false);

  // Consecutive * collapsed (no ReDoS .*.*)
  const collapsed = translateClaudePermissionRule('Bash(npm ** test)', 'allow');
  assert.equal(collapsed.ok, true);
  assert.equal(collapsed.rule, 'command(regex:^npm [^;&|`$<>(){}\\r\\n]* test$)');

  // File glob normalization preserves WSL UNC paths distinctly from //etc/... and //c/...
  assert.equal(
    translateClaudePermissionRule('Read(//wsl.localhost/Ubuntu/home/dev/app/**)', 'allow').rule,
    'read_file(//wsl.localhost/Ubuntu/home/dev/app/**)',
  );
  assert.equal(
    translateClaudePermissionRule('Read(//wsl$/Ubuntu/srv/app/)', 'allow').rule,
    'read_file(//wsl$/Ubuntu/srv/app)',
  );
  assert.equal(
    translateClaudePermissionRule('Read(//etc/hosts)', 'deny').rule,
    'read_file(/etc/hosts)',
  );
  assert.equal(
    translateClaudePermissionRule('Read("src/app/")', 'allow').rule,
    'read_file(src/app)',
  );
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
    'Bash(xargs sh *)',
    'Bash(sudo:*)',
    'Bash("bash" -c *)',
    'Bash(node:*)',
    'Bash(python *)',
    'PowerShell(iex *)',
    'command(regex:^b.*$)',
    'command(regex:^(?:sudo|doas) .*$)',
  ];
  for (const rule of refused) {
    const res = translateClaudePermissionRule(rule, 'allow');
    assert.equal(res.ok, false, `"${rule}" must be refused in allow`);
    assert.equal(res.blocked_wildcard, true, `"${rule}" must set blocked_wildcard`);
    assert.match(res.reason, /shell|interpreter|broad/i);
  }

  for (const rule of ['Bash(b*)', 'Bash(sudo bash:*)']) {
    assert.equal(translateClaudePermissionRule(rule, 'deny').ok, true, `"${rule}" still translates as deny`);
  }

  const translated = {
    'Bash(npm test:*)': 'command(regex:^npm test(?:[ \\t][^;&|`$<>(){}\\r\\n]*)?$)',
    'Bash(git status)': 'command(regex:^git status$)',
    'Bash(python -m pytest:*)': 'command(regex:^python -m pytest(?:[ \\t][^;&|`$<>(){}\\r\\n]*)?$)',
    'Bash(timeout 60 npm test)': 'command(regex:^timeout 60 npm test$)',
    'Bash(shellcheck *)': 'command(regex:^shellcheck(?:[ \\t][^;&|`$<>(){}\\r\\n]*)?$)',
  };
  for (const [rule, expected] of Object.entries(translated)) {
    assert.equal(translateClaudePermissionRule(rule, 'allow').rule, expected, rule);
  }

  const gci = translateClaudePermissionRule('PowerShell(Get-ChildItem *)', 'allow');
  const gciRe = new RegExp(gci.rule.slice('command(regex:'.length, -1));
  assert.equal(gciRe.test('Get-ChildItem -Force src'), true);
  assert.equal(gciRe.test('Get-ChildItem (Remove-Item x)'), false, 'PowerShell evaluates (...) inside arguments');
  assert.equal(gciRe.test('Get-ChildItem {x}'), false);
});

test('migrate 26: allow path rules with a .. segment are refused as escaping their base directory', () => {
  for (const rule of ['Edit(../sibling/**)', 'Read(src/../../secrets/*)', 'Write(./a/../../b)']) {
    const res = translateClaudePermissionRule(rule, 'allow', '/home/u/project/.claude');
    assert.equal(res.ok, false, `"${rule}" must be refused`);
    assert.equal(res.blocked_wildcard, true);
    assert.match(res.reason, /escaping base directory/);
    assert.equal(translateClaudePermissionRule(rule, 'allow').ok, false, `"${rule}" must be refused without a base`);
  }
  assert.equal(translateClaudePermissionRule('Edit(../sibling/**)', 'deny').rule, 'write_file(../sibling/**)');
  assert.equal(translateClaudePermissionRule('Edit(src/..config/*)', 'allow').rule, 'write_file(src/..config/*)');
});
