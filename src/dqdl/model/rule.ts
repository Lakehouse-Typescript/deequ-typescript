import { DeequError } from '../../errors.ts';
import type { DateBasedCondition } from './date-condition.ts';
import type { DurationBasedCondition } from './duration-condition.ts';
import type { NumberBasedCondition } from './number-condition.ts';
import {
  type DQParameters,
  type DQRuleParameterValue,
  mapValues,
  parameterValues,
} from './parameter.ts';
import type { SizeBasedCondition } from './size-condition.ts';
import type { StringBasedCondition } from './string-condition.ts';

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
  /** The value as it was written: a number, a text in its quotes or a variable. */
  readonly text: string;
  /** The value without quotes, or the one of the variable. */
  readonly value: string;

  constructor(key: string, text: string, value = withoutQuotes(text)) {
    this.key = key;
    this.text = text;
    this.value = value;
  }

  toString(): string {
    return `with ${this.key} = ${this.text}`;
  }
}

/** How a composite rule combines its nested rules. */
export type DQRuleLogicalOperator = 'and' | 'or';

export type Labels = Readonly<Record<string, string>>;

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

/** A rule of a ruleset. A rule with nested rules has the type `Composite`. */
export class DQRule {
  readonly ruleType: string;
  readonly parameterValues: DQParameters;
  readonly condition?: Condition;
  readonly thresholdCondition?: NumberBasedCondition;
  readonly whereClause?: string;
  readonly operator: DQRuleLogicalOperator;
  readonly nestedRules: readonly DQRule[];
  readonly #options: DQRuleOptions;

  constructor(ruleType: string, options: DQRuleOptions = {}) {
    this.ruleType = ruleType;
    this.parameterValues = parameterValues(options.parameters ?? {});
    this.condition = options.condition;
    this.thresholdCondition = options.thresholdCondition;
    this.whereClause = options.whereClause;
    this.operator = options.operator ?? 'and';
    this.nestedRules = options.nestedRules ?? [];
    this.#options = options;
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

  withNestedRules(nestedRules: readonly DQRule[]): DQRule {
    return new DQRule(this.ruleType, { ...this.#options, nestedRules });
  }

  withCondition(condition: Condition | undefined): DQRule {
    return new DQRule(this.ruleType, { ...this.#options, condition });
  }

  withLabels(labels: Labels): DQRule {
    return new DQRule(this.ruleType, { ...this.#options, labels });
  }

  /** The rules at the bottom: this one, or those inside of it however deep they are. */
  getNestedRulesAsFlattenedList(): DQRule[] {
    return this.nestedRules.length === 0
      ? [this]
      : this.nestedRules.flatMap((rule) => rule.getNestedRulesAsFlattenedList());
  }

  /** The rule as DQDL text. */
  toString(): string {
    const labels = labelsText(this.#options.labels ?? {});
    if (this.nestedRules.length > 0) {
      const rules = this.#usesOnly(this.operator)
        ? this.getNestedRulesAsFlattenedList()
        : this.nestedRules;
      const text = rules.map((rule) => `(${rule})`).join(` ${this.operator.toUpperCase()} `);
      return labels === '' ? text : `(${text}) ${labels}`;
    }
    const { whereClause, thresholdCondition } = this;
    return [
      this.ruleType,
      ...Object.values(this.parameterValues),
      this.condition ?? '',
      whereClause === undefined ? '' : `where "${whereClause}"`,
      thresholdCondition === undefined ? '' : `with threshold ${thresholdCondition}`,
      ...(this.#options.tags ?? []),
      labels,
    ]
      .map(String)
      .filter((part) => part !== '')
      .join(' ');
  }

  /** Shows the rule as text in JSON. */
  toJSON(): string {
    return String(this);
  }

  #usesOnly(operator: DQRuleLogicalOperator): boolean {
    return (
      this.nestedRules.length === 0 ||
      (this.operator === operator &&
        labelsText(this.#options.labels ?? {}) === '' &&
        this.nestedRules.every((rule) => rule.#usesOnly(operator)))
    );
  }
}

/** Something a ruleset wants to be measured without a condition on it. */
export class DQAnalyzer {
  readonly ruleType: string;
  readonly parameterValues: DQParameters;

  constructor(
    ruleType: string,
    parameters: Readonly<Record<string, string | DQRuleParameterValue>> = {},
  ) {
    this.ruleType = ruleType;
    this.parameterValues = parameterValues(parameters);
  }

  get parameters(): Readonly<Record<string, string>> {
    return mapValues(this.parameterValues, ({ value }) => value);
  }

  /** The analyzer as DQDL text. */
  toString(): string {
    return [this.ruleType, ...Object.values(this.parameterValues)].join(' ');
  }

  toJSON(): string {
    return String(this);
  }
}

function withoutQuotes(text: string): string {
  return /^".*"$/s.test(text) ? text.slice(1, -1) : text;
}

/** Labels as DQDL text; empty when there are none. */
export function labelsText(labels: Labels, name = 'labels'): string {
  const texts = Object.entries(labels).map(([key, value]) => `"${key}"="${value}"`);
  return texts.length === 0 ? '' : `${name}=[${texts.join(', ')}]`;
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
