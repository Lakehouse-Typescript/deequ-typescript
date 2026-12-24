import { DeequError } from '../../errors.ts';
import { unescapeSql } from '../../sql/lexer.ts';
import { formatCondition, OperandCondition } from './condition.ts';
import { DATE, quote, TIME } from './text.ts';
import { textOf, textsOf, type Variables } from './variables.ts';

/** How a condition compares texts. `matches` wants a pattern that fits the whole text. */
export type StringConditionOperator = '=' | '!=' | 'in' | 'not in' | 'matches' | 'not matches';

/** A word that stands for texts one cannot see. */
export type StringKeyword = 'NULL' | 'EMPTY' | 'WHITESPACES_ONLY';

/** A text in a condition: written out, a keyword, or the one that a variable stands for. */
export type StringOperand = QuotedStringOperand | KeywordStringOperand | VariableReferenceOperand;

/** A text such as `"open"` in a condition. */
export class QuotedStringOperand {
  readonly kind = 'text';
  /** The text that is meant. */
  readonly value: string;
  /** How it is written between the quotes, where a backslash starts an escape sequence. */
  readonly text: string;

  constructor(value: string, text = escaped(value)) {
    this.value = value;
    this.text = text;
  }

  toString(): string {
    return quote(this.text);
  }
}

/** A word such as `EMPTY` in a condition on texts. */
export class KeywordStringOperand {
  readonly kind = 'keyword';
  readonly operand: StringKeyword;

  constructor(operand: StringKeyword) {
    this.operand = operand;
  }

  toString(): string {
    return this.operand;
  }
}

/** A variable such as `$countries`. The ruleset has its value. */
export class VariableReferenceOperand {
  readonly kind = 'variable';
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
    operands: readonly (StringOperand | string)[],
    unresolvedOperands?: readonly StringOperand[],
  ) {
    const isPattern = operator === 'matches' || operator === 'not matches';
    super(operator, operands.map(isPattern ? patternOperand : stringOperand));
    this.unresolvedOperands = unresolvedOperands;
  }

  /** The condition with the values of variables in place of these. */
  resolve(variables: Variables): StringBasedCondition {
    const { operator, operands } = this;
    if (operands.every(({ kind }) => kind !== 'variable')) {
      return this;
    }
    const isList = operator === 'in' || operator === 'not in';
    const resolved = operands.flatMap((operand) => {
      if (operand.kind !== 'variable') {
        return [operand];
      }
      const { variableName } = operand;
      return isList
        ? textsOf(variables, variableName).map(listedText)
        : [singleText(textOf(variables, variableName))];
    });
    return new StringBasedCondition(operator, resolved, operands);
  }

  override toString(): string {
    const operands = this.unresolvedOperands ?? this.operands;
    return operands.length === 1 && operands[0].kind === 'variable'
      ? `${this.operator} ${operands[0]}`
      : formatCondition(this.operator, operands.map(String));
  }
}

function stringOperand(operand: StringOperand | string): StringOperand {
  return typeof operand === 'string' ? new QuotedStringOperand(operand) : operand;
}

/** The backslashes of a pattern belong to the pattern. */
function patternOperand(operand: StringOperand | string): StringOperand {
  if (typeof operand !== 'string' && operand.kind !== 'text') {
    throw new DeequError('INVALID_ARGUMENT', `A pattern has to be a text, not ${operand}`);
  }
  const pattern = typeof operand === 'string' ? operand : operand.value;
  return new QuotedStringOperand(pattern, pattern);
}

/** Reads a text that stands on its own. It can have the escape sequences of SQL, such as `\n`. */
export function singleText(text: string): QuotedStringOperand {
  return new QuotedStringOperand(unescapeSql(text), text);
}

/** Reads a text of a list, where a backslash only keeps the next character as it is. */
export function listedText(text: string): QuotedStringOperand {
  return new QuotedStringOperand(text.replace(/\\(.)/g, '$1'), text);
}

/** Writes a text so that it is read neither as an escape sequence nor as a date. */
function escaped(value: string): string {
  const text = value.replaceAll('\\', '\\\\');
  return DATE.test(value) || TIME.test(value) ? text.replace(/[-:]/, '\\$&') : text;
}
