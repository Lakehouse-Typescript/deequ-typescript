export interface ParameterOptions {
  /** Whether the value stands in quotes. Default: true. */
  readonly isQuoted?: boolean;
  /** `of` or `and` in front of the value. */
  readonly connectorWord?: string;
  /** The variable that the value comes from. */
  readonly variable?: string;
}

/** What a rule looks at, such as the name of a column. */
export class DQRuleParameterValue {
  readonly value: string;
  readonly isQuoted: boolean;
  readonly connectorWord?: string;
  readonly variable?: string;

  constructor(value: string, options: ParameterOptions = {}) {
    this.value = value;
    this.isQuoted = options.isQuoted ?? true;
    this.connectorWord = options.connectorWord;
    this.variable = options.variable;
  }

  toString(): string {
    const { value, isQuoted, connectorWord, variable } = this;
    const text = variable === undefined ? (isQuoted ? `"${value}"` : value) : `$${variable}`;
    return connectorWord === undefined ? text : `${connectorWord} ${text}`;
  }
}

/** Parameters by name. */
export type DQParameters = Readonly<Record<string, DQRuleParameterValue>>;

/** Turns plain texts into quoted parameters. */
export function parameterValues(
  parameters: Readonly<Record<string, string | DQRuleParameterValue>>,
): DQParameters {
  return mapValues(parameters, (value) =>
    typeof value === 'string' ? new DQRuleParameterValue(value) : value,
  );
}

export function mapValues<From, To>(
  record: Readonly<Record<string, From>>,
  convert: (value: From) => To,
): Record<string, To> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, convert(value)]));
}
