import { require } from '../errors.ts';
import type { Distribution } from '../metrics/distribution.ts';
import type { BucketDistribution } from '../metrics/kll.ts';
import { chiSquareTest } from './chi-square.ts';
import { compareDoubles, KllSketch } from './kll.ts';

const DEFAULT_C_ALPHA = 1.8;

/** How to correct the largest difference between two samples for their sizes. */
export interface SampleSizeOptions {
  /**
   * Whether to subtract the difference that chance explains in samples of these sizes, which
   * gives 0 for samples that may well come from the same data. Default: true.
   */
  readonly correctForSampleSize?: boolean;
  /**
   * How likely a difference may be that is not subtracted although it is due to chance, between
   * 0 and 1. Default: about 0.003.
   */
  readonly alpha?: number;
}

/** Compares categories by the largest difference between their shares. */
export interface LInfinityOptions extends SampleSizeOptions {
  /** Takes the largest difference, which is the default. */
  readonly method?: 'l-infinity';
}

/** Compares categories with Pearson's chi-square test. Small categories are joined first. */
export interface ChiSquareOptions {
  /** Takes the test. */
  readonly method: 'chi-square';
  /**
   * What to return: how likely such differences are if nothing has changed, or the statistic of
   * the test, which grows with the differences. Default: `p-value`.
   */
  readonly result?: 'p-value' | 'statistic';
  /** The smallest expected count of a category (Yates). Default: 5. */
  readonly absThresholdYates?: number;
  /** The share of categories that may be smaller. Default: 0.2. */
  readonly percThresholdYates?: number;
  /** The smallest expected count when there are two categories (Cochran). Default: 10. */
  readonly absThresholdCochran?: number;
}

/** The method that compares categories. Default: `l-infinity`. */
export type CategoricalDistanceOptions = LInfinityOptions | ChiSquareOptions;

/** Counts by category, or the value of a `Histogram` metric. */
export type CategoryCounts = ReadonlyMap<string, number> | Distribution;

/** Tells how much two samples of a column differ, for example those of yesterday and today. */
export const Distance = {
  /**
   * The largest difference between the cumulative distributions of two samples, which are values
   * of `KLLSketch` metrics. It is between 0 and 1, and NaN if a sample is empty.
   */
  numericalDistance(
    sample1: BucketDistribution,
    sample2: BucketDistribution,
    options: SampleSizeOptions = {},
  ): number {
    const [first, second] = [ranksOf(sample1), ranksOf(sample2)];
    const [n, m] = [totalOf(first), totalOf(second)];
    let distance = 0;
    let [i, j] = [0, 0];
    // From where one of the samples ends the difference only gets smaller.
    while (i < first.length && j < second.length) {
      const order = compareDoubles(first[i][0], second[j][0]);
      i += order <= 0 ? 1 : 0;
      j += order >= 0 ? 1 : 0;
      const share1 = i === 0 ? 0 : first[i - 1][1] / n;
      const share2 = j === 0 ? 0 : second[j - 1][1] / m;
      distance = Math.max(distance, Math.abs(share1 - share2));
    }
    return corrected(distance, n, m, options);
  },

  /**
   * How much the categories of a sample differ from those of an earlier or expected one. With the
   * default method it is a number between 0 and 1, and NaN if a sample is empty.
   */
  categoricalDistance(
    sample: CategoryCounts,
    expected: CategoryCounts,
    options: CategoricalDistanceOptions = {},
  ): number {
    const [first, second] = [countsOf(sample), countsOf(expected)];
    if (options.method === 'chi-square') {
      return chiSquareDistance(first, second, options);
    }
    const [n, m] = [sum(first.values()), sum(second.values())];
    let distance = 0;
    for (const key of new Set([...first.keys(), ...second.keys()])) {
      const difference = (first.get(key) ?? 0) / n - (second.get(key) ?? 0) / m;
      distance = Math.max(distance, Math.abs(difference));
    }
    return corrected(distance, n, m, options);
  },

  /**
   * The population stability index (PSI): how far the counts of some buckets have moved from the
   * expected ones. It is 0 for equal shares, above 0.2 for a clear change, and infinite when only
   * one side has values in a bucket.
   */
  populationStabilityIndex(
    actual: readonly { readonly count: number }[],
    expected: readonly { readonly count: number }[],
  ): number {
    require(actual.length === expected.length, 'Both distributions need the same buckets!');
    const actualSum = sum(actual.map((bucket) => bucket.count));
    const expectedSum = sum(expected.map((bucket) => bucket.count));
    return sum(
      actual.map((bucket, i) => {
        const share = bucket.count / actualSum;
        const wanted = expected[i].count / expectedSum;
        return share === wanted ? 0 : (share - wanted) * Math.log(share / wanted);
      }),
    );
  },
};

