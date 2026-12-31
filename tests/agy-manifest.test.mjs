import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { REPO_ROOT } from './helpers/agy-harness.mjs';

// ---------------------------------------------------------------------------
// 1. Plugin manifest & strict Agent Skills spec compliance checks
// ---------------------------------------------------------------------------
function parseSkillFrontmatter(rawMarkdown, fileLabel) {
  const text = rawMarkdown.replace(/^\uFEFF/, '');
  const m = text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  assert.ok(m, `${fileLabel}: missing YAML frontmatter block`);
  const fmLines = m[1].split(/\r?\n/);
  const keys = [];
  const entries = new Map();
  let curKey = null;

  for (const line of fmLines) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const topMatch = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (topMatch) {
      curKey = topMatch[1];
      assert.equal(entries.has(curKey), false, `${fileLabel}: duplicate frontmatter key "${curKey}"`);
      keys.push(curKey);
      entries.set(curKey, { inline: topMatch[2].trim(), children: [] });
    } else if (curKey !== null && /^[ \t]+/.test(line)) {
      entries.get(curKey).children.push(line);
    } else {
      assert.fail(`${fileLabel}: malformed frontmatter line: ${line}`);
    }
  }

  const getScalarString = (key) => {
    const rec = entries.get(key);
    if (!rec) return null;
    const isList = rec.inline === '' && rec.children.some((c) => /^\s*-\s+/.test(c));
    if (isList) return { isList: true, value: null };
    if (rec.inline === '>' || rec.inline === '|') {
      const joined = rec.children.map((c) => c.trim()).filter(Boolean).join(rec.inline === '|' ? '\n' : ' ');
      return { isList: false, value: joined };
    }
    let val = rec.inline;
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (rec.children.length > 0 && !rec.children.some((c) => /^\s*[A-Za-z0-9_-]+\s*:/.test(c))) {
      val = `${val} ${rec.children.map((c) => c.trim()).join(' ')}`.trim();
    }
    return { isList: false, value: val };
  };

  return { keys, entries, getScalarString, body: text.slice(m[0].length) };
}

