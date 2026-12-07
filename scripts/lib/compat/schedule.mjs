// The command a person can install to run the canary every day: a Task
// Scheduler entry on Windows, a crontab line elsewhere. This module only
// builds the text; nothing in the plugin registers a scheduled task.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail } from '../cli.mjs';

export const SCHEDULE_TASK_NAME = 'claude-agy canary';
const CANARY_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'canary.mjs');

/**
 * Parses `HH:MM` (24-hour clock).
 *
 * @param {string} text
 * @returns {{ hour: number, minute: number }}
 */
export function parseScheduleTime(text) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(text));
  if (!m) return fail(`--at expects a 24-hour time such as 09:00, got "${text}"`);
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

/**
 * @param {string} value
 */
function posixQuote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * @param {string} value
 * @param {string} label
 */
function windowsQuote(value, label) {
  if (value.includes('"')) fail(`${label} contains a double quote, which a Task Scheduler command cannot carry`);
  return `\\"${value}\\"`;
}

/**
 * The scheduling command for this platform.
 *
 * @param {{ platform?: string, at?: { hour: number, minute: number }, output: string, nodePath?: string, scriptPath?: string, pathEnv?: string }} opts
 * @returns {{ platform: string, kind: 'schtasks' | 'cron', command: string, note: string }}
 */
export function buildScheduleCommand(opts) {
  const platform = opts.platform ?? process.platform;
  const at = opts.at ?? { hour: 9, minute: 0 };
  const nodePath = opts.nodePath ?? process.execPath;
  const scriptPath = opts.scriptPath ?? CANARY_SCRIPT;
  const hh = String(at.hour).padStart(2, '0');
  const mm = String(at.minute).padStart(2, '0');
  if (platform === 'win32') {
    const action = [
      windowsQuote(nodePath, 'The Node.js path'),
      windowsQuote(scriptPath, 'The canary path'),
      '--output',
      windowsQuote(opts.output, '--output'),
    ].join(' ');
    return {
      platform,
      kind: 'schtasks',
      command: `schtasks /Create /TN "${SCHEDULE_TASK_NAME}" /SC DAILY /ST ${hh}:${mm} /TR "${action}"`,
      note: `Run it in Command Prompt to create the task, and schtasks /Delete /TN "${SCHEDULE_TASK_NAME}" to remove it. The task's last run result is the canary's exit code, and the report is written to the --output file.`,
    };
  }
  const pathPrefix = opts.pathEnv ? `PATH=${posixQuote(opts.pathEnv)} ` : '';
  return {
    platform,
    kind: 'cron',
    command: `${at.minute} ${at.hour} * * * ${pathPrefix}${posixQuote(nodePath)} ${posixQuote(scriptPath)} --output ${posixQuote(opts.output)} >/dev/null 2>&1`,
    note: 'Add the line with "crontab -e". PATH is set so the canary finds the same CLIs as this shell; the report is written to the --output file.',
  };
}
