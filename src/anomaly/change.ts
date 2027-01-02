import { require } from '../errors.ts';
import { formatDouble } from '../sql/format.ts';
import type { Anomaly, AnomalyDetectionStrategy, SearchInterval } from './strategy.ts';
import { HIGHEST, LOWEST, WHOLE_SERIES } from './strategy.ts';

/** The range of accepted changes. At least one of the limits is needed. */
export interface ChangeOptions {
  /** The lowest accepted change. */
  readonly maxRateDecrease?: number;
  /** The highest accepted change. */
  readonly maxRateIncrease?: number;
  /**
   * For relative changes how many steps back the value lies that a value is compared with, for
   * absolute ones how many times differences are taken. Default: 1.
   */
  readonly order?: number;
}

abstract class BaseChangeStrategy implements AnomalyDetectionStrategy {
  readonly maxRateDecrease?: number;
  readonly maxRateIncrease?: number;
  readonly order: number;
  readonly #name: string;

  constructor(name: string, { maxRateDecrease, maxRateIncrease, order = 1 }: ChangeOptions) {
    require(
      maxRateDecrease !== undefined || maxRateIncrease !== undefined,
      'At least one of the two limits (maxRateDecrease or maxRateIncrease) has to be specified.',
    );
    require(
      (maxRateDecrease ?? -Infinity) <= (maxRateIncrease ?? Infinity),
      'The maximal rate of increase has to be bigger than the maximal rate of decrease.',
    );
    require(order >= 0, 'Order of derivative cannot be negative.');
    require(Number.isInteger(order), 'Order of derivative has to be an integer.');
    this.maxRateDecrease = maxRateDecrease;
    this.maxRateIncrease = maxRateIncrease;
    this.order = order;
    this.#name = name;
  }

  /** The changes of all values except the first `order` ones. */
  abstract diff(dataSeries: readonly number[], order: number): number[];

  detect(
    dataSeries: readonly number[],
    [start, end]: SearchInterval = WHOLE_SERIES,
  ): (readonly [number, Anomaly])[] {
    require(start <= end, 'The start of the interval cannot be larger than the end.');
    const { order } = this;
    const lowest = this.maxRateDecrease ?? -Infinity;
    const highest = this.maxRateIncrease ?? Infinity;
    const first = Math.max(Math.ceil(start) - order, 0);
    const last = Math.min(Math.ceil(end), dataSeries.length);
    const found: (readonly [number, Anomaly])[] = [];
    if (first + order >= last) return found;

    const check = (change: number, index: number) => {
      if (change < lowest || change > highest) {
        const detail =
          `[${this.#name}]: Change of ${formatDouble(change)} is not in bounds ` +
          `[${formatDouble(this.maxRateDecrease ?? LOWEST)}, ` +
          `${formatDouble(this.maxRateIncrease ?? HIGHEST)}]. Order=${order}`;
        found.push([index, { value: dataSeries[index], confidence: 1, detail }]);
      }
    };

    // Only higher derivatives need intermediate differences. Keep custom diff overrides intact.
    if (this.diff === RelativeRateOfChangeStrategy.prototype.diff) {
      for (let i = first + order; i < last; i++) check(dataSeries[i] / dataSeries[i - order], i);
    } else if (order <= 1 && this.diff === AbsoluteChangeStrategy.prototype.diff) {
      for (let i = first + order; i < last; i++) {
        check(order === 0 ? dataSeries[i] : dataSeries[i] - dataSeries[i - 1], i);
      }
    } else if (this.diff === AbsoluteChangeStrategy.prototype.diff) {
      // Keep just the previous value at each level of the difference pyramid.
      const previous = new Float64Array(order);
      for (let i = first; i < last; i++) {
        let value = dataSeries[i];
        for (let level = 0; level < order; level++) {
          const prior = previous[level];
          previous[level] = value;
          if (level === i - first) break;
          value -= prior;
        }
        if (i >= first + order) check(value, i);
      }
    } else {
      this.diff(dataSeries.slice(first, last), order).forEach((change, i) => {
        check(change, i + first + order);
      });
    }
    return found;
  }
}

/**
 * Flags values that differ too much from the value before them. A higher order looks at the
 * difference of the differences, and order 0 at the values themselves.
 */
export class AbsoluteChangeStrategy extends BaseChangeStrategy {
  constructor(options: ChangeOptions) {
    super('AbsoluteChangeStrategy', options);
  }

  diff(dataSeries: readonly number[], order: number): number[] {
    require(order >= 0, 'Order of diff cannot be negative');
    require(Number.isInteger(order), 'Order of diff has to be an integer.');
    if (order >= dataSeries.length) return [];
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
 * Flags values whose ratio to an earlier value is out of bounds, for example below 0.9 or
 * above 1.1. The order says how many steps back that value is and has to be at least 1.
 */
export class RelativeRateOfChangeStrategy extends BaseChangeStrategy {
  constructor(options: ChangeOptions) {
    super('RelativeRateOfChangeStrategy', options);
    require(this.order > 0, 'The order of a relative change has to be at least 1.');
  }

  diff(dataSeries: readonly number[], order: number): number[] {
    require(order > 0, 'Order of diff cannot be zero or negative');
    require(Number.isInteger(order), 'Order of diff has to be an integer.');
    if (order >= dataSeries.length) return [];
    const ratios = new Array<number>(dataSeries.length - order);
    for (let i = 0; i < ratios.length; i++) {
      ratios[i] = dataSeries[i + order] / dataSeries[i];
    }
    return ratios;
  }
}
