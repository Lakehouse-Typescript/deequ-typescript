import type { Dataset } from '../data/dataset.ts';
import { asDatasets, type Tables } from '../data/run-sql.ts';
import { DeequError, messageOf, SqlError } from '../errors.ts';
import { type DoubleMetric, doubleMetric, failed, succeeded } from '../metrics/metric.ts';
import { castVector } from '../sql/cast.ts';
import { runQuery } from '../sql/query.ts';
import { DOUBLE } from '../types/data-type.ts';
import { cellAt } from '../vector/vector.ts';
import { Analyzer } from './analyzer.ts';
import { caseClass, identity } from './scala-text.ts';
import type { DoubleValuedState } from './state.ts';

/** The number a statement returned; the numbers of several datasets are added up. */
export class CustomSqlState implements DoubleValuedState<CustomSqlState> {
  readonly value: number;

  constructor(value: number) {
    this.value = value;
  }

  sum(other: CustomSqlState): CustomSqlState {
    return new CustomSqlState(this.value + other.value);
  }

  metricValue(): number {
    return this.value;
  }
}

/** Options of {@link CustomSql}. */
export interface CustomSqlOptions {
  /** The instance of the metric, to tell several statements apart. Default: `*`. */
  readonly disambiguator?: string;
  /** Other datasets the statement reads, by the names it uses. */
  readonly tables?: Tables;
}

/**
 * The number that a SELECT statement returns as its only row and column. The statement reads the
 * analyzed data as the table `primary`.
 */
export class CustomSql extends Analyzer<CustomSqlState, DoubleMetric, never> {
  readonly expression: string;
  readonly disambiguator: string;
  readonly tables: Tables;
  readonly columns = [];

  constructor(expression: string, options: CustomSqlOptions = {}) {
    super();
    this.expression = expression;
    this.disambiguator = options.disambiguator ?? '*';
    this.tables = options.tables ?? {};
  }

  async computeStateFrom(data: Dataset<any>): Promise<CustomSqlState> {
    const { schema, batch } = await runQuery(this.expression, {
      tables: { ...asDatasets(this.tables), primary: data },
      timeZone: data.timeZone,
    });
    if (schema.length !== 1) {
      throw new DeequError('INVALID_SQL', 'Custom SQL did not return exactly 1 column');
    }
    if (batch.length !== 1) {
      throw new DeequError('INVALID_SQL', 'Custom SQL did not return exactly 1 row');
    }
    // Deequ reads NULL as 0.
    const value = cellAt(castVector(batch.vectors[0], DOUBLE, data.timeZone), 0) ?? 0;
    return new CustomSqlState(value as number);
  }

  computeMetricFrom(state: CustomSqlState | undefined): DoubleMetric {
    return state === undefined
      ? this.toFailureMetric(new DeequError('METRIC_CALCULATION', 'CustomSql Failed To Run'))
      : doubleMetric('Dataset', 'CustomSQL', this.disambiguator, succeeded(state.value));
  }

  toFailureMetric(error: unknown): DoubleMetric {
    const cause =
      error instanceof DeequError
        ? error
        : new SqlError(`CustomSql Failed To Run: ${messageOf(error)}`, { cause: error });
    return doubleMetric('Dataset', 'CustomSQL', this.disambiguator, failed(cause));
  }

  toString(): string {
    return caseClass('CustomSql', this.expression, this.disambiguator);
  }

  override get key(): string {
    const tables = Object.keys(this.tables).sort().map((name) => [name, identity(this.tables[name])]);
    return JSON.stringify(['CustomSql', this.expression, this.disambiguator, tables]);
  }
}
