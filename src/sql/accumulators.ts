import { Grouper } from '../data/grouping.ts';
import { SqlError } from '../errors.ts';
import type { HyperLogLog } from '../stats/hyperloglog.ts';
import {
  type CoMoments,
  CoMomentsAccumulator,
  type Moments,
  MomentsAccumulator,
} from '../stats/moments.ts';
import { PercentileDigestBuilder } from '../stats/percentile-digest.ts';
import {
  type ArrayType,
  arrayOf,
  type DataType,
  type DecimalType,
  DOUBLE,
  INTEGER,
  type IntervalType,
  LONG,
} from '../types/data-type.ts';
import {
  type Cell,
  cellAt,
  IntervalCell,
  type Nulls,
  NumberVector,
  sliceVector,
  toDoubles,
  type Vector,
  VectorBuilder,
  wideCell,
} from '../vector/vector.ts';
import { castCell } from './cast.ts';
import { compareCells, compareStrings } from './compare.ts';
import { UTC } from './datetime.ts';
import { divideHalfUp, fits, pow10 } from './decimal.ts';
import { xxHash64Vector } from './functions/hash.ts';
import { dayTimeMicros } from './interval.ts';
import { dayTime } from './temporal.ts';

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
/** Spark counts empty registers up to this estimate per register. */
const SPARK_ZEROS_BELOW = 2.5;

/** Computes one aggregate function for many groups at once. */
export abstract class Accumulator {
  abstract readonly type: DataType;

  /** Whether the results are the same for every order of the rows. */
  get isOrderFree(): boolean {
    return false;
  }

  /** Makes room for groups 0 to `size` - 1. Called before rows of these groups are added. */
  abstract reserve(size: number): void;

  /** Adds the rows from `from` to `to`; `groups` has the group of every row, -1 for none. */
  abstract add(args: readonly Vector[], groups: Int32Array, from: number, to: number): void;

  /** The result for the rows of a group that were added so far. */
  abstract value(group: number): Cell;

  /** The results of the first groups. */
  results(size: number): Vector {
    this.reserve(size);
    const builder = new VectorBuilder(this.type, size);
    for (let group = 0; group < size; group++) {
      builder.append(this.value(group));
    }
    return builder.build();
  }
}

function roomFor(length: number, size: number): number {
  return Math.max(size, length * 2, 4);
}

function growNumbers(values: Float64Array<ArrayBuffer>, size: number): Float64Array<ArrayBuffer> {
  if (values.length >= size) {
    return values;
  }
  const larger = new Float64Array(roomFor(values.length, size));
  larger.set(values);
  return larger;
}

function growBytes(values: Uint8Array<ArrayBuffer>, size: number): Uint8Array<ArrayBuffer> {
  if (values.length >= size) {
    return values;
  }
  const larger = new Uint8Array(roomFor(values.length, size));
  larger.set(values);
  return larger;
}

function growWords(values: Int32Array<ArrayBuffer>, size: number): Int32Array<ArrayBuffer> {
  if (values.length >= size) {
    return values;
  }
  const larger = new Int32Array(roomFor(values.length, size));
  larger.set(values);
  return larger;
}

/** Fills a list with one new state per group. */
function growStates<State>(states: State[], size: number, create: () => State): void {
  while (states.length < size) {
    states.push(create());
  }
}

/** Counts the rows in which no argument is NULL. */
export class CountAccumulator extends Accumulator {
  readonly type = LONG;
  #counts = new Float64Array(1);

  override get isOrderFree(): boolean {
    return true;
  }

  reserve(size: number): void {
    this.#counts = growNumbers(this.#counts, size);
  }

  add(args: readonly Vector[], groups: Int32Array, from: number, to: number): void {
    const counts = this.#counts;
    const nulls = args.map((arg) => arg.nulls).filter((bytes) => bytes !== null);
    if (nulls.length === 0) {
      for (let i = from; i < to; i++) {
        if (groups[i] >= 0) {
          counts[groups[i]]++;
        }
      }
      return;
    }
    for (let i = from; i < to; i++) {
      if (groups[i] >= 0 && !nulls.some((bytes) => bytes[i] === 1)) {
        counts[groups[i]]++;
      }
    }
  }

  value(group: number): Cell {
    return this.#counts[group];
  }

  override results(size: number): Vector {
    this.reserve(size);
    return new NumberVector(LONG, this.#counts.slice(0, size));
  }
}

/** Counts the rows in which a condition is true. */
export class CountIfAccumulator extends Accumulator {
  readonly type = LONG;
  #counts = new Float64Array(1);

  override get isOrderFree(): boolean {
    return true;
  }

  reserve(size: number): void {
    this.#counts = growNumbers(this.#counts, size);
  }

