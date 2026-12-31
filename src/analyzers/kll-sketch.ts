import type { Dataset } from '../data/dataset.ts';
import {
  BucketDistribution,
  type BucketValue,
  type KLLMetric,
  kllMetric,
} from '../metrics/kll.ts';
import { attempt, failed } from '../metrics/metric.ts';
import { KllSketch } from '../stats/kll.ts';
import { emptyState, type Scan, ScanShareableAnalyzer } from './analyzer.ts';
import { hasColumn, isCount, isNumeric, parameter, type Precondition } from './preconditions.ts';
import { caseClass, double, option } from './scala-text.ts';
import { NumberSource } from './scan.ts';
import { KLLState } from './state.ts';

const DEFAULT_SKETCH_SIZE = 2048;
const DEFAULT_SHRINKING_FACTOR = 0.64;
const MAXIMUM_BUCKETS = 100;

/** The size of the sketch and of the distribution that {@link KLLSketch} reads from it. */
export interface KLLParameters {
  /** How many numbers the first level keeps; more numbers mean a better estimate. Default: 2048. */
  readonly sketchSize?: number;
  /** How much smaller each further level is. Default: 0.64. */
  readonly shrinkingFactor?: number;
  /** Into how many buckets of equal width the result is cut, at most 100. Default: 100. */
  readonly numberOfBuckets?: number;
}

/** The approximate distribution of a numeric column. */
export class KLLSketch<Column extends string = string> extends ScanShareableAnalyzer<
  KLLState,
  KLLMetric,
  Column
> {
  readonly column: Column;
  readonly columns: readonly Column[];
  readonly parameters: KLLParameters | undefined;
  readonly sketchSize: number;
  readonly shrinkingFactor: number;
  readonly numberOfBuckets: number;

  constructor(column: Column, parameters?: KLLParameters) {
    super();
    this.column = column;
    this.columns = [column];
    this.parameters = parameters;
    this.sketchSize = parameters?.sketchSize ?? DEFAULT_SKETCH_SIZE;
    this.shrinkingFactor = parameters?.shrinkingFactor ?? DEFAULT_SHRINKING_FACTOR;
    this.numberOfBuckets = parameters?.numberOfBuckets ?? MAXIMUM_BUCKETS;
  }

  override preconditions(): Precondition[] {
    return [
      parameter(
        this.numberOfBuckets <= MAXIMUM_BUCKETS,
        `Cannot return KLL Sketch related values for more than ${MAXIMUM_BUCKETS} values`,
      ),
      isCount('numberOfBuckets', this.numberOfBuckets),
      isCount('sketchSize', this.sketchSize),
      parameter(
        this.shrinkingFactor > 0 && this.shrinkingFactor <= 1,
        'shrinkingFactor must be greater than 0 and at most 1. ' +
          `Currently, the value is: ${double(this.shrinkingFactor)}!`,
      ),
      hasColumn(this.column),
      isNumeric(this.column),
    ];
  }

  scan(data: Dataset<any>): Scan<KLLState> {
    const source = NumberSource.of(data, this.column, undefined);
    const sketch = new KllSketch(this.sketchSize, this.shrinkingFactor);
    let min = Infinity;
    let max = -Infinity;
    let hasValues = false;
    return {
      update: (scope) => {
        const values = source.read(scope);
        hasValues ||= values.length > 0;
        for (let i = 0; i < values.length; i++) {
          sketch.add(values[i]);
          min = Math.min(min, values[i]);
          max = Math.max(max, values[i]);
        }
      },
      result: () => (hasValues ? new KLLState(sketch, max, min) : undefined),
    };
  }

  computeMetricFrom(state: KLLState | undefined): KLLMetric {
    return state === undefined
      ? this.toFailureMetric(emptyState(this))
      : kllMetric(
          this.column,
          attempt(() => this.#distribution(state)),
        );
  }

  #distribution({ sketch, globalMin, globalMax }: KLLState): BucketDistribution {
    const count = this.numberOfBuckets;
    const span = globalMax - globalMin;
    const finite = Number.isFinite(globalMin) && Number.isFinite(globalMax);
    const bound = (i: number) => {
      // Recomputing the maximum can round down and exclude it from the final rank.
      if (finite && (i === 0 || i === count)) {
        return i === 0 ? globalMin : globalMax;
      }
      const scaled = span * i;
      if (finite && !Number.isFinite(scaled)) {
        return globalMin * ((count - i) / count) + globalMax * (i / count);
      }
      return globalMin + scaled / count;
    };
    const buckets: BucketValue[] = [];
    let lowValue = bound(0);
    let below = sketch.rankExclusive(lowValue);
    for (let i = 1; i <= count; i++) {
      const highValue = bound(i);
      const upTo = i === count ? sketch.rank(highValue) : sketch.rankExclusive(highValue);
      buckets.push({ lowValue, highValue, count: upTo - below });
      lowValue = highValue;
      below = upTo;
    }
    return new BucketDistribution(
      buckets,
      [sketch.shrinkingFactor, sketch.sketchSize],
      sketch.levels(),
    );
  }

  toFailureMetric(error: unknown): KLLMetric {
    return kllMetric(this.column, failed(error));
  }

  toString(): string {
    const parameters = caseClass(
      'KLLParameters',
      String(this.sketchSize),
      double(this.shrinkingFactor),
      String(this.numberOfBuckets),
    );
    return caseClass(
      'KLLSketch',
      this.column,
      option(this.parameters === undefined ? undefined : parameters),
    );
  }
}
