// Tokenizer and mutation operators for scripts/mutate.mjs. Pure functions over
// source text: no file or process access.

export const OPERATORS = ['comparison', 'logical', 'negate-condition', 'boolean', 'remove-not', 'number', 'empty-string', 'return-null'];

const COMPARISON_SWAPS = {
  '===': '!==',
  '!==': '===',
  '==': '!=',
  '!=': '==',
  '<': '<=',
  '<=': '<',
  '>': '>=',
  '>=': '>',
};

// Longest first, so the tokenizer reads `>>>=` before `>>` and `>`.
const PUNCTUATORS = [
  '>>>=', '...', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??=',
  '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=',
  '&=', '|=', '^=', '**', '<<', '>>',
  '{', '}', '(', ')', '[', ']', ';', ',', '<', '>', '+', '-', '*', '/', '%', '&', '|', '^',
  '!', '~', '?', ':', '=', '.', '@', '#',
];

// After these keywords a `/` starts a regular expression, not a division.
const REGEX_AFTER_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await',
]);
const CONTROL_KEYWORDS = new Set(['if', 'while', 'for', 'switch', 'catch', 'with']);

/**
 * @typedef {'ws' | 'comment' | 'string' | 'template' | 'regex' | 'number' | 'ident' | 'punct'} TokenType
 * @typedef {{ type: TokenType, value: string, start: number, end: number }} Token
 * @typedef {{ start: number, end: number, text: string }} Edit
 * @typedef {{ operator: string, offset: number, line: number, column: number, edits: Edit[], description: string }} Mutation
 */

/**
 * Splits a command line into argv on whitespace, honouring single and double
 * quotes. The command runs without a shell.
 *
 * @param {string} line
 * @returns {string[]}
 */
export function splitCommand(line) {
  const out = [];
  let current = '';
  let quote = '';
  let started = false;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = '';
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) out.push(current);
      current = '';
      started = false;
    } else {
      current += ch;
      started = true;
    }
  }
  if (quote) throw new Error('unterminated quote in --test');
  if (started) out.push(current);
  return out;
}

/**
 * @param {Token | undefined} previous
 */
function regexAllowed(previous) {
  if (!previous) return true;
  if (previous.type === 'ident') return REGEX_AFTER_KEYWORDS.has(previous.value);
  if (previous.type === 'punct') return ![')', ']', '}'].includes(previous.value);
  return false;
}

/**
 * @param {string} src
 * @param {number} start
 */
function scanQuoted(src, start) {
  const quote = src[start];
  let i = start + 1;
  while (i < src.length && src[i] !== quote) {
    if (src[i] === '\\') i += 1;
    i += 1;
  }
  return i + 1;
}

// A template literal is one opaque token, substitutions included.
/**
 * @param {string} src
 * @param {number} start
 * @returns {number}
 */
function scanTemplate(src, start) {
  let i = start + 1;
  while (i < src.length && src[i] !== '`') {
    if (src[i] === '\\') i += 2;
    else if (src[i] === '$' && src[i + 1] === '{') i = scanSubstitution(src, i + 2);
    else i += 1;
  }
  return i + 1;
}

/**
 * @param {string} src
 * @param {number} start
 * @returns {number}
 */
function scanSubstitution(src, start) {
  let depth = 1;
  let i = start;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === '\'' || ch === '"') i = scanQuoted(src, i);
    else if (ch === '`') i = scanTemplate(src, i);
    else {
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      i += 1;
    }
  }
  return i;
}

/**
 * @param {string} src
 * @param {number} start
 */
function scanRegex(src, start) {
  let i = start + 1;
  let inClass = false;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') i += 2;
    else if (ch === '\n') return -1;
    else {
      if (ch === '[') inClass = true;
      else if (ch === ']') inClass = false;
      else if (ch === '/' && !inClass) break;
      i += 1;
    }
  }
  i += 1;
  while (i < src.length && /[a-z]/i.test(src[i])) i += 1;
  return i;
}

