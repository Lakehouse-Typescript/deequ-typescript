import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Check, type CheckStatus, isOne } from '../../src/checks/check.ts';
import type { Dataset } from '../../src/data/dataset.ts';
import type { VerificationResult } from '../../src/verification/result.ts';
import { VerificationSuite } from '../../src/verification/suite.ts';
import {
  getDfCompleteAndInCompleteColumns,
  getDfCompleteAndInCompleteColumnsAndVarLengthStrings,
  getDfCompleteAndInCompleteColumnsWithIntId,
  getDfForWhereClause,
  getDfWithNumericValues,
  getDfWithUniqueColumns,
} from '../fixtures.ts';
import { table } from '../helpers.ts';

type Rule = Check<any, any>;

const rule = (description = 'rule') => new Check('error', description);
const NULLED = { filteredRow: 'null' } as const;

/** Writes outcomes as letters: true, false and NULL as T, F and N. */
const letters = (outcomes: unknown[]) =>
  outcomes.map((outcome) => (outcome === null ? 'N' : outcome ? 'T' : 'F')).join('');

async function run(data: Dataset, checks: readonly Rule[]) {
  const result = await new VerificationSuite().onData(data).addChecks(checks).run();
  const rows = await (await result.rowLevelResultsAsDataset(data)).toRows();
  return { result, rows };
}

/** Tests what checks say about each row, one check at a time and all together. */
async function testRows(data: Dataset, expected: [check: Rule, rows: string][]): Promise<void> {
  const checks = expected.map(
    ([{ level, constraints }], i) => new Check(level, `rule${i + 1}`, constraints),
  );
  const { rows } = await run(data, checks);
  assert.deepEqual(Object.keys(rows[0]), [
    ...data.columns,
    ...checks.map(({ description }) => description),
  ]);
  assert.deepEqual(
    checks.map(({ description }) => letters(rows.map((row) => row[description]))),
    expected.map(([, outcomes]) => outcomes),
  );
}

const statusesOf = (result: VerificationResult): CheckStatus[] =>
  [...result.checkResults.values()].map(({ status }) => status);

/** The values of all metrics, by column and name. */
const metricsOf = (result: VerificationResult) =>
  Object.fromEntries(
    result
      .successMetricsAsRows()
      .map(({ instance, name, value }) => [`${instance} ${name}`, value]),
  );

test('a single header and a composite key keep separate results in either order', async () => {
  const data = table({ 'last, first': 'string', last: 'string', first: 'string' }, [
    ['same', 'Jones', 'Pat'],
    ['same', 'Smith', 'Sam'],
  ]);
  const pair = rule('pair').isPrimaryKey(['last', 'first']);
  const single = rule('single').isUnique('last, first');
  for (const checks of [[pair, single], [single, pair]]) {
    const { result, rows } = await run(data, checks);
    assert.equal(result.status, 'error');
    assert.equal(result.checkResults.get(pair)?.status, 'success');
    assert.equal(result.checkResults.get(single)?.status, 'error');
    assert.equal(result.metrics.entries.length, 2);
    assert.deepEqual(rows.map(({ pair, single }) => [pair, single]), [[true, false], [true, false]]);
  }
  const together = rule().isPrimaryKey(['last', 'first']).isUnique('last, first');
  assert.equal(together.requiredAnalyzers().length, 2);
  assert.equal((await run(data, [together])).result.status, 'error');
});

test('pattern checks share results only for the same engine and flags', async () => {
  const data = table('text STRING', [['🐧'], ['A']]);
  const plain = rule('plain').hasPattern('text', /^.$/);
  const unicode = rule('unicode').hasPattern('text', /^.$/u);
  const java = rule('java').hasPattern('text', '^.$');
  for (const checks of [[plain, unicode, java], [java, unicode, plain]]) {
    const { result, rows } = await run(data, checks);
    assert.deepEqual(result.failures.map(({ check }) => check.description), ['plain']);
    assert.deepEqual(rows.map(({ plain, unicode, java }) => [plain, unicode, java]), [
      [false, true, true],
      [true, true, true],
    ]);
  }
});

test('a row is fine when all constraints of a check are met', async () => {
  const data = getDfCompleteAndInCompleteColumns();
  const both = rule('rule1').isComplete('att1').isComplete('att2');
  const { result, rows } = await run(data, [both]);
  assert.equal(result.status, 'error');
  assert.deepEqual(Object.keys(rows[0]), ['item', 'att1', 'att2', 'rule1']);
  assert.equal(letters(rows.map((row) => row.rule1)), 'TTFTFT');
});

