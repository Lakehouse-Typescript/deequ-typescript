import { findTimeZone, fromLocalMicros, splitMicros, toLocalMicros } from '../../sql/datetime.ts';
import { unescapeSql } from '../../sql/lexer.ts';
import type { ComparisonOperator } from '../model/condition.ts';
import {
  DateBasedCondition,
  type DateExpression,
  NullDateExpression,
  StaticDate,
  StaticDateTime,
} from '../model/date-condition.ts';
import { DurationBasedCondition } from '../model/duration-condition.ts';
import {
  AtomicNumberOperand,
  NullNumericOperand,
  NumberBasedCondition,
} from '../model/number-condition.ts';
import { DQRuleParameterValue } from '../model/parameter.ts';
import { type Condition, DQAnalyzer, DQRule, type Labels, Tag } from '../model/rule.ts';
import { type DQRuleType, findRuleType } from '../model/rule-type.ts';
import { DQRuleset } from '../model/ruleset.ts';
import { Size, SizeBasedCondition } from '../model/size-condition.ts';
import {
  KeywordStringOperand,
  QuotedStringOperand,
  StringBasedCondition,
  type StringConditionOperator,
  type StringOperand,
  VariableReferenceOperand,
} from '../model/string-condition.ts';
import { rulesetError } from './lexer.ts';
import {
  type ConditionSyntax,
  type DictionarySyntax,
  type DocumentSyntax,
  type LabelsSyntax,
  type OperandSyntax,
  parseSyntax,
  type RuleSyntax,
  type TopLevelRuleSyntax,
} from './syntax.ts';

/** Reads rulesets that are written in the Data Quality Definition Language. */
export class DQDLParser {
  /** Throws a `DeequError` with the code `INVALID_RULESET` when the text has a mistake. */
  parse(dqdl: string): DQRuleset {
    return new RulesetBuilder(parseSyntax(dqdl)).build();
  }
}

type Kind = Condition['kind'];

const MAX_LABELS = 10;
const MAX_LABEL_KEY = 128;
const MAX_LABEL_VALUE = 256;
const MINUTE = 60_000_000;

/** Gives the parts of a document their meaning and checks that they fit together. */
class RulesetBuilder {
  readonly #document: DocumentSyntax;
  readonly #variables = new Map<string, string | string[]>();
  #defaultLabels: Labels = {};

  constructor(document: DocumentSyntax) {
    this.#document = document;
  }