const NUMBER_RE = /^(?:0[xX][\da-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|(?:\d[\d_]*)?\.?\d[\d_]*(?:[eE][+-]?\d+)?)n?/;

/**
 * Tokenizes ECMAScript module source well enough to find mutation sites:
 * strings, templates, comments and regular expression literals become single
 * tokens that are never mutated inside.
 *
 * @param {string} src
 * @returns {Token[]}
 */
export function tokenize(src) {
  /** @type {Token[]} */
  const tokens = [];
  /** @type {Token | undefined} */
  let previous;
  let i = 0;
  /**
   * @param {TokenType} type
   * @param {number} end
   */
  const push = (type, end) => {
    const token = { type, value: src.slice(i, end), start: i, end };
    tokens.push(token);
    if (type !== 'ws' && type !== 'comment') previous = token;
    i = end;
  };
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1] ?? '';
    if (/\s/.test(ch)) {
      let j = i + 1;
      while (j < src.length && /\s/.test(src[j])) j += 1;
      push('ws', j);
    } else if ((ch === '/' && next === '/') || (ch === '#' && next === '!' && i === 0)) {
      const end = src.indexOf('\n', i);
      push('comment', end === -1 ? src.length : end);
    } else if (ch === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      push('comment', end === -1 ? src.length : end + 2);
    } else if (ch === '\'' || ch === '"') {
      push('string', scanQuoted(src, i));
    } else if (ch === '`') {
      push('template', scanTemplate(src, i));
    } else if (ch === '/' && regexAllowed(previous)) {
      const end = scanRegex(src, i);
      push(end === -1 ? 'punct' : 'regex', end === -1 ? i + 1 : end);
    } else if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(next))) {
      const match = NUMBER_RE.exec(src.slice(i, i + 64));
      push('number', i + Math.max(match ? match[0].length : 0, 1));
    } else if (/[A-Za-z_$\u0080-￿]/.test(ch)) {
      let j = i + 1;
      while (j < src.length && /[\w$\u0080-￿]/.test(src[j])) j += 1;
      push('ident', j);
    } else {
      const punct = PUNCTUATORS.find((p) => src.startsWith(p, i));
      push('punct', i + (punct ? punct.length : 1));
    }
  }
  return tokens;
}

/**
 * @param {string} src
 * @param {number} offset
 */
function lineColumn(src, offset) {
  const before = src.slice(0, offset);
  const line = before.split('\n').length;
  return { line, column: offset - (before.lastIndexOf('\n') + 1) + 1 };
}

/**
 * @param {Token[]} code
 * @param {number} openIndex
 */
