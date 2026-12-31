import type { Dataset } from '../data/dataset.ts';
import { DeequError, require } from '../errors.ts';
import {
  type BinData,
  DistributionBinned,
  type HistogramBinnedMetric,
  histogramBinnedMetric,
} from '../metrics/distribution.ts';
import { failed, succeeded } from '../metrics/metric.ts';
import { castTo, type Expression, Scope } from '../sql/expression.ts';
import { DOUBLE } from '../types/data-type.ts';
import type { NumberVector } from '../vector/vector.ts';
import { Analyzer, emptyState } from './analyzer.ts';
import {
  aggregateColumns,
  aggregateText,
  type HistogramAggregate,
  HistogramAmounts,
  type HistogramBaseOptions,
  MAXIMUM_DETAIL_BINS,
} from './histogram.ts';
import { hasColumn, isCount, isNumeric, parameter, type Precondition } from './preconditions.ts';
import { caseClass, double, option } from './scala-text.ts';
import { columnOf, NumberSource, RowFilter } from './scan.ts';
import type { State } from './state.ts';

/** Options of {@link HistogramBinned}, with either `binCount` or `customEdges`. */
export interface HistogramBinnedOptions<Column extends string = string>
  extends HistogramBaseOptions<Column> {
  /** The number of bins of equal width between the smallest and the largest number. */
  readonly binCount?: number;
  /** The bounds of the bins, in place of `binCount`. */
  readonly customEdges?: readonly number[];
  /** Adds one bin below the others and one above them. Default: false. */
  readonly includeOverflowBins?: boolean;
}

/** How many numbers fall into each bin. */
export class BinnedFrequencies implements State<BinnedFrequencies> {
  /** The bounds of the bins, one more than there are bins; empty for data without a number. */
  readonly edges: readonly number[];
  readonly counts: Float64Array;
  readonly nullCount: number;
  readonly numRows: number;

  constructor(
    edges: readonly number[],
    counts: Float64Array,
    nullCount: number,
    numRows: number,
  ) {
    this.edges = edges;
    this.counts = counts;
    this.nullCount = nullCount;
    this.numRows = numRows;
  }

  sum(): BinnedFrequencies {
    throw new DeequError(
      'UNSUPPORTED',
      'BinnedFrequencies states cannot be merged. Use calculate() on the full dataset.',
    );
  }
}

/** The distribution of the numbers of a column over intervals. */
export class HistogramBinned<Column extends string = string> extends Analyzer<
  BinnedFrequencies,
  HistogramBinnedMetric,
  Column
