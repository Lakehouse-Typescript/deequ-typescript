import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Patterns } from '../../src/analyzers/patterns.ts';
import { isOne } from '../../src/checks/check.ts';
import {
  getDfCompleteAndInCompleteColumns,
  getDfCompleteAndInCompleteColumnsWithPeriod,
  getDfForWhereClause,
  getDfMissing,
  getDfWithDistinctValues,
  getDfWithDistinctValuesQuotes,
  getDfWithNumericValues,
  getDfWithUniqueColumns,
} from '../fixtures.ts';
import { column, table } from '../helpers.ts';
import { check, equals, messagesOf, statusesOf, unmet, warning } from './helpers.ts';

describe('completeness', () => {
  test('of one column', async () => {
    const mostly = (value: number) => value > 0.8;
    const checks = [
      check().isComplete('att1').hasCompleteness('att1', equals(1)),
      check().hasCompleteness('att2', mostly),
      warning().hasCompleteness('att2', mostly),
      check()
        .isComplete('att2')
        .where('att2 is NOT NULL')
        .hasCompleteness('att2', equals(1))
        .where('att2 is NOT NULL'),
    ];
    const data = getDfCompleteAndInCompleteColumns();
    assert.deepEqual(await statusesOf(data, ...checks), ['success', 'error', 'warning', 'success']);
    assert.deepEqual(await messagesOf(data, checks[1]), [unmet('0.6666666666666666')]);
    assert.deepEqual(
      checks.map((item) => item.getRowLevelConstraintColumnNames()),
      [
        ['Completeness-att1', 'Completeness-att1'],
        ['Completeness-att2'],
        ['Completeness-att2'],
        ['Completeness-att2', 'Completeness-att2'],
      ],
    );
  });

  test('of some rows', async () => {
    const zipCode = check()
      .hasCompleteness('ZipCode', (value) => value > 0.6)
      .where('City is NOT NULL');
    assert.deepEqual(await messagesOf(getDfForWhereClause(), zipCode), ['']);
    assert.deepEqual(zipCode.getRowLevelConstraintColumnNames(), ['Completeness-ZipCode']);
  });

  test('of several columns together', async () => {
    const mostly = (value: number) => value > 0.8;
    for (const [data, item, att1, att2] of [
      [getDfCompleteAndInCompleteColumns(), 'item', 'att1', 'att2'],
      [getDfCompleteAndInCompleteColumnsWithPeriod(), '`item.one`', '`att.1`', '`att.2`'],
    ] as const) {
      const checks = [
        check().areComplete([item, att1]).haveCompleteness([item, att1], equals(1)),
        check().haveCompleteness([item, att1, att2], mostly),
        warning().haveCompleteness([item, att1, att2], mostly),
      ];
      assert.deepEqual(await statusesOf(data, ...checks), ['success', 'error', 'warning']);
      assert.deepEqual(await messagesOf(data, checks[1]), [unmet('0.6666666666666666')]);
    }
  });

  test('of any of several columns', async () => {
    const mostly = (value: number) => value > 0.917;
    const checks = [
      check().areAnyComplete(['item', 'att1']).haveAnyCompleteness(['item', 'att1'], equals(1)),
      check().haveAnyCompleteness(['att1', 'att2'], mostly),
      warning().haveAnyCompleteness(['att1', 'att2'], mostly),
    ];
    const data = getDfMissing();
    assert.deepEqual(await statusesOf(data, ...checks), ['success', 'error', 'warning']);
    assert.deepEqual(await messagesOf(data, checks[1]), [unmet('0.9166666666666666')]);
  });
});

