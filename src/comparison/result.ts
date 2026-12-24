import type { Dataset } from '../data/dataset.ts';
import type { Expression } from '../sql/expression.ts';

/** The ratio is what the assertion wants. */
export interface ComparisonSucceeded {
  readonly status: 'succeeded';
  /** The number that was given to the assertion. */
  readonly ratio: number;
}

/** The ratio is not what the assertion wants, or the datasets cannot be compared. */
export interface ComparisonFailed {
  readonly status: 'failed';
  /** The ratio that was not accepted, or why the datasets cannot be compared. */
  readonly errorMessage: string;
  /** The number that was given to the assertion; 0 when the comparison was not possible. */
  readonly ratio: number;
}

/** The outcome of comparing two datasets by a ratio. */
export type ComparisonResult = ComparisonSucceeded | ComparisonFailed;

/** Enough rows have a partner. */
export interface DatasetMatchSucceeded {
  readonly status: 'succeeded';
  /** How many rows have a partner in the other dataset. */
  readonly passedCount: number;
  /** How many rows there are. */
  readonly totalCount: number;
}

/** Too few rows have a partner, or the datasets cannot be compared. */
export interface DatasetMatchFailed {
  readonly status: 'failed';
  /** The ratio that was not accepted, or why the datasets cannot be compared. */
  readonly errorMessage: string;
  /** Missing when the datasets could not be compared at all, like `totalCount`. */
  readonly passedCount?: number;
  readonly totalCount?: number;
}

/** The outcome of comparing two datasets row by row. */
export type DatasetMatchResult = DatasetMatchSucceeded | DatasetMatchFailed;

/** The compared rows with a column of booleans that says which of them have a partner. */
export interface RowLevelSucceeded<Row extends object, Outcome extends string> {
  readonly status: 'succeeded';
  /** The rows of the first dataset with one more column. */
  readonly data: Dataset<Omit<Row, Outcome> & Record<Outcome, boolean>>;
}

/** Where a comparison by rows puts its outcome. */
export interface OutcomeOptions<Outcome extends string> {
  /** The name of the column with the outcome; it replaces a column of that name. Default: `outcome`. */
  readonly outcomeColumnName?: Outcome;
}

/** The column that a comparison by rows adds unless it is told another name. */
export const DEFAULT_OUTCOME_COLUMN = 'outcome';

/** Turns a ratio into the result of a comparison. */
export function compareRatio(
  ratio: number,
  assertion: (ratio: number) => boolean,
  describeFailure: () => string,
): ComparisonResult {
  return assertion(ratio)
    ? { status: 'succeeded', ratio }
    : { status: 'failed', errorMessage: describeFailure(), ratio };
}

/** The result when a ratio cannot be computed. */
export function comparisonFailed(errorMessage: string): ComparisonFailed {
  return { status: 'failed', errorMessage, ratio: 0 };
}

/** Adds the outcome to the rows. */
export function withOutcome<Row extends object, Outcome extends string>(
  data: Dataset<Row>,
  name: Outcome,
  outcome: Expression,
): RowLevelSucceeded<Row, Outcome> {
  const result = data.withColumns([{ name, expression: outcome }]);
  return { status: 'succeeded', data: result as unknown as RowLevelSucceeded<Row, Outcome>['data'] };
}
