import { SqlError } from '../errors.ts';

/** A piece of an SQL text. */
export interface Token {
  readonly kind: 'word' | 'quoted' | 'number' | 'string' | 'symbol' | 'end';
  /** The name of an identifier, the value of a string, or the text of any other token. */
  readonly text: string;
  /** Upper case text of an unquoted word, for keywords. */
  readonly upper: string;
  readonly start: number;
  readonly end: number;
}

const NUMBER =
  /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?(?:BD|bd|Bd|bD|[LlSsYyFfDd])?(?![\p{L}\p{N}_])/uy;
const WORD = /[\p{L}\p{N}_]+/uy;
const SYMBOLS = [
  '<=>',
  '->',
  '=>',
  '||',
  '::',
  '<=',
  '>=',
  '<>',
  '!=',
  '==',
  '(',
  ')',
  '[',
  ']',
  ',',
  '.',
  '+',
  '-',
  '*',
  '/',
  '%',
  '&',
  '|',
  '^',
  '~',
  '=',
  '<',
  '>',
  '!',
  ';',
  ':',
];

/** Splits SQL text into tokens; whitespace and comments fall away. */
export function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  const push = (kind: Token['kind'], text: string, start: number, end: number): void => {
    tokens.push({ kind, text, upper: kind === 'word' ? text.toUpperCase() : '', start, end });
    at = end;
  };
  for (;;) {
    at = skipBlanks(sql, at);
    if (at >= sql.length) {
      push('end', 'end of input', sql.length, sql.length);
      return tokens;
    }
    const char = sql[at];
    if (char === '`') {
      const { text, end } = quotedName(sql, at);
      push('quoted', text, at, end);
      continue;
    }
    const isRaw = (char === 'r' || char === 'R') && (sql[at + 1] === "'" || sql[at + 1] === '"');
    if (char === "'" || char === '"' || isRaw) {
      const { text, end } = isRaw ? rawString(sql, at + 1) : quotedString(sql, at);
      push('string', text, at, end);
      continue;
    }
    NUMBER.lastIndex = at;
    const number = NUMBER.exec(sql);
    if (number) {
      push('number', number[0], at, at + number[0].length);
      continue;
    }
    WORD.lastIndex = at;
    const word = WORD.exec(sql);
    if (word) {
      push('word', word[0], at, at + word[0].length);
      continue;
    }
    const symbol = SYMBOLS.find((s) => sql.startsWith(s, at));
    if (symbol === undefined) {
      throw syntaxError(sql, at, `Unexpected character '${char}'`);
    }
    push('symbol', symbol, at, at + symbol.length);
  }
}

function skipBlanks(sql: string, from: number): number {
  let at = from;
  for (;;) {
    while (at < sql.length && /\s/.test(sql[at])) {
      at++;
    }
    if (sql.startsWith('--', at)) {
      const end = sql.indexOf('\n', at);
      at = end < 0 ? sql.length : end + 1;
    } else if (sql.startsWith('/*', at)) {
      const end = sql.indexOf('*/', at + 2);
      if (end < 0) {
        throw syntaxError(sql, at, 'A comment is not closed');
      }
      at = end + 2;
    } else {
      return at;
    }
  }
}

function quotedName(sql: string, start: number): { text: string; end: number } {
  let text = '';
  for (let at = start + 1; at < sql.length; at++) {
    if (sql[at] !== '`') {
      text += sql[at];
    } else if (sql[at + 1] === '`') {
      text += '`';
      at++;
    } else {
      return { text, end: at + 1 };
    }
  }
  throw syntaxError(sql, start, 'A quoted name is not closed');
}

function rawString(sql: string, start: number): { text: string; end: number } {
  const end = sql.indexOf(sql[start], start + 1);
  if (end < 0) {
    throw syntaxError(sql, start, 'A string is not closed');
  }
  return { text: sql.slice(start + 1, end), end: end + 1 };
}

const ESCAPES: Readonly<Record<string, string>> = {
  0: '\0',
  b: '\b',
  n: '\n',
  r: '\r',
  t: '\t',
  Z: '\u001a',
  '%': '\\%',
  _: '\\_',
};

function quotedString(sql: string, start: number): { text: string; end: number } {
  const quote = sql[start];
  let text = '';
  let at = start + 1;
  while (at < sql.length) {
    const char = sql[at];
    if (char === quote) {
      if (sql[at + 1] !== quote) {
        return { text, end: at + 1 };
      }
      text += quote;
      at += 2;
    } else {
      const part = characterAt(sql, at);
      text += part.text;
      at = part.end;
    }
  }
  throw syntaxError(sql, start, 'A string is not closed');
}

/** Reads one character or escape sequence of a string. */
function characterAt(sql: string, at: number): { text: string; end: number } {
  if (sql[at] !== '\\' || at + 1 >= sql.length) {
    return { text: sql[at], end: at + 1 };
  }
  const code =
    /^u([0-9a-fA-F]{4})/.exec(sql.slice(at + 1, at + 6)) ??
    /^U([0-9a-fA-F]{8})/.exec(sql.slice(at + 1, at + 10));
  if (code) {
    const text = String.fromCodePoint(Number.parseInt(code[1], 16));
    return { text, end: at + 1 + code[0].length };
  }
  const octal = /^[0-3][0-7]{2}/.exec(sql.slice(at + 1, at + 4));
  if (octal) {
    return { text: String.fromCharCode(Number.parseInt(octal[0], 8)), end: at + 4 };
  }
  const next = String.fromCodePoint(sql.codePointAt(at + 1) as number);
  return { text: ESCAPES[next] ?? next, end: at + 1 + next.length };
}

/** Replaces the escape sequences that a text can have between quotes. */
export function unescapeSql(text: string): string {
  let result = '';
  for (let at = 0; at < text.length; ) {
    const part = characterAt(text, at);
    result += part.text;
    at = part.end;
  }
  return result;
}

/** An error that points at a position of the SQL text. */
export function syntaxError(sql: string, at: number, reason: string): SqlError {
  const lineStart = sql.lastIndexOf('\n', at - 1) + 1;
  const lineEnd = sql.indexOf('\n', at);
  const line = sql.slice(lineStart, lineEnd < 0 ? sql.length : lineEnd);
  const row = sql.slice(0, at).split('\n').length;
  const column = at - lineStart;
  return new SqlError(
    `Syntax error at line ${row}, position ${column}: ${reason}\n${line}\n${' '.repeat(column)}^`,
  );
}
