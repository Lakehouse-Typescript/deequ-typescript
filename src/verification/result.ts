import type { Analyzer } from '../analyzers/analyzer.ts';
import type { Check, CheckResult, CheckStatus } from '../checks/check.ts';
import type { ConstraintResult } from '../constraints/constraint.ts';
import { Dataset } from '../data/dataset.ts';
import { require } from '../errors.ts';
import { INSPECT, inspected } from '../inspect.ts';
import type { Metric } from '../metrics/metric.ts';
import { writeJson } from '../repository/json.ts';
import type { AnalyzerContext, MetricRow } from '../runners/analyzer-context.ts';
import { logical } from '../sql/bind.ts';
import type { Expression } from '../sql/expression.ts';
import { checkOutcome } from './row-level.ts';

/** The outcome of one constraint as a flat record, such as for a table. */
export interface CheckResultRow {
  readonly check: string;
  readonly check_level: 'Error' | 'Warning';
  readonly check_status: 'Success' | 'Warning' | 'Error';
  readonly constraint: string;
  readonly constraint_status: 'Success' | 'Failure';
  /** Why the constraint failed; empty when it did not. */
  readonly constraint_message: string;
}

/** One entry in the standard OpenLineage dataQualityAssertions input facet. */
export type OpenLineageAssertion = {
  readonly assertion: string;
  readonly name: string;
  readonly success: boolean;
  readonly severity: 'error' | 'warn';
  readonly status: 'pass' | 'fail' | 'error';
  readonly column?: string;
  readonly description?: string;
};

/** A constraint that failed, with the check it belongs to. */
export interface CheckFailure extends ConstraintResult {
  readonly check: Check<any, any>;
}

/** The outcome of a verification run. */
export class VerificationResult<Row extends object = any> {
  /** The worst status of the checks. */
  readonly status: CheckStatus;
  readonly checkResults: ReadonlyMap<Check<any, any>, CheckResult>;
  /** The metrics that the checks and the required analyzers computed. */
  readonly metrics: AnalyzerContext;

  constructor(
    status: CheckStatus,
    checkResults: ReadonlyMap<Check<any, any>, CheckResult>,
    metrics: AnalyzerContext,
  ) {
    this.status = status;
    this.checkResults = checkResults;
    this.metrics = metrics;
  }

  /** The metric of an analyzer, if the run computed it. */
  metric<M extends Metric>(analyzer: Analyzer<any, M, any>): M | undefined {
    return this.metrics.metric(analyzer);
  }

  /** The constraints that failed, of all checks. */
  get failures(): CheckFailure[] {
    return [...this.checkResults.values()].flatMap(({ check, constraintResults }) =>
      constraintResults
        .filter(({ status }) => status === 'failure')
        .map((result) => ({ ...result, check })),
    );
  }

  /** The status, the outcome of every constraint and the metrics as plain values. */
  toJSON(): { status: CheckStatus; checkResults: CheckResultRow[]; metrics: unknown } {
    return {
      status: this.status,
      checkResults: this.checkResultsAsRows(),
      metrics: this.metrics.toJSON(),
    };
  }

  /** @internal */
  [INSPECT](_depth: number, options: object, inspect: (value: unknown) => string): string {
    return inspected(this, options, inspect);
  }

  /** One row for each constraint, optionally of some checks only. */
  checkResultsAsRows(forChecks: readonly Check<any, any>[] = []): CheckResultRow[] {
    return [...this.checkResults.values()]
      .filter(({ check }) => forChecks.length === 0 || forChecks.includes(check))
      .flatMap(({ check, status, constraintResults }) =>
        constraintResults.map((result) => ({
          check: check.description,
          check_level: capitalized(check.level),
          check_status: capitalized(status),
          constraint: String(result.constraint),
          constraint_status: capitalized(result.status),
          constraint_message: result.message ?? '',
        })),
      );
  }

  /** Report each constraint separately, including warnings and evaluation errors. */
  openLineageAssertions(forChecks: readonly Check<any, any>[] = []): OpenLineageAssertion[] {
    const assertions: OpenLineageAssertion[] = [];
    for (const { check, constraintResults } of this.checkResults.values()) {
      if (forChecks.length && !forChecks.includes(check)) continue;
      for (const result of constraintResults) {
        const { columns } = result.constraint;
        const success = result.status === 'success';
        assertions.push({
          assertion: String(result.constraint),
          name: check.description,
          severity: check.level === 'warning' ? 'warn' : 'error',
          success,
          status: success ? 'pass' : result.evaluationError ? 'error' : 'fail',
          ...(columns.length === 1 && { column: columns[0] }),
          ...(result.message && { description: result.message }),
        });
      }
    }
    return assertions;
  }

  /** The rows of {@link checkResultsAsRows} as JSON. */
  checkResultsAsJson(forChecks?: readonly Check<any, any>[]): string {
    return writeJson(this.checkResultsAsRows(forChecks).map((row) => ({ ...row })));
  }

  /** The metrics that have a value, one row for each number. */
  successMetricsAsRows(forAnalyzers?: readonly Analyzer[]): MetricRow[] {
    return this.metrics.successMetricsAsRows(forAnalyzers);
  }

  /** The rows of {@link successMetricsAsRows} as JSON. */
  successMetricsAsJson(forAnalyzers?: readonly Analyzer[]): string {
    return this.metrics.successMetricsAsJson(forAnalyzers);
  }

  /**
   * The data with a column for each check, named by its description, that says whether the row is
   * fine: true, false, or NULL when it is not judged. Checks whose constraints say nothing about
   * single rows have no column.
   */
  async rowLevelResultsAsDataset(
    data: Dataset<Row> | Iterable<Row>,
  ): Promise<Dataset<Row & Record<string, unknown>>> {
    const dataset = Dataset.from(data);
    const columns = new Map<string, Expression>();
    for (const { check, constraintResults } of this.checkResults.values()) {
      const name = check.description;
      require(
        !dataset.schema.has(name),
        `The data already has a column named like check '${name}'`,
      );
      const outcome = await checkOutcome(dataset, constraintResults);
      if (outcome !== undefined) {
        const others = columns.get(name);
        columns.set(name, others === undefined ? outcome : logical('and', others, outcome));
      }
    }
    return dataset.withColumns(
      [...columns].map(([name, expression]) => ({ name, expression })),
    ) as Dataset<any>;
  }
}

function capitalized<Text extends string>(text: Text): Capitalize<Text> {
  return (text[0].toUpperCase() + text.slice(1)) as Capitalize<Text>;
}
