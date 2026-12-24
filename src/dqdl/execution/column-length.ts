import { quoted } from '../../sql/quote.ts';
import { AtomicNumberOperand } from '../model/number-condition.ts';
import { conditionOf } from '../model/rule.ts';
import { checkPlan, type Planner, unsupported } from './plan.ts';
import { filterOf, numberAssertion, parameter } from './rule-parts.ts';
import { numberLiteral } from './column-values.ts';
import { emptyCheck } from './simple-rules.ts';

/**
 * `ColumnLength`: a condition on the lengths of texts. The shortest and longest text decide it
 * where they can; conditions that every row has to be looked at for see NULL as an empty text.
 */
export const columnLengthPlan: Planner = (rule, context) => {
  const column = parameter(rule, 'TargetColumn');
  const condition = conditionOf(rule, 'number');
  const { operator, operands } = condition;
  const numbers = operands.filter((operand) => operand instanceof AtomicNumberOperand);
  if (numbers.length < operands.length) {
    throw unsupported('ColumnLength rule only supports atomic operands in conditions.');
  }
  const where = filterOf(rule);
  const empty = emptyCheck(rule);
  const [first, last] = numbers.map(({ value }) => value);
  const minimum = `Column.${column}.MinimumLength`;
  const maximum = `Column.${column}.MaximumLength`;
  switch (operator) {
    case '>':
    case '>=':
      return checkPlan(context, empty.hasMinLength(column, numberAssertion(rule), where), [
        minimum,
      ]);
    case '<':
    case '<=':
      return checkPlan(context, empty.hasMaxLength(column, numberAssertion(rule), where), [
        maximum,
      ]);
    case '=':
    case 'between': {
      const isEqual = operator === '=';
      const check = empty
        .hasMinLength(column, (length) => (isEqual ? length === first : length > first), where)
        .hasMaxLength(column, (length) => (isEqual ? length === first : length < last), where);
      return checkPlan(context, check, [minimum, maximum]);
    }
  }
  const name = quoted(column);
  const length = `length(${name})`;
  const list = numbers.map(numberLiteral);
  const nullable = condition.evaluate(0) ? `${name} IS NULL OR` : `${name} IS NOT NULL AND`;
  const isFine =
    operator === 'not between'
      ? `(${length} <= ${list[0]} OR ${length} >= ${list[1]})`
      : `${length} ${operator === 'in' ? 'IN' : 'NOT IN'} (${list.join(', ')})`;
  const check = empty.satisfies(`${nullable} ${isFine}`, String(rule), {
    ...where,
    columns: [column],
  });
  return checkPlan(context, check, [`Column.${column}.LengthCompliance`]);
};
