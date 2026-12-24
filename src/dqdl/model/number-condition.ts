import { DeequError, require } from '../../errors.ts';
import { type ComparisonOperator, OperandCondition } from './condition.ts';
import { decimalText } from './text.ts';

/** A number in a condition: written out, computed, or `NULL`. */
export type NumericOperand =
  | AtomicNumberOperand
  | BinaryExpressionOperand
  | FunctionCallOperand
  | NullNumericOperand;

/** A number as it was written, such as `0.95` or `-3`. */
export class AtomicNumberOperand {
  readonly kind = 'number';
  readonly operand: string;

  constructor(operand: string | number) {
    const text = typeof operand === 'number' ? decimalText(operand) : operand;
    require(/^-?\d+(\.\d+)?$/.test(text), `'${text}' is not a number that a rule can have`);
    this.operand = text;
  }

  get value(): number {
    return Number(this.operand);
  }

  toString(): string {
    return this.operand;
  }
}

/** What can be computed in a condition. No operator goes before another one. */
export type NumberOperator = '+' | '-' | '*' | '/';

/** Two numbers with an operator, such as `10 * 2`. Operators apply from left to right. */
export class BinaryExpressionOperand {
  readonly kind = 'expression';
  readonly operator: NumberOperator;
  readonly operand1: NumericOperand;
  readonly operand2: NumericOperand;
  readonly isParenthesized: boolean;

  constructor(
    operator: NumberOperator,
    operand1: NumericOperand | number,
    operand2: NumericOperand | number,
    isParenthesized = false,
  ) {
    this.operator = operator;
    this.operand1 = numericOperand(operand1);
    this.operand2 = inParentheses(numericOperand(operand2));
    this.isParenthesized = isParenthesized;
  }

  toString(): string {
    const text = `${this.operand1} ${this.operator} ${this.operand2}`;
    return this.isParenthesized ? `(${text})` : text;
  }
}

/** A call such as `avg(last(10))`. It gets its meaning from an {@link OperandEvaluator}. */
export class FunctionCallOperand {
  readonly kind = 'call';
  readonly functionName: string;
  readonly operands: readonly NumericOperand[];

  constructor(functionName: string, operands: readonly (NumericOperand | number)[]) {
    this.functionName = functionName;
    this.operands = operands.map(numericOperand);
  }

  toString(): string {
    return `${this.functionName}(${this.operands.join(',')})`;
  }
}

/** `NULL` in a condition on numbers, such as `ColumnValues "age" != NULL`. */
export class NullNumericOperand {
  readonly kind = 'null';

  toString(): string {
    return 'NULL';
  }
}

/** An expression on the right side only goes first when it stands in parentheses. */
export function inParentheses(operand: NumericOperand): NumericOperand {
  return operand.kind === 'expression' && !operand.isParenthesized
    ? new BinaryExpressionOperand(operand.operator, operand.operand1, operand.operand2, true)
    : operand;
}

function numericOperand(operand: NumericOperand | number): NumericOperand {
  return typeof operand === 'object' ? operand : new AtomicNumberOperand(operand);
}

/** Computes the number that an operand stands for. */
export type OperandEvaluator = (operand: NumericOperand) => number;

/** Computes numbers and expressions; throws for `NULL` and for function calls. */
export const evaluateOperand: OperandEvaluator = (operand) => {
  switch (operand.kind) {
    case 'number':
      return operand.value;
    case 'expression':
      return compute(
        operand.operator,
        evaluateOperand(operand.operand1),
        evaluateOperand(operand.operand2),
      );
    case 'call':
      throw new DeequError('UNSUPPORTED', `the function ${operand.functionName} is not supported`);
    case 'null':
      throw new DeequError('UNSUPPORTED', 'NULL is not a number');
  }
};

function compute(operator: NumberOperator, a: number, b: number): number {
  switch (operator) {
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

/** A condition on a number, such as `between 0.5 and 1`. */
export class NumberBasedCondition extends OperandCondition<ComparisonOperator, NumericOperand> {
  readonly kind = 'number';

  constructor(operator: ComparisonOperator, operands: readonly (NumericOperand | number)[]) {
    super(operator, operands.map(numericOperand));
  }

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
}

/** NaN equals itself here, as in Deequ. */
function isSame(a: number, b: number): boolean {
  return a === b || Object.is(a, b);
}
