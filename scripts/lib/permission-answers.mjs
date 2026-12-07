// File channel for permission questions routed to a person: the wrapper
// announces a request on the progress stream and waits for
// `<answer-dir>/<id>.json` holding {"decision": "allow"|"deny"}. Anything
// else, no answer before the deadline, or an abort is a deny.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const POLL_MS = 200;
const MAX_ANSWER_BYTES = 4096;

/**
 * @typedef {object} PersonAnswer
 * @property {'allow'|'deny'} decision
 * @property {'person'|'timeout'|'aborted'|'invalid'} source
 */

/** @returns {string} */
export function newRequestId() {
  return `perm-${crypto.randomUUID()}`;
}

/**
 * @param {string} file
 * @returns {PersonAnswer|null} null while no answer file exists
 */
function readAnswer(file) {
  let st;
  try { st = fs.lstatSync(file); } catch { return null; }
  if (!st.isFile() || st.size > MAX_ANSWER_BYTES) return { decision: 'deny', source: 'invalid' };
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  // An answer that is still being written is empty or partial; wait for it.
  if (!text.trim()) return null;
  let parsed;
  try { parsed = JSON.parse(text.replace(/^﻿/, '')); } catch { return null; }
  const decision = parsed && typeof parsed === 'object' ? parsed.decision : null;
  return decision === 'allow' ? { decision: 'allow', source: 'person' } : { decision: 'deny', source: decision === 'deny' ? 'person' : 'invalid' };
}

/**
 * Wait for the person's answer to one request.
 * @param {{answerDir: string, id: string, timeoutMs: number, signal?: AbortSignal|null}} opts
 * @returns {Promise<PersonAnswer>}
 */
export function waitForAnswer({ answerDir, id, timeoutMs, signal = null }) {
  const file = path.join(answerDir, `${id}.json`);
  return new Promise((resolve) => {
    let done = false;
    /** @type {NodeJS.Timeout|null} */
    let poll = null;
    /** @type {NodeJS.Timeout|null} */
    let deadline = null;
    /** @param {PersonAnswer} answer */
    const finish = (answer) => {
      if (done) return;
      done = true;
      if (poll) clearInterval(poll);
      if (deadline) clearTimeout(deadline);
      signal?.removeEventListener('abort', onAbort);
      try { fs.rmSync(file, { force: true }); } catch {}
      resolve(answer);
    };
    const onAbort = () => finish({ decision: 'deny', source: 'aborted' });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    const check = () => {
      const answer = readAnswer(file);
      if (answer) finish(answer);
    };
    poll = setInterval(check, POLL_MS);
    deadline = setTimeout(() => finish({ decision: 'deny', source: 'timeout' }), Math.max(0, timeoutMs));
    check();
  });
}
