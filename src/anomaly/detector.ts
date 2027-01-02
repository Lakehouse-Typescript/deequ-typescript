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
    const sorted = chronological(historicalDataPoints);
    const first = sorted[0].time;
    const last = sorted[sorted.length - 1].time;
    require(
      last < newPoint.time,
      `Can't decide which range to use for anomaly detection. New data point with time ` +
        `${newPoint.time} is in history range (${first} - ${last})!`,
    );
    return this.#detectSorted(sorted, newPoint.time, Infinity, newPoint);
  }

  /** Searches the points between two times, or all points; missing values are left out. */
  detectAnomaliesInHistory(
    dataSeries: readonly DataPoint[],
    [start, end]: SearchInterval = [-Infinity, Infinity],
  ): DetectionResult {
    require(
      start <= end,
      'The first interval element has to be smaller or equal to the last.',
    );
    return this.#detectSorted(chronological(dataSeries), start, end);
  }

  #detectSorted(
    sorted: readonly DataPoint[],
    start: number,
    end: number,
    newPoint?: DataPoint,
  ): DetectionResult {
    const times: number[] = [];
    const values: number[] = [];
    for (const { time, value } of sorted) {
      if (value !== undefined) {
        times.push(time);
        values.push(value);
      }
    }
    if (newPoint?.value !== undefined) {
      times.push(newPoint.time);
      values.push(newPoint.value);
    }
    const interval = [positionOf(times, start), positionOf(times, end)] as const;
    const anomalies = this.strategy
      .detect(values, interval)
      .map(([index, anomaly]) => [times[index], anomaly] as const);
    return { anomalies };
  }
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
