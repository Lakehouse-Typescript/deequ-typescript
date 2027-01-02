/** A data point that a strategy considers unusual. */
export interface Anomaly {
  /** The value that stands out. */
  readonly value?: number;
  /** How sure the strategy is, from 0 to 1. */
  readonly confidence: number;
  /** Why the point stands out, meant for people. */
  readonly detail?: string;
}

/** A range of positions or times: the start belongs to it, the end does not. */
export type SearchInterval = readonly [start: number, end: number];

/** Finds the unusual values of a series. */
export interface AnomalyDetectionStrategy {
  /**
   * Returns the anomalies between two positions of the series, each with its position. Without an
   * interval the whole series is searched; strategies that learn from the values before the
   * interval need one.
   */
  detect(
    dataSeries: readonly number[],
    searchInterval?: SearchInterval,
  ): (readonly [number, Anomaly])[];
}

/** The bounds that stand for "no limit"; Deequ prints them in the details of an anomaly. */
export const LOWEST = -Number.MAX_VALUE;
export const HIGHEST = Number.MAX_VALUE;

/** The interval that covers a series of any length. */
export const WHOLE_SERIES: SearchInterval = [0, 2 ** 31 - 1];

/** Collects the anomalies at the positions of the interval that exist in the series. */
export function collect(
  series: readonly number[],
  [start, end]: SearchInterval,
  explain: (value: number, index: number) => string | undefined,
): (readonly [number, Anomaly])[] {
  const found: (readonly [number, Anomaly])[] = [];
  const last = Math.min(end, series.length);
  for (let index = Math.max(Math.ceil(start), 0); index < last; index++) {
    const value = series[index];
    const detail = explain(value, index);
    if (detail !== undefined) {
      found.push([index, { value, confidence: 1, detail }]);
    }
  }
  return found;
}
