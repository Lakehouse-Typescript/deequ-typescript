import { NULL_VALUE } from '../analyzers/histogram.ts';
import { caseClass, double } from '../analyzers/scala-text.ts';
import { isOne } from '../checks/check.ts';
import { isNonNegative, isOneOf } from '../constraints/conditions.ts';
import type { Constraint } from '../constraints/constraint.ts';
import {
  type Assertion,
  completenessConstraint,
  complianceConstraint,
  type ConstrainableDataType,
  dataTypeConstraint,
  maxConstraint,
  maxLengthConstraint,
  meanConstraint,
  minConstraint,
  minLengthConstraint,
  standardDeviationConstraint,
  uniquenessConstraint,
} from '../constraints/factories.ts';
import type { DistributionValue } from '../metrics/distribution.ts';
import type { ColumnProfile, StringColumnProfile } from '../profiles/column-profile.ts';
import { unquoted } from '../sql/quote.ts';
import { type ConfidenceIntervalStrategy, WaldIntervalStrategy } from './intervals.ts';

/** A constraint that the data suggests. */
export interface ConstraintSuggestion {
  /** The constraint itself, which can go into a check. */
  readonly constraint: Constraint<any>;
  /** The column of the constraint, in backticks if SQL needs them. */
  readonly columnName: string;
  /** What the profile says about the column, such as `Completeness: 1.0`. */
  readonly currentValue: string;
  /** The constraint in words, such as `'item' is not null`. */
  readonly description: string;
  /** The rule that made the suggestion. */
  readonly suggestingRule: ConstraintRule;
  /** The call that adds the constraint to a check. */
  readonly codeForConstraint: string;
  /** The allowed values, for constraints that have some. */
  readonly value?: readonly string[];
}

/** Derives a constraint from the profile of a column. Extend it to write a rule of your own. */
export abstract class ConstraintRule {
  /** When the rule suggests what. */
  abstract readonly ruleDescription: string;

  /** Whether the rule has a suggestion for the column. */
  abstract shouldBeApplied(profile: ColumnProfile, numRecords: number): boolean;

  /** The suggestion for a column that the rule applies to. */
  abstract candidate(profile: ColumnProfile, numRecords: number): ConstraintSuggestion;

  toString(): string {
    return caseClass(this.constructor.name);
  }
}

/** Writes the call of a check method. The parts are TypeScript code. */
function call(method: string, profile: ColumnProfile, ...parts: readonly string[]): string {
  return `.${method}(${[JSON.stringify(unquoted(profile.column)), ...parts].join(', ')})`;
}

/** Asserts on the share of values, also in nested columns, which isComplete() does not take. */
function valuesConstraint(
  { column, isNested }: ColumnProfile,
  description: string,
  assertion: Assertion,
): Constraint {
  return isNested
    ? complianceConstraint(description, `${column} IS NOT NULL`, assertion, { columns: [column] })
    : completenessConstraint(column, assertion);
}

/** The call for a {@link valuesConstraint}. */
function valuesCall(
  method: 'isComplete' | 'hasCompleteness',
  profile: ColumnProfile,
  description: string,
  ...parts: readonly string[]
): string {
  const condition = JSON.stringify(`${profile.column} IS NOT NULL`);
  return profile.isNested
    ? `.satisfies(${[condition, JSON.stringify(description), ...parts].join(', ')})`
    : call(method, profile, ...parts);
}

/** A share in percent without the noise that multiplying it leaves behind. */
function percentage(share: number): string {
  return double(Math.round(share * 1e4) / 100);
}

function capitalized(text: string): string {
  return text[0].toUpperCase() + text.slice(1);
}

/** Suggests that complete columns stay complete. */
export class CompleteIfCompleteRule extends ConstraintRule {
  readonly ruleDescription =
    'If a column is complete in the sample, we suggest a NOT NULL constraint';

