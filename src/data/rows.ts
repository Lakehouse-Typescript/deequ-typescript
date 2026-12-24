import { DeequError, messageOf, require } from '../errors.ts';
import type { TimeZone } from '../sql/datetime.ts';
import type { DataType, Field } from '../types/data-type.ts';
import { Schema } from '../types/schema.ts';
import { allOf, type Needed } from '../vector/batch.ts';
import { type Batch, cellAt, type Vector, VectorBuilder } from '../vector/vector.ts';
import {
  cellConverter,
  describe,
  fromCell,
  inferType,
  mergeTypes,
  type ToCell,
  withoutNullType,
} from './values.ts';

/** The number of rows that are processed together unless an option says otherwise. */
export const BATCH_SIZE = 8192;

/** Checks the option for the number of rows of a batch. */
export function batchSizeOf(batchSize = BATCH_SIZE): number {
  require(Number.isInteger(batchSize) && batchSize > 0, 'batchSize must be a positive integer');
  return batchSize;
}

type AnyObject = Readonly<Record<string, unknown>>;

/** Reads the value of a row, for one column. */
export type Reader = (row: number) => unknown;

/** Rejects rows that are no objects, which would only give NULLs. */
export function checkRow(row: unknown, position: number): void {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) {
    const what = Array.isArray(row) ? 'an array' : describe(row);
    throw new DeequError(
      'INVALID_DATA',
      `Row ${position} is ${what}, but rows are objects like { id: 1, name: 'x' }`,
    );
  }
}

/** Finds the columns by looking at every value. */
export function inferSchema(rows: readonly object[]): Schema {
  const types = new Map<string, DataType>();
  for (const row of rows) {
    for (const name in row) {
      const found = inferType((row as AnyObject)[name]);
      const known = types.get(name);
      if (known === undefined || known !== found) {
        types.set(name, known === undefined ? found : mergeTypes(known, found));
      }
    }
  }
  return new Schema(
    [...types].map(([name, type]) => ({ name, type: withoutNullType(type), nullable: true })),
  );
}

/** Reads columns from objects, some of which may spell a name in another case. */
export function rowReaders(rows: readonly object[], fields: readonly Field[]): Reader[] {
  let spellings: Map<string, Set<string>> | undefined;
  return fields.map(({ name }) => {
    let others: readonly string[] | undefined;
    const readOther = (row: AnyObject): unknown => {
      if (others === undefined) {
        spellings ??= spellingsOf(rows);
        others = [...(spellings.get(name.toLowerCase()) ?? [])].filter((other) => other !== name);
      }
      const key = others.find((other) => row[other] !== undefined);
      return key === undefined ? undefined : row[key];
    };
    const isInherited = name in Object.prototype;
    return (index) => {
      const row = rows[index] as AnyObject;
      const value = isInherited && !Object.hasOwn(row, name) ? undefined : row[name];
      return value === undefined ? readOther(row) : value;
    };
  });
}

/** All names that occur in the rows, by their lower case. */
function spellingsOf(rows: readonly object[]): Map<string, Set<string>> {
  const names = new Set<string>();
  for (const row of rows) {
    for (const name in row) {
      names.add(name);
    }
  }
  const spellings = new Map<string, Set<string>>();
  for (const name of names) {
    const key = name.toLowerCase();
    spellings.set(key, (spellings.get(key) ?? new Set()).add(name));
  }
  return spellings;
}

/** Converts all rows. */
export function buildBatches(
  schema: Schema,
  length: number,
  batchSize: number | undefined,
  timeZone: TimeZone,
  readers: readonly Reader[],
): Batch[] {
  const size = batchSizeOf(batchSize);
  const converters = schema.fields.map(({ type }) => cellConverter(type, timeZone));
  const all = allOf(schema.fields);
  const batches: Batch[] = [];
  for (let start = 0; start < length; start += size) {
    const end = Math.min(length, start + size);
    batches.push(buildBatch(schema, all, converters, readers, start, end));
  }
  return batches;
}

