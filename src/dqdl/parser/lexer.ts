import { DeequError } from '../../errors.ts';

export interface Token {
  /** `now` is the function call `now()`, which is one word in DQDL. */
  readonly kind: 'word' | 'number' | 'string' | 'symbol' | 'now' | 'end';
  /** The token as it was written, but a string without its quotes. */
  readonly text: string;
  readonly start: number;
}

const BLANK = /(?:\s+|#[^\n]*)+/y;
const WORD = /[a-zA-Z0-9_.]+/y;
const NUMBER = /^\d+(?:\.\d+)?$/;
const SYMBOL = />=|<=|[:,{}[\]()=><!$+\-/*]/y;

/** Splits DQDL text into tokens; whitespace and comments fall away. */
export function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  const match = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = at;
    return pattern.exec(text)?.[0];
  };
  for (;;) {
    at += match(BLANK)?.length ?? 0;
    const start = at;
    if (at >= text.length) {
      tokens.push({ kind: 'end', text: 'the end', start });
      return tokens;
    }
    if (text[at] === '"') {
      const end = closingQuote(text, at);
      tokens.push({ kind: 'string', text: text.slice(at + 1, end), start });
      at = end + 1;
      continue;
    }
    const word = match(WORD);
    if (word === 'now' && text.startsWith('now()', at)) {
      tokens.push({ kind: 'now', text: 'now()', start });
      at += 5;
      continue;
    }
    const symbol = word ?? match(SYMBOL);
    if (symbol === undefined) {
      throw syntaxError(text, at, `Unexpected character '${text[at]}'`);
    }
    const kind = word === undefined ? 'symbol' : NUMBER.test(word) ? 'number' : 'word';
    tokens.push({ kind, text: symbol, start });
    at += symbol.length;
  }
}

/** The end of a quoted text. Without a plain quote, the last one with a backslash ends it. */
function closingQuote(text: string, start: number): number {
  let escaped = -1;
  for (let at = start + 1; at < text.length; at++) {
    if (text[at] === '"') {
      return at;
    }
    if (text[at] === '\\') {
      at++;
      if (text[at] === '"') {
        escaped = at;
      }
    }
  }
  if (escaped < 0) {
    throw syntaxError(text, start, 'A quoted text is not closed');
  }
  return escaped;
}

export function rulesetError(message: string): DeequError {
  return new DeequError('INVALID_RULESET', `Parsing Error: ${message}`);
}

/** An error that points at a position of the text. */
export function syntaxError(text: string, at: number, reason: string): DeequError {
  const lineStart = text.lastIndexOf('\n', at - 1) + 1;
  const line = text.slice(0, lineStart).split('\n').length;
  return rulesetError(`line ${line}:${at - lineStart} ${reason}`);
}
