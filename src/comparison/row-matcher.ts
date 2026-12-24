import { identity } from '../analyzers/scala-text.ts';
import { Grouper } from '../data/grouping.ts';
import { SqlError } from '../errors.ts';
import { isOrderable } from '../sql/aggregates.ts';
import {
  booleanVector,
  type Expression,
  type Scope,
  selection,
  VectorExpression,
} from '../sql/expression.ts';
import { type KeyPair, type Pairs, pairRows, RowIndex } from '../sql/joins.ts';
import { compare, nullSafeEqual } from '../sql/predicates.ts';
import { BOOLEAN, sqlTypeName } from '../types/data-type.ts';
import { takeRows, type Vector } from '../vector/vector.ts';

/** Counts rows and their distinct keys. NULL is a key like any other. */
export class KeyCounter {
  readonly #keys: readonly Expression[];
  readonly #grouper: Grouper;
  #rows = 0;

  constructor(keys: readonly Expression[]) {
    const unfit = keys.find((key) => !isOrderable(key.type));
    if (unfit !== undefined) {
      throw new SqlError(`A value of type ${sqlTypeName(unfit.type)} cannot be a key`);
    }
    this.#keys = keys;
    this.#grouper = new Grouper(keys.map((key) => key.type));
  }

  add(scope: Scope): void {
    this.#grouper.add(
      this.#keys.map((key) => scope.evaluate(key)),
      scope.length,
    );
    this.#rows += scope.length;
  }

  get rows(): number {
    return this.#rows;
  }

  /** The number of distinct keys. Without key columns it is 1, even if there are no rows. */
  get distinct(): number {
    return this.#keys.length === 0 ? 1 : this.#grouper.size;
  }

  get isUnique(): boolean {
    return this.distinct === this.#rows;
  }
}

/** Finds the partners of rows among all rows of another dataset. */
export class RowMatcher {
  readonly #compared: readonly KeyPair[];
  readonly #index: RowIndex;
  readonly #values: readonly Vector[];
  readonly #length: number;
  /** The keys, then the compared columns, of the rows that look for partners. */
  readonly #inputs: readonly Expression[];

  /**
   * @param keys the columns by which partners are found
   * @param compared further columns that have to be equal
   */
  constructor(keys: readonly KeyPair[], compared: readonly KeyPair[], others: Scope) {
    this.#compared = compared;
    this.#index = new RowIndex(
      keys.map((key) => others.evaluate(key.right)),
      keys.map((key) => key.nullSafe),
      others.length,
    );
    this.#values = compared.map((pair) => others.evaluate(pair.right));
    this.#length = others.length;
    this.#inputs = [...keys, ...compared].map((pair) => pair.left);
  }

  /** How many partners the rows of a batch have together. */
  countPairs(scope: Scope): number {
    const inputs = this.#inputs.map((input) => scope.evaluate(input));
    return this.#partners(inputs, scope.length).reduce((sum, count) => sum + count, 0);
  }

  /** Whether a row has a partner. */
  hasPartner(): Expression {
    return new VectorExpression(
      `has partner ${identity(this)}`,
      this.#inputs,
      BOOLEAN,
      (inputs, length) =>
        booleanVector(Uint8Array.from(this.#partners(inputs, length), (count) => +(count > 0))),
    );
  }

  /** The number of partners of every row. */
  #partners(inputs: readonly Vector[], length: number): Int32Array {
    const keys = inputs.slice(0, inputs.length - this.#compared.length);
    const compared = inputs.slice(keys.length);
    const counts = new Int32Array(length);
    const first = this.#index.find(keys, length);
    for (const pairs of pairRows(first, this.#index, length, this.#length)) {
      const equal = this.#equal(compared, pairs);
      for (let i = 0; i < equal.length; i++) {
        counts[pairs.left[i]] += equal[i];
      }
    }
    return counts;
  }

  /** One byte per pair, 1 where all compared columns are equal. */
  #equal(compared: readonly Vector[], { left, right }: Pairs): Uint8Array {
    const equal = new Uint8Array(left.length).fill(1);
    this.#compared.forEach(({ nullSafe }, c) => {
      const a = takeRows(compared[c], left);
      const b = takeRows(this.#values[c], right);
      const same = selection(nullSafe ? nullSafeEqual(a, b) : compare('=', a, b));
      for (let i = 0; i < equal.length; i++) {
        equal[i] &= same[i];
      }
    });
    return equal;
  }
}
