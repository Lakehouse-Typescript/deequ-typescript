import type { Analyzer } from '../analyzers/analyzer.ts';
import { AnomalyDetector } from '../anomaly/detector.ts';
import type { AnomalyDetectionStrategy } from '../anomaly/strategy.ts';
import { AnalysisBasedConstraint } from '../constraints/constraint.ts';
import type { HintOptions } from '../constraints/factories.ts';
import { require } from '../errors.ts';
import type { DoubleMetric } from '../metrics/metric.ts';
import type { MetricsRepository, ResultKey } from '../repository/repository.ts';

/** Which stored results count as the history of a metric. */
export interface HistoryOptions {
  /** Only results that have all of these tags. */
  readonly withTagValues?: Readonly<Record<string, string>>;
  /** Only results from this time on, in milliseconds. */
  readonly afterDate?: number;
  /** Only results up to this time, in milliseconds. */
  readonly beforeDate?: number;
}

/** Asserts that a metric does not stand out from its history in a repository. */
export function anomalyConstraint<Column extends string>(
  repository: MetricsRepository,
  strategy: AnomalyDetectionStrategy,
  analyzer: Analyzer<any, DoubleMetric, Column>,
  options: HistoryOptions & HintOptions = {},
): AnalysisBasedConstraint<number, number, Column> {
  return new AnalysisBasedConstraint(
    analyzer,
    (value) => isNewestPointNonAnomalous(repository, strategy, analyzer, options, value),
    { name: `AnomalyConstraint(${analyzer})`, hint: options.hint },
  );
}

async function isNewestPointNonAnomalous(
  repository: MetricsRepository,
  strategy: AnomalyDetectionStrategy,
  analyzer: Analyzer<any, DoubleMetric, any>,
  { withTagValues = {}, afterDate, beforeDate }: HistoryOptions,
  value: number,
): Promise<boolean> {
  let query = repository.load().withTagValues(withTagValues).forAnalyzers([analyzer]);
  if (beforeDate !== undefined) {
    query = query.before(beforeDate);
  }
  if (afterDate !== undefined) {
    query = query.after(afterDate);
  }
  const results = await query.get();
  require(
    results.length > 0,
    'There have to be previous results in the MetricsRepository!',
  );
  const history = results
    .toSorted((a, b) => compareTags(a.resultKey, b.resultKey))
    .map(({ resultKey, analyzerContext }) => ({
      time: resultKey.dataSetDate,
      value: analyzerContext.metric(analyzer)?.value,
    }));
  const time = Math.max(...results.map(({ resultKey }) => resultKey.dataSetDate)) + 1;
  const detector = new AnomalyDetector(strategy);
  return detector.isNewPointAnomalous(history, { time, value }).anomalies.length === 0;
}

/** Results of the same time are ordered by the values of their tags. */
function compareTags(a: ResultKey, b: ResultKey): number {
  const [left, right] = [a, b].map(({ tags = {} }) => Object.values(tags));
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] !== right[i]) {
      return left[i] < right[i] ? -1 : 1;
    }
  }
  return left.length - right.length;
}
