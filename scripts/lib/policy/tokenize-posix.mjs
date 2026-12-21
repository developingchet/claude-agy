// POSIX sh/bash command-line tokenizer. It splits a line into simple commands
// with argv, assignments and redirections, parses command and process
// substitutions recursively so their commands are visible, and marks the line
// unparseable for syntax it does not model (control flow, functions, arrays,
// arithmetic commands). Unparseable lines still carry the commands found on a
// best-effort basis so deny and ask rules can match them.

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
const ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/;
const PARAM_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/;
const RESERVED = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done',
  'case', 'esac', 'select', 'function', 'coproc', '[[', ']]',
]);
const CHAIN_OPS = new Set(['&&', '||', '|', '|&']);
const ANSI_ESCAPES = /** @type {Record<string, string>} */ ({
  n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v',
  '\\': '\\', "'": "'", '"': '"', '?': '?',
});

/**
 * Tokenize a POSIX shell command line.
 * @param {string} source
 * @param {number} [depth] nesting level of substitutions (internal)
 * @returns {import('./words.mjs').ParsedLine}
 */
export function tokenizePosix(source, depth = 0) {
  const result = newResult('posix', typeof source === 'string' ? source : '');
  if (typeof source !== 'string') markUnparseable(result, 'command is not a string');
  else if (source.length > MAX_LENGTH) markUnparseable(result, 'command is longer than 10000 characters');
  else if (CONTROL_CHAR_RE.test(source)) markUnparseable(result, 'command contains a control character');
  else if (depth > MAX_DEPTH) markUnparseable(result, 'substitutions nest too deeply');
  if (result.unparseable) return result;
  return new PosixParser(source, depth, result).run();
}

/**
 * Index of the backquote that closes the one at `open`, or -1.
 * @param {string} s
 * @param {number} open
 * @returns {number}
 */
function skipBacktick(s, open) {
  for (let k = open + 1; k < s.length; k += 1) {
    if (s[k] === '\\') k += 1;
    else if (s[k] === '`') return k;
  }
  return -1;
}

/**
 * Index of the double quote that closes the one at `open`, or -1.
 * @param {string} s
 * @param {number} open
 * @returns {number}
 */
function skipDouble(s, open) {
  for (let k = open + 1; k < s.length; k += 1) {
    const c = s[k];
    if (c === '\\') k += 1;
    else if (c === '"') return k;
    else if (c === '`') k = skipBacktick(s, k);
    else if (c === '$' && s[k + 1] === '(') k = findClose(s, k + 1);
    else if (c === '$' && s[k + 1] === '{') k = findBrace(s, k + 1);
    if (k < 0) return -1;
  }
  return -1;
}

/**
 * Index of the `)` matching the `(` at `open`, honouring quotes, or -1.
 * @param {string} s
 * @param {number} open
 * @returns {number}
 */
export function findClose(s, open) {
  let depth = 0;
  for (let k = open; k < s.length; k += 1) {
    const c = s[k];
    if (c === '\\') k += 1;
    else if (c === "'") k = s.indexOf("'", k + 1);
    else if (c === '"') k = skipDouble(s, k);
    else if (c === '`') k = skipBacktick(s, k);
    else if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) return k;
    }
    if (k < 0) return -1;
  }
  return -1;
}

/**
 * Index of the `}` matching the `{` at `open`, honouring quotes, or -1.
 * @param {string} s
 * @param {number} open
 * @returns {number}
 */
function findBrace(s, open) {
  let depth = 0;
  for (let k = open; k < s.length; k += 1) {
    const c = s[k];
    if (c === '\\') k += 1;
    else if (c === "'") k = s.indexOf("'", k + 1);
    else if (c === '"') k = skipDouble(s, k);
    else if (c === '`') k = skipBacktick(s, k);
    else if (c === '$' && s[k + 1] === '(') k = findClose(s, k + 1);
    else if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return k;
    }
    if (k < 0) return -1;
  }
  return -1;
}

/**
 * @param {string} body
 * @returns {string}
 */
