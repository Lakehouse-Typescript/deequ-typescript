import type { Analyzer } from '../analyzers/analyzer.ts';
import type { ComplianceOptions } from '../analyzers/counts.ts';
import type { CustomSqlOptions } from '../analyzers/custom-sql.ts';
import { DatasetMatchAnalyzer, type DatasetMatchOptions } from '../analyzers/dataset-match.ts';
import type { HistogramOptions } from '../analyzers/histogram.ts';
import type { KLLParameters } from '../analyzers/kll-sketch.ts';
import type { AnalyzerOptions, RowLevelOptions } from '../analyzers/options.ts';
import { Patterns } from '../analyzers/patterns.ts';
import type { ApproxQuantileOptions } from '../analyzers/quantiles.ts';
import { double } from '../analyzers/scala-text.ts';
import { doubleLiteral, isNonNegative, isOneOf } from '../constraints/conditions.ts';
import {
  AnalysisBasedConstraint,
  type Constraint,
  type ConstraintResult,
} from '../constraints/constraint.ts';
import {
  approxCountDistinctConstraint,
  approxQuantileConstraint,
  type Assertion,
  type BinOptions,
  columnCountConstraint,
  columnExistsConstraint,
  completenessConstraint,
  complianceConstraint,
  type ConstrainableDataType,
  type ConstraintOptions,
  correlationConstraint,
  customSqlConstraint,
  dataTypeConstraint,
  distinctnessConstraint,
  duplicateRowCountConstraint,
  entropyConstraint,
  exactQuantileConstraint,
  type HintOptions,
  histogramBinConstraint,
  histogramBinnedBinConstraint,
  histogramBinnedConstraint,
  histogramConstraint,
  interquartileRangeConstraint,
  kllConstraint,
  kurtosisConstraint,
  maxConstraint,
  maxLengthConstraint,
  meanConstraint,
  minConstraint,
  minLengthConstraint,
  mutualInformationConstraint,
  patternMatchConstraint,
  rangeConstraint,
  sizeConstraint,
  skewnessConstraint,
  standardDeviationConstraint,
  sumConstraint,
  uniquenessConstraint,
  uniqueValueRatioConstraint,
  varianceConstraint,
  zerosCountConstraint,
} from '../constraints/factories.ts';
import type { Dataset } from '../data/dataset.ts';
import { require } from '../errors.ts';
import type { Distribution, DistributionBinned } from '../metrics/distribution.ts';
import type { BucketDistribution } from '../metrics/kll.ts';
import type { Metric } from '../metrics/metric.ts';
import type { AnalyzerContext } from '../runners/analyzer-context.ts';
import { quoted, sqlName } from '../sql/quote.ts';

/** How bad it is when a check fails. */
export type CheckLevel = 'error' | 'warning';

/** What became of a check: `success`, or its level when a constraint failed. */
export type CheckStatus = 'success' | 'warning' | 'error';

/** What became of a check and of each of its constraints. */
export interface CheckResult {
  readonly check: Check<string, any>;
  /** The level of the check when one of its constraints failed, otherwise `success`. */
  readonly status: CheckStatus;
  readonly constraintResults: readonly ConstraintResult[];
}

/** An assertion that may be left out, in which case all rows have to be fine. */
type OptionalAssertion<Options> =
  | [options?: Options]
  | [assertion: Assertion, options?: Options];

/** The numbers {@link Check.isContainedIn} accepts. */
export interface Bounds {
  readonly lowerBound: number;
  readonly upperBound: number;
  /** Whether the lower bound itself is fine. Default: true. */
  readonly includeLowerBound?: boolean;
  /** Whether the upper bound itself is fine. Default: true. */
  readonly includeUpperBound?: boolean;
}

/** The assertion of constraints that have to hold for all rows. */
export const isOne: Assertion = (value) => value === 1;

/**
 * A group of constraints on a dataset. Checks never change: every method returns a new check with
 * one more constraint.
 *
 * `Column` collects the names of the columns that the constraints use, so that adding the check to
 * a verification run compares them with the columns of the data.
 */
export class Check<Column extends string = never, Allowed extends string = string> {
  readonly level: CheckLevel;
  readonly description: string;
  readonly constraints: readonly Constraint<Column>[];

  constructor(
    level: CheckLevel,
    description: string,
    constraints: readonly Constraint<Column>[] = [],
  ) {
    require(
      level === 'error' || level === 'warning',
      `The level of a check is 'error' or 'warning', not ${JSON.stringify(level)}`,
    );
    this.level = level;
    this.description = description;
    this.constraints = constraints;
  }

