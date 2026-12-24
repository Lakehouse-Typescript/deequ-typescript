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
  intervalOf,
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
  interval: intervalOf('calendar'),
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
    if (this.#text[this.#at] === '`') {
      const end = this.#text.indexOf('`', this.#at + 1);
      if (end > 0) {
        const word = this.#text.slice(this.#at + 1, end);
        this.#at = end + 1;
        return word;
      }
    }
    const match = /^[\p{L}\p{N}_$-]+/u.exec(this.#text.slice(this.#at));
    if (!match) {
      throw new SqlError(`Expected a name at position ${this.#at} of type '${this.#text}'`);
    }
    this.#at += match[0].length;
    return match[0];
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
    const args: number[] = [];
    if (this.#take('(')) {
      do {
        args.push(Number(this.#word()));
      } while (this.#take(','));
      this.#expect(')');
    }
    const type = typeFromName(name, args);
    if (!type) {
      throw new SqlError(`Unknown data type '${name}'`);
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
      let nullable = true;
      this.#skip();
      const rest = /^not\s+null\b/i.exec(this.#text.slice(this.#at));
      if (rest) {
        this.#at += rest[0].length;
        nullable = false;
      }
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