  build(): DQRuleset {
    const { dataSources, defaultLabels } = this.#document;
    const metadata = dictionary(this.#document.metadata, ['Version'], 'Metadata');
    const sources = dictionary(dataSources, ['Primary', 'AdditionalDataSources'], 'Sources');
    const additional = sources.get('AdditionalDataSources') ?? [];
    if (typeof additional === 'string') {
      throw rulesetError('Additional sources must be an array of values.');
    }
    this.#document.variables.forEach(([name, value]) => this.#declare(name, value));
    if (defaultLabels !== undefined) {
      this.#defaultLabels = this.#labels(defaultLabels);
    }
    const rules = this.#document.rules.map((rule) => this.#topLevelRule(rule));
    const analyzers = this.#document.analyzers.map((analyzer) => this.#analyzer(analyzer));
    if (rules.length === 0 && analyzers.length === 0) {
      throw rulesetError('No rules or analyzers provided.');
    }
    const primary = sources.get('Primary');
    return new DQRuleset(rules, {
      analyzers,
      metadata: Object.fromEntries([...metadata].map(([key, value]) => [key, asText(value)])),
      primarySourceName: primary === undefined ? undefined : asText(primary),
      additionalDataSourcesNames: additional,
      variables: Object.fromEntries(this.#variables),
      defaultLabels: this.#defaultLabels,
    });
  }

  #declare(name: string, value: string | string[]): void {
    if (/^[._]/.test(name)) {
      throw rulesetError(`Variable name '${name}' cannot start with '.' or '_'`);
    }
    if (this.#variables.has(name)) {
      throw rulesetError(`Variable '${name}' is already defined`);
    }
    if ([value].flat().some((text) => /\$[a-zA-Z_]/.test(text))) {
      throw rulesetError(`Nested variables are not supported in variable '${name}'`);
    }
    this.#variables.set(name, value);
  }

  #topLevelRule(syntax: TopLevelRuleSyntax): DQRule {
    switch (syntax.kind) {
      case 'rule':
        return this.#rule(syntax);
      case 'labelled':
        return this.#topLevelRule(syntax.rule).withLabels(this.#labels(syntax.labels));
      case 'composite':
        return DQRule.composite(
          syntax.operator,
          syntax.rules.map((rule) => this.#topLevelRule(rule)),
          { defaultLabels: this.#defaultLabels },
        );
    }
  }

  #rule(syntax: RuleSyntax): DQRule {
    const { type, where } = syntax;
    const ruleType = findRuleType(type, syntax.parameters.length);
    if (ruleType === undefined) {
      throw rulesetError(`Rule Type: ${type} is not valid`);
    }
    if (ruleType.isAnalyzerOnly) {
      throw rulesetError(`Analyzer Type: ${type} is not supported in rules section`);
    }
    if (where !== undefined && !ruleType.isWhereClauseSupported) {
      throw rulesetError(`Where clause is not supported for rule type: ${type}`);
    }
    if (where === '') {
      throw rulesetError(`Empty where condition provided for rule type: ${type}`);
    }
    const { tags, thresholdCondition } = this.#tags(syntax, ruleType);
    const labels = syntax.labels && this.#labels(syntax.labels);
    const timeZone = tags.find(({ key }) => key === 'timeZone')?.value ?? 'UTC';
    const condition = this.#ruleCondition(syntax.condition, ruleType, timeZone);
    return new DQRule(type, {
      parameters: this.#parameters(syntax, ruleType),
      condition,
      thresholdCondition,
      whereClause: where,
      tags,
      labels,
      defaultLabels: this.#defaultLabels,
    });
  }

  #analyzer({ type, parameters }: Pick<RuleSyntax, 'type' | 'parameters'>): DQAnalyzer {
    const ruleType = findRuleType(type, parameters.length);
    if (ruleType === undefined) {
      throw rulesetError(`Analyzer Type: ${type} is not valid`);
    }
    if (ruleType.returnTypes.every((returned) => returned === 'boolean')) {
      throw rulesetError(`Analyzer Type: ${type} is not supported`);
    }
    return new DQAnalyzer(type, this.#parameters({ type, parameters }, ruleType));
  }

  #parameters(
    { type, parameters }: Pick<RuleSyntax, 'type' | 'parameters'>,
    ruleType: DQRuleType,
  ): Record<string, DQRuleParameterValue> {
    const values = parameters.map((parameter) => this.#resolveParameter(parameter));
    const isNumbered = values.length > 1 || (type !== 'Uniqueness' && type !== 'IsUnique');
    const named = ruleType.parameters.flatMap(({ name, isVarArg }, i) =>
      isVarArg
        ? values.slice(i).map((value, j) => [isNumbered ? name + (i + j + 1) : name, value])
        : [[name, values[i]]],
    );
    return Object.fromEntries(named);
  }

  #resolveParameter(parameter: DQRuleParameterValue): DQRuleParameterValue {
    const { variable, connectorWord } = parameter;
    if (variable === undefined) {
      return parameter;
    }
    const value = this.#textVariable(variable, 'parameters');
    return new DQRuleParameterValue(value, { connectorWord, variable });
  }

