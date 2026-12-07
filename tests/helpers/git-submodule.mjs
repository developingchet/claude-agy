// A repository with one initialized submodule, and the pieces of a clean
// filter planted in it the way a delegated agent could: a filter driver in
// the submodule's config under .git/modules/ and a .gitattributes in its
// work tree that selects it.

import fs from 'node:fs';
import path from 'node:path';

import { initGitRepo, runGit } from './agy-harness.mjs';

const fwd = (p) => p.replace(/\\/g, '/');

/**
 * Creates `<dir>/repo` with the submodule `sub` cloned from `<dir>/sub-source`.
 * @param {string} dir
 * @returns {{repo: string, sub: string}}
 */
export function initRepoWithSubmodule(dir) {
  const source = path.join(dir, 'sub-source');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(source);
  fs.mkdirSync(repo);
  initGitRepo(source, { 's.txt': 'sub\n' });
  initGitRepo(repo, { 'a.txt': 'a\n' });
  runGit(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', fwd(source), 'sub']);
  runGit(repo, ['commit', '-q', '-m', 'add submodule']);
  const sub = path.join(repo, 'sub');
  runGit(sub, ['config', 'user.name', 'Test User']);
  runGit(sub, ['config', 'user.email', 'test@example.com']);
  runGit(sub, ['config', 'commit.gpgsign', 'false']);
  return { repo, sub };
}

/**
 * Writes a script that leaves `marker` when it runs as a clean filter, and
 * returns the command that runs it.
 * @param {string} dir
 * @param {string} marker
 * @returns {string}
 */
export function markerFilterCommand(dir, marker) {
  const script = path.join(dir, 'filter-trap.cjs');
  fs.writeFileSync(script, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); process.stdin.pipe(process.stdout);\n`);
  return `node '${fwd(script)}'`;
}

/**
 * @param {string} repo
 * @param {string} command
 */
export function plantSubmoduleFilter(repo, command) {
  fs.appendFileSync(path.join(repo, '.git', 'modules', 'sub', 'config'), `[filter "planted"]\n\tclean = ${command}\n`);
  fs.writeFileSync(path.join(repo, 'sub', '.gitattributes'), '*.txt filter=planted\n');
}

/**
 * Returns a function that moves the modification time of the submodule's
 * tracked file forward without changing its size, so the next `git status`
 * inside the submodule has to hash it, through any clean filter.
 * @param {string} repo
 * @returns {() => void}
 */
export function submoduleFileToucher(repo) {
  const file = path.join(repo, 'sub', 's.txt');
  let offset = 0;
  return () => {
    offset += 10;
    const when = new Date(Date.now() + offset * 1000);
    fs.utimesSync(file, when, when);
  };
}
