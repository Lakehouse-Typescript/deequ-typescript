import type { Analyzer } from '../analyzers/analyzer.ts';
import { AnomalyDetector } from '../anomaly/detector.ts';
import type { Anomaly, AnomalyDetectionStrategy } from '../anomaly/strategy.ts';
import { AnalysisBasedConstraint, type Constraint } from '../constraints/constraint.ts';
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
): Constraint<Column> {
  const constraint: Constraint<Column> = {
    analyzer,
    columns: analyzer.columns,
    async evaluate(metrics) {
      let details: string[] = [];
      const assertion = async (value: number) => {
        const anomalies = await findAnomalies(repository, strategy, analyzer, options, value);
        details = anomalies.flatMap(({ detail }) => detail ?? []);
        return anomalies.length === 0;
      };
      const inner = new AnalysisBasedConstraint(analyzer, assertion, { hint: options.hint });
      const result = await inner.evaluate(metrics);
      return details.length === 0
        ? { ...result, constraint }
        : { ...result, constraint, message: `${result.message} ${details.join(' ')}` };
    },
    toString: () => `AnomalyConstraint(${analyzer})`,
  };
  return constraint;
}

/** What makes a new value stand out from the stored ones. */
async function findAnomalies(
  repository: MetricsRepository,
  strategy: AnomalyDetectionStrategy,
  analyzer: Analyzer<any, DoubleMetric, any>,
  { withTagValues = {}, afterDate, beforeDate }: HistoryOptions,
  value: number,
): Promise<Anomaly[]> {
  let query = repository.load().withTagValues(withTagValues).forAnalyzers([analyzer]);
  if (beforeDate !== undefined) {
    query = query.before(beforeDate);
  }
  if (afterDate !== undefined) {
    query = query.after(afterDate);
  }
  const history = [];
  let latest = -Infinity;
  for (const { resultKey, analyzerContext } of await query.get()) {
    const metric = analyzerContext.metric(analyzer);
    if (metric?.success) {
      const time = resultKey.dataSetDate;
      history.push({ resultKey, time, value: metric.value });
      latest = Math.max(latest, time);
    }
  }
  require(
    history.length > 0,
    'There have to be previous results in the MetricsRepository!',
  );
  history.sort((a, b) => compareTags(a.resultKey, b.resultKey));
  const detector = new AnomalyDetector(strategy);
  const { anomalies } = detector.isNewPointAnomalous(history, { time: latest + 1, value });
  return anomalies.map(([, anomaly]) => anomaly);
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