  #variable(name: string, place: string): string | string[] {
    const value = this.#variables.get(name);
    if (value === undefined) {
      throw rulesetError(`Error resolving ${place}: Variable not found: ${name}`);
    }
    return value;
  }

  /** The value of a variable that has to be a single text. */
  #textVariable(name: string, place: string): string {
    const value = this.#variable(name, place);
    if (typeof value !== 'string') {
      throw rulesetError(
        `Error resolving ${place}: Invalid variable type for '${name}': ` +
          'expected STRING, but got STRING_ARRAY',
      );
    }
    return value;
  }

  #tags(
    { type, tags }: RuleSyntax,
    ruleType: DQRuleType,
  ): { tags: Tag[]; thresholdCondition?: NumberBasedCondition } {
    const found = new Map<string, Tag>();
    let thresholdCondition: NumberBasedCondition | undefined;
    for (const { key, condition } of tags) {
      const isText = fits(condition, 'string');
      if (!isText && !fits(condition, 'number')) {
        throw rulesetError(`Invalid tag provided for rule type: ${type}`);
      }
      if (!isText && key.toLowerCase() === 'threshold') {
        if (!ruleType.isThresholdSupported) {
          throw rulesetError(`Threshold condition not supported for rule type: ${type}`);
        }
        if (thresholdCondition !== undefined) {
          throw rulesetError('Only one threshold condition at a time is supported.');
        }
        thresholdCondition = numberCondition(condition);
        continue;
      }
      if (condition.operator !== '=') {
        const kind = isText ? 'String' : 'Number';
        throw rulesetError(`${kind} tags only support the equality operator.`);
      }
      const [operand] = condition.operands;
      const text = String(isText ? writtenText(operand) : numberOf(operand));
      const value =
        operand.kind === 'variable' ? this.#textVariable(operand.name, 'tags') : undefined;
      found.set(key, new Tag(key, text, value));
    }
    return { tags: [...found.values()], thresholdCondition };
  }

  #labels(syntax: LabelsSyntax): Labels {
    if (syntax.length === 0) {
      throw rulesetError('Labels must have at least one label');
    }
    if (Object.keys(this.#defaultLabels).length + syntax.length > MAX_LABELS) {
      throw rulesetError(`Number of labels exceed maximum allowed (MAX: ${MAX_LABELS})`);
    }
    const labels = new Map<string, string>();
    for (const [key, value] of syntax) {
      if (labels.has(key)) {
        throw rulesetError('Duplicate label key. Key must be unique.');
      }
      if (key === '' || value === '') {
        throw rulesetError('Label key or value cannot be empty');
      }
      checkLength('key', key, MAX_LABEL_KEY);
      checkLength('value', value, MAX_LABEL_VALUE);
      labels.set(key, value);
    }
    return Object.fromEntries(labels);
  }

  #ruleCondition(
    syntax: ConditionSyntax | undefined,
    { ruleTypeName, returnTypes }: DQRuleType,
    timeZone: string,
  ): Condition | undefined {
    if (syntax === undefined && returnTypes.includes('boolean')) {
      return undefined;
    }
    const kind =
      syntax && KINDS.find((known) => returnTypes.includes(known) && fits(syntax, known));
    if (syntax === undefined || kind === undefined) {
      if (syntax !== undefined && returnTypes.includes('size') && fits(syntax, 'number')) {
        return sizeInBytes(syntax);
      }
      throw rulesetError(
        `Unexpected condition for rule of type ${ruleTypeName} ` +
          `with ${returnTypes[0]} return type`,
      );
    }
    const operator = syntax.operator as ComparisonOperator;
    switch (kind) {
      case 'number':
        return numberCondition(syntax);
      case 'string':
        return this.#stringCondition(syntax);
      case 'date':
        return new DateBasedCondition(
          operator,
          syntax.operands.map((operand) => dateOf(operand, timeZone)),
        );
      case 'duration':
        return new DurationBasedCondition(
          operator,
          syntax.operands.flatMap((part) => (part.kind === 'duration' ? [part.duration] : [])),
        );
      case 'size':
        return new SizeBasedCondition(
          operator,
          syntax.operands.flatMap((part) => (part.kind === 'size' ? [part.size] : [])),
        );
    }
  }

  #stringCondition({ operator, operands }: ConditionSyntax): StringBasedCondition {
    return new StringBasedCondition(
      operator as StringConditionOperator,
      operands.flatMap((operand) => this.#stringOperands(operand, operator)),
      operands.map(writtenText),
    );
  }

  /** The operands with the values of variables in place of these. */
  #stringOperands(
    operand: OperandSyntax,
    operator: ConditionSyntax['operator'],
  ): readonly StringOperand[] {
    const isList = operator === 'in' || operator === 'not in';
    if (operand.kind === 'variable') {
      const value = isList
        ? this.#variable(operand.name, 'condition')
        : this.#textVariable(operand.name, 'condition');
      return typeof value === 'string' ? [singleText(value)] : value.map(listedText);
    }
    if (operand.kind !== 'text') {
      return [writtenText(operand)];
    }
    if (operator === 'matches' || operator === 'not matches') {
      return [new QuotedStringOperand(escapeQuotes(operand.text), operand.text)];
    }
    return [isList ? listedText(operand.text) : singleText(operand.text)];
  }
}

function dictionary(
  syntax: DictionarySyntax | undefined,
  allowed: readonly string[],
  section: string,
): Map<string, string | string[]> {
  if (syntax?.length === 0) {
    throw rulesetError('Empty dictionary provided');
  }
  const entries = new Map(syntax?.map(([key, value]) => [removeEscapes(key), value]));
  if ([...entries.keys()].some((key) => !allowed.includes(key))) {
    throw rulesetError(`Unsupported key provided in ${section} section`);
  }
  return entries;
}

function asText(value: string | string[]): string {
  return typeof value === 'string' ? value : `[${value.join(',')}]`;
}

