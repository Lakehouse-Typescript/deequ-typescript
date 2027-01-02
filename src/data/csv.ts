import { DeequError, require } from '../errors.ts';
import type { DatasetOptions } from './dataset.ts';

/** How to read CSV text. */
export interface CsvOptions extends DatasetOptions {
  /** Whether the first line holds the column names. Default: true. */
  readonly header?: boolean;
  /** The character between two values. Default: a comma. */
  readonly delimiter?: string;
  /** The character around values that contain a delimiter. Default: a double quote. */
  readonly quote?: string;
  /** The character that allows a quote inside quotes; a doubled quote always does. */
  readonly escape?: string;
  /** The text that stands for NULL. Default: nothing between two delimiters. */
  readonly nullValue?: string;
  /** Set to false to read every column as a string when there is no `schema`. Default: true. */
  readonly inferSchema?: boolean;
  /**
   * What happens to a value that does not fit the type of its column, and to a row with too few or
   * too many values. `'failfast'`, the default, throws an error that names the line. `'permissive'`
   * reads NULL for the value, fills up short rows with NULL and cuts off long ones, as Spark does.
   */
  readonly mode?: 'failfast' | 'permissive';
}

/** The values of one row. */
export type CsvRecord = readonly (string | null)[];

const LINE_FEED = 10;
const CARRIAGE_RETURN = 13;
const BLANK = 32;

/** Splits CSV text that arrives in pieces into records. */
export class CsvReader {
  readonly #name: string;
  readonly #emit: (record: CsvRecord, line: number) => void;
  readonly #delimiter: number;
  /** Empty when there is none, as is the escape character. */
  readonly #quote: string;
  readonly #escape: string;
  /** The end of the last piece if it cannot be read without the next one. */
  #rest = '';
  /** Spaces after a closing quote, retained only in case the field continues. */
  #padding = '';
  #record: (string | null)[] = [];
  /** The beginning of a value that goes on in the next piece. */
  #begun = '';
  /** The line in which the value began whose quotes are open; zero outside of quotes. */
  #quotedSince = 0;
  /** The line in which the record starts, and the line breaks in it so far. */
  #line = 1;
  #breaks = 0;
  // Track split CRLF without flattening the accumulated field on every chunk.
  #quotedEndsInCr = false;
  #isFirst = true;
  #skipsLineFeed = false;
  /** The next escape character in the current piece, so that it is searched for only once. */
  #escapeAt = -1;
  #delimiterAt = -1;
  #lfAt = -1;
  #crAt = -1;

  /** `name` stands for the text in messages. */
  constructor(
    options: CsvOptions,
    name: string,
    emit: (record: CsvRecord, line: number) => void,
  ) {
    const { delimiter = ',', quote = '"', escape = '\\' } = options;
    require(
      delimiter.length === 1 && quote.length <= 1 && escape.length <= 1,
      'The delimiter, quote and escape of a CSV file are single characters',
    );
    require(delimiter !== '\r' && delimiter !== '\n', 'A CSV delimiter cannot be a line break');
    require(quote !== delimiter, 'A CSV quote cannot be the delimiter');
    require(quote !== '\r' && quote !== '\n', 'A CSV quote cannot be a line break');
    require(escape !== '\r' && escape !== '\n', 'A CSV escape cannot be a line break');
    this.#name = name;
    this.#emit = emit;
    this.#delimiter = delimiter.charCodeAt(0);
    this.#quote = quote;
    this.#escape = escape === quote ? '' : escape;
  }

  push(piece: string): void {
    const text = this.#rest + piece;
    const { length } = text;
    if (length === 0) {
      return;
    }
    let at = 0;
    if (this.#isFirst) {
      this.#isFirst = false;
      at = text.charCodeAt(0) === 0xfeff ? 1 : 0;
    } else if (this.#skipsLineFeed && text.charCodeAt(0) === LINE_FEED) {
      at = 1;
    }
    this.#skipsLineFeed = false;
    this.#rest = '';
    this.#escapeAt = -1;
    this.#lfAt = -1;
    this.#crAt = -1;
    this.#delimiterAt = -1;
    while (at < length) {
      if (this.#padding !== '') {
        at = this.#afterQuote(text, at, this.#begun);
      } else if (this.#quotedSince > 0) {
        at = this.#quoted(text, at);
      } else if (this.#begun === '' && text[at] === this.#quote) {
        this.#quotedSince = this.#line + this.#breaks;
        at = this.#quoted(text, at + 1);
      } else {
        at = this.#unquoted(text, at);
      }
    }
  }

  end(): void {
    if (this.#padding !== '' || this.#record.length > 0 || this.#begun !== '' || this.#rest !== '') {
      this.push('\n');
    }
    if (this.#quotedSince > 0) {
      throw new DeequError(
        'INVALID_DATA',
        `The quote in line ${this.#quotedSince} of ${this.#name} is never closed`,
      );
    }
  }

