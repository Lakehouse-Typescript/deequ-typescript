import { DeequError } from '../../errors.ts';
import { findTimeZone } from '../../sql/datetime.ts';
import type { ComparisonOperator } from '../model/condition.ts';
import {
  DateBasedCondition,
  type DateExpression,
  NullDateExpression,
  StaticDate,
  StaticDateTime,
} from '../model/date-condition.ts';
import { DurationBasedCondition } from '../model/duration-condition.ts';
import { checkLabels, type Labels } from '../model/labels.ts';
import {
  NullNumericOperand,
  NumberBasedCondition,
  type NumericOperand,
} from '../model/number-condition.ts';
import type { DQRuleParameterValue } from '../model/parameter.ts';
import { type Condition, DQAnalyzer, DQRule, Tag } from '../model/rule.ts';
import { checkRule, conditionAdvice, isRuleType, ruleTypeOf } from '../model/rule-check.ts';
import { type DQRuleType, findRuleType, parameterNames } from '../model/rule-type.ts';
import { DQRuleset } from '../model/ruleset.ts';
import { Size, SizeBasedCondition } from '../model/size-condition.ts';
import {
  KeywordStringOperand,
  listedText,
  singleText,
  StringBasedCondition,
  type StringConditionOperator,
  type StringOperand,
  VariableReferenceOperand,
} from '../model/string-condition.ts';
import { DATE, TIME } from '../model/text.ts';
import { checkVariable, textOf } from '../model/variables.ts';
import { rulesetError, syntaxError } from './lexer.ts';
import {
  type AnalyzerSyntax,
  type ConditionSyntax,
  type DictionarySyntax,
  type DocumentSyntax,
  type LabelsSyntax,
  type OperandSyntax,
  parseSyntax,
  type RuleSyntax,
  type TopLevelRuleSyntax,
  type VariableSyntax,
} from './syntax.ts';

/** Reads rulesets that are written in the Data Quality Definition Language. */
export class DQDLParser {
  /** Throws a `DeequError` with the code `INVALID_RULESET` when the text has a mistake. */
  parse(dqdl: string): DQRuleset {
    return new RulesetBuilder(dqdl).build();
  }
}

type Kind = Condition['kind'];

/** Gives the parts of a document their meaning and checks that they fit together. */
class RulesetBuilder {
  readonly #text: string;
  readonly #document: DocumentSyntax;
  readonly #variables: Record<string, string | string[]> = {};
  #defaultLabels: Labels = {};

  constructor(text: string) {
    this.#text = text;
    this.#document = parseSyntax(text);
  }

