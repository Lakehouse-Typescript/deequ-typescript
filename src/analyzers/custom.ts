import type { Dataset } from '../data/dataset.ts';
import {
  type AttributeDoubleMetric,
  attributeDoubleMetric,
  failed,
  succeeded,
} from '../metrics/metric.ts';
import { DeequError, messageOf } from '../errors.ts';
import { Analyzer } from './analyzer.ts';
import { caseClass, identity } from './scala-text.ts';
import type { DoubleValuedState } from './state.ts';

/** Counts by name, of which each is reported as a share of the total. */
export class AggregatedMetricState implements DoubleValuedState<AggregatedMetricState> {
  readonly counts: ReadonlyMap<string, number>;
  readonly total: number;

  constructor(counts: ReadonlyMap<string, number> | Record<string, number>, total: number) {
    this.counts = counts instanceof Map ? counts : new Map(Object.entries(counts));
    this.total = total;
  }

  sum(other: AggregatedMetricState): AggregatedMetricState {
    const counts = new Map(this.counts);
    other.counts.forEach((count, name) => counts.set(name, (counts.get(name) ?? 0) + count));
    return new AggregatedMetricState(counts, this.total + other.total);
  }

  metricValue(): number {
    return [...this.counts.values()].reduce((a, b) => a + b, 0) / this.total;
  }
}

/** Computes several shares with a function of your own. */
export class CustomAggregator<Row extends object = any> extends Analyzer<
  AggregatedMetricState,
  AttributeDoubleMetric,
  never
> {
  readonly aggregatorFunction: (
    data: Dataset<Row>,
  ) => AggregatedMetricState | Promise<AggregatedMetricState>;
  readonly metricName: string;
  readonly instance: string;
  readonly columns = [];

  constructor(
    aggregatorFunction: (
      data: Dataset<Row>,
    ) => AggregatedMetricState | Promise<AggregatedMetricState>,
    metricName: string,
    instance = 'Dataset',
  ) {
    super();
    this.aggregatorFunction = aggregatorFunction;
    this.metricName = metricName;
    this.instance = instance;
  }

  async computeStateFrom(data: Dataset<any>): Promise<AggregatedMetricState> {
    try {
      return await this.aggregatorFunction(data);
    } catch (cause) {
      const message = `Metric computation failed: ${messageOf(cause)}`;
      throw new DeequError('METRIC_CALCULATION', message, { cause });
    }
  }

  computeMetricFrom(state: AggregatedMetricState | undefined): AttributeDoubleMetric {
    if (state === undefined) {
      return this.toFailureMetric(
        new DeequError('METRIC_CALCULATION', 'Metric computation failed'),
      );
    }
    const shares = new Map([...state.counts].map(([name, count]) => [name, count / state.total]));
    return attributeDoubleMetric('Column', this.metricName, this.instance, succeeded(shares));
  }

  toFailureMetric(error: unknown): AttributeDoubleMetric {
    return attributeDoubleMetric('Column', this.metricName, this.instance, failed(error));
  }

  toString(): string {
    return caseClass('CustomAggregator', '<function1>', this.metricName, this.instance);
  }

  override get key(): string {
    return `${this}${identity(this.aggregatorFunction)}`;
  }
}
