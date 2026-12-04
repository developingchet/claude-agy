import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agy-migration-demo-'));
const home = path.join(root, 'home');
const claude = path.join(home, '.claude');
const geminiConfig = path.join(root, 'gemini', 'config');
const geminiSettings = path.join(root, 'gemini', 'antigravity-cli', 'settings.json');

fs.mkdirSync(path.join(claude, 'skills', 'demo-probe'), { recursive: true });
fs.mkdirSync(path.join(claude, 'commands'), { recursive: true });
fs.mkdirSync(path.join(claude, 'rules'), { recursive: true });
fs.mkdirSync(geminiConfig, { recursive: true });
fs.mkdirSync(path.dirname(geminiSettings), { recursive: true });

fs.writeFileSync(
  path.join(claude, 'skills', 'demo-probe', 'SKILL.md'),
  [
    '---',
    'name: demo-probe',
    'description: Reply with DEMO-SKILL-OK when invoked in a migration recording.',
    'license: MIT',
    '---',
    '',
    'Reply with exactly `DEMO-SKILL-OK` and nothing else.',
    '',
  ].join('\n'),
  'utf8',
);
fs.writeFileSync(
  path.join(claude, 'commands', 'demo-command.md'),
  [
    '---',
    'description: Reply with DEMO-COMMAND-OK when invoked in a migration recording.',
    '---',
    '',
    'Reply with exactly `DEMO-COMMAND-OK` and nothing else.',
    '',
  ].join('\n'),
  'utf8',
);
fs.writeFileSync(
  path.join(claude, 'rules', 'demo-rule.md'),
  'Treat `DEMO-RULE-OK` as the marker for this recording.\n',
  'utf8',
);
fs.writeFileSync(
  path.join(claude, 'CLAUDE.md'),
  '# Demo memory\n\nThe marker `DEMO-MEMORY-OK` confirms this file was migrated.\n',
  'utf8',
);
fs.writeFileSync(
  path.join(claude, 'settings.json'),
  `${JSON.stringify({ permissions: { deny: ['Bash(echo DEMO-DENY *)'], ask: ['Bash(git push *)'] } }, null, 2)}\n`,
  'utf8',
);
fs.writeFileSync(geminiSettings, '{}\n', 'utf8');

console.log(JSON.stringify({
  root,
  home,
  gemini_config: geminiConfig,
  gemini_settings: geminiSettings,
}, null, 2));
