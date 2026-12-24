import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  AtomicNumberOperand,
  BinaryExpressionOperand,
  NumberBasedCondition,
} from '../../src/dqdl/model/number-condition.ts';
import { DQRule } from '../../src/dqdl/model/rule.ts';
import {
  getDfCompleteAndInCompleteColumnsAndVarLengthStrings,
  getDfFull,
} from '../fixtures.ts';
import { column, table } from '../helpers.ts';
import { evaluate, rowOutcomes, testRules, testValues, unmet } from './outcomes.ts';

const minimum = (length: number) => ({ 'Column.item.MinimumLength': length });
const maximum = (length: number) => ({ 'Column.item.MaximumLength': length });
const compliance = (ratio: number) => ({ 'Column.item.LengthCompliance': ratio });

const full = getDfFull();
/** Texts with 1 to 6 characters, with their lengths in `val1`. */
const lengths = getDfCompleteAndInCompleteColumnsAndVarLengthStrings();

test('comparisons look at the shortest and the longest text', async () => {
  await testRules(full, [
    ['ColumnLength "item" > 0', 'passed', minimum(1)],
    ['ColumnLength "item" > 5', 'failed', minimum(1), unmet('1.0')],
    ['ColumnLength "item" < 10', 'passed', maximum(1)],
    ['ColumnLength "item" between 0 and 10', 'passed', { ...minimum(1), ...maximum(1) }],
    ['ColumnLength "item" = 1', 'passed', { ...minimum(1), ...maximum(1) }],
    ['ColumnLength "item" in [1]', 'passed', compliance(1)],
  ]);
  await testRules(lengths, [
    ['ColumnLength "item" >= 1', 'passed', minimum(1)],
    ['ColumnLength "item" > 1', 'failed', minimum(1), unmet('1.0')],
    ['ColumnLength "item" <= 6', 'passed', maximum(6)],
    ['ColumnLength "item" < 6', 'failed', maximum(6), unmet('6.0')],
    [
      'ColumnLength "item" between 1 and 6',
      'failed',
      { ...minimum(1), ...maximum(6) },
      `${unmet('1.0')}\n${unmet('6.0')}`,
    ],
    ['ColumnLength "item" between 0 and 7', 'passed', { ...minimum(1), ...maximum(6) }],
    [
      'ColumnLength "item" = 1',
      'failed',
      { ...minimum(1), ...maximum(6) },
      unmet('6.0'),
    ],
    ['ColumnLength "item" not in [7]', 'passed', compliance(1)],
  ]);
});

test('where', async () => {
  await testRules(lengths, [
    ['ColumnLength "item" < 4 where "val1 < 4"', 'passed', maximum(3)],
    ['ColumnLength "item" > 3 where "val1 > 3"', 'passed', minimum(4)],
    [
      'ColumnLength "item" between 1 and 4 where "val1 > 1 and val1 < 4"',
      'passed',
      { ...minimum(2), ...maximum(3) },
    ],
    [
      'ColumnLength "item" between 1 and 4 where "val1 > 1"',
      'failed',
      { ...minimum(2), ...maximum(6) },
      unmet('6.0'),
    ],
  ]);
  const data = table('item STRING, val1 INT', [
    ['a', 1],
    ['abc', 2],
    ['abcde', 3],
  ]);
  await testRules(data, [
    ['ColumnLength "item" != 3 where "val1 != 2"', 'passed', compliance(1)],
    ['ColumnLength "item" != 3 where "val1 != 3"', 'failed', compliance(0.5), unmet(0.5)],
  ]);
});

