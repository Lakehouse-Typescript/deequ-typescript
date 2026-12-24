/** A number in a JSON text, kept as written; `NaN` and `Infinity` are possible too. */
export class JsonNumber {
  readonly text: string;
  readonly isInteger: boolean;

  constructor(text: string, isInteger: boolean) {
    this.text = text;
    this.isInteger = isInteger;
  }
}

/** An object in a JSON text. The same name can come more than once. */
export class JsonObject {
  readonly names: readonly string[];
  readonly values: readonly JsonNode[];

  constructor(names: readonly string[], values: readonly JsonNode[]) {
    this.names = names;
    this.values = values;
  }
}

/** A value read from a JSON text. */
export type JsonNode =
  | null
  | boolean
  | string
  | JsonNumber
  | JsonObject
  | readonly JsonNode[];

/** What a JSON text may contain apart from standard JSON. */
export interface JsonRules {
  readonly allowComments?: boolean;
  readonly allowUnquotedFieldNames?: boolean;
  readonly allowSingleQuotes?: boolean;
  readonly allowNumericLeadingZeros?: boolean;
  readonly allowNonNumericNumbers?: boolean;
  readonly allowBackslashEscapingAnyCharacter?: boolean;
  readonly allowUnquotedControlChars?: boolean;
}

/** Whether a text has nothing but blanks, which is not an error for Spark's JSON functions. */
export function isBlankJson(text: string): boolean {
  return /^[ \t\r\n]*$/.test(text);
}

/**
 * Reads the first value of a JSON text; undefined if it is malformed. What follows the value does
 * not matter, as Spark does not look at it.
 */
export function readJson(text: string, rules: JsonRules): JsonNode | undefined {
  return new JsonReader(text, rules).root();
}

const MAX_DEPTH = 1000;
const MAX_DIGITS = 1000;

const TAB = 9;
const NEWLINE = 10;
const RETURN = 13;
const SPACE = 32;
const QUOTE = 34;
const APOSTROPHE = 39;
const COMMA = 44;
const COLON = 58;
const OPEN_BRACKET = 91;
const BACKSLASH = 92;
const CLOSE_BRACKET = 93;
const OPEN_BRACE = 123;
const CLOSE_BRACE = 125;

const ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '/': '/',
  '\\': '\\',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

const WORDS: readonly (readonly [string, JsonNode])[] = [
  ['true', true],
  ['false', false],
  ['null', null],
];

const ODD_NUMBERS: readonly (readonly [string, string])[] = [
  ['NaN', 'NaN'],
  ['Infinity', 'Infinity'],
  ['+INF', 'Infinity'],
  ['+Infinity', 'Infinity'],
  ['-INF', '-Infinity'],
  ['-Infinity', '-Infinity'],
];