  shouldBeApplied({ completeness }: ColumnProfile): boolean {
    return completeness === 1;
  }

  candidate(profile: ColumnProfile): ConstraintSuggestion {
    const { column, completeness } = profile;
    const description = `'${column}' is not null`;
    return {
      constraint: valuesConstraint(profile, description, isOne),
      columnName: column,
      currentValue: `Completeness: ${double(completeness)}`,
      description,
      suggestingRule: this,
      codeForConstraint: valuesCall('isComplete', profile, description),
    };
  }
}

/** For which columns a {@link RetainCompletenessRule} suggests what. */
export interface RetainCompletenessOptions {
  /** Columns have to be more complete than this. Default: 0.2. */
  readonly minCompleteness?: number;
  /** Columns have to be less complete than this. Default: 1. */
  readonly maxCompleteness?: number;
  /** Finds the lower bound to suggest. Default: {@link WaldIntervalStrategy}. */
  readonly intervalStrategy?: ConfidenceIntervalStrategy;
}

/** Suggests that columns with some NULLs do not get many more of them. */
export class RetainCompletenessRule extends ConstraintRule {
  readonly minCompleteness: number;
  readonly maxCompleteness: number;
  readonly intervalStrategy: ConfidenceIntervalStrategy;
  readonly ruleDescription =
    'If a column is incomplete in the sample, we model its completeness as a binomial variable, ' +
    'estimate a confidence interval and use this to define a lower bound for the completeness';

  constructor(options: RetainCompletenessOptions = {}) {
    super();
    this.minCompleteness = options.minCompleteness ?? 0.2;
    this.maxCompleteness = options.maxCompleteness ?? 1;
    this.intervalStrategy = options.intervalStrategy ?? new WaldIntervalStrategy();
  }

  shouldBeApplied({ completeness }: ColumnProfile): boolean {
    return completeness > this.minCompleteness && completeness < this.maxCompleteness;
  }

  candidate(profile: ColumnProfile, numRecords: number): ConstraintSuggestion {
    const { column, completeness } = profile;
    const { lowerBound } = this.intervalStrategy.calculateTargetConfidenceInterval(
      completeness,
      numRecords,
    );
    const percent = Math.round((1 - lowerBound) * 100);
    const description = `'${column}' has less than ${percent}% missing values`;
    const hint = `It should be above ${double(lowerBound)}!`;
    return {
      constraint: valuesConstraint(profile, description, (value) => value >= lowerBound),
      columnName: column,
      currentValue: `Completeness: ${double(completeness)}`,
      description,
      suggestingRule: this,
      codeForConstraint: valuesCall(
        'hasCompleteness',
        profile,
        description,
        `(value) => value >= ${lowerBound}`,
        `{ hint: ${JSON.stringify(hint)} }`,
      ),
    };
  }

  override toString(): string {
    return caseClass(
      'RetainCompletenessRule',
      double(this.minCompleteness),
      double(this.maxCompleteness),
      String(this.intervalStrategy),
    );
  }
}

/** Suggests that text columns whose values look like another type keep looking like it. */
export class RetainTypeRule extends ConstraintRule {
  readonly ruleDescription = 'If we detect a non-string type, we suggest a type constraint';

  shouldBeApplied({ dataType, isDataTypeInferred }: ColumnProfile): boolean {
    return isDataTypeInferred && dataType !== 'string' && dataType !== 'unknown';
  }

  candidate(profile: ColumnProfile): ConstraintSuggestion {
    const { column, dataType, typeCounts } = profile;
    // Fractions among whole numbers make a column fractional, but not all of its values.
    const isMixed = dataType === 'fractional' && (typeCounts?.integral ?? 0) > 0;
    const expected = (isMixed ? 'numeric' : dataType) as ConstrainableDataType;
    return {
      constraint: dataTypeConstraint(column, expected, isOne),
      columnName: column,
      currentValue: `DataType: ${capitalized(dataType)}`,
      description: `'${column}' has type ${capitalized(expected)}`,
      suggestingRule: this,
      codeForConstraint: call('hasDataType', profile, JSON.stringify(expected)),
    };
  }
}