  add([condition]: readonly Vector[], groups: Int32Array, from: number, to: number): void {
    const values = condition.values as Uint8Array;
    const { nulls } = condition;
    for (let i = from; i < to; i++) {
      if (groups[i] >= 0 && values[i] === 1 && (nulls === null || nulls[i] === 0)) {
        this.#counts[groups[i]]++;
      }
    }
  }

  value(group: number): Cell {
    return this.#counts[group];
  }
}

/** Exact sums of integers, one per group. */
class ExactSums {
  counts = new Float64Array(1);
  #running = new Float64Array(1);
  /** What did not fit into `#running` any more. */
  readonly #settled = new Map<number, bigint>();

  reserve(size: number): void {
    this.counts = growNumbers(this.counts, size);
    this.#running = growNumbers(this.#running, size);
  }

  add(vector: Vector, groups: Int32Array, from: number, to: number): void {
    const { nulls } = vector;
    const counts = this.counts;
    if (vector.kind === 'bigint') {
      for (let i = from; i < to; i++) {
        const group = groups[i];
        if (group >= 0 && (nulls === null || nulls[i] === 0)) {
          this.#settle(group, vector.values[i]);
          counts[group]++;
        }
      }
      return;
    }
    const values = vector.values as Float64Array;
    const running = this.#running;
    for (let i = from; i < to; i++) {
      const group = groups[i];
      if (group < 0 || (nulls !== null && nulls[i] === 1)) {
        continue;
      }
      const sum = running[group] + values[i];
      if (sum > MAX_SAFE || sum < -MAX_SAFE) {
        this.#settle(group, BigInt(running[group]));
        running[group] = values[i];
      } else {
        running[group] = sum;
      }
      counts[group]++;
    }
  }

  #settle(group: number, amount: bigint): void {
    this.#settled.set(group, (this.#settled.get(group) ?? 0n) + amount);
  }

  total(group: number): number | bigint {
    const settled = this.#settled.size === 0 ? undefined : this.#settled.get(group);
    return settled === undefined ? this.#running[group] : settled + BigInt(this.#running[group]);
  }
}

/** The sum of integers, which wraps around like a Java long, or of decimals. */
export class ExactSumAccumulator extends Accumulator {
  readonly type: DataType;
  readonly #sums = new ExactSums();

  constructor(type: DataType) {
    super();
    this.type = type;
  }

  override get isOrderFree(): boolean {
    return true;
  }

  reserve(size: number): void {
    this.#sums.reserve(size);
  }

  add([vector]: readonly Vector[], groups: Int32Array, from: number, to: number): void {
    this.#sums.add(vector, groups, from, to);
  }

  value(group: number): Cell {
    if (this.#sums.counts[group] === 0) {
      return null;
    }
    const total = this.#sums.total(group);
    if (this.type.name === 'decimal') {
      return fitting(total, this.type);
    }
    return typeof total === 'number' ? total : wideCell(BigInt.asIntN(64, total));
  }
}

/** A decimal, or NULL when it has too many digits. */
function fitting(unscaled: number | bigint, type: DecimalType): Cell {
  const { precision } = type;
  if (typeof unscaled === 'number' && (precision > 15 || Math.abs(unscaled) < 10 ** precision)) {
    return unscaled;
  }
  return fits(BigInt(unscaled), type.precision) ? wideCell(BigInt(unscaled)) : null;
}

/** The sum of integers that turns to NULL as soon as it leaves the range of a long. */
export class TrySumAccumulator extends Accumulator {
  readonly type = LONG;
  readonly #sums: (bigint | null | undefined)[] = [];

  reserve(size: number): void {
    growStates(this.#sums, size, () => undefined);
  }

  add([vector]: readonly Vector[], groups: Int32Array, from: number, to: number): void {
    for (let i = from; i < to; i++) {
      const cell = groups[i] < 0 ? null : cellAt(vector, i);
      const before = this.#sums[groups[i]];
      if (cell !== null && before !== null) {
        const sum = (before ?? 0n) + BigInt(cell as number | bigint);
        this.#sums[groups[i]] = BigInt.asIntN(64, sum) === sum ? sum : null;
      }
    }
  }

  value(group: number): Cell {
    const sum = this.#sums[group] ?? null;
    return sum === null ? null : wideCell(sum);
  }
}

/** Adds doubles in the order of the rows. */
class DoubleSums {
  counts = new Float64Array(1);
  sums = new Float64Array(1);

  reserve(size: number): void {
    this.counts = growNumbers(this.counts, size);
    this.sums = growNumbers(this.sums, size);
  }

