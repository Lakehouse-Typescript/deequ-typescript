import {
  type Analyzer,
  type CalculateOptions,
  type Scan,
  ScanPool,
  ScanShareableAnalyzer,
  type StateLoader,
  type StatePersister,
} from '../analyzers/analyzer.ts';
import type { FrequenciesAndNumRows } from '../analyzers/frequencies.ts';
import { FrequencyBasedAnalyzer } from '../analyzers/grouping.ts';
import { SchemaAnalyzer } from '../analyzers/columns.ts';
import { list } from '../analyzers/scala-text.ts';
import type { ColumnPath } from '../data/column-path.ts';
import { Dataset } from '../data/dataset.ts';
import { DeequError, require } from '../errors.ts';
import type { Metric } from '../metrics/metric.ts';
import type { MetricsRepository, ResultKey } from '../repository/repository.ts';
import { Scope } from '../sql/expression.ts';
import { InMemoryStateProvider } from '../states/in-memory.ts';
import { Schema, type SchemaInput } from '../types/schema.ts';
import { AnalyzerContext } from './analyzer-context.ts';

export interface AnalysisRunOptions extends CalculateOptions {
  /** When merging prior data, allow a subset of the requested states. */
  readonly allowMissingStates?: boolean;
  readonly repository?: MetricsRepository;
  /** Takes the metrics that are stored under this key instead of computing them again. */
  readonly reuseExistingResultsForKey?: ResultKey;
  /** Throws when a metric is not stored under that key, instead of computing it. */
  readonly failIfResultsMissing?: boolean;
  /** Adds the results to what is stored under this key. */
  readonly saveOrAppendResultsWithKey?: ResultKey;
}

/** How {@link AnalysisRunner.runOnAggregatedStates} runs. */
export interface AggregatedStatesOptions {
  /** Receives the merged states. */
  readonly saveStatesWith?: StatePersister;
  readonly repository?: MetricsRepository;
  /** Adds the results to what the repository has stored under this key. */
  readonly saveOrAppendResultsWithKey?: ResultKey;
  /**
   * Allows individual states to be missing. Otherwise every loader must supply each
   * requested state, including one per group of analyzers that share frequencies.
   */
  readonly allowMissingStates?: boolean;
}

/** Computes the metrics of analyzers, with as few passes over the data as possible. */
export async function runAnalyzers(
  data: Dataset<any>,
  analyzers: readonly Analyzer[],
  options: AnalysisRunOptions = {},
): Promise<AnalyzerContext> {
  if (analyzers.length === 0) {
    return AnalyzerContext.empty;
  }
  requireDistinct(analyzers);
  const { repository, reuseExistingResultsForKey: reuseKey } = options;
  const previous =
    (reuseKey === undefined ? undefined : await repository?.loadByKey(reuseKey)) ??
    AnalyzerContext.empty;
  const missing = analyzers.filter((analyzer) => !previous.has(analyzer));
  if (options.failIfResultsMissing && missing.length > 0) {
    throw new DeequError(
      'REUSING_NOT_POSSIBLE_RESULTS_MISSING',
      'Could not find all necessary results in the MetricsRepository, the calculation of ' +
        `the metrics for these analyzers would be needed: ${missing.join(', ')}`,
    );
  }

  const metrics = new Map<Analyzer, Metric>();
  const passed = splitOffFailures(missing, data.schema, metrics);
  if (options.aggregateWith && !options.allowMissingStates) {
    const aggregateWith = await incrementalStates(passed, options.aggregateWith);
    options = { ...options, aggregateWith };
  }
  await runScans(
    data,
    passed.filter((analyzer) => analyzer instanceof ScanShareableAnalyzer),
    options,
    metrics,
  );
  for (const analyzer of passed) {
    if (!metrics.has(analyzer)) {
      metrics.set(analyzer, await analyzer.calculate(data, options));
    }
  }
  const computed = missing.map((analyzer) => [analyzer, metrics.get(analyzer)!] as const);
  const result = previous.merge(new AnalyzerContext(computed));
  await saveOrAppend(result, repository, options.saveOrAppendResultsWithKey);
  return result;
}

