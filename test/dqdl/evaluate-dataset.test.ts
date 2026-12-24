import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Dataset } from '../../src/data/dataset.ts';
import { EvaluateDataQuality, ruleOutcomesAsRows } from '../../src/dqdl/evaluate.ts';
import {
  AtomicNumberOperand,
  NumberBasedCondition,
} from '../../src/dqdl/model/number-condition.ts';
import { DQRule } from '../../src/dqdl/model/rule.ts';
import { DQDLParser } from '../../src/dqdl/parser/parser.ts';
import {
  getDfCompleteAndInCompleteColumnsAndVarLengthStrings,
  getDfFull,
} from '../fixtures.ts';
import { column, table } from '../helpers.ts';
import { evaluate, testRules, unmet } from './outcomes.ts';

const rowsOfText = (names: readonly string[], ...rows: (string | null)[][]): Dataset =>
  table(Object.fromEntries(names.map((name) => [name, 'string'])), rows);

describe('outcomes', () => {
  const rules = 'Rules=[RowCount < 10, RowCount < 3]';

  test('there is one for each rule, in their order', async () => {
    const parsed = new DQDLParser().parse(rules);
    for (const ruleset of [rules, parsed]) {
      const outcomes = await EvaluateDataQuality.process(getDfFull(), ruleset);
      assert.deepEqual(
        outcomes.map(({ rule, ...rest }) => [rule.ruleType, String(rule), rest]),
        [
          [
            'RowCount',
            'RowCount < 10',
            { outcome: 'passed', evaluatedMetrics: { 'Dataset.*.RowCount': 4 } },
          ],
          [
            'RowCount',
            'RowCount < 3',
            {
              outcome: 'failed',
              failureReason: unmet(4),
              evaluatedMetrics: { 'Dataset.*.RowCount': 4 },
            },
          ],
        ],
      );
    }
    const outcomes = await EvaluateDataQuality.process(getDfFull(), parsed);
    assert.deepEqual(
      outcomes.map(({ rule }) => rule),
      parsed.rules,
    );
  });

  test('can be read as flat records', async () => {
    const outcomes = await EvaluateDataQuality.process(getDfFull(), rules);
    const EvaluatedMetrics = { 'Dataset.*.RowCount': 4 };
    assert.deepEqual(ruleOutcomesAsRows(outcomes), [
      { Rule: 'RowCount < 10', Outcome: 'Passed', FailureReason: null, EvaluatedMetrics },
      {
        Rule: 'RowCount < 3',
        Outcome: 'Failed',
        FailureReason: 'Value: 4 does not meet the constraint requirement!',
        EvaluatedMetrics,
      },
    ]);
  });

  test('rules built by hand', async () => {
    const atLeast = (minimum: number) =>
      new NumberBasedCondition('>', [new AtomicNumberOperand(minimum)]);
    const count = (value: number) => ({ 'Dataset.*.RowCount': value });
    await testRules(getDfFull(), [
      [new DQRule('RowCount', { condition: atLeast(100) }), 'failed', count(4), unmet(4)],
      [new DQRule('RowCount', { condition: atLeast(3) }), 'passed', count(4)],
      [
        new DQRule('ColumnCount', { condition: atLeast(2) }),
        'passed',
        { 'Dataset.*.ColumnCount': 3 },
      ],
      [
        new DQRule('RowsCount' as 'RowCount', { condition: atLeast(2) }),
        'failed',
        {},
        "Rule (or nested rule) not supported due to: There is no rule type 'RowsCount'. " +
          "Did you mean 'RowCount'?",
      ],
    ]);
  });
});

