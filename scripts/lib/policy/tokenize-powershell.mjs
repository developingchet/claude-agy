// PowerShell command-line tokenizer. Statements split on `;`, newlines,
// pipelines and the PowerShell 7 chain operators; `&` at the start of a
// statement is the call operator. Parenthesised expressions, `$(...)`,
// `@(...)`, hashtables and `{...}` script blocks all run code, so they set
// hasSubstitution and their contents are parsed for nested commands.
// Statements that start in expression mode, keywords, and characters that
// PowerShell reads as quotes, dashes or spaces but look different (smart
// quotes, en dashes, non-breaking spaces) make the line unparseable.

import {
  finishResult,
  markUnparseable,
  mergeNested,
  newCommand,
  newResult,
  newWord,
  pushArgWord,
} from './words.mjs';

const MAX_LENGTH = 10000;
const MAX_DEPTH = 6;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/;
// En and em dashes, smart quotes and Unicode spaces that PowerShell reads as
// `-`, quotes or whitespace.
const LOOKALIKE_CODES = [0x2013, 0x2014, 0x2015, 0x2018, 0x2019, 0x201a, 0x201b, 0x201c, 0x201d, 0x201e,
  0x00a0, 0x0085, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff];
const LOOKALIKE_SET = new Set(LOOKALIKE_CODES);

/**
 * @param {string} s
 * @returns {boolean}
 */
