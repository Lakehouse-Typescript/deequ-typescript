import { isOne } from '../../checks/check.ts';
import { messageOf } from '../../errors.ts';
import type { Metric } from '../../metrics/metric.ts';
import { quoted, textLiteral } from '../../sql/quote.ts';
import type { ComparisonOperator } from '../model/condition.ts';
import type { DateBasedCondition } from '../model/date-condition.ts';
import type { NumberBasedCondition } from '../model/number-condition.ts';
import type { DQRule } from '../model/rule.ts';
import type { StringBasedCondition, StringKeyword } from '../model/string-condition.ts';
import { checkPlan, type Planner, type RuleContext, type RulePlan, unsupported } from './plan.ts';
import { filterOf, numberLiteral, parameter, thresholdAssertion } from './rule-parts.ts';
import { emptyCheck } from './simple-rules.ts';

/** `ColumnValues`: a condition that the values of a column have to meet. */
export const columnValuesPlan: Planner = (rule, context) => {
  const { condition } = rule;
  switch (condition?.kind) {
    case 'number':
      return numberPlan(rule, context, condition);
    case 'string':
      return stringPlan(rule, context, condition);
    case 'date':
      return compliancePlan(rule, context, dateSql(rule, condition));
    default:
      throw unsupported('ColumnValues rule requires a condition on values');
  }
};

/** Checks the share of rows for which an SQL condition is true. */
function compliancePlan(rule: DQRule, context: RuleContext, sql: string): RulePlan {
  const column = parameter(rule, 'TargetColumn');
  const check = emptyCheck(rule).satisfies(sql, String(rule), thresholdAssertion(rule), {
    ...filterOf(rule),
    columns: [column],
  });
  return checkPlan(context, check, [`Column.${column}.ColumnValues.Compliance`]);
}

/**
 * Checks the extremes of a column, whose value a failure then names. With a threshold it is the
 * single rows that count.
 */
function numberPlan(rule: DQRule, context: RuleContext, condition: NumberBasedCondition): RulePlan {
  const column = parameter(rule, 'TargetColumn');
  const { operator, operands } = condition;
  const numbers = operands.filter((operand) => operand.kind === 'number');
  const nulls = operands.filter((operand) => operand.kind === 'null');
  if (numbers.length + nulls.length < operands.length) {
    throw unsupported(
      'ColumnValues rule only supports numeric operands or NULL keyword in conditions.',
    );
  }
  const hasNull = nulls.length > 0;
  checkOperands(operator, numbers.length, hasNull, (isRange) =>
    isRange
      ? `${operator.toUpperCase()} requires two operands.`
      : `ColumnValues ${operator} requires one number.`,
  );
  const name = quoted(column);
  const literals = numbers.map(numberLiteral);
  const sql =
    operator === 'not between'
      ? `${name} IS NOT NULL AND (${name} <= ${literals[0]} OR ${name} >= ${literals[1]})`
      : comparisonSql(operator, name, name, literals, hasNull);
  const isSetLike = hasNull || ['!=', 'in', 'not in', 'not between'].includes(operator);
  if (isSetLike || rule.thresholdCondition !== undefined) {
    return compliancePlan(rule, context, sql);
  }
  const where = filterOf(rule);
  const assertion = (value: number) => condition.evaluate(value);
  const minimum = `Column.${column}.Minimum`;
  const maximum = `Column.${column}.Maximum`;
  const empty = emptyCheck(rule);
  const describe = describeIncomplete;
  switch (operator) {
    case '>':
    case '>=': {
      const check = empty.hasMin(column, assertion, where).isComplete(column, where);
      return checkPlan(context, check, [minimum], { describe });
    }
    case '<':
    case '<=': {
      const check = empty.hasMax(column, assertion, where).isComplete(column, where);
      return checkPlan(context, check, [maximum], { describe });
    }
    case '=': {
      const check = empty
        .hasMin(column, assertion, where)
        .hasMax(column, assertion, where)
        .isComplete(column, where);
      return checkPlan(context, check, [minimum, maximum], { describe });
    }
    default: {
      const options = { ...where, columns: [column] };
      const check = empty.satisfies(sql, String(rule), isOne, options).isComplete(column, where);
      return checkPlan(context, check, [`Column.${column}.ColumnValues.Compliance`], { describe });
    }
  }
}

/** Where the values are fine but some are missing, it is NULL that breaks the rule. */
function describeIncomplete(message: string, metric: Metric | undefined): string {
  return metric?.name === 'Completeness' && metric.success
    ? 'Value: NULL does not meet the constraint requirement!'
    : message;
}

/** Checks that there are as many operands as the operator needs. */
function checkOperands(
  operator: ComparisonOperator,
  count: number,
  hasNull: boolean,
  describe: (isRange: boolean) => string,
): void {
  const isRange = operator === 'between' || operator === 'not between';
  const isList = operator === 'in' || operator === 'not in';
  const takesNull = isList || operator === '=' || operator === '!=';
  const isEnough = isRange ? count === 2 : isList ? count > 0 : count === 1;
  if (!isEnough && !(takesNull && hasNull)) {
    throw unsupported(describe(isRange));
  }
}