/** A value of a column with its frequency. */
export type Category = readonly [value: string, frequency: DistributionValue];

/** Puts categories into the order in which a suggestion lists them. */
export type CategorySorter = (categories: readonly Category[]) => readonly Category[];

const mostFrequentFirst: CategorySorter = (categories) =>
  [...categories].sort(([, a], [, b]) => b.absolute - a.absolute);

/** The histogram of a column that may have categories. */
function categoriesOf(profile: ColumnProfile): readonly Category[] {
  const { dataType, histogram } = profile;
  return histogram !== undefined && (dataType === 'string' || dataType === 'integral')
    ? [...histogram.values]
    : [];
}

function isValue([value]: Category): boolean {
  return value !== NULL_VALUE;
}

/** The share of categories that occur only once. */
function ratioOfUniques(categories: readonly Category[]): number {
  return categories.filter(([, { absolute }]) => absolute === 1).length / categories.length;
}

/** The values as a description lists them. */
function valuesText(values: readonly string[]): string {
  return values.map((value) => `'${value.replaceAll("'", "''")}'`).join(', ');
}

/** The values of a column in code, without quotes for a column of numbers. */
function valueList(profile: ColumnProfile, values: readonly string[]): string {
  const areNumbers =
    profile.dataType === 'integral' &&
    !profile.isDataTypeInferred &&
    values.every((value) => String(Number(value)) === value);
  return `[${(areNumbers ? values : values.map((value) => JSON.stringify(value))).join(', ')}]`;
}

/** How a {@link CategoricalRangeRule} writes its suggestions. */
export interface CategoricalRangeOptions {
  /** The order of the values in the suggestion. Default: the most frequent first. */
  readonly categorySorter?: CategorySorter;
}

/** Suggests that columns with few distinct values stick to these. */
export class CategoricalRangeRule extends ConstraintRule {
  readonly categorySorter: CategorySorter;
  readonly ruleDescription =
    'If we see a categorical range for a column, we suggest an IS IN (...) constraint';

  constructor({ categorySorter = mostFrequentFirst }: CategoricalRangeOptions = {}) {
    super();
    this.categorySorter = categorySorter;
  }

  shouldBeApplied(profile: ColumnProfile): boolean {
    const categories = categoriesOf(profile);
    return categories.some(isValue) && ratioOfUniques(categories) <= 0.1;
  }

  candidate(profile: ColumnProfile): ConstraintSuggestion {
    const { column } = profile;
    const categories = [...profile.histogram!.values].filter(isValue);
    const values = this.categorySorter(categories).map(([value]) => value);
    const description = `'${column}' has value range ${valuesText(values)}`;
    return {
      constraint: complianceConstraint(description, isOneOf(column, values), isOne, {
        columns: [column],
      }),
      columnName: column,
      currentValue: 'Compliance: 1',
      description,
      suggestingRule: this,
      codeForConstraint: call('isContainedIn', profile, valueList(profile, values)),
      value: values,
    };
  }

  override toString(): string {
    return caseClass('CategoricalRangeRule', '<function1>');
  }
}

/** For which columns a {@link FractionalCategoricalRangeRule} suggests what. */
export interface FractionalCategoricalRangeOptions extends CategoricalRangeOptions {
  /** The share of rows that the suggested values have to cover. Default: 0.9. */
  readonly targetDataCoverageFraction?: number;
  /** Finds the lower bound to suggest. Default: {@link WaldIntervalStrategy}. */
  readonly intervalStrategy?: ConfidenceIntervalStrategy;
}

