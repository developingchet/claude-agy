/**
 * Generates DESKTOP_PERMISSIONS_GUIDE.md beside MIGRATION_NOTES.md: automatic
 * synced PreToolUse guard setup, bare-target copy-paste lists matching the
 * Antigravity desktop UI (Settings > Permissions), canonical CLI settings.json
 * JSON blocks, and a static `--sync` diff. The migration never writes
 * undocumented desktop app storage, and the generated file never embeds live
 * AGY settings or live hooks.json state so editing those never reports drift.
 */

import { PERMISSION_GUARD_HOOK_ID } from './constants.mjs';

const DESKTOP_UI_SECTIONS = Object.freeze([
  { action: 'read_file', title: 'Tool permissions > File access rules > File reads' },
  { action: 'write_file', title: 'Tool permissions > File access rules > File writes' },
  { action: 'command', title: 'Tool permissions > Terminal commands' },
  { action: 'mcp', title: 'Tool permissions > MCP tools' },
  { action: 'read_url', title: 'Network access rules > Read URLs' },
]);

/**
 * @param {string} bucket
 * @param {string[]} rules
 */
function ruleFence(bucket, rules) {
  if (!Array.isArray(rules) || rules.length === 0) {
    return [`_No ${bucket} rules were translated._`, ''];
  }
  return ['```text', ...rules, '```', ''];
}

/**
 * Extract `{ action, target }` from canonical `action(target)` syntax so the
 * Desktop UI section lists bare targets (as Antigravity App requires).
 * @param {string} rule
 * @returns {{ action: string, target: string } | null}
 */
function splitAgyRule(rule) {
  if (typeof rule !== 'string') return null;
  const match = /^([a-z_]+)\(([\s\S]*)\)$/.exec(rule.trim());
  if (!match) return null;
  return { action: match[1], target: match[2] };
}

/**
 * @param {{ allow?: string[], ask?: string[], deny?: string[] }} target
 */
function buildDesktopUiTargetSections(target) {
  /** @type {Record<string, { allow: string[], ask: string[], deny: string[] }>} */
  const grouped = {};
  for (const section of DESKTOP_UI_SECTIONS) {
    grouped[section.action] = { allow: [], ask: [], deny: [] };
  }
  for (const bucket of /** @type {const} */ (['allow', 'ask', 'deny'])) {
    for (const rule of Array.isArray(target[bucket]) ? target[bucket] : []) {
      const parsed = splitAgyRule(rule);
      if (parsed && grouped[parsed.action]) {
        grouped[parsed.action][bucket].push(parsed.target);
      }
    }
  }
  /** @type {string[]} */
  const out = [];
  for (const section of DESKTOP_UI_SECTIONS) {
    const buckets = grouped[section.action];
    const total = buckets.allow.length + buckets.ask.length + buckets.deny.length;
    if (total === 0) continue;
    out.push(`### ${section.title}`, '');
    for (const bucket of /** @type {const} */ (['allow', 'ask', 'deny'])) {
      if (buckets[bucket].length === 0) continue;
      out.push(`**${bucket[0].toUpperCase()}${bucket.slice(1)}:**`, '');
      out.push('```text', ...buckets[bucket], '```', '');
    }
  }
  return out;
}

/**
 * @param {{
 *   target: { allow: string[], ask: string[], deny: string[] },
 *   proposed: Record<string, any>,
 *   settingsPath: string,
 *   guardStaged?: boolean,
 *   enableGuardCommand?: string,
 * }} input
 */