/**
 * Compares an expression over a column with literals. NULL is not fine unless the condition
 * speaks of it, or unless it says which values not to have.
 */
function comparisonSql(
  operator: Exclude<ComparisonOperator, 'not between'>,
  column: string,
  expression: string,
  literals: readonly string[],
  hasNull: boolean,
): string {
  const isMissing = `${column} IS NULL`;
  const isPresent = `${column} IS NOT NULL`;
  const list = `(${literals.join(', ')})`;
  const isOnlyNull = hasNull && literals.length === 0;
  switch (operator) {
    case '=':
      return isOnlyNull ? isMissing : `${isPresent} AND ${expression} = ${literals[0]}`;
    case '!=':
      return isOnlyNull ? isPresent : `${isMissing} OR ${expression} != ${literals[0]}`;
    case 'in':
      return isOnlyNull
        ? isMissing
        : hasNull
          ? `${expression} IN ${list} OR ${isMissing}`
          : `${isPresent} AND ${expression} IN ${list}`;
    case 'not in':
      return isOnlyNull
        ? isPresent
        : hasNull
          ? `${expression} NOT IN ${list} AND ${isPresent}`
          : `${isMissing} OR ${expression} NOT IN ${list}`;
    case 'between':
      return (
        `${isPresent} AND ${expression} > ${literals[0]} AND ${expression} < ${literals[1]}`
      );
    default:
      return `${isPresent} AND ${expression} ${operator} ${literals[0]}`;
  }
}

function dateSql(rule: DQRule, { operator, operands }: DateBasedCondition): string {
  const column = quoted(parameter(rule, 'TargetColumn'));
  const now = new Date();
  let dates: Date[];
  try {
    dates = operands
      .map((operand) => operand.evaluate(now, rule.tags.timeZone))
      .filter((date) => date !== null);
  } catch (error) {
    throw unsupported(`Invalid date operand in ColumnValues rule: ${messageOf(error)}`);
  }
  checkOperands(operator, dates.length, dates.length < operands.length, (isRange) => {
    const count = isRange ? 'exactly 2 date operands' : 'exactly 1 date operand';
    return (
      `ColumnValues date ${operator.toUpperCase()} requires ${count}, got ${dates.length}.`
    );
  });
  const literals = dates.map((date) => textLiteral(date.toISOString().slice(0, 10)));
  const day = `to_date(${column})`;
  return operator === 'not between'
    ? `${column} IS NULL OR ${day} <= ${literals[0]} OR ${day} >= ${literals[1]}`
    : comparisonSql(operator, column, day, literals, dates.length < operands.length);
}

function stringPlan(rule: DQRule, context: RuleContext, condition: StringBasedCondition): RulePlan {
  const { operator, operands } = condition;
  if (operator === 'matches' || operator === 'not matches') {
    const column = parameter(rule, 'TargetColumn');
    const [operand] = operands;
    const pattern = operand.kind === 'text' ? operand.value : String(operand);
    const check = emptyCheck(rule).hasPattern(
      column,
      operator === 'matches' ? `^${pattern}$` : `^(?!\\b${pattern}\\b).*$`,
      thresholdAssertion(rule),
      filterOf(rule),
    );
    return checkPlan(context, check, [`Column.${column}.PatternMatch`]);
  }
  const column = quoted(parameter(rule, 'TargetColumn'));
  const isNegated = operator === '!=' || operator === 'not in';
  const keywords = operands
    .filter((operand) => operand.kind === 'keyword')
    .map(({ operand }) => (isNegated ? IS_NOT : IS)[operand](column));
  const texts = operands
    .filter((operand) => operand.kind === 'text')
    .map(({ value }) => textLiteral(value));
  if (texts.length > 0) {
    const list = texts.join(', ');
    keywords.push(
      isNegated
        ? `(${column} IS NULL OR ${column} NOT IN (${list}))`
        : `(${column} IS NOT NULL AND ${column} IN (${list}))`,
    );
  }
  return compliancePlan(rule, context, keywords.join(isNegated ? ' AND ' : ' OR '));
}

type KeywordSql = Readonly<Record<StringKeyword, (column: string) => string>>;

const IS: KeywordSql = {
  NULL: (column) => `${column} IS NULL`,
  EMPTY: (column) => `${column} = ''`,
  WHITESPACES_ONLY: (column) => `(LENGTH(TRIM(${column})) = 0 AND LENGTH(${column}) > 0)`,
};

const IS_NOT: KeywordSql = {
  NULL: (column) => `${column} IS NOT NULL`,
  EMPTY: (column) => `${column} != ''`,
  WHITESPACES_ONLY: (column) => `(LENGTH(TRIM(${column})) > 0 OR LENGTH(${column}) = 0)`,
};
