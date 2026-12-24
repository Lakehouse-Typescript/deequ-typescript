import type { Dataset } from '../data/dataset.ts';
import type { Expression } from '../sql/expression.ts';

/** Says for every row whether it satisfies what the metric measures. */
export interface RowOutcome {
  readonly kind: 'outcome';
  /** The condition over the columns of the given data; true, false or NULL per row. */
  resolve(data: Dataset<any>): Expression | Promise<Expression>;
}

/** Gives every row a number, to which the assertion of a constraint is applied. */
export interface RowValue {
  readonly kind: 'value';
  /** The number of each row; NULL where there is none. */
  resolve(data: Dataset<any>): Expression;
  /** The rows the metric looked at; all of them when undefined. */
  resolveFilter(data: Dataset<any>): Expression | undefined;
  /** The outcome of rows without a number. */
  readonly whenNull: false | null;
  /** The outcome of rows the metric did not look at. */
  readonly whenFiltered: true | null;
}

/** What a metric says about the single rows it was computed from. */
export type RowLevelColumn = RowOutcome | RowValue;
