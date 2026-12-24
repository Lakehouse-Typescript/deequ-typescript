import { Grouper } from '../data/grouping.ts';
import type { DataType } from '../types/data-type.ts';
import { cellAt, type Cell, type StringVector, type Vector } from '../vector/vector.ts';
import { compareCells, compareStrings } from './compare.ts';

export interface SortKey {
  readonly vector: Vector;
  readonly descending: boolean;
  readonly nullsFirst: boolean;
}

/** The positions of the rows in the order of the keys; equal rows keep their order. */
export function sortRows(keys: readonly SortKey[], length: number): Int32Array {
  let rows = new Int32Array(length);
  for (let i = 0; i < length; i++) {
    rows[i] = i;
  }
  let spare = new Int32Array(length);
  // Sorting by the last key first and keeping ties in place sorts by all keys.
  for (let k = keys.length - 1; k >= 0; k--) {
    const { low, high, nulls } = sortableWords(keys[k]);
    for (const words of [low, high]) {
      if (words === undefined) {
        continue;
      }
      for (let shift = 0; shift < 32; shift += 8) {
        if (sortByByte(words, shift, rows, spare)) {
          [rows, spare] = [spare, rows];
        }
      }
    }
    if (nulls !== null && moveNulls(nulls, keys[k].nullsFirst, rows, spare)) {
      [rows, spare] = [spare, rows];
    }
  }
  return rows;
}

/** One pass of a radix sort. Gives false, and writes nothing, when all bytes are equal. */
function sortByByte(
  words: Uint32Array,
  shift: number,
  from: Int32Array,
  to: Int32Array,
): boolean {
  const starts = new Uint32Array(257);
  const { length } = from;
  for (let i = 0; i < length; i++) {
    starts[((words[i] >>> shift) & 255) + 1]++;
  }
  if (length === 0 || starts[((words[0] >>> shift) & 255) + 1] === length) {
    return false;
  }
  for (let b = 1; b < 256; b++) {
    starts[b] += starts[b - 1];
  }
  for (let i = 0; i < length; i++) {
    const row = from[i];
    to[starts[(words[row] >>> shift) & 255]++] = row;
  }
  return true;
}

function moveNulls(
  nulls: Uint8Array,
  nullsFirst: boolean,
  from: Int32Array,
  to: Int32Array,
): boolean {
  let count = 0;
  for (let i = 0; i < from.length; i++) {
    count += nulls[i];
  }
  if (count === 0) {
    return false;
  }
  let nextNull = nullsFirst ? 0 : from.length - count;
  let nextValue = nullsFirst ? count : 0;
  for (let i = 0; i < from.length; i++) {
    const row = from[i];
    if (nulls[row] === 1) {
      to[nextNull++] = row;
    } else {
      to[nextValue++] = row;
    }
  }
  return true;
}

interface SortableWords {
  /** Unsigned words that compare like the values; `high` is absent when `low` is enough. */
  readonly low: Uint32Array;
  readonly high?: Uint32Array;
  readonly nulls: Uint8Array | null;
}

function sortableWords({ vector, descending }: SortKey): SortableWords {
  const { length, nulls } = vector;
  if (vector.kind === 'boolean') {
    // What stands in the place of a NULL must not change the order.
    const low = Uint32Array.from({ length }, (_, i) =>
      nulls !== null && nulls[i] === 1 ? 0 : vector.values[i],
    );
    return { low: descending ? flip(low) : low, nulls };
  }
  if (vector.kind !== 'number') {
    const low = ranks(vector);
    return { low: descending ? flip(low) : low, nulls };
  }
  const doubles = new Float64Array(length);
  for (let i = 0; i < length; i++) {
    // Adding 0 turns -0 into 0.
    doubles[i] = nulls !== null && nulls[i] === 1 ? 0 : vector.values[i] + 0;
  }
  const words = new Uint32Array(doubles.buffer);
  const low = new Uint32Array(length);
  const high = new Uint32Array(length);
  for (let i = 0; i < length; i++) {
    const lower = words[2 * i];
    const upper = words[2 * i + 1];
    if (doubles[i] !== doubles[i]) {
      low[i] = high[i] = 0xffffffff;
    } else if (upper >>> 31 === 1) {
      low[i] = ~lower;
      high[i] = ~upper;
    } else {
      low[i] = lower;
      high[i] = upper | 0x80000000;
    }
  }
  return descending ? { low: flip(low), high: flip(high), nulls } : { low, high, nulls };
}

function flip(words: Uint32Array): Uint32Array {
  for (let i = 0; i < words.length; i++) {
    words[i] = ~words[i];
  }
  return words;
}

/** The rank of every value among the distinct values of the vector. */
function ranks(vector: Vector): Uint32Array {
  const { type, length } = vector;
  const grouper = new Grouper([type]);
  const codes = grouper.add([vector], length);
  const distinct = grouper.keys()[0];
  const order = Uint32Array.from({ length: distinct.length }, (_, i) => i);
  if (distinct.kind === 'string') {
    order.sort(textOrder(distinct));
  } else {
    const cells = Array.from(order, (i) => cellAt(distinct, i));
    order.sort((a, b) => compareCells(cells[a], cells[b], type));
  }
  const rankOf = new Uint32Array(order.length);
  for (let i = 0; i < order.length; i++) {
    rankOf[order[i]] = i;
  }
  const result = new Uint32Array(length);
  for (let i = 0; i < length; i++) {
    result[i] = rankOf[codes[i]];
  }
  return result;
}

function textOrder({ values }: StringVector): (a: number, b: number) => number {
  // Without surrogates, comparing UTF-16 units gives the order of the code points.
  return values.some((value) => /[\ud800-\udfff]/.test(value))
    ? (a, b) => compareStrings(values[a], values[b])
    : (a, b) => (values[a] < values[b] ? -1 : 1);
}

/** Whether neighbouring rows of a sorted result have equal keys: 1 where a new key starts. */
export function keyStarts(vectors: readonly Vector[], rows: Int32Array): Uint8Array {
  const starts = new Uint8Array(rows.length);
  if (rows.length > 0) {
    starts[0] = 1;
  }
  for (const vector of vectors) {
    markStarts(vector, rows, starts);
  }
  return starts;
}

function markStarts(vector: Vector, rows: Int32Array, starts: Uint8Array): void {
  const { nulls, type } = vector;
  const isPlain = vector.kind !== 'object';
  const values = vector.values as ArrayLike<Cell>;
  for (let i = 1; i < rows.length; i++) {
    if (starts[i] === 1) {
      continue;
    }
    const a = rows[i - 1];
    const b = rows[i];
    const aNull = nulls !== null && nulls[a] === 1;
    const bNull = nulls !== null && nulls[b] === 1;
    if (aNull || bNull) {
      starts[i] = aNull && bNull ? 0 : 1;
    } else if (isPlain) {
      const [x, y] = [values[a], values[b]];
      starts[i] = x === y || (x !== x && y !== y) ? 0 : 1;
    } else {
      starts[i] = compareCells(values[a], values[b], type as DataType) === 0 ? 0 : 1;
    }
  }
}
