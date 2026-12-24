import { pathParts } from '../../data/column-path.ts';
import type { DoubleMetric } from '../../metrics/metric.ts';
import { formatDouble } from '../../sql/format.ts';
import { sqlName, textLiteral } from '../../sql/quote.ts';
import type { ComparisonOperator } from '../model/condition.ts';
import type { Duration } from '../model/duration-condition.ts';
import { conditionOf, type DQRule } from '../model/rule.ts';
import {
  type Evaluation,
  failed,
  type Planner,
  ratioEvaluation,
  type RuleContext,
  type RulePlan,
  unsupported,
} from './plan.ts';
import { filterOf, parameter, percent, thresholdAssertion } from './rule-parts.ts';
import { emptyCheck } from './simple-rules.ts';

/**
 * Counts the rows for which a condition over the target column is true.
 * @param sql writes the condition for a column
 * @param judge turns the share of rows into the outcome
 */
function rowConditionPlan(
  rule: DQRule,
  { data }: RuleContext,
  metric: string,
  sql: (column: string) => string,
  judge: (ratio: number, metricName: string) => Evaluation,
): RulePlan {
  const target = parameter(rule, 'TargetColumn');
  const name = pathParts(data.schema, target).map(sqlName).join('.');
  if (!canResolve(() => data.resolve(name))) {
    return { evaluate: () => failed(`Column ${target} does not exist in the dataset`) };
  }
  const { where } = filterOf(rule);
  if (where !== undefined && !canResolve(() => data.resolveCondition(where))) {
    return { evaluate: () => failed('The provided where clause is invalid') };
  }
  return {
    // A value that cannot be judged counts as one that breaks the rule.
    check: emptyCheck(rule).satisfies(`coalesce(${sql(name)}, false)`, String(rule), { where }),
    evaluate({ constraintResults: [{ metric: compliance }] }) {
      const { success, value, error } = compliance as DoubleMetric;
      if (success && !Number.isNaN(value)) {
        return judge(value, `Column.${target}.${metric}`);
      }
      return success || error.code === 'EMPTY_STATE'
        ? { passed: true, reason: 'No rows matched the filter' }
        : failed(`Exception thrown while evaluating rule: ${error.message}`);
    },
  };
}

function canResolve(resolve: () => unknown): boolean {
  try {
    resolve();
    return true;
  } catch {
    return false;
  }
}

/** `DataFreshness`: a condition on how old the timestamps of a column are. */
export const dataFreshnessPlan: Planner = (rule, context) => {
  const { operator, operands } = conditionOf(rule, 'duration');
  const age = (column: string): string =>
    'round((CAST(current_timestamp() AS BIGINT) - ' +
    `CAST(to_timestamp(${column}) AS BIGINT)) / 3600, 2)`;
  return rowConditionPlan(
    rule,
    context,
    'DataFreshness.Compliance',
    (column) => compareSql(operator, age(column), operands.map(hours)),
    (ratio, metricName) => ({
      passed: ratio === 1,
      reason: ratio === 1 ? undefined : `${percent(ratio)} of rows passed`,
      metrics: { [metricName]: ratio },
    }),
  );
};

function hours({ minutes }: Duration): string {
  return formatDouble(Math.round((minutes / 60) * 10_000) / 10_000);
}

function compareSql(
  operator: ComparisonOperator,
  value: string,
  literals: readonly string[],
): string {
  switch (operator) {
    case 'between':
      return `${value} > ${literals[0]} AND ${value} < ${literals[1]}`;
    case 'not between':
      return `${value} <= ${literals[0]} OR ${value} >= ${literals[1]}`;
    case 'in':
    case 'not in':
      return `${value} ${operator} (${literals.join(', ')})`;
    default:
      return `${value} ${operator} ${literals[0]}`;
  }
}

const TYPES = new Map([
  ['BOOLEAN', 'BOOLEAN'],
  ['DATE', 'DATE'],
  ['TIMESTAMP', 'TIMESTAMP'],
  ['INTEGER', 'INT'],
  ['DOUBLE', 'DOUBLE'],
  ['FLOAT', 'FLOAT'],
  ['LONG', 'BIGINT'],
]);

/** Date formats, with what completes a value to a day and the format it then has. */
const DATE_FORMATS = new Map(
  ['-', '/'].flatMap((separator) =>
    (
      [
        ['dd-MM-yyyy', '', '', 'dd-MM-yyyy'],
        ['MM-dd-yyyy', '', '', 'MM-dd-yyyy'],
        ['yyyy-MM-dd', '', '', 'yyyy-MM-dd'],
        ['MM-yyyy', '01-', '', 'dd-MM-yyyy'],
        ['yyyy-MM', '', '-01', 'yyyy-MM-dd'],
        ['dd-MM', '', '-2000', 'dd-MM-yyyy'],
        ['MM-dd', '', '-2000', 'MM-dd-yyyy'],
      ] as const
    ).map((texts) => {
      const [format, prefix, suffix, full] = texts.map((text) => text.replaceAll('-', separator));
      return [format, { prefix, suffix, full }];
    }),
  ),
);

/** `ColumnDataType`: whether the values of a column can be read as a type. */
export const columnDataTypePlan: Planner = (rule, context) => {
  const { tags } = rule;
  const { operator, operands } = conditionOf(rule, 'string');
  if (operator !== '=' && operator !== '!=') {
    throw unsupported('Unsupported operator');
  }
  const [operand] = operands;
  const name = operand.kind === 'text' ? operand.value : String(operand);
  const decimal = /^DECIMAL\((\d+),\s*(\d+)\)$/i.exec(name);
  const type = decimal ? `DECIMAL(${decimal[1]}, ${decimal[2]})` : TYPES.get(name.toUpperCase());
  if (type === undefined) {
    throw unsupported(`Unrecognized data type: ${name}`);
  }
  if (type === 'DATE' && Object.keys(tags).length > 0 && tags.format === undefined) {
    throw unsupported('Unsupported rule format');
  }
  const isFine = thresholdAssertion(rule);
  return rowConditionPlan(
    rule,
    context,
    'ColumnDataType.Compliance',
    (column) => {
      const isDate = type === 'DATE' && tags.format !== undefined;
      const value = isDate ? parsedDateSql(column, tags.format!) : `CAST(${column} AS ${type})`;
      return `${value} ${operator === '=' ? 'IS NOT NULL' : 'IS NULL'}`;
    },
    (ratio, metricName) => ratioEvaluation(metricName, ratio, isFine),
  );
};

/** Reads a text as a date; NULL for formats that DQDL does not have. */
function parsedDateSql(column: string, format: string): string {
  const known = DATE_FORMATS.get(format);
  if (known === undefined) {
    return 'NULL';
  }
  const { prefix, suffix, full } = known;
  const text = `concat(${textLiteral(prefix)}, ${column}, ${textLiteral(suffix)})`;
  return `to_date(${text}, ${textLiteral(full)})`;
}
