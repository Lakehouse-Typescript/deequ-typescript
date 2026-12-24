import { checkLabels, type Labels, labelsText } from './labels.ts';
import type { DQAnalyzer, DQRule } from './rule.ts';
import { quote } from './text.ts';
import { checkVariable, type Variables } from './variables.ts';

/** What a ruleset can have besides its rules. */
export interface DQRulesetOptions {
  /** What is to be measured without a rule. Analyzers are read and written, not evaluated. */
  readonly analyzers?: readonly DQAnalyzer[];
  readonly metadata?: { readonly Version?: string };
  /** The name of the data, for the reader only: rules call the data `primary`. */
  readonly primarySourceName?: string;
  /** The names of other datasets. The data comes with the options of the evaluation. */
  readonly additionalDataSourcesNames?: readonly string[];
  /**
   * Texts and lists of texts that the rules use, such as `$countries`. They mean what they mean
   * between quotes in DQDL, where a backslash starts an escape sequence.
   */
  readonly variables?: Variables;
  /** Labels for all rules. */
  readonly defaultLabels?: Labels;
}

/** Rules for a dataset, with what else stands in a DQDL document. */
export class DQRuleset {
  readonly rules: readonly DQRule[];
  readonly analyzers: readonly DQAnalyzer[];
  readonly metadata: { readonly Version?: string };
  readonly primarySourceName?: string;
  readonly additionalDataSourcesNames: readonly string[];
  readonly variables: Variables;
  readonly defaultLabels: Labels;

  constructor(rules: readonly DQRule[], options: DQRulesetOptions = {}) {
    this.rules = rules;
    this.analyzers = options.analyzers ?? [];
    this.metadata = options.metadata ?? {};
    this.primarySourceName = options.primarySourceName;
    this.additionalDataSourcesNames = options.additionalDataSourcesNames ?? [];
    this.variables = options.variables ?? {};
    this.defaultLabels = options.defaultLabels ?? {};
    checkLabels(this.defaultLabels);
    Object.entries(this.variables).forEach(([name, value]) => checkVariable(name, value));
  }

  /** The ruleset as a DQDL document. */
  toString(): string {
    const primary = this.primarySourceName;
    const others = this.additionalDataSourcesNames;
    const sources = [
      ...(primary === undefined ? [] : [`"Primary": ${quote(primary)}`]),
      ...(others.length === 0 ? [] : [`"AdditionalDataSources": ${list(others, ' ')}`]),
    ];
    const metadata = Object.entries(this.metadata).map(
      ([key, value]) => `${quote(key)}: ${quote(value)}`,
    );
    const variables = Object.entries(this.variables).map(
      ([name, value]) => `${name} = ${typeof value === 'string' ? quote(value) : list(value)}`,
    );
    return [
      block('Metadata = {', metadata, '}'),
      block('DataSources = {', sources, '}'),
      variables.join('\n'),
      labelsText(this.defaultLabels, 'DefaultLabels'),
      block('Rules = [', this.rules, ']'),
      block('Analyzers = [', this.analyzers, ']'),
    ]
      .filter((part) => part !== '')
      .join('\n\n');
  }
}

function list(texts: readonly string[], padding = ''): string {
  return `[${padding}${texts.map(quote).join(', ')}${padding}]`;
}

function block(start: string, items: readonly (string | object)[], end: string): string {
  return items.length === 0
    ? ''
    : `${start}\n${items.map((item) => `    ${item}`).join(',\n')}\n${end}`;
}
