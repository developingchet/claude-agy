import { spawn } from 'node:child_process';

const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
  stdio: 'ignore',
  windowsHide: true,
});

console.log(`slow-check running with child pid ${child.pid}`);
setInterval(() => {}, 1000);
