import type { Dataset } from '../data/dataset.ts';
import { Grouper } from '../data/grouping.ts';
import { fromCell } from '../data/values.ts';
import {
  Distribution,
  type HistogramMetric,
  histogramMetric,
} from '../metrics/distribution.ts';
import { attempt, failed } from '../metrics/metric.ts';
import { castVector } from '../sql/cast.ts';
import { compareCells } from '../sql/compare.ts';
import type { TimeZone } from '../sql/datetime.ts';
import { castTo, type Expression, type Scope } from '../sql/expression.ts';
import { isAtomic, isFloating, LONG, STRING } from '../types/data-type.ts';
import { cellAt, type NumberVector, StringVector, toDoubles, type Vector } from '../vector/vector.ts';
import { emptyState, type Scan, ScanShareableAnalyzer, type WhereOptions } from './analyzer.ts';
import { FrequenciesAndNumRows, GroupTotals } from './frequencies.ts';
import { hasColumn, isCount, isNumeric, parameter, type Precondition } from './preconditions.ts';
import { caseClass, identity, option } from './scala-text.ts';
import { columnOf, nameOf, RowFilter } from './scan.ts';

/** What stands for NULL in a histogram. */
export const NULL_VALUE = 'NullValue';

export const MAXIMUM_DETAIL_BINS = 1000;

/**
 * What is added up for each value: the rows, or the numbers of another column. Sums beyond 2^53
 * are rounded.
 */
export type HistogramAggregate<Column extends string = string> =
  | 'count'
  | { readonly sum: Column };

/** Options that both kinds of histograms take. */
export interface HistogramBaseOptions<Column extends string = string> extends WhereOptions {
  /** Whether ratios are shares of all rows; otherwise they repeat the counts. Default: true. */
  readonly computeFrequenciesAsRatio?: boolean;
  /** What is added up for each value. Default: `'count'`. */
  readonly aggregate?: HistogramAggregate<Column>;
}

/** Options of {@link Histogram}. */
export interface HistogramOptions<Column extends string = string>
  extends HistogramBaseOptions<Column> {
  /** Maps every value to the bin it belongs to. */
  readonly binningFunction?: (value: any) => unknown;
  /** How many values to give details for, the most frequent first. Default: 1000. */
  readonly maxDetailBins?: number;
}

/** What a histogram adds up for each row. */
export class HistogramAmounts {
  readonly #column: Expression | undefined;

  constructor(data: Dataset<any>, aggregate: HistogramAggregate) {
    this.#column =
      aggregate === 'count'
        ? undefined
        : castTo(columnOf(data, aggregate.sum), LONG, data.timeZone);
  }

