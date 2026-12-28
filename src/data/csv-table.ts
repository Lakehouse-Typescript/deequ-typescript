import { DeequError, require } from '../errors.ts';
import { type TimeZone, UTC } from '../sql/datetime.ts';
import { type DataType, NULL, sqlTypeName, STRING } from '../types/data-type.ts';
import { Schema, type SchemaInput } from '../types/schema.ts';
import { withSimilarName } from '../types/similar.ts';
import type { Needed } from '../vector/batch.ts';
import { type Batch, type Cell, VectorBuilder } from '../vector/vector.ts';
import { type CsvParser, csvParser, csvType, flatCopy } from './csv-values.ts';
import { type CsvOptions, CsvReader, type CsvRecord } from './csv.ts';
import { withoutNullType } from './values.ts';

type TakeRow = (record: CsvRecord, line: number) => void;

/**
 * Reads the rows of a file without its header.
 * @param columns the names of the columns, unless they are still to be found
 * @param start gets the names in the file and gives the function that takes the rows
 */
function openFile(
  file: string,
  options: CsvOptions,
  columns: readonly string[] | undefined,
  start: (names: readonly string[]) => TakeRow,
): CsvReader {
  const { header = true, mode = 'failfast' } = options;
  require(
    mode === 'failfast' || mode === 'permissive',
    `The mode of a CSV file is 'failfast' or 'permissive', not '${mode as string}'`,
  );
  let width = 0;
  let take: TakeRow | undefined;
  return new CsvReader(options, file, (record, line) => {
    if (take === undefined) {
      const names = header ? headerNames(record, options) : (columns ?? record.map(defaultName));
      width = names.length;
      take = start(names);
      if (header) {
        return;
      }
    }
    if (record.length !== width && mode === 'failfast') {
      const count = `${record.length} ${record.length === 1 ? 'value' : 'values'}`;
      throw new DeequError(
        'INVALID_DATA',
        `Line ${line} of ${file} has ${count} instead of ${width}`,
      );
    }
    take(record, line);
  });
}

function defaultName(_: unknown, index: number): string {
  return `_c${index}`;
}

