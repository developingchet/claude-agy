import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tryParseJsonFromResponse } from '../envelope.mjs';
import { assertProbeUsable, buildProviderEnv, probeProvider } from './common.mjs';
import { runProviderTurn } from './turn.mjs';

/**
 * Resolves a non-AGY provider's binary, scrubs its environment and confirms
 * that the installed build exposes every flag the requested mode depends on.
 *
 * @param {import('./interface.mjs').ProviderAdapter} adapter
 * @param {{ readOnly: boolean }} opts
 * @param {string | null} cacheDir
 */
export function prepareProvider(adapter, opts, cacheDir) {
  const resolved = adapter.resolveBinary();
  const cleanEnv = buildProviderEnv(adapter.scrubEnvKeys);
  /** @type {import('./interface.mjs').RunMode} */
  const mode = opts.readOnly ? 'read-only' : 'workspace-write';
  const probe = probeProvider(adapter, resolved, cleanEnv, cacheDir, mode);
  assertProbeUsable(adapter, probe, mode);
  return { resolved, cleanEnv, mode, version: probe.version };
}

// A prompt that starts with "/" would run a CLI slash command in several
// providers' headless modes; it is sent as text instead.
/** @param {string} prompt */
function guardSlashPrompt(prompt) {
  return /^\s*\//.test(prompt) ? `Task:\n${prompt}` : prompt;
}

/**
 * Runs one turn on a non-AGY provider. Generated files (policy files) live in
 * a private scratch directory that is removed afterwards.
 *
 * @param {object} ctx
 * @param {import('./interface.mjs').ProviderAdapter} ctx.adapter
 * @param {ReturnType<typeof prepareProvider>} ctx.prepared
 * @param {Record<string, any>} ctx.opts
 * @param {string} ctx.execCwd
 * @param {string[]} ctx.absAddDirs
 * @param {string} ctx.effectivePrompt
 * @param {string | null} ctx.absCancelFile
 * @param {Record<string, unknown> | null} ctx.parsedSchema
 * @param {string[]} ctx.preWarnings
 * @param {import('./turn.mjs').ProviderTurnHooks} ctx.hooks
 * @param {import('../containment/index.mjs').SpawnWrapper | null} [ctx.wrapSpawn]
 */
export async function runProviderTransport(ctx) {
  const { adapter, prepared, opts, execCwd, absAddDirs, effectivePrompt, absCancelFile, parsedSchema, preWarnings, hooks } = ctx;
  const prompt = opts.allowSlashCommands ? effectivePrompt : guardSlashPrompt(effectivePrompt);
  if (prompt !== effectivePrompt) preWarnings.push('The prompt starts with "/" and was sent as text, not as a CLI slash command');
  if (parsedSchema) preWarnings.push(`--json-schema is validated locally against the ${adapter.displayName} response`);
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `claude-agy-${adapter.id}-`));
  try {
    const invocation = adapter.buildArgs({
      mode: prepared.mode,
      cwd: execCwd,
      addDirs: absAddDirs,
      model: opts.model ?? null,
      effort: opts.effort ?? null,
      resume: opts.resume ?? null,
      allowUrl: Boolean(opts.allowUrl),
      prompt,
      scratchDir,
    });
    const run = await runProviderTurn({
      adapter,
      resolved: prepared.resolved,
      invocation,
      cwd: execCwd,
      env: { ...prepared.cleanEnv, ...invocation.env },
      opts: { readOnly: Boolean(opts.readOnly), stallTimeout: opts.stallTimeout, timeout: opts.timeout ?? null },
      wrapSpawn: ctx.wrapSpawn ?? null,
      // Policy and settings files the adapter generated are read from here.
      readOnlyPaths: [scratchDir],
    }, { ...hooks, cancelFile: absCancelFile });
    if (parsedSchema && run.result && run.result.response) {
      const extracted = tryParseJsonFromResponse(run.result.response);
      if (extracted.ok) run.result.structured_output = extracted.value;
    }
    return run;
  } finally {
    try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch {}
  }
}
