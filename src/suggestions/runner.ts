import { Check } from '../checks/check.ts';
import { type ColumnName, Dataset } from '../data/dataset.ts';
import { require } from '../errors.ts';
import {
  ColumnProfiler,
  type ColumnProfilerOptions,
  type PredefinedTypes,
} from '../profiles/column-profiler.ts';
import type { MetricsRepository, ResultKey } from '../repository/repository.ts';
import { VerificationSuite } from '../verification/suite.ts';
import { ConstraintSuggestionResult } from './result.ts';
import type { ConstraintRule, ConstraintSuggestion } from './rules.ts';

/** Looks at a dataset and suggests constraints for it. */
export class ConstraintSuggestionRunner {
  /** Starts a run on a dataset or an array of rows. */
  onData<Row extends object>(
    data: Dataset<Row> | Iterable<Row>,
  ): ConstraintSuggestionRunBuilder<Row> {
    return new ConstraintSuggestionRunBuilder(Dataset.from(data));
  }
}

interface TestSet {
  readonly ratio: number;
  readonly seed?: number | bigint;
}

/** Collects the rules of a run, what it profiles and where it stores the results. */
export class ConstraintSuggestionRunBuilder<Row extends object = any> {
  readonly data: Dataset<Row>;
  readonly #rules: ConstraintRule[] = [];
  #options: ColumnProfilerOptions<ColumnName<Row>> = {};
  #testSet: TestSet | undefined;

  constructor(data: Dataset<Row>) {
    this.data = data;
  }

  #set(options: ColumnProfilerOptions<ColumnName<Row>>): this {
    this.#options = { ...this.#options, ...options };
    return this;
  }

  addConstraintRule(rule: ConstraintRule): this {
    this.#rules.push(rule);
    return this;
  }

  /** Adds several rules, such as `Rules.DEFAULT`. */
  addConstraintRules(rules: readonly ConstraintRule[]): this {
    this.#rules.push(...rules);
    return this;
  }

  /** Looks for categories in columns with at most this many distinct values. Default: 120. */
  withLowCardinalityHistogramThreshold(threshold: number): this {
    return this.#set({ lowCardinalityHistogramThreshold: threshold });
  }

  /** Suggests constraints only for the named columns. */
  restrictToColumns(columns: readonly ColumnName<Row>[]): this {
    return this.#set({ restrictToColumns: columns });
  }

  /** Takes the types of some columns for granted instead of looking at their values. */
  setPredefinedTypes(types: PredefinedTypes<ColumnName<Row>>): this {
    return this.#set({ predefinedTypes: types });
  }

  /**
   * Sets a share of the rows aside, picked at random, to test the suggestions on. The same seed
   * picks the same rows.
   */
  useTrainTestSplitWithTestsetRatio(testsetRatio: number, seed?: number | bigint): this {
    this.#testSet = { ratio: testsetRatio, seed };
    return this;
  }

  /** The repository for {@link reuseExistingResultsForKey} and {@link saveOrAppendResult}. */
  useRepository(repository: MetricsRepository): this {
    return this.#set({ repository });
  }

  /** Takes metrics of profiles from the repository where they are stored under the key. */
  reuseExistingResultsForKey(
    resultKey: ResultKey,
    options: { readonly failIfResultsMissing?: boolean } = {},
  ): this {
    return this.#set({ ...options, reuseExistingResultsForKey: resultKey });
  }

  /** Stores the metrics of the profiles next to others that are already under the key. */
  saveOrAppendResult(resultKey: ResultKey): this {
    return this.#set({ saveOrAppendResultsWithKey: resultKey });
  }

  async run(): Promise<ConstraintSuggestionResult<Row, ColumnName<Row>>> {
    const { repository, reuseExistingResultsForKey, saveOrAppendResultsWithKey } = this.#options;
    require(
      repository !== undefined ||
        (reuseExistingResultsForKey === undefined && saveOrAppendResultsWithKey === undefined),
      'Results can only be reused or saved with a repository; add one with useRepository()',
    );
    const [trainingData, testData] = await this.#split();
    const { profiles, numRecords } = await ColumnProfiler.profile(trainingData, this.#options);
    const suggestions = new Map<ColumnName<Row>, ConstraintSuggestion[]>();
    for (const [column, profile] of profiles) {
      const candidates = this.#rules
        .filter((rule) => rule.shouldBeApplied(profile, numRecords))
        .map((rule) => rule.candidate(profile, numRecords));
      if (candidates.length > 0) {
        suggestions.set(column, candidates);
      }
    }
    const constraints = [...suggestions.values()].flat().map(({ constraint }) => constraint);
    const check = new Check<any, any>('warning', 'generated constraints', constraints);
    const verificationResult =
      testData && (await new VerificationSuite().onData(testData).addCheck(check).run());
    return new ConstraintSuggestionResult(profiles, numRecords, suggestions, verificationResult);
  }

  async #split(): Promise<readonly [training: Dataset<Row>, test?: Dataset<Row>]> {
    if (this.#testSet === undefined) {
      return [this.data];
    }
    const { ratio, seed } = this.#testSet;
    require(ratio > 0 && ratio < 1, 'Testset ratio must be in ]0, 1[');
    const [training, test] = await this.data.randomSplit([1 - ratio, ratio], seed);
    return [training, test];
  }
}