/** Names that occur more than once get their position added, as in Spark. */
function headerNames(record: CsvRecord, { nullValue }: CsvOptions): string[] {
  const counts = new Map<string, number>();
  for (const name of record) {
    if (!name || name === nullValue) {
      continue;
    }
    const key = name.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  // A generated name must never take the place of a literal header later in the file.
  const reserved = new Set(counts.keys());
  return record.map((name, i) => {
    const missing = !name || name === nullValue;
    if (!missing && counts.get(name.toLowerCase()) === 1) {
      return flatCopy(name);
    }
    const base = missing ? defaultName(name, i) : `${name}${i}`;
    let candidate = base;
    for (let suffix = 1; reserved.has(candidate.toLowerCase()); suffix++) {
      candidate = `${base}_${suffix}`;
    }
    reserved.add(candidate.toLowerCase());
    return flatCopy(candidate);
  });
}

/** The places of the wanted columns in a file. */
function placesOf(columns: readonly string[], names: readonly string[], file: string): number[] {
  const found = new Schema(names.map((name) => ({ name, type: NULL, nullable: true })));
  return columns.map((column) => {
    const index = found.find(column);
    if (index < 0) {
      const message = `The header of ${file} has no column ${column}, only ${names.join(', ')}`;
      throw new DeequError('NO_SUCH_COLUMN', withSimilarName(message, column, names));
    }
    return index;
  });
}

/** A given schema, unless its values cannot be read from CSV. */
export function csvSchema(input: SchemaInput): Schema {
  const schema = Schema.from(input);
  schema.fields.forEach((field) => csvParser(field, UTC));
  return schema;
}

/** Finds the names and types of the columns by reading all rows. */
export class CsvColumns {
  readonly #options: CsvOptions;
  #names: readonly string[] | undefined;
  #types: DataType[] = [];

  constructor(options: CsvOptions) {
    this.#options = options;
  }

  /** Whether further rows would not change anything. */
  get isComplete(): boolean {
    return this.#names !== undefined && this.#types.every((type) => type === STRING);
  }

  get schema(): Schema {
    const names = this.#names ?? [];
    return new Schema(
      names.map((name, i) => ({ name, type: withoutNullType(this.#types[i]), nullable: true })),
    );
  }

  open(file: string): CsvReader {
    const { inferSchema = true, nullValue } = this.#options;
    return openFile(file, this.#options, this.#names, (names) => {
      if (this.#names === undefined) {
        this.#names = names;
        this.#types = names.map(() => (inferSchema ? NULL : STRING));
      }
      const places = placesOf(this.#names, names, file);
      const types = this.#types;
      return (record) => {
        for (let i = 0; i < places.length; i++) {
          const text = record[places[i]];
          if (text !== null && text !== undefined && text !== '' && text !== nullValue) {
            types[i] = csvType(types[i], text);
          }
        }
      };
    });
  }
}

/** Collects the rows of CSV files in batches. */
export class CsvTable {
  /** The batches that are full. */
  readonly ready: Batch[] = [];
  readonly #schema: Schema;
  readonly #options: CsvOptions;
  readonly #batchSize: number;
  /** Parse in schema order so every projection reports the same first invalid value. */
  readonly #columns: readonly number[];
  readonly #parsers: readonly CsvParser[];
  readonly #outputs: readonly number[];
  #builders: VectorBuilder[];
  #length = 0;

  constructor(
    schema: Schema,
    needed: Needed,
    options: CsvOptions,
    batchSize: number,
    zone: TimeZone,
  ) {
    this.#schema = schema;
    this.#options = options;
    this.#batchSize = batchSize;
    this.#outputs = [...needed];
    // Strings accept every value. Other types still need validation in failfast mode.
    this.#columns = options.mode === 'permissive'
      ? this.#outputs
      : schema.fields.flatMap((field, i) => needed.has(i) || field.type.name !== 'string' ? [i] : []);
    this.#parsers = this.#columns.map((i) => csvParser(schema.fields[i], zone));
    this.#builders = this.#newBuilders();
  }

  #newBuilders(): VectorBuilder[] {
    const { fields } = this.#schema;
    const builders: VectorBuilder[] = [];
    for (const i of this.#outputs) {
      builders[i] = new VectorBuilder(fields[i].type, this.#batchSize);
    }
    return builders;
  }

  open(file: string): CsvReader {
    const { names } = this.#schema;
    return openFile(file, this.#options, names, (found) => {
      const all = placesOf(names, found, file);
      const places = this.#columns.map((i) => all[i]);
      return (record, line) => this.#add(record, places, file, line);
    });
  }

  #add(record: CsvRecord, places: readonly number[], file: string, line: number): void {
    const { nullValue, mode } = this.#options;
    for (let i = 0; i < places.length; i++) {
      const text = record[places[i]];
      let cell: Cell = null;
      if (text !== null && text !== undefined && text !== nullValue) {
        cell = this.#parsers[i](text);
        if (cell === null && text !== '' && mode !== 'permissive') {
          throw this.#misfit(text, this.#columns[i], file, line);
        }
      }
      this.#builders[this.#columns[i]]?.append(cell);
    }
    if (++this.#length === this.#batchSize) {
      this.flush();
    }
  }

  #misfit(text: string, column: number, file: string, line: number): DeequError {
    const { name, type } = this.#schema.fields[column];
    const shown = text.length > 60 ? `${text.slice(0, 60)}...` : text;
    return new DeequError(
      'INVALID_DATA',
      `Line ${line} of ${file}, column ${name}: '${shown}' is no value of type ` +
        sqlTypeName(type),
    );
  }

  /** Puts the rows that are left into a last batch. */
  flush(): void {
    if (this.#length === 0) {
      return;
    }
    const batch = { length: this.#length, vectors: [] as Batch['vectors'][number][] };
    for (const column of this.#outputs) {
      batch.vectors[column] = this.#builders[column].build();
    }
    this.ready.push(batch);
    this.#builders = this.#newBuilders();
    this.#length = 0;
  }
}
