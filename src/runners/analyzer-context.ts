import type { Analyzer } from '../analyzers/analyzer.ts';
import type { Entity, Metric } from '../metrics/metric.ts';
import { INSPECT, inspected } from '../inspect.ts';
import { JsonDouble, writeJson } from '../repository/json.ts';

/** A successful metric as a flat record, such as for a table. */
export interface MetricRow {
  readonly entity: Entity;
  readonly instance: string;
  /** The name of the metric, followed by the `where` condition of the analyzer if it has one. */
  readonly name: string;
  readonly value: number;
}

/** A metric that could not be computed as a flat record. */
export interface FailedMetricRow {
  readonly entity: Entity;
  readonly instance: string;
  readonly name: string;
  /** Why there is no value. */
  readonly error: string;
}

/** The metrics of an analysis run, by the analyzers that computed them. */
export class AnalyzerContext {
  static readonly empty = new AnalyzerContext([]);

  readonly #entries = new Map<string, readonly [Analyzer, Metric]>();

  constructor(metrics: Iterable<readonly [Analyzer, Metric]>) {
    for (const entry of metrics) {
      this.#entries.set(entry[0].key, entry);
    }
  }

  /** Analyzers with their metrics. */
  get entries(): (readonly [Analyzer, Metric])[] {
    return [...this.#entries.values()];
  }

  get allMetrics(): Metric[] {
    return this.entries.map(([, metric]) => metric);
  }

  get analyzers(): Analyzer[] {
    return this.entries.map(([analyzer]) => analyzer);
  }

  /** The metric of an analyzer, which may be another object with the same settings. */
  metric<M extends Metric>(analyzer: Analyzer<any, M, any>): M | undefined {
    return this.#entries.get(analyzer.key)?.[1] as M | undefined;
  }

  has(analyzer: Analyzer): boolean {
    return this.#entries.has(analyzer.key);
  }

  /** The metrics of both; those of `other` win where both have one. */
  merge(other: AnalyzerContext): AnalyzerContext {
    return new AnalyzerContext([...this.entries, ...other.entries]);
  }

  /** Keeps the metrics that a condition holds for. */
  filter(condition: (analyzer: Analyzer, metric: Metric) => boolean): AnalyzerContext {
    return new AnalyzerContext(this.entries.filter(([a, metric]) => condition(a, metric)));
  }

  /** The metrics that have a value, one row for each number, optionally of some analyzers only. */
  successMetricsAsRows(forAnalyzers: readonly Analyzer[] = []): MetricRow[] {
    const keys = new Set(forAnalyzers.map((analyzer) => analyzer.key));
    return this.entries
      .filter(([analyzer, metric]) => metric.success && (keys.size === 0 || keys.has(analyzer.key)))
      .flatMap(([analyzer, metric]) => rowsOf(analyzer, metric));
  }

  /** The metrics as plain values: a row for each number, and one for each failed metric. */
  toJSON(): (MetricRow | FailedMetricRow)[] {
    return this.entries.flatMap(([analyzer, metric]): (MetricRow | FailedMetricRow)[] =>
      metric.success
        ? rowsOf(analyzer, metric)
        : [
            {
              entity: metric.entity,
              instance: metric.instance,
              name: nameOf(analyzer, metric.name),
              error: metric.error.message,
            },
          ],
    );
  }

  /** @internal */
  [INSPECT](_depth: number, options: object, inspect: (value: unknown) => string): string {
    return inspected(this, options, inspect);
  }

  /** The rows of {@link successMetricsAsRows} as JSON. */
  successMetricsAsJson(forAnalyzers: readonly Analyzer[] = []): string {
    return writeJson(
      this.successMetricsAsRows(forAnalyzers).map((row) => ({
        ...row,
        value: Number.isFinite(row.value) ? new JsonDouble(row.value) : null,
      })),
    );
  }
}

function rowsOf(analyzer: Analyzer, metric: Metric): MetricRow[] {
  return metric.flatten().map((flat) => ({
    entity: flat.entity,
    instance: flat.instance,
    name: nameOf(analyzer, flat.name),
    value: flat.get(),
  }));
}

function nameOf({ where }: Analyzer, name: string): string {
  return where === undefined ? name : `${name} (where: ${where})`;
}