  /** The amounts of all rows with 0 for NULL; undefined when every row counts as 1. */
  read(scope: Scope): Float64Array | undefined {
    if (this.#column === undefined) {
      return undefined;
    }
    const vector = scope.evaluate(this.#column);
    const amounts = toDoubles(vector);
    return vector.nulls === null
      ? amounts
      : amounts.map((amount, i) => (vector.nulls![i] === 1 ? 0 : amount));
  }
}

export function aggregateText(aggregate: HistogramAggregate): string {
  return aggregate === 'count' ? 'Count' : caseClass('Sum', aggregate.sum);
}

export function aggregateColumns<Column extends string>(
  aggregate: HistogramAggregate<Column>,
): Column[] {
  return aggregate === 'count' ? [] : [aggregate.sum];
}

/** The distribution of the values of a column. */
export class Histogram<Column extends string = string> extends ScanShareableAnalyzer<
  FrequenciesAndNumRows,
  HistogramMetric,
  Column
> {
  readonly column: Column;
  readonly columns: readonly Column[];
  override readonly where?: string;
  readonly binningFunction?: (value: any) => unknown;
  readonly maxDetailBins: number;
  readonly computeFrequenciesAsRatio: boolean;
  readonly aggregate: HistogramAggregate<Column>;

  constructor(column: Column, options: HistogramOptions<Column> = {}) {
    super();
    this.column = column;
    this.where = options.where;
    this.binningFunction = options.binningFunction;
    this.maxDetailBins = options.maxDetailBins ?? MAXIMUM_DETAIL_BINS;
    this.computeFrequenciesAsRatio = options.computeFrequenciesAsRatio ?? true;
    this.aggregate = options.aggregate ?? 'count';
    this.columns = [column, ...aggregateColumns(this.aggregate)];
  }

  override preconditions(): Precondition[] {
    return [
      parameter(this.maxDetailBins >= 1, 'maxDetailBins must be at least 1'),
      parameter(
        this.maxDetailBins <= MAXIMUM_DETAIL_BINS,
        `Cannot return histogram values for more than ${MAXIMUM_DETAIL_BINS} values`,
      ),
      isCount('maxDetailBins', this.maxDetailBins),
      hasColumn(this.column),
      ...aggregateColumns(this.aggregate).map(isNumeric),
    ];
  }

  scan(data: Dataset<any>): Scan<FrequenciesAndNumRows> {
    const column = columnOf(data, this.column);
    const filter = new RowFilter(data, this.where);
    const amounts = new HistogramAmounts(data, this.aggregate);
    const values = new ValueTotals(column, data.timeZone);
    let numRows = 0;
    return {
      update: (scope) => {
        const added = amounts.read(scope);
        const selected = filter.selected(scope);
        numRows += totalOf(added, selected, scope.length);
        values.add(scope, selected, added);
      },
      result: () => {
        const totals = values.byText(this.binningFunction);
        return new FrequenciesAndNumRows(
          [{ name: nameOf(data, this.column), type: STRING, nullable: true }],
          [new StringVector(STRING, [...totals.keys()])],
          Float64Array.from(totals.values()),
          this.computeFrequenciesAsRatio ? numRows : 1,
        );
      },
    };
  }

  computeMetricFrom(state: FrequenciesAndNumRows | undefined): HistogramMetric {
    return state === undefined
      ? this.toFailureMetric(emptyState(this))
      : histogramMetric(
          this.column,
          attempt(() => distributionOf(state, this.column, this.#wholeOf(state), this.maxDetailBins)),
        );
  }

  /** What ratios are a share of. Merged states add up the 1 that stands for "as they are". */
  #wholeOf({ numRows }: FrequenciesAndNumRows): number {
    return this.computeFrequenciesAsRatio ? numRows : 1;
  }

  toFailureMetric(error: unknown): HistogramMetric {
    return histogramMetric(this.column, failed(error));
  }

  toString(): string {
    return caseClass(
      'Histogram',
      this.column,
      option(this.binningFunction === undefined ? undefined : '<function1>'),
      String(this.maxDetailBins),
      option(this.where),
      String(this.computeFrequenciesAsRatio),
      aggregateText(this.aggregate),
    );
  }

  override get key(): string {
    const { binningFunction } = this;
    return `${this}${binningFunction === undefined ? '' : identity(binningFunction)}`;
  }
}

/** The sum of the amounts of the selected rows. */
function totalOf(
  amounts: Float64Array | undefined,
  selected: Uint8Array | undefined,
  length: number,
): number {
  if (amounts === undefined && selected === undefined) {
    return length;
  }
  let total = 0;
  for (let i = 0; i < length; i++) {
    total += selected === undefined || selected[i] === 1 ? (amounts?.[i] ?? 1) : 0;
  }
  return total;
}

/** The most frequent values of a column of frequencies, with details for a number of them. */
export function distributionOf(
  state: FrequenciesAndNumRows,
  column: string,
  whole = state.numRows,
  maxDetailBins = Infinity,
): Distribution {
  const { counts, size } = state;
  const texts = state.key(column).values as readonly string[];
  const order = Array.from(texts, (_, i) => i).sort(
    (a, b) => counts[b] - counts[a] || compareCells(texts[a], texts[b], STRING),
  );
  const details = order.slice(0, maxDetailBins);
  const tail = order.slice(details.length).reduce((sum, i) => sum + counts[i], 0);
  return new Distribution(
    new Map(details.map((i) => [texts[i], { absolute: counts[i], ratio: counts[i] / whole }])),
    size,
    tail,
  );
}

/** Adds up amounts for the values of a column, as they read when written as text. */
class ValueTotals {
  readonly #column: Expression;
  readonly #zone: TimeZone;
  readonly #source: Expression;
  readonly #grouper: Grouper;
  readonly #totals = new GroupTotals();
  /** What belongs to -0.0, which groups with 0.0 but reads differently. */
  #negativeZero: number | undefined;

  constructor(column: Expression, zone: TimeZone) {
    this.#column = column;
    this.#zone = zone;
    // Grouping by the values themselves saves writing out every one of them.
    this.#source = isAtomic(column.type) ? column : castTo(column, STRING, zone);
    this.#grouper = new Grouper([this.#source.type]);
  }

  add(scope: Scope, selected: Uint8Array | undefined, amounts: Float64Array | undefined): void {
    const vector = scope.evaluate(this.#source);
    const rest = isFloating(vector.type)
      ? this.#takeNegativeZeros(vector as NumberVector, selected, amounts)
      : selected;
    const groups = this.#grouper.add([vector], scope.length, rest);
    this.#totals.add(groups, this.#grouper.size, amounts);
  }

  #takeNegativeZeros(
    { values, nulls, length }: NumberVector,
    selected: Uint8Array | undefined,
    amounts: Float64Array | undefined,
  ): Uint8Array | undefined {
    let rest = selected;
    for (let i = 0; i < length; i++) {
      if (
        Object.is(values[i], -0) &&
        (nulls === null || nulls[i] === 0) &&
        (selected === undefined || selected[i] === 1)
      ) {
        if (rest === selected) {
          rest = selected?.slice() ?? new Uint8Array(length).fill(1);
        }
        rest![i] = 0;
        this.#negativeZero = (this.#negativeZero ?? 0) + (amounts === undefined ? 1 : amounts[i]);
      }
    }
    return rest;
  }

  /** The totals of the distinct texts, after an optional function was applied to the values. */
  byText(binning: ((value: any) => unknown) | undefined): Map<string, number> {
    const result = new Map<string, number>();
    const add = (text: string, amount: number) => {
      result.set(text, (result.get(text) ?? 0) + amount);
    };
    const [keys] = this.#grouper.keys();
    const totals = this.#totals.take(this.#grouper.size);
    const texts = binning === undefined ? this.#write(keys) : this.#bin(keys, binning);
    texts.forEach((text, i) => add(text ?? NULL_VALUE, totals[i]));
    if (this.#negativeZero !== undefined) {
      add(binning === undefined ? '-0.0' : (binText(binning(-0)) ?? NULL_VALUE), this.#negativeZero);
    }
    return result;
  }

  #write(keys: Vector): (string | null)[] {
    const vector = castVector(keys, STRING, this.#zone);
    return Array.from({ length: vector.length }, (_, i) => cellAt(vector, i) as string | null);
  }

  #bin(keys: Vector, binning: (value: any) => unknown): (string | null)[] {
    return Array.from({ length: keys.length }, (_, i) =>
      binText(binning(fromCell(cellAt(keys, i), this.#column.type))),
    );
  }
}

function binText(bin: unknown): string | null {
  return bin === null || bin === undefined ? null : String(bin);
}
