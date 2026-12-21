// cmd.exe command-line tokenizer. cmd expands `%VAR%` before it looks for
// `&`, `|`, `<` and `>`, so a variable can inject operators: every `%...%`
// reference sets hasSubstitution. `^` escapes the next character outside
// double quotes. Arguments are split the way most Windows programs split them
// (whitespace outside quotes, quotes removed); a backslash before a quote
// makes cmd and the program disagree about quoting, so it is unparseable.
// The command name may not contain `/`, `;`, `,` or `=`, which cmd treats as
// the end of the name (`cmd/c calc` runs `cmd /c calc`).

import {
  finishResult,
  markUnparseable,
  mergeNested,
  newCommand,
  newResult,
  newWord,
  pushArgWord,
} from './words.mjs';

const MAX_LENGTH = 8191;
const MAX_DEPTH = 6;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/;
const UNSUPPORTED_KEYWORDS = new Set(['if', 'for', 'rem', 'goto']);
const CHAIN_OPS = new Set(['&&', '||', '|', '&']);

/**
 * Tokenize a cmd.exe command line.
 * @param {string} source
 * @param {number} [depth] nesting level of parenthesised blocks (internal)
 * @returns {import('./words.mjs').ParsedLine}
 */
export function tokenizeCmd(source, depth = 0) {
  const result = newResult('cmd', typeof source === 'string' ? source : '');
  if (typeof source !== 'string') markUnparseable(result, 'command is not a string');
  else if (source.length > MAX_LENGTH) markUnparseable(result, 'command is longer than cmd.exe accepts');
  else if (CONTROL_CHAR_RE.test(source)) markUnparseable(result, 'command contains a control character');
  else if (depth > MAX_DEPTH) markUnparseable(result, 'blocks nest too deeply');
  if (result.unparseable) return result;
  return new CmdParser(source, depth, result).run();
}

/**
 * Index of the `)` closing the block opened at `open`, or -1.
 * @param {string} s
 * @param {number} open
 * @returns {number}
 */
function findCloseCmd(s, open) {
  let depth = 0;
  let quoted = false;
  for (let k = open; k < s.length; k += 1) {
    const c = s[k];
    if (c === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (c === '^') k += 1;
    else if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) return k;
    }
  }
  return -1;
}

class CmdParser {
  /**
   * @param {string} src
   * @param {number} depth
   * @param {import('./words.mjs').ParsedLine} result
   */
  constructor(src, depth, result) {
    this.s = src;
    this.i = 0;
    this.depth = depth;
    this.result = result;
    this.cmd = newCommand(depth);
    /** @type {import('./words.mjs').Word|null} */
    this.cur = null;
    this.curPlain = '';
    this.inQuote = false;
    /** @type {string|null} */
    this.redirect = null;
    this.lastOp = '';
    this.units = 0;
    this.groupClosed = false;
  }

  /** @param {string} reason */
  fail(reason) {
    markUnparseable(this.result, reason);
  }

  ensureWord() {
    if (!this.cur) {
      this.cur = newWord(this.i);
      this.curPlain = '';
    }
    return this.cur;
  }

  isEmpty() {
    const c = this.cmd;
    return !c.words.length && !c.redirections.length && !this.cur;
  }

  run() {
    const s = this.s;
    while (this.i < s.length) {
      const c = s[this.i];
      if (this.inQuote) {
        this.quoted(c);
      } else if (c === ' ' || c === '\t') {
        this.endWord();
        this.i += 1;
      } else if (c === '\n') {
        this.endWord();
        this.i += 1;
        this.endCommand('\n');
      } else if (c === '^') {
        const n = s[this.i + 1];
        if (n === undefined || n === '\n') {
          this.fail('trailing caret');
          this.i = s.length;
        } else {
          const w = this.ensureWord();
          w.quoted = true;
          w.value += n;
          this.i += 2;
        }
      } else if (c === '"') {
        const w = this.ensureWord();
        if (s[this.i - 1] === '\\') this.fail('backslash before a double quote');
        w.quoted = true;
        this.inQuote = true;
        this.i += 1;
      } else if (c === '%') this.percent();
      else if (c === '!') this.bang();
      else if (c === '&' || c === '|') {
        this.endWord();
        const op = s[this.i + 1] === c ? c + c : c;
        this.i += op.length;
        this.endCommand(op);
      } else if (c === '<' || c === '>') this.redirection(c);
      else if (c === '(') this.group();
      else if (c === ')') {
        this.fail("unexpected ')'");
        this.i += 1;
      } else {
        const w = this.ensureWord();
        w.value += c;
        this.curPlain += c;
        this.i += 1;
      }
    }
    if (this.inQuote) this.fail('unterminated double quote');
    this.endWord();
    if (this.redirect) this.fail('redirection without a target');
    if (CHAIN_OPS.has(this.lastOp) && this.isEmpty() && !this.groupClosed) {
      this.fail(`'${this.lastOp}' without a following command`);
    }
    this.endCommand('');
    return finishResult(this.result, this.units, false);
  }

