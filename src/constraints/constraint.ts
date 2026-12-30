import type { Analyzer } from '../analyzers/analyzer.ts';
import { caseClass, double, option } from '../analyzers/scala-text.ts';
import { messageOf } from '../errors.ts';
import type { Metric } from '../metrics/metric.ts';
import type { AnalyzerContext } from '../runners/analyzer-context.ts';

/** Whether a constraint holds. */
export type ConstraintStatus = 'success' | 'failure';

/** What became of a constraint. */
export interface ConstraintResult {
  readonly constraint: Constraint;
  readonly status: ConstraintStatus;
  /** Why the constraint failed. */
  readonly message?: string;
  /** True if analysis or evaluation failed before the assertion could give a verdict. */
  readonly evaluationError?: boolean;
  /** The scalar actually passed to the assertion, as text for lossless reporting. */
  readonly actual?: string;
  /** The metric the constraint looked at. */
  readonly metric?: Metric;
}

/** How a constraint shows in row-level results. */
export interface RowLevelOutcome {
  /** Whether rows fail or are not judged when the metric says nothing about single rows. */
  readonly whenMissing: 'fail' | 'skip';
  /** Judges the number that the metric gives a row. */
  readonly assertion?: (value: number) => boolean;
}

/** A condition on the metrics of a dataset. */
export interface Constraint<Column extends string = string> {
  /** The columns the constraint reads by name. */
  readonly columns: readonly Column[];
  /** Computes the metric that the constraint looks at. */
  readonly analyzer?: Analyzer;
  readonly rowLevel?: RowLevelOutcome;
  evaluate(metrics: AnalyzerContext): ConstraintResult | Promise<ConstraintResult>;
  /** The name of the constraint in results. */
  toString(): string;
}

/** How an {@link AnalysisBasedConstraint} reads its metric and what it is called. */
export interface AnalysisBasedConstraintOptions<Value, Asserted> {
  /** Picks what the assertion looks at from the value of the metric. */
  readonly valuePicker?: (value: Value) => Asserted;
  /** Writes the asserted value into messages. */
  readonly format?: (value: Asserted) => string;
  /** Added to the message when the assertion does not hold. */
  readonly hint?: string;
  /** The name in results; by default a description of the parts. */
  readonly name?: string;
  readonly rowLevel?: RowLevelOutcome;
}

/** Applies an assertion to the metric of an analyzer. */
export class AnalysisBasedConstraint<Value, Asserted = Value, Column extends string = string>
  implements Constraint<Column>
{
  readonly analyzer: Analyzer<any, Metric<Value>, Column>;
  readonly assertion: (value: Asserted) => boolean | Promise<boolean>;
  readonly hint?: string;
  readonly name?: string;
  readonly rowLevel?: RowLevelOutcome;
  readonly #pick?: (value: Value) => Asserted;
  readonly #format: (value: Asserted) => string;

  constructor(
    analyzer: Analyzer<any, Metric<Value>, Column>,
    assertion: (value: Asserted) => boolean | Promise<boolean>,
    options: AnalysisBasedConstraintOptions<Value, Asserted> = {},
  ) {
    this.analyzer = analyzer;
    this.assertion = assertion;
    this.hint = options.hint;
    this.name = options.name;
    this.rowLevel = options.rowLevel;
    this.#pick = options.valuePicker;
    this.#format = options.format ?? textOf;
  }

  get columns(): readonly Column[] {
    return this.analyzer.columns;
  }

  async evaluate(metrics: AnalyzerContext): Promise<ConstraintResult> {
    const metric = metrics.metric(this.analyzer);
    if (metric === undefined) {
      return this.#error("Missing Analysis, can't run the constraint!");
    }
    if (!metric.success) {
      return isEmptyByFilter(this.analyzer, metric)
        ? { constraint: this, status: 'success', metric }
        : this.#error(metric.error.message, metric);
    }
    let value: Asserted;
    try {
      value = this.#pick ? this.#pick(metric.value) : (metric.value as unknown as Asserted);
    } catch (error) {
      const message = `Can't retrieve the value to assert on: ${messageOf(error)}!`;
      return this.#error(message, metric);
    }
    // A picker can turn a distribution into a count. Capture its result once, at evaluation.
    const actual = scalarText(value);
    try {
      if (await holds(this.assertion, value)) {
        return { constraint: this, status: 'success', metric, actual };
      }
    } catch (error) {
      return { ...this.#error(`Can't execute the assertion: ${messageOf(error)}!`, metric), actual };
    }
    const message = `Value: ${this.#format(value)} does not meet the constraint requirement!`;
    return {
      constraint: this, status: 'failure', metric, actual,
      message: this.hint === undefined ? message : `${message} ${this.hint}`,
    };
  }

  #error(message: string, metric?: Metric): ConstraintResult {
    return { constraint: this, status: 'failure', message, metric, evaluationError: true };
  }

  toString(): string {
    return (
      this.name ??
      caseClass(
        'AnalysisBasedConstraint',
        String(this.analyzer),
        '<function1>',
        option(this.#pick && '<function1>'),
        option(this.hint),
      )
    );
  }
}

function scalarText(value: unknown): string | undefined {
  switch (typeof value) {
    case 'string':
    case 'boolean':
    case 'bigint':
    case 'number':
      return Object.is(value, -0) ? '-0' : String(value);
  }
}

function textOf(value: unknown): string {
  if (value instanceof Map) {
    return `Map(${Array.from(value, ([key, item]) => `${key} -> ${textOf(item)}`).join(', ')})`;
  }
  return typeof value === 'number' ? double(value) : String(value);
}

/** Whether there is no number because the `where` condition of the analyzer selects no row. */
export function isEmptyByFilter(
  analyzer: Analyzer | undefined,
  metric: Metric | undefined,
): boolean {
  return analyzer?.where !== undefined && metric?.error?.code === 'EMPTY_STATE';
}

/** Calls an assertion; anything but true or false is a mistake in it, not an outcome. */
async function holds<Value>(
  assertion: (value: Value) => boolean | Promise<boolean>,
  value: Value,
): Promise<boolean> {
  const outcome: unknown = await assertion(value);
  if (typeof outcome !== 'boolean') {
    throw new TypeError(`it returned ${String(outcome)} instead of true or false`);
  }
  return outcome;
}
