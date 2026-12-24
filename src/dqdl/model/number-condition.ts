import { DeequError } from '../../errors.ts';
import { type ComparisonOperator, formatCondition, OperandCondition } from './condition.ts';

/** A number in a condition: written out, computed, or `NULL`. */
export type NumericOperand =
  | AtomicNumberOperand
  | BinaryExpressionOperand
  | FunctionCallOperand
  | NullNumericOperand;

/** A number as it was written, such as `0.95` or `-3`. */
export class AtomicNumberOperand {
  readonly operand: string;

  constructor(operand: string | number) {
    this.operand = String(operand);
  }

  get value(): number {
    return Number(this.operand);
  }

  toString(): string {
    return this.operand;
  }
}

export type NumberOperator = '+' | '-' | '*' | '/';

/** Two numbers with an operator, such as `10 * 2`. Operators apply from left to right. */
export class BinaryExpressionOperand {
  readonly operator: NumberOperator;
  readonly operand1: NumericOperand;
  readonly operand2: NumericOperand;
  readonly isParenthesized: boolean;

  constructor(
    operator: NumberOperator,
    operand1: NumericOperand,
    operand2: NumericOperand,
    isParenthesized = false,
  ) {
    this.operator = operator;
    this.operand1 = operand1;
    this.operand2 = operand2;
    this.isParenthesized = isParenthesized;
  }

  toString(): string {
    const text = `${this.operand1} ${this.operator} ${this.operand2}`;
    return this.isParenthesized ? `(${text})` : text;
  }
}

/** A call such as `avg(last(10))`. It gets its meaning from an {@link OperandEvaluator}. */
export class FunctionCallOperand {
  readonly functionName: string;
  readonly operands: readonly NumericOperand[];

  constructor(functionName: string, operands: readonly NumericOperand[]) {
    this.functionName = functionName;
    this.operands = operands;
  }

  toString(): string {
    return `${this.functionName}(${this.operands.join(',')})`;
  }
}

export class NullNumericOperand {
  toString(): string {
    return 'NULL';
  }
}

/** Computes the number that an operand stands for. */
export type OperandEvaluator = (operand: NumericOperand) => number;

/** Computes numbers and expressions; throws for `NULL` and for function calls. */
export const evaluateOperand: OperandEvaluator = (operand) => {
  if (operand instanceof AtomicNumberOperand) {
    return operand.value;
  }
  if (operand instanceof BinaryExpressionOperand) {
    const a = evaluateOperand(operand.operand1);
    const b = evaluateOperand(operand.operand2);
    switch (operand.operator) {
      case '+':
        return a + b;
      case '-':
        return a - b;
      case '*':
        return a * b;
      case '/':
        return a / b;
    }
  }
  throw new DeequError(
    'UNSUPPORTED',
    operand instanceof FunctionCallOperand
      ? `the function ${operand.functionName} is not supported`
      : 'NULL is not a number',
  );
};

/** A condition on a number, such as `between 0.5 and 1`. */
export class NumberBasedCondition extends OperandCondition<ComparisonOperator, NumericOperand> {
  readonly kind = 'number';

  /** Whether a number meets the condition. The bounds of `between` are excluded. */
  evaluate(metric: number, evaluator: OperandEvaluator = evaluateOperand): boolean {
    const [first, second] = this.operands.map(evaluator);
    switch (this.operator) {
      case 'between':
        return metric > first && metric < second;
      case 'not between':
        return metric <= first || metric >= second;
      case '>':
        return metric > first;
      case '>=':
        return metric >= first;
      case '<':
        return metric < first;
      case '<=':
        return metric <= first;
      case '=':
        return isSame(metric, first);
      case '!=':
        return !isSame(metric, first);
      case 'in':
        return this.operands.some((operand) => isSame(metric, evaluator(operand)));
      case 'not in':
        return !this.operands.some((operand) => isSame(metric, evaluator(operand)));
    }
  }

  override toSortedString(): string {
    if (this.operator !== 'in' && this.operator !== 'not in') {
      return this.toString();
    }
    const sorted = this.operands
      .map((operand) => ({ text: String(operand), value: sortValue(operand) }))
      .sort((a, b) => Number(a.value > b.value) - Number(a.value < b.value));
    return formatCondition(this.operator, sorted.map(({ text }) => text));
  }
}

/** NaN equals itself here, as in Deequ. */
function isSame(a: number, b: number): boolean {
  return a === b || Object.is(a, b);
}

/** Puts `NULL` and calls last. */
function sortValue(operand: NumericOperand): number {
  try {
    return evaluateOperand(operand);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}
