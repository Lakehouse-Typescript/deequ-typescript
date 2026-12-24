import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { EvaluateDataQuality } from '../../src/dqdl/evaluate.ts';
import { type Condition, DQRule } from '../../src/dqdl/model/rule.ts';
import {
  QuotedStringOperand,
  StringBasedCondition,
} from '../../src/dqdl/model/string-condition.ts';
import { column, table } from '../helpers.ts';
import { type Expectation, testRules, unmetRatio } from './outcomes.ts';

const compliance = (name: string, ratio: number) => ({
  [`Column.${name}.ColumnDataType.Compliance`]: ratio,
});

/** What a rule on the column `x` gives when it holds for a share of the rows. */
const expected = (condition: string, ratio: number): Expectation =>
  ratio === 1
    ? [`ColumnDataType "x" ${condition}`, 'passed', compliance('x', 1)]
    : [
        `ColumnDataType "x" ${condition}`,
        'failed',
        compliance('x', ratio),
        unmetRatio(ratio === 0 ? '0.0' : ratio),
      ];

const DATES = ['2023-01-01', '2023-02-15', '2023-03-20'];
const EUROPEAN = ['01-01-2023', '15-02-2023', '20-03-2023'];

describe('types', () => {
  for (const [type, fine, bad] of [
    ['DATE', DATES, ['not-a-date', '01-01-2023']],
    ['TIMESTAMP', ['2023-01-01 10:00:00', '2023-02-15 14:30:00', '2023-03-20 09:15:00'], ['10h']],
    ['BOOLEAN', ['true', 'false', 'true'], ['maybe']],
    ['INTEGER', ['100', '200', '300'], ['9999999999', 'x']],
    ['LONG', ['9999999999', '8888888888', '7777777777'], ['99999999999999999999']],
    ['FLOAT', ['1.5', '2.5', '3.5'], ['1,5']],
    ['DOUBLE', ['11.5', '12.0', '13.45'], ['not_a_number']],
    ['DECIMAL(4,2)', ['7.5', '11.1', '56.78'], ['100.5', 'x']],
    ['DECIMAL(4, 2)', ['7.5', '11.1'], ['100.5']],
    ['DECIMAL(10,2)', ['7.5', '100.5'], ['']],
    ['date', DATES, ['x']],
    ['decimal(4,2)', ['7.5'], ['x']],
  ] as const) {
    test(type, async () => {
      const count = fine.length + bad.length;
      await testRules(column('x STRING', fine), [
        expected(`= "${type}"`, 1),
        expected(`!= "${type}"`, 0),
      ]);
      await testRules(column('x STRING', bad), [
        expected(`= "${type}"`, 0),
        expected(`!= "${type}"`, 1),
      ]);
      await testRules(column('x STRING', [...fine, ...bad]), [
        expected(`= "${type}"`, fine.length / count),
        expected(`!= "${type}"`, bad.length / count),
      ]);
    });
  }

  test('NULL is of no type', async () => {
    await testRules(column('x STRING', ['1', null]), [
      expected('= "INTEGER"', 0.5),
      expected('!= "INTEGER"', 0.5),
    ]);
  });
});

test('formats of dates', async () => {
  for (const [format, texts, ratio] of [
    ['yyyy-MM-dd', DATES, 1],
    ['dd-MM-yyyy', EUROPEAN, 1],
    ['dd-MM-yyyy', DATES, 0],
    ['MM-dd-yyyy', ['01-01-2023', '02-15-2023', '03-20-2023'], 1],
    ['MM-dd-yyyy', EUROPEAN, 1 / 3],
    ['dd/MM/yyyy', ['01/01/2023', '15/02/2023', '20/03/2023'], 1],
    ['MM/dd/yyyy', ['12/31/2023', '31/12/2023'], 0.5],
    ['yyyy/MM/dd', ['2023/12/31', '2023-12-31'], 0.5],
    ['MM/yyyy', ['01/2023', '02/2023', '03/2023'], 1],
    ['yyyy/MM', ['2023/01', '2023/13'], 0.5],
    ['yyyy-MM', ['2023-01', '2023-02', '2023-03'], 1],
    ['MM-yyyy', ['01-2023', '02-2023', '03-2023'], 1],
    ['dd-MM', ['01-01', '15-02', '20-03'], 1],
    ['MM-dd', ['02-29', '02-30'], 0.5],
    ['dd/MM', ['29/02', '30/02'], 0.5],
    ['MM/dd', ['12/31', '31/12'], 0.5],
    ['invalid-format', DATES.slice(0, 2), 0],
  ] as const) {
    await testRules(column('x STRING', texts), [
      expected(`= "DATE" with format = "${format}"`, ratio),
    ]);
  }
  await testRules(column('x STRING', EUROPEAN), [expected('= "DATE"', 0)]);
});