  /** The columns that the constraints read by name. */
  get columns(): readonly Column[] {
    return [...new Set(this.constraints.flatMap((constraint) => constraint.columns))];
  }

  /** The analyzers whose metrics the constraints look at. */
  requiredAnalyzers(): Analyzer<any, Metric, Column>[] {
    const analyzers = new Map<string, Analyzer<any, Metric, Column>>();
    for (const { analyzer } of this.constraints) {
      if (analyzer !== undefined && !analyzers.has(analyzer.key)) {
        analyzers.set(analyzer.key, analyzer);
      }
    }
    return [...analyzers.values()];
  }

  /** Applies the constraints to metrics that were computed before. */
  async evaluate(metrics: AnalyzerContext): Promise<CheckResult> {
    const constraintResults = await Promise.all(
      this.constraints.map((constraint) => constraint.evaluate(metrics)),
    );
    const isFine = constraintResults.every(({ status }) => status === 'success');
    return { check: this, status: isFine ? 'success' : this.level, constraintResults };
  }

  /** Adds a constraint that was created separately. */
  addConstraint<C extends Allowed = never>(
    constraint: Constraint<C>,
  ): Check<Column | C, Allowed> {
    return new Check<Column | C, Allowed>(this.level, this.description, [
      ...this.constraints,
      constraint,
    ]);
  }

