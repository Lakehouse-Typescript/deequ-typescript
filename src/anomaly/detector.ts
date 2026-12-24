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
    const sorted = historicalDataPoints.toSorted((a, b) => a.time - b.time);
    const first = sorted[0].time;
    const last = sorted[sorted.length - 1].time;
    require(
      last < newPoint.time,
      `Can't decide which range to use for anomaly detection. New data point with time ` +
        `${newPoint.time} is in history range (${first} - ${last})!`,
    );
    return this.detectAnomaliesInHistory([...sorted, newPoint], [newPoint.time, Infinity]);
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
    const times: number[] = [];
    const values: number[] = [];
    for (const { time, value } of dataSeries.toSorted((a, b) => a.time - b.time)) {
      if (value !== undefined) {
        times.push(time);
        values.push(value);
      }
    }
    const interval = [positionOf(times, start), positionOf(times, end)] as const;
    const anomalies = this.strategy
      .detect(values, interval)
      .map(([index, anomaly]) => [times[index], anomaly] as const);
    return { anomalies };
  }
}

function positionOf(times: readonly number[], bound: number): number {
  const position = times.findIndex((time) => time >= bound);
  return position < 0 ? times.length : position;
}