function unescapeBackticks(body) {
  return body.replace(/\\([\\`$])/g, '$1');
}

/**
 * Decode a `$'...'` string starting at the `$`.
 * @param {string} s
 * @param {number} start
 * @returns {{value: string, end: number}|null}
 */
function decodeAnsiC(s, start) {
  let out = '';
  for (let k = start + 2; k < s.length; k += 1) {
    const c = s[k];
    if (c === "'") return { value: out, end: k };
    if (c !== '\\') {
      out += c;
      continue;
    }
    const n = s[k + 1];
    if (n === undefined) return null;
    const hex = n === 'x' ? 2 : n === 'u' ? 4 : n === 'U' ? 8 : 0;
    if (hex) {
      const m = new RegExp(`^[0-9A-Fa-f]{1,${hex}}`).exec(s.slice(k + 2));
      out += m ? String.fromCodePoint(Number.parseInt(m[0], 16)) : `\\${n}`;
      k += 1 + (m ? m[0].length : 0);
    } else if (/[0-7]/.test(n)) {
      const m = /^[0-7]{1,3}/.exec(s.slice(k + 1));
      out += String.fromCharCode(Number.parseInt(m?.[0] ?? '0', 8));
      k += m?.[0].length ?? 1;
    } else if (n === 'c' && s[k + 2] !== undefined) {
      out += String.fromCharCode(s.charCodeAt(k + 2) & 31);
      k += 2;
    } else {
      out += ANSI_ESCAPES[n] ?? `\\${n}`;
      k += 1;
    }
  }
  return null;
}

class PosixParser {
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
    /** @type {{op: string, fd: string|null}|null} */
    this.redirect = null;
    /** @type {Array<{delim: string, quoted: boolean, strip: boolean}>} */
    this.heredocs = [];
    this.lastOp = '';
    this.units = 0;
    this.background = false;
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

  run() {
    const s = this.s;
    while (this.i < s.length) {
      const c = s[this.i];
      if (c === ' ' || c === '\t') {
        this.endWord();
        this.i += 1;
      } else if (c === '\n') {
        this.endWord();
        this.i += 1;
        this.endCommand('\n');
        if (this.heredocs.length) this.readHeredocs();
      } else if (c === '#' && !this.cur) {
        while (this.i < s.length && s[this.i] !== '\n') this.i += 1;
      } else if (c === '\\') this.escape();
      else if (c === "'") this.singleQuote();
      else if (c === '"') this.doubleQuote();
      else if (c === '$') this.dollar(false);
      else if (c === '`') this.backtick();
      else if (';&|<>()'.includes(c)) this.operator(c);
      else this.plain(c);
    }
    this.endWord();
    if (this.redirect) this.fail('redirection without a target');
    if (this.heredocs.length) this.fail('here-document without a body');
    if (CHAIN_OPS.has(this.lastOp) && this.isEmpty() && !this.groupClosed) {
      this.fail(`'${this.lastOp}' without a following command`);
    }
    this.endCommand('');
    return finishResult(this.result, this.units, this.background);
  }

  isEmpty() {
    const c = this.cmd;
    return !c.words.length && !c.assignments.length && !c.redirections.length;
  }

  endWord() {
    const w = this.cur;
    if (!w) return;
    this.cur = null;
    w.raw = this.s.slice(w.start, this.i);
    if (/\[[^\]]*\]/.test(this.curPlain) || /\{[^{}]*(?:,|\.\.)[^{}]*\}/.test(this.curPlain)) w.expansion = true;
    if (this.redirect) {
      this.attachRedirect(w);
      return;
    }
    if (this.groupClosed) {
      this.fail('word after a group');
      return;
    }
    const cmd = this.cmd;
    if (!cmd.words.length) {
      const m = ASSIGN_RE.exec(w.raw);
      if (m) {
        if (w.raw[m[0].length] === '(') this.fail('array assignment');
        cmd.assignments.push({ name: m[1], value: w.value.slice(w.value.indexOf('=') + 1), word: w });
        return;
      }
      if (!w.quoted && !w.expansion && !w.substitution) {
        if (w.value === '{' || w.value === '}') {
          this.result.hasGrouping = true;
          return;
        }
        if (w.value === '!') return;
        if (RESERVED.has(w.value)) {
          this.result.hasGrouping = true;
          this.fail(`shell keyword '${w.value}'`);
          return;
        }
      }
    }
    pushArgWord(cmd, w);
  }

  /** @param {import('./words.mjs').Word} w */
  attachRedirect(w) {
    const { op, fd } = /** @type {{op: string, fd: string|null}} */ (this.redirect);
    this.redirect = null;
    const list = this.cmd.redirections;
    if (op === '<<' || op === '<<-') {
      list.push({ op, kind: 'heredoc', output: false, target: null });
      this.heredocs.push({ delim: w.value, quoted: w.quoted, strip: op === '<<-' });
      return;
    }
    if (op === '<<<') {
      list.push({ op, kind: 'herestring', output: false, target: w });
      return;
    }
    const dup = (op === '>&' || op === '<&') && !w.quoted && /^(?:\d+-?|-)$/.test(w.value);
    const output = !(op === '<' || op === '<&');
    list.push({ op: `${fd ?? ''}${op}`, kind: dup ? 'fd' : 'file', output, target: w });
  }

  /** @param {string} op */
  endCommand(op) {
    if (this.redirect) {
      this.fail('redirection without a target');
      this.redirect = null;
    }
    const empty = this.isEmpty();
    if (empty && !this.groupClosed) {
      if (op === '\n' || op === '') return;
      this.fail(`'${op}' without a preceding command`);
      this.lastOp = op;
      return;
    }
    if (!empty) {
      this.cmd.op = op;
      this.result.commands.push(this.cmd);
    } else {
      const last = this.result.commands.at(-1);
      if (last) last.groupOp = op;
    }
    this.units += 1;
    this.lastOp = op;
    this.groupClosed = false;
    this.cmd = newCommand(this.depth);
  }

  /** @param {string} c */
  operator(c) {
    const s = this.s;
    if (c === '<' || c === '>') {
      this.redirection(c, null);
      return;
    }
    this.endWord();
    const n = s[this.i + 1];
    if (c === ';') {
      if (n === ';' || n === '&') {
        this.fail('case statement terminator');
        this.i += 2;
        return;
      }
      this.i += 1;
      this.endCommand(';');
    } else if (c === '&') {
      if (n === '&') {
        this.i += 2;
        this.endCommand('&&');
      } else if (n === '>') {
        this.i += 1;
        this.redirection('>', '&');
      } else {
        this.i += 1;
        this.background = true;
        this.endCommand('&');
      }
    } else if (c === '|') {
      const op = n === '|' ? '||' : n === '&' ? '|&' : '|';
      this.i += op.length;
      this.endCommand(op);
    } else if (c === '(') {
      this.subshell();
    } else {
      this.fail("unexpected ')'");
      this.i += 1;
    }
  }

  /**
   * @param {string} c
   * @param {string|null} fdOverride
   */
  redirection(c, fdOverride) {
    const s = this.s;
    let fd = fdOverride;
    if (fd === null && s[this.i + 1] === '(') {
      if (this.cur) this.fail('process substitution inside a word');
      this.processSubstitution();
      return;
    }
    const w = this.cur;
    if (fd === null && w && !w.quoted && /^\d+$/.test(w.value) && this.curPlain === w.value
      && w.start + w.value.length === this.i) {
      fd = w.value;
      this.cur = null;
    } else {
      this.endWord();
    }
    if (this.redirect) this.fail('redirection without a target');
    const rest = s.slice(this.i, this.i + 3);
    let op;
    if (c === '<') {
      op = ['<<<', '<<-', '<<', '<&', '<>'].find((o) => rest.startsWith(o)) ?? '<';
    } else {
      op = ['>>', '>|', '>&'].find((o) => rest.startsWith(o)) ?? '>';
    }
    this.i += op.length;
    this.result.hasRedirection = true;
    this.redirect = { op, fd };
  }

  subshell() {
    const s = this.s;
    if (!this.isEmpty() || this.groupClosed) {
      this.fail("unexpected '('");
      this.i = s.length;
      return;
    }
    if (s[this.i + 1] === '(') this.fail('arithmetic command');
    const close = findClose(s, this.i);
    if (close < 0) {
      this.fail("unterminated '('");
      this.i = s.length;
      return;
    }
    mergeNested(this.result, tokenizePosix(s.slice(this.i + 1, close), this.depth + 1));
    this.result.hasGrouping = true;
    this.groupClosed = true;
    this.i = close + 1;
  }

  escape() {
    const n = this.s[this.i + 1];
    if (n === undefined) {
      this.fail('trailing backslash');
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
    const j = this.s.indexOf("'", this.i + 1);
    if (j < 0) {
      this.fail('unterminated single quote');
      this.i = this.s.length;
      return;
    }
    const w = this.ensureWord();
    w.quoted = true;
    w.value += this.s.slice(this.i + 1, j);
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
        this.i += 1;
        return;
      }
      if (c === '\\') {
        const n = s[this.i + 1];
        if (n === '\n') this.i += 2;
        else if (n !== undefined && '$`"\\'.includes(n)) {
          w.value += n;
          this.i += 2;
        } else {
          w.value += '\\';
          this.i += 1;
        }
      } else if (c === '$') this.dollar(true);
      else if (c === '`') this.backtick();
      else {
        w.value += c;
        this.i += 1;
      }
    }
    this.fail('unterminated double quote');
  }

  /** @param {boolean} inDq */
  dollar(inDq) {
    const s = this.s;
    const i = this.i;
    const n = s[i + 1];
    const w = this.ensureWord();
    if (n === '(' || n === '{') {
      const close = n === '(' ? findClose(s, i + 1) : findBrace(s, i + 1);
      if (close < 0) {
        this.fail(`unterminated '$${n}'`);
        this.i = s.length;
        return;
      }
      const inner = s.slice(i + 2, close);
      if (n === '{') {
        w.expansion = true;
        this.scanNested(inner);
      } else if (inner.startsWith('(') && inner.endsWith(')')) {
        w.substitution = true;
        this.scanNested(inner.slice(1, -1));
      } else {
        w.substitution = true;
        this.nested(inner);
      }
      w.value += s.slice(i, close + 1);
      this.i = close + 1;
      return;
    }
    if (n === "'" && !inDq) {
      const decoded = decodeAnsiC(s, i);
      if (!decoded) {
        this.fail("unterminated $' quote");
        this.i = s.length;
        return;
      }
      if (CONTROL_CHAR_RE.test(decoded.value)) this.fail('quoted control character');
      w.quoted = true;
      w.value += decoded.value;
      this.i = decoded.end + 1;
      return;
    }
    if (n === '"' && !inDq) {
      this.i += 1;
      this.doubleQuote();
      return;
    }
    const m = PARAM_RE.exec(s.slice(i + 1, i + 129));
    if (m) {
      w.expansion = true;
      w.value += `$${m[0]}`;
      this.i = i + 1 + m[0].length;
      return;
    }
    w.value += '$';
    this.i += 1;
  }

  backtick() {
    const s = this.s;
    const j = skipBacktick(s, this.i);
    if (j < 0) {
      this.fail('unterminated backquote');
      this.i = s.length;
      return;
    }
    const w = this.ensureWord();
    this.nested(unescapeBackticks(s.slice(this.i + 1, j)));
    w.substitution = true;
    w.value += s.slice(this.i, j + 1);
    this.i = j + 1;
  }

  processSubstitution() {
    const s = this.s;
    const close = findClose(s, this.i + 1);
    if (close < 0) {
      this.fail('unterminated process substitution');
      this.i = s.length;
      return;
    }
    const w = this.ensureWord();
    this.nested(s.slice(this.i + 2, close));
    w.substitution = true;
    w.value += s.slice(this.i, close + 1);
    this.i = close + 1;
  }

  /** @param {string} c */
  plain(c) {
    const w = this.ensureWord();
    if (c === '*' || c === '?') w.expansion = true;
    if (c === '~' && !w.value && !w.quoted) w.expansion = true;
    w.value += c;
    this.curPlain += c;
    this.i += 1;
  }

  /** @param {string} body */
  nested(body) {
    mergeNested(this.result, tokenizePosix(body, this.depth + 1));
    this.result.hasSubstitution = true;
  }

  /**
   * Find substitutions inside text that is otherwise not executed (parameter
   * expansions, arithmetic, here-document bodies).
   * @param {string} text
   */
  scanNested(text) {
    for (let k = 0; k < text.length; k += 1) {
      const c = text[k];
      if (c === '\\') {
        k += 1;
      } else if (c === '`') {
        const j = skipBacktick(text, k);
        if (j < 0) {
          this.fail('unterminated backquote');
          return;
        }
        this.nested(unescapeBackticks(text.slice(k + 1, j)));
        k = j;
      } else if (c === '$' && (text[k + 1] === '(' || text[k + 1] === '{')) {
        const j = text[k + 1] === '(' ? findClose(text, k + 1) : findBrace(text, k + 1);
        if (j < 0) {
          this.fail('unterminated expansion');
          return;
        }
        const inner = text.slice(k + 2, j);
        if (text[k + 1] === '{') {
          this.result.hasExpansion = true;
          this.scanNested(inner);
        } else if (inner.startsWith('(') && inner.endsWith(')')) {
          this.result.hasSubstitution = true;
          this.scanNested(inner.slice(1, -1));
        } else {
          this.nested(inner);
        }
        k = j;
      } else if (c === '$' && PARAM_RE.test(text[k + 1] ?? '')) {
        this.result.hasExpansion = true;
      }
    }
  }

  readHeredocs() {
    const s = this.s;
    for (const doc of this.heredocs) {
      let body = '';
      let found = false;
      while (this.i < s.length) {
        const nl = s.indexOf('\n', this.i);
        const end = nl < 0 ? s.length : nl;
        const line = s.slice(this.i, end);
        this.i = nl < 0 ? s.length : nl + 1;
        if ((doc.strip ? line.replace(/^\t+/, '') : line) === doc.delim) {
          found = true;
          break;
        }
        body += `${line}\n`;
      }
      if (!found) this.fail('unterminated here-document');
      if (!doc.quoted) this.scanNested(body);
    }
    this.heredocs = [];
  }
}
