import type { Dataset } from '../data/dataset.ts';
import {
  type DoubleMetric,
  doubleMetric,
  failed,
  type KeyedDoubleMetric,
  keyedDoubleMetric,
  type Outcome,
  succeeded,
} from '../metrics/metric.ts';
import type { Scope } from '../sql/expression.ts';
import { PercentileDigest, PercentileDigestBuilder } from '../stats/percentile-digest.ts';
import { percentile } from '../stats/percentile.ts';
import {
  emptyState,
  NumericColumnAnalyzer,
  type Scan,
  type ScanPool,
  ScanShareableAnalyzer,
  SharedScan,
  type WhereOptions,
} from './analyzer.ts';
import { hasColumn, isNumeric, parameter, type Precondition } from './preconditions.ts';
import { caseClass, double, list, option } from './scala-text.ts';
import { NumberList, NumberSource } from './scan.ts';
import {
  ApproxQuantileState,
  ExactQuantileState,
  InterquartileRangeState,
  type StateCodec,
} from './state.ts';

/** Options of the approximate quantiles. */
export interface ApproxQuantileOptions {
  /** How far the rank of the result may be off, as a share of all rows. Default: 0.01. */
  readonly relativeError?: number;
}

const DEFAULT_RELATIVE_ERROR = 0.01;

function isShare(value: number): boolean {
  return value >= 0 && value <= 1;
}

function quantileCheck(quantile: number): Precondition {
  return parameter(
    isShare(quantile),
    'Quantile parameter must be in the closed interval [0, 1]. ' +
      `Currently, the value is: ${double(quantile)}!`,
  );
}

function relativeErrorCheck(relativeError: number): Precondition {
  return parameter(
    isShare(relativeError),
    'Relative error parameter must be in the closed interval [0, 1]. ' +
      `Currently, the value is: ${double(relativeError)}!`,
  );
}

const digestCodec: StateCodec<ApproxQuantileState> = {
  write: (state, out) => out.block(state.digest.toBytes()),
  read: (input) => new ApproxQuantileState(PercentileDigest.fromBytes(input.block())),
};

/** Collects the digest of a column, which serves all quantiles at once. */
class DigestScan extends SharedScan implements Scan<ApproxQuantileState> {
  readonly #source: NumberSource;
  readonly #builder: PercentileDigestBuilder;
  #state: ApproxQuantileState | undefined;

  constructor(source: NumberSource, relativeError: number) {
    super();
    this.#source = source;
    // Deequ passes the accuracy on as 1 / error, which does not always survive the way back.
    this.#builder = new PercentileDigestBuilder(1 / (1 / relativeError));
  }

  static share(pool: ScanPool, source: NumberSource, relativeError: number): DigestScan {
    return pool.share(
      `digest ${relativeError} ${source.key}`,
      () => new DigestScan(source, relativeError),
    );
  }

  protected collect(scope: Scope): void {
    const values = this.#source.read(scope);
    for (let i = 0; i < values.length; i++) {
      this.#builder.add(values[i]);
    }
  }

  result(): ApproxQuantileState {
    this.#state ??= new ApproxQuantileState(this.#builder.build());
    return this.#state;
  }
}

/** An approximate quantile of a column, such as the median for 0.5. */
export class ApproxQuantile<Column extends string = string> extends ScanShareableAnalyzer<
  ApproxQuantileState,
  DoubleMetric,
  Column
> {
  readonly column: Column;
  readonly columns: readonly Column[];
  readonly quantile: number;
  readonly relativeError: number;
  override readonly where?: string;
  override readonly stateCodec = digestCodec;

  constructor(
    column: Column,
    quantile: number,
    options: ApproxQuantileOptions & WhereOptions = {},
  ) {
    super();
    this.column = column;
    this.columns = [column];
    this.quantile = quantile;
    this.relativeError = options.relativeError ?? DEFAULT_RELATIVE_ERROR;
    this.where = options.where;
  }

  override preconditions(): Precondition[] {
    return [
      quantileCheck(this.quantile),
      relativeErrorCheck(this.relativeError),
      hasColumn(this.column),
      isNumeric(this.column),
    ];
  }

  scan(data: Dataset<any>, pool: ScanPool): Scan<ApproxQuantileState> {
    const source = NumberSource.of(data, this.column, this.where);
    const digest = DigestScan.share(pool, source, this.relativeError);
    return {
      update: (scope) => digest.update(scope),
      result: () => (digest.result().digest.count === 0 ? undefined : digest.result()),
    };
  }

  #metric(outcome: Outcome<number>): DoubleMetric {
    return doubleMetric(
      'Column',
      `ApproxQuantile-${double(this.quantile)}`,
      this.column,
      outcome,
    );
  }

  computeMetricFrom(state: ApproxQuantileState | undefined): DoubleMetric {
    return this.#metric(
      state === undefined
        ? failed(emptyState(this))
        : succeeded(state.digest.percentiles([this.quantile])[0]),
    );
  }

  toFailureMetric(error: unknown): DoubleMetric {
    return this.#metric(failed(error));
  }

  toString(): string {
    return caseClass(
      'ApproxQuantile',
      this.column,
      double(this.quantile),
      double(this.relativeError),
      option(this.where),
    );
  }
}

