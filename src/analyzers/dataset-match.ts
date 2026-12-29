import { DataSynchronization, type MatchKeyOptions } from '../comparison/data-synchronization.ts';
import type { Dataset } from '../data/dataset.ts';
import { DeequError } from '../errors.ts';
import { type DoubleMetric, doubleMetric, failed, succeeded } from '../metrics/metric.ts';
import { type DataType, type Field, sqlTypeName } from '../types/data-type.ts';
import { Analyzer } from './analyzer.ts';
import { caseClass, identity, option } from './scala-text.ts';
import type { DoubleValuedState } from './state.ts';

/** How many rows have a partner in another dataset. */
export class DatasetMatchState implements DoubleValuedState<DatasetMatchState> {
  readonly matchedDataCount: number;
  readonly totalDataCount: number;

  constructor(matchedDataCount: number, totalDataCount: number) {
    this.matchedDataCount = matchedDataCount;
    this.totalDataCount = totalDataCount;
  }

  sum(other: DatasetMatchState): DatasetMatchState {
    return new DatasetMatchState(
      this.matchedDataCount + other.matchedDataCount,
      this.totalDataCount + other.totalDataCount,
    );
  }

  /** The share of rows with a partner; NaN when there are no rows. */
  metricValue(): number {
    return this.matchedDataCount / this.totalDataCount;
  }
}

/** Options of {@link DatasetMatchAnalyzer}. */
export interface DatasetMatchOptions<Column extends string = string> extends MatchKeyOptions {
  /** The columns to compare besides the keys; see `compCols` of {@link DataSynchronization}. */
  readonly matchColumnMappings?: { readonly [Name in Column]: string };
}

/**
 * The share of rows with an equal partner in another dataset, found by key columns. The metric is a
 * failure that says why when the datasets cannot be compared, for example because of repeated keys.
 */
export class DatasetMatchAnalyzer<
  Key extends string = string,
  Column extends string = never,
> extends Analyzer<DatasetMatchState, DoubleMetric, Key | Column> {
  readonly dfToCompare: Dataset<any>;
  readonly columnMappings: { readonly [Name in Key]: string };
  readonly assertion: (value: number) => boolean;
  readonly strictKeys: boolean;
  readonly matchColumnMappings?: { readonly [Name in Column]: string };
  readonly columns: readonly (Key | Column)[];

  /**
   * @param columnMappings the key columns, each with the column of `dfToCompare` it has to equal
   * @param assertion takes no part in the metric, but tells analyzers apart
   */
  constructor(
    dfToCompare: Dataset<any>,
    columnMappings: { readonly [Name in Key]: string },
    assertion: (value: number) => boolean,
    options: DatasetMatchOptions<Column> = {},
  ) {
    super();
    this.dfToCompare = dfToCompare;
    this.columnMappings = columnMappings;
    this.assertion = assertion;
    this.strictKeys = options.strictKeys ?? false;
    this.matchColumnMappings = options.matchColumnMappings;
    this.columns = [
      ...new Set([
        ...(Object.keys(columnMappings) as Key[]),
        ...(Object.keys(options.matchColumnMappings ?? {}) as Column[]),
      ]),
    ];
  }

  async computeStateFrom(data: Dataset<any>): Promise<DatasetMatchState> {
    const result = await DataSynchronization.columnMatch(
      data,
      this.dfToCompare,
      this.columnMappings,
      this.assertion,
      { compCols: this.matchColumnMappings, strictKeys: this.strictKeys },
    );
    const { passedCount = 0, totalCount } = result;
    if (result.status === 'failed' && totalCount === undefined) {
      throw new DeequError('METRIC_CALCULATION', result.errorMessage);
    }
    return new DatasetMatchState(passedCount, totalCount ?? 0);
  }

  computeMetricFrom(state: DatasetMatchState | undefined): DoubleMetric {
    if (state === undefined) {
      return this.toFailureMetric(
        new DeequError('EMPTY_STATE', 'No state available for DataSynchronizationAnalyzer'),
      );
    }
    return doubleMetric('Dataset', 'DataSynchronization', '', succeeded(state.metricValue()));
  }

  toFailureMetric(error: unknown): DoubleMetric {
    return doubleMetric('Dataset', 'DataSynchronization', '', failed(error));
  }

  toString(): string {
    const { matchColumnMappings } = this;
    return caseClass(
      'DatasetMatchAnalyzer',
      `[${fieldsText(this.dfToCompare.schema.fields)}]`,
      mapText(this.columnMappings),
      '<function1>',
      option(matchColumnMappings && mapText(matchColumnMappings)),
      ...(this.strictKeys ? ['strictKeys=true'] : []),
    );
  }

  override get key(): string {
    return JSON.stringify([
      'DatasetMatchAnalyzer',
      identity(this.dfToCompare),
      Object.entries(this.columnMappings),
      identity(this.assertion),
      this.matchColumnMappings && Object.entries(this.matchColumnMappings),
      this.strictKeys,
    ]);
  }
}

function mapText(mapping: object): string {
  return `Map(${Object.entries(mapping)
    .map(([from, to]) => `${from} -> ${to}`)
    .join(', ')})`;
}

/** The first two fields with their types, as Spark shows a DataFrame or a struct. */
function fieldsText(fields: readonly Field[]): string {
  const shown = fields.slice(0, 2).map(({ name, type }) => {
    const text = type.name === 'struct' ? `struct<${fieldsText(type.fields)}>` : typeText(type);
    return `${name}: ${text}`;
  });
  const more = fields.length - 2;
  return shown.join(', ') + (more > 0 ? ` ... ${more} more field${more === 1 ? '' : 's'}` : '');
}

function typeText(type: DataType): string {
  switch (type.name) {
    case 'array':
      return `array<${typeText(type.element)}>`;
    case 'map':
      return `map<${typeText(type.key)},${typeText(type.value)}>`;
    case 'struct':
      return `struct<${type.fields.map((f) => `${f.name}:${typeText(f.type)}`).join(',')}>`;
    default:
      return sqlTypeName(type).toLowerCase();
  }
}
