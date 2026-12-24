import type { ComparisonOperator } from '../model/condition.ts';
import {
  CurrentDate,
  CurrentDateExpression,
  type DateExpression,
} from '../model/date-condition.ts';
import { Duration, type DurationUnit } from '../model/duration-condition.ts';
import {
  AtomicNumberOperand,
  BinaryExpressionOperand,
  FunctionCallOperand,
  inParentheses,
  NullNumericOperand,
  type NumberOperator,
  type NumericOperand,
} from '../model/number-condition.ts';
import { DQRuleParameterValue, type ParameterOptions } from '../model/parameter.ts';
import type { DQRuleLogicalOperator } from '../model/rule.ts';
import { Size, type SizeUnit } from '../model/size-condition.ts';
import type { StringKeyword } from '../model/string-condition.ts';
import { RESERVED, SECTIONS } from '../model/text.ts';
import { syntaxError, type Token, tokenize } from './lexer.ts';

/** A value in a condition. What a text means depends on the rule. */
export type OperandSyntax =
  | { readonly kind: 'number'; readonly operand: NumericOperand }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'keyword'; readonly keyword: StringKeyword }
  | { readonly kind: 'variable'; readonly name: string }
  | { readonly kind: 'date'; readonly expression: DateExpression }
  | { readonly kind: 'duration'; readonly duration: Duration }
  | { readonly kind: 'size'; readonly size: Size };

export interface ConditionSyntax {
  readonly operator: ComparisonOperator | 'matches' | 'not matches';
  readonly operands: readonly OperandSyntax[];
}

export interface TagSyntax {
  readonly key: string;
  readonly condition: ConditionSyntax;
}

export interface LabelsSyntax {
  /** Where the labels start in the text; other parts have it as well. */
  readonly start: number;
  readonly pairs: readonly (readonly [key: string, value: string])[];
}

export interface RuleSyntax {
  readonly kind: 'rule';
  readonly start: number;
  readonly type: string;
  /** Without a value where a variable stands. */
  readonly parameters: readonly DQRuleParameterValue[];
  readonly condition?: ConditionSyntax;
  readonly where?: string;
  readonly labels?: LabelsSyntax;
  readonly tags: readonly TagSyntax[];
}

export type TopLevelRuleSyntax =
  | RuleSyntax
  | {
      readonly kind: 'composite';
      readonly operator: DQRuleLogicalOperator;
      /** Two of them or more. */
      readonly rules: readonly TopLevelRuleSyntax[];
    }
  | {
      readonly kind: 'labelled';
      readonly rule: TopLevelRuleSyntax;
      readonly labels: LabelsSyntax;
    };

export type AnalyzerSyntax = Pick<RuleSyntax, 'start' | 'type' | 'parameters'>;

export type DictionarySyntax = readonly (readonly [key: string, value: string | string[]])[];

export interface VariableSyntax {
  readonly start: number;
  readonly name: string;
  readonly value: string | string[];
}

export interface DocumentSyntax {
  readonly metadata?: DictionarySyntax;
  readonly dataSources?: DictionarySyntax;
  readonly variables: readonly VariableSyntax[];
  readonly defaultLabels?: LabelsSyntax;
  readonly rules: readonly TopLevelRuleSyntax[];
  readonly analyzers: readonly AnalyzerSyntax[];
}

/** How deep parentheses can be nested. Reading them is recursive, so there has to be a limit. */
const MAX_DEPTH = 500;
const ORDER =
  '. The parts of a ruleset stand in this order: ' +
  'Metadata, DataSources, variables, DefaultLabels, Rules, Analyzers';
const AND = ['and', 'AND'];
const OR = ['or', 'OR'];
const OF = ['of', 'OF'];
const NULL = ['null', 'NULL'];
const KEYWORDS = [...NULL, 'empty', 'EMPTY', 'whitespaces_only', 'WHITESPACES_ONLY'];
const COMPARISONS = ['=', '>=', '>', '<=', '<'] as const;
const NUMBER_OPERATORS: readonly NumberOperator[] = ['+', '-', '*', '/'];
const DURATION_UNITS: readonly DurationUnit[] = ['days', 'hours', 'minutes'];
const SIZE_UNITS: readonly SizeUnit[] = ['B', 'KB', 'MB', 'GB', 'TB'];

