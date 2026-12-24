import type { Analyzer } from '../analyzers/analyzer.ts';
import type { AnalyzerContext, MetricRow } from '../runners/analyzer-context.ts';
import { JsonDouble, writeJson } from './json.ts';

/** Under what results are stored: a point in time and any number of tags. */
export interface ResultKey {
  /** Milliseconds since 1970, such as `Date.now()`. */
  readonly dataSetDate: number;
  readonly tags?: Readonly<Record<string, string>>;
}

/** The metrics that were stored under one key. */
export interface AnalysisResult {
  readonly resultKey: ResultKey;
  readonly analyzerContext: AnalyzerContext;
}

/** Stores metrics over time. */
export interface MetricsRepository {
  /** Stores the successful metrics under a key and replaces what was stored there. */
  save(resultKey: ResultKey, analyzerContext: AnalyzerContext): void | Promise<void>;
  /**
   * Adds metrics to the ones that are stored under a key. Runs use it when it exists; otherwise
   * they load, merge and save, during which another run may save as well.
   */
  append?(resultKey: ResultKey, analyzerContext: AnalyzerContext): void | Promise<void>;
  loadByKey(
    resultKey: ResultKey,
  ): AnalyzerContext | undefined | Promise<AnalyzerContext | undefined>;
  /** Starts a query over all results. */
  load(): MetricsRepositoryMultipleResultsLoader;
}

/** What a {@link MetricsRepositoryMultipleResultsLoader} looks for. */
export interface ResultsQuery {
  readonly tagValues?: Readonly<Record<string, string>>;
  readonly analyzers?: readonly Analyzer[];
  readonly after?: number;
  readonly before?: number;
}

/** A row of {@link MetricsRepositoryMultipleResultsLoader.getSuccessMetricsAsRows}. */
export type ResultRow = MetricRow & {
  readonly dataset_date: number;
  /** The tags of the result, in lower case and without special characters. */
  readonly [tag: string]: string | number | null;
};

/** Selects stored results. Every method returns a new query. */
export class MetricsRepositoryMultipleResultsLoader {
  readonly #load: () => Iterable<AnalysisResult> | Promise<Iterable<AnalysisResult>>;
  readonly #query: ResultsQuery;

  constructor(
    load: () => Iterable<AnalysisResult> | Promise<Iterable<AnalysisResult>>,
    query: ResultsQuery = {},
  ) {
    this.#load = load;
    this.#query = query;
  }

  #with(query: ResultsQuery): MetricsRepositoryMultipleResultsLoader {
    return new MetricsRepositoryMultipleResultsLoader(this.#load, { ...this.#query, ...query });
  }

  /** Only results that have all the given tags. */
  withTagValues(
    tagValues: Readonly<Record<string, string>>,
  ): MetricsRepositoryMultipleResultsLoader {
    return this.#with({ tagValues });
  }

  /** Only the metrics of the given analyzers. */
  forAnalyzers(analyzers: readonly Analyzer[]): MetricsRepositoryMultipleResultsLoader {
    return this.#with({ analyzers });
  }

  /** Only results from this time on. */
  after(dateTime: number): MetricsRepositoryMultipleResultsLoader {
    return this.#with({ after: dateTime });
  }

  /** Only results up to and including this time. */
  before(dateTime: number): MetricsRepositoryMultipleResultsLoader {
    return this.#with({ before: dateTime });
  }

  async get(): Promise<AnalysisResult[]> {
    const { tagValues = {}, analyzers, after = -Infinity, before = Infinity } = this.#query;
    const keys = analyzers && new Set(analyzers.map((analyzer) => analyzer.key));
    return [...(await this.#load())]
      .filter(({ resultKey: { dataSetDate, tags = {} } }) => {
        const hasTags = Object.entries(tagValues).every(([name, value]) => tags[name] === value);
        return after <= dataSetDate && dataSetDate <= before && hasTags;
      })
      .map(({ resultKey, analyzerContext }) => ({
        resultKey,
        analyzerContext: keys
          ? analyzerContext.filter((analyzer) => keys.has(analyzer.key))
          : analyzerContext,
      }));
  }

  /**
   * All selected metrics that have a value as flat rows, with the date and the tags of their
   * result. `withTags` limits the tags; by default all are included.
   */
  async getSuccessMetricsAsRows(withTags: readonly string[] = []): Promise<ResultRow[]> {
    const rows = (await this.get()).flatMap((result) => resultRows(result, withTags));
    const names = new Set(rows.flatMap((row) => Object.keys(row)));
    return rows.map((row) => {
      const complete: Record<string, string | number | null> = {};
      for (const name of names) {
        complete[name] = row[name] ?? null;
      }
      return complete as ResultRow;
    });
  }

  /** The rows of {@link getSuccessMetricsAsRows} as JSON. */
  async getSuccessMetricsAsJson(withTags: readonly string[] = []): Promise<string> {
    const rows = await this.getSuccessMetricsAsRows(withTags);
    return writeJson(
      rows.map((row) => ({
        ...row,
        value: Number.isFinite(row.value) ? new JsonDouble(row.value) : null,
      })),
    );
  }
}

function resultRows(
  { resultKey, analyzerContext }: AnalysisResult,
  withTags: readonly string[],
): ResultRow[] {
  return analyzerContext.successMetricsAsRows().map((metric) => {
    const row: Record<string, string | number> = {
      ...metric,
      dataset_date: resultKey.dataSetDate,
    };
    for (const [tag, value] of Object.entries(resultKey.tags ?? {})) {
      if (withTags.length === 0 || withTags.includes(tag)) {
        const name = tag.replace(/[^\p{L}\p{N}_]/gu, '').toLowerCase();
        row[freeName(row, name)] = value;
      }
    }
    return row as unknown as ResultRow;
  });
}

function freeName(row: Readonly<Record<string, unknown>>, name: string): string {
  let free = name;
  for (let i = 2; Object.hasOwn(row, free); i++) {
    free = `${name}_${i}`;
  }
  return free;
}

/** A text that is the same for equal keys. */
export function resultKeyText({ dataSetDate, tags = {} }: ResultKey): string {
  return JSON.stringify([dataSetDate, Object.entries(tags).sort(([a], [b]) => (a < b ? -1 : 1))]);
}

/** Leaves out the metrics without a value, which repositories do not store. */
export function onlySuccessful(analyzerContext: AnalyzerContext): AnalyzerContext {
  return analyzerContext.filter((_, metric) => metric.success);
}

/** Keeps results in memory. */
export class InMemoryMetricsRepository implements MetricsRepository {
  readonly #results = new Map<string, AnalysisResult>();

  save(resultKey: ResultKey, analyzerContext: AnalyzerContext): void {
    this.#results.set(resultKeyText(resultKey), {
      resultKey,
      analyzerContext: onlySuccessful(analyzerContext),
    });
  }

  append(resultKey: ResultKey, analyzerContext: AnalyzerContext): void {
    const current = this.loadByKey(resultKey);
    this.save(resultKey, current?.merge(analyzerContext) ?? analyzerContext);
  }

  loadByKey(resultKey: ResultKey): AnalyzerContext | undefined {
    return this.#results.get(resultKeyText(resultKey))?.analyzerContext;
  }

  load(): MetricsRepositoryMultipleResultsLoader {
    return new MetricsRepositoryMultipleResultsLoader(() => this.#results.values());
  }
}