/** The distinct items of a sketch in ascending order, each with the number of values up to it. */
function ranksOf({ parameters, data }: BucketDistribution): [item: number, rank: number][] {
  const [shrinkingFactor, sketchSize] = parameters;
  return [...KllSketch.of(sketchSize, shrinkingFactor, data).rankMap()];
}

function totalOf(ranks: readonly (readonly [number, number])[]): number {
  return ranks.at(-1)?.[1] ?? 0;
}

function countsOf(sample: CategoryCounts): ReadonlyMap<string, number> {
  return 'numberOfBins' in sample
    ? new Map(Array.from(sample.values, ([key, { absolute }]) => [key, absolute]))
    : sample;
}

function corrected(
  distance: number,
  n: number,
  m: number,
  { correctForSampleSize = true, alpha }: SampleSizeOptions,
): number {
  require(alpha === undefined || (alpha > 0 && alpha < 1), 'alpha must be between 0 and 1');
  if (n === 0 || m === 0) {
    return NaN;
  }
  if (!correctForSampleSize) {
    return distance;
  }
  const cAlpha = alpha === undefined ? DEFAULT_C_ALPHA : Math.sqrt(-Math.log(alpha / 2) / 2);
  return Math.max(0, distance - cAlpha * Math.sqrt((n + m) / (n * m)));
}

function chiSquareDistance(
  sample: ReadonlyMap<string, number>,
  expected: ReadonlyMap<string, number>,
  options: ChiSquareOptions,
): number {
  let sampleSum = 0;
  for (const [key, count] of sample) {
    sampleSum += expected.has(key) ? count : 0;
  }
  const expectedSum = sum(expected.values());
  const observed = new Map(sample);
  const scaled = new Map<string, number>();
  for (const [key, count] of expected) {
    scaled.set(key, (count / expectedSum) * sampleSum);
  }
  joinSmallCategories(observed, scaled, options);
  if (scaled.size < 2) {
    return NaN;
  }
  const keys = [...scaled.keys()];
  const { statistic, pValue } = chiSquareTest(
    keys.map((key) => observed.get(key) ?? 0),
    keys.map((key) => scaled.get(key) ?? 0),
  );
  return options.result === 'statistic' ? statistic : pValue;
}

/** Joins the smallest category with the next one until few enough are below the threshold. */
function joinSmallCategories(
  observed: Map<string, number>,
  expected: Map<string, number>,
  { absThresholdYates = 5, percThresholdYates = 0.2, absThresholdCochran = 10 }: ChiSquareOptions,
): void {
  while (expected.size >= 2) {
    const threshold = expected.size > 2 ? absThresholdYates : absThresholdCochran;
    const allowed = expected.size > 2 ? Math.trunc(percThresholdYates * expected.size) : 0;
    let below = 0;
    for (const count of expected.values()) {
      below += count < threshold ? 1 : 0;
    }
    if (below <= allowed) {
      return;
    }
    const [smallest, count] = minimum(expected);
    const seen = observed.get(smallest) ?? 0;
    expected.delete(smallest);
    observed.delete(smallest);
    const [next, nextCount] = minimum(expected);
    expected.set(next, nextCount + count);
    observed.set(next, seen + (observed.get(next) ?? 0));
  }
}

function minimum(counts: ReadonlyMap<string, number>): [key: string, count: number] {
  let result: [string, number] | undefined;
  for (const entry of counts) {
    if (result === undefined || entry[1] < result[1]) {
      result = entry;
    }
  }
  return result!;
}

function sum(values: Iterable<number>): number {
  let result = 0;
  for (const value of values) {
    result += value;
  }
  return result;
}
