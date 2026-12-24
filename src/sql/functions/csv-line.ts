import { trimBlanks } from './text.ts';

/** The characters that give a line of CSV its form. */
export interface CsvFormat {
  readonly separator: string;
  readonly quote: string;
  readonly escape: string;
  /** Whether blanks before and after values are left out. */
  readonly trimsStart: boolean;
  readonly trimsEnd: boolean;
}

/** A value of a line: whether it was in quotes matters for empty texts. */
export interface CsvValue {
  readonly text: string;
  readonly isQuoted: boolean;
}

/** Splits a line of CSV into its values. The line may contain line breaks. */
export function splitCsvLine(line: string, format: CsvFormat): CsvValue[] {
  return new LineReader(line, format).values();
}

function isBlank(char: string): boolean {
  return char !== '' && char <= ' ';
}

class LineReader {
  readonly #line: string;
  readonly #format: CsvFormat;
  #at = 0;

  constructor(line: string, format: CsvFormat) {
    this.#line = line;
    this.#format = format;
  }

  /** The character here, or an empty text at the end. */
  get #char(): string {
    return this.#line.charAt(this.#at);
  }

  get #isAtSeparator(): boolean {
    return this.#line.startsWith(this.#format.separator, this.#at);
  }

  values(): CsvValue[] {
    const values: CsvValue[] = [];
    for (;;) {
      while (this.#format.trimsStart && isBlank(this.#char) && !this.#isAtSeparator) {
        this.#at++;
      }
      if (this.#char === this.#format.quote) {
        values.push({ text: this.#quoted(), isQuoted: true });
      } else {
        const text = this.#untilSeparator();
        values.push({
          text: this.#format.trimsEnd ? trimBlanks(text, 'end', 0) : text,
          isQuoted: false,
        });
      }
      if (this.#at >= this.#line.length) {
        return values;
      }
      this.#at += this.#format.separator.length;
    }
  }

  #untilSeparator(): string {
    const found = this.#line.indexOf(this.#format.separator, this.#at);
    const end = found < 0 ? this.#line.length : found;
    const text = this.#line.slice(this.#at, end);
    this.#at = end;
    return text;
  }

  /**
   * Reads a value in quotes. If something follows the closing quote, the quotes belong to the
   * value, which then goes on to the next separator.
   */
  #quoted(): string {
    const { quote, escape } = this.#format;
    if (this.#at + 1 === this.#line.length) {
      return this.#untilSeparator();
    }
    let value = '';
    let before = '';
    for (this.#at++; this.#at < this.#line.length; this.#at++) {
      const char = this.#char;
      if (before === quote && (isBlank(char) || this.#isAtSeparator)) {
        break;
      }
      if (char === escape && before === escape) {
        value += escape;
        before = '';
      } else if (char === quote || char === escape) {
        if (before === quote) {
          value += quote;
        } else if (before === escape) {
          value += quote;
          before = '';
          continue;
        }
        before = char;
      } else if (before === quote) {
        return `${quote}${value}${quote}${this.#untilSeparator()}`;
      } else {
        value += before === escape ? escape + char : char;
        before = char;
      }
    }
    const blanks = this.#at;
    while (isBlank(this.#char) && !this.#isAtSeparator) {
      this.#at++;
    }
    if (this.#at >= this.#line.length || this.#isAtSeparator) {
      return value;
    }
    this.#at = blanks;
    return `${quote}${value}${quote}${this.#untilSeparator()}`;
  }
}

/** Puts a value into quotes if a reader would not find its end otherwise. */
export function quoteCsv(text: string, format: CsvFormat, isFirst: boolean): string {
  const { quote, escape, separator } = format;
  const start = format.trimsStart ? trimBlanks(text, 'start', 0) : text;
  const shown = format.trimsEnd ? trimBlanks(start, 'end', 0) : start;
  const isSpecial =
    (isFirst && text.startsWith('#')) ||
    /[\n\r]/.test(start) ||
    start.includes(separator) ||
    start.includes(quote);
  if (!isSpecial) {
    return shown;
  }
  let inside = '';
  for (const char of shown) {
    inside += char === quote || char === escape ? escape + char : char;
  }
  return `${quote}${inside}${quote}`;
}
