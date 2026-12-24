import { caseClass, double } from '../analyzers/scala-text.ts';
import { require } from '../errors.ts';
import { divideHalfUp, parseDecimal, pow10 } from '../sql/decimal.ts';
import { formatDecimal } from '../sql/format.ts';
import { createMetric, doubleMetric, type MetricOf, type Outcome, succeeded } from './metric.ts';

/** How often a value occurs, as a count and as a share of all rows. */
export interface DistributionValue {
  readonly absolute: number;
  readonly ratio: number;
}

/** The values of a column with their frequencies, the most frequent first. */
export class Distribution {
  readonly values: ReadonlyMap<string, DistributionValue>;
  /** The number of distinct values, which may be more than there are details for. */
  readonly numberOfBins: number;
  /** The number of rows whose value is not among the details. */
  readonly tailCount: number;

  constructor(
    values:
      | ReadonlyMap<string, DistributionValue>
      | Readonly<Record<string, DistributionValue>>,
    numberOfBins: number,
    tailCount = 0,
  ) {
    this.values = values instanceof Map ? values : new Map(Object.entries(values));
    this.numberOfBins = numberOfBins;
    this.tailCount = tailCount;
  }

  /** The frequency of a value; throws when there are no details for it. */
  get(key: string): DistributionValue {
    const value = this.values.get(key);
    require(value !== undefined, `The distribution has no value '${key}'`);
    return value;
  }

  /** The most frequent value. */
  get argmax(): string {
    let result: [string, DistributionValue] | undefined;
    for (const entry of this.values) {
      if (result === undefined || entry[1].absolute > result[1].absolute) {
        result = entry;
      }
    }
    require(result !== undefined, 'The distribution is empty');
    return result[0];
  }

  toString(): string {
    const values = [...this.values].map(
      ([key, { absolute, ratio }]) =>
        `${key} -> ${caseClass('DistributionValue', String(absolute), double(ratio))}`,
    );
    const { numberOfBins, tailCount } = this;
    return caseClass(
      'Distribution',
      `ListMap(${values.join(', ')})`,
      String(numberOfBins),
      String(tailCount),
    );
  }
}

/** How often each value of a column occurs. */
export type HistogramMetric = MetricOf<'histogram', Distribution>;

export function histogramMetric(column: string, outcome: Outcome<Distribution>): HistogramMetric {
  const number = (name: string, value: number) =>
    doubleMetric('Column', `Histogram.${name}`, column, succeeded(value));
  return createMetric(
    'histogram',
    'Column',
    'Histogram',
    column,
    outcome,
    ({ values, numberOfBins, tailCount }) => [
      number('bins', numberOfBins),
      ...[...values].flatMap(([key, { absolute, ratio }]) => [
        number(`abs.${key}`, absolute),
        number(`ratio.${key}`, ratio),
      ]),
      ...(tailCount > 0 ? [number('tailCount', tailCount)] : []),
    ],
    'Histogram.bins',
  );
}

/** The rows with a number from `binStart` up to `binEnd`. */
export interface BinData {
  readonly binStart: number;
  readonly binEnd: number;
  readonly frequency: number;
  readonly ratio: number;
}

/** How many numbers of a column fall into each of a list of intervals. */
export class DistributionBinned {
  readonly bins: readonly BinData[];
  readonly numberOfBins: number;
  readonly nullCount: number;

  constructor(bins: readonly BinData[], numberOfBins: number, nullCount = 0) {
    this.bins = bins;
    this.numberOfBins = numberOfBins;
    this.nullCount = nullCount;
  }

  get(index: number): BinData {
    const bin = this.bins[index];
    require(bin !== undefined, `The distribution has no bin ${index}`);
    return bin;
  }

  toString(): string {
    const bins = this.bins.map(({ binStart, binEnd, frequency, ratio }) =>
      caseClass('BinData', double(binStart), double(binEnd), String(frequency), double(ratio)),
    );
    const { numberOfBins, nullCount } = this;
    return caseClass(
      'DistributionBinned',
      `Vector(${bins.join(', ')})`,
      String(numberOfBins),
      String(nullCount),
    );
  }

  /** The interval of a bin as text, such as `[0.00, 2.50)`. */
  getInterval(index: number): string {
    const { binStart, binEnd } = this.get(index);
    const isLast = index === this.bins.length - 1;
    const isLastInterior = !isLast && this.bins[index + 1].binEnd === Infinity;
    const open = binStart === -Infinity ? '(-Inf' : `[${twoDecimals(binStart)}`;
    const close =
      binEnd === Infinity
        ? 'Inf)'
        : `${twoDecimals(binEnd)}${isLast || isLastInterior ? ']' : ')'}`;
    return `${open}, ${close}`;
  }
}

/** Rounds half up on the decimal digits, as Java does. */
function twoDecimals(value: number): string {
  if (!Number.isFinite(value)) {
    return String(value);
  }
  const { unscaled, scale } = parseDecimal(String(Math.abs(value)))!;
  const cents =
    scale > 2 ? divideHalfUp(unscaled, pow10(scale - 2)) : unscaled * pow10(2 - scale);
  const sign = value < 0 || Object.is(value, -0) ? '-' : '';
  return sign + formatDecimal(cents, 2);
}

/** How many numbers of a column fall into each interval. */
export type HistogramBinnedMetric = MetricOf<'histogram-binned', DistributionBinned>;

export function histogramBinnedMetric(
  column: string,
  outcome: Outcome<DistributionBinned>,
): HistogramBinnedMetric {
  const number = (name: string, value: number) =>
    doubleMetric('Column', `HistogramBinned.${name}`, column, succeeded(value));
  return createMetric(
    'histogram-binned',
    'Column',
    'HistogramBinned',
    column,
    outcome,
    ({ bins, numberOfBins, nullCount }) => [
      number('bins', numberOfBins),
      ...bins.map((bin, i) => number(`abs.bin${i}`, bin.frequency)),
      ...(nullCount > 0 ? [number('nullCount', nullCount)] : []),
    ],
    'HistogramBinned.bins',
  );
}
