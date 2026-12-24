import { require } from '../../errors.ts';

/** How a condition compares a value with its operands. The bounds of `between` are excluded. */
export type ComparisonOperator =
  | 'between'
  | 'not between'
  | '>'
  | '>='
  | '<'
  | '<='
  | '='
  | '!='
  | 'in'
  | 'not in';

/** The part of a rule that says which values are fine, such as `> 0.9` or `in ["a","b"]`. */
export abstract class OperandCondition<Operator extends string, Operand extends object> {
  readonly operator: Operator;
  readonly operands: readonly Operand[];

  constructor(operator: Operator, operands: readonly Operand[]) {
    const isRange = operator === 'between' || operator === 'not between';
    const isList = operator === 'in' || operator === 'not in';
    const count = operands.length;
    require(
      isList ? count > 0 : count === (isRange ? 2 : 1),
      `A condition with '${operator}' needs ${
        isRange ? 'two operands' : isList ? 'at least one operand' : 'one operand'
      }, but has ${count}`,
    );
    this.operator = operator;
    this.operands = operands;
  }

  /** The condition as DQDL text. */
  toString(): string {
    return formatCondition(this.operator, this.operands.map(String));
  }
}

export function formatCondition(operator: string, operands: readonly string[]): string {
  switch (operator) {
    case 'between':
    case 'not between':
      return `${operator} ${operands[0]} and ${operands[1]}`;
    case 'in':
    case 'not in':
      return `${operator} [${operands.join(',')}]`;
    default:
      return `${operator} ${operands[0]}`;
  }
}