describe('uniqueness', () => {
  const data = getDfWithUniqueColumns();

  test('of columns', async () => {
    const tested = check()
      .isUnique('unique')
      .isUnique('uniqueWithNulls')
      .isUnique('halfUniqueCombinedWithNonUnique')
      .where('nonUnique > 0')
      .isUnique('nonUnique')
      .isUnique('nonUniqueWithNulls')
      .areUnique(['nonUnique', 'onlyUniqueWithOtherNonUnique'])
      .areUnique(['nonUnique', 'halfUniqueCombinedWithNonUnique']);
    const expected = ['', '', '', unmet('0.5'), unmet('0.0'), '', unmet('0.5')];
    assert.deepEqual(await messagesOf(data, tested), expected);
    assert.deepEqual(await statusesOf(data, tested), ['error']);
  });

  test('of primary keys', async () => {
    const tested = check('primary-key-check')
      .isPrimaryKey('unique')
      .isPrimaryKey(['halfUniqueCombinedWithNonUnique', 'onlyUniqueWithOtherNonUnique'])
      .isPrimaryKey('halfUniqueCombinedWithNonUnique')
      .where('nonUnique > 0')
      .isPrimaryKey(['nonUnique', 'halfUniqueCombinedWithNonUnique'], { hint: 'hint' })
      .where('nonUnique > 0')
      .isPrimaryKey('nonUnique')
      .isPrimaryKey(['nonUnique', 'nonUniqueWithNulls']);
    const expected = ['', '', '', '', unmet('0.5'), unmet('0.5')];
    assert.deepEqual(await messagesOf(data, tested), expected);
    assert.deepEqual(await statusesOf(data, tested), ['error']);
  });

  test('of distinct values', async () => {
    const tested = check('distinctness-check')
      .hasDistinctness(['att1'], equals(3 / 5))
      .hasDistinctness(['att1'], equals(2 / 3))
      .where('att2 is not null')
      .hasDistinctness(['att1', 'att2'], equals(4 / 6))
      .hasDistinctness('att2', isOne)
      .hasNumberOfDistinctValues('att1', equals(4));
    const values = getDfWithDistinctValues();
    assert.deepEqual(await messagesOf(values, tested), ['', '', '', unmet('0.5'), '']);
    assert.deepEqual(await statusesOf(values, tested), ['error']);
  });

  test('with an assertion', async () => {
    const half = 'halfUniqueCombinedWithNonUnique';
    const tested = check()
      .hasUniqueness('nonUnique', equals(0.5))
      .hasUniqueness('nonUnique', (fraction) => fraction < 0.6)
      .hasUniqueness([half, 'nonUnique'], equals(0.5))
      .hasUniqueness(['onlyUniqueWithOtherNonUnique', 'nonUnique'], isOne)
      .hasUniqueness('unique', isOne)
      .hasUniqueness('uniqueWithNulls', isOne)
      .hasUniqueness(['nonUnique', half], isOne)
      .where('nonUnique > 0')
      .hasUniqueness(['nonUnique', half], isOne, { hint: 'hint' })
      .where('nonUnique > 0')
      .hasUniqueness(half, isOne)
      .where('nonUnique > 0')
      .hasUniqueness(half, isOne, { hint: 'hint', where: 'nonUnique > 0' });
    assert.deepEqual(await messagesOf(data, tested), Array(10).fill(''));
  });

  test('of whole rows', async () => {
    const rows = table('col1 STRING, col2 INT', [['a', 1], ['b', 2], ['a', 1], ['c', 3]]);
    const tested = check()
      .hasDuplicateRowCount(['col1', 'col2'], equals(2))
      .hasDuplicateRowCount([], equals(2));
    assert.deepEqual(await messagesOf(rows, tested), ['', '']);
  });

  test('of values that occur only once', async () => {
    const columns = ['nonUnique', 'halfUniqueCombinedWithNonUnique'];
    const tested = check()
      .hasUniqueValueRatio(columns, equals(0.75))
      .hasUniqueValueRatio(columns, isOne)
      .where('nonUnique > 0')
      .hasUniqueValueRatio('nonUnique', isOne, { hint: 'hint' })
      .where('nonUnique > 0');
    assert.deepEqual(await messagesOf(data, tested), ['', '', '']);
  });
});

test('size', async () => {
  const data = getDfCompleteAndInCompleteColumns();
  const statuses = await statusesOf(
    data,
    check().hasSize(equals(6)),
    warning().hasSize(equals(6)),
    check().hasSize((size) => size !== 6),
    warning().hasSize((size) => size !== 6),
    warning().hasSize((size) => size > 0 && size < 7),
  );
  assert.deepEqual(statuses, ['success', 'success', 'error', 'warning', 'success']);
  assert.deepEqual(await messagesOf(data, check().hasSize(equals(5))), [unmet('6')]);
});