/** Suggests that columns where few values make up most rows mostly stick to these. */
export class FractionalCategoricalRangeRule extends ConstraintRule {
  readonly targetDataCoverageFraction: number;
  readonly categorySorter: CategorySorter;
  readonly intervalStrategy: ConfidenceIntervalStrategy;
  readonly ruleDescription =
    'If we see a categorical range for most values in a column, we suggest an IS IN (...) ' +
    'constraint that should hold for most values';

  constructor(options: FractionalCategoricalRangeOptions = {}) {
    super();
    this.targetDataCoverageFraction = options.targetDataCoverageFraction ?? 0.9;
    this.categorySorter = options.categorySorter ?? mostFrequentFirst;
    this.intervalStrategy = options.intervalStrategy ?? new WaldIntervalStrategy();
  }

  shouldBeApplied(profile: ColumnProfile): boolean {
    const categories = categoriesOf(profile);
    const top = this.#topCategories(categories);
    return top.some(isValue) && top.length < categories.length && ratioOfUniques(categories) <= 0.4;
  }

  candidate(profile: ColumnProfile, numRecords: number): ConstraintSuggestion {
    const { column } = profile;
    const top = this.#topCategories([...profile.histogram!.values]);
    const coverage = top.reduce((sum, [, { ratio }]) => sum + ratio, 0);
    const values = this.categorySorter(top.filter(isValue)).map(([value]) => value);
    const { lowerBound } = this.intervalStrategy.calculateTargetConfidenceInterval(
      Math.min(coverage, 1),
      numRecords,
    );
    const description =
      `'${column}' has value range ${valuesText(values)} ` +
      `for at least ${percentage(lowerBound)}% of values`;
    const hint = `It should be above ${double(lowerBound)}!`;
    return {
      constraint: complianceConstraint(
        description,
        isOneOf(column, values),
        (value) => value >= lowerBound,
        { columns: [column], hint },
      ),
      columnName: column,
      currentValue: `Compliance: ${double(coverage)}`,
      description,
      suggestingRule: this,
      codeForConstraint: call(
        'isContainedIn',
        profile,
        valueList(profile, values),
        `(value) => value >= ${lowerBound}`,
        `{ hint: ${JSON.stringify(hint)} }`,
      ),
      value: values,
    };
  }

  /** The most frequent categories, as many as it takes to cover enough rows. */
  #topCategories(categories: readonly Category[]): Category[] {
    let coverage = 0;
    return [...categories]
      .sort(([, a], [, b]) => b.ratio - a.ratio)
      .filter(([, { ratio }]) => {
        const isNeeded = coverage < this.targetDataCoverageFraction;
        coverage += ratio;
        return isNeeded;
      });
  }

  override toString(): string {
    return caseClass(
      'FractionalCategoricalRangeRule',
      double(this.targetDataCoverageFraction),
      '<function1>',
      String(this.intervalStrategy),
    );
  }
}

/** Suggests that columns without negative numbers do not get any. */
export class NonNegativeNumbersRule extends ConstraintRule {
  readonly ruleDescription =
    'If we see only non-negative numbers in a column, we suggest a corresponding constraint';

  shouldBeApplied(profile: ColumnProfile): boolean {
    return profile.kind === 'numeric' && (profile.minimum ?? -1) >= 0;
  }

  candidate(profile: ColumnProfile): ConstraintSuggestion {
    const { column } = profile;
    const minimum = profile.kind === 'numeric' ? profile.minimum : undefined;
    const description = `'${column}' has no negative values`;
    return {
      constraint: complianceConstraint(description, isNonNegative(column), isOne, {
        columns: [column],
      }),
      columnName: column,
      currentValue: `Minimum: ${minimum === undefined ? 'unknown' : double(minimum)}`,
      description,
      suggestingRule: this,
      codeForConstraint: call('isNonNegative', profile),
    };
  }
}

/** Suggests that the column has the largest number of the sample as its maximum. */
export class HasMax extends ConstraintRule {
  readonly ruleDescription =
    'If we see a numeric column, we suggest a corresponding Maximum value constraint';

