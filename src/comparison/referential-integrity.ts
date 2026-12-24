import { identity } from '../analyzers/scala-text.ts';
import type { ColumnPath } from '../data/column-path.ts';
import type { Dataset } from '../data/dataset.ts';
import { Grouper } from '../data/grouping.ts';
import { SqlError } from '../errors.ts';
import { isOrderable } from '../sql/aggregates.ts';
import { widerCommonType } from '../sql/coercion.ts';
import {
  booleanVector,
  castTo,
  columnsOf,
  type Expression,
  Scope,
  VectorExpression,
} from '../sql/expression.ts';
import { formatDouble } from '../sql/format.ts';
import { inverse, matchedRows } from '../sql/joins.ts';
import { BOOLEAN, sqlTypeName } from '../types/data-type.ts';
import { mergeNulls, type Nulls, type Vector } from '../vector/vector.ts';
import { castPairs, type ColumnPairs, findColumns } from './columns.ts';
import {
  type ComparisonFailed,
  comparisonFailed,
  type ComparisonResult,
  compareRatio,
  DEFAULT_OUTCOME_COLUMN,
  type OutcomeOptions,
  type RowLevelSucceeded,
  withOutcome,
} from './result.ts';

/** Checks that values of one dataset exist in another. */
export const ReferentialIntegrity = {
  /**
   * Checks how much of `primary` has its values in `reference`. The ratio is the number of rows
   * minus the number of distinct missing values, divided by the number of rows. A NULL exists
   * when the reference has one too.
   */
  async subsetCheck<Primary extends object, Reference extends object>(
    primary: Dataset<Primary>,
    primaryColumns: readonly ColumnPath<Primary>[],
    reference: Dataset<Reference>,
    referenceColumns: readonly ColumnPath<Reference>[],
    assertion: (ratio: number) => boolean,
  ): Promise<ComparisonResult> {
    const columns = await validate(primary, primaryColumns, reference, referenceColumns);
    if (typeof columns === 'string') {
      return comparisonFailed(columns);
    }
    const { left, right } = widenPairs(primary, columns);
    const values = new Grouper(left.map((column) => column.type));
    await addValues(values, reference, right);
    const known = values.size;
    const rows = await addValues(values, primary, left);
    const mismatches = values.size - known;
    const ratio = (rows - mismatches) / rows;
    return compareRatio(
      ratio,
      assertion,
      () => `Value: ${formatDouble(ratio)} does not meet the constraint requirement.`,
    );
  },

  /**
   * Adds a column to `primary` that is true for the rows whose values exist in `reference`. Rows
   * with a NULL never do, even if the reference has one too.
   */
  async subsetCheckRowLevel<
    Primary extends object,
    Reference extends object,
    Outcome extends string = typeof DEFAULT_OUTCOME_COLUMN,
  >(
    primary: Dataset<Primary>,
    primaryColumns: readonly ColumnPath<Primary>[],
    reference: Dataset<Reference>,
    referenceColumns: readonly ColumnPath<Reference>[],
    options: OutcomeOptions<Outcome> = {},
  ): Promise<RowLevelSucceeded<Primary, Outcome> | ComparisonFailed> {
    const { outcomeColumnName = DEFAULT_OUTCOME_COLUMN as Outcome } = options;
    const columns = await validate(primary, primaryColumns, reference, referenceColumns);
    if (typeof columns === 'string') {
      return comparisonFailed(columns);
    }
    const pairs = castPairs(primary, columns, '=');
    const values = new Grouper(pairs.map((pair) => pair.right.type));
    for await (const batch of reference.batches(columnsOf(pairs.map((pair) => pair.right)))) {
      const scope = new Scope(batch);
      const vectors = pairs.map((pair) => scope.evaluate(pair.right));
      values.add(vectors, batch.length, rowsWithoutNull(vectors, batch.length));
    }
    const exists = new VectorExpression(
      `exists ${identity(values)}`,
      pairs.map((pair) => pair.left),
      BOOLEAN,
      (vectors, length) => {
        const groups = values.find(vectors, length, rowsWithoutNull(vectors, length));
        return booleanVector(matchedRows(groups));
      },
    );
    return withOutcome(primary, outcomeColumnName, exists);
  },
};

/** The columns to compare, or the reason why that is not possible. */
async function validate(
  primary: Dataset<any>,
  primaryColumns: readonly string[],
  reference: Dataset<any>,
  referenceColumns: readonly string[],
): Promise<ColumnPairs | string> {
  if (primaryColumns.length === 0) {
    return 'Empty list provided for columns to check from the primary data frame.';
  }
  if (referenceColumns.length === 0) {
    return 'Empty list provided for columns to check from the reference data frame.';
  }
  if (primaryColumns.length !== referenceColumns.length) {
    return (
      'The number of columns to check from the primary data frame must equal the number of ' +
      'columns to check from the reference data frame.'
    );
  }
  const left = findColumns(primary, primaryColumns);
  const right = findColumns(reference, referenceColumns);
  if (left.missing.length > 0) {
    return missingColumns(left.missing, 'primary');
  }
  if (right.missing.length > 0) {
    return missingColumns(right.missing, 'reference');
  }
  if ((await primary.limit(1).count()) === 0) {
    return 'Primary data frame contains no data.';
  }
  return { left: left.found, right: right.found };
}

function missingColumns(names: readonly string[], place: string): string {
  return names.length === 1
    ? `Column ${names[0]} does not exist in ${place} data frame.`
    : `Columns ${names.join(', ')} do not exist in ${place} data frame.`;
}

/** Casts pairs of columns to common types, by the rules of `EXCEPT` instead of those of `=`. */
function widenPairs({ timeZone }: Dataset<any>, { left, right }: ColumnPairs): ColumnPairs {
  const types = left.map((column, i) => {
    const type = widerCommonType([column.type, right[i].type]);
    if (type === undefined || !isOrderable(type)) {
      throw new SqlError(
        `Cannot compare ${sqlTypeName(column.type)} with ${sqlTypeName(right[i].type)}`,
      );
    }
    return type;
  });
  const cast = (columns: readonly Expression[]) =>
    columns.map((column, i) => castTo(column, types[i], timeZone));
  return { left: cast(left), right: cast(right) };
}

/** Adds the values of all rows and returns the number of rows. */
async function addValues(
  values: Grouper,
  data: Dataset<any>,
  columns: readonly Expression[],
): Promise<number> {
  let rows = 0;
  for await (const batch of data.batches(columnsOf(columns))) {
    const scope = new Scope(batch);
    values.add(
      columns.map((column) => scope.evaluate(column)),
      batch.length,
    );
    rows += batch.length;
  }
  return rows;
}

/** One byte per row, 1 where no column is NULL; undefined when that is every row. */
function rowsWithoutNull(vectors: readonly Vector[], length: number): Uint8Array | undefined {
  const nulls = vectors.reduce<Nulls>((all, vector) => mergeNulls(all, vector.nulls, length), null);
  return nulls === null ? undefined : inverse(nulls);
}
