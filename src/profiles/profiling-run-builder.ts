import { type KLLParameters, KLLSketch } from '../analyzers/kll-sketch.ts';
import type { ColumnName, Dataset } from '../data/dataset.ts';
import { require } from '../errors.ts';
import type { MetricsRepository, ResultKey } from '../repository/repository.ts';
import type { ColumnProfiles } from './column-profile.ts';
import {
  type ColumnProfilerOptions,
  type PredefinedTypes,
  profileColumns,
} from './column-profiler.ts';

/** Collects which columns a run profiles, how, and where it stores the metrics. */
export abstract class ProfilingRunBuilder<Row extends object = any> {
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

  /** Looks only at the named columns. */
  restrictToColumns(columns: readonly ColumnName<Row>[]): this {
    return this.#set({ restrictToColumns: columns });
  }

  /** Also sketches the distribution of numeric columns, which gives buckets and percentiles. */
  withKLLProfiling(parameters?: KLLParameters): this {
    // The analyzer knows the defaults.
    const { sketchSize, shrinkingFactor, numberOfBuckets } = new KLLSketch('', parameters);
    require(
      Number.isInteger(sketchSize) && sketchSize > 0,
      `The sketch size has to be a positive integer, but is ${sketchSize}`,
    );
    require(
      shrinkingFactor > 0 && shrinkingFactor <= 1,
      `The shrinking factor has to be above 0 and at most 1, but is ${shrinkingFactor}`,
    );
    require(
      Number.isInteger(numberOfBuckets) && numberOfBuckets >= 1 && numberOfBuckets <= 100,
      `The number of buckets has to be an integer from 1 to 100, but is ${numberOfBuckets}`,
    );
    return this.#set({ kllProfiling: true, kllParameters: parameters });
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

  /** Profiles the columns of some data with the options of this run. */
  protected async profile(data: Dataset<Row>): Promise<ColumnProfiles<ColumnName<Row>>> {
    const { repository, reuseExistingResultsForKey, saveOrAppendResultsWithKey } = this.#options;
    require(
      repository !== undefined ||
        (reuseExistingResultsForKey === undefined && saveOrAppendResultsWithKey === undefined),
      'Results can only be reused or saved with a repository; add one with useRepository()',
    );
    return profileColumns(data, this.#options);
  }
}
