import { DeequError, require } from '../../errors.ts';
import type { DateBasedCondition } from './date-condition.ts';
import type { DurationBasedCondition } from './duration-condition.ts';
import { checkLabels, type Labels, labelsText } from './labels.ts';
import type { NumberBasedCondition } from './number-condition.ts';
import { type DQParameters, DQRuleParameterValue, mapValues } from './parameter.ts';
import { ruleTypeOf } from './rule-check.ts';
import { type DQRuleTypeName, findRuleType, parameterNames } from './rule-type.ts';
import type { SizeBasedCondition } from './size-condition.ts';
import type { StringBasedCondition } from './string-condition.ts';
import { isWord, quote } from './text.ts';
import type { Variables } from './variables.ts';

/** The condition of a rule; `kind` tells which one it is. */
export type Condition =
  | NumberBasedCondition
  | StringBasedCondition
  | DateBasedCondition
  | DurationBasedCondition
  | SizeBasedCondition;

/** Further information on a rule, such as `with timeZone = "Asia/Tokyo"`. */
export class Tag {
  readonly key: string;
  readonly value: string;
  /** How the value is written: a text in its quotes, a number or a variable. */
  readonly text: string;

  constructor(key: string, value: string, text = quote(value)) {
    require(isWord(key), `'${key}' is not a word that can be the name of a tag`);
    this.key = key;
    this.value = value;
    this.text = text;
  }

  toString(): string {
    return `with ${this.key} = ${this.text}`;
  }
}

/** How a composite rule combines its nested rules. */
export type DQRuleLogicalOperator = 'and' | 'or';

/** What a rule consists of besides its type. */
export interface DQRuleOptions {
  /** What the rule looks at, by name, such as `{ TargetColumn: 'id' }`. */
  readonly parameters?: Readonly<Record<string, string | DQRuleParameterValue>>;
  readonly condition?: Condition;
  /** The share of rows that has to be fine, for rules that judge single rows. */
  readonly thresholdCondition?: NumberBasedCondition;
  /** An SQL condition for the rows that the rule is about. */
  readonly whereClause?: string;
  readonly tags?: readonly Tag[];
  readonly labels?: Labels;
  /** The labels of the ruleset, which apply unless the rule has the same ones. */
  readonly defaultLabels?: Labels;
  /** Only for composite rules. Default: `'and'`. */
  readonly operator?: DQRuleLogicalOperator;
  readonly nestedRules?: readonly DQRule[];
}

/**
 * A rule of a ruleset. A rule with nested rules has the type `Composite`. Whether the parts of a
 * rule fit together is checked when it is evaluated.
 */
export class DQRule {
  readonly ruleType: DQRuleTypeName | 'Composite';
  readonly parameterValues: DQParameters;
  readonly condition?: Condition;
  readonly thresholdCondition?: NumberBasedCondition;
  readonly whereClause?: string;
  readonly operator: DQRuleLogicalOperator;
  /** Without nested rules that have the same operator: their rules stand here instead. */
  readonly nestedRules: readonly DQRule[];
  readonly #options: DQRuleOptions;

  constructor(ruleType: DQRuleTypeName | 'Composite', options: DQRuleOptions = {}) {
    checkLabels(options.labels, options.defaultLabels);
    this.ruleType = ruleType;
    this.parameterValues = orderedParameters(ruleType, options.parameters);
    this.condition = options.condition;
    this.thresholdCondition = options.thresholdCondition;
    this.whereClause = options.whereClause;
    this.operator = options.operator ?? 'and';
    this.nestedRules = (options.nestedRules ?? []).flatMap((rule) =>
      rule.#continues(this.operator) ? rule.nestedRules : [rule],
    );
    this.#options = options;
    if (this.nestedRules.length > 0) {
      this.#checkComposite();
    }
  }

  /** Combines rules into one. */
  static composite(
    operator: DQRuleLogicalOperator,
    nestedRules: readonly DQRule[],
    options: Pick<DQRuleOptions, 'labels' | 'defaultLabels'> = {},
  ): DQRule {
    return new DQRule('Composite', { ...options, operator, nestedRules });
  }

  /** The values of the parameters by their names. */
  get parameters(): Readonly<Record<string, string>> {
    return mapValues(this.parameterValues, ({ value }) => value);
  }

