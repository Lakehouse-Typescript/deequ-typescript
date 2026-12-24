import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DQRule } from '../../src/dqdl/model/rule.ts';
import { DQDLParser } from '../../src/dqdl/parser/parser.ts';
import { getDfFull, getDfWithNumericValues } from '../fixtures.ts';
import { assertClose } from '../helpers.ts';
import { evaluate, testRules, unmet } from './outcomes.ts';

const full = getDfFull();
const numbers = getDfWithNumericValues();
const missing = 'Input data does not include column missing!';

test('completeness and uniqueness', async () => {
  const completeness = { 'Column.item.Completeness': 1 };
  const uniqueness = { 'Column.item.Uniqueness': 1 };
  await testRules(full, [
    ['Completeness "item" > 0.8', 'passed', completeness],
    ['IsComplete "item"', 'passed', completeness],
    ['IsComplete "missing"', 'failed', {}, missing],
    ['Uniqueness "item" = 1.0', 'passed', uniqueness],
    ['IsUnique "item"', 'passed', uniqueness],
    ['Uniqueness "att1" = 1.0', 'failed', { 'Column.att1.Uniqueness': 0.25 }, unmet(0.25)],
    ['IsUnique "att1"', 'failed', { 'Column.att1.Uniqueness': 0.25 }, unmet(0.25)],
    ['Uniqueness "att1" "att2" < 0.5', 'passed', { 'Multicolumn.att1,att2.Uniqueness': 0.25 }],
    ['IsUnique "item" "att2"', 'passed', { 'Multicolumn.item,att2.Uniqueness': 1 }],
  ]);
  const half = { 'Column.attNull.Completeness': 0.5 };
  await testRules(numbers, [
    ['Completeness "attNull" > 0.8', 'failed', half, unmet(0.5)],
    ['IsComplete "attNull"', 'failed', half, unmet(0.5)],
    ['IsComplete "attNull" where "att1 > 3"', 'passed', { 'Column.attNull.Completeness': 1 }],
  ]);
});

describe('statistics', () => {
  /** The moments of 0, 0, 0, 5, 6 and 7 around their mean. */
  const [second, third, fourth] = [28 / 3, 3, 298 / 3];

  /** Deequ knows these rules, but DQDL does not. */
  const unwritten = ['InterquartileRange', 'Kurtosis', 'Range', 'Skewness', 'ZerosCount'];

  function ruleOf(ruleType: string, condition: string): string | DQRule {
    if (!unwritten.includes(ruleType)) {
      return `${ruleType} "att2" ${condition}`;
    }
    const [similar] = new DQDLParser().parse(`Rules = [ Mean "att2" ${condition} ]`).rules;
    return new DQRule(ruleType, {
      parameters: { TargetColumn: 'att2' },
      condition: similar.condition,
    });
  }

  for (const [ruleType, passing, value, failing] of [
    ['DistinctValuesCount', '= 4', 4, '> 4'],
    ['Entropy', '> 1', 0.5 * Math.log(2) + 0.5 * Math.log(6), '< 1'],
    ['InterquartileRange', '> 5', 5.75, '= 5'],
    ['Kurtosis', '< 0', fourth / second ** 2 - 3, '> 0'],
    ['Mean', '= 3', 3, '!= 3'],
    ['Range', '= 7', 7, 'between 0 and 7'],
    ['Skewness', '> 0', third / second ** 1.5, '<= 0.1'],
    ['StandardDeviation', '> 3', Math.sqrt(second), '< 3'],
    ['Sum', '= 18', 18, 'not in [17, 18]'],
    ['UniqueValueRatio', '> 0.7', 0.75, '> 0.75'],
    ['Variance', 'between 9 and 10', second, '= 9'],
    ['ZerosCount', '= 3', 3, '>= 3.5'],
  ] as const) {
    test(ruleType, async () => {
      const name = `Column.att2.${ruleType}`;
      for (const [condition, expected] of [
        [passing, 'passed'],
        [failing, 'failed'],
      ]) {
        const { outcome, failureReason, evaluatedMetrics } = await evaluate(
          numbers,
          ruleOf(ruleType, condition),
        );
        assert.equal(outcome, expected, condition);
        assert.deepEqual(Object.keys(evaluatedMetrics), [name]);
        assertClose(evaluatedMetrics[name], value);
        assert.match(failureReason ?? '', expected === 'passed' ? /^$/ : /^Value: /);
      }
    });
  }

  test('ColumnCorrelation', async () => {
    const { outcome, evaluatedMetrics } = await evaluate(
      numbers,
      'ColumnCorrelation "att2" "att3" > 0.8',
    );
    assert.equal(outcome, 'passed');
    assert.deepEqual(Object.keys(evaluatedMetrics), ['Multicolumn.att2,att3.ColumnCorrelation']);
    const expected = 54 / Math.sqrt(56 * (317 / 6));
    assertClose(evaluatedMetrics['Multicolumn.att2,att3.ColumnCorrelation'], expected);
  });

  test('a missing column', async () => {
    await testRules(numbers, [
      ['Mean "missing" > 1', 'failed', {}, missing],
      ['ColumnCorrelation "att2" "missing" > 0.8', 'failed', {}, missing],
    ]);
  });
});

test('IsPrimaryKey', async () => {
  const keyOf = (name: string, uniqueness: number, completeness = 1) => ({
    [`Column.${name}.Uniqueness`]: uniqueness,
    [`Column.${name}.Completeness`]: completeness,
  });
  await testRules(full, [
    ['IsPrimaryKey "item"', 'passed', keyOf('item', 1)],
    [
      new DQRule('IsPrimaryKey'),
      'failed',
      {},
      'Rule (or nested rule) not supported due to: Required parameters not found',
    ],
  ]);
  await testRules(numbers, [
    ['IsPrimaryKey "att2"', 'failed', keyOf('att2', 0.5), unmet(0.5)],
    ['IsPrimaryKey "att2" where "att1 > 2"', 'passed', keyOf('att2', 1)],
    ['IsPrimaryKey "attNull"', 'failed', keyOf('attNull', 1, 0.5), unmet(0.5)],
    [
      'IsPrimaryKey "item" "att2"',
      'passed',
      {
        'Multicolumn.item,att2.Uniqueness': 1,
        'Column.item.Completeness': 1,
        'Column.att2.Completeness': 1,
      },
    ],
    [
      'IsPrimaryKey "item" "attNull"',
      'failed',
      {
        'Multicolumn.item,attNull.Uniqueness': 1,
        'Column.item.Completeness': 1,
        'Column.attNull.Completeness': 0.5,
      },
      unmet(0.5),
    ],
  ]);
});
