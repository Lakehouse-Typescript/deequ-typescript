import { Check } from '../../checks/check.ts';
import type { Assertion, ConstraintOptions } from '../../constraints/factories.ts';
import { quoted } from '../../sql/quote.ts';
import type { DQRule } from '../model/rule.ts';
import { checkPlan, type Planner, type RuleContext, type RulePlan, unsupported } from './plan.ts';
import {
  filterOf,
  instanceOf,
  numberAssertion,
  parameter,
  targetColumns,
} from './rule-parts.ts';

/** The checks of rules have no use for their names, but those are handy in a debugger. */
export function emptyCheck(rule: DQRule): Check<any, any> {
  return new Check<any, any>('error', String(rule));
}

/** Rules that assert on one number of one column. */
const MEASURES: Readonly<
  Record<
    string,
    (
      check: Check<any, any>,
      column: string,
      assertion: Assertion,
      options: ConstraintOptions,
    ) => Check<any, any>
  >
> = {
  Completeness: (check, ...rest) => check.hasCompleteness(...rest),
  DistinctValuesCount: (check, ...rest) => check.hasNumberOfDistinctValues(...rest),
  Entropy: (check, ...rest) => check.hasEntropy(...rest),
  InterquartileRange: (check, ...rest) => check.hasInterquartileRange(...rest),
  Kurtosis: (check, ...rest) => check.hasKurtosis(...rest),
  Mean: (check, ...rest) => check.hasMean(...rest),
  Range: (check, ...rest) => check.hasRange(...rest),
  Skewness: (check, ...rest) => check.hasSkewness(...rest),
  StandardDeviation: (check, ...rest) => check.hasStandardDeviation(...rest),
  Sum: (check, ...rest) => check.hasSum(...rest),
  UniqueValueRatio: (check, ...rest) => check.hasUniqueValueRatio(...rest),
  Variance: (check, ...rest) => check.hasVariance(...rest),
  ZerosCount: (check, ...rest) => check.hasZerosCount(...rest),
};

function measurePlan(rule: DQRule, context: RuleContext): RulePlan {
  const column = parameter(rule, 'TargetColumn');
  const measure = MEASURES[rule.ruleType];
  const check = measure(emptyCheck(rule), column, numberAssertion(rule), filterOf(rule));
  return checkPlan(context, check, [`Column.${column}.${rule.ruleType}`]);
}

/** The target columns, of which there has to be one at least. */
function requiredColumns(rule: DQRule): string[] {
  const columns = targetColumns(rule);
  if (columns.length === 0) {
    throw unsupported('Required parameters not found');
  }
  return columns;
}

export const simplePlanners: Readonly<Record<string, Planner>> = {
  ...Object.fromEntries(Object.keys(MEASURES).map((ruleType) => [ruleType, measurePlan])),

  RowCount(rule, context) {
    const check = emptyCheck(rule).hasSize(numberAssertion(rule), filterOf(rule));
    return checkPlan(context, check, ['Dataset.*.RowCount']);
  },

  DuplicateRowCount(rule, context) {
    const columns = targetColumns(rule);
    const check = emptyCheck(rule).hasDuplicateRowCount(
      // Named one by one, the columns also tell which of the rows are the duplicates.
      columns.length === 0 ? context.data.columns.map(quoted) : columns,
      numberAssertion(rule),
      filterOf(rule),
    );
    return checkPlan(context, check, [`${instanceOf(columns)}.DuplicateRowCount`]);
  },

  ColumnCount(rule, context) {
    const check = emptyCheck(rule).hasColumnCount(numberAssertion(rule));
    return checkPlan(context, check, ['Dataset.*.ColumnCount']);
  },

  ColumnExists(rule, context) {
    const column = parameter(rule, 'TargetColumn');
    return checkPlan(context, emptyCheck(rule).hasColumn(column), [
      `Dataset.${column}.ColumnExists`,
    ]);
  },

  ColumnCorrelation(rule, context) {
    const first = parameter(rule, 'TargetColumn1');
    const second = parameter(rule, 'TargetColumn2');
    const check = emptyCheck(rule).hasCorrelation(
      first,
      second,
      numberAssertion(rule),
      filterOf(rule),
    );
    return checkPlan(context, check, [`${instanceOf([first, second])}.ColumnCorrelation`]);
  },

  IsComplete(rule, context) {
    const column = parameter(rule, 'TargetColumn');
    const check = emptyCheck(rule).isComplete(column, filterOf(rule));
    return checkPlan(context, check, [`Column.${column}.Completeness`]);
  },

  Uniqueness(rule, context) {
    const columns = requiredColumns(rule);
    const check = emptyCheck(rule).hasUniqueness(columns, numberAssertion(rule), filterOf(rule));
    return checkPlan(context, check, [`${instanceOf(columns)}.Uniqueness`]);
  },

  IsUnique(rule, context) {
    const columns = requiredColumns(rule);
    const check =
      columns.length === 1
        ? emptyCheck(rule).isUnique(columns[0], filterOf(rule))
        : emptyCheck(rule).areUnique(columns, filterOf(rule));
    return checkPlan(context, check, [`${instanceOf(columns)}.Uniqueness`]);
  },

  IsPrimaryKey(rule, context) {
    const columns = requiredColumns(rule);
    let check: Check<any, any> = emptyCheck(rule).isPrimaryKey(columns, filterOf(rule));
    for (const column of columns) {
      check = check.isComplete(column, filterOf(rule));
    }
    return checkPlan(context, check, [
      `${instanceOf(columns)}.Uniqueness`,
      ...columns.map((column) => `Column.${column}.Completeness`),
    ]);
  },
};

/** A `CustomSql` rule with a condition on the number that the statement returns. */
export const customSqlValuePlan: Planner = (rule, context) => {
  const statement = parameter(rule, 'CustomSqlStatement');
  const check = emptyCheck(rule).customSql(statement, numberAssertion(rule), {
    tables: context.sources,
  });
  return checkPlan(context, check, ['Dataset.*.CustomSQL']);
};