  get tags(): Readonly<Record<string, string>> {
    return Object.fromEntries((this.#options.tags ?? []).map(({ key, value }) => [key, value]));
  }

  /** The labels of the rule together with those of the ruleset. */
  get labels(): Labels {
    return { ...this.#options.defaultLabels, ...this.#options.labels };
  }

  withLabels(labels: Labels): DQRule {
    return new DQRule(this.ruleType, { ...this.#options, labels });
  }

  /** The rule with the values of the variables that it refers to. */
  resolve(variables: Variables): DQRule {
    const { condition, parameterValues } = this;
    const parameters = mapValues(parameterValues, (parameter) => parameter.resolve(variables));
    const resolved = condition?.kind === 'string' ? condition.resolve(variables) : condition;
    const isSame =
      resolved === condition &&
      Object.entries(parameters).every(([name, value]) => value === parameterValues[name]);
    return isSame
      ? this
      : new DQRule(this.ruleType, { ...this.#options, parameters, condition: resolved });
  }

  /** The rules at the bottom: this one, or those inside of it however deep they are. */
  getNestedRulesAsFlattenedList(): DQRule[] {
    return this.nestedRules.length === 0
      ? [this]
      : this.nestedRules.flatMap((rule) => rule.getNestedRulesAsFlattenedList());
  }

  /** The rule as DQDL text. */
  toString(): string {
    const labels = labelsText(this.#options.labels);
    if (this.nestedRules.length > 0) {
      const connector = ` ${this.operator.toUpperCase()} `;
      const text = this.nestedRules.map((rule) => `(${rule})`).join(connector);
      return labels === '' ? text : `(${text}) ${labels}`;
    }
    const { whereClause, thresholdCondition } = this;
    return [
      this.ruleType,
      ...Object.values(this.parameterValues),
      this.condition ?? '',
      whereClause === undefined ? '' : `where ${quote(whereClause)}`,
      labels,
      thresholdCondition === undefined ? '' : `with threshold ${thresholdCondition}`,
      ...(this.#options.tags ?? []),
    ]
      .map(String)
      .filter((part) => part !== '')
      .join(' ');
  }

  /** Shows the rule as text in JSON. */
  toJSON(): string {
    return String(this);
  }

  /** Whether the rules inside of this one can as well stand next to it. */
  #continues(operator: DQRuleLogicalOperator): boolean {
    const hasLabels = Object.keys(this.#options.labels ?? {}).length > 0;
    return this.nestedRules.length > 0 && this.operator === operator && !hasLabels;
  }

  #checkComposite(): void {
    const { parameters, condition, thresholdCondition, whereClause, tags } = this.#options;
    const others = { parameters, condition, thresholdCondition, whereClause, tags };
    const found = Object.entries(others).find(([, value]) => value !== undefined)?.[0];
    if (this.ruleType !== 'Composite' || found !== undefined) {
      throw new DeequError(
        'INVALID_ARGUMENT',
        `A rule with nested rules has the type 'Composite' and no ${found ?? 'other'}`,
      );
    }
  }
}

/** Something a ruleset wants to be measured without a condition on it. */
export class DQAnalyzer {
  readonly ruleType: DQRuleTypeName;
  readonly parameterValues: DQParameters;

  constructor(
    ruleType: DQRuleTypeName,
    parameters: Readonly<Record<string, string | DQRuleParameterValue>> = {},
  ) {
    this.ruleType = ruleType;
    this.parameterValues = orderedParameters(ruleType, parameters);
    const { returnTypes } = ruleTypeOf(ruleType, Object.keys(parameters).length);
    if (returnTypes.every((returned) => returned === 'boolean')) {
      throw new DeequError('INVALID_RULESET', `${ruleType} measures nothing, so it is no analyzer`);
    }
  }

  /** The values of the parameters by their names. */
  get parameters(): Readonly<Record<string, string>> {
    return mapValues(this.parameterValues, ({ value }) => value);
  }

  /** The analyzer as DQDL text. */
  toString(): string {
    return [this.ruleType, ...Object.values(this.parameterValues)].join(' ');
  }

  /** Shows the analyzer as text in JSON. */
  toJSON(): string {
    return String(this);
  }
}

/** Texts are parameters in quotes. The order is the one in which the rule type has them. */
function orderedParameters(
  ruleType: string,
  parameters: Readonly<Record<string, string | DQRuleParameterValue>> = {},
): DQParameters {
  const values = mapValues(parameters, (value) =>
    typeof value === 'string' ? new DQRuleParameterValue(value) : value,
  );
  const count = Object.keys(values).length;
  const type = findRuleType(ruleType, count);
  const names = type === undefined ? [] : parameterNames(type, count);
  return names.every((name) => Object.hasOwn(values, name)) && names.length === count
    ? Object.fromEntries(names.map((name) => [name, values[name]]))
    : values;
}

/** Returns the condition if it is of the given kind. */
export function conditionOf<Kind extends Condition['kind']>(
  rule: DQRule,
  kind: Kind,
): Extract<Condition, { kind: Kind }> {
  if (rule.condition?.kind !== kind) {
    throw new DeequError('UNSUPPORTED', `${rule.ruleType} rule requires a ${kind}-based condition`);
  }
  return rule.condition as Extract<Condition, { kind: Kind }>;
}
