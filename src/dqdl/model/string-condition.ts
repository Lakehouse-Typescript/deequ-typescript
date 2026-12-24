import { formatCondition, OperandCondition } from './condition.ts';

export type StringConditionOperator = '=' | '!=' | 'in' | 'not in' | 'matches' | 'not matches';

/** A word that stands for texts one cannot see. */
export type StringKeyword = 'NULL' | 'EMPTY' | 'WHITESPACES_ONLY';

export type StringOperand = QuotedStringOperand | KeywordStringOperand | VariableReferenceOperand;

export class QuotedStringOperand {
  /** The text between the quotes as it was written, with its backslashes. */
  readonly operand: string;
  /** The text that is meant. */
  readonly value: string;

  constructor(operand: string, value = operand) {
    this.operand = operand;
    this.value = value;
  }

  toString(): string {
    return `"${this.operand}"`;
  }
}

export class KeywordStringOperand {
  readonly operand: StringKeyword;

  constructor(operand: StringKeyword) {
    this.operand = operand;
  }

  toString(): string {
    return this.operand;
  }
}

/** A variable such as `$countries`. */
export class VariableReferenceOperand {
  readonly variableName: string;

  constructor(variableName: string) {
    this.variableName = variableName;
  }

  toString(): string {
    return `$${this.variableName}`;
  }
}

/** A condition on a text, such as `in ["a","b"]` or `matches "[a-z]+"`. */
export class StringBasedCondition extends OperandCondition<StringConditionOperator, StringOperand> {
  readonly kind = 'string';
  /** The operands as they were written, when variables among them were replaced. */
  readonly unresolvedOperands?: readonly StringOperand[];

  constructor(
    operator: StringConditionOperator,
    operands: readonly StringOperand[],
    unresolvedOperands?: readonly StringOperand[],
  ) {
    super(operator, operands);
    this.unresolvedOperands = unresolvedOperands;
  }

  override toString(): string {
    const operands = this.unresolvedOperands ?? this.operands;
    return operands.length === 1 && operands[0] instanceof VariableReferenceOperand
      ? `${this.operator} ${operands[0]}`
      : formatCondition(this.operator, operands.map(String));
  }

  /** @param options `lowerCase` makes conditions equal that differ in upper and lower case only */
  override toSortedString({ lowerCase = false }: { readonly lowerCase?: boolean } = {}): string {
    const texts = this.operands.map((operand) =>
      lowerCase && operand instanceof QuotedStringOperand
        ? String(operand).toLowerCase()
        : String(operand),
    );
    return formatCondition(this.operator, texts.sort());
  }
}
