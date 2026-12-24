import type { Dataset } from '../data/dataset.ts';
import type { DoubleMetric } from '../metrics/metric.ts';
import type { RowValue } from '../metrics/row-level.ts';
import type { Expression, Scope } from '../sql/expression.ts';
import {
  NumericColumnAnalyzer,
  type Scan,
  type ScanPool,
  SharedScan,
  type WhereOptions,
} from './analyzer.ts';
import {
  type AnalyzerOptions,
  type FilteredRowOutcome,
  type NullBehavior,
  optionsText,
} from './options.ts';
import { hasColumn, isString, type Precondition, quoted } from './preconditions.ts';
import { caseClass, option } from './scala-text.ts';
import { doublesOf, NumberSource, RowFilter } from './scan.ts';
import { type DoubleValuedState, MaxState, MinState, RangeState } from './state.ts';

/** The smallest and largest number of a column in the order of Spark, where NaN is the largest. */
class ExtremesScan extends SharedScan {
  readonly #source: NumberSource;
  #hasValue = false;
  #min = NaN;
  #max = -Infinity;

  constructor(source: NumberSource) {
    super();
    this.#source = source;
  }

  static share(pool: ScanPool, value: Expression, filter: RowFilter): ExtremesScan {
    const source = new NumberSource(value, filter);
    return pool.share(`extremes ${source.key}`, () => new ExtremesScan(source));
  }

  protected collect(scope: Scope): void {
    const values = this.#source.read(scope);
    if (values.length === 0) {
      return;
    }
    let min = this.#min;
    let max = this.#max;
    if (!this.#hasValue) {
      this.#hasValue = true;
      min = max = values[0];
    }
    for (let i = 0; i < values.length; i++) {
      const value = values[i];
      if (value < min || min !== min) {
        min = value;
      }
      if (value > max || value !== value) {
        max = value;
      }
    }
    this.#min = min;
    this.#max = max;
  }

  result(): { min: number; max: number } | undefined {
    return this.#hasValue ? { min: this.#min, max: this.#max } : undefined;
  }
}

/** The difference between the largest and the smallest number of a column. */
export class Range<Column extends string = string> extends NumericColumnAnalyzer<
  RangeState,
  Column
> {
  override readonly stateCodec = RangeState.codec;

  constructor(column: Column, options?: WhereOptions) {
    super('Range', column, options);
  }

  scan(data: Dataset<any>, pool: ScanPool): Scan<RangeState> {
    const filter = new RowFilter(data, this.where);
    const extremes = ExtremesScan.share(pool, doublesOf(data, this.column), filter);
    return {
      update: (scope) => extremes.update(scope),
      result: () => {
        const found = extremes.result();
        return found === undefined ? undefined : new RangeState(found.min, found.max);
      },
    };
  }
}

/** Shared by the analyzers that look for the smallest or largest of a number per row. */
abstract class ExtremeAnalyzer<
  S extends DoubleValuedState<S>,
  Column extends string,
> extends NumericColumnAnalyzer<S, Column> {
  readonly nullBehavior?: NullBehavior;
  readonly filteredRow?: FilteredRowOutcome;

  constructor(name: string, column: Column, options: WhereOptions & AnalyzerOptions = {}) {
    super(name, column, options);
    this.nullBehavior = options.nullBehavior;
    this.filteredRow = options.filteredRow;
  }

  protected abstract value(data: Dataset<any>): Expression;

  protected abstract createState(min: number, max: number): S;

  scan(data: Dataset<any>, pool: ScanPool): Scan<S> {
    const extremes = ExtremesScan.share(pool, this.value(data), new RowFilter(data, this.where));
    return {
      update: (scope) => extremes.update(scope),
      result: () => {
        const found = extremes.result();
        return found === undefined ? undefined : this.createState(found.min, found.max);
      },
    };
  }

  protected override rowLevelColumn(): RowValue {
    return {
      kind: 'value',
      resolve: (data) => this.value(data),
      resolveFilter: (data) => new RowFilter(data, this.where).condition,
      whenNull: this.nullBehavior === 'fail' ? false : null,
      whenFiltered: this.filteredRow === 'null' ? null : true,
    };
  }

  override toString(): string {
    return caseClass(this.name, this.column, option(this.where), optionsText(this));
  }
}

abstract class NumberExtremeAnalyzer<
  S extends DoubleValuedState<S>,
  Column extends string,
> extends ExtremeAnalyzer<S, Column> {
  protected value(data: Dataset<any>): Expression {
    return doublesOf(data, this.column, true);
  }

  override computeMetricFrom(state: S | undefined): DoubleMetric {
    return state === undefined && this.where !== undefined
      ? this.emptyMetric(this.rowLevelColumn())
      : super.computeMetricFrom(state);
  }
}

/** The smallest number of a column. */
export class Minimum<Column extends string = string> extends NumberExtremeAnalyzer<
  MinState,
  Column
> {
  override readonly stateCodec = MinState.codec;

  constructor(column: Column, options?: WhereOptions & AnalyzerOptions) {
    super('Minimum', column, options);
  }

  protected createState(min: number): MinState {
    return new MinState(min);
  }
}

/** The largest number of a column. */
export class Maximum<Column extends string = string> extends NumberExtremeAnalyzer<
  MaxState,
  Column
> {
  override readonly stateCodec = MaxState.codec;

  constructor(column: Column, options?: WhereOptions & AnalyzerOptions) {
    super('Maximum', column, options);
  }

  protected createState(_: number, max: number): MaxState {
    return new MaxState(max);
  }
}

abstract class LengthAnalyzer<
  S extends DoubleValuedState<S>,
  Column extends string,
> extends ExtremeAnalyzer<S, Column> {
  /** The length that makes every reasonable check fail. */
  protected abstract readonly worstLength: number;

  override preconditions(): Precondition[] {
    return [hasColumn(this.column), isString(this.column)];
  }

  protected value(data: Dataset<any>): Expression {
    const length = `cast(length(${quoted(this.column)}) as double)`;
    switch (this.nullBehavior) {
      case 'fail':
        return data.resolve(`coalesce(${length}, ${this.worstLength}D)`);
      case 'empty-string':
        return data.resolve(`coalesce(${length}, 0D)`);
      default:
        return data.resolve(length);
    }
  }
}

/** The length of the shortest text in a column. */
export class MinLength<Column extends string = string> extends LengthAnalyzer<MinState, Column> {
  override readonly stateCodec = MinState.codec;
  protected readonly worstLength = -Number.MAX_VALUE;

  constructor(column: Column, options?: WhereOptions & AnalyzerOptions) {
    super('MinLength', column, options);
  }

  protected createState(min: number): MinState {
    return new MinState(min);
  }
}

/** The length of the longest text in a column. */
export class MaxLength<Column extends string = string> extends LengthAnalyzer<MaxState, Column> {
  override readonly stateCodec = MaxState.codec;
  protected readonly worstLength = Number.MAX_VALUE;

  constructor(column: Column, options?: WhereOptions & AnalyzerOptions) {
    super('MaxLength', column, options);
  }

  protected createState(_: number, max: number): MaxState {
    return new MaxState(max);
  }
}
