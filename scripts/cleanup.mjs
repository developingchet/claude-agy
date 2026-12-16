// Startup counts against session.end's deadline. Load only the existing batch
// cleanup handler and its process checks, including PID identity verification.
import { cmdKillPids } from './lib/cmd-kill.mjs';

const [command, trust, ...specs] = process.argv.slice(2);
if (command !== 'kill-pids' || trust !== '--trusted' || !specs.length ||
    !specs.every(spec => /^\d+(?:@\d+)?$/.test(spec))) {
  process.exitCode = 1;
} else {
  process.exitCode = await cmdKillPids([trust, ...specs]);
}
