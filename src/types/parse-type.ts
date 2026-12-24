import { SqlError } from '../errors.ts';
import {
  type DataType,
  type Field,
  arrayOf,
  BINARY,
  BOOLEAN,
  BYTE,
  DATE,
  decimal,
  DOUBLE,
  FLOAT,
  INTEGER,
  INTERVAL,
  INTERVAL_UNITS,
  intervalKind,
  intervalOf,
  type IntervalType,
  type IntervalUnit,
  LONG,
  mapOf,
  NULL,
  SHORT,
  STRING,
  structOf,
  TIMESTAMP,
  TIMESTAMP_NTZ,
} from './data-type.ts';

const SIMPLE_TYPES: Readonly<Record<string, DataType>> = {
  bigint: LONG,
  binary: BINARY,
  bool: BOOLEAN,
  boolean: BOOLEAN,
  byte: BYTE,
  date: DATE,
  double: DOUBLE,
  float: FLOAT,
  int: INTEGER,
  integer: INTEGER,
  interval: INTERVAL,
  long: LONG,
  null: NULL,
  real: FLOAT,
  short: SHORT,
  smallint: SHORT,
  string: STRING,
  timestamp: TIMESTAMP,
  timestamp_ltz: TIMESTAMP,
  timestamp_ntz: TIMESTAMP_NTZ,
  tinyint: BYTE,
  void: NULL,
};

/** Looks up a type by name and numeric arguments, as in `decimal(10,2)` or `varchar(20)`. */
export function typeFromName(name: string, args: readonly number[]): DataType | undefined {
  const key = name.toLowerCase();
  if (key === 'decimal' || key === 'dec' || key === 'numeric') {
    return decimal(args[0] ?? 10, args[1] ?? 0);
  }
  if ((key === 'varchar' || key === 'char' || key === 'character') && args.length === 1) {
    return STRING;
  }
  return args.length === 0 ? SIMPLE_TYPES[key] : undefined;
}

/** The type `INTERVAL from TO to`, or undefined if there is none. */
export function intervalBetween(from: string, to = from): IntervalType | undefined {
  const [first, last] = [from, to].map((unit) =>
    INTERVAL_UNITS.indexOf(unit.toLowerCase() as IntervalUnit),
  );
  if (first < 0 || last < first) {
    return undefined;
  }
  const type = intervalOf(INTERVAL_UNITS[first], INTERVAL_UNITS[last]);
  return intervalKind(type) === 'calendar' ? undefined : type;
}

class TypeParser {
  readonly #text: string;
  #at = 0;

  constructor(text: string) {
    this.#text = text;
  }

  #skip(): void {
    while (/\s/.test(this.#text[this.#at] ?? '')) {
      this.#at++;
    }
  }

  #take(char: string): boolean {
    this.#skip();
    if (this.#text[this.#at] === char) {
      this.#at++;
      return true;
    }
    return false;
  }

  #expect(char: string): void {
    if (!this.#take(char)) {
      throw new SqlError(`Expected '${char}' at position ${this.#at} of type '${this.#text}'`);
    }
  }

  #word(): string {
    this.#skip();
    const quoted = this.#match(/`((?:[^`]|``)+)`/y);
    return quoted === undefined
      ? this.#require(/[\p{L}\p{N}_$-]+/uy, 'a name')
      : quoted.slice(1, -1).replaceAll('``', '`');
  }

  /** The text that a sticky pattern finds here. */
  #match(pattern: RegExp): string | undefined {
    pattern.lastIndex = this.#at;
    const found = pattern.exec(this.#text)?.[0];
    this.#at += found?.length ?? 0;
    return found;
  }

  #require(pattern: RegExp, what: string): string {
    this.#skip();
    const found = this.#match(pattern);
    if (found === undefined) {
      throw new SqlError(`Expected ${what} at position ${this.#at} of type '${this.#text}'`);
    }
    return found;
  }

  type(): DataType {
    const name = this.#word();
    const key = name.toLowerCase();
    if (key === 'array') {
      this.#expect('<');
      const element = this.type();
      this.#expect('>');
      return arrayOf(element);
    }
    if (key === 'map') {
      this.#expect('<');
      const keyType = this.type();
      this.#expect(',');
      const value = this.type();
      this.#expect('>');
      return mapOf(keyType, value);
    }
    if (key === 'struct') {
      this.#expect('<');
      const fields = this.fields('>');
      return structOf(fields);
    }
    if (key === 'interval') {
      return this.#interval();
    }
    const args: number[] = [];
    if (this.#take('(')) {
      do {
        args.push(Number(this.#require(/\d+/y, 'a whole number')));
      } while (this.#take(','));
      this.#expect(')');
    }
    const type = typeFromName(name, args);
    if (!type) {
      throw new SqlError(`Unknown data type '${name}'`);
    }
    return type;
  }

  /** What follows `interval`, as in `interval day to second`. */
  #interval(): DataType {
    const units = INTERVAL_UNITS.join('|');
    const range = this.#match(new RegExp(`\\s+(${units})(\\s+to\\s+(${units}))?\\b`, 'iy'));
    if (range === undefined) {
      return INTERVAL;
    }
    const type = intervalBetween(...(range.trim().split(/\s+to\s+/i) as [string, string?]));
    if (!type) {
      throw new SqlError(`Unknown data type 'interval${range}'`);
    }
    return type;
  }

  fields(end: '>' | ''): Field[] {
    const fields: Field[] = [];
    this.#skip();
    if (end !== '' && this.#take(end)) {
      return fields;
    }
    do {
      const name = this.#word();
      this.#take(':');
      const type = this.type();
      this.#skip();
      const nullable = this.#match(/not\s+null\b/iy) === undefined;
      fields.push({ name, type, nullable });
    } while (this.#take(','));
    if (end !== '') {
      this.#expect(end);
    }
    return fields;
  }

  finish(): void {
    this.#skip();
    if (this.#at < this.#text.length) {
      throw new SqlError(
        `Unexpected '${this.#text.slice(this.#at)}' at the end of type '${this.#text}'`,
      );
    }
  }
}

/** Parses a type such as `decimal(10,2)` or `array<struct<id: long>>`. */
export function parseType(text: string): DataType {
  const parser = new TypeParser(text);
  const type = parser.type();
  parser.finish();
  return type;
}

/** Parses a list of columns such as `id long not null, name string`. */
export function parseFields(text: string): Field[] {
  const parser = new TypeParser(text);
  const fields = parser.fields('');
  parser.finish();
  return fields;
}