test('1. Plugin manifest, portable skill fields, native migration lock, and clean repository layout', () => {
  const pluginDir = path.join(REPO_ROOT, '.claude-plugin');
  const pluginEntries = fs.readdirSync(pluginDir).sort();
  assert.ok(pluginEntries.includes('plugin.json'), '.claude-plugin/ must contain plugin.json');
  for (const entry of pluginEntries) {
    assert.ok(
      entry === 'plugin.json' || entry === 'icon.png' || entry === 'marketplace.json' || entry === 'types',
      `.claude-plugin/ must contain only plugin.json, icon.png, optional marketplace.json, and Claude-generated types/, found: ${entry}`,
    );
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'agy');
  assert.equal(manifest.displayName, 'Antigravity (AGY)');
  assert.equal(manifest.repository, 'https://github.com/developingchet/claude-agy');
  assert.deepEqual(manifest.network?.hosts, []);
  const marketplace = JSON.parse(fs.readFileSync(path.join(pluginDir, 'marketplace.json'), 'utf8'));
  assert.ok(marketplace.plugins.some((p) => p.name === 'agy' && p.source === './'));
  assert.equal(typeof manifest.version, 'string');
  assert.equal(typeof manifest.description, 'string');
  assert.equal(manifest.icon, './.claude-plugin/icon.png');
  assert.equal(manifest.types, './types/index.d.ts');
  // Strict manifest validation refuses empty option labels, so default_effort keeps
  // only a free-form default; the allowed levels are documented in title/description.
  assert.equal(manifest.userConfig?.default_effort?.options, undefined);
  assert.equal(manifest.userConfig?.default_effort?.default, '');
  assert.deepEqual(manifest.userConfig?.default_transport?.options, ['stream-json', 'acp']);
  assert.deepEqual(manifest.userConfig?.sync_claude_permissions?.options, ['off', 'deny-ask', 'all']);

  const typesPath = path.join(REPO_ROOT, 'types', 'index.d.ts');
  assert.equal(fs.existsSync(typesPath), true, 'types/index.d.ts must exist');
  const typesSrc = fs.readFileSync(typesPath, 'utf8');
  assert.match(typesSrc, /declare\s+module\s+['"]claude-code['"]/);
  assert.match(typesSrc, /interface\s+PluginState\s*\{[\s\S]*?\bagy\s*:\s*\{[\s\S]*?\bruns\s*:/);

  const skillsRoot = path.join(REPO_ROOT, 'skills');
  const skillDirs = fs
    .readdirSync(skillsRoot, { withFileTypes: true })
    .filter((ent) => ent.isDirectory())
    .map((ent) => ent.name)
    .sort();
  assert.ok(skillDirs.includes('delegate'), 'skills/delegate must exist');
  assert.ok(skillDirs.includes('migrate'), 'skills/migrate must exist');

  const OFFICIAL_SPEC_KEYS = new Set([
    'name',
    'description',
    'license',
    'compatibility',
    'metadata',
    'allowed-tools',
  ]);

  for (const skillDirName of skillDirs) {
    const skillDir = path.join(skillsRoot, skillDirName);
    const skillPath = path.join(skillDir, 'SKILL.md');
    assert.equal(fs.existsSync(skillPath), true, `Missing SKILL.md in skills/${skillDirName}`);
    const skillText = fs.readFileSync(skillPath, 'utf8');
    const lines = skillText.split(/\r?\n/);
    assert.ok(lines.length < 500, `skills/${skillDirName}/SKILL.md must be <500 lines (got ${lines.length})`);

    const fm = parseSkillFrontmatter(skillText, `skills/${skillDirName}/SKILL.md`);

    if (skillDirName === 'migrate') {
      assert.equal(fm.getScalarString('disable-model-invocation')?.value, 'true');
    }
    for (const key of fm.keys) {
      if (skillDirName === 'migrate' && key === 'disable-model-invocation') continue;
      assert.ok(
        OFFICIAL_SPEC_KEYS.has(key),
        `skills/${skillDirName}/SKILL.md contains non-spec frontmatter key "${key}" (allowed: ${[...OFFICIAL_SPEC_KEYS].join(', ')})`,
      );
    }

    // name validation
    const nameField = fm.getScalarString('name');
    assert.ok(nameField && !nameField.isList && nameField.value, `skills/${skillDirName}/SKILL.md must specify string "name"`);
    assert.equal(nameField.value, skillDirName, `skills/${skillDirName}/SKILL.md name must match directory`);
    assert.ok(nameField.value.length <= 64, `skills/${skillDirName}/SKILL.md name must be <= 64 chars`);
    assert.match(nameField.value, /^[a-z0-9-]+$/, `skills/${skillDirName}/SKILL.md name must be lowercase [a-z0-9-]`);
    assert.ok(
      !nameField.value.startsWith('-') && !nameField.value.endsWith('-') && !nameField.value.includes('--'),
      `skills/${skillDirName}/SKILL.md name must not have leading, trailing, or double hyphens`,
    );

    // description validation (1-1024 chars)
    const descField = fm.getScalarString('description');
    assert.ok(descField && !descField.isList && typeof descField.value === 'string', `skills/${skillDirName}/SKILL.md must specify string "description"`);
    assert.ok(
      descField.value.length >= 1 && descField.value.length <= 1024,
      `skills/${skillDirName}/SKILL.md description must be 1-1024 chars (got ${descField.value.length})`,
    );

    // compatibility validation (1-500 chars)
    const compatField = fm.getScalarString('compatibility');
    assert.ok(compatField && !compatField.isList && typeof compatField.value === 'string', `skills/${skillDirName}/SKILL.md must specify string "compatibility"`);
    assert.ok(
      compatField.value.length >= 1 && compatField.value.length <= 500,
      `skills/${skillDirName}/SKILL.md compatibility must be 1-500 chars (got ${compatField.value.length})`,
    );

    // allowed-tools is optional; when present it must be a space-delimited string.
    const allowedField = fm.getScalarString('allowed-tools');
    if (allowedField) {
      assert.equal(allowedField.isList, false, `skills/${skillDirName}/SKILL.md "allowed-tools" must be a space-delimited string, not a YAML list`);
      assert.ok(
        typeof allowedField.value === 'string' && allowedField.value.trim().length > 0,
        `skills/${skillDirName}/SKILL.md "allowed-tools" must be a non-empty string`,
      );
    }

    // Every relative references/... markdown link must exist on disk
    const refLinkRe = /\[[^\]]*\]\((references\/[^)#\s]+)(?:#[^)\s]*)?\)/g;
    let refMatch;
    while ((refMatch = refLinkRe.exec(skillText)) !== null) {
      const targetRef = path.resolve(skillDir, refMatch[1]);
      assert.equal(
        fs.existsSync(targetRef),
        true,
        `skills/${skillDirName}/SKILL.md links to missing reference file: ${refMatch[1]}`,
      );
    }

    // Official 1st-party Antigravity, Claude Code, and Agent Skills docs must be linked
    assert.match(skillText, /https:\/\/antigravity\.google\/docs\b/i, `skills/${skillDirName}/SKILL.md must link official Antigravity docs`);
    assert.match(skillText, /https:\/\/code\.claude\.com\/docs\b/i, `skills/${skillDirName}/SKILL.md must link official Claude Code docs`);
    assert.match(skillText, /https:\/\/agentskills\.io\/specification\b/i, `skills/${skillDirName}/SKILL.md must link official Agent Skills specification`);
  }

  // Delegate-specific runtime contract checks
  const delegateSkillText = fs.readFileSync(path.join(skillsRoot, 'delegate', 'SKILL.md'), 'utf8');
  assert.ok(
    delegateSkillText.includes('${CLAUDE_PLUGIN_ROOT}/scripts/agy.mjs'),
    'skills/delegate/SKILL.md must reference ${CLAUDE_PLUGIN_ROOT}/scripts/agy.mjs',
  );

  // Ensure --dangerously-skip-permissions is never instructed in fenced code blocks
  // and any prose mention explicitly forbids it.
  const fencedBlocks = delegateSkillText.match(/```[\s\S]*?```/g) ?? [];
  for (const block of fencedBlocks) {
    assert.ok(
      !block.includes('--dangerously-skip-permissions'),
      'SKILL.md code blocks must never instruct --dangerously-skip-permissions',
    );
  }
  for (const line of delegateSkillText.split(/\r?\n/)) {
    if (line.includes('--dangerously-skip-permissions')) {
      assert.match(
        line,
        /\bnever\b|\bdo not\b|\bforbid/i,
        `Any mention of --dangerously-skip-permissions must be an explicit prohibition: ${line}`,
      );
    }
  }

  // Validate Claude Code Mod hooks layout (dynamic $.agent.register only — zero static agents/)
  const hooksDir = path.join(REPO_ROOT, 'hooks');
  assert.equal(fs.existsSync(hooksDir), true, 'hooks/ directory must exist for Claude Code Mod');
  const hooksJsonPath = path.join(hooksDir, 'hooks.json');
  const registerMjsPath = path.join(hooksDir, 'register.mjs');
  assert.equal(fs.existsSync(hooksJsonPath), true, 'hooks/hooks.json must exist');
  assert.equal(fs.existsSync(registerMjsPath), true, 'hooks/register.mjs must exist');
  const hooksJson = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
  assert.deepEqual(hooksJson, { modules: ['./register.mjs'] }, 'hooks/hooks.json must declare only ["./register.mjs"]');

  for (const forbidden of ['agents', '.mcp.json', 'node_modules']) {
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, forbidden)),
      false,
      `${forbidden} must not exist in plugin repository`,
    );
  }
});

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FORBIDDEN_PNG_CHUNKS = new Set(['tEXt', 'iTXt', 'zTXt', 'eXIf', 'tIME', 'oFFs']);
const FORBIDDEN_WEBP_CHUNKS = new Set(['EXIF', 'XMP ']);

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function parsePngChunks(buf) {
  assert.ok(buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG), 'invalid PNG signature');
  const chunks = [];
  let off = 8;
  while (off < buf.length) {
    assert.ok(off + 12 <= buf.length, `truncated PNG chunk header at ${off}`);
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    const end = off + 12 + len;
    assert.ok(end <= buf.length, `truncated PNG chunk "${type}" at ${off}`);
    chunks.push({ type, raw: buf.subarray(off, end) });
    off = end;
    if (type === 'IEND') break;
  }
  assert.equal(off, buf.length, 'unexpected trailing bytes after PNG IEND');
  assert.equal(chunks[chunks.length - 1]?.type, 'IEND', 'missing PNG IEND chunk');
  return chunks;
}

function injectPngTextChunk(buf, keyword, value) {
  const chunks = parsePngChunks(buf);
  const typeBuf = Buffer.from('tEXt', 'ascii');
  const data = Buffer.from(`${keyword}\0${value}`, 'latin1');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  const injected = Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  const iend = chunks.pop();
  return Buffer.concat([PNG_SIG, ...chunks.map((c) => c.raw), injected, iend.raw]);
}

test('2. Packaged image assets contain no embedded metadata chunks', () => {
  const iconBuf = fs.readFileSync(path.join(REPO_ROOT, '.claude-plugin', 'icon.png'));
  const iconChunks = parsePngChunks(iconBuf);
  const forbiddenIconChunks = iconChunks.map((c) => c.type).filter((t) => FORBIDDEN_PNG_CHUNKS.has(t));
  assert.deepEqual(forbiddenIconChunks, [], `icon.png contains forbidden metadata chunks: ${forbiddenIconChunks.join(', ')}`);

  const logoPath = path.join(REPO_ROOT, '.github', 'logo.webp');
  const logoBuf = fs.readFileSync(logoPath);
  assert.ok(
    logoBuf.length >= 12 &&
      logoBuf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      logoBuf.subarray(8, 12).toString('ascii') === 'WEBP',
    'logo.webp must have a valid RIFF/WEBP header',
  );
  const logoChunks = [];
  let off = 12;
  while (off < logoBuf.length) {
    assert.ok(off + 8 <= logoBuf.length, `truncated WebP chunk header at ${off}`);
    const fourcc = logoBuf.subarray(off, off + 4).toString('ascii');
    const size = logoBuf.readUInt32LE(off + 4);
    const next = off + 8 + size + (size % 2);
    assert.ok(next <= logoBuf.length, `truncated WebP chunk "${fourcc}" at ${off}`);
    logoChunks.push(fourcc);
    off = next;
  }
  const forbiddenLogoChunks = logoChunks.filter((t) => FORBIDDEN_WEBP_CHUNKS.has(t));
  assert.deepEqual(forbiddenLogoChunks, [], `logo.webp contains forbidden metadata chunks: ${forbiddenLogoChunks.join(', ')}`);

  // Verify scripts/validate-manifest.mjs rejects a PNG carrying an injected tEXt chunk
  // and accepts the clean stripped copy.
  const validatorPath = path.join(REPO_ROOT, 'scripts', 'validate-manifest.mjs');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-manifest-img-'));
  try {
    const tmpPluginDir = path.join(tmpRoot, '.claude-plugin');
    fs.mkdirSync(tmpPluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpPluginDir, 'plugin.json'),
      JSON.stringify({
        name: 'agy',
        version: '0.0.1',
        description: 'Minimal plugin fixture for image metadata validation.',
        icon: './.claude-plugin/icon.png',
      }),
      'utf8',
    );
    const tmpIconPath = path.join(tmpPluginDir, 'icon.png');
    fs.writeFileSync(tmpIconPath, injectPngTextChunk(iconBuf, 'File', '/home/dev/project/icon.blend'));
    const bad = spawnSync(process.execPath, [validatorPath, tmpRoot], { encoding: 'utf8' });
    assert.equal(bad.status, 1, `expected validator failure for tEXt chunk, got ${bad.status}: ${bad.stdout}${bad.stderr}`);
    assert.match(bad.stderr, /forbidden PNG metadata chunk "tEXt"/);

    fs.writeFileSync(tmpIconPath, iconBuf);
    const good = spawnSync(process.execPath, [validatorPath, tmpRoot], { encoding: 'utf8' });
    assert.equal(good.status, 0, `expected validator pass for clean icon, got ${good.status}: ${good.stdout}${good.stderr}`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
