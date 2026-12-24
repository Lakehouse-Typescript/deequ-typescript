import assert from 'node:assert/strict';
import type { Dataset } from '../../src/data/dataset.ts';
import { EvaluateDataQuality, type RuleOutcome } from '../../src/dqdl/evaluate.ts';
import { DQRule } from '../../src/dqdl/model/rule.ts';
import { DQRuleset } from '../../src/dqdl/model/ruleset.ts';
import { formatDouble } from '../../src/sql/format.ts';
import { column } from '../helpers.ts';

export type Sources = Readonly<Record<string, Dataset>>;

/** A rule as DQDL text, or built by hand where DQDL has no words for it. */
export type RuleInput = string | DQRule;

/** What is to become of a rule; a rule without a reason must not have one. */
export type Expectation = readonly [
  rule: RuleInput,
  outcome: RuleOutcome['outcome'],
  metrics?: Readonly<Record<string, number>>,
  reason?: string,
];

function rulesetOf(rules: readonly RuleInput[]): string | DQRuleset {
  const texts = rules.filter((rule) => typeof rule === 'string');
  if (texts.length === rules.length) {
    return `Rules = [ ${texts.join(', ')} ]`;
  }
  return new DQRuleset(rules.filter((rule) => rule instanceof DQRule));
}

/** Evaluates a single rule. */
export async function evaluate(
  data: Dataset,
  rule: RuleInput,
  additionalDataSources: Sources = {},
): Promise<Omit<RuleOutcome, 'rule'>> {
  const outcomes = await EvaluateDataQuality.process(data, rulesetOf([rule]), {
    additionalDataSources,
  });
  assert.equal(outcomes.length, 1);
  const { rule: evaluated, ...outcome } = outcomes[0];
  assert.equal(outcome.outcome === 'failed' && outcome.failureReason === undefined, false);
  assert.ok(typeof rule === 'string' || evaluated === rule);
  return outcome;
}

/** Tests the outcomes of rules, one rule at a time. */
export async function testRules(
  data: Dataset,
  expected: readonly Expectation[],
  sources?: Sources,
): Promise<void> {
  for (const [rule, outcome, evaluatedMetrics = {}, failureReason] of expected) {
    assert.deepEqual(
      await evaluate(data, rule, sources),
      { outcome, ...(failureReason !== undefined && { failureReason }), evaluatedMetrics },
      String(rule),
    );
  }
}

/** The message for a measured value that a condition rejects. */
export const unmet = (value: number | string): string =>
  `Value: ${value} does not meet the constraint requirement!`;

/** The same of the rules that are not evaluated by checks. */
export const unmetRatio = (ratio: number | string): string =>
  `Value: ${ratio} does not meet the constraint requirement.`;

/** What a rule says about each row, as letters: passed, failed or neither as T, F and N. */
export async function rowOutcomes(
  data: Dataset,
  rule: RuleInput,
  additionalDataSources: Sources = {},
): Promise<string> {
  const { rowLevelOutcomes } = await EvaluateDataQuality.processRows(data, rulesetOf([rule]), {
    additionalDataSources,
  });
  const rows = await rowLevelOutcomes.toRows();
  return rows
    .map(({ DataQualityRulesPass, DataQualityRulesFail, DataQualityRulesSkip, ...row }) => {
      const lists = [DataQualityRulesPass, DataQualityRulesFail, DataQualityRulesSkip];
      const letter = 'TFN'[lists.findIndex((rules) => rules.length === 1)];
      assert.equal(lists.flat().length, 1);
      assert.equal(row.DataQualityEvaluationResult, letter === 'F' ? 'Failed' : 'Passed');
      return letter;
    })
    .join('');
}

/**
 * Tests rules that judge every value of a column. The rows that a rule passes decide its metric,
 * and data with these rows only passes the rule.
 */
export async function testValues(
  field: string,
  values: readonly unknown[],
  metric: string,
  expected: readonly (readonly [rule: RuleInput, rows: string])[],
): Promise<void> {
  for (const [rule, rows] of expected) {
    const data = column(field, values);
    assert.equal(await rowOutcomes(data, rule), rows, String(rule));
    const fine = values.filter((_, i) => rows[i] === 'T');
    const ratio = fine.length / values.length;
    await testRules(
      data,
      ratio === 1
        ? [[rule, 'passed', { [metric]: 1 }]]
        : [[rule, 'failed', { [metric]: ratio }, unmet(formatDouble(ratio))]],
    );
    if (fine.length > 0) {
      await testRules(column(field, fine), [[rule, 'passed', { [metric]: 1 }]]);
    }
  }
}
