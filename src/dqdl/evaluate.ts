import type { Check } from '../checks/check.ts';
import { Dataset } from '../data/dataset.ts';
import { messageOf } from '../errors.ts';
import { logical } from '../sql/bind.ts';
import type { Expression } from '../sql/expression.ts';
import { VerificationSuite } from '../verification/suite.ts';
import {
  type Evaluation,
  failed,
  type RuleContext,
  type RulePlan,
} from './execution/plan.ts';
import { planRule } from './execution/planners.ts';
import { type RowLevelColumns, withRowOutcomes } from './execution/row-level.ts';
import type { DQRule } from './model/rule.ts';
import type { DQRuleset } from './model/ruleset.ts';
import { DQDLParser } from './parser/parser.ts';

/** What became of a rule. */
export interface RuleOutcome {
  readonly rule: DQRule;
  readonly outcome: 'passed' | 'failed';
  /** Why the rule failed; also a remark on some rules that passed. */
  readonly failureReason?: string;
  /** What was measured for the rule, such as `{ 'Column.id.Completeness': 1 }`. */
  readonly evaluatedMetrics: Readonly<Record<string, number>>;
}

export interface EvaluationOptions {
  /** Datasets that the rules compare the data with, by the names that the rules use. */
  readonly additionalDataSources?: Readonly<Record<string, Dataset<any> | Iterable<object>>>;
}

/** The outcomes of rules for the data as a whole and for its rows. */
export interface RowLevelEvaluation<Row extends object> {
  readonly originalData: Dataset<Row>;
  readonly ruleOutcomes: readonly RuleOutcome[];
  /** The data with the outcomes of each row. */
  readonly rowLevelOutcomes: Dataset<Omit<Row, keyof RowLevelColumns> & RowLevelColumns>;
}

/** Tests data with rules that are written in DQDL, the Data Quality Definition Language. */
export const EvaluateDataQuality = {
  /**
   * Evaluates the rules of a ruleset, in their order. A rule that cannot be evaluated has failed;
   * an error in the ruleset itself is thrown.
   */
  async process<Row extends object>(
    data: Dataset<Row> | Iterable<Row>,
    ruleset: string | DQRuleset,
    options: EvaluationOptions = {},
  ): Promise<readonly RuleOutcome[]> {
    const { outcomes } = await evaluateRuleset(Dataset.from(data), ruleset, options);
    return outcomes;
  },

  /** Evaluates the rules and also tells for each row which of them it passes. */
  async processRows<Row extends object>(
    data: Dataset<Row> | Iterable<Row>,
    ruleset: string | DQRuleset,
    options: EvaluationOptions = {},
  ): Promise<RowLevelEvaluation<Row>> {
    const originalData = Dataset.from(data);
    const { outcomes, evaluations } = await evaluateRuleset(originalData, ruleset, options);
    const rows = new Map<string, Expression | undefined>();
    for (const [i, { rule }] of outcomes.entries()) {
      rows.set(String(rule), await evaluations[i].rowOutcome?.());
    }
    return {
      originalData,
      ruleOutcomes: outcomes,
      rowLevelOutcomes: withRowOutcomes(originalData, rows),
    };
  },
};

/** The outcome of a rule as a flat record, such as for a table. */
export interface RuleOutcomeRow {
  readonly Rule: string;
  readonly Outcome: 'Passed' | 'Failed';
  readonly FailureReason: string | null;
  readonly EvaluatedMetrics: Readonly<Record<string, number>>;
}

export function ruleOutcomesAsRows(outcomes: readonly RuleOutcome[]): RuleOutcomeRow[] {
  return outcomes.map(({ rule, outcome, failureReason, evaluatedMetrics }) => ({
    Rule: String(rule),
    Outcome: outcome === 'passed' ? 'Passed' : 'Failed',
    FailureReason: failureReason ?? null,
    EvaluatedMetrics: evaluatedMetrics,
  }));
}

async function evaluateRuleset(
  data: Dataset<any>,
  ruleset: string | DQRuleset,
  { additionalDataSources = {} }: EvaluationOptions,
): Promise<{ outcomes: RuleOutcome[]; evaluations: Evaluation[] }> {
  const { rules } = typeof ruleset === 'string' ? new DQDLParser().parse(ruleset) : ruleset;
  const sources = Object.fromEntries(
    Object.entries(additionalDataSources).map(([name, source]) => [name, Dataset.from(source)]),
  );
  const evaluated = await evaluateRules(
    [...new Set(rules.flatMap((rule) => rule.getNestedRulesAsFlattenedList()))],
    { data, sources },
  );
  const evaluations = rules.map((rule) => combined(rule, evaluated));
  const outcomes = rules.map((rule, i) => {
    const { passed, reason, metrics = {} } = evaluations[i];
    return {
      rule,
      outcome: passed ? ('passed' as const) : ('failed' as const),
      ...(reason !== undefined && { failureReason: reason }),
      evaluatedMetrics: metrics,
    };
  });
  return { outcomes, evaluations };
}

/** Evaluates rules without nested ones. */
async function evaluateRules(
  rules: readonly DQRule[],
  context: RuleContext,
): Promise<Map<DQRule, Evaluation>> {
  const plans = rules.map((rule) => planOf(rule, context));
  const checks = plans.flatMap(({ check }): Check<any, any>[] => (check ? [check] : []));
  const { checkResults } = await new VerificationSuite()
    .onData(context.data)
    .addChecks(checks)
    .run();
  const evaluations = new Map<DQRule, Evaluation>();
  for (const [i, plan] of plans.entries()) {
    const evaluation =
      plan.check === undefined
        ? await attempt(() => plan.evaluate())
        : plan.evaluate(checkResults.get(plan.check)!);
    evaluations.set(rules[i], evaluation);
  }
  return evaluations;
}

function planOf(rule: DQRule, context: RuleContext): RulePlan {
  try {
    return planRule(rule, context);
  } catch (error) {
    const reason = `Rule (or nested rule) not supported due to: ${messageOf(error)}`;
    return { evaluate: () => failed(reason) };
  }
}

async function attempt(evaluate: () => Evaluation | Promise<Evaluation>): Promise<Evaluation> {
  try {
    return await evaluate();
  } catch (error) {
    return failed(`Exception thrown while evaluating rule: ${messageOf(error)}`);
  }
}

/** Puts the outcome of a composite rule together from those of its nested rules. */
function combined(rule: DQRule, evaluated: ReadonlyMap<DQRule, Evaluation>): Evaluation {
  const { nestedRules, operator } = rule;
  if (nestedRules.length === 0) {
    return evaluated.get(rule)!;
  }
  const parts = nestedRules.map((nested) => combined(nested, evaluated));
  const reasons = parts.flatMap(({ reason }) => (reason === undefined ? [] : [reason]));
  return {
    passed:
      operator === 'and' ? parts.every(({ passed }) => passed) : parts.some(({ passed }) => passed),
    reason: reasons.length === 0 ? undefined : reasons.join('\n'),
    metrics: Object.assign({}, ...parts.map(({ metrics }) => metrics)),
    async rowOutcome() {
      const outcomes = await Promise.all(parts.map(({ rowOutcome }) => rowOutcome?.()));
      return outcomes.reduce((a, b) => a && b && logical(operator, a, b));
    },
  };
}