function requireDistinct(analyzers: readonly Analyzer[]): void {
  const seen = new Set<string>();
  const duplicates = new Map<string, Analyzer>();
  for (const analyzer of analyzers) {
    if (seen.has(analyzer.key)) {
      duplicates.set(analyzer.key, analyzer);
    }
    seen.add(analyzer.key);
  }
  require(
    duplicates.size === 0,
    `Duplicate analyzers found: ${list([...duplicates.values()].map(String))}`,
  );
}

/** Stores a failed metric for analyzers that do not fit the columns and returns the others. */
function splitOffFailures(
  analyzers: readonly Analyzer[],
  schema: Schema,
  metrics: Map<Analyzer, Metric>,
): Analyzer[] {
  return analyzers.filter((analyzer) => {
    try {
      analyzer.preconditions().forEach((check) => check(schema));
      return true;
    } catch (error) {
      metrics.set(analyzer, analyzer.toFailureMetric(error));
      return false;
    }
  });
}

/** Reads the data once for all analyzers. An error in one of them leaves the others alone. */
async function runScans(
  data: Dataset<any>,
  analyzers: readonly ScanShareableAnalyzer[],
  options: CalculateOptions,
  metrics: Map<Analyzer, Metric>,
): Promise<void> {
  const source = data.readingUsedColumns();
  const pool = new ScanPool();
  const scans = new Map<ScanShareableAnalyzer, Scan<unknown>>();
  const attempt = (analyzer: ScanShareableAnalyzer, action: () => void) => {
    try {
      action();
    } catch (error) {
      metrics.set(analyzer, analyzer.toFailureMetric(error));
      scans.delete(analyzer);
    }
  };
  for (const analyzer of analyzers) {
    attempt(analyzer, () => scans.set(analyzer, analyzer.scan(source, pool)));
  }
  if (scans.size === 0) {
    return;
  }
  try {
    for await (const batch of source.batches()) {
      const scope = new Scope(batch);
      for (const [analyzer, scan] of scans) {
        attempt(analyzer, () => scan.update(scope));
      }
    }
  } catch (error) {
    failAll(scans.keys(), error, metrics);
    return;
  }

  const groupings = groupBy(
    [...scans.keys()].filter((analyzer) => analyzer instanceof FrequencyBasedAnalyzer),
    (analyzer) => analyzer.grouping,
  );
  for (const group of groupings.values()) {
    await finishGrouping(group, () => scans.get(group[0])!.result(), options, metrics);
  }
  for (const [analyzer, scan] of scans) {
    if (!metrics.has(analyzer)) {
      try {
        metrics.set(analyzer, await analyzer.calculateMetric(scan.result(), options));
      } catch (error) {
        metrics.set(analyzer, analyzer.toFailureMetric(error));
      }
    }
  }
}

function groupBy<Item>(
  items: readonly Item[],
  key: (item: Item) => string,
): Map<string, Item[]> {
  const groups = new Map<string, Item[]>();
  for (const item of items) {
    const group = groups.get(key(item));
    if (group === undefined) {
      groups.set(key(item), [item]);
    } else {
      group.push(item);
    }
  }
  return groups;
}

/** Computes the metrics of analyzers that share the frequencies of the same columns. */
async function finishGrouping(
  group: readonly FrequencyBasedAnalyzer[],
  result: () => unknown,
  { aggregateWith, saveStatesWith }: CalculateOptions,
  metrics: Map<Analyzer, Metric>,
): Promise<void> {
  try {
    let state = result() as FrequenciesAndNumRows;
    const loaded = aggregateWith && (await loadState(group, aggregateWith));
    if (loaded !== undefined) {
      state = state.sum(loaded);
    }
    await persistAll(group, state, saveStatesWith);
    computeAll(group, state, metrics);
  } catch (error) {
    failAll(group, error, metrics);
  }
}

