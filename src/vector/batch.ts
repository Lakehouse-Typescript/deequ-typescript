import type { DataType } from '../types/data-type.ts';
import { concatVectors } from './concat.ts';
import { type Batch, sliceVector, takeRows, type Vector } from './vector.ts';

/** The positions of the columns that somebody will look at. */
export type Needed = ReadonlySet<number>;

/** All columns that are in one of the sets. */
export function union(...sets: readonly Needed[]): Needed {
  return new Set(sets.flatMap((set) => [...set]));
}

/** All positions of a list of columns. */
export function allOf(columns: readonly unknown[]): Needed {
  return new Set(columns.keys());
}

/** Puts the rows of all batches into one. */
export function joinBatches(
  batches: readonly Batch[],
  types: readonly DataType[],
  needed: Needed,
): Batch {
  if (batches.length === 1) {
    return batches[0];
  }
  const vectors: Vector[] = [];
  for (const column of needed) {
    if (types[column] !== undefined) {
      const parts = batches.map((batch) => batch.vectors[column]);
      vectors[column] = concatVectors(types[column], parts);
    }
  }
  return { length: batches.reduce((sum, { length }) => sum + length, 0), vectors };
}

/** The given rows of a batch; -1 stands for a row of NULLs. */
export function takeBatch(batch: Batch, rows: Int32Array, needed: Needed): Batch {
  const vectors: Vector[] = [];
  for (const column of needed) {
    if (batch.vectors[column] !== undefined) {
      vectors[column] = takeRows(batch.vectors[column], rows);
    }
  }
  return { length: rows.length, vectors };
}

/** The rows from `start` up to `end`. */
export function sliceBatch(batch: Batch, start: number, end: number): Batch {
  if (start === 0 && end >= batch.length) {
    return batch;
  }
  const last = Math.min(end, batch.length);
  // Unlike a loop over the entries, `map` leaves the empty places empty.
  const vectors = batch.vectors.map((vector) => sliceVector(vector, start, last));
  return { length: last - start, vectors };
}

/** Cuts a batch into batches of at most `size` rows. */
export function splitBatch(batch: Batch, size: number): Batch[] {
  const parts: Batch[] = [];
  for (let start = 0; start < batch.length; start += size) {
    parts.push(sliceBatch(batch, start, start + size));
  }
  return parts;
}