test('names of columns', async () => {
  const rows = DATES.map((date, i) => [i + 1, date]);
  const nested = table(
    'id INT, info STRUCT<_1: STRING, _2: STRING>',
    rows.map(([id, date]) => [id, { _1: date, _2: 'NY' }]),
  );
  await testRules(nested, [
    ['ColumnDataType "info._1" = "DATE"', 'passed', compliance('info._1', 1)],
  ]);
  await testRules(table('id INT, `Some.Date` STRING', rows), [
    ['ColumnDataType "`Some.Date`" = "DATE"', 'passed', compliance('`Some.Date`', 1)],
  ]);
  await testRules(column('`column-with-dashes` STRING', ['1', '2']), [
    [
      'ColumnDataType "column-with-dashes" = "INTEGER"',
      'passed',
      compliance('column-with-dashes', 1),
    ],
  ]);
});

test('thresholds', async () => {
  const numbers = ['11.5', '12.0', 'not_a_number', '14.5'];
  await testRules(column('x STRING', numbers), [
    ['ColumnDataType "x" = "DOUBLE" with threshold >= 0.7', 'passed', compliance('x', 0.75)],
    ['ColumnDataType "x" = "DOUBLE" with threshold = 0.75', 'passed', compliance('x', 0.75)],
    expected('= "DOUBLE" with threshold >= 0.9', 0.75),
    expected('= "DOUBLE"', 0.75),
  ]);
  await testRules(column('x STRING', ['11.5', 'not_a_number', 'also_not', '14.5']), [
    expected('= "DOUBLE" with threshold >= 0.9', 0.5),
  ]);
});

test('where', async () => {
  const data = table('id INT, x STRING', [
    [1, '2023-01-01'],
    [2, '2023-02-15'],
    [3, 'not-a-date'],
    [4, '2023-04-20'],
  ]);
  await testRules(data, [
    expected('= "DATE" where "id <= 2"', 1),
    expected('= "DATE" where "id > 2"', 0.5),
    expected('= "DATE" where "if(id = 3, null, true)"', 1),
    ['ColumnDataType "x" = "DATE" where "id > 10"', 'passed', {}, 'No rows matched the filter'],
    [
      'ColumnDataType "x" = "DATE" where "invalid%%clause"',
      'failed',
      {},
      'The provided where clause is invalid',
    ],
  ]);
  await testRules(data.limit(0), [
    ['ColumnDataType "x" = "DATE"', 'passed', {}, 'No rows matched the filter'],
  ]);
});

test('several rules', async () => {
  const data = table('id INT, date_col STRING, int_col STRING', [
    [1, '2023-01-01', '100'],
    [2, '2023-02-15', '200'],
    [3, '2023-03-20', 'not-a-number'],
  ]);
  const outcomes = await EvaluateDataQuality.process(
    data,
    'Rules = [ColumnDataType "date_col" = "DATE", ColumnDataType "int_col" = "INTEGER"]',
  );
  assert.deepEqual(
    outcomes.map(({ rule, outcome }) => [rule.parameters.TargetColumn, outcome]),
    [
      ['date_col', 'passed'],
      ['int_col', 'failed'],
    ],
  );
});

test('rules that cannot be evaluated', async () => {
  const data = table('id INT, x STRING', [[1, 'value']]);
  const unsupported = (reason: string) => `Rule (or nested rule) not supported due to: ${reason}`;
  const isDate = new StringBasedCondition('=', [new QuotedStringOperand('DATE')]);
  const ruleWith = (condition?: Condition) =>
    new DQRule('ColumnDataType', { parameters: { TargetColumn: 'x' }, condition });
  const operands = [new QuotedStringOperand('DATE'), new QuotedStringOperand('LONG')];
  await testRules(data, [
    [
      'ColumnDataType "x" = "UNKNOWN_TYPE"',
      'failed',
      {},
      unsupported('Unrecognized data type: UNKNOWN_TYPE'),
    ],
    [
      'ColumnDataType "nonexistent" = "DATE"',
      'failed',
      {},
      'Column nonexistent does not exist in the dataset',
    ],
    ['ColumnDataType "x" in ["DATE"]', 'failed', {}, unsupported('Unsupported operator')],
    ['ColumnDataType "x" not in ["DATE"]', 'failed', {}, unsupported('Unsupported operator')],
    ['ColumnDataType "x" matches "DATE"', 'failed', {}, unsupported('Unsupported operator')],
    [
      'ColumnDataType "x" = "DATE" with zone = "UTC"',
      'failed',
      {},
      unsupported('Unsupported rule format'),
    ],
    [
      ruleWith(new StringBasedCondition('=', operands)),
      'failed',
      {},
      unsupported('ColumnDataType rule requires exactly one data type operand'),
    ],
    [
      ruleWith(),
      'failed',
      {},
      unsupported('ColumnDataType rule requires a string-based condition'),
    ],
    [
      new DQRule('ColumnDataType', { condition: isDate }),
      'failed',
      {},
      unsupported('ColumnDataType rule requires a TargetColumn parameter'),
    ],
  ]);
});
