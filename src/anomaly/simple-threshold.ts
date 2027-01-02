import { require } from '../errors.ts';
import { formatDouble } from '../sql/format.ts';
import type { Anomaly, AnomalyDetectionStrategy, SearchInterval } from './strategy.ts';
import { collect, LOWEST, WHOLE_SERIES } from './strategy.ts';

/** The range of accepted values; both bounds belong to it. */
export interface SimpleThresholdOptions {
  /** The smallest accepted value. Default: no limit. */
  readonly lowerBound?: number;
  /** The largest accepted value. */
  readonly upperBound: number;
}

/** Flags every value outside a fixed range. */
export class SimpleThresholdStrategy implements AnomalyDetectionStrategy {
  readonly lowerBound: number;
  readonly upperBound: number;

  constructor({ lowerBound = LOWEST, upperBound }: SimpleThresholdOptions) {
    require(
      lowerBound <= upperBound,
      'The lower bound must be smaller or equal to the upper bound.',
    );
    this.lowerBound = lowerBound;
    this.upperBound = upperBound;
  }

  detect(
    dataSeries: readonly number[],
    searchInterval: SearchInterval = WHOLE_SERIES,
  ): (readonly [number, Anomaly])[] {
    const [start, end] = searchInterval;
    require(start <= end, "The start of the interval can't be larger than the end.");
    const { lowerBound, upperBound } = this;
    let bounds: string | undefined;
    return collect(dataSeries, searchInterval, (value) =>
      value < lowerBound || value > upperBound
        ? `[SimpleThresholdStrategy]: Value ${formatDouble(value)} is not in ` +
          (bounds ??= `bounds [${formatDouble(lowerBound)}, ${formatDouble(upperBound)}]`)
        : undefined,
    );
  }
}