describe('single rows', () => {
  const texts = [null, '', 'ab', 'abc', 'abcd', 'abcde'];

  test('comparisons say nothing about NULL', async () => {
    const data = column('item STRING', texts);
    for (const [condition, rows] of [
      ['> 2', 'NFFTTT'],
      ['>= 2', 'NFTTTT'],
      ['< 5', 'NTTTTF'],
      ['<= 3', 'NTTTFF'],
      ['= 3', 'NFFTFF'],
      ['between 1 and 5', 'NFTTTF'],
    ]) {
      assert.equal(await rowOutcomes(data, `ColumnLength "item" ${condition}`), rows, condition);
    }
  });

  test('other conditions see NULL as an empty text', async () => {
    await testValues('`item-name` STRING', texts, 'Column.item-name.LengthCompliance', [
      ['ColumnLength "item-name" != 3', 'TTTFTT'],
      ['ColumnLength "item-name" != 0', 'FFTTTT'],
      ['ColumnLength "item-name" in [2,3,10]', 'FFTTFF'],
      ['ColumnLength "item-name" in [0,3]', 'TTFTFF'],
      ['ColumnLength "item-name" not in [2,3]', 'TTFFTT'],
      ['ColumnLength "item-name" not in [0,3]', 'FFTFTT'],
      ['ColumnLength "item-name" not between 2 and 4', 'TTTFTT'],
      ['ColumnLength "item-name" not between 0 and 4', 'TTFFTT'],
    ]);
  });
});

test('one length that is not allowed', async () => {
  // The shortest and the longest text do not have it
  const data = column('item STRING', ['a', 'abc', 'abcde']);
  await testRules(data, [
    ['ColumnLength "item" != 3', 'failed', compliance(2 / 3), unmet(2 / 3)],
    ['ColumnLength "item" != 4', 'passed', compliance(1)],
  ]);
  const nullable = column('item STRING', ['a', 'abc', null, 'abcde']);
  const outcome = await evaluate(nullable, 'ColumnLength "item" != 3');
  assert.deepEqual(outcome.evaluatedMetrics, compliance(0.75));
  assert.deepEqual(await evaluate(nullable, 'ColumnLength "item" not in [3]'), outcome);
});

test('NULL is a text of length 0 in lists', async () => {
  for (const [texts, cases] of [
    [
      ['', 'ab', 'abc'],
      [
        ['!= 0', 2 / 3],
        ['not in [0]', 2 / 3],
        ['not in [0, 3]', 1 / 3],
        ['not in [3]', 2 / 3],
        ['in [0, 2]', 2 / 3],
      ],
    ],
    [
      ['ab', 'abc'],
      [
        ['!= 0', 1],
        ['not in [0]', 1],
        ['not in [0, 3]', 0.5],
        ['not in [3]', 0.5],
        ['in [0, 2]', 0.5],
      ],
    ],
    [
      ['ab', null],
      [
        ['!= 0', 0.5],
        ['not in [0]', 0.5],
        ['not in [0, 3]', 0.5],
        ['not in [3]', 1],
        ['in [0, 2]', 1],
        ['in [2]', 0.5],
      ],
    ],
  ] as const) {
    await testRules(
      column('item STRING', texts),
      cases.map(([condition, ratio]) =>
        ratio === 1
          ? [`ColumnLength "item" ${condition}`, 'passed', compliance(1)]
          : [`ColumnLength "item" ${condition}`, 'failed', compliance(ratio), unmet(ratio)],
      ),
    );
  }
});

test('conditions that are not supported', async () => {
  const two = new AtomicNumberOperand(2);
  const parameters = { TargetColumn: 'item' };
  await testRules(full, [
    [
      new DQRule('ColumnLength', {
        parameters,
        condition: new NumberBasedCondition('>', [new BinaryExpressionOperand('*', two, two)]),
      }),
      'failed',
      {},
      'Rule (or nested rule) not supported due to: ' +
        'ColumnLength rule only supports atomic operands in conditions.',
    ],
    [
      new DQRule('ColumnLength', { parameters }),
      'failed',
      {},
      'Rule (or nested rule) not supported due to: ' +
        'ColumnLength needs a condition on a number, such as > 0.9',
    ],
  ]);
});
