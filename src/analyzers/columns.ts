import type { Dataset } from '../data/dataset.ts';
import { type DoubleMetric, doubleMetric, failed, succeeded } from '../metrics/metric.ts';
import { Analyzer, emptyState } from './analyzer.ts';
import { caseClass } from './scala-text.ts';
import { type DoubleValuedState, NumMatches } from './state.ts';

/** Counts the columns of a dataset. */
export class ColumnCount extends Analyzer<NumMatches, DoubleMetric, never> {
  readonly columns = [];

  async computeStateFrom(data: Dataset<any>): Promise<NumMatches> {
    return new NumMatches(data.schema.length);
  }

  computeMetricFrom(state: NumMatches | undefined): DoubleMetric {
    return state === undefined
      ? this.toFailureMetric(emptyState(this))
      : doubleMetric('Dataset', 'ColumnCount', '*', succeeded(state.metricValue()));
  }

  toFailureMetric(error: unknown): DoubleMetric {
    return doubleMetric('Dataset', 'ColumnCount', '*', failed(error));
  }

  toString(): string {
    return caseClass('ColumnCount');
  }
}

export class ColumnExistsState implements DoubleValuedState<ColumnExistsState> {
  readonly exists: boolean;
  readonly column: string;

  constructor(exists: boolean, column: string) {
    this.exists = exists;
    this.column = column;
  }

  sum(): ColumnExistsState {
    return this;
  }

  metricValue(): number {
    return this.exists ? 1 : 0;
  }
}

/** 1 when a dataset has a column with exactly the given name, and 0 when it has none. */
export class ColumnExists extends Analyzer<ColumnExistsState, DoubleMetric, never> {
  readonly column: string;
  readonly columns = [];

  constructor(column: string) {
    super();
    this.column = column;
  }

  async computeStateFrom(data: Dataset<any>): Promise<ColumnExistsState> {
    return new ColumnExistsState(data.schema.names.includes(this.column), this.column);
  }

  computeMetricFrom(state: ColumnExistsState | undefined): DoubleMetric {
    return state === undefined
      ? this.toFailureMetric(emptyState(this))
      : doubleMetric('Dataset', 'ColumnExists', this.column, succeeded(state.metricValue()));
  }

  toFailureMetric(error: unknown): DoubleMetric {
    return doubleMetric('Dataset', 'ColumnExists', this.column, failed(error));
  }

  toString(): string {
    return caseClass('ColumnExists', this.column);
  }
}