function checkLength(part: string, text: string, maximum: number): void {
  if (text.length > maximum) {
    throw rulesetError(
      `Label ${part} has length ${text.length} exceeding the maximum length of ` +
        `${maximum} characters`,
    );
  }
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^(\d{1,2}):(\d{2})( AM| PM)$|^(\d{2}):(\d{2})$/;

/** The kinds of conditions, those first that win when a condition can be read in several ways. */
const KINDS: readonly Kind[] = ['number', 'date', 'string', 'duration', 'size'];

const isNull = (operand: OperandSyntax): boolean =>
  operand.kind === 'keyword' && operand.keyword === 'NULL';

const FITS: Readonly<Record<Kind, (operand: OperandSyntax) => boolean>> = {
  number: (operand) => operand.kind === 'number' || isNull(operand),
  date: (operand) =>
    operand.kind === 'date' ||
    isNull(operand) ||
    (operand.kind === 'text' && (DATE.test(operand.text) || TIME.test(operand.text))),
  string: ({ kind }) => kind === 'text' || kind === 'keyword' || kind === 'variable',
  duration: ({ kind }) => kind === 'duration',
  size: ({ kind }) => kind === 'size',
};

/** Whether a condition can be read as one of a kind. */
function fits({ operator, operands }: ConditionSyntax, kind: Kind): boolean {
  const isKnown =
    kind === 'string'
      ? ['=', '!=', 'in', 'not in', 'matches', 'not matches'].includes(operator)
      : operator !== 'matches' && operator !== 'not matches';
  return isKnown && operands.every(FITS[kind]);
}

function numberCondition({ operator, operands }: ConditionSyntax): NumberBasedCondition {
  return new NumberBasedCondition(operator as ComparisonOperator, operands.map(numberOf));
}

function numberOf(operand: OperandSyntax): NumberBasedCondition['operands'][number] {
  return operand.kind === 'number' ? operand.operand : new NullNumericOperand();
}

/** Reads plain numbers as numbers of bytes. */
function sizeInBytes({ operator, operands }: ConditionSyntax): SizeBasedCondition {
  const sizes = operands.map(numberOf).map((operand) => {
    if (!(operand instanceof AtomicNumberOperand) || !Number.isInteger(operand.value)) {
      throw rulesetError('Error parsing condition for return type: SIZE');
    }
    return new Size(operand.value, 'B');
  });
  return new SizeBasedCondition(operator as ComparisonOperator, sizes);
}

function dateOf(operand: OperandSyntax, timeZone: string): DateExpression {
  if (operand.kind === 'date') {
    return operand.expression;
  }
  if (operand.kind !== 'text') {
    return new NullDateExpression();
  }
  return DATE.test(operand.text)
    ? new StaticDate(operand.text)
    : new StaticDateTime(timeOfToday(operand.text, timeZone), operand.text);
}

/** The moment of today, by the calendar of a time zone, at which its clocks show a time. */
function timeOfToday(text: string, timeZone: string): Date {
  const [, hour12, minute12, half, hour24, minute24] = TIME.exec(text)!;
  const isValid = half === undefined ? Number(hour24) < 24 : Number(hour12) <= 12;
  const minutes = Number(minute12 ?? minute24);
  if (!isValid || minutes > 59) {
    throw rulesetError(`Error Parsing Date: ${text}. It is not a time of the day.`);
  }
  const hours =
    half === undefined ? Number(hour24) : (Number(hour12) % 12) + (half === ' PM' ? 12 : 0);
  const zone = findTimeZone(timeZone);
  if (zone === undefined) {
    throw rulesetError(`Error Parsing Time Zone: ${timeZone}. It is not a known time zone.`);
  }
  const { days } = splitMicros(toLocalMicros(Date.now() * 1000, zone));
  const local = (days * 1440 + hours * 60 + minutes) * MINUTE;
  return new Date(Number(fromLocalMicros(local, zone)) / 1000);
}

/** The operand as it is written. */
function writtenText(operand: OperandSyntax): StringOperand {
  switch (operand.kind) {
    case 'text':
      return new QuotedStringOperand(operand.text);
    case 'variable':
      return new VariableReferenceOperand(operand.name);
    case 'keyword':
      return new KeywordStringOperand(operand.keyword);
    default:
      throw new TypeError(`A ${operand.kind} is not a text`);
  }
}

/** A text on its own may have the escape sequences of SQL, such as `\n`. */
function singleText(text: string): QuotedStringOperand {
  return new QuotedStringOperand(escapeQuotes(text), unescapeSql(text));
}

/** A text in a list has a backslash only in front of quotes and backslashes. */
function listedText(text: string): QuotedStringOperand {
  const value = removeEscapes(text);
  return new QuotedStringOperand(escapeQuotes(value), value);
}

function removeEscapes(text: string): string {
  return text.replace(/\\(.)/g, '$1');
}

/** Puts a backslash before single quotes that have none. */
function escapeQuotes(text: string): string {
  return text.replace(/(?<!\\)'/g, "\\'");
}
