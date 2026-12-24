import type { Check, CheckResult } from '../../checks/check.ts';
import type { Dataset } from '../../data/dataset.ts';
import { DeequError } from '../../errors.ts';
import type { Metric } from '../../metrics/metric.ts';
import type { Expression } from '../../sql/expression.ts';
import { formatDouble } from '../../sql/format.ts';
import { checkOutcome } from '../../verification/row-level.ts';
import type { DQRule } from '../model/rule.ts';
import type { Variables } from '../model/variables.ts';

/** What became of a rule. */
export interface Evaluation {
  readonly passed: boolean;
  /** Why the rule failed, or a remark on how it passed. */
  readonly reason?: string;
  readonly metrics?: Readonly<Record<string, number>>;
  /** Judges the single rows of the data; without it the rule says nothing about them. */
  readonly rowOutcome?: () => Promise<Expression | undefined>;
}

/** What rules are applied to. */
export interface RuleContext {
  readonly data: Dataset<any>;
  /** The other datasets by name. */
  readonly sources: Readonly<Record<string, Dataset<any>>>;
  /** The values of the variables that rules refer to. */
  readonly variables: Variables;
}

/** A rule that is evaluated by a check. The checks of all rules share one pass over the data. */
export interface CheckPlan {
  readonly check: Check<any, any>;
  evaluate(result: CheckResult): Evaluation;
}

/** A rule that is evaluated on its own. */
export interface TaskPlan {
  readonly check?: undefined;
  evaluate(): Evaluation | Promise<Evaluation>;
}

export type RulePlan = CheckPlan | TaskPlan;

/** Finds out how to evaluate a rule. Throws when there is no way to do it. */
export type Planner = (rule: DQRule, context: RuleContext) => RulePlan;

/** Says that a rule cannot be evaluated. */
export function unsupported(reason: string): DeequError {
  return new DeequError('UNSUPPORTED', reason);
}

export interface CheckPlanOptions {
  /** Changes the message of a constraint that failed. */
  readonly describe?: (message: string, metric: Metric | undefined) => string;
}

/**
 * Evaluates a rule by a check.
 * @param metricNames for each constraint the name under which its metric is reported
 */
export function checkPlan(
  { data }: RuleContext,
  check: Check<any, any>,
  metricNames: readonly (string | undefined)[],
  { describe = (message) => message }: CheckPlanOptions = {},
): CheckPlan {
  return {
    check,
    evaluate({ status, constraintResults }) {
      const reasons = constraintResults.flatMap(({ message, metric }) =>
        message === undefined ? [] : [describe(message, metric)],
      );
      const metrics = constraintResults.flatMap(({ metric }, i) => {
        const [name, value] = [metricNames[i], numberOf(metric)];
        return name === undefined || value === undefined ? [] : [[name, value] as const];
      });
      return {
        passed: status === 'success',
        reason: reasons.length === 0 ? undefined : [...new Set(reasons)].join('\n'),
        metrics: Object.fromEntries(metrics),
        rowOutcome: () => checkOutcome(data, constraintResults),
      };
    },
  };
}

function numberOf(metric: Metric | undefined): number | undefined {
  if (!metric?.success) {
    return undefined;
  }
  const { value } = metric;
  return typeof value === 'number' ? value : (value as { numberOfBins?: number }).numberOfBins;
}

/** The outcome of a rule that asserts on a ratio. */
export function ratioEvaluation(
  metricName: string,
  ratio: number,
  assertion: (ratio: number) => boolean,
): Evaluation {
  const passed = assertion(ratio);
  const reason = `Value: ${formatDouble(ratio)} does not meet the constraint requirement.`;
  return { passed, reason: passed ? undefined : reason, metrics: { [metricName]: ratio } };
}

export function failed(reason: string): Evaluation {
  return { passed: false, reason };
}