describe('conditions', () => {
  const data = getDfWithNumericValues();

  test('for all rows', async () => {
    const tested = check()
      .satisfies('att1 > 0', 'rule1', { columns: ['att1'] })
      .satisfies('att1 > 3', 'rule2', { columns: ['att1'] })
      .satisfies('att1 > 3', 'rule3', equals(0.5), { columns: ['att1'] });
    assert.deepEqual(await messagesOf(data, tested), ['', unmet('0.5'), '']);
  });

  test('for some rows', async () => {
    const tested = check()
      .satisfies('att1 < att2', 'rule1', { columns: ['att1'] })
      .where('att1 > 3')
      .satisfies('att2 > 0', 'rule2', { columns: ['att1'] })
      .where('att1 > 0')
      .satisfies('att2 > 0', 'rule3', equals(0.5), { columns: ['att1'] })
      .where('att1 > 0');
    assert.deepEqual(await messagesOf(data, tested), ['', unmet('0.5'), '']);
  });

  for (const [method, left, right] of [
    ['isLessThan', 'att1', 'att2'],
    ['isLessThanOrEqualTo', 'att1', 'att3'],
    ['isGreaterThan', 'att2', 'att1'],
    ['isGreaterThanOrEqualTo', 'att3', 'att1'],
  ] as const) {
    test(method, async () => {
      const tested = check()
        [method](left, right)
        .where('item > 3')
        [method](left, right)
        [method](left, right, equals(0.5))
        [method](left, right, equals(0.4));
      assert.deepEqual(await messagesOf(data, tested), ['', unmet('0.5'), '', unmet('0.5')]);
    });
  }

  test('isNonNegative and isPositive', async () => {
    const tested = check().isNonNegative('item').isPositive('item');
    assert.deepEqual(await messagesOf(data, tested), ['', '']);
  });

  test('isNonNegative and isPositive for all types of numbers', async () => {
    for (const type of ['BYTE', 'SHORT', 'INT', 'LONG', 'FLOAT', 'DOUBLE']) {
      const tested = check().isNonNegative('some').isPositive('some');
      assert.deepEqual(await messagesOf(column(`some ${type}`, [1, null]), tested), ['', '']);
    }
  });

  test('isNonNegative for large negative numbers', async () => {
    const large = column('val LONG', [-99999999999n, 1n, 2n]);
    const tested = check().isNonNegative('val');
    assert.deepEqual(await messagesOf(large, tested), [unmet('0.6666666666666666')]);
  });

  test('columns with spaces in their names', async () => {
    const signed = table('`my column` LONG, other STRING', [
      [1, 'a'],
      [2, 'b'],
      [3, 'c'],
      [-1, 'd'],
    ]);
    assert.deepEqual(await messagesOf(signed, check().isNonNegative('my column')), [unmet('0.75')]);
    const zero = table('`my column` LONG, other STRING', [[1, 'a'], [2, 'b'], [0, 'c']]);
    const positive = check().isPositive('my column');
    assert.deepEqual(await messagesOf(zero, positive), [unmet('0.6666666666666666')]);
    const pairs = table('`col a` INT, `col b` INT', [[1, 2], [3, 4], [5, 0]]);
    const less = check().isLessThan('col a', 'col b');
    assert.deepEqual(await messagesOf(pairs, less), [unmet('0.6666666666666666')]);
  });
});

describe('isContainedIn', () => {
  test('with a list of values', async () => {
    const tested = check()
      .isContainedIn('att1', ['a', 'b', 'c'])
      .isContainedIn('att1', ['a', 'b'])
      .isContainedIn('att1', ['a'], equals(0.5));
    const messages = await messagesOf(getDfWithDistinctValues(), tested);
    assert.deepEqual(messages, ['', unmet('0.8333333333333334'), '']);
  });

  test('with bounds', async () => {
    const [included, excluded] = [true, false];
    const cases = [
      [0, 7, included, included, ''],
      [1, 7, included, included, unmet('0.5')],
      [0, 6, included, included, unmet('0.8333333333333334')],
      [0, 7, excluded, excluded, unmet('0.3333333333333333')],
      [-1, 8, excluded, excluded, ''],
      [0, 7, included, excluded, unmet('0.8333333333333334')],
      [0, 8, included, excluded, ''],
      [0, 7, excluded, included, unmet('0.5')],
      [-1, 7, excluded, included, ''],
    ] as const;
    for (const [lowerBound, upperBound, includeLowerBound, includeUpperBound, message] of cases) {
      const bounds = { lowerBound, upperBound, includeLowerBound, includeUpperBound };
      const tested = check().isContainedIn('att2', bounds);
      assert.deepEqual(await messagesOf(getDfWithNumericValues(), tested), [message]);
    }
    const inclusive = check().isContainedIn('att2', { lowerBound: 0, upperBound: 7 });
    assert.deepEqual(await messagesOf(getDfWithNumericValues(), inclusive), ['']);
  });

  test('with quotes in the values', async () => {
    const tested = check().isContainedIn('att2', ["can't", 'help', 'but', "wouldn't"]);
    assert.deepEqual(await messagesOf(getDfWithDistinctValuesQuotes(), tested), ['']);
  });

  test('with special characters in the name of the column', async () => {
    const name = '[this column]:has a handful of problematic chars';
    const values = [
      ['NULL', 'NULL', '-10.0', '-10.0', '-10.0', '10.0', '0.0', '1.5245', '1.5245', '1.5245'],
      ['-4.42', '-4.42', '6.78', '6.78', '6.78', '6.78', '6.78', '6.78'],
    ].flat();
    const allowed = ['NULL', '-10.0', '10.0', '0.0', '1.5245', '-4.42', '6.78'];
    const listed = check(name).isContainedIn(name, allowed, (value) => value >= 1);
    assert.deepEqual(await messagesOf(column(`\`${name}\` STRING`, values), listed), ['']);
    const numbers = values.map((value) => (value === 'NULL' ? null : Number(value)));
    const bounded = check(name).isContainedIn(name, { lowerBound: -10, upperBound: 10 });
    assert.deepEqual(await messagesOf(column(`\`${name}\` DOUBLE`, numbers), bounded), ['']);
  });
});

