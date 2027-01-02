import { require } from '../errors.ts';
import type { Anomaly, AnomalyDetectionStrategy, SearchInterval } from './strategy.ts';

/** A value measured at some time, usually in milliseconds; no value means it is missing. */
export interface DataPoint {
  /** Any number that grows with time. */
  readonly time: number;
  /** What was measured. */
  readonly value?: number;
}

/** The anomalies of a series, each with its time. */
export interface DetectionResult {
  /** Pairs of a time and the anomaly at that time. */
  readonly anomalies: (readonly [number, Anomaly])[];
}

/** Sorts and cleans a history of data points and searches it with a strategy. */
export class AnomalyDetector {
  readonly strategy: AnomalyDetectionStrategy;

  constructor(strategy: AnomalyDetectionStrategy) {
    this.strategy = strategy;
  }

  /** Tells whether a point that is newer than the whole history stands out from it. */
  isNewPointAnomalous(
    historicalDataPoints: readonly DataPoint[],
    newPoint: DataPoint,
  ): DetectionResult {
    require(historicalDataPoints.length > 0, 'historicalDataPoints must not be empty!');
    require(!Number.isNaN(newPoint.time), 'Timestamp cannot be NaN.');
    if (newPoint.value === undefined) {
      // Validate the history without sorting it for an empty search interval.
      let first = Infinity;
      let last = -Infinity;
      for (const { time } of historicalDataPoints) {
        require(!Number.isNaN(time), 'Timestamp cannot be NaN.');
        first = Math.min(first, time);
        last = Math.max(last, time);
      }
      requireNewer(newPoint.time, first, last);
      return { anomalies: [] };
    }
    const sorted = chronological(historicalDataPoints);
    requireNewer(newPoint.time, sorted[0].time, sorted[sorted.length - 1].time);
    // Only the appended position can be flagged, so no timestamp array is needed.
    const values = new Array<number>(sorted.length + 1);
    let count = 0;
    for (const { value } of sorted) {
      if (value !== undefined) values[count++] = value;
    }
    const start = count;
    values[count++] = newPoint.value;
    values.length = count;
    const anomalies = this.strategy
      .detect(values, [start, values.length])
      .map(([, anomaly]) => [newPoint.time, anomaly] as const);
    return { anomalies };
  }

  /** Searches the points between two times, or all points; missing values are left out. */
  detectAnomaliesInHistory(
    dataSeries: readonly DataPoint[],
    range?: SearchInterval,
  ): DetectionResult {
    const [start, end] = range ?? [-Infinity, Infinity];
    require(
      start <= end,
      'The first interval element has to be smaller or equal to the last.',
    );
    const sorted = chronological(dataSeries);
    const times = new Array<number>(sorted.length);
    const values = new Array<number>(sorted.length);
    let count = 0;
    for (const { time, value } of sorted) {
      if (value !== undefined) {
        times[count] = time;
        values[count++] = value;
      }
    }
    times.length = count;
    values.length = count;
    const interval: SearchInterval = range
      ? [positionOf(times, start), positionOf(times, end)]
      : [0, values.length];
    const anomalies = this.strategy
      .detect(values, interval)
      .map(([index, anomaly]) => [times[index], anomaly] as const);
    return { anomalies };
  }
}

function requireNewer(time: number, first: number, last: number): void {
  require(
    last < time,
    `Can't decide which range to use for anomaly detection. New data point with time ` +
      `${time} is in history range (${first} - ${last})!`,
  );
}

function chronological(points: readonly DataPoint[]): readonly DataPoint[] {
  let ordered = true;
  let previous = -Infinity;
  for (const { time } of points) {
    require(!Number.isNaN(time), 'Timestamp cannot be NaN.');
    if (time < previous) ordered = false;
    previous = time;
  }
  return ordered ? points : points.toSorted((a, b) => a.time - b.time);
}

function positionOf(times: readonly number[], bound: number): number {
  let low = 0;
  let high = times.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (times[mid] < bound) low = mid + 1;
    else high = mid;
  }
  return low;
}
