import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';
import { DQRule } from '../../src/dqdl/model/rule.ts';
import { column, table } from '../helpers.ts';
import { type Expectation, rowOutcomes, testRules } from './outcomes.ts';

const HOUR = 3_600_000;
const NOW = Date.UTC(2024, 2, 10, 12);

/** The time some hours ago as a text without a zone. */
const ago = (hours: number) => new Date(NOW - hours * HOUR).toISOString().slice(0, -1);

const states = table(
  'ID INT, `State Name` STRING, `State Abbreviation` STRING, `Some Date` STRING',
  [
    [1, 'California', 'CA', ago(24)],
    [2, 'New York', 'NY', ago(48)],
    [3, 'New Jersey', 'NJ', ago(72)],
    [4, 'Oregon', 'OR', ago(120)],
  ],
);

const compliance = (name: string, ratio: number) => ({
  [`Column.${name}.DataFreshness.Compliance`]: ratio,
});

/** What a rule on the date gives when it holds for a share of the rows. */
const expected = (condition: string, ratio: number): Expectation =>
  ratio === 1
    ? [`DataFreshness "Some Date" ${condition}`, 'passed', compliance('Some Date', 1)]
    : [
        `DataFreshness "Some Date" ${condition}`,
        'failed',
        compliance('Some Date', ratio),
        `${(ratio * 100).toFixed(2)}% of rows passed`,
      ];

beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: NOW });
});

test('conditions', async () => {
  await testRules(states, [
    expected('between 12 hours and 60 hours', 0.5),
    expected('between 24 hours and 120 hours', 0.5),
    expected('between 0 days and 6 days', 1),
    expected('not between 50 hours and 90 hours', 0.75),
    expected('not between 48 hours and 72 hours', 1),
    expected('>= 50 hours', 0.5),
    expected('>= 1 days', 1),
    expected('> 100 hours', 0.25),
    expected('> 24 hours', 0.75),
    expected('> 4319 minutes', 0.5),
    expected('> 4320 minutes', 0.25),
    expected('<= 30 hours', 0.25),
    expected('<= 5 days', 1),
    expected('< 20 hours', 0),
    expected('< 5 days', 0.75),
    expected('= 24 hours', 0.25),
    expected('!= 72 hours', 0.75),
    expected('in [24 hours, 5 days]', 0.5),
    expected('not in [24 hours, 48 hours]', 0.5),
    expected('not in [1 hours]', 1),
  ]);
});

test('ages have two decimals and minutes four', async () => {
  const minute = 1 / 60;
  await testRules(column('`Some Date` TIMESTAMP', [new Date(NOW - 20 * minute * HOUR)]), [
    expected('> 19 minutes', 1),
    // 0.33 hours are less than 0.3333
    expected('< 20 minutes', 1),
    expected('= 20 minutes', 0),
    expected('= 30 minutes', 0),
  ]);
  await testRules(column('`Some Date` TIMESTAMP', [new Date(NOW - 30 * minute * HOUR)]), [
    expected('= 30 minutes', 1),
  ]);
});

test('names of columns', async () => {
  const days = [1, 2, 3, 4].map((count) => ago(24 * count).slice(0, 10));
  const nested = table(
    'id INT, state STRUCT<_1: STRING, _2: STRING>',
    days.map((day, i) => [i, { _1: day, _2: 'NY' }]),
  );
  await testRules(nested, [
    ['DataFreshness "state._1" < 200 hours', 'passed', compliance('state._1', 1)],
  ]);
  await testRules(column('`Some.Date` STRING', days), [
    ['DataFreshness "`Some.Date`" < 200 hours', 'passed', compliance('`Some.Date`', 1)],
    [
      'DataFreshness "missing" < 200 hours',
      'failed',
      {},
      'Column missing does not exist in the dataset',
    ],
  ]);
});

test('NULL is not fresh', async () => {
  await testRules(column('`Some Date` STRING', [ago(1), null, 'no date', ago(2)]), [
    expected('< 10 hours', 0.5),
    expected('> 10 hours', 0),
  ]);
});

test('where', async () => {
  await testRules(states, [
    expected('< 100 hours where "ID > 2"', 0.5),
    expected('< 100 hours where "if(ID = 4, null, true)"', 1),
    [
      'DataFreshness "Some Date" < 100 hours where "ID > 4"',
      'passed',
      {},
      'No rows matched the filter',
    ],
    [
      `DataFreshness "Some Date" < 100 hours where "%%'' > %%%%"`,
      'failed',
      {},
      'The provided where clause is invalid',
    ],
  ]);
  await testRules(states.limit(0), [
    ['DataFreshness "Some Date" < 200 hours', 'passed', {}, 'No rows matched the filter'],
  ]);
});

test('says nothing about single rows', async () => {
  assert.equal(await rowOutcomes(states, 'DataFreshness "Some Date" <= 3 days'), 'NNNN');
});

test('rules without a condition', async () => {
  const rule = new DQRule('DataFreshness', { parameters: { TargetColumn: 'Some Date' } });
  const reason = 'DataFreshness needs a condition on a length of time, such as <= 24 hours';
  await testRules(states, [
    [rule, 'failed', {}, `Rule (or nested rule) not supported due to: ${reason}`],
  ]);
});
