import { require } from '../errors.ts';
import type { Distribution } from '../metrics/distribution.ts';
import type { BucketDistribution } from '../metrics/kll.ts';
import { chiSquareTest } from './chi-square.ts';
import { compareDoubles } from './kll.ts';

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
      const rank1 = i === 0 ? 0 : first[i - 1][1];
      const rank2 = j === 0 ? 0 : second[j - 1][1];
      // For equal totals, keep the exact rank gap and normalize only once.
      const gap = n === m ? rank1 - rank2 : rank1 / n - rank2 / m;
      distance = Math.max(distance, Math.abs(gap));
    }
    return corrected(n === m ? distance / n : distance, n, m, options);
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
    const first = 'numberOfBins' in sample ? sample.values : sample;
    const second = 'numberOfBins' in expected ? expected.values : expected;
    if (options.method === 'chi-square') {
      return chiSquareDistance(first, second, options);
    }
    if (!first.size || !second.size) return corrected(0, 0, 0, options);
    const [n, m] = [sum(first.values()), sum(second.values())];
    let matched = 0;
    let distance = 0;
    for (const [key, count] of first) {
      const a = absolute(count);
      const other = second.get(key);
      if (other !== undefined) matched++;
      const b = absolute(other ?? 0);
      const difference = n === m ? (a - b) / n : a / n - b / m;
      distance = Math.max(distance, Math.abs(difference));
    }
    if (matched < second.size) {
      for (const [key, count] of second) {
        if (!first.has(key)) distance = Math.max(distance, Math.abs(absolute(count) / m));
      }
    }
    return corrected(distance, n, m, options);
  },

  /**
   * The population stability index (PSI): how far the counts of some buckets have moved from the
   * expected ones. It is 0 for equal shares, above 0.2 for a clear change, and infinite when only
   * one side has values in a bucket. Returns NaN if either sample has no observations.
   */
  populationStabilityIndex(
    actual: readonly { readonly count: number }[],
    expected: readonly { readonly count: number }[],
  ): number {
    require(actual.length === expected.length, 'Both distributions need the same buckets!');
    let actualSum = 0;
    let expectedSum = 0;
    for (let i = 0; i < actual.length; i++) {
      actualSum += actual[i].count;
      expectedSum += expected[i].count;
    }
    if (actualSum === 0 || expectedSum === 0) return NaN;

    let index = 0;
    for (let i = 0; i < actual.length; i++) {
      const a = actual[i].count;
      const b = expected[i].count;
      if ((a === 0) !== (b === 0)) return Infinity;
      const share = a / actualSum;
      const wanted = b / expectedSum;
      // Subtract before dividing when possible to preserve single-count changes.
      const delta = actualSum === expectedSum ? (a - b) / actualSum : share - wanted;
      if (delta === 0) continue;
      const logRatio = Math.abs(delta) < wanted / 2
        ? Math.log1p(delta / wanted)
        : Math.log(share / wanted);
      index += delta * logRatio;
    }
    return index;
  },
};

/** The distinct items of a sketch in ascending order, each with the number of values up to it. */
function ranksOf({ data }: BucketDistribution): [item: number, rank: number][] {
  const ranks: [number, number][] = [];
  if (data.length === 1) {
    // All weights are one. Typed arrays sort numerically with NaNs last, like compareDoubles.
    let sorted: ArrayLike<number> = data[0];
    for (let i = 1; i < sorted.length; i++) {
      if (compareDoubles(sorted[i - 1], sorted[i]) > 0) {
        sorted = new Float64Array(data[0]).sort();
        break;
      }
    }
    for (let i = 0; i < sorted.length; i++) {
      const item = sorted[i] === 0 ? 0 : sorted[i];
      if (i + 1 === sorted.length || !Object.is(item, sorted[i + 1] === 0 ? 0 : sorted[i + 1])) {
        ranks.push([item, i + 1]);
      }
    }
    return ranks;
  }
  data.forEach((items, height) => {
    const weight = 2 ** height;
    for (const item of items) ranks.push([item, weight]);
  });
  ranks.sort((a, b) => compareDoubles(a[0], b[0]));

  // Compact in place using Map key equality, including one key for both zeros and one for NaNs.
  let total = 0;
  let size = 0;
  for (const entry of ranks) {
    total += entry[1];
    const item = entry[0] === 0 ? 0 : entry[0];
    if (size > 0 && Object.is(ranks[size - 1][0], item)) {
      ranks[size - 1][1] = total;
    } else {
      entry[0] = item;
      entry[1] = total;
      ranks[size++] = entry;
    }
  }
  ranks.length = size;
  return ranks;
}