function hasLookalike(s) {
  for (let k = 0; k < s.length; k += 1) {
    const code = s.charCodeAt(k);
    if (LOOKALIKE_SET.has(code) || (code >= 0x2000 && code <= 0x200b)) return true;
  }
  return false;
}
const VARIABLE_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*(?::[A-Za-z_][A-Za-z0-9_]*)?|[?^$_])/;
const KEYWORDS = new Set([
  'if', 'elseif', 'else', 'foreach', 'for', 'while', 'do', 'until', 'switch', 'function', 'filter',
  'workflow', 'try', 'catch', 'finally', 'trap', 'throw', 'return', 'exit', 'break', 'continue',
  'param', 'begin', 'process', 'end', 'clean', 'class', 'enum', 'using', 'data', 'dynamicparam',
  'configuration', 'parallel', 'sequence', 'inlinescript', 'hidden', 'static',
]);
const CHAIN_OPS = new Set(['&&', '||', '|']);
const EXPRESSION_START_RE = /^['"$@([0-9\-+!,]/;

/**
 * Tokenize a PowerShell command line.
 * @param {string} source
 * @param {number} [depth] nesting level of subexpressions (internal)
 * @returns {import('./words.mjs').ParsedLine}
 */
export function tokenizePowerShell(source, depth = 0) {
  const result = newResult('powershell', typeof source === 'string' ? source : '');
  if (typeof source !== 'string') markUnparseable(result, 'command is not a string');
  else if (source.length > MAX_LENGTH) markUnparseable(result, 'command is longer than 10000 characters');
  else if (CONTROL_CHAR_RE.test(source)) markUnparseable(result, 'command contains a control character');
  else if (hasLookalike(source)) markUnparseable(result, 'command contains a Unicode quote, dash or space');
  else if (depth > MAX_DEPTH) markUnparseable(result, 'subexpressions nest too deeply');
  if (result.unparseable) return result;
  return new PsParser(source, depth, result).run();
}

/**
 * @param {string} s
 * @param {number} open index of the opening quote
 * @returns {number}
 */
function skipSingle(s, open) {
  for (let k = open + 1; k < s.length; k += 1) {
    if (s[k] !== "'") continue;
    if (s[k + 1] === "'") k += 1;
    else return k;
  }
  return -1;
}

/**
 * @param {string} s
 * @param {number} open
 * @returns {number}
 */
function skipDouble(s, open) {
  for (let k = open + 1; k < s.length; k += 1) {
    const c = s[k];
    if (c === '`') k += 1;
    else if (c === '"') {
      if (s[k + 1] === '"') k += 1;
      else return k;
    } else if (c === '$' && s[k + 1] === '(') {
      k = findClosePs(s, k + 1);
      if (k < 0) return -1;
    }
  }
  return -1;
}

/**
 * Index of the bracket that closes the `(` or `{` at `open`, or -1.
 * @param {string} s
 * @param {number} open
 * @returns {number}
 */
function findClosePs(s, open) {
  /** @type {string[]} */
  const stack = [];
  for (let k = open; k < s.length; k += 1) {
    const c = s[k];
    if (c === '`') k += 1;
    else if (c === "'") k = skipSingle(s, k);
    else if (c === '"') k = skipDouble(s, k);
    else if (c === '(' || c === '{') stack.push(c);
    else if (c === ')' || c === '}') {
      const top = stack.pop();
      if ((c === ')') !== (top === '(')) return -1;
      if (!stack.length) return k;
    }
    if (k < 0) return -1;
  }
  return -1;
}

class PsParser {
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
    /** @type {string|null} */
    this.redirect = null;
    this.callNext = false;
    this.lastOp = '';
    this.units = 0;
    this.background = false;
  }

  /** @param {string} reason */
  fail(reason) {
    markUnparseable(this.result, reason);
  }

  ensureWord() {
    if (!this.cur) this.cur = newWord(this.i);
    return this.cur;
  }

  isEmpty() {
    const c = this.cmd;
    return !c.words.length && !c.redirections.length && !this.cur && !this.callNext;
  }

  run() {
    const s = this.s;
    while (this.i < s.length) {
      const c = s[this.i];
      const n = s[this.i + 1];
      if (c === ' ' || c === '\t') {
        this.endWord();
        this.i += 1;
      } else if (c === '\n') {
        this.endWord();
        this.i += 1;
        this.endCommand('\n');
      } else if (c === '#' && !this.cur) {
        while (this.i < s.length && s[this.i] !== '\n') this.i += 1;
      } else if (c === '<' && n === '#' && !this.cur) {
        const j = s.indexOf('#>', this.i + 2);
        if (j < 0) this.stop('unterminated block comment');
        else this.i = j + 2;
      } else if (c === '`') this.escape();
      else if (c === "'") this.singleQuote();
      else if (c === '"') this.doubleQuote();
      else if (c === '@' && (n === "'" || n === '"') && s[this.i + 2] === '\n' && !this.cur) this.hereString(n);
      else if (c === '@' && (n === '(' || n === '{')) this.block(this.i + 1);
      else if (c === '@' && /[A-Za-z_]/.test(n ?? '') && !this.cur) this.splat();
      else if (c === '$') this.dollar(false);
      else if (c === '(' || c === '{') this.block(this.i);
      else if (c === ')' || c === '}') this.stop(`unexpected '${c}'`);
      else if (c === ';') {
        this.endWord();
        this.i += 1;
        this.endCommand(';');
      } else if (c === '|' || c === '&') this.operator(c, n);
      else if (c === '>') this.redirection();
      else if (c === '<') this.stop("'<' is reserved in PowerShell");
      else if (c === '-' && s.startsWith('--%', this.i) && !this.cur && /^\s?$/.test(s[this.i + 3] ?? '')) this.stopParsing();
      else {
        this.ensureWord().value += c;
        this.i += 1;
      }
    }
    this.endWord();
    if (this.redirect) this.fail('redirection without a target');
    if (CHAIN_OPS.has(this.lastOp) && this.isEmpty()) this.fail(`'${this.lastOp}' without a following command`);
    this.endCommand('');
    return finishResult(this.result, this.units, this.background);
  }

  /** @param {string} reason */
  stop(reason) {
    this.fail(reason);
    this.i = this.s.length;
  }

  /**
   * @param {string} c
   * @param {string|undefined} n
   */
  operator(c, n) {
    if (c === n) {
      this.endWord();
      this.i += 2;
      this.endCommand(c === '&' ? '&&' : '||');
      return;
    }
    if (c === '&' && this.isEmpty()) {
      this.callNext = true;
      this.i += 1;
      return;
    }
    this.endWord();
    this.i += 1;
    if (c === '&') this.background = true;
    this.endCommand(c);
  }

  endWord() {
    const w = this.cur;
    if (!w) return;
    this.cur = null;
    w.raw = this.s.slice(w.start, this.i);
    if (this.redirect) {
      this.cmd.redirections.push({ op: this.redirect, kind: 'file', output: true, target: w });
      this.redirect = null;
      return;
    }
    const cmd = this.cmd;
    if (!cmd.words.length) {
      if (this.callNext) {
        this.callNext = false;
        pushArgWord(cmd, w);
        return;
      }
      if (EXPRESSION_START_RE.test(w.raw)) {
        this.fail('statement starts in expression mode');
      } else if (!w.quoted && KEYWORDS.has(w.value.toLowerCase())) {
        this.result.hasGrouping = true;
        this.fail(`PowerShell keyword '${w.value}'`);
        return;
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
    if (this.callNext) this.fail("call operator '&' without a command");
    this.callNext = false;
    const c = this.cmd;
    if (!c.words.length && !c.redirections.length) {
      if (op === '\n' || op === '') return;
      this.fail(`'${op}' without a preceding command`);
      this.lastOp = op;
      return;
    }
    c.op = op;
    this.result.commands.push(c);
    this.units += 1;
    this.lastOp = op;
    this.cmd = newCommand(this.depth);
  }

  redirection() {
    const s = this.s;
    let fd = '';
    const w = this.cur;
    if (w && !w.quoted && /^[1-6*]$/.test(w.value) && w.start + 1 === this.i) {
      fd = w.value;
      this.cur = null;
    } else {
      this.endWord();
    }
    const op = s.startsWith('>>', this.i) ? '>>' : '>';
    this.i += op.length;
    this.result.hasRedirection = true;
    if (s[this.i] === '&' && /[1-6]/.test(s[this.i + 1] ?? '')) {
      this.cmd.redirections.push({ op: `${fd}${op}&${s[this.i + 1]}`, kind: 'fd', output: true, target: null });
      this.i += 2;
      return;
    }
    this.redirect = `${fd}${op}`;
  }

  escape() {
    const n = this.s[this.i + 1];
    if (n === undefined) {
      this.fail('trailing backtick');
      this.i += 1;
      return;
    }
    if (n === '\n') {
      this.i += 2;
      return;
    }
    const w = this.ensureWord();
    w.quoted = true;
    w.value += n;
    this.i += 2;
  }

  singleQuote() {
    const j = skipSingle(this.s, this.i);
    if (j < 0) {
      this.stop('unterminated single quote');
      return;
    }
    const w = this.ensureWord();
    w.quoted = true;
    w.value += this.s.slice(this.i + 1, j).replace(/''/g, "'");
    this.i = j + 1;
  }

  doubleQuote() {
    const s = this.s;
    const w = this.ensureWord();
    w.quoted = true;
    this.i += 1;
    while (this.i < s.length) {
      const c = s[this.i];
      if (c === '"') {
        if (s[this.i + 1] !== '"') {
          this.i += 1;
          return;
        }
        w.value += '"';
        this.i += 2;
      } else if (c === '`') {
        const n = s[this.i + 1];
        if (n === undefined) break;
        if (/[0abefnrtvu]/.test(n)) this.fail('escape sequence in a double-quoted string');
        w.value += n;
        this.i += 2;
      } else if (c === '$') {
        this.dollar(true);
      } else {
        w.value += c;
        this.i += 1;
      }
    }
    this.stop('unterminated double quote');
  }

  /** @param {string} quote */
  hereString(quote) {
    const s = this.s;
    const close = s.indexOf(`\n${quote}@`, this.i + 2);
    if (close < 0) {
      this.stop('unterminated here-string');
      return;
    }
    const w = this.ensureWord();
    w.quoted = true;
    const body = s.slice(this.i + 3, close);
    if (quote === '"') this.scanExpandable(body, w);
    w.value += body;
    this.i = close + 3;
  }

  /**
   * @param {string} text
   * @param {import('./words.mjs').Word} w
   */
  scanExpandable(text, w) {
    for (let k = 0; k < text.length; k += 1) {
      if (text[k] === '`') k += 1;
      else if (text[k] === '$' && text[k + 1] === '(') {
        const j = findClosePs(text, k + 1);
        if (j < 0) {
          this.fail('unterminated subexpression');
          return;
        }
        this.nested(text.slice(k + 2, j));
        w.substitution = true;
        k = j;
      } else if (text[k] === '$' && VARIABLE_RE.test(text.slice(k + 1, k + 2))) {
        w.expansion = true;
      }
    }
  }

  /** @param {number} open index of the `(` or `{` */
  block(open) {
    const s = this.s;
    const close = findClosePs(s, open);
    if (close < 0) {
      this.stop(`unterminated '${s[open]}'`);
      return;
    }
    const w = this.ensureWord();
    if (s[open] === '{' && s[open - 1] === '@') this.fail('hashtable literal');
    else this.nested(s.slice(open + 1, close));
    w.substitution = true;
    this.result.hasSubstitution = true;
    w.value += s.slice(this.i, close + 1);
    this.i = close + 1;
  }

  splat() {
    const m = /^@[A-Za-z_][A-Za-z0-9_]*/.exec(this.s.slice(this.i));
    const w = this.ensureWord();
    const text = m ? m[0] : '@';
    w.expansion = true;
    w.value += text;
    this.i += text.length;
  }

  /** @param {boolean} inDq */
  dollar(inDq) {
    const s = this.s;
    const n = s[this.i + 1];
    if (n === '(') {
      this.block(this.i + 1);
      return;
    }
    const w = this.ensureWord();
    if (n === '{') {
      const j = s.indexOf('}', this.i + 2);
      if (j < 0) {
        this.stop('unterminated ${ variable');
        return;
      }
      w.expansion = true;
      w.value += s.slice(this.i, j + 1);
      this.i = j + 1;
      return;
    }
    const m = VARIABLE_RE.exec(s.slice(this.i + 1, this.i + 129));
    if (!m) {
      w.value += '$';
      this.i += 1;
      return;
    }
    w.expansion = true;
    w.value += `$${m[0]}`;
    this.i += 1 + m[0].length;
    const next = s[this.i];
    if (!inDq && (next === '.' || next === '[' || next === '(' || s.startsWith('::', this.i))) {
      w.substitution = true;
      this.result.hasSubstitution = true;
    }
  }

  stopParsing() {
    const s = this.s;
    this.endWord();
    let end = this.i + 3;
    while (end < s.length && s[end] !== '\n' && s[end] !== '|') end += 1;
    for (const m of s.slice(this.i + 3, end).matchAll(/\S+/g)) {
      const w = newWord(this.i + 3 + (m.index ?? 0));
      w.raw = m[0];
      w.value = m[0];
      w.quoted = true;
      if (m[0].includes('%')) {
        w.expansion = true;
        w.substitution = true;
      }
      pushArgWord(this.cmd, w);
    }
    this.i = end;
  }

  /** @param {string} body */
  nested(body) {
    mergeNested(this.result, tokenizePowerShell(body, this.depth + 1));
    this.result.hasSubstitution = true;
  }
}
