import type { DataType } from '../types/data-type.ts';

/**
 * One value inside the engine; `null` stands for SQL NULL.
 *
 * - boolean, string, double, float, byte, short, integer: the JavaScript value
 * - long: a number while it is a safe integer, otherwise a bigint
 * - decimal: the unscaled integer, stored like a long
 * - date: days since 1970-01-01; timestamps: microseconds since then, stored like a long
 * - binary: Uint8Array; array: Cell[]; struct: Cell[] in field order; map: MapCell
 */
export type Cell =
  | null
  | boolean
  | number
  | bigint
  | string
  | Uint8Array
  | readonly Cell[]
  | MapCell
  | IntervalCell;

/** A map value; the entries keep their order. */
export class MapCell {
  readonly keys: readonly Cell[];
  readonly values: readonly Cell[];

  constructor(keys: readonly Cell[], values: readonly Cell[]) {
    this.keys = keys;
    this.values = values;
  }
}

/** An interval of months, days and microseconds. */
export class IntervalCell {
  readonly months: number;
  readonly days: number;
  readonly microseconds: bigint;

  constructor(months: number, days: number, microseconds: bigint) {
    this.months = months;
    this.days = days;
    this.microseconds = microseconds;
  }
}

/** One byte per row, 1 where the value is NULL; `null` when no value is. */
export type Nulls = Uint8Array | null;

/** Numbers of any type up to double, and longs, decimals and timestamps that are safe integers. */
export class NumberVector {
  readonly kind = 'number';
  readonly type: DataType;
  readonly length: number;
  readonly nulls: Nulls;
  readonly values: Float64Array;

  constructor(type: DataType, values: Float64Array, nulls: Nulls = null, length = values.length) {
    this.type = type;
    this.length = length;
    this.nulls = nulls;
    this.values = values;
  }
}

/** Longs, decimals and timestamps of which at least one is beyond the safe integers. */
export class BigIntVector {
  readonly kind = 'bigint';
  readonly type: DataType;
  readonly length: number;
  readonly nulls: Nulls;
  readonly values: readonly bigint[];

  constructor(type: DataType, values: readonly bigint[], nulls: Nulls = null) {
    this.type = type;
    this.length = values.length;
    this.nulls = nulls;
    this.values = values;
  }
}

/** Booleans, stored as 1 for true and 0 for false. */
export class BooleanVector {
  readonly kind = 'boolean';
  readonly type: DataType;
  readonly length: number;
  readonly nulls: Nulls;
  readonly values: Uint8Array;

  constructor(type: DataType, values: Uint8Array, nulls: Nulls = null, length = values.length) {
    this.type = type;
    this.length = length;
    this.nulls = nulls;
    this.values = values;
  }
}

/** Strings; the text at a NULL position is empty. */
export class StringVector {
  readonly kind = 'string';
  readonly type: DataType;
  readonly length: number;
  readonly nulls: Nulls;
  readonly values: readonly string[];

  constructor(type: DataType, values: readonly string[], nulls: Nulls = null) {
    this.type = type;
    this.length = values.length;
    this.nulls = nulls;
    this.values = values;
  }
}

/** Binary values, arrays, maps, structs, intervals and columns without a type. */
export class ObjectVector {
  readonly kind = 'object';
  readonly type: DataType;
  readonly length: number;
  readonly nulls: Nulls;
  readonly values: readonly Cell[];

  constructor(type: DataType, values: readonly Cell[], nulls: Nulls = null) {
    this.type = type;
    this.length = values.length;
    this.nulls = nulls;
    this.values = values;
  }
}

/** The values of one column in one batch. */
export type Vector = NumberVector | BigIntVector | BooleanVector | StringVector | ObjectVector;

/** A run of rows, stored by column. */
export interface Batch {
  readonly length: number;
  readonly vectors: readonly Vector[];
}

/** The ways in which vectors store their values. */
export type VectorKind = Vector['kind'];

/** Whether values of the type are integers that may outgrow a JavaScript number. */
export function isWide(type: DataType): boolean {
  switch (type.name) {
    case 'long':
    case 'decimal':
    case 'timestamp':
    case 'timestamp_ntz':
      return true;
    default:
      return false;
  }
}

/** A long, decimal or timestamp in the form of a {@link Cell}. */
export function wideCell(value: bigint): number | bigint {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : value;
}

/** The value in a row. */
export function cellAt(vector: Vector, row: number): Cell {
  if (vector.nulls !== null && vector.nulls[row] === 1) {
    return null;
  }
  switch (vector.kind) {
    case 'boolean':
      return vector.values[row] === 1;
    case 'bigint':
      return wideCell(vector.values[row]);
    default:
      return vector.values[row];
  }
}

/** Collects cells of one type into a vector. */
export class VectorBuilder {
  readonly type: DataType;
  readonly #kind: VectorKind;
  #length = 0;
  #nulls: Uint8Array | null = null;
  #numbers: Float64Array = EMPTY_NUMBERS;
  #bytes: Uint8Array = EMPTY_BYTES;
  #bigints: bigint[] | null = null;
  readonly #strings: string[] = [];
  readonly #cells: Cell[] = [];

