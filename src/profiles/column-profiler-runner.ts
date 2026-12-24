import type { KLLParameters } from '../analyzers/kll-sketch.ts';
import { type ColumnName, Dataset } from '../data/dataset.ts';
import { require } from '../errors.ts';
import type { MetricsRepository, ResultKey } from '../repository/repository.ts';
import type { ColumnProfiles } from './column-profile.ts';
import {
  ColumnProfiler,
  type ColumnProfilerOptions,
  type PredefinedTypes,
} from './column-profiler.ts';

/** Finds out what the columns of a dataset look like. */
export class ColumnProfilerRunner {
  /** Starts a profiling run of a dataset or an array of rows. */
  onData<Row extends object>(data: Dataset<Row> | Iterable<Row>): ColumnProfilerRunBuilder<Row> {
    return new ColumnProfilerRunBuilder(Dataset.from(data));
  }
}

/** Collects what a run profiles and where it stores the results. */
export class ColumnProfilerRunBuilder<Row extends object = any> {
  readonly data: Dataset<Row>;
  #options: ColumnProfilerOptions<ColumnName<Row>> = {};

  constructor(data: Dataset<Row>) {
    this.data = data;
  }

  #set(options: ColumnProfilerOptions<ColumnName<Row>>): this {
    this.#options = { ...this.#options, ...options };
    return this;
  }

  /** Computes histograms of columns with at most this many distinct values. Default: 120. */
  withLowCardinalityHistogramThreshold(threshold: number): this {
    return this.#set({ lowCardinalityHistogramThreshold: threshold });
  }

  /** Profiles only the named columns. */
  restrictToColumns(columns: readonly ColumnName<Row>[]): this {
    return this.#set({ restrictToColumns: columns });
  }

  /** Also sketches the distribution of numeric columns, which gives percentiles. */
  withKLLProfiling(): this {
    return this.#set({ kllProfiling: true });
  }

  /** The size and precision of the sketches of {@link withKLLProfiling}. */
  setKLLParameters(parameters: KLLParameters | undefined): this {
    return this.#set({ kllParameters: parameters });
  }

  /** Takes the types of some columns for granted instead of looking at their values. */
  setPredefinedTypes(types: PredefinedTypes<ColumnName<Row>>): this {
    return this.#set({ predefinedTypes: types });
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

  async run(): Promise<ColumnProfiles<ColumnName<Row>>> {
    const { repository, reuseExistingResultsForKey, saveOrAppendResultsWithKey } = this.#options;
    require(
      repository !== undefined ||
        (reuseExistingResultsForKey === undefined && saveOrAppendResultsWithKey === undefined),
      'Results can only be reused or saved with a repository; add one with useRepository()',
    );
    return ColumnProfiler.profile(this.data, this.#options);
  }
}
