import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EvaluateDataQuality } from '../../src/dqdl/evaluate.ts';
import { DQRule } from '../../src/dqdl/model/rule.ts';
import { getDfWithNumericValues } from '../fixtures.ts';
import { testRules, unmet } from './outcomes.ts';

const data = getDfWithNumericValues();
const mean = { 'Column.att2.Mean': 3 };
const sum = { 'Column.att3.Sum': 17 };
const count = { 'Dataset.*.RowCount': 6 };

test('and', async () => {
  await testRules(data, [
    ['(Mean "att2" > 0) and (Sum "att3" > 0)', 'passed', { ...mean, ...sum }],
    [
      '(Mean "att2" > 100) and (Sum "att3" > 100)',
      'failed',
      { ...mean, ...sum },
      `${unmet('3.0')}\n${unmet('17.0')}`,
    ],
    [
      '(Mean "att2" > 0) and (Sum "att3" > 100)',
      'failed',
      { ...mean, ...sum },
      unmet('17.0'),
    ],
  ]);
});

test('or', async () => {
  await testRules(data, [
    // The reason tells which part failed, although the rule as a whole passes
    [
      '(Mean "att2" > 10) or (Sum "att3" > 0)',
      'passed',
      { ...mean, ...sum },
      unmet('3.0'),
    ],
    [
      '(Mean "att2" > 100) or (Sum "att3" > 100)',
      'failed',
      { ...mean, ...sum },
      `${unmet('3.0')}\n${unmet('17.0')}`,
    ],
  ]);
});

test('nested rules', async () => {
  const keys = { 'Column.att2.Completeness': 1, 'Column.att2.Uniqueness': 0.5 };
  await testRules(data, [
    [
      '(RowCount > 0) or ((IsComplete "att2") and (IsUnique "att2"))',
      'passed',
      { ...count, ...keys },
      unmet(0.5),
    ],
    [
      '(RowCount > 10) or ((IsComplete "att2") and (IsUnique "att2"))',
      'failed',
      { ...count, ...keys },
      `${unmet(6)}\n${unmet(0.5)}`,
    ],
    [
      '((RowCount > 0) and (ColumnCount = 4)) or ((Mean "att2" > 0) and (Sum "att3" > 0))',
      'passed',
      { ...count, 'Dataset.*.ColumnCount': 5, ...mean, ...sum },
      unmet(5),
    ],
  ]);
});

test('rules of all kinds next to each other', async () => {
  const ruleset = `Rules = [
    (Mean "att2" > 0) and (ColumnNamesMatchPattern "^att"),
    RowCount = 6,
    (RowCountMatch "ref" > 0.5) or (Mean "att2" > 0),
    Mean "att2" > 0
  ]`;
  const outcomes = await EvaluateDataQuality.process(data, ruleset);
  assert.deepEqual(
    outcomes.map(({ outcome, failureReason, evaluatedMetrics }) =>
      failureReason === undefined
        ? { outcome, evaluatedMetrics }
        : { outcome, failureReason, evaluatedMetrics },
    ),
    [
      {
        outcome: 'failed',
        failureReason: 'Columns that do not match the pattern: item',
        evaluatedMetrics: { ...mean, 'Dataset.*.ColumnNamesPatternMatchRatio': 0.8 },
      },
      { outcome: 'passed', evaluatedMetrics: count },
      {
        outcome: 'passed',
        failureReason: "Reference dataset 'ref' not found in additional data sources",
        evaluatedMetrics: mean,
      },
      { outcome: 'passed', evaluatedMetrics: mean },
    ],
  );
});

test('a composite rule without rules', async () => {
  await testRules(data, [
    [
      new DQRule('Composite'),
      'failed',
      {},
      'Rule (or nested rule) not supported due to: ' +
        'Composite rule must have at least one nested rule',
    ],
  ]);
});
