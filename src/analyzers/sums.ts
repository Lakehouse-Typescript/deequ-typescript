import type { Dataset } from '../data/dataset.ts';
import type { Expression, Scope } from '../sql/expression.ts';
import { SumAccumulator } from '../stats/sums.ts';
import {
  NumericColumnAnalyzer,
  type Scan,
  type ScanPool,
  SharedScan,
  StandardScanShareableAnalyzer,
  type WhereOptions,
} from './analyzer.ts';
import { hasColumn, isNumeric, type Precondition } from './preconditions.ts';
import { caseClass, columnKey, option } from './scala-text.ts';
import { columnOf, doublesOf, RowFilter } from './scan.ts';
import { MeanState, NumMatches, RatioOfSumsState, SumState } from './state.ts';

/** The sum of a column and how many numbers went into it. */
class SumScan extends SharedScan {
  readonly #column: Expression;
  readonly #filter: RowFilter;
  readonly accumulator: SumAccumulator;

  constructor(column: Expression, filter: RowFilter) {
    super();
    this.#column = column;
    this.#filter = filter;
    this.accumulator = new SumAccumulator(column.type);
  }

  static share(
    data: Dataset<any>,
    pool: ScanPool,
    name: string,
    where: string | undefined,
  ): SumScan {
    const column = columnOf(data, name);
    const filter = new RowFilter(data, where);
    const key = `sum ${column.key} ${filter.condition?.key ?? ''}`;
    return pool.share(key, () => new SumScan(column, filter));
  }

  protected collect(scope: Scope): void {
    this.accumulator.add(scope.evaluate(this.#column), this.#filter.selected(scope));
  }
}

/** The sum of the numbers in a column. */
export class Sum<Column extends string = string> extends NumericColumnAnalyzer<SumState, Column> {
  override readonly stateCodec = SumState.codec;

  constructor(column: Column, options?: WhereOptions) {
    super('Sum', column, options);
  }

  scan(data: Dataset<any>, pool: ScanPool): Scan<SumState> {
    const sum = SumScan.share(data, pool, this.column, this.where);
    return {
      update: (scope) => sum.update(scope),
      result: () => {
        const total = sum.accumulator.result();
        return total === undefined ? undefined : new SumState(total);
      },
    };
  }
}

/** The average of the numbers in a column. */
export class Mean<Column extends string = string> extends NumericColumnAnalyzer<MeanState, Column> {
  override readonly stateCodec = MeanState.codec;

  constructor(column: Column, options?: WhereOptions) {
    super('Mean', column, options);
  }

  scan(data: Dataset<any>, pool: ScanPool): Scan<MeanState> {
    const sum = SumScan.share(data, pool, this.column, this.where);
    return {
      update: (scope) => sum.update(scope),
      result: () => {
        const total = sum.accumulator.result();
        return total === undefined ? undefined : new MeanState(total, sum.accumulator.count);
      },
    };
  }
}

/** The sum of one column divided by the sum of another. */
export class RatioOfSums<Column extends string = string> extends StandardScanShareableAnalyzer<
  RatioOfSumsState,
  Column
> {
  readonly numerator: Column;
  readonly denominator: Column;
  readonly columns: readonly Column[];
  override readonly where?: string;

  constructor(numerator: Column, denominator: Column, options: WhereOptions = {}) {
    super('RatioOfSums', `${numerator},${denominator}`, 'Multicolumn');
    this.numerator = numerator;
    this.denominator = denominator;
    this.columns = [numerator, denominator];
    this.where = options.where;
  }

  override preconditions(): Precondition[] {
    return this.columns.flatMap((column) => [hasColumn(column), isNumeric(column)]);
  }

  scan(data: Dataset<any>, pool: ScanPool): Scan<RatioOfSumsState> {
    const numerator = SumScan.share(data, pool, this.numerator, this.where);
    const denominator = SumScan.share(data, pool, this.denominator, this.where);
    return {
      update: (scope) => {
        numerator.update(scope);
        denominator.update(scope);
      },
      result: () => {
        const above = numerator.accumulator.result();
        const below = denominator.accumulator.result();
        return above === undefined && below === undefined
          ? undefined
          : new RatioOfSumsState(above, below);
      },
    };
  }

  override get key(): string {
    return columnKey(this.toString(), this.columns, this.where);
  }

  toString(): string {
    return caseClass('RatioOfSums', this.numerator, this.denominator, option(this.where));
  }
}

/** Counts the values that are zero. */
export class ZerosCount<Column extends string = string> extends NumericColumnAnalyzer<
  NumMatches,
  Column
> {
  override readonly stateCodec = NumMatches.codec;

  constructor(column: Column, options?: WhereOptions) {
    super('ZerosCount', column, options);
  }

  scan(data: Dataset<any>): Scan<NumMatches> {
    const filter = new RowFilter(data, this.where);
    const column = doublesOf(data, this.column);
    let zeros = 0;
    let hasRows = false;
    return {
      update: (scope) => {
        hasRows = true;
        const { values, nulls } = scope.evaluate(column);
        const selected = filter.selected(scope);
        for (let i = 0; i < scope.length; i++) {
          if (values[i] === 0 && (selected === undefined || selected[i] === 1)) {
            zeros += nulls === null || nulls[i] === 0 ? 1 : 0;
          }
        }
      },
      result: () => (hasRows ? new NumMatches(zeros) : undefined),
    };
  }
}
