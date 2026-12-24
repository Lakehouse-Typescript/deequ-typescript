import { require } from '../../errors.ts';

/** How a condition compares a value with its operands. */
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
    require(
      isRange ? operands.length === 2 : operands.length > 0,
      `A condition with '${operator}' needs ${isRange ? 'two operands' : 'an operand'}`,
    );
    this.operator = operator;
    this.operands = operands;
  }

  /** The condition as DQDL text. */
  toString(): string {
    return formatCondition(this.operator, this.operands.map(String));
  }

  /** The same, with the values of a list in order. Equal for lists that differ in order only. */
  toSortedString(): string {
    const texts = this.operands.map(String);
    const isList = this.operator === 'in' || this.operator === 'not in';
    return formatCondition(this.operator, isList ? texts.sort() : texts);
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