/** Reads the structure of a DQDL document. */
export function parseSyntax(text: string): DocumentSyntax {
  return new SyntaxReader(text).document();
}

class SyntaxReader {
  readonly #text: string;
  readonly #tokens: readonly Token[];
  #at = 0;
  #depth = 0;

  constructor(text: string) {
    this.#text = text;
    this.#tokens = tokenize(text);
  }

  document(): DocumentSyntax {
    const metadata = this.#take('Metadata') ? this.#dictionary() : undefined;
    const dataSources = this.#take('DataSources') ? this.#dictionary() : undefined;
    const variables: VariableSyntax[] = [];
    while (this.#next.kind === 'word' && !this.#is(...SECTIONS)) {
      const { start, text: name } = this.#advance();
      variables.push({ start, name, value: this.#variableValue() });
    }
    const defaultLabels = this.#take('DefaultLabels') ? this.#labels() : undefined;
    if (!this.#is('Rules', 'Analyzers')) {
      throw this.#expected("'Rules' or 'Analyzers'", this.#next.kind === 'word' ? ORDER : '');
    }
    const rules = this.#take('Rules') ? this.#section(() => this.#topLevelRule()) : [];
    const analyzers = this.#take('Analyzers') ? this.#section(() => this.#analyzer()) : [];
    if (this.#next.kind !== 'end') {
      throw this.#expected('the end of the ruleset', this.#next.kind === 'word' ? ORDER : '');
    }
    return { metadata, dataSources, variables, defaultLabels, rules, analyzers };
  }

  get #next(): Token {
    return this.#tokens[this.#at];
  }

  /** Whether one of the given words or symbols comes next, or that many tokens later. */
  #is(...texts: readonly string[]): boolean {
    return this.#isAt(0, texts);
  }

