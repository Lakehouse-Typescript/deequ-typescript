import type { Check } from '../checks/check.ts';
import { Dataset } from '../data/dataset.ts';
import { messageOf, require } from '../errors.ts';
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
import { DQRule, type DQRuleLogicalOperator } from './model/rule.ts';
import { DQRuleset } from './model/ruleset.ts';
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

/** What an evaluation needs besides the data and the rules. */
export interface EvaluationOptions {
  /**
   * Datasets that the rules compare the data with, by the names that the rules use. The name
   * `primary` stands for the data itself, so no other dataset can have it.
   */
  readonly additionalDataSources?: Readonly<Record<string, Dataset<any> | Iterable<object>>>;
}

/** The outcomes of rules for the data as a whole and for its rows. */
export interface RowLevelEvaluation<Row extends object> {
  readonly originalData: Dataset<Row>;
  readonly ruleOutcomes: readonly RuleOutcome[];
  /** The data with the outcomes of each row. They replace columns that have their names. */
  readonly rowLevelOutcomes: Dataset<Omit<Row, keyof RowLevelColumns> & RowLevelColumns>;
}

/**
 * Tests data with rules that are written in DQDL, the Data Quality Definition Language. The rules
 * come as text, as a ruleset that was read or built before, or as an array of rules.
 */
export const EvaluateDataQuality = {
  /**
   * Evaluates the rules of a ruleset, in their order. A rule that cannot be evaluated has failed;
   * an error in the text of a ruleset is thrown. Analyzers, metadata and the names of data
   * sources have no effect.
   */
  async process<Row extends object>(
    data: Dataset<Row> | Iterable<Row>,
    ruleset: string | DQRuleset | readonly DQRule[],
    options: EvaluationOptions = {},
  ): Promise<readonly RuleOutcome[]> {
    const { outcomes } = await evaluateRuleset(datasetOf(data, 'The data'), ruleset, options);
    return outcomes;
  },

  /**
   * Evaluates the rules and also tells for each row which of them it passes. The four columns for
   * that, see {@link RowLevelColumns}, replace columns of the data that have the same names.
   */
  async processRows<Row extends object>(
    data: Dataset<Row> | Iterable<Row>,
    ruleset: string | DQRuleset | readonly DQRule[],
    options: EvaluationOptions = {},
  ): Promise<RowLevelEvaluation<Row>> {
    const originalData = datasetOf(data, 'The data');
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

/** Turns outcomes into the table that AWS Glue shows, for example for `console.table`. */
export function ruleOutcomesAsRows(outcomes: readonly RuleOutcome[]): RuleOutcomeRow[] {
  return outcomes.map(({ rule, outcome, failureReason, evaluatedMetrics }) => ({
    Rule: String(rule),
    Outcome: outcome === 'passed' ? 'Passed' : 'Failed',
    FailureReason: failureReason ?? null,
    EvaluatedMetrics: evaluatedMetrics,
  }));
}

function datasetOf<Row extends object>(
  data: Dataset<Row> | Iterable<Row>,
  name: string,
): Dataset<Row> {
  const isRows = typeof data === 'object' && data !== null && Symbol.iterator in data;
  require(data instanceof Dataset || isRows, `${name} has to be a Dataset or an array of objects`);
  return Dataset.from(data);
}

function rulesetOf(ruleset: string | DQRuleset | readonly DQRule[]): DQRuleset {
  if (typeof ruleset === 'string') {
    return new DQDLParser().parse(ruleset);
  }
  const isRules =
    Array.isArray(ruleset) && ruleset.every((rule: unknown) => rule instanceof DQRule);
  require(
    isRules || ruleset instanceof DQRuleset,
    'The ruleset has to be DQDL text, a DQRuleset or an array of DQRule',
  );
  return ruleset instanceof DQRuleset ? ruleset : new DQRuleset(ruleset);
}

async function evaluateRuleset(
  data: Dataset<any>,
  ruleset: string | DQRuleset | readonly DQRule[],
  { additionalDataSources = {} }: EvaluationOptions,
): Promise<{ outcomes: RuleOutcome[]; evaluations: Evaluation[] }> {
  const { rules, variables } = rulesetOf(ruleset);
  const sources = Object.fromEntries(
    Object.entries(additionalDataSources).map(([name, source]) => {
      require(name.toLowerCase() !== 'primary', `The name '${name}' stands for the data itself`);
      return [name, datasetOf(source, `additionalDataSources.${name}`)];
    }),
  );
  const evaluated = await evaluateRules(
    [...new Set(rules.flatMap((rule) => rule.getNestedRulesAsFlattenedList()))],
    { data, sources, variables },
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

/** Evaluates rules that have no nested ones. */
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
      return outcomes.every((outcome) => outcome !== undefined)
        ? joined(operator, outcomes)
        : undefined;
    },
  };
}

/** Splits the outcomes in halves, so that the expression does not get deep. */
function joined(operator: DQRuleLogicalOperator, outcomes: readonly Expression[]): Expression {
  if (outcomes.length === 1) {
    return outcomes[0];
  }
  const middle = outcomes.length >> 1;
  return logical(
    operator,
    joined(operator, outcomes.slice(0, middle)),
    joined(operator, outcomes.slice(middle)),
  );
}
