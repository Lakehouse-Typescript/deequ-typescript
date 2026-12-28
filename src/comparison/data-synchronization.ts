import { Dataset } from '../data/dataset.ts';
import { isOrderable } from '../sql/aggregates.ts';
import { ColumnReference, columnsOf, countSelected, Scope, selection } from '../sql/expression.ts';
import { formatDouble } from '../sql/format.ts';
import { materialize, ScanPlan } from '../sql/plan.ts';
import { sqlTypeName } from '../types/data-type.ts';
import type { Needed } from '../vector/batch.ts';
import {
  castPairs,
  type ColumnMapping,
  type ColumnPairs,
  findColumns,
  orProblem,
  type Rows,
} from './columns.ts';
import {
  type DatasetMatchFailed,
  type DatasetMatchResult,
  DEFAULT_OUTCOME_COLUMN,
  type OutcomeOptions,
  type RowLevelSucceeded,
  withOutcome,
} from './result.ts';
import { KeyCounter, RowMatcher } from './row-matcher.ts';

/** How to check that each row has a distinct key. */
export interface MatchKeyOptions {
  /** Check uniqueness after SQL type conversion in each dataset. Default: check the original keys. */
  readonly strictKeys?: boolean;
}

/** The options of {@link DataSynchronization}. */
export interface ColumnMatchOptions<Left, Right> extends MatchKeyOptions {
  /**
   * The columns to compare besides the keys, at least one. Default: all columns of the first
   * dataset that are not keys, with the columns of the same name in the second.
   */
  readonly compCols?: ColumnMapping<Left, Right>;
}

/**
 * Compares two datasets row by row. Rows are partners when their key columns are equal, and the
 * keys have to be unique in both datasets. When the datasets cannot be compared, the result has
 * the status `failed` and says why.
 */
export const DataSynchronization = {
  /**
   * Checks the share of rows in `ds1` with a partner in `ds2` that has the same values in the
   * compared columns. NULL equals nothing here, not even another NULL. Both datasets need the
   * same number of rows.
   */
  async columnMatch<Left extends object, Right extends object>(
    ds1: Rows<Left>,
    ds2: Rows<Right>,
    colKeyMap: ColumnMapping<Left, Right>,
    assertion: (ratio: number) => boolean,
    options: ColumnMatchOptions<Left, Right> = {},
  ): Promise<DatasetMatchResult> {
    const [first, second] = [Dataset.from(ds1), Dataset.from(ds2)];
    const keys = findKeys(first, second, colKeyMap);
    if (typeof keys === 'string') {
      return failed(keys);
    }
    const compared = findCompared(first, second, keys, options.compCols);
    const reference = await readReference(first, second, keys, compared, '=', options.strictKeys);
    const { matcher } = reference;
    const isMatched = matcher instanceof RowMatcher ? matcher.hasPartner() : undefined;
    const counter = new KeyCounter(reference.firstKeys);
    let passedCount = 0;
    for await (const batch of first.batches(reference.reads)) {
      const scope = new Scope(batch);
      counter.add(scope);
      passedCount += isMatched ? countSelected(selection(scope.evaluate(isMatched))) : 0;
    }
    const problem =
      duplicateKeys(colKeyMap, counter, reference.keys, options.strictKeys) ??
      problemOf(compared) ??
      (counter.rows === reference.keys.rows
        ? undefined
        : 'The row counts of the two data frames do not match.') ??
      problemOf(matcher);
    if (problem !== undefined) {
      return failed(problem);
    }
    const totalCount = counter.rows;
    const ratio = passedCount / totalCount;
    if (assertion(ratio)) {
      return { status: 'succeeded', passedCount, totalCount };
    }
    const errorMessage =
      `Data Synchronization Comparison Metric Value: ${formatDouble(ratio)} ` +
      'does not meet the constraint requirement.';
    return { status: 'failed', errorMessage, passedCount, totalCount };
  },

  /**
   * Adds a column to `ds1` that is true for the rows with a partner in `ds2` that has the same
   * values in the compared columns. Two NULLs are equal in compared columns, but not in keys.
   */
  async columnMatchRowLevel<
    Left extends object,
    Right extends object,
    Outcome extends string = typeof DEFAULT_OUTCOME_COLUMN,
  >(
    ds1: Rows<Left>,
    ds2: Rows<Right>,
    colKeyMap: ColumnMapping<Left, Right>,
    options: ColumnMatchOptions<Left, Right> & OutcomeOptions<Outcome> = {},
  ): Promise<RowLevelSucceeded<Left, Outcome> | DatasetMatchFailed> {
    const { compCols, outcomeColumnName = DEFAULT_OUTCOME_COLUMN as Outcome } = options;
    const [first, second] = [Dataset.from(ds1), Dataset.from(ds2)];
    const keys = findKeys(first, second, colKeyMap);
    if (typeof keys === 'string') {
      return failed(keys);
    }
    const compared = findCompared(first, second, keys, compCols);
    const reference = await readReference(first, second, keys, compared, '<=>', options.strictKeys);
    const counter = new KeyCounter(reference.firstKeys);
    for await (const batch of first.batches(columnsOf(reference.firstKeys))) {
      counter.add(new Scope(batch));
    }
    const { matcher } = reference;
    const problem =
      duplicateKeys(colKeyMap, counter, reference.keys, options.strictKeys) ??
      problemOf(compared) ??
      problemOf(matcher);
    return matcher instanceof RowMatcher && problem === undefined
      ? withOutcome(first, outcomeColumnName, matcher.hasPartner())
      : failed(problem!);
  },
};