  /** @param {string} c */
  quoted(c) {
    if (c === '"') {
      if (this.s[this.i - 1] === '\\') this.fail('backslash before a double quote');
      this.inQuote = false;
      this.i += 1;
    } else if (c === '%') this.percent();
    else if (c === '!') this.bang();
    else if (c === '\n') {
      this.fail('unterminated double quote');
      this.inQuote = false;
    } else {
      /** @type {import('./words.mjs').Word} */ (this.cur).value += c;
      this.i += 1;
    }
  }

  percent() {
    const s = this.s;
    const w = this.ensureWord();
    const n = s[this.i + 1] ?? '';
    if (/[0-9*~]/.test(n)) {
      const m = /^%(?:~[A-Za-z$:]*)?[0-9*]?/.exec(s.slice(this.i));
      const text = m && m[0].length > 1 ? m[0] : '%~';
      w.expansion = true;
      w.substitution = true;
      w.value += text;
      this.i += text.length;
      return;
    }
    const close = s.indexOf('%', this.i + 1);
    const nl = s.indexOf('\n', this.i + 1);
    if (close > this.i + 1 && (nl < 0 || close < nl)) {
      w.expansion = true;
      w.substitution = true;
      w.value += s.slice(this.i, close + 1);
      this.i = close + 1;
      return;
    }
    w.value += '%';
    this.i += 1;
  }

  bang() {
    const s = this.s;
    const w = this.ensureWord();
    const close = s.indexOf('!', this.i + 1);
    const nl = s.indexOf('\n', this.i + 1);
    if (close > this.i + 1 && (nl < 0 || close < nl) && !/\s/.test(s.slice(this.i + 1, close))) {
      w.expansion = true;
      w.value += s.slice(this.i, close + 1);
      this.i = close + 1;
      return;
    }
    w.value += '!';
    this.i += 1;
  }

  /** @param {string} c */
  redirection(c) {
    const s = this.s;
    let fd = '';
    const w = this.cur;
    if (w && !w.quoted && /^\d$/.test(w.value) && w.start + 1 === this.i) {
      fd = w.value;
      this.cur = null;
    } else {
      this.endWord();
    }
    if (this.redirect) this.fail('redirection without a target');
    const op = c === '>' && s[this.i + 1] === '>' ? '>>' : c;
    this.i += op.length;
    this.result.hasRedirection = true;
    if (s[this.i] === '&' && /\d/.test(s[this.i + 1] ?? '')) {
      this.cmd.redirections.push({ op: `${fd}${op}&${s[this.i + 1]}`, kind: 'fd', output: c === '>', target: null });
      this.i += 2;
      return;
    }
    this.redirect = `${fd}${op}`;
  }

  group() {
    const s = this.s;
    if (!this.isEmpty() || this.groupClosed) {
      this.fail("unexpected '('");
      this.i = s.length;
      return;
    }
    const close = findCloseCmd(s, this.i);
    if (close < 0) {
      this.fail("unterminated '('");
      this.i = s.length;
      return;
    }
    mergeNested(this.result, tokenizeCmd(s.slice(this.i + 1, close), this.depth + 1));
    this.result.hasGrouping = true;
    this.groupClosed = true;
    this.i = close + 1;
  }

  endWord() {
    const w = this.cur;
    if (!w) return;
    this.cur = null;
    w.raw = this.s.slice(w.start, this.i);
    if (this.redirect) {
      const op = this.redirect;
      this.redirect = null;
      this.cmd.redirections.push({ op, kind: 'file', output: op.includes('>'), target: w });
      return;
    }
    if (this.groupClosed) {
      this.fail('word after a block');
      return;
    }
    const cmd = this.cmd;
    if (!cmd.words.length) {
      if (w.raw.startsWith('@')) {
        w.value = w.value.replace(/^@+/, '');
        this.curPlain = this.curPlain.replace(/^@+/, '');
        if (!w.value && !w.quoted) return;
      }
      if (/[/;,=]/.test(this.curPlain)) this.fail('command name contains a cmd.exe delimiter');
      if (w.raw.startsWith('::')) this.fail('label comment');
      const lower = w.value.toLowerCase();
      if (!w.quoted && UNSUPPORTED_KEYWORDS.has(lower)) {
        this.result.hasGrouping = true;
        this.fail(`cmd.exe keyword '${lower}'`);
      }
    }
    pushArgWord(cmd, w);
  }

  /** @param {string} op */
  endCommand(op) {
    if (this.redirect) {
      this.fail('redirection without a target');
      this.redirect = null;
    }
    const c = this.cmd;
    const empty = !c.words.length && !c.redirections.length;
    if (empty && !this.groupClosed) {
      if (op === '\n' || op === '') return;
      this.fail(`'${op}' without a preceding command`);
      this.lastOp = op;
      return;
    }
    if (!empty) {
      c.op = op;
      this.result.commands.push(c);
    } else {
      const last = this.result.commands.at(-1);
      if (last) last.groupOp = op;
    }
    this.units += 1;
    this.lastOp = op;
    this.groupClosed = false;
    this.cmd = newCommand(this.depth);
  }
}
