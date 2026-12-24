import { Grouper } from '../data/grouping.ts';
import type { DataType } from '../types/data-type.ts';
import { type Needed, takeBatch, union } from '../vector/batch.ts';
import { type Batch, constantVector, type Vector } from '../vector/vector.ts';
import { type Expression, selectedRows, VectorExpression } from './expression.ts';
import { coalesce } from './predicates.ts';
import { Evaluation, filterRows, materialize, Plan } from './plan.ts';

/** How many pairs of rows are put together at once. */
const CHUNK = 65_536;

/** Two expressions that have to be equal, one for each side of a join. */
export interface KeyPair {
  readonly left: Expression;
  readonly right: Expression;
  /** Whether NULL equals NULL, as for `<=>`. */
  readonly nullSafe: boolean;
}

/** The two sides of a condition that asks for equal values; undefined for any other condition. */
export function equalSides(condition: Expression): KeyPair | undefined {
  if (condition instanceof VectorExpression && ['=', '<=>'].includes(condition.name)) {
    const [left, right] = condition.children;
    return { left, right, nullSafe: condition.name === '<=>' };
  }
  return undefined;
}

/** Finds the rows of one side by their keys. */
export class RowIndex {
  readonly #grouper: Grouper;
  readonly #nullSafe: readonly boolean[];
  /** The first row of every key and, for every row, the next one with the same key. */
  readonly #first: Int32Array;
  readonly #next: Int32Array;
  /** Whether no two rows have the same key. */
  readonly isUnique: boolean;

  constructor(keys: readonly Vector[], nullSafe: readonly boolean[], length: number) {
    this.#nullSafe = nullSafe;
    this.#grouper = new Grouper(keys.map((key) => key.type));
    const groups = this.#grouper.add(keys, length, this.#usable(keys, length));
    this.#first = new Int32Array(this.#grouper.size).fill(-1);
    this.#next = new Int32Array(length).fill(-1);
    let isUnique = true;
    for (let row = length - 1; row >= 0; row--) {
      const group = groups[row];
      if (group >= 0) {
        isUnique &&= this.#first[group] < 0;
        this.#next[row] = this.#first[group];
        this.#first[group] = row;
      }
    }
    this.isUnique = isUnique;
  }

  /** The rows without a NULL that keeps them from being equal to anything. */
  #usable(keys: readonly Vector[], length: number): Uint8Array | undefined {
    const nulls = keys.flatMap((key, k) =>
      key.nulls === null || this.#nullSafe[k] ? [] : [key.nulls],
    );
    if (nulls.length === 0) {
      return undefined;
    }
    const usable = new Uint8Array(length);
    for (let i = 0; i < length; i++) {
      usable[i] = nulls.some((bytes) => bytes[i] === 1) ? 0 : 1;
    }
    return usable;
  }

  /** The first row with the key of each given row; -1 where there is none. */
  find(keys: readonly Vector[], length: number): Int32Array {
    const rows = this.#grouper.find(keys, length, this.#usable(keys, length));
    for (let i = 0; i < length; i++) {
      if (rows[i] >= 0) {
        rows[i] = this.#first[rows[i]];
      }
    }
    return rows;
  }

  /** The next row with the same key, or -1. */
  next(row: number): number {
    return this.#next[row];
  }
}

/** Pairs of rows; the arrays may be longer than `length`. */
export interface Pairs {
  readonly left: Int32Array;
  readonly right: Int32Array;
}

/** All pairs with equal keys, or all pairs there are when there is no index, in chunks. */
export function* pairRows(
  first: Int32Array | undefined,
  index: RowIndex | undefined,
  leftLength: number,
  rightLength: number,
): Generator<Pairs, void, undefined> {
  let left = new Int32Array(CHUNK);
  let right = new Int32Array(CHUNK);
  let count = 0;
  for (let row = 0; row < leftLength; row++) {
    let match = first === undefined ? (rightLength > 0 ? 0 : -1) : first[row];
    while (match >= 0) {
      left[count] = row;
      right[count] = match;
      if (++count === CHUNK) {
        yield { left, right };
        left = new Int32Array(CHUNK);
        right = new Int32Array(CHUNK);
        count = 0;
      }
      match = index === undefined ? (match + 1 < rightLength ? match + 1 : -1) : index.next(match);
    }
  }
  if (count > 0) {
    yield { left: left.subarray(0, count), right: right.subarray(0, count) };
  }
}

export type JoinKind = 'inner' | 'left' | 'right' | 'full' | 'semi' | 'anti';

