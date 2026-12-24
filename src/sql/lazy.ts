import { BOOLEAN, type DataType } from '../types/data-type.ts';
import { type BooleanVector, constantVector, takeRows, type Vector } from '../vector/vector.ts';
import {
  countSelected,
  type Expression,
  type Scope,
  selection,
  VectorExpression,
  type VectorKernel,
} from './expression.ts';
import { and, caseWhen, coalesce, or } from './predicates.ts';

/** The rows that need an argument, as one byte per row, given the values of those before it. */
type Need = (before: readonly Vector[], length: number, argument: number) => Uint8Array;

/**
 * A function that Spark does not compute all arguments of for every row. All are computed at once
 * as long as that works. One that fails is computed again for the rows that need it.
 */
class LazyExpression extends VectorExpression {
  readonly #kernel: VectorKernel;
  readonly #need: Need;

  constructor(
    name: string,
    children: readonly Expression[],
    type: DataType,
    kernel: VectorKernel,
    need: Need,
  ) {
    super(name, children, type, kernel);
    this.#kernel = kernel;
    this.#need = need;
  }

  override compute(scope: Scope): Vector {
    const vectors: Vector[] = [];
    for (const [i, child] of this.children.entries()) {
      try {
        vectors.push(scope.evaluate(child));
      } catch (error) {
        vectors.push(computeSome(scope, child, this.#need(vectors, scope.length, i), error));
      }
    }
    return this.#kernel(vectors, scope.length, this.type);
  }
}

/** Computes an expression for some rows of a batch after it failed for all; others get NULL. */
function computeSome(
  scope: Scope,
  expression: Expression,
  selected: Uint8Array,
  error: unknown,
): Vector {
  const count = countSelected(selected);
  if (count === scope.length) {
    throw error;
  }
  if (count === 0) {
    return constantVector(expression.type, null, scope.length);
  }
  const rows: number[] = [];
  const places = Array.from(selected, (isSelected, row) =>
    isSelected === 1 ? rows.push(row) - 1 : -1,
  );
  return takeRows(scope.select(rows).evaluate(expression), places);
}

/** Takes the value that belongs to the first true condition; one more value stands for ELSE. */
export function choice(
  name: string,
  conditions: readonly Expression[],
  values: readonly Expression[],
  type: DataType,
): Expression {
  const { length: count } = conditions;
  return new LazyExpression(
    name,
    [...conditions, ...values],
    type,
    (vectors, length) => caseWhen(vectors.slice(0, count), vectors.slice(count), length, type),
    (before, length, argument) => {
      // Below zero for a condition; equal to the number of conditions for ELSE.
      const value = argument - count;
      const needed =
        value >= 0 && value < count
          ? selection(before[value]).slice()
          : new Uint8Array(length).fill(1);
      for (let c = 0; c < (value < 0 ? argument : Math.min(value, count)); c++) {
        const taken = selection(before[c]);
        for (let i = 0; i < length; i++) {
          needed[i] &= taken[i] ^ 1;
        }
      }
      return needed;
    },
  );
}

/** Takes the first value that is not NULL. */
export function firstValue(values: readonly Expression[]): Expression {
  const { type } = values[0];
  return new LazyExpression(
    'coalesce',
    values,
    type,
    (vectors, length) => coalesce(vectors, length, type),
    (before, length) => {
      const needed = new Uint8Array(length).fill(1);
      for (const { nulls } of before) {
        for (let i = 0; i < length; i++) {
          needed[i] &= nulls === null ? 0 : nulls[i];
        }
      }
      return needed;
    },
  );
}

/** Joins two conditions. The second one matters only where the first does not decide. */
export function logical(op: 'and' | 'or', left: Expression, right: Expression): Expression {
  const kernel = op === 'and' ? and : or;
  const deciding = op === 'and' ? 0 : 1;
  return new LazyExpression(
    op,
    [left, right],
    BOOLEAN,
    ([a, b]) => kernel(a, b),
    ([first], length) => {
      const { values, nulls } = first as BooleanVector;
      return Uint8Array.from({ length }, (_, i) =>
        Number(values[i] !== deciding || (nulls !== null && nulls[i] === 1)),
      );
    },
  );
}
