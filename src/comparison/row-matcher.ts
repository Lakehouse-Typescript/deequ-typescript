import { identity } from '../analyzers/scala-text.ts';
import { Grouper } from '../data/grouping.ts';
import { SqlError } from '../errors.ts';
import { isOrderable } from '../sql/aggregates.ts';
import {
  booleanVector,
  type Expression,
  type Scope,
  VectorExpression,
} from '../sql/expression.ts';
import { type KeyPair, RowIndex } from '../sql/joins.ts';
import { BOOLEAN, sqlTypeName } from '../types/data-type.ts';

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
  readonly #index: RowIndex;
  /** For every row of the other dataset, how many rows from there on are equal to it. */
  readonly #sizes: Int32Array;
  /** The columns of the rows that look for partners. */
  readonly #inputs: readonly Expression[];

  /** @param pairs the columns that have to be equal */
  constructor(pairs: readonly KeyPair[], others: Scope) {
    this.#index = new RowIndex(
      pairs.map((pair) => others.evaluate(pair.right)),
      pairs.map((pair) => pair.nullSafe),
      others.length,
    );
    this.#sizes = new Int32Array(others.length);
    for (let row = others.length - 1; row >= 0; row--) {
      const next = this.#index.next(row);
      this.#sizes[row] = next < 0 ? 1 : this.#sizes[next] + 1;
    }
    this.#inputs = pairs.map((pair) => pair.left);
  }

  /** How many partners the rows of a batch have together. */
  countPairs(scope: Scope): number {
    const inputs = this.#inputs.map((input) => scope.evaluate(input));
    return this.#index
      .find(inputs, scope.length)
      .reduce((sum, first) => (first < 0 ? sum : sum + this.#sizes[first]), 0);
  }

  /** Whether a row has a partner. */
  hasPartner(): Expression {
    return new VectorExpression(
      `has partner ${identity(this)}`,
      this.#inputs,
      BOOLEAN,
      (inputs, length) =>
        booleanVector(Uint8Array.from(this.#index.find(inputs, length), (first) => +(first >= 0))),
    );
  }
}
