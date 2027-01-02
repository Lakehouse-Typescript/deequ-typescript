import type { Analyzer, StateLoader, StatePersister } from '../analyzers/analyzer.ts';
import type { AnomalyDetectionStrategy } from '../anomaly/strategy.ts';
import { anomalyConstraint, type HistoryOptions } from '../checks/anomaly.ts';
import { Check, type CheckLevel, type CheckResult, type CheckStatus } from '../checks/check.ts';
import type { HintOptions } from '../constraints/factories.ts';
import type { ColumnPath } from '../data/column-path.ts';
import { Dataset } from '../data/dataset.ts';
import { require } from '../errors.ts';
import type { DoubleMetric, Metric } from '../metrics/metric.ts';
import type { MetricsRepository, ResultKey } from '../repository/repository.ts';
import type { AnalyzerContext } from '../runners/analyzer-context.ts';
import {
  type AggregatedStatesOptions,
  type AnalysisRunOptions,
  AnalysisRunner,
  runAnalyzers,
  saveOrAppend,
} from '../runners/analysis-runner.ts';
import type { SchemaInput } from '../types/schema.ts';
import {
  type AnalyzersApplicability,
  analyzersApplicability,
  type CheckApplicability,
  checkApplicability,
} from './applicability.ts';
import { VerificationResult } from './result.ts';

/** The check that {@link VerificationRunBuilder.addAnomalyCheck} adds, and its history. */
export interface AnomalyCheckConfig extends HistoryOptions, HintOptions {
  /** Default: `'warning'`. */
  readonly level?: CheckLevel;
  readonly description?: string;
}

/** How {@link VerificationSuite.runOnAggregatedStates} runs. */
export interface AggregatedVerificationOptions extends AggregatedStatesOptions {
  /** Analyzers whose metrics are computed in addition to those of the checks. */
  readonly requiredAnalyzers?: readonly Analyzer[];
}

/** Tests data with checks. */
export class VerificationSuite {
  /** Starts a verification of a dataset or an array of rows. */
  onData<Row extends object>(data: Dataset<Row> | Iterable<Row>): VerificationRunBuilder<Row> {
    return new VerificationRunBuilder(Dataset.from(data));
  }

  /** Applies checks to states that were saved before, without reading any data. */
  async runOnAggregatedStates(
    schema: SchemaInput,
    checks: readonly Check<any, any>[],
    stateLoaders: readonly StateLoader[],
    options: AggregatedVerificationOptions = {},
  ): Promise<VerificationResult> {
    const { requiredAnalyzers = [], saveStatesWith, repository } = options;
    const metrics = await AnalysisRunner.runOnAggregatedStates(
      schema,
      analyzersOf(checks, requiredAnalyzers),
      stateLoaders,
      { saveStatesWith, allowMissingStates: options.allowMissingStates },
    );
    const result = await evaluate(checks, metrics);
    await saveOrAppend(metrics, repository, options.saveOrAppendResultsWithKey);
    return result;
  }

  /** Tells whether a check fits the columns of a schema, by trying it on made-up data. */
  isCheckApplicableToData(
    check: Check<any, any>,
    schema: SchemaInput,
  ): Promise<CheckApplicability> {
    return checkApplicability(check, schema);
  }

  /** Tells whether analyzers fit the columns of a schema, by trying them on made-up data. */
  areAnalyzersApplicableToData(
    analyzers: readonly Analyzer[],
    schema: SchemaInput,
  ): Promise<AnalyzersApplicability> {
    return analyzersApplicability(analyzers, schema);
  }
}

function analyzersOf(
  checks: readonly Check<any, any>[],
  required: readonly Analyzer[],
): Analyzer[] {
  const analyzers = new Map<string, Analyzer>();
  function add(analyzer: Analyzer): void {
    if (!analyzers.has(analyzer.key)) {
      analyzers.set(analyzer.key, analyzer);
    }
  }
  required.forEach(add);
  for (const check of checks) {
    check.requiredAnalyzers().forEach(add);
  }
  return [...analyzers.values()];
}

async function evaluate<Row extends object>(
  checks: readonly Check<any, any>[],
  metrics: AnalyzerContext,
): Promise<VerificationResult<Row>> {
  const results = new Map<Check<any, any>, CheckResult>();
  for (const check of checks) {
    results.set(check, await check.evaluate(metrics));
  }
  let overall: CheckStatus = 'success';
  for (const { status } of results.values()) {
    if (status === 'error') {
      overall = 'error';
      break;
    }
    if (status === 'warning') {
      overall = 'warning';
    }
  }
  return new VerificationResult(overall, results, metrics);
}

