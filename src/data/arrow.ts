import { DeequError, messageOf, require } from '../errors.ts';
import { Schema } from '../types/schema.ts';
import { withSimilarName } from '../types/similar.ts';
import { type Vector, VectorBuilder } from '../vector/vector.ts';
import type { InputField } from './arrow-input.ts';
import { arrowColumn, checkFields, valid } from './arrow-values.ts';
import { type AnyRow, Dataset } from './dataset.ts';
import { batchSizeOf } from './rows.ts';

interface Layout {
  readonly schema: { readonly fields: readonly InputField[] };
  readonly numRows: number;
  readonly numCols: number;
}

interface ArrowBatch extends Layout {
  readonly columns: readonly {
    readonly type: unknown;
    readonly length: number;
    get(index: number): unknown;
  }[];
}

/** An arrow-typescript RecordBatch or Table, accessed through its public column vectors. */
export type ArrowSource = ArrowBatch | (Layout & { readonly batches: readonly ArrowBatch[] });

export interface ArrowOptions {
  /** Top-level columns, in output order. Default: all. */
  readonly columns?: readonly string[];
  /** Time zone for SQL timestamps. Default: UTC. */
  readonly timeZone?: string;
  /** Maximum rows per Deequ batch. Default: 8192. */
  readonly batchSize?: number;
}

// IPC readers may reconstruct equal type descriptors for each batch.
function sameLayout(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    !a ||
    !b ||
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    Array.isArray(a) !== Array.isArray(b)
  ) {
    return false;
  }
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (key) => Object.hasOwn(b, key) && sameLayout(Reflect.get(a, key), Reflect.get(b, key)),
    )
  );
}

function checkLayout(input: ArrowSource): readonly ArrowBatch[] {
  const fields = input?.schema?.fields;
  checkFields(fields);
  valid(input.numCols === fields.length, 'Arrow column count differs from schema');
  const batches = 'batches' in input ? input.batches : [input];
  valid(Array.isArray(batches), 'Expected Arrow batches');
  let total = 0;
  for (const batch of batches) {
    valid(
      Number.isSafeInteger(batch?.numRows) && batch.numRows >= 0 && batch.numRows <= 0x7fffffff,
      'Invalid Arrow batch length',
    );
    valid(
      Array.isArray(batch.columns) &&
        batch.columns.length === fields.length &&
        batch.numCols === fields.length &&
        Array.isArray(batch.schema?.fields) &&
        batch.schema.fields.length === fields.length,
      'Invalid Arrow batch column count',
    );
    for (const [index, field] of fields.entries()) {
      const actual = batch.schema.fields[index];
      const vector = batch.columns[index];
      valid(
        actual?.name === field.name &&
          actual.nullable === field.nullable &&
          sameLayout(actual.type, field.type),
        `Arrow schema mismatch for ${field.name}`,
      );
      valid(
        vector?.length === batch.numRows &&
          typeof vector.get === 'function' &&
          sameLayout(vector.type, field.type),
        `Invalid Arrow vector for ${field.name}`,
      );
    }
    total += batch.numRows;
  }
  valid(
    Number.isSafeInteger(total) && total === input.numRows,
    'Arrow row count differs from batches',
  );
  return batches;
}

/**
 * Wraps an Arrow table or record batch in a reusable dataset. Keep the source unchanged while
 * reading it. Each pass converts just the requested columns, in bounded batches.
 */
export function fromArrow<Row extends object = AnyRow>(
  input: ArrowSource,
  options: ArrowOptions = {},
): Dataset<Row> {
  const batches = checkLayout(input);
  const size = batchSizeOf(options.batchSize);
  const fields = input.schema.fields;
  const names = fields.map(({ name }) => name);
  const lookup = new Map(names.map((name, index) => [name.toLowerCase(), index]));
  const selected = options.columns === undefined ? names : options.columns;
  require(Array.isArray(selected), 'Expected Arrow column names');
  const used = new Set<number>();
  const columns = Array.from(selected, (name) => {
    require(typeof name === 'string', 'Expected an Arrow column name');
    const index = lookup.get(name.toLowerCase());
    if (index === undefined) {
      const message = `The Arrow input has no column ${name}, only ${names.join(', ')}`;
      throw new DeequError('NO_SUCH_COLUMN', withSimilarName(message, name, names));
    }
    require(!used.has(index), `Duplicate Arrow column ${name}`);
    used.add(index);
    return { index, ...arrowColumn(fields[index]) };
  });
  const schema = new Schema(
    columns.map(({ index, type }) => ({
      name: fields[index].name,
      nullable: fields[index].nullable,
      type,
    })),
  );
  return Dataset.fromBatches(
    schema,
    function* (needed) {
      let base = 0;
      for (const batch of batches) {
        for (let start = 0; start < batch.numRows; start += size) {
          const length = Math.min(size, batch.numRows - start);
          const vectors: Vector[] = [];
          for (const at of needed) {
            const { index, type, read } = columns[at];
            const source = batch.columns[index];
            const builder = new VectorBuilder(type, length);
            let row = start;
            try {
              for (; row < start + length; row++) builder.append(read(source.get(row)));
            } catch (cause) {
              const message = `Arrow column ${names[index]}, row ${base + row}: ${messageOf(cause)}`;
              throw new DeequError('INVALID_DATA', message, { cause });
            }
            vectors[at] = builder.build();
          }
          yield { length, vectors };
        }
        base += batch.numRows;
      }
    },
    options,
  );
}
