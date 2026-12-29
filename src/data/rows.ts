import { DeequError, messageOf, require } from '../errors.ts';
import type { TimeZone } from '../sql/datetime.ts';
import type { DataType, Field } from '../types/data-type.ts';
import { Schema } from '../types/schema.ts';
import { allOf, type Needed } from '../vector/batch.ts';
import { type Batch, cellAt, type Vector, VectorBuilder } from '../vector/vector.ts';
import {
  captureRow,
  cellConverter,
  describe,
  fieldsOf,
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
function checkRow(row: unknown, position: number): void {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) {
    const what = Array.isArray(row) ? 'an array' : describe(row);
    throw new DeequError(
      'INVALID_DATA',
      `Row ${position} is ${what}, but rows are objects like { id: 1, name: 'x' }`,
    );
  }
}

/** Finds the columns by looking at every value. */
function inferSchema(rows: readonly object[]): Schema {
  const types = new Map<string, DataType>();
  for (const [position, row] of rows.entries()) {
    checkRow(row, position);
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

/** Advance the cursor only after the selected cells belong to their vectors. */
class RowBatch {
  readonly #columns: {
    index: number;
    name: string;
    convert: ToCell;
    builder: VectorBuilder;
  }[];
  readonly #capacity: number;
  #length = 0;
  #offset = 0;

  constructor(schema: Schema, needed: Needed, zone: TimeZone, size: number) {
    this.#capacity = Math.min(size, 64);
    this.#columns = [...needed].map((index) => {
      const { name, type } = schema.fields[index];
      const builder = new VectorBuilder(type, this.#capacity);
      return { index, name, convert: cellConverter(type, zone), builder };
    });
  }

  get length(): number {
    return this.#length;
  }

  append(row: object): void {
    const position = this.#offset + this.#length;
    checkRow(row, position);
    const read = fieldsOf(row);
    for (const { name, convert, builder } of this.#columns) {
      try {
        builder.append(convert(read(name)));
      } catch (error) {
        const message = `Column ${name}, row ${position}: ${messageOf(error)}`;
        throw new DeequError('INVALID_DATA', message, { cause: error });
      }
    }
    this.#length++;
  }

  flush(): Batch {
    const vectors: Vector[] = [];
    for (const column of this.#columns) {
      vectors[column.index] = column.builder.build();
      column.builder = new VectorBuilder(column.builder.type, this.#capacity);
    }
    const length = this.#length;
    this.#offset += length;
    this.#length = 0;
    return { length, vectors };
  }
}

/** Schema inference needs a second pass over the values of a single-pass iterable. */
function captured(row: object, position: number): object {
  checkRow(row, position);
  try {
    return captureRow(row);
  } catch (error) {
    throw new DeequError('INVALID_DATA', `Row ${position}: ${messageOf(error)}`, { cause: error });
  }
}

export function readRows(
  rows: Iterable<object>,
  schema: Schema | undefined,
  size: number,
  zone: TimeZone,
): { schema: Schema; batches: Batch[] } {
  if (!schema) {
    const list: readonly object[] = Array.isArray(rows) ? rows : Array.from(rows, captured);
    schema = inferSchema(list);
    rows = list;
  }
  const result = new RowBatch(schema, allOf(schema.fields), zone, size);
  const batches: Batch[] = [];
  for (const row of rows) {
    result.append(row);
    if (result.length === size) batches.push(result.flush());
  }
  if (result.length) batches.push(result.flush());
  return { schema, batches };
}

/** Column inputs can fill one vector at a time. */
export function readColumns(
  schema: Schema,
  length: number,
  batchSize: number | undefined,
  timeZone: TimeZone,
  readers: readonly Reader[],
): Batch[] {
  const size = batchSizeOf(batchSize);
  const converters = schema.fields.map(({ type }) => cellConverter(type, timeZone));
  const batches: Batch[] = [];
  for (let start = 0; start < length; start += size) {
    const end = Math.min(length, start + size);
    const vectors = schema.fields.map(({ name, type }, column) => {
      const [read, convert] = [readers[column], converters[column]];
      const builder = new VectorBuilder(type, end - start);
      let row = start;
      try {
        for (; row < end; row++) {
          builder.append(convert(read(row)));
        }
      } catch (error) {
        const message = `Column ${name}, row ${row}: ${messageOf(error)}`;
        throw new DeequError('INVALID_DATA', message, { cause: error });
      }
      return builder.build();
    });
    batches.push({ length: end - start, vectors });
  }
  return batches;
}

/** Reads the rows of every pass over a stream. */
export class RowStream {
  readonly #read: () => Iterable<object> | AsyncIterable<object>;
  readonly #schema: Schema;
  readonly #size: number;
  readonly #zone: TimeZone;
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
    this.#zone = timeZone;
  }

  async *batches(needed: Needed): AsyncGenerator<Batch, void, undefined> {
    const rows = this.#open();
    const batch = new RowBatch(this.#schema, needed, this.#zone, this.#size);
    let empty = true;
    for await (const row of rows) {
      batch.append(row);
      empty = false;
      this.#hadRows = true;
      if (batch.length === this.#size) {
        yield batch.flush();
      }
    }
    if (batch.length) {
      yield batch.flush();
    } else if (empty && this.#hadRows) {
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
      const { name, type } = fields[c];
      const value = fromCell(cellAt(vectors[c], r), type);
      if (name === '__proto__') {
        Object.defineProperty(row, name, { value, enumerable: true, writable: true, configurable: true });
      } else {
        row[name] = value;
      }
    }
    rows.push(row);
  }
}