test('uniqueness', async () => {
  await testRows(getDfWithUniqueColumns(), [
    [rule().hasUniqueness(['nonUnique', 'halfUniqueCombinedWithNonUnique'], isOne), 'FFFTTT'],
    [rule().hasUniqueness(['nonUnique', 'onlyUniqueWithOtherNonUnique'], isOne), 'TTTTTT'],
    [rule().hasUniqueness(['unique', 'nonUniqueWithNulls'], isOne), 'TTTTTT'],
    [rule().isUnique('unique'), 'TTTTTT'],
    [rule().isUnique('nonUnique'), 'FFFTTT'],
    [rule().isPrimaryKey('uniqueWithNulls'), 'TTTTTT'],
    [rule().hasUniqueValueRatio(['nonUnique'], (value) => value === 0.75), 'FFFTTT'],
  ]);
});

test('one assertion in several constraints', async () => {
  const where = 'val1 < 5';
  const isShort = (length: number) => length < 2;
  await testRows(getDfCompleteAndInCompleteColumnsAndVarLengthStrings(), [
    [rule().hasMaxLength('att2', isShort, { where }), 'TTNTTT'],
    [rule().hasMaxLength('att2', isShort, { where, ...NULLED }), 'TTNTNN'],
    [rule().hasMaxLength('att2', isShort, { where, nullBehavior: 'fail' }), 'TTFTTT'],
  ]);
});

test('duplicate rows', async () => {
  const data = table('col1 STRING, col2 INT', [
    ['a', 1],
    ['b', 2],
    ['a', 1],
    ['c', 3],
  ]);
  const isTwo = (count: number) => count === 2;
  await testRows(data, [
    [rule().hasDuplicateRowCount(['col1', 'col2'], isTwo), 'FTFT'],
    [rule().hasDuplicateRowCount(data.columns, isTwo), 'FTFT'],
    [rule().hasDuplicateRowCount('col1', isTwo, NULLED).where('col2 < 3'), 'FTFN'],
  ]);
});

test('all kinds of constraints', async () => {
  const fail = { nullBehavior: 'fail' } as const;
  await testRows(getDfCompleteAndInCompleteColumnsAndVarLengthStrings(), [
    [rule().isComplete('att1'), 'TTTTTT'],
    [rule().hasCompleteness('att2', (value) => value > 0.7), 'TTFTFT'],
    [rule().isPrimaryKey('item'), 'TTTTTT'],
    [rule().hasMinLength('item', (value) => value >= 1, fail), 'TTTTTT'],
    [rule().hasMaxLength('item', (value) => value <= 1, fail), 'TFFFFF'],
    [rule().hasPattern('att2', '[a-z]'), 'TTFTFT'],
    [rule().hasMin('val1', (value) => value > 1), 'FTTTTT'],
    [rule().hasMax('val1', (value) => value <= 3), 'TTTFFF'],
    [rule().satisfies('item < 1000', 'rule9', { columns: ['item'] }), 'TTTFFF'],
    [rule().areUnique(['item', 'att1']), 'TTTTTT'],
    [rule().areUnique(['att1', 'att2']), 'FTTFTF'],
  ]);
});

