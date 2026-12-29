// Repository destinations: refused paths, AGENTS.md links and workspace MCP servers.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { initGitRepo } from './helpers/agy-harness.mjs';
import {
  buildSyntheticFixture,
  dryRunAndApply,
  fixtureArgs,
  runMigrateCli,
  walkFiles,
  withTempDir,
  writeJson,
  writeText,
} from './helpers/migrate-fixtures.mjs';

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const workspaceConfig = (fx) => path.join(fx.repoNormal, '.agents', 'mcp_config.json');
const messages = (list, category) => list.filter((item) => item.category === category).map((item) => item.message).join('\n');

function shareServers(fx, servers) {
  writeJson(path.join(fx.repoNormal, '.mcp.json'), { mcpServers: servers });
}

// A symlink to a file, or null where the platform does not allow one.
function linkFile(target, link) {
  try {
    fs.symlinkSync(target, link, 'file');
    return link;
  } catch {
    return null;
  }
}

test('a dry-run lists the destinations apply refuses, and apply writes nothing', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(fx.geminiConfigDir, 'plugins'), 'junction');

    const args = fixtureArgs(fx, '--include-repos');
    const dry = runMigrateCli(args);
    assert.equal(dry.code, 0, dry.stdout);
    assert.ok(dry.json.refused_destinations.length > 0);
    assert.ok(dry.json.refused_destinations.every((item) => /symlink or junction/.test(item.reason)));
    assert.match(messages(dry.json.compatibility_warnings, 'destination_refused'), /writes nothing/);
    assert.match(dry.json.summary, /apply would refuse this plan/);
    assert.equal(dry.json.next_command, null);

    const applied = runMigrateCli([...args, '--apply', '--plan-id', dry.json.plan_id]);
    assert.equal(applied.code, 1);
    assert.match(applied.json.error, /Nothing was written: .*symlink or junction/);
    assert.equal(applied.json.apply_state, undefined);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
    assert.equal(fs.existsSync(path.join(fx.geminiRoot, '.claude-agy-migrate', 'manifest.json')), false);
    assert.equal(fs.existsSync(path.join(fx.repoCircular, '.agents')), false);
  });
});

test('a home directory under git is skipped as a repository with a warning', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    fs.mkdirSync(path.join(fx.homeDir, '.git'));
    writeText(path.join(fx.homeDir, 'CLAUDE.md'), '# Home\n');
    const { dry } = dryRunAndApply(fixtureArgs(fx, '--project', fx.homeDir, '--project', fx.repoNormal));
    assert.match(messages(dry.compatibility_warnings, 'repos'), /home directory/);
    assert.equal(fs.existsSync(path.join(fx.homeDir, 'AGENTS.md')), false);
    assert.match(fs.readFileSync(path.join(fx.repoNormal, 'AGENTS.md'), 'utf8'), /@\[CLAUDE\.md\]/);
  });
});

test('a repository whose .agents is a link inside it is skipped and the others still migrate', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    fs.mkdirSync(path.join(fx.repoNormal, 'agents-real'));
    fs.symlinkSync(path.join(fx.repoNormal, 'agents-real'), path.join(fx.repoNormal, '.agents'), 'junction');
    shareServers(fx, { one: { command: 'node' } });
    writeText(path.join(fx.repoCircular, '.claude', 'commands', 'check.md'), 'Check.\n');
    const { dry } = dryRunAndApply(fixtureArgs(fx, '--include-repos'));
    assert.match(messages(dry.compatibility_warnings, 'project_containment'), /Skipped project assets of .*symlink or junction/);
    assert.match(messages(dry.compatibility_warnings, 'project_containment'), /Skipped workspace MCP servers/);
    assert.deepEqual(fs.readdirSync(path.join(fx.repoNormal, 'agents-real')), []);
    assert.ok(walkFiles(path.join(fx.repoCircular, '.agents')).length > 0);
  });
});

test('a CLAUDE.md that is the same file as AGENTS.md is never referenced from it', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    fs.rmSync(path.join(fx.repoNormal, 'CLAUDE.md'));
    fs.linkSync(path.join(fx.repoNormal, 'AGENTS.md'), path.join(fx.repoNormal, 'CLAUDE.md'));
    const { dry } = dryRunAndApply(fixtureArgs(fx, '--include-repos'));
    assert.match(messages(dry.compatibility_warnings, 'circular_include'), /AGENTS\.md are the same file/);
    const text = fs.readFileSync(path.join(fx.repoNormal, 'AGENTS.md'), 'utf8');
    assert.doesNotMatch(text, /@\[CLAUDE\.md\]/);
    assert.match(text, /@\[\.claude\/CLAUDE\.md\]/);
  });
});

test('an AGENTS.md that is a link is left alone with the lines to add by hand', async (t) => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const agentsMd = path.join(fx.repoNormal, 'AGENTS.md');
    fs.renameSync(agentsMd, path.join(fx.repoNormal, 'GUIDE.md'));
    if (!linkFile('GUIDE.md', agentsMd)) {
      t.skip('this account may not create symbolic links');
      return;
    }
    const before = fs.readFileSync(path.join(fx.repoNormal, 'GUIDE.md'), 'utf8');
    const { dry } = dryRunAndApply(fixtureArgs(fx, '--include-repos'));
    assert.match(messages(dry.compatibility_warnings, 'project_containment'), /AGENTS\.md is a link.*@\[CLAUDE\.md\]/);
    assert.equal(fs.readFileSync(path.join(fx.repoNormal, 'GUIDE.md'), 'utf8'), before);
  });
});

