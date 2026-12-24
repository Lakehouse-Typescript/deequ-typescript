import { isPlainParameter, quote } from './text.ts';
import { textOf, type Variables } from './variables.ts';

/** How a parameter is written, when it is not just a value in quotes. */
export interface ParameterOptions {
  /** Whether the value stands in quotes. Default: true. */
  readonly isQuoted?: boolean;
  /** `of` or `and` in front of the value. */
  readonly connectorWord?: 'of' | 'OF' | 'and' | 'AND';
  /** The variable that the value comes from. The value can be left empty then. */
  readonly variable?: string;
}

/** What a rule looks at, such as the name of a column. */
export class DQRuleParameterValue {
  readonly value: string;
  readonly isQuoted: boolean;
  readonly connectorWord?: ParameterOptions['connectorWord'];
  readonly variable?: string;

  constructor(value: string, options: ParameterOptions = {}) {
    this.value = value;
    this.isQuoted = options.isQuoted ?? true;
    this.connectorWord = options.connectorWord;
    this.variable = options.variable;
  }

  /** The parameter with the value of its variable, unless it has one already. */
  resolve(variables: Variables): DQRuleParameterValue {
    return this.variable === undefined || this.value !== ''
      ? this
      : new DQRuleParameterValue(textOf(variables, this.variable), this);
  }

  /** The parameter as DQDL text. */
  toString(): string {
    const { value, isQuoted, connectorWord, variable } = this;
    const word = isQuoted || !isPlainParameter(value) ? quote(value) : value;
    const text = variable === undefined ? word : `$${variable}`;
    return connectorWord === undefined ? text : `${connectorWord} ${text}`;
  }
}

/** Parameters by name. */
export type DQParameters = Readonly<Record<string, DQRuleParameterValue>>;

export function mapValues<From, To>(
  record: Readonly<Record<string, From>>,
  convert: (value: From) => To,
): Record<string, To> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, convert(value)]));
}