describe('rows that a filter leaves out', () => {
  test('are fine', async () => {
    await testRows(getDfCompleteAndInCompleteColumnsWithIntId(), [
      [rule().hasCompleteness('att2', (value) => value > 0.7).where('att1 = "a"'), 'TTFTTT'],
      [rule().hasUniqueness('att1', (value) => value > 0.5), 'FFFFFF'],
      [rule().isUnique('att1').where('item < 3'), 'TTTTTT'],
      [rule().hasMin('item', (value) => value > 3).where('item > 3'), 'TTTTTT'],
      [rule().hasMax('item', (value) => value < 4).where('item < 4'), 'TTTTTT'],
      [rule().hasPattern('att2', '(^f)').where('item < 4'), 'TFFTTT'],
      [rule().isPrimaryKey('item').where('item < 3'), 'TTTTTT'],
      [
        rule().hasUniqueValueRatio(['att1'], (value) => value >= 0.5).where('item < 4'),
        'FTFTTT',
      ],
    ]);
  });

  test('are not judged', async () => {
    await testRows(getDfCompleteAndInCompleteColumnsWithIntId(), [
      [
        rule().hasCompleteness('att2', (value) => value > 0.7, NULLED).where('att1 = "a"'),
        'TNFTNT',
      ],
      [rule().hasUniqueness('att1', (value) => value > 0.5, NULLED), 'FFFFFF'],
      [rule().isUnique('att1', NULLED).where('item < 3'), 'TTNNNN'],
      [rule().hasMin('item', (value) => value > 3, NULLED).where('item > 3'), 'NNNTTT'],
      [rule().hasMax('item', (value) => value < 4, NULLED).where('item < 4'), 'TTTNNN'],
      [rule().hasPattern('att2', '(^f)', NULLED).where('item < 4'), 'TFFNNN'],
      [rule().isPrimaryKey('item', NULLED).where('item < 4'), 'TTTNNN'],
      [
        rule().hasUniqueValueRatio(['att1'], (value) => value >= 0.5, NULLED).where('item < 4'),
        'FTFNNN',
      ],
    ]);
  });

  test('of conditions', async () => {
    const bounds = {
      lowerBound: 0,
      upperBound: 6,
      includeLowerBound: false,
      includeUpperBound: false,
    };
    const values = ['5', '6', '7'];
    await testRows(getDfWithNumericValues(), [
      [rule().isContainedIn('attNull', bounds), 'TTTTFF'],
      [rule().isContainedIn('attNull', bounds).where('att1 < 4'), 'TTTTTT'],
      [rule().isContainedIn('attNull', bounds, NULLED).where('att1 < 4'), 'TTTNNN'],
      [rule().isContainedIn('att2', values), 'FFFTTT'],
      [rule().isContainedIn('att2', values).where('att1 > 3'), 'TTTTTT'],
      [rule().isContainedIn('att2', values, isOne, NULLED).where('att1 > 3'), 'NNNTTT'],
    ]);
  });
});

test('NULL is only judged by patterns and completeness', async () => {
  await testRows(getDfCompleteAndInCompleteColumnsAndVarLengthStrings(), [
    [rule().hasMin('val2', (value) => value > 2), 'FNTTNT'],
    [rule().hasMax('val2', (value) => value <= 3), 'TNTFNF'],
    [rule().hasPattern('att2', String.raw`\w`), 'TTFTFT'],
    [rule().satisfies('val2 > 3', 'rule4', { columns: ['val2'] }), 'FNFTNT'],
  ]);
});

describe('lengths', () => {
  const data = getDfCompleteAndInCompleteColumnsAndVarLengthStrings();

  test('with a filter', async () => {
    const options = { nullBehavior: 'empty-string', ...NULLED } as const;
    const { result, rows } = await run(data, [
      rule('rule1').hasMinLength('item', (value) => value > 3, options).where('val1 > 3'),
      rule('rule2').hasMaxLength('item', (value) => value <= 3, options).where('val1 < 4'),
    ]);
    assert.equal(result.status, 'success');
    assert.equal(letters(rows.map((row) => row.rule1)), 'NNNTTT');
    assert.equal(letters(rows.map((row) => row.rule2)), 'TTTNNN');
  });

  for (const [nullBehavior, minimum, maximum] of [
    ['fail', ['TTFTFT', 'TTFTNN', 'TTFTTT'], ['TTFTFT', 'TTFTNN', 'TTFTTT']],
    ['empty-string', ['TTFTFT', 'TTFTNN', 'TTFTTT'], ['TTTTTT', 'TTTTNN', 'TTTTTT']],
  ] as const) {
    test(`with NULL as '${nullBehavior}'`, async () => {
      const options = [
        { nullBehavior },
        { nullBehavior, filteredRow: 'null', where: 'val1 < 5' },
        { nullBehavior, filteredRow: 'true', where: 'val1 < 5' },
      ] as const;
      await testRows(
        data,
        options.flatMap((item, i): [Rule, string][] => [
          [rule().hasMinLength('att2', (value) => value >= 1, item), minimum[i]],
          [rule().hasMaxLength('att2', (value) => value <= 1, item), maximum[i]],
        ]),
      );
    });
  }
});