  add(
    values: Float64Array,
    nulls: Nulls,
    groups: Int32Array,
    from: number,
    to: number,
  ): void {
    const { counts, sums } = this;
    for (let i = from; i < to; i++) {
      const group = groups[i];
      if (group >= 0 && (nulls === null || nulls[i] === 0)) {
        sums[group] += values[i];
        counts[group]++;
      }
    }
  }
}

export class DoubleSumAccumulator extends Accumulator {
  readonly type = DOUBLE;
  readonly #sums = new DoubleSums();

  reserve(size: number): void {
    this.#sums.reserve(size);
  }

  add([vector]: readonly Vector[], groups: Int32Array, from: number, to: number): void {
    this.#sums.add(toDoubles(vector), vector.nulls, groups, from, to);
  }

  value(group: number): Cell {
    return this.#sums.counts[group] === 0 ? null : this.#sums.sums[group];
  }
}

/** The average of numbers other than decimals, computed with doubles. */
export class DoubleAverageAccumulator extends Accumulator {
  readonly type = DOUBLE;
  readonly #sums = new DoubleSums();

  reserve(size: number): void {
    this.#sums.reserve(size);
  }

  add([vector]: readonly Vector[], groups: Int32Array, from: number, to: number): void {
    this.#sums.add(toDoubles(vector), vector.nulls, groups, from, to);
  }

  value(group: number): Cell {
    const count = this.#sums.counts[group];
    return count === 0 ? null : this.#sums.sums[group] / count;
  }
}

/** The largest precision for which Spark computes the average of decimals with doubles. */
const DOUBLE_AVERAGE_DIGITS = 11;

export class DecimalAverageAccumulator extends Accumulator {
  readonly type: DecimalType;
  readonly #from: DecimalType;
  readonly #sumPrecision: number;
  readonly #sums = new ExactSums();

  constructor(from: DecimalType, type: DecimalType, sumPrecision: number) {
    super();
    this.type = type;
    this.#from = from;
    this.#sumPrecision = sumPrecision;
  }

  reserve(size: number): void {
    this.#sums.reserve(size);
  }

  add([vector]: readonly Vector[], groups: Int32Array, from: number, to: number): void {
    this.#sums.add(vector, groups, from, to);
  }

  value(group: number): Cell {
    const count = this.#sums.counts[group];
    if (count === 0) {
      return null;
    }
    const total = this.#sums.total(group);
    const { precision, scale } = this.#from;
    if (precision <= DOUBLE_AVERAGE_DIGITS) {
      const average = Number(total) / count / 10 ** scale;
      return castCell(average, DOUBLE, this.type, UTC);
    }
    if (!fits(BigInt(total), this.#sumPrecision)) {
      return null;
    }
    // Spark divides with 39 digits after the point before it rounds to the result type.
    const quotient = divideHalfUp(BigInt(total) * pow10(39 - scale), BigInt(count));
    const average = divideHalfUp(quotient, pow10(39 - this.type.scale));
    return fits(average, this.type.precision) ? wideCell(average) : null;
  }
}

/** The sum or the average of intervals. */
export class IntervalAccumulator extends Accumulator {
  readonly type: IntervalType;
  readonly #isAverage: boolean;
  readonly #sums: { count: number; months: number; micros: bigint }[] = [];

  constructor(type: IntervalType, isAverage: boolean) {
    super();
    this.type = type;
    this.#isAverage = isAverage;
  }

  reserve(size: number): void {
    growStates(this.#sums, size, () => ({ count: 0, months: 0, micros: 0n }));
  }

  add([vector]: readonly Vector[], groups: Int32Array, from: number, to: number): void {
    for (let i = from; i < to; i++) {
      const cell = groups[i] < 0 ? null : (cellAt(vector, i) as IntervalCell | null);
      if (cell !== null) {
        const sum = this.#sums[groups[i]];
        sum.count++;
        sum.months += cell.months;
        sum.micros += dayTimeMicros(cell);
      }
    }
  }

  value(group: number): Cell {
    const { count, months, micros } = this.#sums[group];
    if (count === 0) {
      return null;
    }
    const divisor = this.#isAverage ? BigInt(count) : 1n;
    return this.type.unit === 'year-month'
      ? new IntervalCell(Number(divideHalfUp(BigInt(months), divisor)), 0, 0n)
      : dayTime(divideHalfUp(micros, divisor));
  }
}

/** The smallest or the largest value. */
export class ExtremeAccumulator extends Accumulator {
  readonly type: DataType;
  readonly #isMax: boolean;
  /** The best values as numbers, until a value turns up that is not one. */
  #numbers: Float64Array<ArrayBuffer> | undefined;
  #seen = new Uint8Array(1);
  readonly #cells: Cell[] = [];

