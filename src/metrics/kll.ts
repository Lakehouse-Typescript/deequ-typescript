import { KllSketch } from '../stats/kll.ts';
import { caseClass, double, list } from '../analyzers/scala-text.ts';
import { require } from '../errors.ts';
import { createMetric, doubleMetric, type MetricOf, type Outcome, succeeded } from './metric.ts';

/** About how many numbers lie between two bounds. */
export interface BucketValue {
  readonly lowValue: number;
  readonly highValue: number;
  readonly count: number;
}

/** The distribution of a numeric column, with the sketch it was read from. */
export class BucketDistribution {
  readonly buckets: readonly BucketValue[];
  /** The shrinking factor and the size of the sketch. */
  readonly parameters: readonly number[];
  /** The items on each level of the sketch. */
  readonly data: readonly (readonly number[])[];

  constructor(
    buckets: readonly BucketValue[],
    parameters: readonly number[],
    data: readonly (readonly number[])[],
  ) {
    this.buckets = buckets;
    this.parameters = parameters;
    this.data = data;
  }

  /** The 99 values that cut the data into a hundred parts of equal size. */
  computePercentiles(): number[] {
    const [shrinkingFactor, sketchSize] = this.parameters;
    return KllSketch.of(sketchSize, shrinkingFactor, this.data).quantiles(100);
  }

  get(index: number): BucketValue {
    const bucket = this.buckets[index];
    require(bucket !== undefined, `The distribution has no bucket ${index}`);
    return bucket;
  }

  toString(): string {
    const buckets = this.buckets.map(({ lowValue, highValue, count }) =>
      caseClass('BucketValue', double(lowValue), double(highValue), String(count)),
    );
    return caseClass(
      'BucketDistribution',
      list(buckets),
      list(this.parameters.map(double)),
      list(this.data.map((level) => list(level.map(double)))),
    );
  }

  /** The position of the bucket with the most numbers. */
  get argmax(): number {
    let result = 0;
    this.buckets.forEach((bucket, i) => {
      if (bucket.count > this.buckets[result].count) {
        result = i;
      }
    });
    return result;
  }
}

/** The approximate distribution of a numeric column. */
export type KLLMetric = MetricOf<'kll', BucketDistribution>;

export function kllMetric(column: string, outcome: Outcome<BucketDistribution>): KLLMetric {
  const number = (name: string, value: number) =>
    doubleMetric('Column', `KLL.${name}`, column, succeeded(value));
  return createMetric(
    'kll',
    'Column',
    'KLL',
    column,
    outcome,
    ({ buckets }) => [
      number('buckets', buckets.length),
      ...buckets.flatMap(({ lowValue, highValue, count }) => [
        number('low', lowValue),
        number('high', highValue),
        number('count', count),
      ]),
    ],
    'KLL.buckets',
  );
}