  constructor(type: DataType, capacity = 64) {
    this.type = type;
    this.#kind = kindOf(type);
    if (this.#kind === 'number') {
      this.#numbers = new Float64Array(capacity);
    } else if (this.#kind === 'boolean') {
      this.#bytes = new Uint8Array(capacity);
    }
  }

  get length(): number {
    return this.#length;
  }

  append(cell: Cell): void {
    const row = this.#length++;
    if (cell === null) {
      this.#setNull(row);
    }
    switch (this.#kind) {
      case 'number':
        this.#appendNumber(row, cell as number | bigint | null);
        break;
      case 'boolean':
        if (row >= this.#bytes.length) {
          this.#bytes = grow(this.#bytes, row);
        }
        this.#bytes[row] = cell === true ? 1 : 0;
        break;
      case 'string':
        this.#strings.push(cell === null ? '' : (cell as string));
        break;
      default:
        this.#cells.push(cell);
    }
  }

  #appendNumber(row: number, cell: number | bigint | null): void {
    if (this.#bigints !== null) {
      this.#bigints.push(cell === null ? 0n : BigInt(cell));
      return;
    }
    if (typeof cell === 'bigint') {
      const values = new Array<bigint>(row);
      for (let i = 0; i < row; i++) {
        values[i] = BigInt(this.#numbers[i]);
      }
      values.push(cell);
      this.#bigints = values;
      return;
    }
    if (row >= this.#numbers.length) {
      const next = new Float64Array(Math.max(64, row * 2));
      next.set(this.#numbers);
      this.#numbers = next;
    }
    this.#numbers[row] = cell ?? 0;
  }

  #setNull(row: number): void {
    if (this.#nulls === null) {
      this.#nulls = new Uint8Array(Math.max(64, this.#numbers.length, this.#bytes.length, row + 1));
    } else if (row >= this.#nulls.length) {
      this.#nulls = grow(this.#nulls, row);
    }
    this.#nulls[row] = 1;
  }

