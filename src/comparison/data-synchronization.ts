import { unquoted } from '../analyzers/preconditions.ts';
import type { Dataset } from '../data/dataset.ts';
import { columnsOf, Scope } from '../sql/expression.ts';
import { formatDouble } from '../sql/format.ts';
import type { KeyPair } from '../sql/joins.ts';
import { materialize, ScanPlan } from '../sql/plan.ts';
import type { Needed } from '../vector/batch.ts';
import { castPairs, type ColumnMapping, type ColumnPairs, findColumns } from './columns.ts';
import {
  type DatasetMatchFailed,
  type DatasetMatchResult,
  DEFAULT_OUTCOME_COLUMN,
  type OutcomeOptions,
  type RowLevelSucceeded,
  withOutcome,
} from './result.ts';
import { KeyCounter, RowMatcher } from './row-matcher.ts';

export interface ColumnMatchOptions<Left, Right> {
  /**
   * The columns to compare besides the keys. Default: all columns of the first dataset that are
   * not keys, with the columns of the same name in the second.
   */
  readonly compCols?: ColumnMapping<Left, Right>;
}

/**
 * Compares two datasets row by row. Rows are partners when their key columns are equal, and the
 * keys have to be unique in both datasets.
 */
export const DataSynchronization = {
  /**
   * Checks the share of rows in `ds1` with a partner in `ds2` that has the same values in the
   * compared columns. NULL equals nothing here, not even another NULL. Both datasets need the
   * same number of rows.
   */
  async columnMatch<Left extends object, Right extends object>(
    ds1: Dataset<Left>,
    ds2: Dataset<Right>,
    colKeyMap: ColumnMapping<Left, Right>,
    assertion: (ratio: number) => boolean,
    options: ColumnMatchOptions<Left, Right> = {},
  ): Promise<DatasetMatchResult> {
    const keys = findKeys(ds1, ds2, colKeyMap);
    if (typeof keys === 'string') {
      return failed(keys);
    }
    const compared = findCompared(ds1, ds2, colKeyMap, options.compCols);
    const reference = await readReference(ds1, ds2, keys, compared, '=');
    const { matcher } = reference;
    const counter = new KeyCounter(keys.left);
    let passedCount = 0;
    for await (const batch of ds1.batches(reference.reads)) {
      const scope = new Scope(batch);
      counter.add(scope);
      passedCount += matcher instanceof RowMatcher ? matcher.countPairs(scope) : 0;
    }
    const problem =
      duplicateKeys(colKeyMap, counter, reference.keys) ??
      problemOf(compared) ??
      (counter.rows === reference.keys.rows
        ? undefined
        : 'The row counts of the two data frames do not match.');
    if (problem !== undefined) {
      return failed(problem);
    }
    if (matcher instanceof Error) {
      throw matcher;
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
    ds1: Dataset<Left>,
    ds2: Dataset<Right>,
    colKeyMap: ColumnMapping<Left, Right>,
    options: ColumnMatchOptions<Left, Right> & OutcomeOptions<Outcome> = {},
  ): Promise<RowLevelSucceeded<Left, Outcome> | DatasetMatchFailed> {
    const { compCols, outcomeColumnName = DEFAULT_OUTCOME_COLUMN as Outcome } = options;
    const keys = findKeys(ds1, ds2, colKeyMap);
    if (typeof keys === 'string') {
      return failed(keys);
    }
    const compared =
      compCols !== undefined && Object.keys(compCols).length === 0
        ? 'Empty column comparison map provided.'
        : findCompared(ds1, ds2, colKeyMap, compCols);
    const reference = await readReference(ds1, ds2, keys, compared, '<=>');
    const { matcher, reads } = reference;
    const counter = new KeyCounter(keys.left);
    for await (const batch of ds1.batches(reads)) {
      counter.add(new Scope(batch));
    }
    const problem = duplicateKeys(colKeyMap, counter, reference.keys) ?? problemOf(compared);
    if (problem !== undefined) {
      return failed(problem);
    }
    return matcher instanceof RowMatcher
      ? withOutcome(ds1, outcomeColumnName, matcher.hasPartner())
      : failed(`Comparison failed due to ${matcher?.message}`);
  },
};

/** The key columns, or the message that some do not exist. */
function findKeys(ds1: Dataset<any>, ds2: Dataset<any>, colKeyMap: object): ColumnPairs | string {
  return findPairs(ds1, ds2, colKeyMap, 'key columns');
}

/** The columns to compare, or the message that some do not exist. */
function findCompared(
  ds1: Dataset<any>,
  ds2: Dataset<any>,
  colKeyMap: object,
  compCols: object | undefined,
): ColumnPairs | string {
  if (compCols !== undefined) {
    return findPairs(ds1, ds2, compCols, 'columns');
  }
  const keys = new Set(Object.keys(colKeyMap).map(unquoted));
  const names = ds1.columns.filter((name) => !keys.has(name));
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

function problemOf(columns: ColumnPairs | string): string | undefined {
  return typeof columns === 'string' ? columns : undefined;
}

interface Reference {
  readonly keys: KeyCounter;
  /** What the comparison reads of the first dataset. */
  readonly reads: Needed;
  /** Missing if the rows need not be compared, an error if they cannot be. */
  readonly matcher?: RowMatcher | Error;
}

/** Reads the second dataset. */
async function readReference(
  ds1: Dataset<any>,
  ds2: Dataset<any>,
  keys: ColumnPairs,
  compared: ColumnPairs | string,
  operator: '=' | '<=>',
): Promise<Reference> {
  const pairs = comparablePairs(ds1, keys, compared, operator);
  const all = pairs instanceof Error ? [] : [...pairs.keys, ...pairs.compared];
  const needed = columnsOf([...keys.right, ...all.map((pair) => pair.right)]);
  const reads = columnsOf([...keys.left, ...all.map((pair) => pair.left)]);
  const types = ds2.schema.fields.map((field) => field.type);
  const scope = new Scope(await materialize(new ScanPlan(ds2, types), needed));
  const counter = new KeyCounter(keys.right);
  counter.add(scope);
  if (typeof compared === 'string' || !counter.isUnique) {
    return { keys: counter, reads };
  }
  const matcher =
    pairs instanceof Error ? pairs : new RowMatcher(pairs.keys, pairs.compared, scope);
  return { keys: counter, reads, matcher };
}

/** The columns in the types in which they are compared, or the error that there are none. */
function comparablePairs(
  ds1: Dataset<any>,
  keys: ColumnPairs,
  compared: ColumnPairs | string,
  operator: '=' | '<=>',
): { keys: KeyPair[]; compared: KeyPair[] } | Error {
  try {
    return {
      keys: castPairs(ds1, keys, '='),
      compared: typeof compared === 'string' ? [] : castPairs(ds1, compared, operator),
    };
  } catch (error) {
    return error as Error;
  }
}

function duplicateKeys(
  colKeyMap: object,
  first: KeyCounter,
  second: KeyCounter,
): string | undefined {
  if (first.isUnique && second.isUnique) {
    return undefined;
  }
  return (
    'The selected columns are not comparable due to duplicates present in the dataset.' +
    'Comparison keys must be unique, but ' +
    `in Dataframe 1, there are ${first.distinct} unique records and ${first.rows} rows, and ` +
    `in Dataframe 2, there are ${second.distinct} unique records and ${second.rows} rows, ` +
    `based on the combination of keys {${Object.keys(colKeyMap).join(', ')}} in Dataframe 1 ` +
    `and {${Object.values(colKeyMap).join(', ')}} in Dataframe 2`
  );
}

function failed(errorMessage: string): DatasetMatchFailed {
  return { status: 'failed', errorMessage };
}