export function buildDesktopPermissionsGuideMarkdown(input) {
  const {
    target,
    proposed,
    settingsPath,
    guardStaged = false,
    enableGuardCommand = `node scripts/migrate.mjs --enable-hooks ${PERMISSION_GUARD_HOOK_ID} --smoke-test`,
  } = input;
  const projectAllow = Array.isArray(proposed.project_allow_review_only) ? proposed.project_allow_review_only : [];
  const unconvertible = Array.isArray(proposed.unconvertible) ? proposed.unconvertible : [];
  const managed = proposed.managed_read_only;

  const jsonBlock = `${JSON.stringify({
    permissions: {
      allow: target.allow || [],
      ask: target.ask || [],
      deny: target.deny || [],
    },
  }, null, 2)}\n`;

  const lines = [
    '# Antigravity Desktop Permissions Guide',
    '',
    'Generated beside `MIGRATION_NOTES.md` from the translated Claude Code permission rules.',
    'The migration never writes Antigravity desktop app storage. Antigravity App and Antigravity CLI',
    'store UI rules separately and use different input formats. Permission precedence is',
    '**deny > ask > allow**, and unparseable rules are ignored.',
    '',
  ];

  if (guardStaged) {
    lines.push(
      '## Automatic Desktop + CLI sync (recommended)',
      '',
      'To enforce Claude Code `deny` and `ask` rules identically in **both Antigravity Desktop and',
      'Antigravity CLI** (including wildcard file globs and Windows UNC/WSL paths that native AGY file',
      'rules do not match), this migration stages:',
      '',
      '- `permission-guard.mjs` — standalone `PreToolUse` evaluator (returns only `deny`, `ask`, or `{}`).',
      '- `permission-guard.json` — compiled `deny`/`ask` rules updated automatically on every `migrate.mjs --sync`.',
      `- \`permissions-hooks.proposed.json\` — disabled \`${PERMISSION_GUARD_HOOK_ID}\` hook proposal.`,
      '',
      'Activate once after review (dry-run first, then `--apply --plan-id <id>`):',
      '',
      '```bash',
      enableGuardCommand,
      '```',
      '',
      'After activation, future `migrate.mjs --sync --apply` runs keep `permission-guard.json` up to date',
      'without re-enabling the hook. Honest boundaries: the guard enforces `deny`/`ask` rules at tool-call',
      'time (it does not populate the Desktop Settings UI list), never returns `allow` or `auto_approve`,',
      'and AGY fails open if `node` cannot start the hook process.',
      '',
    );
  }

  lines.push(
    '## Antigravity desktop app (manual)',
    '',
    '1. Open **Settings > Permissions** (earlier versions: **Settings > General > Global Permissions**).',
    '2. Open the matching sub-page (**Tool permissions > File access rules > File reads / File writes**,',
    '   **Tool permissions > Terminal commands**, **Tool permissions > MCP tools**, or',
    '   **Network access rules > Read URLs**).',
    '3. Click **Add**, select **Allow**, **Ask**, or **Deny**, and paste **only the bare target value**',
    '   inside the parentheses (for example `git` or `linter/*` — **not** `command(git)` or `mcp(linter/*)`).',
    '4. For one workspace, override the preset or add project rules under **Settings > Projects**.',
    '   Rules shared across surfaces live in the **Shared** scope of CLI `/permissions`.',
    '',
    ...buildDesktopUiTargetSections(target),
    '## CLI / headless settings.json (copy-paste)',
    '',
    `For the Antigravity CLI and headless runs, copy this block into \`${settingsPath}\` under the top-level \`permissions\` key.`,
    'The desktop app does not read this file as its permission store; use the automatic guard or the bare-target UI lists above.',
    '',
    '```json',
    jsonBlock.trimEnd(),
    '```',
    '',
    '## Copy-paste rule lists (canonical CLI `action(target)`)',
    '',
    'Use these canonical rules in CLI `/permissions` or `settings.json`, or use the bare-target sections above for the Desktop UI.',
    '',
    '### Allow',
    '',
    ...ruleFence('allow', target.allow),
    '### Ask',
    '',
    ...ruleFence('ask', target.ask),
    '### Deny',
    '',
    ...ruleFence('deny', target.deny),
  );

  if (projectAllow.length > 0) {
    lines.push(
      '## Project-only allow rules (not global)',
      '',
      'These allow rules came only from repository settings and are not part of the global copy-paste block.',
      'Apply them per project under **Settings > Projects** or in that project\'s scope after review.',
      '',
      ...ruleFence('project allow', projectAllow),
    );
  }

  if (unconvertible.length > 0) {
    lines.push('## Refused or unconvertible rules', '');
    for (const item of unconvertible) {
      lines.push(`- [\`${item.bucket}\`] \`${item.rule}\` — ${item.reason}`);
    }
    lines.push('');
  }

  if (managed && typeof managed === 'object') {
    lines.push(
      '## Managed settings (read-only)',
      '',
      'Claude Code managed rules are never merged user-wide. Configure equivalent Antigravity policy',
      'for the organization under the Shared or managed scope.',
      '',
    );
  }

  lines.push(
    '## `--sync` diff',
    '',
    'The translated rules are listed below as `+` additions. `migrate.mjs --sync --check` compares',
    `them live with \`${settingsPath}\`, and \`migrate.mjs --sync\` regenerates this guide when the`,
    'Claude Code rules change. Editing AGY settings or `hooks.json` directly does not alter this file or report drift.',
    '',
  );
  for (const bucket of ['allow', 'ask', 'deny']) {
    lines.push(`### ${bucket}`, '');
    const rules = Array.isArray(target[bucket]) ? target[bucket] : [];
    if (rules.length === 0) {
      lines.push('_No rules._');
    } else {
      lines.push('```diff', ...rules.map(/** @param {string} rule */ (rule) => `+ ${rule}`), '```');
    }
    lines.push('');
  }

  return `${lines.join('\n')}`;
}