export interface JoinOptions {
  readonly kind: JoinKind;
  readonly keys: readonly KeyPair[];
  /** Conditions beyond the equal keys. */
  readonly conditions: readonly Expression[];
  readonly leftColumns: Needed;
  readonly rightColumns: Needed;
  /** The columns of a full join with USING: the value of either side. */
  readonly merged: readonly MergedColumn[];
}

export interface MergedColumn {
  readonly column: number;
  readonly left: Expression;
  readonly right: Expression;
}

/** Joins two inputs whose columns have different places in the same row. */
export class JoinPlan extends Plan {
  readonly #options: JoinOptions;

  constructor(left: Plan, right: Plan, options: JoinOptions, types: readonly DataType[]) {
    super(
      [left, right],
      [
        ...options.keys.flatMap((key) => [key.left, key.right]),
        ...options.conditions,
        ...options.merged.flatMap((merged) => [merged.left, merged.right]),
      ],
      types,
    );
    this.#options = options;
  }

  async *run(needed: Needed): AsyncGenerator<Batch, void, undefined> {
    const { keys, conditions, leftColumns, rightColumns, merged } = this.#options;
    const wanted = union(
      needed,
      new Evaluation(merged.flatMap(({ left, right }) => [left, right])).columns,
    );
    const checks = new Evaluation(conditions);
    const leftKeys = new Evaluation(keys.map((key) => key.left));
    const rightKeys = new Evaluation(keys.map((key) => key.right));
    const all = union(wanted, checks.columns, leftKeys.columns, rightKeys.columns);
    const right = await materialize(this.inputs[1], intersection(all, rightColumns));
    let index: RowIndex | undefined;
    if (keys.length > 0) {
      const scope = await rightKeys.open(right);
      index = new RowIndex(
        keys.map((key) => scope.evaluate(key.right)),
        keys.map((key) => key.nullSafe),
        right.length,
      );
    }
    const matcher = new Matcher(this.#options, right, index, checks, wanted, this.types);
    for await (const batch of this.inputs[0].run(intersection(all, leftColumns))) {
      const scope = await leftKeys.open(batch);
      const vectors = keys.map((key) => scope.evaluate(key.left));
      for await (const joined of matcher.join(batch, vectors)) {
        yield await this.#merge(joined);
      }
    }
    const rest = matcher.unmatched();
    if (rest !== undefined) {
      yield await this.#merge(rest);
    }
  }

  async #merge(batch: Batch): Promise<Batch> {
    const { merged } = this.#options;
    if (merged.length === 0) {
      return batch;
    }
    const scope = await new Evaluation([]).open(batch);
    const vectors = batch.vectors.slice();
    for (const { column, left, right } of merged) {
      const sides = [scope.evaluate(left), scope.evaluate(right)];
      vectors[column] = coalesce(sides, batch.length, left.type);
    }
    return { length: batch.length, vectors };
  }
}

function intersection(a: Needed, b: Needed): Needed {
  return new Set([...a].filter((column) => b.has(column)));
}

/** Joins batches of the left side with all rows of the right side. */
class Matcher {
  readonly #options: JoinOptions;
  readonly #right: Batch;
  readonly #index: RowIndex | undefined;
  readonly #checks: Evaluation;
  readonly #leftNeeded: Needed;
  readonly #rightNeeded: Needed;
  readonly #types: readonly DataType[];
  /** For right and full joins: the rows of the right side that found a partner. */
  readonly #rightMatched: Uint8Array | undefined;

  constructor(
    options: JoinOptions,
    right: Batch,
    index: RowIndex | undefined,
    checks: Evaluation,
    needed: Needed,
    types: readonly DataType[],
  ) {
    this.#options = options;
    this.#right = right;
    this.#index = index;
    this.#checks = checks;
    this.#leftNeeded = intersection(needed, options.leftColumns);
    this.#rightNeeded = intersection(needed, options.rightColumns);
    this.#types = types;
    const keepsRight = options.kind === 'right' || options.kind === 'full';
    this.#rightMatched = keepsRight ? new Uint8Array(right.length) : undefined;
  }

