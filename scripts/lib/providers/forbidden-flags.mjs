// Flags of each provider CLI that switch off its approvals, its sandbox or its
// path and tool restrictions, or that hand that decision to configuration the
// wrapper does not control. The wrapper chooses every safety-relevant flag
// itself and never forwards caller flags to a provider, so any of these on the
// wrapper's command line is refused with USAGE_ERROR rather than ignored.
//
// Kept free of imports so run-args.mjs and the adapters can share it without
// an import cycle.

export const PROVIDER_IDS = Object.freeze(['agy', 'codex', 'gemini', 'copilot', 'opencode']);
export const DEFAULT_PROVIDER = 'agy';

/** @type {Readonly<Record<string, readonly string[]>>} */
export const PROVIDER_FORBIDDEN_FLAGS = Object.freeze({
  agy: Object.freeze(['--dangerously-skip-permissions', '--yolo', '--settings', '--mode']),
  codex: Object.freeze([
    '--dangerously-bypass-approvals-and-sandbox',
    '--yolo',
    '--full-auto',
    '--sandbox', '-s',
    '--ask-for-approval', '-a',
    '--config', '-c',
    '--profile', '-p',
    '--enable', '--disable',
    '--ignore-rules',
    '--oss', '--local-provider',
    '--remote', '--remote-auth-token-env',
    // Codex 0.174: route approvals to automatic review, run hooks without
    // trust, save project trust (which lets MCP commands run outside the
    // sandbox), move the session into a managed git worktree, request an
    // access program for the turn.
    '--approve-for-me',
    '--dangerously-bypass-hook-trust',
    '--trust',
    '--worktree',
    '--cyber-access-program',
  ]),
  gemini: Object.freeze([
    '--yolo', '-y',
    '--approval-mode',
    '--allowed-tools',
    '--policy', '--admin-policy',
    '--allowed-mcp-server-names',
    '--sandbox', '-s',
    '--extensions', '-e',
    '--raw-output', '--accept-raw-output-risk',
    '--include-directories',
  ]),
  copilot: Object.freeze([
    '--allow-all-tools', '--allow-all-paths', '--allow-all-urls', '--allow-all', '--yolo',
    '--allow-tool', '--available-tools', '--excluded-tools',
    '--autopilot', '--assisted-approval', '--experimental',
    '--allow-all-mcp-server-instructions', '--enable-all-github-mcp-tools',
    '--add-github-mcp-toolset', '--add-github-mcp-tool',
    '--additional-mcp-config', '--enable-mcp-server', '--mcp-github-auth',
    '--plugin-dir', '--remote', '--connect', '--share', '--share-gist',
  ]),
  opencode: Object.freeze([
    '--auto', '--yolo',
    '--dangerously-skip-permissions',
    '--server',
  ]),
});

// Wrapper flags that share a spelling with a provider flag. They keep the
// wrapper's meaning (validated and translated per provider), so they are not
// refused as provider flags.
const WRAPPER_OWN_FLAGS = new Set(['--mode', '--add-dir', '--allow-url', '--agent', '--model', '--resume']);

/**
 * Providers whose CLI uses `flag` to bypass approvals or sandboxing, or an
 * empty list when the flag is not one of them (or is the wrapper's own).
 *
 * @param {string} flag
 * @returns {string[]}
 */
export function forbiddenFlagProviders(flag) {
  if (WRAPPER_OWN_FLAGS.has(flag) || !flag.startsWith('--')) return [];
  return PROVIDER_IDS.filter((id) => (PROVIDER_FORBIDDEN_FLAGS[id] ?? []).includes(flag));
}