> {
  readonly column: Column;
  readonly columns: readonly Column[];
  override readonly where?: string;
  readonly binCount?: number;
  readonly customEdges?: readonly number[];
  readonly includeOverflowBins: boolean;
  readonly computeFrequenciesAsRatio: boolean;
  readonly aggregate: HistogramAggregate<Column>;

  constructor(column: Column, options: HistogramBinnedOptions<Column> = {}) {
    super();
    require(
      (options.binCount === undefined) !== (options.customEdges === undefined),
      'Must specify either binCount (equal-width) or customEdges (custom)',
    );
    require(
      options.customEdges === undefined || options.customEdges.length >= 2,
      'Custom edges must have at least 2 values',
    );
    this.column = column;
    this.where = options.where;
    this.binCount = options.binCount;
    this.customEdges = options.customEdges;
    this.includeOverflowBins = options.includeOverflowBins ?? false;
    this.computeFrequenciesAsRatio = options.computeFrequenciesAsRatio ?? true;
    this.aggregate = options.aggregate ?? 'count';
    this.columns = [column, ...aggregateColumns(this.aggregate)];
  }

  override preconditions(): Precondition[] {
    const { binCount = 0 } = this;
    const bins = this.customEdges === undefined ? binCount : this.#customEdges().length - 1;
    return [
      parameter(
        this.binCount === undefined || !this.includeOverflowBins || this.binCount >= 3,
        'binCount must be at least 3 when includeOverflowBins is true (2 overflow + 1 interior)',
      ),
      parameter(
        bins <= MAXIMUM_DETAIL_BINS,
        `Cannot return histogram values for more than ${MAXIMUM_DETAIL_BINS} bins`,
      ),
      isCount('binCount', this.binCount ?? 1),
      parameter(
        !this.customEdges?.some(Number.isNaN),
        'Custom edges must be numbers. Currently, one of them is NaN!',
      ),
      hasColumn(this.column),
      ...aggregateColumns(this.aggregate).map(isNumeric),
    ];
  }

  #customEdges(): number[] {
    return this.#withOverflow([...this.customEdges!].sort((a, b) => a - b));
  }

  #withOverflow(edges: number[]): number[] {
    if (!this.includeOverflowBins) {
      return edges;
    }
    return [
      ...(edges[0] === -Infinity ? [] : [-Infinity]),
      ...edges,
      ...(edges[edges.length - 1] === Infinity ? [] : [Infinity]),
    ];
  }

  async computeStateFrom(input: Dataset<any>): Promise<BinnedFrequencies> {
    const data = input.readingUsedColumns();
    const value = castTo(columnOf(data, this.column), DOUBLE, data.timeZone);
    const filter = new RowFilter(data, this.where);
    const range = this.customEdges === undefined ? await rangeOf(data, value, filter) : undefined;
    const edges = this.customEdges === undefined ? this.#equalEdges(range) : this.#customEdges();
    const isPlain =
      this.customEdges === undefined && !this.includeOverflowBins && range?.min !== range?.max;
    const binOf = isPlain
      ? equalWidthBins(edges)
      : (number: number) => findBin(edges, number, this.includeOverflowBins);

    const amounts = new HistogramAmounts(data, this.aggregate);
    const counts = new Float64Array(Math.max(edges.length - 1, 0));
    let nullCount = 0;
    let numRows = 0;
    for await (const batch of data.batches()) {
      const scope = new Scope(batch);
      const added = amounts.read(scope);
      const selected = filter.selected(scope);
      const { values, nulls } = scope.evaluate(value) as NumberVector;
      for (let i = 0; i < scope.length; i++) {
        if (selected !== undefined && selected[i] === 0) {
          continue;
        }
        const amount = added === undefined ? 1 : added[i];
        numRows += amount;
        if ((nulls !== null && nulls[i] === 1) || edges.length === 0) {
          nullCount += amount;
          continue;
        }
        const bin = binOf(values[i]);
        if (bin >= 0) {
          counts[bin] += amount;
        }
      }
    }
    return new BinnedFrequencies(
      edges,
      counts,
      nullCount,
      this.computeFrequenciesAsRatio ? numRows : 1,
    );
  }

  #equalEdges(range: { min: number; max: number } | undefined): number[] {
    if (range === undefined) {
      return [];
    }
    const { min, max } = range;
    if (min === max) {
      return this.#withOverflow([min, max]);
    }
    const count = this.binCount! - (this.includeOverflowBins ? 2 : 0);
    const width = (max - min) / count;
    const finite = Number.isFinite(min) && Number.isFinite(max);
    const edges = Array.from({ length: count + 1 }, (_, i) => {
      if (!finite) return min + i * width;
      // Keep the observed endpoints exact, even when count * width overflows.
      if (i === 0) return min;
      if (i === count) return max;
      if (!Number.isFinite(width)) return min * ((count - i) / count) + max * (i / count);
      if (width < 2 ** -1022) return min + (max - min) * (i / count);
      return min + i * width;
    });
    return this.#withOverflow(edges);
  }

  computeMetricFrom(state: BinnedFrequencies | undefined): HistogramBinnedMetric {
    if (state === undefined) {
      return this.toFailureMetric(emptyState(this));
    }
    const { edges, numRows } = state;
    const bins = Array.from(
      state.counts,
      (frequency, i): BinData => ({
        binStart: edges[i],
        binEnd: edges[i + 1],
        frequency,
        ratio: frequency === 0 ? 0 : frequency / numRows,
      }),
    );
    return histogramBinnedMetric(
      this.column,
      succeeded(new DistributionBinned(bins, bins.length, state.nullCount)),
    );
  }

  toFailureMetric(error: unknown): HistogramBinnedMetric {
    return histogramBinnedMetric(this.column, failed(error));
  }

  toString(): string {
    const { binCount, customEdges } = this;
    return caseClass(
      'HistogramBinned',
      this.column,
      option(binCount === undefined ? undefined : String(binCount)),
      option(customEdges === undefined ? undefined : `[${customEdges.map(double).join(', ')}]`),
      String(this.includeOverflowBins),
      option(this.where),
      String(this.computeFrequenciesAsRatio),
      aggregateText(this.aggregate),
    );
  }
}

