import type { Dataset } from '../data/dataset.ts';
import { type DoubleMetric, doubleMetric, failed, succeeded } from '../metrics/metric.ts';
import type { Schema } from '../types/schema.ts';
import { Analyzer, emptyState } from './analyzer.ts';
import { caseClass } from './scala-text.ts';

/**
 * Base class of analyzers that only look at which columns there are. Every run answers that anew,
 * so they have no state to save or to merge.
 */
export abstract class SchemaAnalyzer extends Analyzer<Schema, DoubleMetric, never> {
  readonly columns = [];

  /** The name of the metric. */
  abstract readonly name: string;
  protected abstract readonly instance: string;

  protected abstract measure(schema: Schema): number;

  async computeStateFrom(data: Dataset<any>): Promise<Schema> {
    return data.schema;
  }

  computeMetricFrom(schema: Schema | undefined): DoubleMetric {
    return schema === undefined
      ? this.toFailureMetric(emptyState(this))
      : doubleMetric('Dataset', this.name, this.instance, succeeded(this.measure(schema)));
  }

  override async calculateMetric(schema: Schema | undefined): Promise<DoubleMetric> {
    return this.computeMetricFrom(schema);
  }

  toFailureMetric(error: unknown): DoubleMetric {
    return doubleMetric('Dataset', this.name, this.instance, failed(error));
  }
}

/** Counts the columns of a dataset. */
export class ColumnCount extends SchemaAnalyzer {
  readonly name = 'ColumnCount';
  protected readonly instance = '*';

  protected measure(schema: Schema): number {
    return schema.length;
  }

  toString(): string {
    return caseClass('ColumnCount');
  }
}

/** 1 when a dataset has a column with exactly the given name, and 0 when it has none. */
export class ColumnExists extends SchemaAnalyzer {
  readonly name = 'ColumnExists';
  readonly column: string;
  protected readonly instance: string;

  constructor(column: string) {
    super();
    this.column = column;
    this.instance = column;
  }

  protected measure(schema: Schema): number {
    return schema.names.includes(this.column) ? 1 : 0;
  }

  toString(): string {
    return caseClass('ColumnExists', this.column);
  }
}