function totalOf(ranks: readonly (readonly [number, number])[]): number {
  return ranks.at(-1)?.[1] ?? 0;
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
  const cAlpha =
    alpha === undefined ? DEFAULT_C_ALPHA : Math.sqrt((Math.LN2 - Math.log(alpha)) / 2);
  // Adding reciprocals avoids overflowing the product of large sample sizes.
  return Math.max(0, distance - cAlpha * Math.sqrt(1 / n + 1 / m));
}

function chiSquareDistance(
  sample: ReadonlyMap<string, Bin>,
  expected: ReadonlyMap<string, Bin>,
  options: ChiSquareOptions,
): number {
  let sampleSum = 0;
  let expectedSum = 0;
  const observed: number[] = [];
  const scaled: number[] = [];
  // Only categories in the reference distribution contribute to either total.
  for (const [key, count] of expected) {
    const actual = absolute(sample.get(key) ?? 0);
    const value = absolute(count);
    sampleSum += actual;
    expectedSum += value;
    observed.push(actual);
    scaled.push(value);
  }
  // Cancel an exact common scale before multiplication can lose integer precision.
  if (expectedSum > sampleSum && sampleSum > 0 && Number.isSafeInteger(expectedSum)
    && Number.isSafeInteger(sampleSum) && expectedSum % sampleSum === 0) {
    const divisor = expectedSum / sampleSum;
    for (let i = 0; i < scaled.length; i++) {
      scaled[i] /= divisor;
    }
  } else if (expectedSum !== sampleSum) {
    for (let i = 0; i < scaled.length; i++) {
      // Divide last so an integral count at a merge threshold stays exact.
      const product = scaled[i] * sampleSum;
      scaled[i] = Number.isSafeInteger(product)
        ? product / expectedSum
        : (scaled[i] / expectedSum) * sampleSum;
    }
  }
  joinSmallCategories(observed, scaled, options);
  const minimum = options.absThresholdCochran ?? 10;
  if (scaled.length < 2 || (scaled.length === 2 && scaled.some((count) => count < minimum))) {
    return NaN;
  }
  const { statistic, pValue } = chiSquareTest(observed, scaled);
  return options.result === 'statistic' ? statistic : pValue;
}

/** Joins the smallest category with the next one until few enough are below the threshold. */
function joinSmallCategories(
  observed: number[],
  expected: number[],
  { absThresholdYates = 5, percThresholdYates = 0.2 }: ChiSquareOptions,
): void {
  let below = 0;
  for (const count of expected) {
    if (count < absThresholdYates) {
      below++;
    }
  }
  const needsMerge = (size: number) => size > 2 && below > Math.trunc(percThresholdYates * size);
  if (!needsMerge(expected.length)) {
    return;
  }

  // A min-heap avoids scanning every category after each merge. The original index
  // breaks ties in the same order as iterating the expected map.
  const heap = expected.map((_, i) => i);
  const removed = new Uint8Array(expected.length);
  const before = (a: number, b: number) =>
    expected[a] < expected[b] || (expected[a] === expected[b] && a < b);

  function siftDown(i: number): void {
    const index = heap[i];
    while (2 * i + 1 < heap.length) {
      let child = 2 * i + 1;
      if (child + 1 < heap.length && before(heap[child + 1], heap[child])) {
        child++;
      }
      if (before(index, heap[child])) {
        break;
      }
      heap[i] = heap[child];
      i = child;
    }
    heap[i] = index;
  }

  for (let i = Math.floor(heap.length / 2) - 1; i >= 0; i--) {
    siftDown(i);
  }
  while (needsMerge(heap.length)) {
    const first = heap[0];
    heap[0] = heap.pop()!;
    siftDown(0);
    const second = heap[0];
    removed[first] = 1;
    below -= expected[first] < absThresholdYates ? 1 : 0;
    below -= expected[second] < absThresholdYates ? 1 : 0;
    expected[second] += expected[first];
    observed[second] += observed[first];
    below += expected[second] < absThresholdYates ? 1 : 0;
    siftDown(0);
  }

  // Keep the original summation order for the statistic.
  let kept = 0;
  for (let i = 0; i < expected.length; i++) {
    if (removed[i]) {
      continue;
    }
    expected[kept] = expected[i];
    observed[kept] = observed[i];
    kept++;
  }
  expected.length = kept;
  observed.length = kept;
}

type Bin = number | { readonly absolute: number };

function absolute(value: Bin): number {
  return typeof value === 'number' ? value : value.absolute;
}

function sum(values: Iterable<Bin>): number {
  let result = 0;
  for (const value of values) {
    result += absolute(value);
  }
  return result;
}