/** The smallest and the largest number, where NaN is larger than any other. */
async function rangeOf(
  data: Dataset<any>,
  value: Expression,
  filter: RowFilter,
): Promise<{ min: number; max: number } | undefined> {
  const source = new NumberSource(value, filter);
  let min = Infinity;
  let max = -Infinity;
  let hasNaN = false;
  let hasNumber = false;
  for await (const batch of data.batches()) {
    for (const number of source.read(new Scope(batch))) {
      if (number !== number) {
        hasNaN = true;
      } else {
        hasNumber = true;
        min = number < min ? number : min;
        max = number > max ? number : max;
      }
    }
  }
  if (hasNaN) {
    return { min: hasNumber ? min : NaN, max: NaN };
  }
  return hasNumber ? { min, max } : undefined;
}

function equalWidthBins(edges: readonly number[]): (value: number) => number {
  const last = edges.length - 2;
  const min = edges[0];
  const max = edges[edges.length - 1];
  const width = (max - min) / (edges.length - 1);
  // With extreme finite ranges, compare the stored edges instead of dividing by
  // an overflowing or subnormal width.
  const finite = Number.isFinite(min) && Number.isFinite(max);
  if (finite && (!Number.isFinite(width) || width < 2 ** -1022)) {
    return (value) => findBin(edges, value, false);
  }
  return (value) => {
    const bin = Math.min(Math.floor((value - min) / width), last);
    // Spark turns NaN into 0 where it needs a whole number.
    if (bin !== bin) {
      return 0;
    }
    // Division can round across an edge. Several edges may even round to the same value.
    if (finite && (value < edges[bin] || (bin < last && value >= edges[bin + 1]))) {
      return findBin(edges, value, false);
    }
    return bin;
  };
}

/** The bin of a number, or -1 when it lies outside of all bins. */
function findBin(edges: readonly number[], value: number, hasOverflow: boolean): number {
  let low = 0;
  let high = edges.length - 1;
  // The last bin before the overflow includes its upper bound.
  const isLastInterior = (bin: number) => hasOverflow && edges[bin + 2] === Infinity;
  while (high - low > 1) {
    const middle = low + Math.floor((high - low) / 2);
    const isLeft = isLastInterior(middle - 1)
      ? !isLess(edges[middle], value)
      : isLess(value, edges[middle]);
    if (isLeft) {
      high = middle;
    } else {
      low = middle;
    }
  }
  const includesEnd = low === edges.length - 2 || isLastInterior(low);
  const end = edges[low + 1];
  const isBeforeEnd = includesEnd ? !isLess(end, value) : isLess(value, end);
  return isBeforeEnd && !isLess(value, edges[low]) ? low : -1;
}

/** Compares as SQL does, where NaN is larger than any other number. */
function isLess(a: number, b: number): boolean {
  return a < b || (b !== b && a === a);
}