  constructor(type: DataType, isMax: boolean) {
    super();
    this.type = type;
    this.#isMax = isMax;
    this.#numbers = new Float64Array(1);
  }

  /** Among zeros the first one stays, and there may be zeros of both signs. */
  override get isOrderFree(): boolean {
    return !['double', 'float', 'array', 'struct'].includes(this.type.name);
  }

  reserve(size: number): void {
    if (this.#numbers === undefined) {
      growStates(this.#cells, size, () => null);
      return;
    }
    this.#numbers = growNumbers(this.#numbers, size);
    this.#seen = growBytes(this.#seen, size);
  }

  add([vector]: readonly Vector[], groups: Int32Array, from: number, to: number): void {
    const isNumeric = vector.kind === 'number' || vector.kind === 'boolean';
    if (this.#numbers !== undefined && isNumeric) {
      this.#addNumbers(vector.values as Float64Array, vector.nulls, groups, from, to);
      return;
    }
    this.#leaveNumbers();
    if (vector.kind === 'string') {
      this.#addTexts(vector.values, vector.nulls, groups, from, to);
      return;
    }
    const sign = this.#isMax ? 1 : -1;
    for (let i = from; i < to; i++) {
      const cell = groups[i] < 0 ? null : cellAt(vector, i);
      const best = this.#cells[groups[i]];
      if (cell !== null && (best === null || compareCells(cell, best, this.type) * sign > 0)) {
        this.#cells[groups[i]] = cell;
      }
    }
  }

  #addNumbers(
    values: Float64Array,
    nulls: Nulls,
    groups: Int32Array,
    from: number,
    to: number,
  ): void {
    const best = this.#numbers!;
    const seen = this.#seen;
    const isMax = this.#isMax;
    for (let i = from; i < to; i++) {
      const group = groups[i];
      if (group < 0 || (nulls !== null && nulls[i] === 1)) {
        continue;
      }
      const value = values[i];
      const known = best[group];
      // NaN is above all other numbers.
      if (
        seen[group] === 0 ||
        (isMax ? value > known || value !== value : value < known || known !== known)
      ) {
        best[group] = value;
        seen[group] = 1;
      }
    }
  }

  #addTexts(
    values: readonly string[],
    nulls: Nulls,
    groups: Int32Array,
    from: number,
    to: number,
  ): void {
    const cells = this.#cells;
    const sign = this.#isMax ? 1 : -1;
    for (let i = from; i < to; i++) {
      const group = groups[i];
      if (group < 0 || (nulls !== null && nulls[i] === 1)) {
        continue;
      }
      const best = cells[group] as string | null;
      if (best === null || compareStrings(values[i], best) * sign > 0) {
        cells[group] = values[i];
      }
    }
  }

  #leaveNumbers(): void {
    if (this.#numbers !== undefined) {
      for (let group = 0; group < this.#numbers.length; group++) {
        this.#cells.push(this.value(group));
      }
      this.#numbers = undefined;
    }
  }

  value(group: number): Cell {
    if (this.#numbers === undefined) {
      return this.#cells[group];
    }
    if (this.#seen[group] === 0) {
      return null;
    }
    const best = this.#numbers[group];
    return this.type.name === 'boolean' ? best === 1 : best;
  }
}

/** The first or the last value of the rows in their order. */
export class PositionAccumulator extends Accumulator {
  readonly type: DataType;
  readonly #isLast: boolean;
  readonly #ignoresNulls: boolean;
  #seen = new Uint8Array(1);
  readonly #cells: Cell[] = [];

  constructor(type: DataType, isLast: boolean, ignoresNulls: boolean) {
    super();
    this.type = type;
    this.#isLast = isLast;
    this.#ignoresNulls = ignoresNulls;
  }