  shouldBeApplied(profile: ColumnProfile): boolean {
    return statistic(profile, 'maximum') !== undefined;
  }

  candidate(profile: ColumnProfile): ConstraintSuggestion {
    const { column } = profile;
    const maximum = statistic(profile, 'maximum')!;
    return {
      constraint: maxConstraint(column, (value) => value === maximum),
      columnName: column,
      currentValue: `Maximum: ${double(maximum)}`,
      description: `'${column}' <= ${double(maximum)}`,
      suggestingRule: this,
      codeForConstraint: call('hasMax', profile, `(value) => value === ${maximum}`),
    };
  }
}

/** Suggests that the column has the smallest number of the sample as its minimum. */
export class HasMin extends ConstraintRule {
  readonly ruleDescription =
    'If we see a numeric column, we suggest a corresponding Minimum value constraint';

  shouldBeApplied(profile: ColumnProfile): boolean {
    return statistic(profile, 'minimum') !== undefined;
  }

  candidate(profile: ColumnProfile): ConstraintSuggestion {
    const { column } = profile;
    const minimum = statistic(profile, 'minimum')!;
    return {
      constraint: minConstraint(column, (value) => value === minimum),
      columnName: column,
      currentValue: `Minimum: ${double(minimum)}`,
      description: `'${column}' >= ${double(minimum)}`,
      suggestingRule: this,
      codeForConstraint: call('hasMin', profile, `(value) => value === ${minimum}`),
    };
  }
}

/** Suggests that the column has the mean of the sample. */
export class HasMean extends ConstraintRule {
  readonly ruleDescription =
    'If we see a numeric column, we suggest a corresponding Mean value constraint';

  shouldBeApplied(profile: ColumnProfile): boolean {
    return statistic(profile, 'mean') !== undefined;
  }

  candidate(profile: ColumnProfile): ConstraintSuggestion {
    const { column } = profile;
    const mean = statistic(profile, 'mean')!;
    return {
      constraint: meanConstraint(column, (value) => value === mean),
      columnName: column,
      currentValue: `Mean: ${double(mean)}`,
      description: `The mean of '${column}' is ${double(mean)}`,
      suggestingRule: this,
      codeForConstraint: call('hasMean', profile, `(value) => value === ${mean}`),
    };
  }
}

/** Suggests that the column has the standard deviation of the sample. */
export class HasStandardDeviation extends ConstraintRule {
  readonly ruleDescription =
    'If we see a numeric column, we suggest a corresponding standard deviation value constraint';

  shouldBeApplied(profile: ColumnProfile): boolean {
    return statistic(profile, 'stdDev') !== undefined;
  }

  candidate(profile: ColumnProfile): ConstraintSuggestion {
    const { column } = profile;
    const stdDev = statistic(profile, 'stdDev')!;
    return {
      constraint: standardDeviationConstraint(column, (value) => value === stdDev),
      columnName: column,
      currentValue: `stdDev: ${double(stdDev)}`,
      description: `The standard deviation of '${column}' is ${double(stdDev)}`,
      suggestingRule: this,
      codeForConstraint: call('hasStandardDeviation', profile, `(value) => value === ${stdDev}`),
    };
  }
}

/** Reads a statistic of a column that is numeric itself, as analyzers of numbers need it. */
function statistic(
  profile: ColumnProfile,
  name: 'maximum' | 'minimum' | 'mean' | 'stdDev',
): number | undefined {
  const value =
    profile.kind === 'numeric' && !profile.isDataTypeInferred ? profile[name] : undefined;
  return value !== undefined && Number.isNaN(value) ? undefined : value;
}

/** Suggests that texts do not get shorter. */
export class HasMinLength extends ConstraintRule {
  readonly ruleDescription =
    'If we see a string column, we suggest a corresponding Minimum length constraint';