function failAll(
  analyzers: Iterable<Analyzer>,
  error: unknown,
  metrics: Map<Analyzer, Metric>,
): void {
  for (const analyzer of analyzers) {
    metrics.set(analyzer, analyzer.toFailureMetric(error));
  }
}

function computeAll(
  group: readonly Analyzer[],
  state: unknown,
  metrics: Map<Analyzer, Metric>,
): void {
  for (const analyzer of group) {
    try {
      metrics.set(analyzer, analyzer.computeMetricFrom(state));
    } catch (error) {
      metrics.set(analyzer, analyzer.toFailureMetric(error));
    }
  }
}

/** Stores a shared state under each of its analyzers, so that later runs can ask for any of them. */
async function persistAll<S>(
  group: readonly Analyzer<S>[],
  state: S,
  persister: StatePersister | undefined,
): Promise<void> {
  if (persister !== undefined) {
    for (const analyzer of group) {
      await persister.persist(analyzer, state);
    }
  }
}

/** Finds a state under whichever of the analyzers that share it it was stored. */
async function loadState<S>(
  group: readonly Analyzer<S>[],
  loader: StateLoader,
): Promise<S | undefined> {
  for (const analyzer of group) {
    const state = await loader.load<S>(analyzer);
    if (state !== undefined) {
      return state;
    }
  }
  return undefined;
}

function stateGroups(passed: readonly Analyzer[]): Analyzer[][] {
  const groupings = groupBy(
    passed.filter((analyzer) => analyzer instanceof FrequencyBasedAnalyzer),
    (analyzer) => analyzer.grouping,
  );
  const others = passed.filter(
    (analyzer) =>
      !(analyzer instanceof FrequencyBasedAnalyzer) && !(analyzer instanceof SchemaAnalyzer),
  );
  return [...groupings.values(), ...others.map((analyzer) => [analyzer])];
}

/** Read once, before a run can overwrite the provider it is also reading. */
async function incrementalStates(analyzers: readonly Analyzer[], loader: StateLoader): Promise<StateLoader> {
  const groups = stateGroups(analyzers);
  if (groups.length < 2) return loader;

  const saved = new InMemoryStateProvider();
  const missing: Analyzer[] = [];
  for (const group of groups) {
    const state = await loadState(group, loader);
    if (state === undefined) {
      missing.push(group[0]);
    } else {
      for (const analyzer of group) saved.persist(analyzer, state);
    }
  }
  // An empty provider starts a new series. Partial history would give the
  // metrics different starting points within the same run.
  if (missing.length > 0 && missing.length < groups.length) {
    throw new DeequError(
      'MISSING_STATES',
      `Missing historical state for ${missing.join(', ')}. ` +
        'Set allowMissingStates to use partial history.',
    );
  }
  return saved;
}

/** Stores results next to those that are already under the key. */
export async function saveOrAppend(
  results: AnalyzerContext,
  repository: MetricsRepository | undefined,
  key: ResultKey | undefined,
): Promise<void> {
  if (repository === undefined || key === undefined) {
    return;
  }
  if (repository.append !== undefined) {
    await repository.append(key, results);
  } else {
    const current = (await repository.loadByKey(key)) ?? AnalyzerContext.empty;
    await repository.save(key, current.merge(results));
  }
}