  /** Reads a value up to its end and gives the place behind the delimiter or line break. */
  #unquoted(text: string, start: number): number {
    const { length } = text;
    const delimiter = this.#delimiter;
    let end = start;
    const limit = Math.min(start + 64, length);
    for (; end < limit; end++) {
      const code = text.charCodeAt(end);
      if (code === delimiter || code === LINE_FEED || code === CARRIAGE_RETURN) {
        break;
      }
    }
    if (end === limit && end < length) {
      // Cache both line endings so absent CR or LF never rescans the rest of the piece.
      if (this.#lfAt < end) {
        this.#lfAt = find('\n', text, end);
      }
      if (this.#crAt < end) {
        this.#crAt = find('\r', text, end);
      }
      if (this.#delimiterAt < end) {
        this.#delimiterAt = find(String.fromCharCode(delimiter), text, end);
      }
      end = Math.min(this.#lfAt, this.#crAt, this.#delimiterAt);
    }
    if (end === length) {
      this.#begun += text.slice(start);
      return length;
    }
    if (this.#begun !== '') {
      this.#record.push(this.#begun + text.slice(start, end));
      this.#begun = '';
    } else {
      this.#record.push(end === start ? null : text.slice(start, end));
    }
    return this.#next(text, end);
  }

  /** Goes on in quotes. A value whose quotes end before it does keeps them, as in Spark. */
  #quoted(text: string, start: number): number {
    const { length } = text;
    let value = this.#begun;
    let from = start;
    let at = start;
    let quoteAt = -1;
    for (;;) {
      if (quoteAt < at) {
        quoteAt = find(this.#quote, text, at);
      }
      if (this.#escapeAt < at) {
        this.#escapeAt = find(this.#escape, text, at);
      }
      const found = Math.min(quoteAt, this.#escapeAt);
      if (found + 1 >= length) {
        this.#begun = value + this.#countBreaks(text.slice(from, found));
        this.#rest = text.slice(found);
        return length;
      }
      const next = text[found + 1];
      if (next === this.#quote || (found < quoteAt && next === this.#escape)) {
        value += this.#countBreaks(text.slice(from, found)) + next;
        this.#quotedEndsInCr = next === '\r';
        at = found + 2;
        from = at;
      } else if (found < quoteAt) {
        at = found + 1;
      } else {
        break;
      }
    }
    if (from < quoteAt) {
      value += this.#countBreaks(text.slice(from, quoteAt));
    }
    this.#quotedEndsInCr = false;
    return this.#afterQuote(text, quoteAt + 1, value);
  }

  #afterQuote(text: string, start: number, value: string): number {
    const { length } = text;
    let end = start;
    while (end < length && text.charCodeAt(end) <= BLANK && !this.#isEnd(text.charCodeAt(end))) {
      end++;
    }
    if (end === length) {
      this.#begun = value;
      this.#padding += text.slice(start);
      return length;
    }
    const padding = this.#padding;
    this.#padding = '';
    this.#quotedSince = 0;
    if (this.#isEnd(text.charCodeAt(end))) {
      this.#begun = '';
      this.#record.push(value);
      return this.#next(text, end);
    }
    this.#begun = this.#quote + value + this.#quote + padding;
    return start;
  }

  #countBreaks(text: string): string {
    if (text.length <= 16) {
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code === CARRIAGE_RETURN || (code === LINE_FEED && !this.#quotedEndsInCr)) {
          this.#breaks++;
        }
        this.#quotedEndsInCr = code === CARRIAGE_RETURN;
      }
      return text;
    }
    for (let at = text.indexOf('\r'); at >= 0; at = text.indexOf('\r', at + 1)) {
      this.#breaks++;
    }
    for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) {
      if (at === 0 ? !this.#quotedEndsInCr : text[at - 1] !== '\r') {
        this.#breaks++;
      }
    }
    if (text.length > 0) {
      this.#quotedEndsInCr = text.endsWith('\r');
    }
    return text;
  }

  #isEnd(code: number): boolean {
    return code === this.#delimiter || code === LINE_FEED || code === CARRIAGE_RETURN;
  }

  /** Goes past the delimiter or line break behind a value. */
  #next(text: string, end: number): number {
    const code = text.charCodeAt(end);
    if (code === this.#delimiter) {
      return end + 1;
    }
    const record = this.#record;
    const line = this.#line;
    this.#record = [];
    this.#line += 1 + this.#breaks;
    this.#breaks = 0;
    if (record.length > 1 || record[0] !== null) {
      this.#emit(record, line);
    }
    if (code === LINE_FEED) {
      return end + 1;
    }
    this.#skipsLineFeed = end + 1 === text.length;
    return text.charCodeAt(end + 1) === LINE_FEED ? end + 2 : end + 1;
  }
}

/** The next place of a character, or the end of the text. */
function find(char: string, text: string, from: number): number {
  const found = char === '' ? -1 : text.indexOf(char, from);
  return found < 0 ? text.length : found;
}