function matchingParen(code, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < code.length; i += 1) {
    if (code[i].value === '(') depth += 1;
    else if (code[i].value === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// `{` opens a function body after `=>`, or after the parameter list of a
// function, method or generator; not after `if (...)`, `for (...)` and kin.
/**
 * @param {Token[]} code
 * @param {number} index
 */
function isFunctionBodyBrace(code, index) {
  const before = code[index - 1];
  if (!before) return false;
  if (before.value === '=>') return true;
  if (before.value !== ')') return false;
  let depth = 0;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (code[i].value === ')') depth += 1;
    else if (code[i].value === '(') {
      depth -= 1;
      if (depth === 0) {
        const head = code[i - 1];
        if (!head) return false;
        if (head.type === 'ident') return !CONTROL_KEYWORDS.has(head.value);
        return head.value === '*';
      }
    }
  }
  return false;
}

/**
 * @param {string} text
 */
function numberValue(text) {
  if (/n$/.test(text) || /^0[xXoObB]/.test(text)) return null;
  const value = Number(text.replace(/_/g, ''));
  return Number.isFinite(value) ? value : null;
}

/**
 * @param {string} text
 */
function shorten(text) {
  return text.length > 32 ? `${text.slice(0, 29)}...` : text;
}

/**
 * The mutations one token offers under the enabled operators.
 *
 * @param {Token[]} code tokens without whitespace and comments
 * @param {number} index
 * @param {Set<string>} enabled
 * @returns {Array<[string, Edit[], string]>}
 */
function mutationsAt(code, index, enabled) {
  const token = code[index];
  const previous = code[index - 1];
  const replace = (text) => [{ start: token.start, end: token.end, text }];
  if (token.type === 'punct') {
    const swap = COMPARISON_SWAPS[token.value];
    if (swap && enabled.has('comparison')) return [['comparison', replace(swap), `${token.value} -> ${swap}`]];
    if ((token.value === '&&' || token.value === '||') && enabled.has('logical')) {
      const other = token.value === '&&' ? '||' : '&&';
      return [['logical', replace(other), `${token.value} -> ${other}`]];
    }
    if (token.value === '!' && enabled.has('remove-not')) return [['remove-not', replace(''), 'remove !']];
    if (token.value === '{' && enabled.has('return-null') && isFunctionBodyBrace(code, index)) {
      return [['return-null', [{ start: token.end, end: token.end, text: ' return null;' }], 'return null at function start']];
    }
    return [];
  }
  if (token.type === 'ident' && previous?.value !== '.' && previous?.value !== '?.') {
    if ((token.value === 'true' || token.value === 'false') && enabled.has('boolean')) {
      const other = token.value === 'true' ? 'false' : 'true';
      return [['boolean', replace(other), `${token.value} -> ${other}`]];
    }
    if ((token.value === 'if' || token.value === 'while') && enabled.has('negate-condition') && code[index + 1]?.value === '(') {
      const close = matchingParen(code, index + 1);
      if (close === -1) return [];
      return [['negate-condition', [
        { start: code[index + 1].end, end: code[index + 1].end, text: '!(' },
        { start: code[close].start, end: code[close].start, text: ')' },
      ], `negate ${token.value} condition`]];
    }
    return [];
  }
  if (token.type === 'number' && enabled.has('number')) {
    const value = numberValue(token.value);
    if (value === null) return [];
    return [1, -1].map((delta) => {
      const next = value + delta;
      return ['number', replace(next < 0 ? `(${next})` : String(next)), `${token.value} -> ${next}`];
    });
  }
  if (token.type === 'string' && enabled.has('empty-string') && token.value.length > 2) {
    const isModuleSpecifier = previous?.value === 'from' || previous?.value === 'import';
    if (isModuleSpecifier || token.value.slice(1, -1) === 'use strict') return [];
    const empty = token.value[0].repeat(2);
    return [['empty-string', replace(empty), `${shorten(token.value)} -> ${empty}`]];
  }
  return [];
}

/**
 * Every mutation the operators find in the source, in source order, each
 * with the text edits that produce it.
 *
 * @param {string} src
 * @param {readonly string[]} [operators]
 * @returns {Mutation[]}
 */
export function findMutations(src, operators = OPERATORS) {
  const enabled = new Set(operators);
  const code = tokenize(src).filter((t) => t.type !== 'ws' && t.type !== 'comment');
  const mutations = [];
  for (let index = 0; index < code.length; index += 1) {
    const offset = code[index].start;
    for (const [operator, edits, description] of mutationsAt(code, index, enabled)) {
      mutations.push({ operator, offset, ...lineColumn(src, offset), edits, description });
    }
  }
  return mutations;
}

/**
 * @param {string} src
 * @param {readonly Edit[]} edits
 */
export function applyEdits(src, edits) {
  let out = src;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out;
}

// Mulberry32: a small seeded generator, so a run is repeatable by --seed.
/**
 * @param {number} seed
 */
function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Up to `max` mutations picked by a seeded shuffle, back in source order.
 *
 * @template {{ offset: number }} T
 * @param {readonly T[]} items
 * @param {number} max
 * @param {number} seed
 * @returns {T[]}
 */
export function sample(items, max, seed) {
  const random = seededRandom(seed);
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, max).sort((a, b) => a.offset - b.offset);
}