const NUMBER = /-?(?:0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/y;
const LOOSE_NUMBER = /-?\d+(\.\d+)?([eE][+-]?\d+)?/y;
const PLAIN_NAME = /[\p{L}\p{N}_$@#*+-]+/uy;
const COMMENT = /\/\/[^\n\r]*|\/\*[^]*?\*\//y;
const WORD_PART = /[\p{L}\p{N}_$]/u;

class JsonReader {
  readonly #text: string;
  readonly #rules: JsonRules;
  #at = 0;
  #depth = 0;

  constructor(text: string, rules: JsonRules) {
    this.#text = text;
    this.#rules = rules;
  }

  root(): JsonNode | undefined {
    const value = this.#value();
    const isDigits = value instanceof JsonNumber && /\d/.test(value.text);
    return isDigits && /[^ \t\r\n]/.test(this.#text[this.#at] ?? '') ? undefined : value;
  }

  #skipBlanks(): void {
    for (;;) {
      const code = this.#text.charCodeAt(this.#at);
      if (code === SPACE || code === NEWLINE || code === TAB || code === RETURN) {
        this.#at++;
      } else if (!this.#rules.allowComments || !this.#match(COMMENT)) {
        return;
      }
    }
  }

  /** The text that a sticky pattern finds here. */
  #match(pattern: RegExp): RegExpExecArray | null {
    pattern.lastIndex = this.#at;
    const match = pattern.exec(this.#text);
    if (match) {
      this.#at = pattern.lastIndex;
    }
    return match;
  }

  /** Skips blanks and then a character, if it is there. */
  #take(code: number): boolean {
    this.#skipBlanks();
    if (this.#text.charCodeAt(this.#at) !== code) {
      return false;
    }
    this.#at++;
    return true;
  }

  #value(): JsonNode | undefined {
    this.#skipBlanks();
    const code = this.#text.charCodeAt(this.#at);
    switch (code) {
      case QUOTE:
        this.#at++;
        return this.#string(code);
      case APOSTROPHE:
        this.#at++;
        return this.#rules.allowSingleQuotes ? this.#string(code) : undefined;
      case OPEN_BRACE:
      case OPEN_BRACKET: {
        this.#at++;
        if (++this.#depth > MAX_DEPTH) {
          return undefined;
        }
        const nested = code === OPEN_BRACE ? this.#object() : this.#array();
        this.#depth--;
        return nested;
      }
      default:
        return this.#number() ?? this.#word();
    }
  }

  #array(): JsonNode | undefined {
    const items: JsonNode[] = [];
    if (this.#take(CLOSE_BRACKET)) {
      return items;
    }
    for (;;) {
      const item = this.#value();
      if (item === undefined) {
        return undefined;
      }
      items.push(item);
      if (this.#take(CLOSE_BRACKET)) {
        return items;
      }
      if (!this.#take(COMMA)) {
        return undefined;
      }
    }
  }

  #object(): JsonNode | undefined {
    const names: string[] = [];
    const values: JsonNode[] = [];
    if (this.#take(CLOSE_BRACE)) {
      return new JsonObject(names, values);
    }
    for (;;) {
      const name = this.#name();
      if (name === undefined || !this.#take(COLON)) {
        return undefined;
      }
      const value = this.#value();
      if (value === undefined) {
        return undefined;
      }
      names.push(name);
      values.push(value);
      if (this.#take(CLOSE_BRACE)) {
        return new JsonObject(names, values);
      }
      if (!this.#take(COMMA)) {
        return undefined;
      }
    }
  }

  #name(): string | undefined {
    this.#skipBlanks();
    const code = this.#text.charCodeAt(this.#at);
    if (code === QUOTE || (code === APOSTROPHE && this.#rules.allowSingleQuotes)) {
      this.#at++;
      return this.#string(code);
    }
    return this.#rules.allowUnquotedFieldNames ? this.#match(PLAIN_NAME)?.[0] : undefined;
  }

  /** Reads the rest of a string that ends with the given quote. */
  #string(quote: number): string | undefined {
    const text = this.#text;
    let result = '';
    let start = this.#at;
    for (let at = start; at < text.length; at++) {
      const code = text.charCodeAt(at);
      if (code === quote) {
        this.#at = at + 1;
        return result + text.slice(start, at);
      }
      if (code === BACKSLASH) {
        const escaped = this.#escape(at + 1);
        if (escaped === undefined) {
          return undefined;
        }
        result += text.slice(start, at) + escaped;
        at += text[at + 1] === 'u' ? 5 : 1;
        start = at + 1;
      } else if (code < SPACE && !this.#rules.allowUnquotedControlChars) {
        return undefined;
      }
    }
    return undefined;
  }

  #escape(at: number): string | undefined {
    const char = this.#text[at];
    if (char === 'u') {
      const digits = this.#text.slice(at + 1, at + 5);
      return /^[\da-fA-F]{4}$/.test(digits)
        ? String.fromCharCode(Number.parseInt(digits, 16))
        : undefined;
    }
    const isAllowed =
      this.#rules.allowBackslashEscapingAnyCharacter ||
      (char === "'" && this.#rules.allowSingleQuotes);
    return ESCAPES[char] ?? (isAllowed ? char : undefined);
  }

  #number(): JsonNumber | undefined {
    const start = this.#at;
    const isLoose = this.#rules.allowNumericLeadingZeros;
    const match = this.#match(isLoose ? LOOSE_NUMBER : NUMBER);
    if (!match) {
      return undefined;
    }
    const [text, fraction, exponent] = match;
    // A number that goes on in a wrong way, such as `01`, `1.` or `1e`.
    if (/[\d.eE]/.test(this.#text[this.#at] ?? '') || text.length > MAX_DIGITS) {
      this.#at = start;
      return undefined;
    }
    return new JsonNumber(text, fraction === undefined && exponent === undefined);
  }

  #word(): JsonNode | undefined {
    for (const [word, value] of WORDS) {
      if (this.#takeWord(word)) {
        return value;
      }
    }
    if (this.#rules.allowNonNumericNumbers) {
      for (const [word, text] of ODD_NUMBERS) {
        if (this.#takeWord(word)) {
          return new JsonNumber(text, false);
        }
      }
    }
    return undefined;
  }

  #takeWord(word: string): boolean {
    const end = this.#at + word.length;
    if (!this.#text.startsWith(word, this.#at) || WORD_PART.test(this.#text[end] ?? '')) {
      return false;
    }
    this.#at = end;
    return true;
  }
}
