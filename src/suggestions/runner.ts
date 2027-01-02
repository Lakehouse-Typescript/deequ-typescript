import { Check } from '../checks/check.ts';
import { type ColumnName, Dataset } from '../data/dataset.ts';
import { require } from '../errors.ts';
import { ProfilingRunBuilder } from '../profiles/profiling-run-builder.ts';
import { VerificationSuite } from '../verification/suite.ts';
import { ConstraintSuggestionResult } from './result.ts';
import { type ConstraintRule, type ConstraintSuggestion, Rules } from './rules.ts';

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

/** A run that profiles the columns of a dataset and applies rules to the profiles. */
export class ConstraintSuggestionRunBuilder<
  Row extends object = any,
> extends ProfilingRunBuilder<Row> {
  #rules: ConstraintRule[] = [];
  #testSet: TestSet | undefined;

  /** Adds a rule. A run without any applies `Rules.DEFAULT`. */
  addConstraintRule(rule: ConstraintRule): this {
    this.#rules.push(rule);
    return this;
  }

  /** Adds several rules, such as `Rules.EXTENDED`. A run without any applies `Rules.DEFAULT`. */
  addConstraintRules(rules: readonly ConstraintRule[]): this {
    if (this.#rules.length === 0) {
      this.#rules = rules.slice();
      return this;
    }
    for (const rule of rules) {
      this.#rules.push(rule);
    }
    return this;
  }

  /**
   * Sets a share of the rows aside, picked at random, to test the suggestions on. The same seed
   * picks the same rows.
   */
  useTrainTestSplitWithTestsetRatio(testsetRatio: number, seed?: number | bigint): this {
    this.#testSet = { ratio: testsetRatio, seed };
    return this;
  }

  /** Profiles the columns, applies the rules and tests what they suggest if there is a test set. */
  async run(): Promise<ConstraintSuggestionResult<Row, ColumnName<Row>>> {
    const [trainingData, testData] = await this.#split();
    const { profiles, numRecords } = await this.profile(trainingData);
    const rules = this.#rules.length > 0 ? this.#rules : Rules.DEFAULT;
    const suggestions = new Map<ColumnName<Row>, ConstraintSuggestion[]>();
    for (const [column, profile] of profiles) {
      const candidates = rules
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
