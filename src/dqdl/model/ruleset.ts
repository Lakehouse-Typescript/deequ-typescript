import { type DQAnalyzer, type DQRule, type Labels, labelsText } from './rule.ts';

export interface DQRulesetOptions {
  readonly analyzers?: readonly DQAnalyzer[];
  readonly metadata?: Readonly<Record<string, string>>;
  readonly primarySourceName?: string;
  readonly additionalDataSourcesNames?: readonly string[];
  /** Texts and lists of texts that the rules use, such as `$countries`. */
  readonly variables?: Readonly<Record<string, string | readonly string[]>>;
  /** Labels for all rules. */
  readonly defaultLabels?: Labels;
}

/** Rules for a dataset, with what else stands in a DQDL document. */
export class DQRuleset {
  readonly rules: readonly DQRule[];
  readonly analyzers: readonly DQAnalyzer[];
  readonly metadata: Readonly<Record<string, string>>;
  readonly primarySourceName?: string;
  readonly additionalDataSourcesNames: readonly string[];
  readonly variables: Readonly<Record<string, string | readonly string[]>>;
  readonly defaultLabels: Labels;

  constructor(rules: readonly DQRule[], options: DQRulesetOptions = {}) {
    this.rules = rules;
    this.analyzers = options.analyzers ?? [];
    this.metadata = options.metadata ?? {};
    this.primarySourceName = options.primarySourceName;
    this.additionalDataSourcesNames = options.additionalDataSourcesNames ?? [];
    this.variables = options.variables ?? {};
    this.defaultLabels = options.defaultLabels ?? {};
  }

  /** The ruleset as a DQDL document. */
  toString(): string {
    const sources = [
      ...(this.primarySourceName ? [`"Primary": "${this.primarySourceName}"`] : []),
      ...(this.additionalDataSourcesNames.length > 0
        ? [`"AdditionalDataSources": [ ${this.additionalDataSourcesNames.map(quote).join(', ')} ]`]
        : []),
    ];
    const metadata = Object.entries(this.metadata).map(([key, value]) => `"${key}": "${value}"`);
    const variables = Object.entries(this.variables).map(([name, value]) => {
      const text = typeof value === 'string' ? quote(value) : `[${value.map(quote).join(', ')}]`;
      return `${name} = ${text}`;
    });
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

function quote(text: string): string {
  return `"${text}"`;
}

function block(start: string, items: readonly (string | object)[], end: string): string {
  return items.length === 0
    ? ''
    : `${start}\n${items.map((item) => `    ${item}`).join(',\n')}\n${end}`;
}
