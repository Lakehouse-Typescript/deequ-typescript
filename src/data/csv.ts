import { DeequError } from '../errors.ts';
import { castCell, parseDouble } from '../sql/cast.ts';
import { parseDate, parseTimestampText, type TimeZone, UTC } from '../sql/datetime.ts';
import {
  BOOLEAN,
  type DataType,
  DATE,
  DOUBLE,
  INTEGER,
  LONG,
  NULL,
  STRING,
  TIMESTAMP,
} from '../types/data-type.ts';
import { Schema, type SchemaInput } from '../types/schema.ts';
import { allOf, type Needed } from '../vector/batch.ts';
import { type Batch, VectorBuilder } from '../vector/vector.ts';

export interface CsvOptions {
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
  /** The columns; without it the types are found by reading the values. */
  readonly schema?: SchemaInput;
  /** Set to false to read every column as a string when there is no `schema`. Default: true. */
  readonly inferSchema?: boolean;
  /** The time zone of timestamps without one. Default: UTC. */
  readonly timeZone?: string;
}

/** Splits CSV text that arrives in pieces into records. */
export class CsvReader {
  readonly #delimiter: string;
  readonly #quote: string;
  readonly #escape: string;
  readonly #emit: (record: (string | null)[]) => void;
  #text = '';
  #record: (string | null)[] = [];
  #isFirst = true;

  constructor(options: CsvOptions, emit: (record: (string | null)[]) => void) {
    this.#delimiter = options.delimiter ?? ',';
    this.#quote = options.quote ?? '"';
    this.#escape = options.escape ?? '\\';
    this.#emit = emit;
    if (this.#delimiter.length !== 1 || this.#quote.length > 1 || this.#escape.length > 1) {
      throw new DeequError(
        'INVALID_ARGUMENT',
        'The delimiter, quote and escape of a CSV file are single characters',
      );
    }
  }

  push(text: string): void {
    this.#text += text;
    if (this.#isFirst && this.#text.length > 0) {
      this.#text = this.#text.replace(/^\ufeff/, '');
      this.#isFirst = false;
    }
    this.#parse(false);
  }

  end(): void {
    this.#parse(true);
  }

  #parse(isEnd: boolean): void {
    const text = this.#text;
    const { length } = text;
    let recordStart = 0;
    let at = 0;
    this.#record = [];
    while (at < length) {
      const field = this.#field(text, at, isEnd);
      if (field === undefined) {
        break;
      }
      this.#record.push(field.value);
      at = field.end;
      if (at < length && text[at] === this.#delimiter) {
        at++;
        if (at === length) {
          if (!isEnd) {
            break;
          }
          this.#record.push(null);
        } else {
          continue;
        }
      } else if (at < length) {
        if (text[at] === '\r') {
          if (at + 1 === length && !isEnd) {
            break;
          }
          at += text[at + 1] === '\n' ? 2 : 1;
        } else {
          at++;
        }
      } else if (!isEnd) {
        break;
      }
      this.#finish();
      recordStart = at;
    }
    this.#text = text.slice(recordStart);
    if (isEnd) {
      this.#text = '';
    }
  }

  #finish(): void {
    const record = this.#record;
    this.#record = [];
    if (record.length > 1 || record[0] !== null) {
      this.#emit(record);
    }
  }

  /** Reads one value; undefined when its end has not arrived yet. */
  #field(
    text: string,
    start: number,
    isEnd: boolean,
  ): { value: string | null; end: number } | undefined {
    const isEndOfField = (at: number) =>
      at >= text.length || text[at] === this.#delimiter || text[at] === '\n' || text[at] === '\r';
    if (this.#quote === '' || text[start] !== this.#quote) {
      let end = start;
      while (!isEndOfField(end)) {
        end++;
      }
      return end === text.length && !isEnd
        ? undefined
        : { value: end === start ? null : text.slice(start, end), end };
    }
    let value = '';
    let from = start + 1;
    for (let at = start + 1; at < text.length; at++) {
      const char = text[at];
      if (char === this.#quote) {
        if (text[at + 1] === this.#quote) {
          value += text.slice(from, at + 1);
          at++;
          from = at + 1;
        } else if (at + 1 === text.length && !isEnd) {
          return undefined;
        } else {
          value += text.slice(from, at);
          let end = at + 1;
          while (!isEndOfField(end)) {
            end++;
          }
          return { value: value + text.slice(at + 1, end), end };
        }
      } else if (char === this.#escape && text[at + 1] === this.#quote) {
        value += text.slice(from, at) + this.#quote;
        at++;
        from = at + 1;
      }
    }
    if (!isEnd) {
      return undefined;
    }
    throw new DeequError('INVALID_DATA', 'The CSV text ends inside a quoted value');
  }
}