/** The key columns, or the message that some do not exist or cannot be keys. */
function findKeys(ds1: Dataset<any>, ds2: Dataset<any>, colKeyMap: object): ColumnPairs | string {
  const keys = findPairs(ds1, ds2, colKeyMap, 'key columns');
  const unfit =
    typeof keys === 'string'
      ? undefined
      : [...keys.left, ...keys.right].find(({ type }) => !isOrderable(type));
  return unfit === undefined ? keys : `A column of type ${sqlTypeName(unfit.type)} cannot be a key.`;
}

/** The columns to compare, or the message that some do not exist or that there are none. */
function findCompared(
  ds1: Dataset<any>,
  ds2: Dataset<any>,
  keys: ColumnPairs,
  compCols: object | undefined,
): ColumnPairs | string {
  if (compCols !== undefined) {
    return Object.keys(compCols).length === 0
      ? 'Empty column comparison map provided.'
      : findPairs(ds1, ds2, compCols, 'columns');
  }
  // Use the bound positions so quoting and case follow the same rules as key matching.
  const indices = new Set(
    keys.left.flatMap((key) => (key instanceof ColumnReference ? [key.index] : [])),
  );
  const names = ds1.columns.filter((_, index) => !indices.has(index));
  const [left, right] = [findColumns(ds1, names), findColumns(ds2, names)];
  return left.missing.length + right.missing.length === 0
    ? { left: left.found, right: right.found }
    : 'Non key columns in the given data frames do not match.';
}

function findPairs(
  ds1: Dataset<any>,
  ds2: Dataset<any>,
  mapping: object,
  what: string,
): ColumnPairs | string {
  const left = findColumns(ds1, Object.keys(mapping));
  const right = findColumns(ds2, Object.values(mapping));
  for (const [{ missing }, place] of [
    [left, 'first'],
    [right, 'second'],
  ] as const) {
    if (missing.length > 0) {
      const names = missing.join(', ');
      return `The following ${what} were not found in the ${place} dataset: ${names}`;
    }
  }
  return { left: left.found, right: right.found };
}

function problemOf(found: object | string | undefined): string | undefined {
  return typeof found === 'string' ? found : undefined;
}

interface Reference {
  readonly firstKeys: ColumnPairs['left'];
  readonly keys: KeyCounter;
  /** What the comparison reads of the first dataset. */
  readonly reads: Needed;
  /** Missing if the rows need not be compared, a message if they cannot be. */
  readonly matcher?: RowMatcher | string;
}

/** Reads the second dataset. */
async function readReference(
  ds1: Dataset<any>,
  ds2: Dataset<any>,
  keys: ColumnPairs,
  compared: ColumnPairs | string,
  operator: '=' | '<=>',
  strictKeys = false,
): Promise<Reference> {
  const keyPairs = orProblem(() => castPairs(ds1, keys, '='));
  const pairs = typeof keyPairs === 'string' || typeof compared === 'string'
    ? keyPairs
    : orProblem(() => [...keyPairs, ...castPairs(ds1, compared, operator)]);
  // Count the exact key expressions used by the join, independently of the compared values.
  const converted = strictKeys && typeof keyPairs !== 'string' ? keyPairs : undefined;
  const firstKeys = converted?.map((pair) => pair.left) ?? keys.left;
  const secondKeys = converted?.map((pair) => pair.right) ?? keys.right;
  const all = typeof pairs === 'string' ? [] : pairs;
  const needed = columnsOf([...keys.right, ...all.map((pair) => pair.right)]);
  const reads = columnsOf([...keys.left, ...all.map((pair) => pair.left)]);
  const types = ds2.schema.fields.map((field) => field.type);
  const scope = new Scope(await materialize(new ScanPlan(ds2, types), needed));
  const counter = new KeyCounter(secondKeys);
  counter.add(scope);
  if (typeof compared === 'string' || !counter.isUnique) {
    return { firstKeys, keys: counter, reads };
  }
  const matcher = typeof pairs === 'string' ? pairs : new RowMatcher(pairs, scope);
  return { firstKeys, keys: counter, reads, matcher };
}

function duplicateKeys(
  colKeyMap: object,
  first: KeyCounter,
  second: KeyCounter,
  strictKeys = false,
): string | undefined {
  if (first.isUnique && second.isUnique) {
    return undefined;
  }
  return (
    'The selected columns are not comparable due to duplicates present in the dataset. ' +
    `Comparison keys must be unique${strictKeys ? ' after SQL type conversion' : ''}, but ` +
    `in Dataframe 1, there are ${first.distinct} unique records and ${first.rows} rows, and ` +
    `in Dataframe 2, there are ${second.distinct} unique records and ${second.rows} rows, ` +
    `based on the combination of keys {${Object.keys(colKeyMap).join(', ')}} in Dataframe 1 ` +
    `and {${Object.values(colKeyMap).join(', ')}} in Dataframe 2`
  );
}

function failed(errorMessage: string): DatasetMatchFailed {
  return { status: 'failed', errorMessage };
}
