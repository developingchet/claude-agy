/**
 * Builds the `permission-guard.json` rules file and the disabled
 * `permissions-hooks.proposed.json` proposal so Claude Code `deny` and `ask`
 * rules (including wildcard file globs and Windows UNC/WSL paths) enforce
 * identically in Antigravity Desktop and Antigravity CLI.
 */

import { compileForAgy } from '../policy/compile-agy.mjs';
import { resolveRulePath } from '../policy/paths.mjs';
import { parseClaudeRule } from '../policy/rules.mjs';
import { PERMISSION_GUARD_HOOK_ID } from './constants.mjs';

export const PERMISSION_GUARD_MATCHER =
  '^(?:run_command|read_file|write_file|edit_file|grep_search|find_by_name|list_dir|read_url_content|search_web|invoke_subagent|call_mcp_tool)$';

/**
 * Compile one Claude rule list (`deny` or `ask`) into deterministic
 * `permission-guard.json` rule entries.
 * @param {string[]} rawList
 * @param {'deny' | 'ask'} list
 * @param {Map<string, Array<{ ctx: Record<string, any> | null, scope: string }>>} permissionContexts
 * @param {'win32' | 'posix'} platform
 * @returns {Array<Record<string, any>>}
 */
function compileGuardList(rawList, list, permissionContexts, platform) {
  /** @type {Array<Record<string, any>>} */
  const out = [];
  const seen = new Set();
  const pushUnique = (/** @type {Record<string, any>} */ entry) => {
    const key = JSON.stringify(entry);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(entry);
  };

  for (const rawRule of rawList) {
    const parsed = parseClaudeRule(rawRule, { list });
    if (parsed.errors.length > 0) continue;

    if (parsed.kind === 'path') {
      if (!parsed.fileTool) continue;
      if (parsed.bare || !parsed.path) {
        pushUnique({ kind: 'path', tool: parsed.fileTool, bare: true, source: rawRule });
        continue;
      }
      if (parsed.path.negated) continue;
      const bases = permissionContexts.get(`${list}\0${rawRule}`) || [{ ctx: null, scope: 'user' }];
      for (const base of bases) {
        /** @type {import('../policy/paths.mjs').PathContext} */
        const ctx = { ...(base.ctx || {}), platform };
        if (parsed.path.anchor === 'cwd' && !ctx.cwd) {
          pushUnique({
            kind: 'path',
            tool: parsed.fileTool,
            anchor: 'cwd',
            pattern: parsed.path.pattern,
            explicitDot: parsed.path.explicitDot,
            source: rawRule,
          });
          continue;
        }
        const resolved = resolveRulePath(parsed.path, list, ctx);
        if (resolved.error || !resolved.glob) continue;
        pushUnique({
          kind: 'path',
          tool: parsed.fileTool,
          glob: resolved.glob,
          source: rawRule,
        });
      }
      continue;
    }

    if (parsed.kind === 'command') {
      if (parsed.bare) {
        pushUnique({ kind: 'command', bare: true, source: rawRule });
        continue;
      }
      const compiled = compileForAgy(parsed, { list, platform });
      const regexes = compiled.ok
        ? compiled.agyRules
          .filter((r) => r.startsWith('command(regex:') && r.endsWith(')'))
          .map((r) => r.slice('command(regex:'.length, -1))
        : [];
      if (regexes.length > 0) {
        pushUnique({ kind: 'command', regexes, source: rawRule });
      } else {
        pushUnique({
          kind: 'command',
          wild: parsed.specifier || '',
          ...(parsed.shell === 'powershell' ? { caseInsensitive: true } : {}),
          source: rawRule,
        });
      }
      continue;
    }

    if (parsed.kind === 'mcp' && parsed.mcp) {
      const pattern = parsed.mcp.tool === null
        ? (parsed.source.endsWith('*') ? parsed.source : `${parsed.source}__*`)
        : parsed.source;
      pushUnique({ kind: 'mcp', pattern, source: rawRule });
      continue;
    }

    if (parsed.kind === 'domain') {
      pushUnique({
        kind: 'domain',
        bare: parsed.bare,
        ...(parsed.domain ? { domain: parsed.domain } : {}),
        source: rawRule,
      });
      continue;
    }

    if (parsed.kind === 'tool' && parsed.tool) {
      pushUnique({
        kind: 'tool',
        tool: parsed.tool,
        ...(parsed.bare ? { bare: true } : {}),
        source: rawRule,
      });
    }
  }

  return out.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

/**
 * Build the `permission-guard.json` configuration document.
 * @param {{
 *   askRules: string[],
 *   denyRules: string[],
 *   permissionContexts: Map<string, Array<{ ctx: Record<string, any> | null, scope: string }>>,
 *   serverPrefixMap?: Record<string, string> | null,
 *   platform?: string,
 * }} input
 */
export function buildPermissionGuardConfig(input) {
  const platform = (input.platform || process.platform) === 'win32' ? 'win32' : 'posix';
  const rawPrefixMap = input.serverPrefixMap && typeof input.serverPrefixMap === 'object'
    ? input.serverPrefixMap
    : { 'claude-user_': '' };
  /** @type {Record<string, string>} */
  const serverPrefixMap = {};
  for (const key of Object.keys(rawPrefixMap).sort()) {
    serverPrefixMap[key] = rawPrefixMap[key];
  }
  return {
    version: 1,
    platform,
    server_prefix_map: serverPrefixMap,
    deny: compileGuardList(input.denyRules, 'deny', input.permissionContexts, platform),
    ask: compileGuardList(input.askRules, 'ask', input.permissionContexts, platform),
  };
}

/**
 * Build the disabled `permissions-hooks.proposed.json` proposal activating
 * `permission-guard.mjs` across Antigravity Desktop and Antigravity CLI.
 */
export function buildPermissionGuardHooksDoc() {
  return {
    _warning:
      'DISABLED PROPOSAL ONLY. Enable with `migrate.mjs --enable-hooks claude-user-permissions --smoke-test` to enforce synced Claude deny and ask permission rules (including wildcard file globs) in both Antigravity Desktop and Antigravity CLI.',
    [PERMISSION_GUARD_HOOK_ID]: {
      enabled: false,
      PreToolUse: [
        {
          matcher: PERMISSION_GUARD_MATCHER,
          hooks: [
            {
              type: 'command',
              command: 'node ./permission-guard.mjs --rules ./permission-guard.json',
              timeout: 10,
            },
          ],
        },
      ],
    },
  };
}