/** Collects what a verification checks and where it stores the results. */
export class VerificationRunBuilder<Row extends object = any> {
  readonly data: Dataset<Row>;
  readonly #checks: (() => Check<any, any>)[] = [];
  #analyzers: Analyzer[] = [];
  #options: AnalysisRunOptions = {};

  constructor(data: Dataset<Row>) {
    this.data = data;
  }

  #set(options: AnalysisRunOptions): this {
    this.#options = { ...this.#options, ...options };
    return this;
  }

  /**
   * Adds a check, or creates one: `addCheck('error', 'items', (check) => check.isComplete('id'))`.
   */
  addCheck(check: Check<ColumnPath<Row>, any>): this;
  addCheck(
    level: CheckLevel,
    description: string,
    build: (check: Check<ColumnPath<Row>, ColumnPath<Row>>) => Check<ColumnPath<Row>, any>,
  ): this;
  addCheck(
    check: CheckLevel | Check<any, any>,
    description?: string,
    build?: (check: Check<any, any>) => Check<any, any>,
  ): this {
    const added = typeof check === 'string' ? build!(new Check(check, description!)) : check;
    this.#checks.push(() => added);
    return this;
  }

  addChecks(checks: readonly Check<ColumnPath<Row>, any>[]): this {
    checks.forEach((check) => this.addCheck(check));
    return this;
  }

  /** Computes the metric of an analyzer in addition to those of the checks. */
  addRequiredAnalyzer(analyzer: Analyzer<any, Metric, ColumnPath<Row>>): this {
    this.#analyzers.push(analyzer);
    return this;
  }

  addRequiredAnalyzers(analyzers: readonly Analyzer<any, Metric, ColumnPath<Row>>[]): this {
    if (this.#analyzers.length === 0) {
      this.#analyzers = analyzers.slice();
      return this;
    }
    for (const analyzer of analyzers) {
      this.#analyzers.push(analyzer);
    }
    return this;
  }

  /** Merges states of earlier data into the metrics. */
  aggregateWith(
    stateLoader: StateLoader,
    options: { readonly allowMissingStates?: boolean } = {},
  ): this {
    return this.#set({ aggregateWith: stateLoader, allowMissingStates: options.allowMissingStates });
  }

  /** Saves the states of this run. */
  saveStatesWith(statePersister: StatePersister): this {
    return this.#set({ saveStatesWith: statePersister });
  }

  /** The repository to reuse, to save results in and to look for anomalies in. */
  useRepository(repository: MetricsRepository): this {
    return this.#set({ repository });
  }

  /** Takes metrics from the repository where they are stored under the key. */
  reuseExistingResultsForKey(
    resultKey: ResultKey,
    options: { readonly failIfResultsMissing?: boolean } = {},
  ): this {
    return this.#set({ ...options, reuseExistingResultsForKey: resultKey });
  }

  /** Stores the metrics in the repository, next to others that are already under the key. */
  saveOrAppendResult(resultKey: ResultKey): this {
    return this.#set({ saveOrAppendResultsWithKey: resultKey });
  }

  /** Checks that a metric does not stand out from its history in the repository. */
  addAnomalyCheck(
    strategy: AnomalyDetectionStrategy,
    analyzer: Analyzer<any, DoubleMetric, ColumnPath<Row>>,
    config: AnomalyCheckConfig = {},
  ): this {
    const { level = 'warning', description = `Anomaly check for ${analyzer}` } = config;
    this.#checks.push(() => {
      const constraint = anomalyConstraint(this.#repository(), strategy, analyzer, config);
      return new Check<any, any>(level, description, [constraint]);
    });
    return this;
  }

  #repository(): MetricsRepository {
    const { repository } = this.#options;
    require(
      repository !== undefined,
      'Reusing or saving results and anomaly checks need a repository; ' +
        'add one with useRepository()',
    );
    return repository;
  }

  async run(): Promise<VerificationResult<Row>> {
    const { saveOrAppendResultsWithKey, ...options } = this.#options;
    if (options.reuseExistingResultsForKey ?? saveOrAppendResultsWithKey) {
      this.#repository();
    }
    const checks = this.#checks.map((create) => create());
    const metrics = await runAnalyzers(this.data, analyzersOf(checks, this.#analyzers), options);
    // The results are stored last, so that anomaly checks do not find them in the history.
    const result = await evaluate<Row>(checks, metrics);
    await saveOrAppend(metrics, options.repository, saveOrAppendResultsWithKey);
    return result;
  }
}
