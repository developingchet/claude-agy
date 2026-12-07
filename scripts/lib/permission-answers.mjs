// File channel for permission questions routed to a person. For each request
// the wrapper draws two random tokens, one for allow and one for deny, and
// sends both only in the `permission_request` progress event on its own
// stderr, which the agent's processes do not see. The answer is
// `<answer-dir>/<id>.answer` holding exactly one of the two tokens. The file
// is read once, as soon as it holds something other than the start of a
// token, and removed at once; later changes are ignored. Anything but a token
// is a deny, as are no answer before the deadline and an abort. A process
// that can write the answer directory but cannot read the wrapper's stderr
// can force a deny, never an allow: reading the deny token the person chose
// tells it nothing about the allow token.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const POLL_MS = 200;
const MAX_ANSWER_BYTES = 4096;
export const ANSWER_FILE_SUFFIX = '.answer';

/**
 * @typedef {object} PersonAnswer
 * @property {'allow'|'deny'} decision
 * @property {'person'|'timeout'|'aborted'|'invalid'} source
 *
 * @typedef {{allow: string, deny: string}} AnswerTokens
 */

/** @returns {string} */
export function newRequestId() {
  return `perm-${crypto.randomUUID()}`;
}

/** @returns {AnswerTokens} */
export function newAnswerTokens() {
  return { allow: crypto.randomBytes(24).toString('hex'), deny: crypto.randomBytes(24).toString('hex') };
}

/**
 * The answer file of a request.
 * @param {string} answerDir
 * @param {string} id
 * @returns {string}
 */
export function answerFile(answerDir, id) {
  return path.join(answerDir, `${id}${ANSWER_FILE_SUFFIX}`);
}

/**
 * Read the answer file once it holds an answer, and remove it.
 * @param {string} file
 * @param {AnswerTokens} tokens
 * @returns {PersonAnswer|null} null while there is no answer yet
 */
function takeAnswer(file, tokens) {
  let st;
  try { st = fs.lstatSync(file); } catch { return null; }
  /** @type {string|null} */
  let text = null;
  if (st.isFile() && st.size <= MAX_ANSWER_BYTES) {
    try { text = fs.readFileSync(file, 'utf8').trim(); } catch { return null; }
    // An answer that is still being written is empty or the start of a token.
    if (!text || ((tokens.allow.startsWith(text) || tokens.deny.startsWith(text)) && text !== tokens.allow && text !== tokens.deny)) {
      return null;
    }
  }
  try { fs.rmSync(file, { force: true }); } catch {}
  if (text === tokens.allow) return { decision: 'allow', source: 'person' };
  if (text === tokens.deny) return { decision: 'deny', source: 'person' };
  return { decision: 'deny', source: 'invalid' };
}

/**
 * Wait for the person's answer to one request.
 * @param {{answerDir: string, id: string, tokens: AnswerTokens, timeoutMs: number, signal?: AbortSignal|null}} opts
 * @returns {Promise<PersonAnswer>}
 */
export function waitForAnswer({ answerDir, id, tokens, timeoutMs, signal = null }) {
  const file = answerFile(answerDir, id);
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
      if (done) return;
      const answer = takeAnswer(file, tokens);
      if (answer) finish(answer);
    };
    poll = setInterval(check, POLL_MS);
    deadline = setTimeout(() => finish({ decision: 'deny', source: 'timeout' }), Math.max(0, timeoutMs));
    check();
  });
}
