import { type Assertion } from '../../constraints/factories.ts';
import { isOne } from '../../checks/check.ts';
import { doubleLiteral } from '../../constraints/conditions.ts';
import { DOUBLE } from '../../types/data-type.ts';
import { JavaFormat } from '../../sql/functions/java-format.ts';
import { type DQRule, conditionOf } from '../model/rule.ts';
import type { AtomicNumberOperand } from '../model/number-condition.ts';
import { unsupported } from './plan.ts';

/** The value of a parameter. */
export function parameter(rule: DQRule, name: string): string {
  const value = rule.parameters[name];
  if (value === undefined) {
    throw unsupported(`${rule.ruleType} rule requires a ${name} parameter`);
  }
  return value;
}

/** The columns that a rule is about. */
export function targetColumns(rule: DQRule): string[] {
  return Object.entries(rule.parameters)
    .filter(([name]) => name.startsWith('TargetColumn'))
    .map(([, value]) => value);
}

/** The rows a rule looks at. */
export function filterOf({ whereClause }: DQRule): { readonly where?: string } {
  return whereClause === undefined ? {} : { where: whereClause };
}

/** The condition of a rule on a number. */
export function numberAssertion(rule: DQRule): Assertion {
  const condition = conditionOf(rule, 'number');
  return (value) => condition.evaluate(value);
}

/** The condition on the share of rows that are fine; all of them have to be unless it is given. */
export function thresholdAssertion({ thresholdCondition }: DQRule): Assertion {
  return thresholdCondition === undefined ? isOne : (ratio) => thresholdCondition.evaluate(ratio);
}

/** Whole numbers beyond the range of a double keep all their digits. */
export function numberLiteral({ operand, value }: AtomicNumberOperand): string {
  const isBig = /^-?\d+$/.test(operand) && !Number.isSafeInteger(value);
  return isBig ? operand : doubleLiteral(value);
}

/** How the metrics of some columns are named. */
export function instanceOf(columns: readonly string[]): string {
  switch (columns.length) {
    case 0:
      return 'Dataset.*';
    case 1:
      return `Column.${columns[0]}`;
    default:
      return `Multicolumn.${columns.join(',')}`;
  }
}

const TWO_DIGITS = new JavaFormat('%.2f', [DOUBLE]);

/** A ratio such as `33.33%`. */
export function percent(ratio: number): string {
  return `${TWO_DIGITS.format([ratio * 100])}%`;
}