  #add<Options extends ConstraintOptions, C extends Allowed>(
    options: Options | undefined,
    create: (options: Options | undefined) => Constraint<C>,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return new CheckWithLastConstraintFilterable<Column | C, Allowed>(
      this.level,
      this.description,
      [...this.constraints, create(options)],
      (where) => create({ ...options, where: both(options?.where, where) } as Options),
    );
  }

  /** Asserts on the number of rows. */
  hasSize(
    assertion: Assertion,
    options?: ConstraintOptions,
  ): CheckWithLastConstraintFilterable<Column, Allowed> {
    return this.#add(options, (all) => sizeConstraint(assertion, all));
  }

  /** Asserts on the number of columns. */
  hasColumnCount(assertion: Assertion, options?: HintOptions): Check<Column, Allowed> {
    return this.addConstraint(columnCountConstraint(assertion, options));
  }

  /** Asserts that the data has a column, whatever its type. */
  hasColumn(column: string, options?: HintOptions): Check<Column, Allowed> {
    return this.addConstraint(columnExistsConstraint(column, options));
  }

  /** Asserts on the number of zeros in a column. */
  hasZerosCount<C extends Allowed>(
    column: C,
    assertion: Assertion,
    options?: ConstraintOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => zerosCountConstraint(column, assertion, all));
  }

  /** Asserts on the number of rows that occur more than once, by some columns or by all (`[]`). */
  hasDuplicateRowCount<C extends Allowed>(
    columns: C | readonly C[],
    assertion: Assertion,
    options?: ConstraintOptions & RowLevelOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => duplicateRowCountConstraint(columns, assertion, all));
  }

  /** Asserts that a column has no NULLs. */
  isComplete<C extends Allowed>(
    column: C,
    options?: ConstraintOptions & RowLevelOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.hasCompleteness(column, isOne, options);
  }

  /** Asserts on the share of values that are not NULL. */
  hasCompleteness<C extends Allowed>(
    column: C,
    assertion: Assertion,
    options?: ConstraintOptions & RowLevelOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => completenessConstraint(column, assertion, all));
  }

  /** Asserts that no row has a NULL in any of the columns. */
  areComplete<C extends Allowed>(
    columns: readonly C[],
    options?: ConstraintOptions & RowLevelOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.haveCompleteness(columns, isOne, options);
  }

  /** Asserts on the share of rows without a NULL in any of the columns. */
  haveCompleteness<C extends Allowed>(
    columns: readonly C[],
    assertion: Assertion,
    options?: ConstraintOptions & RowLevelOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    const condition = notNull(columns, 'AND');
    return this.satisfies(condition, 'Combined Completeness', assertion, { ...options, columns });
  }

  /** Asserts that every row has a value in at least one of the columns. */
  areAnyComplete<C extends Allowed>(
    columns: readonly C[],
    options?: ConstraintOptions & RowLevelOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.haveAnyCompleteness(columns, isOne, options);
  }

  /** Asserts on the share of rows with a value in at least one of the columns. */
  haveAnyCompleteness<C extends Allowed>(
    columns: readonly C[],
    assertion: Assertion,
    options?: ConstraintOptions & RowLevelOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    const condition = notNull(columns, 'OR');
    return this.satisfies(condition, 'Any Completeness', assertion, { ...options, columns });
  }

  /** Asserts that no value of a column occurs twice; there may be several NULLs. */
  isUnique<C extends Allowed>(
    column: C,
    options?: ConstraintOptions & RowLevelOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.hasUniqueness(column, isOne, options);
  }

  /**
   * Asserts that no combination of the values of several columns occurs twice; there may be
   * several rows with nothing but NULLs in them.
   */
  areUnique<C extends Allowed>(
    columns: readonly C[],
    options?: ConstraintOptions & RowLevelOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.hasUniqueness(columns, isOne, options);
  }

  /**
   * Asserts that the values of one or more columns identify a row, which is that they are unique.
   * NULLs are left to {@link isComplete}.
   */
  isPrimaryKey<C extends Allowed>(
    columns: C | readonly C[],
    options?: ConstraintOptions & RowLevelOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.hasUniqueness(columns, isOne, options);
  }

  /** Asserts on the share of rows whose values in the columns occur only once. */
  hasUniqueness<C extends Allowed>(
    columns: C | readonly C[],
    assertion: Assertion,
    options?: ConstraintOptions & RowLevelOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => uniquenessConstraint(columns, assertion, all));
  }

  /** Asserts on the number of distinct values divided by the number of rows. */
  hasDistinctness<C extends Allowed>(
    columns: C | readonly C[],
    assertion: Assertion,
    options?: ConstraintOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => distinctnessConstraint(columns, assertion, all));
  }

  /** Asserts on the share of distinct values that occur only once. */
  hasUniqueValueRatio<C extends Allowed>(
    columns: C | readonly C[],
    assertion: Assertion,
    options?: ConstraintOptions & RowLevelOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => uniqueValueRatioConstraint(columns, assertion, all));
  }

  /**
   * Asserts on the share of rows that have an equal partner in another dataset.
   *
   * @param keyColumnMappings the key columns, each with its name in the other dataset
   */
  doesDatasetMatch<Key extends Allowed, C extends Allowed = never>(
    otherDataset: Dataset<any>,
    keyColumnMappings: { readonly [Name in Key]: string },
    assertion: Assertion,
    options: DatasetMatchOptions<C> & HintOptions = {},
  ): Check<Column | Key | C, Allowed> {
    const analyzer = new DatasetMatchAnalyzer(
      otherDataset,
      keyColumnMappings,
      assertion,
      options,
    );
    return this.addConstraint(new AnalysisBasedConstraint(analyzer, assertion, options));
  }

  /** Asserts on the number of distinct values, where NULL counts as one. */
  hasNumberOfDistinctValues<C extends Allowed>(
    column: C,
    assertion: Assertion,
    options?: HistogramOptions<C> & HintOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) =>
      histogramBinConstraint(column, assertion, { computeFrequenciesAsRatio: false, ...all }),
    );
  }

  /** Asserts on how often each value occurs. */
  hasHistogramValues<C extends Allowed>(
    column: C,
    assertion: Assertion<Distribution>,
    options?: HistogramOptions<C> & HintOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => histogramConstraint(column, assertion, all));
  }

  /** Asserts on how many numbers fall into each of several intervals. */
  hasHistogramBinnedValues<C extends Allowed>(
    column: C,
    assertion: Assertion<DistributionBinned>,
    options?: BinOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => histogramBinnedConstraint(column, assertion, all));
  }

  /** Asserts on the number of intervals of a histogram. */
  hasHistogramBinnedBins<C extends Allowed>(
    column: C,
    assertion: Assertion,
    options?: BinOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => histogramBinnedBinConstraint(column, assertion, all));
  }

  /** Asserts on the approximate distribution of a column of numbers. */
  kllSketchSatisfies<C extends Allowed>(
    column: C,
    assertion: Assertion<BucketDistribution>,
    options?: KLLParameters & HintOptions,
  ): Check<Column | C, Allowed> {
    return this.addConstraint(kllConstraint(column, assertion, options));
  }

  /** Asserts on the entropy of a column in nats. */
  hasEntropy<C extends Allowed>(
    column: C,
    assertion: Assertion,
    options?: ConstraintOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => entropyConstraint(column, assertion, all));
  }

  /** Asserts on how much one column tells about another. */
  hasMutualInformation<C extends Allowed>(
    columnA: C,
    columnB: C,
    assertion: Assertion,
    options?: ConstraintOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) =>
      mutualInformationConstraint(columnA, columnB, assertion, all),
    );
  }

  /** Asserts on an approximate quantile, such as 0.5 for the median. */
  hasApproxQuantile<C extends Allowed>(
    column: C,
    quantile: number,
    assertion: Assertion,
    options?: ApproxQuantileOptions & ConstraintOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) =>
      approxQuantileConstraint(column, quantile, assertion, all),
    );
  }

  /** Asserts on an exact quantile, such as 0.5 for the median. */
  hasExactQuantile<C extends Allowed>(
    column: C,
    quantile: number,
    assertion: Assertion,
    options?: ConstraintOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) =>
      exactQuantileConstraint(column, quantile, assertion, all),
    );
  }

  /** Asserts on the length of the shortest text. */
  hasMinLength<C extends Allowed>(
    column: C,
    assertion: Assertion,
    options?: ConstraintOptions & AnalyzerOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => minLengthConstraint(column, assertion, all));
  }

  /** Asserts on the length of the longest text. */
  hasMaxLength<C extends Allowed>(
    column: C,
    assertion: Assertion,
    options?: ConstraintOptions & AnalyzerOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => maxLengthConstraint(column, assertion, all));
  }

  /** Asserts on the smallest number of a column. */
  hasMin<C extends Allowed>(
    column: C,
    assertion: Assertion,
    options?: ConstraintOptions & AnalyzerOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => minConstraint(column, assertion, all));
  }

  /** Asserts on the largest number of a column. */
  hasMax<C extends Allowed>(
    column: C,
    assertion: Assertion,
    options?: ConstraintOptions & AnalyzerOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => maxConstraint(column, assertion, all));
  }

  /** Asserts on the difference between the largest and the smallest number. */
  hasRange<C extends Allowed>(
    column: C,
    assertion: Assertion,
    options?: ConstraintOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => rangeConstraint(column, assertion, all));
  }

  /** Asserts on the difference between the quantiles 0.75 and 0.25. */
  hasInterquartileRange<C extends Allowed>(
    column: C,
    assertion: Assertion,
    options?: ConstraintOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => interquartileRangeConstraint(column, assertion, all));
  }

  /** Asserts on the mean of a column. */
  hasMean<C extends Allowed>(
    column: C,
    assertion: Assertion,
    options?: ConstraintOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => meanConstraint(column, assertion, all));
  }

  /** Asserts on the sum of a column. */
  hasSum<C extends Allowed>(
    column: C,
    assertion: Assertion,
    options?: ConstraintOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => sumConstraint(column, assertion, all));
  }

  /** Asserts on the population standard deviation of a column. */
  hasStandardDeviation<C extends Allowed>(
    column: C,
    assertion: Assertion,
    options?: ConstraintOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => standardDeviationConstraint(column, assertion, all));
  }

  /** Asserts on the population variance of a column. */
  hasVariance<C extends Allowed>(
    column: C,
    assertion: Assertion,
    options?: ConstraintOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => varianceConstraint(column, assertion, all));
  }

  /** Asserts on the skewness of a column. */
  hasSkewness<C extends Allowed>(
    column: C,
    assertion: Assertion,
    options?: ConstraintOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => skewnessConstraint(column, assertion, all));
  }

  /** Asserts on the excess kurtosis of a column. */
  hasKurtosis<C extends Allowed>(
    column: C,
    assertion: Assertion,
    options?: ConstraintOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => kurtosisConstraint(column, assertion, all));
  }

  /** Asserts on the approximate number of distinct values. */
  hasApproxCountDistinct<C extends Allowed>(
    column: C,
    assertion: Assertion,
    options?: ConstraintOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => approxCountDistinctConstraint(column, assertion, all));
  }

  /** Asserts on the correlation of two columns, from -1 to 1. */
  hasCorrelation<C extends Allowed>(
    columnA: C,
    columnB: C,
    assertion: Assertion,
    options?: ConstraintOptions,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#add(options, (all) => correlationConstraint(columnA, columnB, assertion, all));
  }

  /**
   * Asserts on the share of rows for which an SQL condition is true.
   *
   * @param name what the condition is called in metrics and results
   */
  satisfies<C extends Allowed = never>(
    condition: string,
    name: string,
    ...rest: OptionalAssertion<ComplianceOptions<C> & HintOptions>
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    const [assertion, options] = split(rest);
    return this.#add(options, (all) => complianceConstraint(name, condition, assertion, all));
  }

  /**
   * Asserts on the share of rows in which a regular expression is found in the text of a column.
   * A string is read as a Java pattern.
   */
  hasPattern<C extends Allowed>(
    column: C,
    pattern: string | RegExp,
    ...rest: OptionalAssertion<ConstraintOptions & RowLevelOptions & { readonly name?: string }>
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    const [assertion, options] = split(rest);
    return this.#add(options, (all) => patternMatchConstraint(column, pattern, assertion, all));
  }

  /** Asserts on the share of texts with a credit card number. */
  containsCreditCardNumber<C extends Allowed>(
    column: C,
    ...rest: OptionalAssertion<ConstraintOptions & RowLevelOptions>
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#contains('containsCreditCardNumber', column, Patterns.CREDITCARD, rest);
  }

  /** Asserts on the share of texts with a mail address. */
  containsEmail<C extends Allowed>(
    column: C,
    ...rest: OptionalAssertion<ConstraintOptions & RowLevelOptions>
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#contains('containsEmail', column, Patterns.EMAIL, rest);
  }

  /** Asserts on the share of texts with a web address. */
  containsURL<C extends Allowed>(
    column: C,
    ...rest: OptionalAssertion<ConstraintOptions & RowLevelOptions>
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#contains('containsURL', column, Patterns.URL, rest);
  }

  /** Asserts on the share of texts with a number of the US social security. */
  containsSocialSecurityNumber<C extends Allowed>(
    column: C,
    ...rest: OptionalAssertion<ConstraintOptions & RowLevelOptions>
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    const pattern = Patterns.SOCIAL_SECURITY_NUMBER_US;
    return this.#contains('containsSocialSecurityNumber', column, pattern, rest);
  }

  #contains<C extends Allowed>(
    method: string,
    column: C,
    pattern: string,
    rest: OptionalAssertion<ConstraintOptions & RowLevelOptions>,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    const [assertion, options] = split(rest);
    return this.hasPattern(column, pattern, assertion, {
      ...options,
      name: `${method}(${column})`,
    });
  }

  /** Asserts on the share of values that look like a type; NULLs do not count. */
  hasDataType<C extends Allowed>(
    column: C,
    dataType: ConstrainableDataType,
    ...rest: OptionalAssertion<ConstraintOptions>
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    const [assertion, options] = split(rest);
    return this.#add(options, (all) => dataTypeConstraint(column, dataType, assertion, all));
  }

  /** Asserts that a column has no negative numbers; NULLs are fine. */
  isNonNegative<C extends Allowed>(
    column: C,
    ...rest: OptionalAssertion<ConstraintOptions & RowLevelOptions>
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    const condition = isNonNegative(column);
    return this.#columnsSatisfy(condition, `${column} is non-negative`, [column], rest);
  }

  /** Asserts that a column has only numbers above 0; NULLs are fine. */
  isPositive<C extends Allowed>(
    column: C,
    ...rest: OptionalAssertion<ConstraintOptions & RowLevelOptions>
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    const condition = `COALESCE(CAST(${sqlName(column)} AS DOUBLE), 1.0) > 0`;
    return this.#columnsSatisfy(condition, `${column} is positive`, [column], rest);
  }

  /** Asserts that each value of `columnA` is less than the value of `columnB` in the same row. */
  isLessThan<C extends Allowed>(
    columnA: C,
    columnB: C,
    ...rest: OptionalAssertion<ConstraintOptions & RowLevelOptions>
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#compares(columnA, '<', 'less than', columnB, rest);
  }

  /** Asserts that each value of `columnA` is at most the value of `columnB` in the same row. */
  isLessThanOrEqualTo<C extends Allowed>(
    columnA: C,
    columnB: C,
    ...rest: OptionalAssertion<ConstraintOptions & RowLevelOptions>
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#compares(columnA, '<=', 'less than or equal to', columnB, rest);
  }

  /** Asserts that each value of `columnA` is above the value of `columnB` in the same row. */
  isGreaterThan<C extends Allowed>(
    columnA: C,
    columnB: C,
    ...rest: OptionalAssertion<ConstraintOptions & RowLevelOptions>
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#compares(columnA, '>', 'greater than', columnB, rest);
  }

  /** Asserts that each value of `columnA` is at least the value of `columnB` in the same row. */
  isGreaterThanOrEqualTo<C extends Allowed>(
    columnA: C,
    columnB: C,
    ...rest: OptionalAssertion<ConstraintOptions & RowLevelOptions>
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    return this.#compares(columnA, '>=', 'greater than or equal to', columnB, rest);
  }

  #compares<C extends Allowed>(
    columnA: C,
    operator: string,
    words: string,
    columnB: C,
    rest: OptionalAssertion<ConstraintOptions & RowLevelOptions>,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    const condition = `${sqlName(columnA)} ${operator} ${sqlName(columnB)}`;
    const name = `${columnA} is ${words} ${columnB}`;
    return this.#columnsSatisfy(condition, name, [columnA, columnB], rest);
  }

  /** Asserts that a column only has some values, or numbers in a range; NULLs are fine. */
  isContainedIn<C extends Allowed>(
    column: C,
    allowed: readonly (string | number | bigint | boolean)[] | Bounds,
    ...rest: OptionalAssertion<ConstraintOptions & RowLevelOptions>
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    if ('lowerBound' in allowed) {
      const name = quoted(column);
      const { lowerBound, upperBound, includeLowerBound, includeUpperBound } = allowed;
      const [above, below] = [
        includeLowerBound === false ? '>' : '>=',
        includeUpperBound === false ? '<' : '<=',
      ];
      const range =
        `${name} ${above} ${doubleLiteral(lowerBound)} AND ` +
        `${name} ${below} ${doubleLiteral(upperBound)}`;
      return this.#columnsSatisfy(
        `${name} IS NULL OR (${range})`,
        `${column} between ${double(lowerBound)} and ${double(upperBound)}`,
        [column],
        rest,
      );
    }
    const condition = isOneOf(column, allowed);
    return this.#columnsSatisfy(condition, `${column} contained in ${allowed}`, [column], rest);
  }

  #columnsSatisfy<C extends Allowed>(
    condition: string,
    name: string,
    columns: readonly C[],
    rest: OptionalAssertion<ConstraintOptions & RowLevelOptions>,
  ): CheckWithLastConstraintFilterable<Column | C, Allowed> {
    const [assertion, options] = split(rest);
    return this.satisfies(condition, name, assertion, { ...options, columns });
  }

  /**
   * Asserts on the single number that a SELECT statement returns. The statement reads the data as
   * the table `primary`.
   */
  customSql(
    expression: string,
    assertion: Assertion,
    options?: CustomSqlOptions & HintOptions,
  ): Check<Column, Allowed> {
    return this.addConstraint(customSqlConstraint(expression, assertion, options));
  }
}