  build(): Vector {
    const length = this.#length;
    let nulls = this.#nulls;
    if (nulls !== null) {
      nulls = nulls.length < length ? grow(nulls, length) : nulls;
      nulls = nulls.subarray(0, length);
    }
    switch (this.#kind) {
      case 'number':
        return this.#bigints === null
          ? new NumberVector(this.type, this.#numbers.subarray(0, length), nulls)
          : new BigIntVector(this.type, this.#bigints, nulls);
      case 'boolean':
        return new BooleanVector(this.type, this.#bytes.subarray(0, length), nulls);
      case 'string':
        return new StringVector(this.type, this.#strings, nulls);
      default:
        return new ObjectVector(this.type, this.#cells, nulls);
    }
  }
}

const EMPTY_NUMBERS = new Float64Array(0);
const EMPTY_BYTES = new Uint8Array(0);

function grow(bytes: Uint8Array, atLeast: number): Uint8Array {
  const next = new Uint8Array(Math.max(64, atLeast * 2));
  next.set(bytes);
  return next;
}

/** The kind of vector that holds a type; wide types start as numbers. */
export function kindOf(type: DataType): Exclude<VectorKind, 'bigint'> {
  switch (type.name) {
    case 'boolean':
      return 'boolean';
    case 'string':
      return 'string';
    case 'byte':
    case 'short':
    case 'integer':
    case 'long':
    case 'float':
    case 'double':
    case 'decimal':
    case 'date':
    case 'timestamp':
    case 'timestamp_ntz':
      return 'number';
    default:
      return 'object';
  }
}

/** A vector with the given cells. */
export function vectorOf(type: DataType, cells: readonly Cell[]): Vector {
  const builder = new VectorBuilder(type, cells.length);
  for (const cell of cells) {
    builder.append(cell);
  }
  return builder.build();
}

/** A vector with the same value in every row. */
export function constantVector(type: DataType, cell: Cell, length: number): Vector {
  const nulls = cell === null ? new Uint8Array(length).fill(1) : null;
  switch (kindOf(type)) {
    case 'number':
      if (typeof cell === 'bigint') {
        return new BigIntVector(type, new Array<bigint>(length).fill(cell));
      }
      return new NumberVector(
        type,
        cell === null || Object.is(cell, 0)
          ? new Float64Array(length)
          : new Float64Array(length).fill(cell as number),
        nulls,
      );
    case 'boolean':
      return new BooleanVector(type, new Uint8Array(length).fill(cell === true ? 1 : 0), nulls);
    case 'string':
      return new StringVector(
        type,
        new Array<string>(length).fill(cell === null ? '' : (cell as string)),
        nulls,
      );
    default:
      return new ObjectVector(type, new Array<Cell>(length).fill(cell), nulls);
  }
}

/** Rows `start` to `end` of a vector, sharing memory where possible. */
export function sliceVector(vector: Vector, start: number, end: number): Vector {
  if (start === 0 && end === vector.length) {
    return vector;
  }
  const nulls = vector.nulls === null ? null : vector.nulls.subarray(start, end);
  switch (vector.kind) {
    case 'number':
      return new NumberVector(vector.type, vector.values.subarray(start, end), nulls);
    case 'boolean':
      return new BooleanVector(vector.type, vector.values.subarray(start, end), nulls);
    case 'bigint':
      return new BigIntVector(vector.type, vector.values.slice(start, end), nulls);
    case 'string':
      return new StringVector(vector.type, vector.values.slice(start, end), nulls);
    default:
      return new ObjectVector(vector.type, vector.values.slice(start, end), nulls);
  }
}

/** The rows with the given positions, in that order. Position -1 gives a NULL. */
export function takeRows(vector: Vector, rows: ArrayLike<number>): Vector {
  const length = rows.length;
  let nulls: Uint8Array | null = null;
  for (let i = 0; i < length; i++) {
    const row = rows[i];
    if (row < 0 || (vector.nulls !== null && vector.nulls[row] === 1)) {
      nulls ??= new Uint8Array(length);
      nulls[i] = 1;
    }
  }
  switch (vector.kind) {
    case 'number': {
      const values = new Float64Array(length);
      for (let i = 0; i < length; i++) {
        values[i] = rows[i] < 0 ? 0 : vector.values[rows[i]];
      }
      return new NumberVector(vector.type, values, nulls);
    }
    case 'boolean': {
      const values = new Uint8Array(length);
      for (let i = 0; i < length; i++) {
        values[i] = rows[i] < 0 ? 0 : vector.values[rows[i]];
      }
      return new BooleanVector(vector.type, values, nulls);
    }
    case 'bigint': {
      const values = new Array<bigint>(length);
      for (let i = 0; i < length; i++) {
        values[i] = rows[i] < 0 ? 0n : vector.values[rows[i]];
      }
      return new BigIntVector(vector.type, values, nulls);
    }
    case 'string': {
      const values = new Array<string>(length);
      for (let i = 0; i < length; i++) {
        values[i] = rows[i] < 0 ? '' : vector.values[rows[i]];
      }
      return new StringVector(vector.type, values, nulls);
    }
    default: {
      const values = new Array<Cell>(length);
      for (let i = 0; i < length; i++) {
        values[i] = rows[i] < 0 ? null : vector.values[rows[i]];
      }
      return new ObjectVector(vector.type, values, nulls);
    }
  }
}

/** Marks further rows as NULL. */
export function withNulls(vector: Vector, nulls: Nulls): Vector {
  if (nulls === vector.nulls) {
    return vector;
  }
  switch (vector.kind) {
    case 'number':
      return new NumberVector(vector.type, vector.values, nulls);
    case 'boolean':
      return new BooleanVector(vector.type, vector.values, nulls);
    case 'bigint':
      return new BigIntVector(vector.type, vector.values, nulls);
    case 'string':
      return new StringVector(vector.type, vector.values, nulls);
    default:
      return new ObjectVector(vector.type, vector.values, nulls);
  }
}

/** The rows that are NULL in either input. */
export function mergeNulls(a: Nulls, b: Nulls, length: number): Nulls {
  if (a === null) {
    return b;
  }
  if (b === null || a === b) {
    return a;
  }
  const nulls = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    nulls[i] = a[i] | b[i];
  }
  return nulls;
}

/** The values as doubles: decimals are scaled, bigints rounded, booleans 0 or 1. */
export function toDoubles(vector: Vector): Float64Array {
  const { type, length } = vector;
  switch (vector.kind) {
    case 'number': {
      if (type.name !== 'decimal' || type.scale === 0) {
        return vector.values;
      }
      const values = new Float64Array(length);
      const { scale } = type;
      if (scale <= 22) {
        const divisor = 10 ** scale;
        for (let i = 0; i < length; i++) {
          values[i] = vector.values[i] / divisor;
        }
      } else {
        for (let i = 0; i < length; i++) {
          values[i] = decimalToDouble(vector.values[i], scale);
        }
      }
      return values;
    }
    case 'bigint': {
      const values = new Float64Array(length);
      const scale = type.name === 'decimal' ? type.scale : 0;
      for (let i = 0; i < length; i++) {
        values[i] = decimalToDouble(vector.values[i], scale);
      }
      return values;
    }
    case 'boolean':
      return Float64Array.from(vector.values);
    default:
      throw new TypeError(`Values of type ${type.name} are not numbers`);
  }
}

/** The double closest to `unscaled / 10^scale`. */
export function decimalToDouble(unscaled: number | bigint, scale: number): number {
  if (scale === 0) {
    return Number(unscaled);
  }
  if (typeof unscaled === 'number' && scale <= 22) {
    return unscaled / 10 ** scale;
  }
  return Number(`${unscaled}e-${scale}`);
}
