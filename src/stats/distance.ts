import { require } from '../errors.ts';
import { chiSquareTest } from './chi-square.ts';
import type { KllSketch } from './kll.ts';

const DEFAULT_C_ALPHA = 1.8;

/** The largest difference between two distributions. */
export interface LInfinityMethod {
  readonly name: 'l-infinity';
  /** The significance level that corrects for small samples; 1.8 standard errors by default. */
  readonly alpha?: number;
}

/** Pearson's chi-square test; small categories are joined first. */
export interface ChiSquareMethod {
  readonly name: 'chi-square';
  /** The smallest expected count of a category (Yates); 5 by default. */
  readonly absThresholdYates?: number;
  /** The share of categories that may be smaller; 0.2 by default. */
  readonly percThresholdYates?: number;
  /** The smallest expected count when there are two categories (Cochran); 10 by default. */
  readonly absThresholdCochran?: number;
}

export interface NumericalDistanceOptions {
  /** Returns the plain distance, without subtracting what chance explains. */
  readonly correctForLowNumberOfSamples?: boolean;
  readonly alpha?: number;
}

export interface CategoricalDistanceOptions {
  /**
   * Returns the plain distance, without subtracting what chance explains. With the chi-square
   * method it returns the test statistic instead of the p-value.
   */
  readonly correctForLowNumberOfSamples?: boolean;
  readonly method?: LInfinityMethod | ChiSquareMethod;
}

/** Counts by category. */
export type CategoryCounts = ReadonlyMap<string, number>;

/** The largest difference between the cumulative distributions of two sketches. */
export function numericalDistance(
  sample1: KllSketch,
  sample2: KllSketch,
  options: NumericalDistanceOptions = {},
): number {
  const n = total(sample1);
  const m = total(sample2);
  let distance = 0;
  for (const key of new Set([...sample1.rankMap().keys(), ...sample2.rankMap().keys()])) {
    distance = Math.max(distance, Math.abs(sample1.rank(key) / n - sample2.rank(key) / m));
  }
  return corrected(distance, n, m, options.correctForLowNumberOfSamples ?? false, options.alpha);
}

function total(sketch: KllSketch): number {
  return sketch.rank(NaN);
}

/** The distance between two histograms of categories. */
export function categoricalDistance(
  sample1: CategoryCounts,
  sample2: CategoryCounts,
  options: CategoricalDistanceOptions = {},
): number {
  const { correctForLowNumberOfSamples = false, method = { name: 'l-infinity' } } = options;
  if (method.name === 'chi-square') {
    return chiSquareDistance(sample1, sample2, correctForLowNumberOfSamples, method);
  }
  const n = sum(sample1.values());
  const m = sum(sample2.values());
  let distance = 0;
  for (const key of new Set([...sample1.keys(), ...sample2.keys()])) {
    const difference = (sample1.get(key) ?? 0) / n - (sample2.get(key) ?? 0) / m;
    distance = Math.max(distance, Math.abs(difference));
  }
  return corrected(distance, n, m, correctForLowNumberOfSamples, method.alpha);
}

function corrected(
  distance: number,
  n: number,
  m: number,
  plain: boolean,
  alpha: number | undefined,
): number {
  if (plain) {
    return distance;
  }
  const cAlpha = alpha === undefined ? DEFAULT_C_ALPHA : Math.sqrt(-Math.log(alpha / 2) / 2);
  return Math.max(0, distance - cAlpha * Math.sqrt((n + m) / (n * m)));
}

function chiSquareDistance(
  sample: CategoryCounts,
  expected: CategoryCounts,
  wantsStatistic: boolean,
  method: ChiSquareMethod,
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
  joinSmallCategories(observed, scaled, method);
  if (scaled.size < 2) {
    return NaN;
  }
  const keys = [...scaled.keys()];
  const result = chiSquareTest(
    keys.map((key) => observed.get(key) ?? 0),
    keys.map((key) => scaled.get(key) ?? 0),
  );
  return wantsStatistic ? result.statistic : result.pValue;
}

/** Joins the smallest category with the next one until few enough are below the threshold. */
function joinSmallCategories(
  observed: Map<string, number>,
  expected: Map<string, number>,
  method: ChiSquareMethod,
): void {
  const { absThresholdYates = 5, percThresholdYates = 0.2, absThresholdCochran = 10 } = method;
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

/** How far a bucket distribution has moved from an expected one (PSI). */
export function populationStabilityIndex(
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
      return (share - wanted) * Math.log(share / wanted);
    }),
  );
}

function sum(values: Iterable<number>): number {
  let result = 0;
  for (const value of values) {
    result += value;
  }
  return result;
}