  async *join(left: Batch, keys: readonly Vector[]): AsyncGenerator<Batch, void, undefined> {
    const { kind, conditions } = this.#options;
    const first = this.#index?.find(keys, left.length);
    if (first !== undefined && conditions.length === 0) {
      if (kind === 'semi' || kind === 'anti') {
        yield* this.#select(left, matchedRows(first));
        return;
      }
      if (this.#index!.isUnique) {
        yield* this.#joinUnique(left, first);
        return;
      }
    }
    const matched = new Uint8Array(left.length);
    for (const pairs of pairRows(first, this.#index, left.length, this.#right.length)) {
      const { left: leftRows, right: rightRows } = await this.#check(left, pairs);
      mark(matched, leftRows);
      if (kind === 'semi' || kind === 'anti') {
        continue;
      }
      if (this.#rightMatched) {
        mark(this.#rightMatched, rightRows);
      }
      if (leftRows.length > 0) {
        yield this.#combine(left, leftRows, rightRows);
      }
    }
    if (kind === 'semi' || kind === 'anti') {
      yield* this.#select(left, matched);
    } else if (kind === 'left' || kind === 'full') {
      yield* this.#withoutPartner(left, matched);
    }
  }

  /** Every left row has at most one partner and there is nothing more to check. */
  *#joinUnique(left: Batch, partners: Int32Array): Generator<Batch, void, undefined> {
    const { kind } = this.#options;
    if (this.#rightMatched) {
      mark(this.#rightMatched, partners);
    }
    if (kind === 'left' || kind === 'full') {
      yield this.#combine(left, undefined, partners);
      return;
    }
    const matched = selectedRows(matchedRows(partners));
    if (matched.length === left.length) {
      yield this.#combine(left, undefined, partners);
    } else if (matched.length > 0) {
      yield this.#combine(left, matched, takeNumbers(partners, matched));
    }
  }

  /** Keeps the pairs for which the further conditions are true. */
  async #check(left: Batch, pairs: Pairs): Promise<Pairs> {
    if (this.#options.conditions.length === 0) {
      return pairs;
    }
    const { columns } = this.#checks;
    const { leftColumns, rightColumns } = this.#options;
    const leftPart = takeBatch(left, pairs.left, intersection(columns, leftColumns));
    const rightPart = takeBatch(this.#right, pairs.right, intersection(columns, rightColumns));
    const scope = await this.#checks.open(combine(leftPart, rightPart));
    const kept = filterRows(scope, this.#options.conditions);
    return kept === undefined
      ? pairs
      : { left: takeNumbers(pairs.left, kept), right: takeNumbers(pairs.right, kept) };
  }

  /** Puts rows together; without `leftRows` all rows of the left side in their order. */
  #combine(left: Batch, leftRows: Int32Array | undefined, rightRows: Int32Array): Batch {
    const leftPart =
      leftRows === undefined ? left : takeBatch(left, leftRows, this.#leftNeeded);
    return combine(leftPart, takeBatch(this.#right, rightRows, this.#rightNeeded));
  }

  *#withoutPartner(left: Batch, matched: Uint8Array): Generator<Batch, void, undefined> {
    const rows = selectedRows(inverse(matched));
    if (rows.length > 0) {
      yield this.#combine(left, rows, new Int32Array(rows.length).fill(-1));
    }
  }

  *#select(left: Batch, matched: Uint8Array): Generator<Batch, void, undefined> {
    const rows = selectedRows(this.#options.kind === 'semi' ? matched : inverse(matched));
    if (rows.length > 0) {
      yield rows.length === left.length ? left : takeBatch(left, rows, this.#leftNeeded);
    }
  }

  /** The rows of the right side that no left row was joined to, for right and full joins. */
  unmatched(): Batch | undefined {
    const rows = this.#rightMatched && selectedRows(inverse(this.#rightMatched));
    if (rows === undefined || rows.length === 0) {
      return undefined;
    }
    const batch = takeBatch(this.#right, rows, this.#rightNeeded);
    const vectors = batch.vectors.slice();
    for (const column of this.#leftNeeded) {
      if (this.#types[column] !== undefined) {
        vectors[column] = constantVector(this.#types[column], null, rows.length);
      }
    }
    return { length: rows.length, vectors };
  }
}

/** Puts the columns of two batches with equally many rows into one. */
export function combine(left: Batch, right: Batch): Batch {
  const vectors: Vector[] = [];
  for (const batch of [left, right]) {
    batch.vectors.forEach((vector, column) => {
      vectors[column] = vector;
    });
  }
  return { length: right.length, vectors };
}

export function mark(matched: Uint8Array, rows: Int32Array): void {
  for (let i = 0; i < rows.length; i++) {
    if (rows[i] >= 0) {
      matched[rows[i]] = 1;
    }
  }
}

export function matchedRows(partners: Int32Array): Uint8Array {
  const matched = new Uint8Array(partners.length);
  for (let i = 0; i < partners.length; i++) {
    matched[i] = partners[i] >= 0 ? 1 : 0;
  }
  return matched;
}

export function inverse(bytes: Uint8Array): Uint8Array {
  const result = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    result[i] = bytes[i] ^ 1;
  }
  return result;
}

export function takeNumbers(numbers: Int32Array, rows: Int32Array): Int32Array {
  const taken = new Int32Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    taken[i] = numbers[rows[i]];
  }
  return taken;
}