describe('patterns', () => {
  const url = 'https://www.example.com/foo/?bar=baz&inga=42&quux';
  const notUrl = 'http:// shouldfail.com';
  const half = unmet('0.5');

  test('hasPattern', async () => {
    for (const [pattern, values, message] of [
      [Patterns.EMAIL, ['someone@somewhere.org', 'someone@else.com'], ''],
      [Patterns.EMAIL, ['someone@somewhere.org', 'someone@else'], half],
      [Patterns.URL, [url, 'https://foo.bar/baz'], ''],
      [Patterns.URL, [url, notUrl], half],
    ] as const) {
      const tested = check().hasPattern('some', pattern);
      assert.deepEqual(await messagesOf(column('some STRING', values), tested), [message]);
    }
  });

  test('with a filter', async () => {
    const some = (valid: string, invalid: string) =>
      table('value STRING, type STRING', [[valid, 'valid'], [invalid, 'invalid']]);
    const cases = [
      ['containsCreditCardNumber', some('4111 1111 1111 1111', '9999888877776666')],
      ['containsEmail', some('someone@somewhere.org', 'someone@else')],
      ['containsSocialSecurityNumber', some('111-05-1130', 'something else')],
      ['containsURL', some(url, notUrl)],
    ] as const;
    for (const [method, data] of cases) {
      const tested = check()
        [method]('value', equals(0.5))
        [method]('value', isOne)
        .where("type = 'valid'")
        [method]('value');
      assert.deepEqual(await messagesOf(data, tested), ['', '', half]);
    }
    const named = check()
      .hasPattern('value', Patterns.EMAIL, equals(0.5))
      .hasPattern('value', Patterns.EMAIL, isOne)
      .where("type = 'valid'");
    assert.deepEqual(await messagesOf(cases[1][1], named), ['', '']);
  });

  test('in the middle of a text', async () => {
    for (const [method, text] of [
      ['containsCreditCardNumber', 'My credit card number is: 4111-1111-1111-1111.'],
      ['containsEmail', 'Please contact me at someone@somewhere.org, thank you.'],
      ['containsURL', `Hey, please have a look at ${url}!`],
      ['containsSocialSecurityNumber', 'My SSN is 111-05-1130, thanks.'],
    ] as const) {
      const tested = check()[method]('some', isOne);
      assert.deepEqual(await messagesOf(column('some STRING', [text]), tested), ['']);
    }
  });
});

describe('data types', () => {
  test('for some rows', async () => {
    const data = table('value STRING, type STRING', [['2', 'integral'], ['1.0', 'fractional']]);
    const tested = check()
      .hasDataType('value', 'integral', equals(0.5))
      .hasDataType('value', 'integral', isOne)
      .where("type = 'integral'")
      .hasDataType('value', 'integral');
    assert.deepEqual(await messagesOf(data, tested), ['', '', unmet('0.5')]);
  });

  test('for numbers in scientific notation', async () => {
    const values = ['1.0', '1.0000', '1.0001', '1.0E-3', '1.0e-3', '1E-3'];
    const tested = check().hasDataType('val', 'fractional', isOne).isNonNegative('val');
    assert.deepEqual(await messagesOf(column('val STRING', values), tested), ['', '']);
  });
});