  build(): DQRuleset {
    const { dataSources, defaultLabels } = this.#document;
    const metadata = dictionary(this.#document.metadata, ['Version'], 'Metadata');
    const sources = dictionary(dataSources, ['Primary', 'AdditionalDataSources'], 'Sources');
    const additional = sources.get('AdditionalDataSources') ?? [];
    if (typeof additional === 'string') {
      throw rulesetError('Additional sources must be an array of values.');
    }
    this.#document.variables.forEach((variable) => this.#declare(variable));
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
      variables: this.#variables,
      defaultLabels: this.#defaultLabels,
    });
  }

  /** Builds something. The message of an error gets the position unless it has one already. */
  #at<Result>(start: number, build: () => Result): Result {
    try {
      return build();
    } catch (error) {
      if (error instanceof DeequError && !error.message.startsWith('Parsing Error: ')) {
        throw syntaxError(this.#text, start, error.message);
      }
      throw error;
    }
  }

  #declare({ start, name, value }: VariableSyntax): void {
    if (Object.hasOwn(this.#variables, name)) {
      throw syntaxError(this.#text, start, `Variable '${name}' is already defined`);
    }
    this.#at(start, () => checkVariable(name, value));
    this.#variables[name] = value;
  }

  #labels({ start, pairs }: LabelsSyntax): Labels {
    const labels = Object.fromEntries(pairs);
    if (pairs.length === 0) {
      throw syntaxError(this.#text, start, 'Labels must have at least one label');
    }
    if (Object.keys(labels).length < pairs.length) {
      throw syntaxError(this.#text, start, 'Duplicate label key. Key must be unique.');
    }
    this.#at(start, () => checkLabels(labels, this.#defaultLabels));
    return labels;
  }

  #topLevelRule(syntax: TopLevelRuleSyntax): DQRule {
    switch (syntax.kind) {
      case 'rule':
        return this.#at(syntax.start, () => this.#rule(syntax));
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
    checkConnectors(syntax);
    const ruleType = ruleTypeOf(syntax.type, syntax.parameters.length);
    const { tags, thresholdCondition } = this.#tags(syntax);
    const rule = new DQRule(ruleType.ruleTypeName, {
      parameters: namedParameters(ruleType, syntax.parameters),
      condition: syntax.condition && ruleCondition(syntax.condition, ruleType),
      thresholdCondition,
      whereClause: syntax.where,
      tags,
      labels: syntax.labels && this.#labels(syntax.labels),
      defaultLabels: this.#defaultLabels,
    }).resolve(this.#variables);
    checkRule(rule);
    checkTimeZone(rule);
    return rule;
  }

  #analyzer({ start, type, parameters }: AnalyzerSyntax): DQAnalyzer {
    return this.#at(start, () => {
      const ruleType = ruleTypeOf(type, parameters.length);
      const resolved = parameters.map((parameter) => parameter.resolve(this.#variables));
      return new DQAnalyzer(ruleType.ruleTypeName, namedParameters(ruleType, resolved));
    });
  }

  #tags({ type, tags }: RuleSyntax): { tags: Tag[]; thresholdCondition?: NumberBasedCondition } {
    const found = new Map<string, Tag>();
    let thresholdCondition: NumberBasedCondition | undefined;
    for (const { key, condition } of tags) {
      const isText = fits(condition, 'string');
      if (!isText && !fits(condition, 'number')) {
        throw rulesetProblem(`Invalid tag provided for rule type: ${type}`);
      }
      if (!isText && key.toLowerCase() === 'threshold') {
        if (thresholdCondition !== undefined) {
          throw rulesetProblem('Only one threshold condition at a time is supported.');
        }
        thresholdCondition = numberCondition(condition);
        continue;
      }
      if (condition.operator !== '=') {
        const kind = isText ? 'String' : 'Number';
        throw rulesetProblem(`${kind} tags only support the equality operator.`);
      }
      found.set(key, this.#tag(key, condition.operands[0]));
    }
    return { tags: [...found.values()], thresholdCondition };
  }

  #tag(key: string, operand: OperandSyntax): Tag {
    switch (operand.kind) {
      case 'text':
        return new Tag(key, operand.text);
      case 'variable':
        return new Tag(key, textOf(this.#variables, operand.name), `$${operand.name}`);
      default: {
        const text = operand.kind === 'keyword' ? operand.keyword : String(numberOf(operand));
        return new Tag(key, text, text);
      }
    }
  }
}

function rulesetProblem(message: string): DeequError {
  return new DeequError('INVALID_RULESET', message);
}

function dictionary(
  syntax: DictionarySyntax | undefined,
  allowed: readonly string[],
  section: string,
): Map<string, string | string[]> {
  if (syntax?.length === 0) {
    throw rulesetError('Empty dictionary provided');
  }
  const entries = new Map(syntax?.map(([key, value]) => [key.replace(/\\(.)/g, '$1'), value]));
  if ([...entries.keys()].some((key) => !allowed.includes(key))) {
    throw rulesetError(`Unsupported key provided in ${section} section`);
  }
  return entries;
}

function asText(value: string | string[]): string {
  return typeof value === 'string' ? value : `[${value.join(',')}]`;
}

/**
 * After a parameter, `and` goes on with the next one, even if that is meant to be a rule. Rule
 * types that take just that many parameters can still have columns with the names of rules.
 */
function checkConnectors({ type, parameters }: RuleSyntax): void {
  const next = parameters.find(
    ({ connectorWord, isQuoted, value }) =>
      connectorWord?.toLowerCase() === 'and' && !isQuoted && isRuleType(value),
  )?.value;
  const ruleType = findRuleType(type, parameters.length);
  const isComplete = ruleType !== undefined && !ruleType.parameters.at(-1)?.isVarArg;
  if (next !== undefined && isRuleType(type) && !isComplete) {
    throw rulesetProblem(
      `Rules that are combined with 'and' have to stand in parentheses: ` +
        `(${type} ...) and (${next} ...)`,
    );
  }
}

function checkTimeZone({ condition, tags: { timeZone } }: DQRule): void {
  const hasTimes =
    condition?.kind === 'date' && condition.operands.some(({ kind }) => kind === 'time');
  if (hasTimes && timeZone !== undefined && findTimeZone(timeZone) === undefined) {
    throw rulesetProblem(`'${timeZone}' is not a known time zone`);
  }
}

function namedParameters(
  ruleType: DQRuleType,
  parameters: readonly DQRuleParameterValue[],
): Record<string, DQRuleParameterValue> {
  const names = parameterNames(ruleType, parameters.length);
  return Object.fromEntries(names.map((name, i) => [name, parameters[i]]));
}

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

/** Reads a condition as one of those that a rule type can have. */
function ruleCondition(syntax: ConditionSyntax, ruleType: DQRuleType): Condition {
  const { returnTypes } = ruleType;
  const kind = KINDS.find((known) => returnTypes.includes(known) && fits(syntax, known));
  const operator = syntax.operator as ComparisonOperator;
  switch (kind) {
    case 'number':
      return numberCondition(syntax);
    case 'string':
      return stringCondition(syntax);
    case 'date':
      return new DateBasedCondition(operator, syntax.operands.map(dateOf));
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
    case undefined: {
      const sizes = returnTypes.includes('size') ? sizesInBytes(syntax) : undefined;
      if (sizes === undefined) {
        throw rulesetProblem(conditionAdvice(ruleType));
      }
      return new SizeBasedCondition(operator, sizes);
    }
  }
}

function numberCondition({ operator, operands }: ConditionSyntax): NumberBasedCondition {
  return new NumberBasedCondition(operator as ComparisonOperator, operands.map(numberOf));
}

function numberOf(operand: OperandSyntax): NumericOperand {
  return operand.kind === 'number' ? operand.operand : new NullNumericOperand();
}

function stringCondition({ operator, operands }: ConditionSyntax): StringBasedCondition {
  const isList = operator === 'in' || operator === 'not in';
  return new StringBasedCondition(
    operator as StringConditionOperator,
    operands.map((operand): StringOperand | string => {
      if (operand.kind === 'variable') {
        return new VariableReferenceOperand(operand.name);
      }
      if (operand.kind === 'keyword') {
        return new KeywordStringOperand(operand.keyword);
      }
      const text = operand.kind === 'text' ? operand.text : '';
      if (operator === 'matches' || operator === 'not matches') {
        return text;
      }
      return isList ? listedText(text) : singleText(text);
    }),
  );
}

/** Reads plain numbers as numbers of bytes. */
function sizesInBytes({ operands }: ConditionSyntax): Size[] | undefined {
  const sizes = operands.flatMap((operand) =>
    operand.kind === 'number' && operand.operand.kind === 'number'
      ? [new Size(operand.operand.value, 'B')]
      : [],
  );
  return sizes.length < operands.length ? undefined : sizes;
}

function dateOf(operand: OperandSyntax): DateExpression {
  if (operand.kind === 'date') {
    return operand.expression;
  }
  if (operand.kind !== 'text') {
    return new NullDateExpression();
  }
  return DATE.test(operand.text) ? new StaticDate(operand.text) : new StaticDateTime(operand.text);
}
