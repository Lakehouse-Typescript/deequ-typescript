import type { Dataset } from '../data/dataset.ts';
import { type Expression, type Scope, VectorExpression } from '../sql/expression.ts';
import { CoMomentsAccumulator, type Moments, MomentsAccumulator } from '../stats/moments.ts';
import { DOUBLE } from '../types/data-type.ts';
import { NumberVector } from '../vector/vector.ts';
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
import { doublesOf, NumberSource, RowFilter } from './scan.ts';
import {
  CorrelationState,
  type DoubleValuedState,
  KurtosisState,
  SkewnessState,
  StandardDeviationState,
  VarianceState,
} from './state.ts';

class MomentsScan extends SharedScan {
  readonly #source: NumberSource;
  readonly #moments = new MomentsAccumulator();

  constructor(source: NumberSource) {
    super();
    this.#source = source;
  }

  protected collect(scope: Scope): void {
    this.#moments.addAll(this.#source.read(scope));
  }

  result(): Moments | undefined {
    const moments = this.#moments.result();
    return moments.n === 0 ? undefined : moments;
  }
}

/** Shared by the analyzers whose metric follows from the central moments of a column. */
abstract class MomentsAnalyzer<
  S extends DoubleValuedState<S>,
  Column extends string,
> extends NumericColumnAnalyzer<S, Column> {
  protected abstract createState(moments: Moments): S;

  scan(data: Dataset<any>, pool: ScanPool): Scan<S> {
    const source = NumberSource.of(data, this.column, this.where);
    const moments = pool.share(`moments ${source.key}`, () => new MomentsScan(source));
    return {
      update: (scope) => moments.update(scope),
      result: () => {
        const found = moments.result();
        return found === undefined ? undefined : this.createState(found);
      },
    };
  }
}

/** The standard deviation of all the numbers in a column. */
export class StandardDeviation<Column extends string = string> extends MomentsAnalyzer<
  StandardDeviationState,
  Column
> {
  override readonly stateCodec = StandardDeviationState.codec;

  constructor(column: Column, options?: WhereOptions) {
    super('StandardDeviation', column, options);
  }

  protected createState(moments: Moments): StandardDeviationState {
    return new StandardDeviationState(moments);
  }
}

/** The variance of all the numbers in a column. */
export class Variance<Column extends string = string> extends MomentsAnalyzer<
  VarianceState,
  Column
> {
  override readonly stateCodec = VarianceState.codec;

  constructor(column: Column, options?: WhereOptions) {
    super('Variance', column, options);
  }

  protected createState(moments: Moments): VarianceState {
    return new VarianceState(moments);
  }
}

/** How far the numbers of a column lean to one side: above 0 for a long tail of large numbers. */
export class Skewness<Column extends string = string> extends MomentsAnalyzer<
  SkewnessState,
  Column
> {
  override readonly stateCodec = SkewnessState.codec;

  constructor(column: Column, options?: WhereOptions) {
    super('Skewness', column, options);
  }

  protected createState(moments: Moments): SkewnessState {
    return new SkewnessState(moments);
  }
}

/** How heavy the tails of a column's distribution are, compared to a normal distribution at 0. */
export class Kurtosis<Column extends string = string> extends MomentsAnalyzer<
  KurtosisState,
  Column
> {
  override readonly stateCodec = KurtosisState.codec;

  constructor(column: Column, options?: WhereOptions) {
    super('Kurtosis', column, options);
  }

  protected createState(moments: Moments): KurtosisState {
    return new KurtosisState(moments);
  }
}

/** Keeps the numbers of one column only where another has a number too. */
function whereBothExist(value: Expression, other: Expression): Expression {
  return new VectorExpression('where both exist', [value, other], DOUBLE, ([a, b], length) => {
    if (b.nulls === null) {
      return a;
    }
    const nulls = new Uint8Array(length);
    for (let i = 0; i < length; i++) {
      nulls[i] = b.nulls[i] | (a.nulls === null ? 0 : a.nulls[i]);
    }
    return new NumberVector(DOUBLE, a.values as Float64Array, nulls);
  });
}

/** Pearson's correlation coefficient of two columns. */
export class Correlation<Column extends string = string> extends StandardScanShareableAnalyzer<
  CorrelationState,
  Column
> {
  readonly firstColumn: Column;
  readonly secondColumn: Column;
  readonly columns: readonly Column[];
  override readonly where?: string;
  override readonly stateCodec = CorrelationState.codec;

  constructor(firstColumn: Column, secondColumn: Column, options: WhereOptions = {}) {
    super('Correlation', `${firstColumn},${secondColumn}`, 'Multicolumn');
    this.firstColumn = firstColumn;
    this.secondColumn = secondColumn;
    this.columns = [firstColumn, secondColumn];
    this.where = options.where;
  }

  override preconditions(): Precondition[] {
    return this.columns.flatMap((column) => [hasColumn(column), isNumeric(column)]);
  }

  scan(data: Dataset<any>): Scan<CorrelationState> {
    const filter = new RowFilter(data, this.where);
    const first = doublesOf(data, this.firstColumn);
    const second = doublesOf(data, this.secondColumn);
    const xs = new NumberSource(whereBothExist(first, second), filter);
    const ys = new NumberSource(whereBothExist(second, first), filter);
    const moments = new CoMomentsAccumulator();
    return {
      update: (scope) => moments.addAll(xs.read(scope), ys.read(scope)),
      result: () => {
        const found = moments.result();
        return found.n === 0 ? undefined : new CorrelationState(found);
      },
    };
  }

  override get key(): string {
    return columnKey(this.toString(), this.columns, this.where);
  }

  toString(): string {
    return caseClass('Correlation', this.firstColumn, this.secondColumn, option(this.where));
  }
}
