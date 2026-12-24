import { type ColumnPath, pathParts } from '../data/column-path.ts';
import type { Dataset } from '../data/dataset.ts';
import { SqlError } from '../errors.ts';
import { Binder, schemaNames } from '../sql/bind.ts';
import type { Expression } from '../sql/expression.ts';
import { equalSides, type KeyPair } from '../sql/joins.ts';

/** What the comparisons read: a dataset or an array of rows. */
export type Rows<Row extends object> = Dataset<Row> | Iterable<Row>;

/** Columns of one dataset, each with the column of another that holds the same information. */
export type ColumnMapping<From, To> = {
  readonly [Path in ColumnPath<From>]?: ColumnPath<To>;
};

/** Columns of two datasets that belong together, in the same order. */
export interface ColumnPairs {
  readonly left: readonly Expression[];
  readonly right: readonly Expression[];
}

/** The columns with the given names, and the names that fit no column or more than one. */
export function findColumns(
  data: Dataset<any>,
  paths: readonly string[],
): { found: Expression[]; missing: string[] } {
  const found: Expression[] = [];
  const missing: string[] = [];
  for (const path of paths) {
    try {
      found.push(data.bind({ kind: 'column', parts: pathParts(data.schema, path) }));
    } catch {
      missing.push(path);
    }
  }
  return { found, missing };
}

/**
 * Casts pairs of columns to the types in which SQL compares them. Throws when it cannot compare
 * them.
 */
export function castPairs(
  data: Dataset<any>,
  { left, right }: ColumnPairs,
  operator: '=' | '<=>',
): KeyPair[] {
  const binder = new Binder(schemaNames(data.schema), data.timeZone);
  return left.map((column, i) => {
    const sides = equalSides(binder.compare(operator, column, right[i]));
    // Two columns without a type give a constant, which has no sides.
    return sides ?? { left: column, right: right[i], nullSafe: operator === '<=>' };
  });
}

/** What a step returns, or why SQL cannot compare the columns it is about. */
export function orProblem<Result>(step: () => Result): Result | string {
  try {
    return step();
  } catch (error) {
    if (error instanceof SqlError) {
      return `Comparison failed due to ${error.message}`;
    }
    throw error;
  }
}