  #isAt(offset: number, texts: readonly string[]): boolean {
    const token = this.#tokens[this.#at + offset];
    return token !== undefined && isPlain(token) && texts.includes(token.text);
  }

  #advance(): Token {
    return this.#tokens[this.#at++];
  }

  #take(...texts: readonly string[]): boolean {
    const found = this.#is(...texts);
    if (found) {
      this.#at++;
    }
    return found;
  }

  #expect(text: string): void {
    if (!this.#take(text)) {
      throw this.#expected(`'${text}'`);
    }
  }

  #expectString(): string {
    if (this.#next.kind !== 'string') {
      throw this.#expected('a text in quotes');
    }
    return this.#advance().text;
  }

  #expected(what: string, advice = ''): Error {
    const { kind, text, start } = this.#next;
    const found = kind === 'end' ? text : kind === 'string' ? `"${text}"` : `'${text}'`;
    return syntaxError(this.#text, start, `Expected ${what} but found ${found}${advice}`);
  }

  /** Counts a further level. Whoever leaves levels again sets the depth back. */
  #deeper(): void {
    this.#depth++;
    if (this.#depth > MAX_DEPTH) {
      const reason = `Parentheses and expressions can only be nested ${MAX_DEPTH} levels deep`;
      throw syntaxError(this.#text, this.#next.start, reason);
    }
  }

  /** Reads `= [...]` with any number of items. */
  #section<Item>(read: () => Item): Item[] {
    this.#expect('=');
    return this.#list(read, true);
  }

  #list<Item>(read: () => Item, canBeEmpty = false): Item[] {
    this.#expect('[');
    const items: Item[] = [];
    if (canBeEmpty && this.#take(']')) {
      return items;
    }
    do {
      items.push(read());
    } while (this.#take(','));
    if (!this.#take(']')) {
      throw this.#expected("',' or ']'");
    }
    return items;
  }

  #dictionary(): DictionarySyntax {
    this.#expect('=');
    this.#expect('{');
    const pairs: DictionarySyntax[number][] = [];
    if (this.#take('}')) {
      return pairs;
    }
    do {
      const key = this.#expectString();
      this.#expect(':');
      pairs.push([
        key,
        this.#is('[') ? this.#list(() => this.#expectString()) : this.#expectString(),
      ]);
    } while (this.#take(','));
    if (!this.#take('}')) {
      throw this.#expected("',' or '}'");
    }
    return pairs;
  }

  /** Reads what follows the word that announces labels. */
  #labels(): LabelsSyntax {
    const { start } = this.#tokens[this.#at - 1];
    const pairs = this.#section(() => {
      const key = this.#expectString();
      this.#expect('=');
      return [key, this.#expectString()] as const;
    });
    return { start, pairs };
  }

  #variableValue(): string | string[] {
    this.#expect('=');
    return this.#is('[') ? this.#list(() => this.#variableText()) : this.#variableText();
  }

  #variableText(): string {
    if (this.#is(...KEYWORDS)) {
      return this.#advance().text;
    }
    return this.#is('$') ? `$${this.#variableName()}` : this.#expectString();
  }

  #variableName(): string {
    this.#expect('$');
    if (this.#next.kind !== 'word') {
      throw this.#expected('the name of a variable');
    }
    return this.#advance().text;
  }

  /** `and` goes before `or`. */
  #topLevelRule(): TopLevelRuleSyntax {
    return this.#composite('or', OR, () =>
      this.#composite('and', AND, () => this.#singleRule()),
    );
  }

  /** Reads rules with an operator between them, or just one rule. */
  #composite(
    operator: DQRuleLogicalOperator,
    words: readonly string[],
    read: () => TopLevelRuleSyntax,
  ): TopLevelRuleSyntax {
    const rules = [read()];
    while (this.#take(...words)) {
      rules.push(read());
    }
    return rules.length === 1 ? rules[0] : { kind: 'composite', operator, rules };
  }

  #singleRule(): TopLevelRuleSyntax {
    if (!this.#take('(')) {
      return this.#rule();
    }
    this.#deeper();
    const rule = this.#topLevelRule();
    this.#depth--;
    this.#expect(')');
    return this.#take('labels') ? { kind: 'labelled', rule, labels: this.#labels() } : rule;
  }

  #rule(): RuleSyntax {
    const { start, type, parameters } = this.#typeAndParameters('a rule');
    const condition = this.#condition();
    const tags: TagSyntax[] = [];
    let where: string | undefined;
    let labels: LabelsSyntax | undefined;
    for (;;) {
      if (where === undefined && this.#take('where')) {
        where = this.#expectString();
      } else if (labels === undefined && this.#take('labels')) {
        labels = this.#labels();
      } else if (this.#take('with')) {
        tags.push(this.#tag());
      } else {
        return { kind: 'rule', start, type, parameters, condition, where, labels, tags };
      }
    }
  }

  #analyzer(): AnalyzerSyntax {
    return this.#typeAndParameters('an analyzer');
  }

  #typeAndParameters(what: string): AnalyzerSyntax {
    if (this.#next.kind !== 'word') {
      throw this.#expected(`the name of ${what} type`);
    }
    const { start, text: type } = this.#advance();
    const parameters: DQRuleParameterValue[] = [];
    for (;;) {
      const hasConnector = this.#is(...OF, ...AND) && this.#isParameter(1);
      const connectorWord = hasConnector
        ? (this.#advance().text as ParameterOptions['connectorWord'])
        : undefined;
      if (!this.#isParameter(0)) {
        return { start, type, parameters };
      }
      if (this.#is('$')) {
        const variable = this.#variableName();
        parameters.push(new DQRuleParameterValue('', { connectorWord, variable }));
      } else {
        const { kind, text } = this.#advance();
        const isQuoted = kind === 'string';
        parameters.push(new DQRuleParameterValue(text, { isQuoted, connectorWord }));
      }
    }
  }

  #isParameter(offset: number): boolean {
    const { kind } = this.#tokens[this.#at + offset];
    return (
      kind === 'string' ||
      (kind === 'word' && !this.#isAt(offset, RESERVED)) ||
      this.#isAt(offset, ['$'])
    );
  }

  #tag(): TagSyntax {
    if (this.#next.kind !== 'word') {
      throw this.#expected('the name of a tag');
    }
    const key = this.#advance().text;
    const condition = this.#condition();
    if (condition === undefined) {
      throw this.#expected('a condition');
    }
    return { key, condition };
  }

  #condition(): ConditionSyntax | undefined {
    if (this.#take('!')) {
      this.#expect('=');
      return { operator: '!=', operands: [this.#operand()] };
    }
    const comparison = COMPARISONS.find((symbol) => this.#take(symbol));
    if (comparison !== undefined) {
      return { operator: comparison, operands: [this.#operand()] };
    }
    const isNegated = this.#take('not');
    if (this.#take('between')) {
      const lower = this.#operand();
      if (!this.#take(...AND)) {
        throw this.#expected("'and'");
      }
      const operands = [lower, this.#operand()];
      return { operator: isNegated ? 'not between' : 'between', operands };
    }
    if (this.#take('in')) {
      const operands = this.#is('$') ? [this.#operand()] : this.#list(() => this.#operand());
      return { operator: isNegated ? 'not in' : 'in', operands };
    }
    if (this.#take('matches')) {
      const operands = [{ kind: 'text', text: this.#expectString() }] as const;
      return { operator: isNegated ? 'not matches' : 'matches', operands };
    }
    if (isNegated) {
      throw this.#expected("'between', 'in' or 'matches'");
    }
    return undefined;
  }

  #operand(): OperandSyntax {
    if (this.#next.kind === 'string') {
      return { kind: 'text', text: this.#advance().text };
    }
    if (this.#is('$')) {
      return { kind: 'variable', name: this.#variableName() };
    }
    if (this.#take('now()')) {
      return { kind: 'date', expression: new CurrentDate() };
    }
    if (this.#is('(') && this.#isAt(1, ['now()'])) {
      return { kind: 'date', expression: this.#shiftedNow() };
    }
    if (this.#isAt(1, DURATION_UNITS)) {
      return { kind: 'duration', duration: this.#duration() };
    }
    if (this.#isAt(1, SIZE_UNITS)) {
      const amount = this.#wholeNumber();
      return { kind: 'size', size: new Size(amount, this.#advance().text as SizeUnit) };
    }
    if (this.#is(...KEYWORDS) && !this.#isAt(1, NUMBER_OPERATORS)) {
      return { kind: 'keyword', keyword: this.#advance().text.toUpperCase() as StringKeyword };
    }
    return { kind: 'number', operand: this.#number() };
  }

  /** Reads `(now() - 3 days)`. */
  #shiftedNow(): DateExpression {
    this.#expect('(');
    this.#expect('now()');
    if (!this.#is('+', '-')) {
      throw this.#expected("'+' or '-'");
    }
    const operator = this.#advance().text as '+' | '-';
    const duration = this.#duration();
    this.#expect(')');
    return new CurrentDateExpression(operator, duration);
  }

  #duration(): Duration {
    const amount = this.#wholeNumber();
    if (!this.#is(...DURATION_UNITS)) {
      throw this.#expected("'days', 'hours' or 'minutes'");
    }
    return new Duration(amount, this.#advance().text as DurationUnit);
  }

  #wholeNumber(): number {
    if (!/^\d+$/.test(this.#next.text) || this.#next.kind !== 'number') {
      throw this.#expected('a whole number');
    }
    return Number(this.#advance().text);
  }

  #number(): NumericOperand {
    const depth = this.#depth;
    let number = this.#singleNumber();
    while (this.#is(...NUMBER_OPERATORS)) {
      this.#deeper();
      const operator = this.#advance().text as NumberOperator;
      number = new BinaryExpressionOperand(operator, number, this.#singleNumber());
    }
    this.#depth = depth;
    return number;
  }

  #singleNumber(): NumericOperand {
    if (this.#take('(')) {
      this.#deeper();
      const number = this.#number();
      this.#depth--;
      this.#expect(')');
      return inParentheses(number);
    }
    if (this.#take(...NULL)) {
      return new NullNumericOperand();
    }
    if (this.#next.kind === 'word' && this.#isAt(1, ['('])) {
      return this.#functionCall();
    }
    const sign = this.#take('-') ? '-' : '';
    if (this.#next.kind !== 'number') {
      throw this.#expected(sign === '' ? 'a value' : 'a number');
    }
    return new AtomicNumberOperand(sign + this.#advance().text);
  }

  #functionCall(): FunctionCallOperand {
    const name = this.#advance().text;
    const operands: NumericOperand[] = [];
    this.#expect('(');
    this.#deeper();
    if (!this.#take(')')) {
      do {
        operands.push(this.#number());
      } while (this.#take(','));
      if (!this.#take(')')) {
        throw this.#expected("',' or ')'");
      }
    }
    this.#depth--;
    return new FunctionCallOperand(name, operands);
  }
}

function isPlain({ kind }: Token): boolean {
  return kind !== 'string' && kind !== 'end';
}
