/**
 * Translation of Claude Code MCP server definitions into AGY mcp_config.json entries.
 */

import path from 'node:path';

import {
  AGY_PLUGIN_ROOT_TOKEN,
  CLAUDE_PLUGIN_ROOT_TOKEN,
  SECRET_KEY_PATTERN,
} from './constants.mjs';
import { normalizePathForCompare } from './fs-utils.mjs';

function deepReplaceString(value, search, replacement) {
  if (typeof value === 'string') {
    return value.replaceAll(search, replacement);
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepReplaceString(item, search, replacement));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = deepReplaceString(v, search, replacement);
    }
    return out;
  }
  return value;
}

function findClaudeEnvVars(value, found = new Set()) {
  if (typeof value === 'string') {
    const matches = value.match(/\$\{CLAUDE_[A-Za-z0-9_]*\}/g);
    if (matches) {
      for (const m of matches) found.add(m);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) findClaudeEnvVars(item, found);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) findClaudeEnvVars(v, found);
  }
  return [...found];
}

export function transformMcpServer(name, rawConfig, sourceLabel, ctx, options = {}) {
  const { existingAgyServerNames, warnings, youCheck } = ctx;
  const { rewritePluginRoot = false, destination = 'the migrated MCP configuration' } = options;

  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    warnings.push({
      category: 'mcp',
      target: `${name} (${sourceLabel})`,
      message: 'Skipping malformed MCP server definition (expected object).',
    });
    return null;
  }

  if (existingAgyServerNames.has(name)) {
    warnings.push({
      category: 'mcp',
      target: `${name} (${sourceLabel})`,
      message: 'Skipped: server name is already defined in ~/.gemini/config/mcp_config.json (never overwrites existing AGY config).',
    });
    return null;
  }

  let cfg = rawConfig;
  if (rewritePluginRoot) {
    cfg = deepReplaceString(rawConfig, CLAUDE_PLUGIN_ROOT_TOKEN, AGY_PLUGIN_ROOT_TOKEN);
  }

  const remainingClaudeVars = findClaudeEnvVars(cfg);
  if (remainingClaudeVars.length > 0) {
    warnings.push({
      category: 'mcp',
      target: `${name} (${sourceLabel})`,
      message: `Rejected/skipped: references unsupported Claude-specific environment variable(s): ${remainingClaudeVars.join(', ')}.`,
    });
    return null;
  }

  const serverType = typeof cfg.type === 'string' ? cfg.type.trim().toLowerCase() : '';
  if (serverType === 'sse') {
    warnings.push({
      category: 'mcp',
      target: `${name} (${sourceLabel})`,
      message: 'Rejected/skipped: legacy SSE (type: "sse") MCP servers are not migrated. Use Streamable HTTP or stdio instead.',
    });
    return null;
  }

  const hasHttpUrl = typeof cfg.serverUrl === 'string' || typeof cfg.httpUrl === 'string' || typeof cfg.url === 'string';
  const hasCommand = typeof cfg.command === 'string' && cfg.command.trim() !== '';

  /** @type {Record<string, any> | null} */
  let transformed = null;

  if (serverType === 'http' || serverType === 'streamable-http' || (!hasCommand && hasHttpUrl)) {
    const serverUrl = cfg.serverUrl || cfg.httpUrl || cfg.url;
    if (typeof serverUrl !== 'string' || !serverUrl.trim()) {
      warnings.push({
        category: 'mcp',
        target: `${name} (${sourceLabel})`,
        message: 'Skipped: HTTP MCP server is missing a valid URL.',
      });
      return null;
    }
    transformed = { serverUrl: serverUrl.trim() };
    if (cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers) && Object.keys(cfg.headers).length > 0) {
      transformed.headers = { ...cfg.headers };
      youCheck.push({
        category: 'mcp_headers',
        target: `${name} (${sourceLabel})`,
        message: `Verify authentication/custom HTTP headers (${Object.keys(cfg.headers).join(', ')}) for migrated Streamable HTTP MCP server "${name}".`,
      });
    }
  } else if (hasCommand) {
    transformed = { command: cfg.command };
    if (Array.isArray(cfg.args)) transformed.args = [...cfg.args];
    if (typeof cfg.cwd === 'string' && cfg.cwd.length > 0) transformed.cwd = cfg.cwd;
    if (cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env)) {
      transformed.env = { ...cfg.env };
    }
  } else {
    warnings.push({
      category: 'mcp',
      target: `${name} (${sourceLabel})`,
      message: `Skipped: unrecognized MCP server transport configuration${serverType ? ` (type: "${serverType}")` : ''}.`,
    });
    return null;
  }

  // Secret review warning (never print values, only key names!)
  if (transformed.env) {
    const secretKeys = Object.keys(transformed.env).filter((k) => SECRET_KEY_PATTERN.test(k));
    if (secretKeys.length > 0) {
      youCheck.push({
        category: 'mcp_secrets',
        target: `${name} (${sourceLabel})`,
        message: `Review sensitive env key(s) copied into ${destination}: ${secretKeys.join(', ')}.`,
      });
    }
  }

  return transformed;
}

export function getClaudeDesktopConfigCandidates(paths) {
  const candidates = [];
  if (!paths.homeOverridden && process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'Claude', 'claude_desktop_config.json'));
  } else if (paths.homeOverridden || process.platform === 'win32') {
    candidates.push(path.join(paths.homeDir, 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json'));
  }
  candidates.push(path.join(paths.homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'));
  candidates.push(path.join(paths.homeDir, '.config', 'Claude', 'claude_desktop_config.json'));

  const seen = new Set();
  const unique = [];
  for (const p of candidates) {
    const key = normalizePathForCompare(p);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(p);
    }
  }
  return unique;
}
