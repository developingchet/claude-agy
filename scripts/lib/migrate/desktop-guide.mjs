/**
 * Generates DESKTOP_PERMISSIONS_GUIDE.md beside MIGRATION_NOTES.md: copy-paste
 * blocks for Antigravity desktop and CLI permissions, plus a sync diff against
 * the current AGY CLI settings. The desktop app stores its own permissions
 * through its UI; this migration never writes undocumented desktop storage.
 */

/**
 * @param {Record<string, any>} target  global rules a merge would add (allow is user-only)
 * @param {{ allow: string[], ask: string[], deny: string[] } | null} existing  current AGY CLI settings permissions
 */
export function diffPermissionSettings(target, existing) {
  const buckets = ['allow', 'ask', 'deny'];
  const result = {};
  for (const bucket of buckets) {
    const wanted = Array.isArray(target[bucket]) ? target[bucket] : [];
    const have = existing && Array.isArray(existing[bucket]) ? existing[bucket] : [];
    const haveSet = new Set(have);
    const wantedSet = new Set(wanted);
    result[bucket] = {
      added: wanted.filter((rule) => !haveSet.has(rule)),
      present: wanted.filter((rule) => haveSet.has(rule)),
      existing_only: have.filter((rule) => !wantedSet.has(rule)),
    };
  }
  return result;
}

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
 * @param {{
 *   target: { allow: string[], ask: string[], deny: string[] },
 *   proposed: Record<string, any>,
 *   existing: { allow: string[], ask: string[], deny: string[] } | null,
 *   settingsPath: string,
 *   existingSettingsPresent: boolean,
 * }} input
 */
export function buildDesktopPermissionsGuideMarkdown(input) {
  const { target, proposed, existing, settingsPath, existingSettingsPresent } = input;
  const diff = diffPermissionSettings(target, existing);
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
    'The migration never writes Antigravity desktop app storage. Add rules in the desktop app UI,',
    'or paste the JSON block below into the documented CLI settings file. Permission precedence is',
    '**deny > ask > allow**, and unparseable rules are ignored.',
    '',
    '## Antigravity desktop app (manual)',
    '',
    '1. Open **Settings > General > Global Permissions** to review the **Permission Preset** and add',
    '   fine-grained **allow**, **ask** and **deny** rules. Add one `action(target)` rule per entry.',
    '2. For one workspace, override the preset or add project rules under **Settings > Projects**.',
    '   New projects inherit global settings until overridden.',
    '3. Rules shared with the CLI and other Antigravity surfaces live in the **Shared** scope, reachable',
    '   with the CLI `/permissions` command (scopes: Project, Shared, Global).',
    '',
    '## CLI / headless settings.json (copy-paste)',
    '',
    `For the Antigravity CLI and headless runs, copy this block into \`${settingsPath}\` under the top-level \`permissions\` key.`,
    'The desktop app does not read this file as its permission store; use the UI or Shared scope above.',
    '',
    '```json',
    jsonBlock.trimEnd(),
    '```',
    '',
    '## Copy-paste rule lists',
    '',
    'Paste these rules one at a time into the desktop UI or `/permissions`, or use the JSON block above for the CLI.',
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
  ];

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
    `This diff compares the migrated rules with the current \`${settingsPath}\`.`,
    existingSettingsPresent
      ? '`+` rules are missing there and would be added by a permission merge; `=` already match;'
      : 'That settings file is missing or unreadable, so every migrated rule is `+`;',
    'unmarked lines are existing AGY rules the migration does not own and never removes.',
    'Run `migrate.mjs --sync --check` for the drift summary and `migrate.mjs --sync` to regenerate this',
    'guide when Claude Code permissions change.',
    '',
  );
  for (const bucket of ['allow', 'ask', 'deny']) {
    lines.push(`### ${bucket}`, '');
    const section = diff[bucket];
    const rendered = [
      ...section.added.map(/** @param {string} rule */ (rule) => `+ ${rule}`),
      ...section.present.map(/** @param {string} rule */ (rule) => `= ${rule}`),
      ...section.existing_only.map(/** @param {string} rule */ (rule) => `  ${rule}`),
    ];
    if (rendered.length === 0) {
      lines.push('_No rules._');
    } else {
      lines.push('```diff', ...rendered, '```');
    }
    lines.push('');
  }

  return `${lines.join('\n')}`;
}