  shouldBeApplied(profile: ColumnProfile): boolean {
    return profile.kind === 'string' && profile.minLength !== undefined;
  }

  candidate(profile: ColumnProfile): ConstraintSuggestion {
    const { column } = profile;
    const minLength = (profile as StringColumnProfile).minLength!;
    return {
      constraint: minLengthConstraint(column, (length) => length >= minLength),
      columnName: column,
      currentValue: `MinLength: ${double(minLength)}`,
      description: `The length of '${column}' >= ${double(minLength)}`,
      suggestingRule: this,
      codeForConstraint: call('hasMinLength', profile, `(length) => length >= ${minLength}`),
    };
  }
}

/** Suggests that texts do not get longer. */
export class HasMaxLength extends ConstraintRule {
  readonly ruleDescription =
    'If we see a string column, we suggest a corresponding Maximum length constraint';

  shouldBeApplied(profile: ColumnProfile): boolean {
    return profile.kind === 'string' && profile.maxLength !== undefined;
  }

  candidate(profile: ColumnProfile): ConstraintSuggestion {
    const { column } = profile;
    const maxLength = (profile as StringColumnProfile).maxLength!;
    return {
      constraint: maxLengthConstraint(column, (length) => length <= maxLength),
      columnName: column,
      currentValue: `MaxLength: ${double(maxLength)}`,
      description: `The length of '${column}' <= ${double(maxLength)}`,
      suggestingRule: this,
      codeForConstraint: call('hasMaxLength', profile, `(length) => length <= ${maxLength}`),
    };
  }
}

/** Suggests that columns with about as many distinct values as rows have no duplicates. */
export class UniqueIfApproximatelyUniqueRule extends ConstraintRule {
  readonly ruleDescription =
    'If the ratio of approximate num distinct values in a column is close to the number of ' +
    'records (within the error of the HLL sketch), we suggest a UNIQUE constraint';

  shouldBeApplied(profile: ColumnProfile, numRecords: number): boolean {
    const { completeness, approximateNumDistinctValues, isNested } = profile;
    const distinctness = approximateNumDistinctValues / numRecords;
    return !isNested && completeness === 1 && Math.abs(1 - distinctness) <= 0.08;
  }

  candidate(profile: ColumnProfile, numRecords: number): ConstraintSuggestion {
    const { column, approximateNumDistinctValues } = profile;
    return {
      constraint: uniquenessConstraint(column, isOne),
      columnName: column,
      currentValue: `ApproxDistinctness: ${double(approximateNumDistinctValues / numRecords)}`,
      description: `'${column}' is unique`,
      suggestingRule: this,
      codeForConstraint: call('isUnique', profile),
    };
  }
}

const DEFAULT: readonly ConstraintRule[] = [
  new CompleteIfCompleteRule(),
  new RetainCompletenessRule(),
  new RetainTypeRule(),
  new CategoricalRangeRule(),
  new FractionalCategoricalRangeRule(),
  new NonNegativeNumbersRule(),
];
const STRING: readonly ConstraintRule[] = [new HasMinLength(), new HasMaxLength()];
const NUMERICAL: readonly ConstraintRule[] = [
  new HasMax(),
  new HasMin(),
  new HasMean(),
  new HasStandardDeviation(),
];
const COMMON: readonly ConstraintRule[] = [new UniqueIfApproximatelyUniqueRule()];

/** Sets of rules for {@link ConstraintSuggestionRunBuilder.addConstraintRules}. */
export const Rules = {
  /** Completeness, types, categories and signs. */
  DEFAULT,
  /** The lengths of texts. */
  STRING,
  /** The statistics of numbers. */
  NUMERICAL,
  /** Uniqueness. */
  COMMON,
  /** All of them. */
  EXTENDED: [...DEFAULT, ...STRING, ...NUMERICAL, ...COMMON] as readonly ConstraintRule[],
} as const;