describe('ColumnCount', () => {
  const buildings = table(
    '`Building Code` STRING, Floors INT, City STRING, State STRING',
    [
      ['JFK14', 15, 'New York', 'NY'],
      ['SEA53', 20, 'Seattle', 'WA'],
    ],
  );
  const none = table({}, []);
  const many = rowsOfText(
    Array.from({ length: 50 }, (_, i) => `col${i + 1}`),
    Array.from({ length: 50 }, () => 'v'),
  );
  const two = rowsOfText(['c1', 'c2'], ['a', 'b']);
  const four = rowsOfText(['c1', 'c2', 'c3', 'c4'], ['a', 'b', 'c', 'd']);

  for (const [name, data, count, passing, failing] of [
    ['a full table', getDfFull(), 3, ['= 3'], ['= 10']],
    [
      'all operators',
      buildings,
      4,
      [
        ['= 4', '= 4.0', '!= 3', '!= 5'],
        ['> 3', '> 3.9', '> 3.01', '>= 4', '>= 3'],
        ['< 5', '< 4.1', '<= 4', '<= 5', '<= 5.2'],
        ['between 2 and 5', 'between 3.9 and 6', 'between 2 and 5.4454', 'between 3.5 and 4.5'],
        ['not between 5 and 6', 'not between 4 and 5'],
        ['not in [10,40]', 'not in [1,2,3]', 'not in [1,2,3,5,6]'],
      ].flat(),
      [
        ['= 3', '= 5', '= 4.9', '!= 4'],
        ['> 4', '> 5', '> 10', '> 10.0', '>= 5', '>= 5.554'],
        ['< 4', '< 3', '<= 3'],
        ['between 4 and 5', 'between 3 and 4', 'between 5 and 6', 'between 1 and 3'],
        ['not between 3 and 5', 'not between 1 and 10'],
        ['not in [1,4]', 'not in [4]'],
      ].flat(),
    ],
    ['no rows', table('a STRING, b INT, c DOUBLE', []), 3, ['= 3'], []],
    [
      'no columns',
      none,
      0,
      ['= 0', '>= 0', '< 1', '<= 0'],
      ['> 0', '!= 0', '< 0'],
    ],
    [
      'one column',
      column('only_col STRING', ['a', 'b', 'c']),
      1,
      ['= 1', '> 0', '>= 1', '<= 1', 'between 0 and 2'],
      ['= 0', '< 1', 'between 2 and 5'],
    ],
    [
      'many columns',
      many,
      50,
      ['= 50', '>= 50', '> 49', '< 51', 'between 40 and 60'],
      ['between 51 and 100'],
    ],
    [
      'negative numbers in the condition',
      two,
      2,
      ['> -1', '>= -5', '> -100', '!= -1', 'between -10 and 10', 'not between -5 and -1'],
      ['= -1', '< -1'],
    ],
    [
      'big numbers in the condition',
      two,
      2,
      ['< 1000000', '<= 999999999', 'between 0 and 1000000', 'not in [1000000, 2000000]'],
      ['> 1000000'],
    ],
    [
      'NULL',
      rowsOfText(['c1', 'c2', 'c3'], ['a', null, 'c'], [null, 'b', null]),
      3,
      ['= 3'],
      [],
    ],
    [
      'different types',
      table('string_col STRING, int_col INT, double_col DOUBLE, bool_col BOOLEAN, date_col DATE', [
        ['str', 1, 1.5, true, '2024-01-01'],
      ]),
      5,
      ['= 5'],
      [],
    ],
    [
      'special characters in names',
      rowsOfText(['col with space', 'col-with-dash', 'col.with.dot'], ['a', 'b', 'c']),
      3,
      ['= 3'],
      [],
    ],
    [
      'bounds',
      four,
      4,
      ['between 3 and 5', 'not between 4 and 4', '>= 4', '<= 4'],
      ['between 4 and 4', 'between 4 and 5', 'between 3 and 4', '> 4', '< 4'],
    ],
    ['a wrong number', two, 2, ['= 2'], ['= 10']],
  ] as const) {
    test(name, async () => {
      const metrics = { 'Dataset.*.ColumnCount': count };
      await testRules(data, [
        ...passing.map((condition) => [`ColumnCount ${condition}`, 'passed', metrics] as const),
        ...failing.map(
          (condition) =>
            [`ColumnCount ${condition}`, 'failed', metrics, unmet(count)] as const,
        ),
      ]);
    });
  }

  test('several rules', async () => {
    const people = rowsOfText(['id', 'name', 'code'], ['1', 'a', 'x'], ['2', 'b', 'y']);
    for (const [data, ruleset, metrics] of [
      [
        people,
        'Rules=[ColumnCount = 3, RowCount = 2, IsComplete "id"]',
        [
          { 'Dataset.*.ColumnCount': 3 },
          { 'Dataset.*.RowCount': 2 },
          { 'Column.id.Completeness': 1 },
        ],
      ],
      [
        four,
        'Rules=[ColumnCount >= 3, ColumnCount <= 5, ColumnCount between 2 and 6]',
        Array.from({ length: 3 }, () => ({ 'Dataset.*.ColumnCount': 4 })),
      ],
    ] as const) {
      const outcomes = await EvaluateDataQuality.process(data, ruleset);
      assert.deepEqual(
        outcomes.map(({ outcome, evaluatedMetrics }) => [outcome, evaluatedMetrics]),
        metrics.map((expected) => ['passed', expected]),
      );
    }
  });
});