describe('assertions for a single value', () => {
  for (const [filteredRow, filtered] of [
    ['null', 'N'],
    ['true', 'T'],
  ] as const) {
    const expand = (rows: string) => rows.replaceAll('-', filtered);

    test(`extremes with filtered rows as ${filteredRow}`, async () => {
      const equality = (description: string, column: string, expected: number, where: string) => {
        const isExpected = (value: number) => value === expected;
        return rule(description)
          .hasMin(column, isExpected, { filteredRow, where })
          .hasMax(column, isExpected, { filteredRow, where });
      };
      const { result, rows } = await run(getDfWithNumericValues(), [
        equality('rule1', 'att1', 4, 'att1 > 3'),
        equality('rule2', 'att2', 7, 'att2 > 4'),
        equality('rule3', 'att3', 0, 'att3 = 0'),
      ]);
      assert.deepEqual(statusesOf(result), ['error', 'error', 'success']);
      assert.deepEqual(
        ['rule1', 'rule2', 'rule3'].map((name) => letters(rows.map((row) => row[name]))),
        ['---TFF', '---FFT', 'TTT---'].map(expand),
      );
      assert.deepEqual(metricsOf(result), {
        'att1 Minimum (where: att1 > 3)': 4,
        'att1 Maximum (where: att1 > 3)': 6,
        'att2 Minimum (where: att2 > 4)': 5,
        'att2 Maximum (where: att2 > 4)': 7,
        'att3 Minimum (where: att3 = 0)': 0,
        'att3 Maximum (where: att3 = 0)': 0,
      });
    });

    test(`lengths with filtered rows as ${filteredRow}`, async () => {
      const options = { nullBehavior: 'empty-string', filteredRow } as const;
      const lengths = (
        description: string,
        column: string,
        assertion: (value: number) => boolean,
        where: string,
      ) =>
        rule(description)
          .hasMinLength(column, assertion, options)
          .where(where)
          .hasMaxLength(column, assertion, options)
          .where(where);
      const { result, rows } = await run(getDfForWhereClause(), [
        lengths('rule1', 'Company', (value) => value === 8, 'ID > 2'),
        lengths('rule2', 'ZipCode', (value) => value === 4, 'ID in (1, 2, 3)'),
        lengths('rule3', 'City', (value) => value !== 0, 'ID <= 2'),
      ]);
      assert.deepEqual(statusesOf(result), ['success', 'error', 'success']);
      assert.deepEqual(
        ['rule1', 'rule2', 'rule3'].map((name) => letters(rows.map((row) => row[name]))),
        ['--TT', 'FFF-', 'TT--'].map(expand),
      );
      assert.deepEqual(metricsOf(result), {
        'Company MinLength (where: ID > 2)': 8,
        'Company MaxLength (where: ID > 2)': 8,
        'ZipCode MinLength (where: ID in (1, 2, 3))': 0,
        'ZipCode MaxLength (where: ID in (1, 2, 3))': 5,
        'City MinLength (where: ID <= 2)': 11,
        'City MaxLength (where: ID <= 2)': 11,
      });
    });
  }

  for (const [nullBehavior, expected] of [
    ['ignore', 'NNNFTF'],
    ['fail', 'FFFFTF'],
  ] as const) {
    test(`extremes with NULL as '${nullBehavior}'`, async () => {
      const isSix = (value: number) => value === 6;
      const { result, rows } = await run(getDfWithNumericValues(), [
        rule('six')
          .hasMin('attNull', isSix, { nullBehavior })
          .hasMax('attNull', isSix, { nullBehavior }),
      ]);
      assert.equal(result.status, 'error');
      assert.equal(letters(rows.map(({ six }) => six)), expected);
      assert.deepEqual(metricsOf(result), { 'attNull Minimum': 5, 'attNull Maximum': 7 });
    });
  }

  for (const [nullBehavior, expected, minimum, maximum] of [
    ['ignore', 'FFNT', 8, 11],
    ['fail', 'FFFT', -Number.MAX_VALUE, Number.MAX_VALUE],
    ['empty-string', 'FFTT', 0, 11],
  ] as const) {
    test(`lengths with NULL as '${nullBehavior}'`, async () => {
      const isShort = (value: number) => value >= 0 && value <= 8;
      const { result, rows } = await run(getDfForWhereClause(), [
        rule('short')
          .hasMinLength('City', isShort, { nullBehavior })
          .hasMaxLength('City', isShort, { nullBehavior }),
      ]);
      assert.equal(result.status, 'error');
      assert.equal(letters(rows.map(({ short }) => short)), expected);
      assert.deepEqual(metricsOf(result), { 'City MinLength': minimum, 'City MaxLength': maximum });
    });
  }
});

test('constraints that do not fit the type of their column', async () => {
  const data = table('id STRING, id2 INT, color STRING', [
    ['1', 1, 'blue'],
    ['2', 2, 'green'],
    ['3', 3, 'blue'],
    ['4', 4, 'red'],
    ['5', 5, 'purple'],
  ]);
  await testRows(data, [
    [rule().hasMin('id', (value) => value >= 3).isComplete('id'), 'FFFFF'],
    [rule().hasMin('id2', (value) => value >= 3).isComplete('id2'), 'FFTTT'],
    [rule().hasPattern('id2', '[0-3]+'), 'FFFFF'],
    [rule().hasPattern('id', '[0-3]+'), 'TTTFF'],
  ]);
});