/** A check whose newest constraint can be limited to some rows with {@link where}. */
export class CheckWithLastConstraintFilterable<
  Column extends string = never,
  Allowed extends string = string,
> extends Check<Column, Allowed> {
  readonly #createReplacement: (where: string) => Constraint<Column>;

  constructor(
    level: CheckLevel,
    description: string,
    constraints: readonly Constraint<Column>[],
    createReplacement: (where: string) => Constraint<Column>,
  ) {
    super(level, description, constraints);
    this.#createReplacement = createReplacement;
  }

  /**
   * Limits the newest constraint to the rows for which an SQL condition is true, in addition to
   * the `where` of its options.
   */
  where(filter: string): Check<Column, Allowed> {
    return new Check<Column, Allowed>(this.level, this.description, [
      ...this.constraints.slice(0, -1),
      this.#createReplacement(filter),
    ]);
  }
}

function split<Options>(
  rest: OptionalAssertion<Options>,
): [assertion: Assertion, options: Options | undefined] {
  const [first, second] = rest;
  return typeof first === 'function' ? [first as Assertion, second] : [isOne, first ?? second];
}

function both(first: string | undefined, second: string): string {
  return first === undefined ? second : `(${first}) AND (${second})`;
}

function notNull(columns: readonly string[], operator: 'AND' | 'OR'): string {
  require(columns.length > 0, 'At least one column needs to be specified!');
  return columns
    .map((column) => `(${sqlName(column)} IS NOT NULL)`)
    .reduce((left, right) => `(${left} ${operator} ${right})`);
}