/** Converts the rows from `start` up to `end`; `offset` only shows in messages. */
function buildBatch(
  schema: Schema,
  needed: Needed,
  converters: readonly ToCell[],
  readers: readonly Reader[],
  start: number,
  end: number,
  offset = 0,
): Batch {
  const vectors: Vector[] = [];
  for (const column of needed) {
    const { name, type } = schema.fields[column];
    const [read, convert] = [readers[column], converters[column]];
    const builder = new VectorBuilder(type, end - start);
    let row = start;
    try {
      for (; row < end; row++) {
        builder.append(convert(read(row)));
      }
    } catch (error) {
      const message = `Column ${name}, row ${offset + row}: ${messageOf(error)}`;
      throw new DeequError('INVALID_DATA', message, { cause: error });
    }
    vectors[column] = builder.build();
  }
  return { length: end - start, vectors };
}

/** Reads the rows of every pass over a stream. */
export class RowStream {
  readonly #read: () => Iterable<object> | AsyncIterable<object>;
  readonly #schema: Schema;
  readonly #size: number;
  readonly #converters: readonly ToCell[];
  readonly #used = new WeakSet<object>();
  #hadRows = false;

  constructor(
    read: () => Iterable<object> | AsyncIterable<object>,
    schema: Schema,
    size: number,
    timeZone: TimeZone,
  ) {
    require(
      typeof read === 'function',
      'Dataset.fromStream needs a function that opens the rows, as they are read more than once',
    );
    this.#read = read;
    this.#schema = schema;
    this.#size = size;
    this.#converters = schema.fields.map(({ type }) => cellConverter(type, timeZone));
  }

  async *batches(needed: Needed): AsyncGenerator<Batch, void, undefined> {
    const rows = this.#open();
    let part: object[] = [];
    let offset = 0;
    const flush = (): Batch => {
      const readers = rowReaders(part, this.#schema.fields);
      const { length } = part;
      const batch = buildBatch(this.#schema, needed, this.#converters, readers, 0, length, offset);
      offset += length;
      part = [];
      return batch;
    };
    for await (const row of rows) {
      checkRow(row, offset + part.length);
      this.#hadRows = true;
      if (part.push(row) === this.#size) {
        yield flush();
      }
    }
    if (part.length > 0) {
      yield flush();
    } else if (offset === 0 && this.#hadRows) {
      throw usedUp();
    }
  }

  /** Iterators can only be read once, unlike arrays, which may be the same in every pass. */
  #open(): Iterable<object> | AsyncIterable<object> {
    const rows = this.#read();
    require(
      isIterable(rows) ||
        (typeof rows === 'object' && rows !== null && Symbol.asyncIterator in rows),
      `The function given to Dataset.fromStream has to return rows, not ${nameOf(rows)}`,
    );
    if (typeof rows === 'object' && 'next' in rows) {
      if (this.#used.has(rows)) {
        throw usedUp();
      }
      this.#used.add(rows);
    }
    return rows;
  }
}

function usedUp(): DeequError {
  return new DeequError(
    'INVALID_DATA',
    'The rows of Dataset.fromStream are used up: the function has to open them anew every time ' +
      'it is called, or the dataset has to be kept in memory with cache()',
  );
}

/** Whether `for ... of` can go through a value. */
export function isIterable(value: unknown): value is Iterable<unknown> {
  return typeof (value as Iterable<unknown> | null | undefined)?.[Symbol.iterator] === 'function';
}

/** How a message calls something that is no list of rows. */
export function nameOf(value: unknown): string {
  if (value instanceof Promise) {
    return 'a Promise; await it first';
  }
  return typeof value === 'object' && value !== null ? 'an object' : describe(value);
}

/** Adds the rows of a batch as objects to a list. */
export function appendRows(
  rows: object[],
  { length, vectors }: Batch,
  fields: readonly Field[],
): void {
  for (let r = 0; r < length; r++) {
    const row: Record<string, unknown> = {};
    for (let c = 0; c < fields.length; c++) {
      row[fields[c].name] = fromCell(cellAt(vectors[c], r), fields[c].type);
    }
    rows.push(row);
  }
}