test('ColumnExists', async () => {
  const exists = (name: string, value: number) => ({ [`Dataset.${name}.ColumnExists`]: value });
  await testRules(getDfCompleteAndInCompleteColumnsAndVarLengthStrings(), [
    ['ColumnExists "item"', 'passed', exists('item', 1)],
    ['ColumnExists "val1"', 'passed', exists('val1', 1)],
    ['ColumnExists "sampom"', 'failed', exists('sampom', 0), unmet('0.0')],
    ['ColumnExists "pomerantz"', 'failed', exists('pomerantz', 0), unmet('0.0')],
  ]);
});

test('DuplicateRowCount', async () => {
  const data = table('item STRING, att1 STRING, att2 STRING', [
    ['1', 'a', 'c'],
    ['2', 'a', 'c'],
    ['1', 'a', 'c'],
    ['3', 'b', 'd'],
  ]);
  const all = { 'Multicolumn.item,att1,att2.DuplicateRowCount': 2 };
  const whole = { 'Dataset.*.DuplicateRowCount': 2 };
  await testRules(data, [
    ['DuplicateRowCount "item" "att1" "att2" = 2', 'passed', all],
    ['DuplicateRowCount "item" "att1" "att2" = 0', 'failed', all, unmet(2)],
    ['DuplicateRowCount "item" = 2', 'passed', { 'Column.item.DuplicateRowCount': 2 }],
    ['DuplicateRowCount "att1" = 3', 'passed', { 'Column.att1.DuplicateRowCount': 3 }],
    ['DuplicateRowCount = 2', 'passed', whole],
    ['DuplicateRowCount < 10', 'passed', whole],
    ['DuplicateRowCount between 0 and 10', 'passed', whole],
    ['DuplicateRowCount = 0', 'failed', whole, unmet(2)],
  ]);
});

describe('ColumnNamesMatchPattern', () => {
  const ratio = (value: number) => ({ 'Dataset.*.ColumnNamesPatternMatchRatio': value });
  const others = (names: string) => `Columns that do not match the pattern: ${names}`;
  const buildings = rowsOfText(
    ['Building Code', 'Building_Code', 'Building.Code'],
    ['a', 'b', 'c'],
  );

  for (const [pattern, data, outcome, value, reason] of [
    ['col_.*', rowsOfText(['col_one', 'col_two'], ['a', 'b']), 'passed', 1],
    [
      'col_.*',
      rowsOfText(['col_one', 'col_two', 'other'], ['a', 'b', 'c']),
      'failed',
      2 / 3,
      others('other'),
    ],
    [
      'Province.*',
      rowsOfText(['State Name', 'State Abbreviation'], ['a', 'b']),
      'failed',
      0,
      others('State Name, State Abbreviation'),
    ],
    [String.raw`Building[\s|_|\.]Code`, buildings, 'passed', 1],
    [
      String.raw`Building\s*Code`,
      buildings,
      'failed',
      1 / 3,
      others('Building_Code, Building.Code'),
    ],
    ['col_.*', table({}, []), 'passed', NaN],
  ] as const) {
    test(`${pattern} in ${data.columns.join(', ') || 'nothing'}`, async () => {
      const rule = `ColumnNamesMatchPattern "${pattern}"`;
      await testRules(data, [[rule, outcome, ratio(value), reason]]);
    });
  }

  test('a broken pattern', async () => {
    const data = rowsOfText(['col_one', 'col_two'], ['a', 'b']);
    assert.deepEqual(await evaluate(data, 'ColumnNamesMatchPattern "[invalid("'), {
      outcome: 'failed',
      failureReason:
        'Exception thrown while evaluating rule: ' +
        "Invalid regex pattern '[invalid(' for ColumnNamesMatchPattern rule",
      evaluatedMetrics: {},
    });
  });
});