/** Several approximate quantiles of a column at once. */
export class ApproxQuantiles<Column extends string = string> extends ScanShareableAnalyzer<
  ApproxQuantileState,
  KeyedDoubleMetric,
  Column
> {
  readonly column: Column;
  readonly columns: readonly Column[];
  readonly quantiles: readonly number[];
  readonly relativeError: number;
  override readonly stateCodec = digestCodec;

  constructor(column: Column, quantiles: readonly number[], options: ApproxQuantileOptions = {}) {
    super();
    this.column = column;
    this.columns = [column];
    this.quantiles = quantiles;
    this.relativeError = options.relativeError ?? DEFAULT_RELATIVE_ERROR;
  }

  override preconditions(): Precondition[] {
    return [
      ...this.quantiles.map(quantileCheck),
      relativeErrorCheck(this.relativeError),
      hasColumn(this.column),
      isNumeric(this.column),
    ];
  }

  scan(data: Dataset<any>, pool: ScanPool): Scan<ApproxQuantileState> {
    const source = NumberSource.of(data, this.column, undefined);
    return DigestScan.share(pool, source, this.relativeError);
  }

  computeMetricFrom(state: ApproxQuantileState | undefined): KeyedDoubleMetric {
    if (state === undefined) {
      return this.toFailureMetric(emptyState(this));
    }
    const values = state.digest.count === 0 ? [] : state.digest.percentiles(this.quantiles);
    const byQuantile = new Map(values.map((value, i) => [double(this.quantiles[i]), value]));
    return keyedDoubleMetric('Column', 'ApproxQuantiles', this.column, succeeded(byQuantile));
  }

  toFailureMetric(error: unknown): KeyedDoubleMetric {
    return keyedDoubleMetric('Column', 'ApproxQuantiles', this.column, failed(error));
  }

  toString(): string {
    return caseClass(
      'ApproxQuantiles',
      this.column,
      list(this.quantiles.map(double)),
      double(this.relativeError),
    );
  }
}

/** Keeps all numbers of a column to compute exact quantiles. */
class SortedScan extends SharedScan {
  readonly #source: NumberSource;
  readonly #numbers = new NumberList();
  #sorted: Float64Array | undefined;

  constructor(source: NumberSource) {
    super();
    this.#source = source;
  }

  static share(
    data: Dataset<any>,
    pool: ScanPool,
    column: string,
    where: string | undefined,
  ): SortedScan {
    const source = NumberSource.of(data, column, where);
    return pool.share(`sorted ${source.key}`, () => new SortedScan(source));
  }

  protected collect(scope: Scope): void {
    this.#numbers.add(this.#source.read(scope));
  }

  /** The quantile, interpolated between the two closest numbers; undefined without any. */
  quantile(fraction: number): number | undefined {
    this.#sorted ??= this.#numbers.sorted();
    return this.#sorted.length === 0 ? undefined : percentile(this.#sorted, fraction);
  }
}

/** An exact quantile of a column. All its numbers are kept in memory. */
export class ExactQuantile<Column extends string = string> extends NumericColumnAnalyzer<
  ExactQuantileState,
  Column
> {
  readonly quantile: number;
  override readonly stateCodec: StateCodec<ExactQuantileState>;

  constructor(column: Column, quantile: number, options?: WhereOptions) {
    super('ExactQuantile', column, options);
    this.quantile = quantile;
    this.stateCodec = {
      write: (state, out) => out.double(state.exactQuantile),
      read: (input) => new ExactQuantileState(input.double(), quantile),
    };
  }

  override preconditions(): Precondition[] {
    return [quantileCheck(this.quantile), ...super.preconditions()];
  }

  scan(data: Dataset<any>, pool: ScanPool): Scan<ExactQuantileState> {
    const numbers = SortedScan.share(data, pool, this.column, this.where);
    return {
      update: (scope) => numbers.update(scope),
      result: () => {
        const value = numbers.quantile(this.quantile);
        return value === undefined ? undefined : new ExactQuantileState(value, this.quantile);
      },
    };
  }

  override toString(): string {
    return caseClass('ExactQuantile', this.column, double(this.quantile), option(this.where));
  }
}

/** The distance between the first and the third quartile of a column. */
export class InterquartileRange<Column extends string = string> extends NumericColumnAnalyzer<
  InterquartileRangeState,
  Column
> {
  override readonly stateCodec = InterquartileRangeState.codec;

  constructor(column: Column, options?: WhereOptions) {
    super('InterquartileRange', column, options);
  }

  scan(data: Dataset<any>, pool: ScanPool): Scan<InterquartileRangeState> {
    const numbers = SortedScan.share(data, pool, this.column, this.where);
    return {
      update: (scope) => numbers.update(scope),
      result: () => {
        const q1 = numbers.quantile(0.25);
        const q3 = numbers.quantile(0.75);
        return q1 === undefined || q3 === undefined
          ? undefined
          : new InterquartileRangeState(q1, q3);
      },
    };
  }
}