test('conditions do not apply their assertion to rows', async () => {
  const colors = ['blue', 'green', 'blue', 'red', 'purple'];
  const data = table('id INT, color STRING', colors.map((color, i) => [i + 1, color]));
  const expectations: [(value: number) => boolean, CheckStatus, where?: string][] = [
    [(value) => value > 0.5, 'error'],
    [(value) => value >= 0.35, 'success'],
    [(value) => value < 0.3, 'error'],
    [(value) => value <= 0.4, 'success'],
    [(value) => value === 0.4, 'success'],
    [(value) => value > 0 && value < 0.5, 'success'],
    [(value) => value >= 0.41 && value <= 1.1, 'error'],
    [(value) => value > 0.7, 'error', 'id <= 3'],
    [(value) => value >= 0.66, 'success', 'id <= 3'],
    [(value) => value < 0.6, 'error', 'id <= 3'],
    [(value) => value <= 0.67, 'success', 'id <= 3'],
    [(value) => value === 0.66, 'error', 'id <= 3'],
    [(value) => value > 0 && value < 0.5, 'error', 'id <= 3'],
    [(value) => value >= 0.41 && value <= 1.1, 'success', 'id <= 3'],
  ];
  const checks = expectations.map(([assertion, , where], i) =>
    rule(`rule${i}`).satisfies("color in ('blue')", `condition ${i}`, assertion, { where }),
  );
  const { result, rows } = await run(data, checks);
  assert.deepEqual(statusesOf(result), expectations.map(([, status]) => status));
  for (const [i, [, , where]] of expectations.entries()) {
    assert.equal(result.metric(checks[i].requiredAnalyzers()[0])?.value, where ? 2 / 3 : 0.4);
    assert.equal(letters(rows.map((row) => row[`rule${i}`])), where ? 'TFTTT' : 'TFTFF');
  }
});

describe('filters without any rows', () => {
  const data = getDfWithNumericValues();
  const cases: [name: string, Rule, CheckStatus, rows?: string][] = [
    [
      'extremes',
      rule()
        .hasMin('att1', (value) => value >= 0)
        .where('att1 > 100')
        .hasMax('att1', (value) => value <= 1000)
        .where('att1 > 100'),
      'success',
      'TTTTTT',
    ],
    [
      'an assertion that would fail',
      rule().hasMin('att1', (value) => value >= 10).where('att1 > 100'),
      'success',
      'TTTTTT',
    ],
    [
      'extremes that do not judge filtered rows',
      rule()
        .hasMin('att1', (value) => value >= 0, NULLED)
        .where('att1 > 100')
        .hasMax('att1', (value) => value <= 1000, NULLED)
        .where('att1 > 100'),
      'success',
      'NNNNNN',
    ],
    ['completeness', rule().isComplete('att1').where('att1 > 100'), 'success', 'TTTTTT'],
    [
      'but an assertion that fails',
      rule().hasMin('att1', (value) => value >= 10).where('att1 > 3'),
      'error',
      'TTTFFF',
    ],
    ['but missing values', rule().isComplete('attNull').where('att1 > 0'), 'error', 'FFFTTT'],
    [
      'but a maximum that fails',
      rule().hasMax('att1', (value) => value <= 3).where('att1 > 3'),
      'error',
      'TTTFFF',
    ],
    [
      'conditions',
      rule().satisfies('att1 > 0', 'att1 positive').where('att1 > 100'),
      'success',
      'TTTTTT',
    ],
    [
      'but a condition that fails',
      rule().satisfies('att1 > 10', 'att1 big').where('att1 > 3'),
      'error',
      'TTTFFF',
    ],
    [
      'completeness that does not judge filtered rows',
      rule().isComplete('att1', NULLED).where('att1 > 100'),
      'success',
      'NNNNNN',
    ],
    [
      'conditions that do not judge filtered rows',
      rule().satisfies('att1 > 0', 'att1 positive', NULLED).where('att1 > 100'),
      'success',
      'NNNNNN',
    ],
  ];
  for (const [name, check, status, expected] of cases) {
    test(name, async () => {
      const { result, rows } = await run(data, [check]);
      assert.equal(result.status, status);
      assert.equal(letters(rows.map((row) => row.rule)), expected);
    });
  }
});