const TYPE_ORDER = [NULL, INTEGER, LONG, DOUBLE] as const;

/** The type of one CSV value, given the type of the values before it. */
export function csvType(known: DataType, text: string | null): DataType {
  if (text === null || known === STRING) {
    return known;
  }
  const found = csvValueType(text);
  if (known === NULL || known === found) {
    return found;
  }
  const [a, b] = [TYPE_ORDER.indexOf(known as never), TYPE_ORDER.indexOf(found as never)];
  if (a > 0 && b > 0) {
    return TYPE_ORDER[Math.max(a, b)];
  }
  const isTime = (type: DataType) => type === DATE || type === TIMESTAMP;
  return isTime(known) && isTime(found) ? TIMESTAMP : STRING;
}

function csvValueType(text: string): DataType {
  if (/^[+-]?\d+$/.test(text)) {
    const value = BigInt(text);
    if (BigInt.asIntN(32, value) === value) {
      return INTEGER;
    }
    return BigInt.asIntN(64, value) === value ? LONG : DOUBLE;
  }
  if (parseDouble(text) !== null && text.trim() === text) {
    return DOUBLE;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(text) && parseDate(text) !== null) {
    return DATE;
  }
  if (/^\d{4}-\d{2}-\d{2}[ T]/.test(text) && parseTimestampText(text) !== null) {
    return TIMESTAMP;
  }
  return /^(true|false)$/i.test(text) ? BOOLEAN : STRING;
}

/** Turns CSV records into batches, once the columns are known. */
export class CsvTable {
  readonly schema: Schema;
  readonly #zone: TimeZone;
  readonly #nullValue: string | undefined;
  readonly #batchSize: number;
  readonly #columns: readonly number[];
  #builders: VectorBuilder[] = [];
  #length = 0;
  readonly ready: Batch[] = [];

  constructor(
    schema: Schema,
    options: CsvOptions,
    batchSize: number,
    zone: TimeZone = UTC,
    needed: Needed = allOf(schema.fields),
  ) {
    this.schema = schema;
    this.#columns = [...needed];
    this.#zone = zone;
    this.#nullValue = options.nullValue;
    this.#batchSize = batchSize;
    this.#builders = this.#newBuilders();
  }

  /** A builder for every needed column; the places of the others are empty. */
  #newBuilders(): VectorBuilder[] {
    const builders: VectorBuilder[] = [];
    for (const i of this.#columns) {
      builders[i] = new VectorBuilder(this.schema.fields[i].type, this.#batchSize);
    }
    return builders;
  }

  add(record: readonly (string | null)[]): void {
    const { fields } = this.schema;
    for (const i of this.#columns) {
      const text = record[i] ?? null;
      const { type } = fields[i];
      if (text === null || text === this.#nullValue) {
        this.#builders[i].append(null);
      } else {
        this.#builders[i].append(
          type.name === 'string' ? text : castCell(text, STRING, type, this.#zone),
        );
      }
    }
    if (++this.#length === this.#batchSize) {
      this.flush();
    }
  }

  flush(): void {
    const length = this.#length;
    if (length > 0) {
      this.ready.push({ length, vectors: this.#builders.map((builder) => builder.build()) });
      this.#builders = this.#newBuilders();
      this.#length = 0;
    }
  }
}

/** The names of the columns: from the header, or `_c0`, `_c1` and so on. */
export function csvNames(record: readonly (string | null)[], hasHeader: boolean): string[] {
  return record.map((name, i) => (hasHeader && name !== null && name !== '' ? name : `_c${i}`));
}
