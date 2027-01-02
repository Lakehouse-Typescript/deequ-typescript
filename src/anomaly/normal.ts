import { require } from '../errors.ts';
import { formatDouble } from '../sql/format.ts';
import type { Anomaly, AnomalyDetectionStrategy, SearchInterval } from './strategy.ts';
import { collect, WHOLE_SERIES } from './strategy.ts';

/** How far values may be from the mean. At least one side needs a limit. */
export interface DeviationOptions {
  /**
   * How many standard deviations a value may lie below the mean: 3 by default, null for
   * no limit.
   */
  readonly lowerDeviationFactor?: number | null;
  /**
   * How many standard deviations a value may lie above the mean: 3 by default, null for
   * no limit.
   */
  readonly upperDeviationFactor?: number | null;
}

/** The options of {@link BatchNormalStrategy}. */
export interface BatchNormalOptions extends DeviationOptions {
  /** Whether the searched values count for the mean and the deviation; false by default. */
  readonly includeInterval?: boolean;
}

/** The options of {@link OnlineNormalStrategy}. */
export interface OnlineNormalOptions extends DeviationOptions {
  /** The share of values at the start that are never flagged; 0.1 by default. */
  readonly ignoreStartPercentage?: number;
  /** Whether anomalies are left out of the running mean and deviation; true by default. */
  readonly ignoreAnomalies?: boolean;
}

function checkFactors(lower: number | null, upper: number | null): void {
  require(lower !== null || upper !== null, 'At least one factor has to be specified.');
  require((lower ?? 1) >= 0 && (upper ?? 1) >= 0, 'Factors cannot be smaller than zero.');
}

/** The accepted range around a mean, open on a side without a factor. */
function boundsAround(
  mean: number,
  deviation: number,
  { lowerDeviationFactor, upperDeviationFactor }: Required<DeviationOptions>,
): [lower: number, upper: number] {
  return [
    lowerDeviationFactor === null ? -Infinity : mean - lowerDeviationFactor * deviation,
    upperDeviationFactor === null ? Infinity : mean + upperDeviationFactor * deviation,
  ];
}

function describe(strategy: string, value: number, lower: number, upper: number): string {
  return (
    `[${strategy}]: Value ${formatDouble(value)} is not in ` +
    `bounds [${formatDouble(lower)}, ${formatDouble(upper)}].`
  );
}

/** The mean and the sample standard deviation, computed value by value as Breeze does. */
export function meanAndDeviation(
  values: readonly number[],
  skipStart = values.length,
  skipEnd = values.length,
): [number, number] {
  let count = 0;
  let mean = 0;
  let sum = 0;
  // Visit the prefix and suffix in order without copying either range.
  function accumulate(start: number, end: number): void {
    for (let i = start; i < end; i++) {
      const value = values[i];
      count++;
      const distance = value - mean;
      mean += distance / count;
      sum += (((count - 1) * distance) / count) * distance;
    }
  }
  accumulate(0, skipStart);
  accumulate(skipEnd, values.length);
  return [mean, count > 1 ? Math.sqrt(sum / (count - 1)) : 0];
}

/**
 * Flags values far from the mean of the values outside of the search interval, or of all values
 * with `includeInterval`. The values should be normally distributed.
 */
export class BatchNormalStrategy implements AnomalyDetectionStrategy {
  readonly lowerDeviationFactor: number | null;
  readonly upperDeviationFactor: number | null;
  readonly includeInterval: boolean;

  constructor(options: BatchNormalOptions = {}) {
    const { lowerDeviationFactor = 3, upperDeviationFactor = 3, includeInterval = false } = options;
    checkFactors(lowerDeviationFactor, upperDeviationFactor);
    this.lowerDeviationFactor = lowerDeviationFactor;
    this.upperDeviationFactor = upperDeviationFactor;
    this.includeInterval = includeInterval;
  }

