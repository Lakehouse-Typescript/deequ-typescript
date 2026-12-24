import { identity } from '../analyzers/scala-text.ts';
import type { ColumnPath } from '../data/column-path.ts';
import { Dataset } from '../data/dataset.ts';
import { Grouper } from '../data/grouping.ts';
import { SqlError } from '../errors.ts';
import { isOrderable } from '../sql/aggregates.ts';
import { widerCommonType } from '../sql/coercion.ts';
import {
  booleanVector,
  castTo,
  columnsOf,
  countSelected,
  type Expression,
  Scope,
  VectorExpression,
} from '../sql/expression.ts';
import { formatDouble } from '../sql/format.ts';
import { inverse, matchedRows } from '../sql/joins.ts';
import { BOOLEAN, sqlTypeName } from '../types/data-type.ts';
import { mergeNulls, type Nulls, type Vector } from '../vector/vector.ts';
import { castPairs, type ColumnPairs, findColumns, orProblem, type Rows } from './columns.ts';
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

/**
 * Checks that values of one dataset exist in another. When the columns cannot be compared, the
 * result has the status `failed` and says why.
 */
export const ReferentialIntegrity = {
  /**
   * Checks the share of rows in `primary` whose values exist in `reference`. A NULL exists when
   * the reference has one too. Deequ counts a missing value once, however many rows have it, so
   * its ratio is higher when missing values repeat.
   */
  async subsetCheck<Primary extends object, Reference extends object>(
    primary: Rows<Primary>,
    primaryColumns: readonly ColumnPath<Primary>[],
    reference: Rows<Reference>,
    referenceColumns: readonly ColumnPath<Reference>[],
    assertion: (ratio: number) => boolean,
  ): Promise<ComparisonResult> {
    const [data, others] = [Dataset.from(primary), Dataset.from(reference)];
    const columns = await validate(data, primaryColumns, others, referenceColumns);
    if (typeof columns === 'string') {
      return comparisonFailed(columns);
    }
    const pairs = orProblem(() => widenPairs(data, columns));
    if (typeof pairs === 'string') {
      return comparisonFailed(pairs);
    }
    const { left, right } = pairs;
    const values = new Grouper(right.map((column) => column.type));
    for await (const batch of others.batches(columnsOf(right))) {
      const scope = new Scope(batch);
      values.add(
        right.map((column) => scope.evaluate(column)),
        batch.length,
      );
    }
    let [rows, matches] = [0, 0];
    for await (const batch of data.batches(columnsOf(left))) {
      const scope = new Scope(batch);
      const groups = values.find(
        left.map((column) => scope.evaluate(column)),
        batch.length,
      );
      rows += batch.length;
      matches += countSelected(matchedRows(groups));
    }
    const ratio = matches / rows;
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
    primary: Rows<Primary>,
    primaryColumns: readonly ColumnPath<Primary>[],
    reference: Rows<Reference>,
    referenceColumns: readonly ColumnPath<Reference>[],
    options: OutcomeOptions<Outcome> = {},
  ): Promise<RowLevelSucceeded<Primary, Outcome> | ComparisonFailed> {
    const { outcomeColumnName = DEFAULT_OUTCOME_COLUMN as Outcome } = options;
    const [data, others] = [Dataset.from(primary), Dataset.from(reference)];
    const columns = await validate(data, primaryColumns, others, referenceColumns);
    if (typeof columns === 'string') {
      return comparisonFailed(columns);
    }
    const pairs = orProblem(() => castPairs(data, columns, '='));
    if (typeof pairs === 'string') {
      return comparisonFailed(pairs);
    }
    const values = new Grouper(pairs.map((pair) => pair.right.type));
    for await (const batch of others.batches(columnsOf(pairs.map((pair) => pair.right)))) {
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
    return withOutcome(data, outcomeColumnName, exists);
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

/** One byte per row, 1 where no column is NULL; undefined when that is every row. */
function rowsWithoutNull(vectors: readonly Vector[], length: number): Uint8Array | undefined {
  const nulls = vectors.reduce<Nulls>((all, vector) => mergeNulls(all, vector.nulls, length), null);
  return nulls === null ? undefined : inverse(nulls);
}
