import type { Dataset } from '../data/dataset.ts';
import {
  Distribution,
  type HistogramMetric,
  histogramMetric,
} from '../metrics/distribution.ts';
import { failed, succeeded } from '../metrics/metric.ts';
import { castTo } from '../sql/expression.ts';
import { type DataType as ColumnType, isIntegral, STRING } from '../types/data-type.ts';
import { ByteReader, ByteWriter } from './bytes.ts';
import { emptyState, type Scan, ScanShareableAnalyzer, type WhereOptions } from './analyzer.ts';
import { hasColumn, isNotNested, type Precondition } from './preconditions.ts';
import { caseClass, option } from './scala-text.ts';
import { columnOf, RowFilter } from './scan.ts';
import type { State, StateCodec } from './state.ts';

/** The kinds of values that a text can hold. */
export const DATA_TYPE_INSTANCES = [
  'Unknown',
  'Fractional',
  'Integral',
  'Boolean',
  'String',
] as const;

/** What a text can look like; `Unknown` is NULL. */
export type DataTypeInstance = (typeof DATA_TYPE_INSTANCES)[number];

const FRACTIONAL = /^[-+]? ?[0-9]+(?:\.[0-9]+|(?:\.[0-9]+)?[Ee][-+]?[0-9]+)$/;
const INTEGRAL = /^[-+]? ?[0-9]+$/;

/** The position in {@link DATA_TYPE_INSTANCES} of what a text looks like. */
function kindOfText(text: string): number {
  // Texts that begin like a word are the common case and cannot be numbers.
  const first = text.charCodeAt(0);
  if (first > 57) {
    return text === 'true' || text === 'false' ? 3 : 4;
  }
  return INTEGRAL.test(text) ? 2 : FRACTIONAL.test(text) ? 1 : 4;
}

/** The kind that all values of a column type have, if there is one. */
function kindOfType(type: ColumnType): number | undefined {
  if (isIntegral(type)) {
    return 2;
  }
  switch (type.name) {
    case 'boolean':
      return 3;
    case 'decimal':
      return type.scale === 0 ? 2 : 1;
    case 'date':
    case 'timestamp':
    case 'timestamp_ntz':
      return 4;
    default:
      return undefined;
  }
}

const NONE = [0, 0, 0, 0, 0] as const;

/** How many values of each kind a column has. */
export class DataTypeHistogram implements State<DataTypeHistogram> {
  /** The counts in the order of {@link DATA_TYPE_INSTANCES}. */
  readonly counts: readonly number[];

  constructor(counts: readonly number[] = NONE) {
    this.counts = counts;
  }

  sum(other: DataTypeHistogram): DataTypeHistogram {
    return new DataTypeHistogram(this.counts.map((count, i) => count + other.counts[i]));
  }

  toDistribution(): Distribution {
    const total = this.counts.reduce((a, b) => a + b, 0);
    return new Distribution(
      new Map(
        this.counts.map((absolute, i) => [
          DATA_TYPE_INSTANCES[i],
          { absolute, ratio: absolute / total },
        ]),
      ),
      DATA_TYPE_INSTANCES.length,
    );
  }

  /** The narrowest kind that fits all values of a distribution of kinds. */
  static determineType(distribution: Distribution): DataTypeInstance {
    const ratioOf = (kind: DataTypeInstance) => distribution.values.get(kind)?.ratio ?? 0;
    if (ratioOf('Unknown') === 1) {
      return 'Unknown';
    }
    const hasNumbers = ratioOf('Integral') > 0 || ratioOf('Fractional') > 0;
    if (ratioOf('String') > 0 || (ratioOf('Boolean') > 0 && hasNumbers)) {
      return 'String';
    }
    if (ratioOf('Boolean') > 0) {
      return 'Boolean';
    }
    return ratioOf('Fractional') > 0 ? 'Fractional' : 'Integral';
  }

  static readonly codec: StateCodec<DataTypeHistogram> = {
    write: (state, out) => {
      const block = new ByteWriter();
      state.counts.forEach((count) => block.long(count));
      out.block(block.finish());
    },
    read: (input) => {
      const block = new ByteReader(input.block());
      return new DataTypeHistogram(NONE.map(() => block.long()));
    },
  };
}

/** What the values of a column look like: whole numbers, fractions, booleans or other text. */
export class DataType<Column extends string = string> extends ScanShareableAnalyzer<
  DataTypeHistogram,
  HistogramMetric,
  Column
> {
  readonly column: Column;
  readonly columns: readonly Column[];
  override readonly where?: string;
  override readonly stateCodec = DataTypeHistogram.codec;

  constructor(column: Column, options: WhereOptions = {}) {
    super();
    this.column = column;
    this.columns = [column];
    this.where = options.where;
  }

  override preconditions(): Precondition[] {
    return [hasColumn(this.column), isNotNested(this.column)];
  }

  scan(data: Dataset<any>): Scan<DataTypeHistogram> {
    const column = columnOf(data, this.column);
    const filter = new RowFilter(data, this.where);
    const common = kindOfType(column.type);
    const source = common === undefined ? castTo(column, STRING, data.timeZone) : column;
    const counts: number[] = [...NONE];
    let hasRows = filter.condition === undefined;
    return {
      update: (scope) => {
        const { values, nulls } = scope.evaluate(source);
        const selected = filter.selected(scope);
        for (let i = 0; i < scope.length; i++) {
          if (selected !== undefined && selected[i] === 0) {
            continue;
          }
          const isMissing = nulls !== null && nulls[i] === 1;
          counts[isMissing ? 0 : (common ?? kindOfText(values[i] as string))] += 1;
          hasRows = true;
        }
      },
      result: () => (hasRows ? new DataTypeHistogram(counts) : undefined),
    };
  }

  computeMetricFrom(state: DataTypeHistogram | undefined): HistogramMetric {
    return state === undefined
      ? this.toFailureMetric(emptyState(this))
      : histogramMetric(this.column, succeeded(state.toDistribution()));
  }

  toFailureMetric(error: unknown): HistogramMetric {
    return histogramMetric(this.column, failed(error));
  }

  toString(): string {
    return caseClass('DataType', this.column, option(this.where));
  }
}