  detect(
    dataSeries: readonly number[],
    searchInterval?: SearchInterval,
  ): (readonly [number, Anomaly])[] {
    require(
      searchInterval !== undefined || this.includeInterval,
      'BatchNormalStrategy needs a search interval, because it learns from the values outside of ' +
        'it. With includeInterval it can search the whole series.',
    );
    const [start, end] = searchInterval ?? WHOLE_SERIES;
    require(start <= end, "The start of the interval can't be larger than the end.");
    require(dataSeries.length > 0, "Data series is empty. Can't calculate mean/ stdDev.");
    const first = Math.max(0, Math.min(Math.ceil(start), dataSeries.length));
    const last = Math.max(0, Math.min(Math.ceil(end), dataSeries.length));
    require(
      this.includeInterval || first > 0 || last < dataSeries.length,
      'Excluding values in searchInterval from calculation but not enough values remain to ' +
        'calculate mean and stdDev.',
    );
    const [mean, deviation] = this.includeInterval
      ? meanAndDeviation(dataSeries)
      : meanAndDeviation(dataSeries, first, last);
    const [lower, upper] = boundsAround(mean, deviation, this);
    return collect(dataSeries, [first, last], (value) =>
      value > upper || value < lower
        ? describe('BatchNormalStrategy', value, lower, upper)
        : undefined,
    );
  }
}

/** The mean and deviation up to one value of a series, and whether that value stands out. */
export interface OnlineCalculationResult {
  readonly mean: number;
  readonly stdDev: number;
  readonly isAnomaly: boolean;
}

/**
 * Flags values far from the mean of the values up to them. A value counts for its own mean and
 * deviation, so with a factor of 3 the strategy starts to judge at the 11th value, and with a
 * factor `f` as soon as there are more than `f² + 1`.
 */
export class OnlineNormalStrategy implements AnomalyDetectionStrategy {
  readonly lowerDeviationFactor: number | null;
  readonly upperDeviationFactor: number | null;
  readonly ignoreStartPercentage: number;
  readonly ignoreAnomalies: boolean;

  constructor(options: OnlineNormalOptions = {}) {
    const {
      lowerDeviationFactor = 3,
      upperDeviationFactor = 3,
      ignoreStartPercentage = 0.1,
      ignoreAnomalies = true,
    } = options;
    checkFactors(lowerDeviationFactor, upperDeviationFactor);
    require(
      ignoreStartPercentage >= 0 && ignoreStartPercentage <= 1,
      'Percentage of start values to ignore must be in interval [0, 1].',
    );
    this.lowerDeviationFactor = lowerDeviationFactor;
    this.upperDeviationFactor = upperDeviationFactor;
    this.ignoreStartPercentage = ignoreStartPercentage;
    this.ignoreAnomalies = ignoreAnomalies;
  }

  /** Follows the mean and the deviation through the series. */
  computeStatsAndAnomalies(
    dataSeries: readonly number[],
    searchInterval: SearchInterval = WHOLE_SERIES,
  ): OnlineCalculationResult[] {
    const stats = new Array<OnlineCalculationResult>(dataSeries.length);
    this.#scan(dataSeries, searchInterval, stats);
    return stats;
  }

  #scan(
    dataSeries: readonly number[],
    [start, end]: SearchInterval,
    stats?: OnlineCalculationResult[],
  ): (readonly [number, Anomaly])[] {
    const found: (readonly [number, Anomaly])[] = [];
    // Only the statistics API needs observations after the search interval.
    const limit = stats ? dataSeries.length : Math.min(end, dataSeries.length);
    const skipped = dataSeries.length * this.ignoreStartPercentage;
    let mean = 0;
    let sum = 0;
    for (let index = 0; index < limit; index++) {
      const value = dataSeries[index];
      const lastMean = mean;
      const lastSum = sum;
      mean = index === 0 ? value : lastMean + (1 / (index + 1)) * (value - lastMean);
      sum += (value - lastMean) * (value - mean);
      if (!stats && (index < skipped || index < start)) continue;
      const stdDev = Math.sqrt(sum / (index + 1));
      const [lower, upper] = boundsAround(mean, stdDev, this);
      const isAnomaly =
        index >= skipped &&
        index >= start &&
        index < end &&
        !(value <= upper && value >= lower);
      if (isAnomaly && this.ignoreAnomalies) {
        mean = lastMean;
        sum = lastSum;
      }
      if (stats) {
        stats[index] = { mean, stdDev, isAnomaly };
      } else if (isAnomaly) {
        const [low, high] = boundsAround(mean, stdDev, this);
        const detail = describe('OnlineNormalStrategy', value, low, high);
        found.push([index, { value, confidence: 1, detail }]);
      }
    }
    return found;
  }

  detect(
    dataSeries: readonly number[],
    searchInterval: SearchInterval = WHOLE_SERIES,
  ): (readonly [number, Anomaly])[] {
    const [start, end] = searchInterval;
    require(start <= end, "The start of the interval can't be larger than the end.");
    return this.#scan(dataSeries, searchInterval);
  }
}