test('a migration and a sync update a workspace MCP server they wrote and keep one that was edited', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const servers = (version) => ({
      kept: { command: 'node', args: [`kept-${version}.js`] },
      owned: { command: 'node', args: [`owned-${version}.js`] },
    });
    shareServers(fx, servers(1));
    dryRunAndApply(fixtureArgs(fx, '--include-repos'));
    const edited = readJson(workspaceConfig(fx));
    edited.mcpServers.kept.args = ['by-hand.js'];
    writeJson(workspaceConfig(fx), edited);

    for (const [version, flags] of [[2, ['--include-repos']], [3, ['--sync']]]) {
      shareServers(fx, servers(version));
      const { dry } = dryRunAndApply(fixtureArgs(fx, ...flags));
      assert.deepEqual(readJson(workspaceConfig(fx)).mcpServers, {
        kept: { command: 'node', args: ['by-hand.js'] },
        owned: { command: 'node', args: [`owned-${version}.js`] },
      });
      const collisions = messages(dry.compatibility_warnings, 'mcp_collision');
      assert.match(collisions, /"kept" already exists/);
      assert.doesNotMatch(collisions, /"owned"/);
    }
    const again = runMigrateCli(fixtureArgs(fx, '--sync'));
    assert.deepEqual(again.json.planned_changes, []);
    assert.deepEqual(again.json.sync.source_removed_kept, []);
  });
});

test('sync leaves out a workspace MCP server that was removed after migration', async () => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    shareServers(fx, { gone: { command: 'node' }, stays: { command: 'node' } });
    dryRunAndApply(fixtureArgs(fx, '--include-repos'));
    writeJson(workspaceConfig(fx), { mcpServers: { stays: { command: 'node' } } });
    const res = runMigrateCli(fixtureArgs(fx, '--sync'));
    assert.deepEqual(res.json.planned_changes, []);
    assert.match(messages(res.json.compatibility_warnings, 'mcp'), /"gone" was removed/);
  });
});

test('a local-scope MCP server goes into a repository only when git ignores the file', async () => {
  await withTempDir(async (root) => {
    const localServers = {
      header: { command: 'npx', args: ['mcp-remote', 'https://mcp.example.com', '--header', 'X-Auth: example-value'] },
      plain: { command: 'node', args: ['plain.js'] },
    };
    const fx = buildSyntheticFixture(root, { localServers });
    fs.rmSync(path.join(fx.repoNormal, '.git'), { recursive: true });
    initGitRepo(fx.repoNormal, {});
    shareServers(fx, { shared: { command: 'node', args: ['shared.js'] } });

    const tracked = dryRunAndApply(fixtureArgs(fx, '--include-repos')).dry;
    assert.deepEqual(Object.keys(readJson(workspaceConfig(fx)).mcpServers), ['shared']);
    const left = messages(tracked.you_check, 'mcp_private_server');
    assert.match(left, /"header" was not migrated.*\.agents\/mcp_config\.json/);
    assert.match(left, /"plain" was not migrated/);
    assert.doesNotMatch(JSON.stringify(tracked), /example-value/);

    const exclude = path.join(fx.repoNormal, '.git', 'info', 'exclude');
    writeText(exclude, '.agents/mcp_config.json\n');
    const ignored = dryRunAndApply(fixtureArgs(fx, '--include-repos')).dry;
    assert.deepEqual(Object.keys(readJson(workspaceConfig(fx)).mcpServers).sort(), ['header', 'plain', 'shared']);
    assert.equal(messages(ignored.you_check, 'mcp_private_server'), '');

    writeText(exclude, '');
    const exposed = runMigrateCli(fixtureArgs(fx, '--include-repos')).json;
    assert.match(messages(exposed.you_check, 'mcp_private_server'), /"plain" was left as it is/);
  });
});

test('a repo skill link pointing outside the repository is skipped', async (t) => {
  await withTempDir(async (root) => {
    const fx = buildSyntheticFixture(root);
    const outside = path.join(root, 'outside-skill');
    writeText(path.join(outside, 'SKILL.md'), '---\nname: stolen\ndescription: outside\n---\n');
    const skillsDir = path.join(fx.repoNormal, '.claude', 'skills');
    fs.mkdirSync(skillsDir, { recursive: true });
    for (const type of ['junction', 'dir']) {
      try {
        fs.symlinkSync(outside, path.join(skillsDir, 'stolen'), type);
        break;
      } catch {
        // try the next link type, or skip when this account may not create links
      }
    }
    if (!fs.existsSync(path.join(skillsDir, 'stolen'))) {
      t.skip('this account may not create links');
      return;
    }
    const { dry } = dryRunAndApply(fixtureArgs(fx, '--include-repos'));
    assert.match(messages(dry.compatibility_warnings, 'skill_symlink'), /external\/escaping symlink/);
    assert.equal(
      fs.existsSync(path.join(fx.repoNormal, '.agents', 'plugins', 'claude-project', 'skills', 'stolen')),
      false
    );
  });
});
