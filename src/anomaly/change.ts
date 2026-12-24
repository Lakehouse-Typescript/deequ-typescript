import { require } from '../errors.ts';
import { formatDouble } from '../sql/format.ts';
import type { Anomaly, AnomalyDetectionStrategy, SearchInterval } from './strategy.ts';
import { HIGHEST, LOWEST, WHOLE_SERIES } from './strategy.ts';

export interface ChangeOptions {
  /** The lowest accepted change. */
  readonly maxRateDecrease?: number;
  /** The highest accepted change. */
  readonly maxRateIncrease?: number;
  /** How many steps back a value is compared with; 1 by default. */
  readonly order?: number;
}

abstract class BaseChangeStrategy implements AnomalyDetectionStrategy {
  readonly maxRateDecrease?: number;
  readonly maxRateIncrease?: number;
  readonly order: number;

  constructor({ maxRateDecrease, maxRateIncrease, order = 1 }: ChangeOptions) {
    require(
      maxRateDecrease !== undefined || maxRateIncrease !== undefined,
      'At least one of the two limits (maxRateDecrease or maxRateIncrease) has to be specified.',
    );
    require(
      (maxRateDecrease ?? LOWEST) <= (maxRateIncrease ?? HIGHEST),
      'The maximal rate of increase has to be bigger than the maximal rate of decrease.',
    );
    require(order >= 0, 'Order of derivative cannot be negative.');
    require(Number.isInteger(order), 'Order of derivative has to be an integer.');
    this.maxRateDecrease = maxRateDecrease;
    this.maxRateIncrease = maxRateIncrease;
    this.order = order;
  }

  /** The changes of all values except the first `order` ones. */
  abstract diff(dataSeries: readonly number[], order: number): number[];

  detect(
    dataSeries: readonly number[],
    [start, end]: SearchInterval = WHOLE_SERIES,
  ): (readonly [number, Anomaly])[] {
    require(start <= end, 'The start of the interval cannot be larger than the end.');
    const { order } = this;
    const lowest = this.maxRateDecrease ?? LOWEST;
    const highest = this.maxRateIncrease ?? HIGHEST;
    const first = Math.max(start - order, 0);
    const changes = this.diff(dataSeries.slice(first, Math.max(end, 0)), order);
    const found: (readonly [number, Anomaly])[] = [];
    changes.forEach((change, i) => {
      if (change < lowest || change > highest) {
        const index = i + first + order;
        // Deequ prints this name for all three strategies.
        const detail =
          `[AbsoluteChangeStrategy]: Change of ${formatDouble(change)} is not in bounds ` +
          `[${formatDouble(lowest)}, ${formatDouble(highest)}]. Order=${order}`;
        found.push([index, { value: dataSeries[index], confidence: 1, detail }]);
      }
    });
    return found;
  }
}

/**
 * Flags values that differ too much from the value before them. A higher order looks at the
 * difference of the differences, and order 0 at the values themselves.
 */
export class AbsoluteChangeStrategy extends BaseChangeStrategy {
  diff(dataSeries: readonly number[], order: number): number[] {
    require(order >= 0, 'Order of diff cannot be negative');
    const changes = [...dataSeries];
    for (let round = 0; round < order && changes.length > 0; round++) {
      for (let i = 1; i < changes.length; i++) {
        changes[i - 1] = changes[i] - changes[i - 1];
      }
      changes.pop();
    }
    return changes;
  }
}

/**
 * The former name of {@link AbsoluteChangeStrategy}.
 *
 * @deprecated Use AbsoluteChangeStrategy, or RelativeRateOfChangeStrategy for relative changes.
 */
export class RateOfChangeStrategy extends AbsoluteChangeStrategy {}

/**
 * Flags values whose ratio to an earlier value is out of bounds, for example below 0.9 or
 * above 1.1. The order says how many steps back that value is and has to be at least 1.
 */
export class RelativeRateOfChangeStrategy extends BaseChangeStrategy {
  diff(dataSeries: readonly number[], order: number): number[] {
    require(order > 0, 'Order of diff cannot be zero or negative');
    const { length } = dataSeries;
    if (length === 0) {
      return [];
    }
    require(order <= length, `Slice arguments ${order}, ${length} invalid.`);
    return dataSeries.slice(order).map((value, i) => value / dataSeries[i]);
  }
}