/** Computes metrics from states that were saved before, without reading any data. */
async function runOnStates(
  schema: Schema,
  analyzers: readonly Analyzer[],
  stateLoaders: readonly StateLoader[],
  options: AggregatedStatesOptions,
): Promise<AnalyzerContext> {
  if (analyzers.length === 0 || stateLoaders.length === 0) {
    return AnalyzerContext.empty;
  }
  const { saveStatesWith, repository, saveOrAppendResultsWithKey } = options;
  const pending = new Map<readonly Analyzer[], unknown>();
  const metrics = new Map<Analyzer, Metric>();
  const passed = splitOffFailures(analyzers, schema, metrics);
  for (const analyzer of passed) {
    if (analyzer instanceof SchemaAnalyzer) {
      metrics.set(analyzer, analyzer.computeMetricFrom(schema));
    }
  }
  for (const group of stateGroups(passed)) {
    try {
      const state = await mergeStates(stateLoaders, group, options.allowMissingStates);
      if (state !== undefined) {
        if (saveStatesWith) pending.set(group, state);
        computeAll(group, state, metrics);
      }
    } catch (error) {
      if (error instanceof DeequError && error.code === 'MISSING_STATES') throw error;
      failAll(group, error, metrics);
    }
  }
  // A later group may still reveal an incomplete partition.
  for (const [group, state] of pending) {
    try {
      await persistAll(group, state, saveStatesWith);
    } catch (error) {
      failAll(group, error, metrics);
    }
  }
  const results = new AnalyzerContext(
    analyzers
      .filter((analyzer) => metrics.has(analyzer))
      .map((analyzer) => [analyzer, metrics.get(analyzer)!] as const),
  );
  await saveOrAppend(results, repository, saveOrAppendResultsWithKey);
  return results;
}

async function mergeStates<S>(
  loaders: readonly StateLoader[],
  group: readonly Analyzer<S>[],
  allowMissing = false,
): Promise<S | undefined> {
  let merged: S | undefined;
  for (const [index, loader] of loaders.entries()) {
    const state = await loadState(group, loader);
    if (state !== undefined) {
      merged = merged === undefined ? state : group[0].mergeStates(merged, state);
    } else if (!allowMissing) {
      throw new DeequError(
        'MISSING_STATES',
        `State loader ${index + 1} of ${loaders.length} has no state for ${group.join(', ')}. ` +
          'Set allowMissingStates to go on with the states of the others.',
      );
    }
  }
  return merged;
}

/** Entry point to compute metrics without checks. */
export const AnalysisRunner = {
  /** Starts an analysis of a dataset or an array of rows. */
  onData<Row extends object>(data: Dataset<Row> | Iterable<Row>): AnalysisRunBuilder<Row> {
    return new AnalysisRunBuilder(Dataset.from(data));
  },

  /** Merges states that were saved earlier and computes the metrics of all of their data. */
  runOnAggregatedStates(
    schema: SchemaInput,
    analyzers: readonly Analyzer[],
    stateLoaders: readonly StateLoader[],
    options: AggregatedStatesOptions = {},
  ): Promise<AnalyzerContext> {
    return runOnStates(Schema.from(schema), analyzers, stateLoaders, options);
  },
};

/** Collects what a run computes and where it stores the results. */
export class AnalysisRunBuilder<Row extends object = any> {
  readonly data: Dataset<Row>;
  #analyzers: Analyzer[] = [];
  #options: AnalysisRunOptions = {};

  constructor(data: Dataset<Row>) {
    this.data = data;
  }

  #set(options: AnalysisRunOptions): this {
    this.#options = { ...this.#options, ...options };
    return this;
  }

  addAnalyzer(analyzer: Analyzer<any, Metric, ColumnPath<Row>>): this {
    this.#analyzers.push(analyzer);
    return this;
  }

  addAnalyzers(analyzers: readonly Analyzer<any, Metric, ColumnPath<Row>>[]): this {
    if (this.#analyzers.length === 0) {
      this.#analyzers = analyzers.slice();
      return this;
    }
    for (const analyzer of analyzers) {
      this.#analyzers.push(analyzer);
    }
    return this;
  }

  /** Merges states of earlier data into the results. */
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

  /** The repository for {@link reuseExistingResultsForKey} and {@link saveOrAppendResult}. */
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

  async run(): Promise<AnalyzerContext> {
    const { repository, reuseExistingResultsForKey, saveOrAppendResultsWithKey } = this.#options;
    require(
      repository !== undefined ||
        (reuseExistingResultsForKey === undefined && saveOrAppendResultsWithKey === undefined),
      'Results can only be reused or saved with a repository; add one with useRepository()',
    );
    return runAnalyzers(this.data, this.#analyzers, this.#options);
  }
}