  reserve(size: number): void {
    this.#seen = growBytes(this.#seen, size);
    growStates(this.#cells, size, () => null);
  }

  add([vector]: readonly Vector[], groups: Int32Array, from: number, to: number): void {
    const { nulls } = vector;
    const seen = this.#seen;
    for (let i = from; i < to; i++) {
      const group = groups[i];
      if (
        group < 0 ||
        (seen[group] === 1 && !this.#isLast) ||
        (this.#ignoresNulls && nulls !== null && nulls[i] === 1)
      ) {
        continue;
      }
      seen[group] = 1;
      this.#cells[group] = cellAt(vector, i);
    }
  }

  value(group: number): Cell {
    return this.#cells[group];
  }
}

/** The value in the row where another value is smallest or largest; the last such row wins. */
export class ExtremeByAccumulator extends Accumulator {
  readonly type: DataType;
  readonly #orderType: DataType;
  readonly #isMax: boolean;
  readonly #values: Cell[] = [];
  readonly #orders: Cell[] = [];

  constructor(type: DataType, orderType: DataType, isMax: boolean) {
    super();
    this.type = type;
    this.#orderType = orderType;
    this.#isMax = isMax;
  }

  reserve(size: number): void {
    growStates(this.#values, size, () => null);
    growStates(this.#orders, size, () => null);
  }

  add([value, order]: readonly Vector[], groups: Int32Array, from: number, to: number): void {
    const sign = this.#isMax ? 1 : -1;
    for (let i = from; i < to; i++) {
      const group = groups[i];
      const cell = group < 0 ? null : cellAt(order, i);
      const best = this.#orders[group];
      if (cell === null) {
        continue;
      }
      if (best === null || compareCells(cell, best, this.#orderType) * sign >= 0) {
        this.#orders[group] = cell;
        this.#values[group] = cellAt(value, i);
      }
    }
  }

  value(group: number): Cell {
    return this.#values[group];
  }
}

const WORD = 2 ** 32;

/** Combines integers bit by bit. */
export class BitAccumulator extends Accumulator {
  readonly type: DataType;
  readonly #op: 'and' | 'or' | 'xor';
  #seen = new Uint8Array(1);
  #low = new Int32Array(1);
  #high = new Int32Array(1);

  constructor(type: DataType, op: 'and' | 'or' | 'xor') {
    super();
    this.type = type;
    this.#op = op;
  }

  reserve(size: number): void {
    this.#seen = growBytes(this.#seen, size);
    this.#low = growWords(this.#low, size);
    this.#high = growWords(this.#high, size);
  }

  add([vector]: readonly Vector[], groups: Int32Array, from: number, to: number): void {
    const { nulls } = vector;
    for (let i = from; i < to; i++) {
      const group = groups[i];
      if (group < 0 || (nulls !== null && nulls[i] === 1)) {
        continue;
      }
      if (vector.kind === 'bigint') {
        const value = vector.values[i];
        this.#combine(group, Number(BigInt.asIntN(32, value)), Number(value >> 32n));
      } else {
        const value = (vector as NumberVector).values[i];
        this.#combine(group, value | 0, Math.floor(value / WORD) | 0);
      }
    }
  }

  #combine(group: number, low: number, high: number): void {
    if (this.#seen[group] === 0) {
      this.#seen[group] = 1;
      this.#low[group] = low;
      this.#high[group] = high;
    } else if (this.#op === 'and') {
      this.#low[group] &= low;
      this.#high[group] &= high;
    } else if (this.#op === 'or') {
      this.#low[group] |= low;
      this.#high[group] |= high;
    } else {
      this.#low[group] ^= low;
      this.#high[group] ^= high;
    }
  }

  value(group: number): Cell {
    if (this.#seen[group] === 0) {
      return null;
    }
    const [low, high] = [this.#low[group] >>> 0, this.#high[group]];
    const value = high * WORD + low;
    return Number.isSafeInteger(value) ? value : wideCell((BigInt(high) << 32n) + BigInt(low));
  }
}

/** Statistics that follow from the central moments of one column. */
export class MomentsStatistic extends Accumulator {
  readonly type = DOUBLE;
  readonly #states: MomentsAccumulator[] = [];
  readonly #evaluate: (moments: Moments) => number | null;

  constructor(evaluate: (moments: Moments) => number | null) {
    super();
    this.#evaluate = evaluate;
  }

  reserve(size: number): void {
    growStates(this.#states, size, () => new MomentsAccumulator());
  }

  add([vector]: readonly Vector[], groups: Int32Array, from: number, to: number): void {
    const values = toDoubles(vector);
    const { nulls } = vector;
    for (let i = from; i < to; i++) {
      if (groups[i] >= 0 && (nulls === null || nulls[i] === 0)) {
        this.#states[groups[i]].add(values[i]);
      }
    }
  }

  value(group: number): Cell {
    const moments = this.#states[group].result();
    return moments.n === 0 ? null : this.#evaluate(moments);
  }
}

/** Statistics that follow from the common moments of two columns, for rows that have both. */
export class CoMomentsStatistic extends Accumulator {
  readonly type = DOUBLE;
  readonly #states: CoMomentsAccumulator[] = [];
  readonly #evaluate: (moments: CoMoments) => number | null;

  constructor(evaluate: (moments: CoMoments) => number | null) {
    super();
    this.#evaluate = evaluate;
  }

  reserve(size: number): void {
    growStates(this.#states, size, () => new CoMomentsAccumulator());
  }

  add([x, y]: readonly Vector[], groups: Int32Array, from: number, to: number): void {
    const [xs, ys] = [toDoubles(x), toDoubles(y)];
    for (let i = from; i < to; i++) {
      const hasNull = x.nulls?.[i] === 1 || y.nulls?.[i] === 1;
      if (groups[i] >= 0 && !hasNull) {
        this.#states[groups[i]].add(xs[i], ys[i]);
      }
    }
  }

  value(group: number): Cell {
    const moments = this.#states[group].result();
    return moments.n === 0 ? null : this.#evaluate(moments);
  }
}

/** Collects the values that are not NULL into an array. */
export class ListAccumulator extends Accumulator {
  readonly type: ArrayType;
  readonly #lists: Cell[][] = [];

  constructor(element: DataType) {
    super();
    this.type = arrayOf(element);
  }

  reserve(size: number): void {
    growStates(this.#lists, size, () => []);
  }

  add([vector]: readonly Vector[], groups: Int32Array, from: number, to: number): void {
    for (let i = from; i < to; i++) {
      const cell = groups[i] < 0 ? null : cellAt(vector, i);
      if (cell !== null) {
        this.#lists[groups[i]].push(cell);
      }
    }
  }

  value(group: number): Cell {
    return this.#lists[group].slice();
  }
}

/** Collects the different values into an array; NaN is kept every time, as in Spark. */
export class SetAccumulator extends Accumulator {
  readonly type: ArrayType;
  readonly #lists: Cell[][] = [];
  readonly #pairs: Grouper;

  constructor(element: DataType) {
    super();
    this.type = arrayOf(element);
    this.#pairs = new Grouper([INTEGER, element]);
  }

  reserve(size: number): void {
    growStates(this.#lists, size, () => []);
  }

  add([vector]: readonly Vector[], groups: Int32Array, from: number, to: number): void {
    const values = sliceVector(vector, from, to);
    let known = this.#pairs.size;
    const pairs = pairUp(this.#pairs, values, groups, from);
    for (let i = 0; i < pairs.length; i++) {
      if (pairs[i] < 0) {
        continue;
      }
      const isNew = pairs[i] === known;
      known += isNew ? 1 : 0;
      const cell = cellAt(values, i);
      if (isNew || cell !== cell) {
        this.#lists[groups[from + i]].push(cell);
      }
    }
  }

  value(group: number): Cell {
    return this.#lists[group].slice();
  }
}

/** Numbers the different pairs of a group and a value; -1 for NULL and rows without a group. */
function pairUp(pairs: Grouper, values: Vector, groups: Int32Array, from: number): Int32Array {
  const { length, nulls } = values;
  const selected = new Uint8Array(length);
  const groupKeys = new Float64Array(length);
  for (let i = 0; i < length; i++) {
    groupKeys[i] = groups[from + i];
    selected[i] = groupKeys[i] >= 0 && (nulls === null || nulls[i] === 0) ? 1 : 0;
  }
  return pairs.add([new NumberVector(INTEGER, groupKeys), values], length, selected);
}

/** Reads a percentile from the values in ascending order. */
export type PercentileReader = (sorted: Float64Array) => Cell;

/** Values in ascending order, to which others can be added. */
class SortedValues {
  #values: Float64Array<ArrayBuffer>;
  #count: number;

  constructor(unsorted: readonly number[]) {
    this.#values = Float64Array.from(unsorted).sort();
    this.#count = unsorted.length;
  }

  add(unsorted: readonly number[]): void {
    const added = Float64Array.from(unsorted).sort();
    this.#values = growNumbers(this.#values, this.#count + added.length);
    let end = this.#count;
    for (let i = added.length - 1; i >= 0; i--) {
      const place = this.#placeOf(added[i], end);
      this.#values.copyWithin(place + i + 1, place, end);
      this.#values[place + i] = added[i];
      end = place;
    }
    this.#count += added.length;
  }

  /** The first place before `end` whose value belongs behind the given one, or `end`. */
  #placeOf(value: number, end: number): number {
    let [low, high] = [0, end];
    while (low < high) {
      const middle = (low + high) >> 1;
      const other = this.#values[middle];
      // Like the sort of an array of doubles, -0 is before 0 and NaN comes last.
      if (other > value || other !== other || (other === value && 1 / other > 1 / value)) {
        high = middle;
      } else {
        low = middle + 1;
      }
    }
    return low;
  }

  all(): Float64Array {
    return this.#values.subarray(0, this.#count);
  }
}

/** Keeps the values of every group and sorts them when a result is asked for. */
export class SortedAccumulator extends Accumulator {
  readonly type: DataType;
  /** The values that came after the last result. */
  readonly #lists: number[][] = [];
  readonly #sorted: (SortedValues | undefined)[] = [];
  readonly #doubles = remembered(doublesOf);
  readonly #read: PercentileReader;

  constructor(type: DataType, read: PercentileReader) {
    super();
    this.type = type;
    this.#read = read;
  }

  reserve(size: number): void {
    growStates(this.#lists, size, () => []);
  }

  add([vector]: readonly Vector[], groups: Int32Array, from: number, to: number): void {
    const values = this.#doubles(vector);
    const { nulls } = vector;
    for (let i = from; i < to; i++) {
      if (groups[i] >= 0 && (nulls === null || nulls[i] === 0)) {
        this.#lists[groups[i]].push(values[i]);
      }
    }
  }

  value(group: number): Cell {
    const added = this.#lists[group];
    const sorted = this.#sorted[group];
    if (added.length === 0) {
      return sorted === undefined ? null : this.#read(sorted.all());
    }
    this.#lists[group] = [];
    if (sorted === undefined) {
      this.#sorted[group] = new SortedValues(added);
    } else {
      sorted.add(added);
    }
    return this.#read(this.#sorted[group]!.all());
  }
}

/** Keeps the last result, as a growing window frame adds the same vector row by row. */
function remembered<T>(compute: (vector: Vector) => T): (vector: Vector) => T {
  let last: { readonly vector: Vector; readonly result: T } | undefined;
  return (vector) => {
    if (last?.vector !== vector) {
      last = { vector, result: compute(vector) };
    }
    return last.result;
  };
}

function doublesOf(vector: Vector): Float64Array {
  return vector.kind === 'object' ? intervalSizes(vector) : toDoubles(vector);
}

/** Intervals as their number of months or microseconds. */
function intervalSizes(vector: Vector): Float64Array {
  return Float64Array.from(vector.values as readonly (IntervalCell | null)[], (cell) =>
    cell === null ? 0 : cell.months !== 0 ? cell.months : Number(dayTimeMicros(cell)),
  );
}

/** Collects values with a number of times each, for the percentile with frequencies. */
export class WeightedAccumulator extends Accumulator {
  readonly type: DataType;
  readonly #lists: { value: number; weight: number }[][] = [];
  readonly #doubles = remembered(doublesOf);
  readonly #read: (values: Float64Array, ends: Float64Array) => Cell;

  constructor(type: DataType, read: (values: Float64Array, ends: Float64Array) => Cell) {
    super();
    this.type = type;
    this.#read = read;
  }

  reserve(size: number): void {
    growStates(this.#lists, size, () => []);
  }

  add([vector, weights]: readonly Vector[], groups: Int32Array, from: number, to: number): void {
    const values = this.#doubles(vector);
    for (let i = from; i < to; i++) {
      const weight = Number(groups[i] < 0 ? 0 : (cellAt(weights, i) ?? 0));
      if (weight !== 0 && (vector.nulls === null || vector.nulls[i] === 0)) {
        if (weight < 0) {
          throw new SqlError(`The frequency of percentile cannot be ${weight}`);
        }
        this.#lists[groups[i]].push({ value: values[i], weight });
      }
    }
  }

  value(group: number): Cell {
    const list = this.#lists[group];
    if (list.length === 0) {
      return null;
    }
    list.sort((a, b) => compareCells(a.value, b.value, DOUBLE));
    let end = 0;
    const ends = Float64Array.from(list, ({ weight }) => (end += weight));
    return this.#read(Float64Array.from(list, ({ value }) => value), ends);
  }
}

/** The most frequent value; the first one to appear among equally frequent ones. */
export class ModeAccumulator extends Accumulator {
  readonly type: DataType;
  readonly #pairs: Grouper;
  /** The value of every pair of a group and a value, and how often it occurred. */
  readonly #cells: Cell[] = [];
  #counts = new Float64Array(1);
  /** The most frequent pair of every group so far. */
  readonly #best: number[] = [];

  constructor(type: DataType) {
    super();
    this.type = type;
    this.#pairs = new Grouper([INTEGER, type]);
  }

  reserve(size: number): void {
    growStates(this.#best, size, () => -1);
  }

  add([vector]: readonly Vector[], groups: Int32Array, from: number, to: number): void {
    const values = sliceVector(vector, from, to);
    const pairs = pairUp(this.#pairs, values, groups, from);
    this.#counts = growNumbers(this.#counts, this.#pairs.size);
    const counts = this.#counts;
    for (let i = 0; i < pairs.length; i++) {
      const pair = pairs[i];
      if (pair < 0) {
        continue;
      }
      if (pair === this.#cells.length) {
        this.#cells.push(cellAt(values, i));
      }
      counts[pair]++;
      const group = groups[from + i];
      const best = this.#best[group];
      const lead = best < 0 ? 1 : counts[pair] - counts[best];
      if (lead > 0 || (lead === 0 && pair < best)) {
        this.#best[group] = pair;
      }
    }
  }

  value(group: number): Cell {
    const best = this.#best[group];
    return best < 0 ? null : this.#cells[best];
  }
}

/** Up to this many hashes a group keeps a plain list instead of a sketch. */
const FEW_HASHES = 32;

/** Estimates the number of different values from sketches that `newSketch` creates. */
export class DistinctEstimateAccumulator extends Accumulator {
  readonly type = LONG;
  /** Pairs of upper and lower halves of hashes, or the sketch they went into. */
  readonly #states: (number[] | HyperLogLog)[] = [];
  readonly #hashes = remembered((vector) => xxHash64Vector([vector]));
  readonly #newSketch: () => HyperLogLog;

  constructor(newSketch: () => HyperLogLog) {
    super();
    this.#newSketch = newSketch;
  }

  reserve(size: number): void {
    growStates(this.#states, size, () => []);
  }

  add([vector]: readonly Vector[], groups: Int32Array, from: number, to: number): void {
    const { nulls } = vector;
    const { highs, lows } = this.#hashes(vector);
    for (let i = from; i < to; i++) {
      if (groups[i] >= 0 && (nulls === null || nulls[i] === 0)) {
        const state = this.#states[groups[i]];
        if (!Array.isArray(state)) {
          state.add(highs[i], lows[i]);
        } else if (state.push(highs[i], lows[i]) === 2 * FEW_HASHES) {
          this.#states[groups[i]] = this.#sketchOf(state);
        }
      }
    }
  }

  value(group: number): Cell {
    const state = this.#states[group];
    return (Array.isArray(state) ? this.#sketchOf(state) : state).count(SPARK_ZEROS_BELOW);
  }

  #sketchOf(hashes: readonly number[]): HyperLogLog {
    const sketch = this.#newSketch();
    for (let i = 0; i < hashes.length; i += 2) {
      sketch.add(hashes[i], hashes[i + 1]);
    }
    return sketch;
  }
}

/** Up to this many values a group keeps a plain list instead of a digest. */
const FEW_VALUES = 1000;

/** Computes approximate percentiles with the digest of Spark. */
export class DigestAccumulator extends Accumulator {
  readonly type: DataType;
  readonly #states: (number[] | PercentileDigestBuilder)[] = [];
  readonly #doubles = remembered(doublesOf);
  readonly #fractions: readonly number[];
  readonly #relativeError: number;
  readonly #read: (percentiles: readonly number[]) => Cell;

  constructor(
    type: DataType,
    fractions: readonly number[],
    relativeError: number,
    read: (percentiles: readonly number[]) => Cell,
  ) {
    super();
    this.type = type;
    this.#fractions = fractions;
    this.#relativeError = relativeError;
    this.#read = read;
  }

  reserve(size: number): void {
    growStates(this.#states, size, () => []);
  }

  add([vector]: readonly Vector[], groups: Int32Array, from: number, to: number): void {
    const values = this.#doubles(vector);
    const { nulls } = vector;
    for (let i = from; i < to; i++) {
      if (groups[i] >= 0 && (nulls === null || nulls[i] === 0)) {
        const state = this.#states[groups[i]];
        if (!Array.isArray(state)) {
          state.add(values[i]);
        } else if (state.push(values[i]) === FEW_VALUES) {
          this.#states[groups[i]] = this.#digestOf(state);
        }
      }
    }
  }

  value(group: number): Cell {
    const state = this.#states[group];
    if (Array.isArray(state) && 2 * this.#relativeError * state.length < 1) {
      return state.length === 0 ? null : this.#read(this.#exactPercentiles(state));
    }
    const digest = Array.isArray(state) ? this.#digestOf(state) : state;
    return this.#read(digest.build().percentiles(this.#fractions));
  }

  /** With so few values the digest would keep all of them. */
  #exactPercentiles(values: readonly number[]): number[] {
    const sorted = Float64Array.from(values).sort();
    const last = sorted.length - 1;
    if (last > 0 && Number.isNaN(sorted[1])) {
      // The digest forgets the only number next to NaN.
      sorted[0] = Number.NaN;
    }
    return this.#fractions.map((fraction) => {
      if (fraction <= this.#relativeError || fraction >= 1 - this.#relativeError) {
        return sorted[fraction <= this.#relativeError ? 0 : last];
      }
      return sorted[Math.ceil(fraction * sorted.length) - 1];
    });
  }

  #digestOf(values: readonly number[]): PercentileDigestBuilder {
    const builder = new PercentileDigestBuilder(this.#relativeError);
    for (const value of values) {
      builder.add(value);
    }
    return builder;
  }
}
