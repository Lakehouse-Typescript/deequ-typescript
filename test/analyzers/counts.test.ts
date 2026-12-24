import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  Completeness,
  type ComplianceOptions,
  Compliance,
  PatternMatch,
  Size,
} from '../../src/analyzers/counts.ts';
import type { RowLevelOptions } from '../../src/analyzers/options.ts';
import { Patterns } from '../../src/analyzers/patterns.ts';
import { NumMatchesAndCount } from '../../src/analyzers/state.ts';
import {
  getDfCompleteAndInCompleteColumns,
  getDfFull,
  getDfMissing,
  getDfWithNestedColumn,
  getDfWithNumericValues,
  getDfWithStringColumns,
} from '../fixtures.ts';
import { assertFailed, column, parts, rowLevelValues, table, valueOf } from '../helpers.ts';

const asNull: RowLevelOptions = { filteredRow: 'null' };
const asTrue: RowLevelOptions = { filteredRow: 'true' };

describe('Size', () => {
  test('counts all rows', async () => {
    assert.deepEqual(
      parts(await new Size().calculate(getDfMissing())),
      ['Dataset', 'Size', '*', 12],
    );
    assert.equal(await valueOf(new Size(), getDfFull()), 4);
  });

  test('counts the rows for which a condition is true', async () => {
    assert.equal(await valueOf(new Size({ where: "att2 == 'd'" }), getDfFull()), 1);
    assert.equal(await valueOf(new Size({ where: 'item > 9' }), getDfFull()), 0);
  });
});

describe('Completeness', () => {
  test('is the share of rows with a value', async () => {
    const data = getDfMissing();
    assert.deepEqual(
      parts(await new Completeness('att1').calculate(data)),
      ['Column', 'Completeness', 'att1', 0.5],
    );
    assert.equal(await valueOf(new Completeness('att2'), data), 0.75);
    const where = 'att1 is NOT NULL';
    assert.equal(await valueOf(new Completeness('att2', { where }), data), 4 / 6);
  });

  test('checks that the column exists and is not nested', async () => {
    assert.equal(new Completeness('someMissingColumn').preconditions().length, 2);
    const metric = await new Completeness('someMissingColumn').calculate(getDfMissing());
    assert.deepEqual(
      [metric.entity, metric.name, metric.instance],
      ['Column', 'Completeness', 'someMissingColumn'],
    );
    assertFailed(
      metric,
      'NO_SUCH_COLUMN',
      'Input data does not include column someMissingColumn!',
    );
    assertFailed(
      await new Completeness('source').calculate(getDfWithNestedColumn()),
      'WRONG_COLUMN_TYPE',
      /^Unsupported nested column type of column source: MapType\(/,
    );
  });

  test('looks at the filtered rows only', async () => {
    const analyzer = new Completeness('att1', { where: "item IN ('1', '2')" });
    assert.equal(await valueOf(analyzer, getDfMissing()), 1);
  });

  test('tells which rows have a value', async () => {
    const data = getDfWithStringColumns();
    const analyzer = new Completeness('Address Line 3');
    assert.deepEqual(
      await rowLevelValues(analyzer.rowLevelColumn(), data),
      [true, true, true, true, false, true, true, false],
    );
  });

  test('filtered rows are null or true', async () => {
    const data = getDfCompleteAndInCompleteColumns();
    const rows = async (options: RowLevelOptions) => {
      const analyzer = new Completeness('att2', { where: 'att1 = "a"', ...options });
      return rowLevelValues(analyzer.rowLevelColumn(), data);
    };
    assert.deepEqual(await rows(asNull), [true, null, false, true, null, true]);
    assert.deepEqual(await rows({}), [true, true, false, true, true, true]);
  });

  test('fails when the filter leaves no row, but keeps the row-level column', async () => {
    const data = getDfWithNumericValues();
    const analyzer = new Completeness('att1', { where: 'att1 > 100', ...asNull });
    const state = await analyzer.computeStateFrom(data);
    assert.deepEqual(state, new NumMatchesAndCount(0, 0));
    const metric = analyzer.computeMetricFrom(state);
    assertFailed(metric, 'EMPTY_STATE');
    assert.deepEqual(await rowLevelValues(analyzer.rowLevelColumn(), data), Array(6).fill(null));
  });
});

describe('Compliance', () => {
  test('is the share of rows for which the predicate is true', async () => {
    const data = getDfWithNumericValues();
    const share = (instance: string, predicate: string) =>
      new Compliance(instance, predicate, { columns: ['att1'] }).calculate(data);
    const first = await share('rule1', 'att1 > 3');
    assert.deepEqual(parts(first), ['Column', 'Compliance', 'rule1', 3 / 6]);
    assert.deepEqual(
      parts(await share('rule2', 'att1 > 2')),
      ['Column', 'Compliance', 'rule2', 4 / 6],
    );
  });

  test('looks at the filtered rows only', async () => {
    const analyzer = new Compliance('rule1', 'att2 = 0', {
      where: 'att1 < 4',
      columns: ['att1'],
    });
    const metric = await analyzer.calculate(getDfWithNumericValues());
    assert.deepEqual(parts(metric), ['Column', 'Compliance', 'rule1', 1]);
  });

  test('fails for columns that do not exist', async () => {
    const data = getDfWithNumericValues();
    const columns = ['attNoSuchColumn'];
    assertFailed(
      await new Compliance('rule1', 'attNoSuchColumn > 3', { columns }).calculate(data),
      'NO_SUCH_COLUMN',
    );
    assertFailed(
      await new Compliance('rule1', 'attNoSuchColumn > 3').calculate(data),
      'INVALID_SQL',
    );
  });

  test('fails when the filter leaves no row, but keeps the row-level column', async () => {
    const data = getDfWithNumericValues();
    const where = 'att1 > 100';
    const analyzer = new Compliance('att1 positive', 'att1 > 0', { where, ...asNull });
    const state = await analyzer.computeStateFrom(data);
    assert.equal(state, undefined);
    const metric = analyzer.computeMetricFrom(state);
    assertFailed(metric, 'EMPTY_STATE');
    assert.deepEqual(await rowLevelValues(analyzer.rowLevelColumn(), data), Array(6).fill(null));
  });

  const rows = async (
    predicate: string,
    options: ComplianceOptions = {},
    data = getDfWithNumericValues(),
  ) => {
    const analyzer = new Compliance('rule1', predicate, options);
    return rowLevelValues(analyzer.rowLevelColumn(), data);
  };

  test('tells which rows satisfy the predicate', async () => {
    assert.deepEqual(await rows('att1 > 3'), [false, false, false, true, true, true]);
    assert.deepEqual(await rows('attNull > 3'), [null, null, null, true, true, true]);
  });

  test('filtered rows are null or true', async () => {
    const where = 'att2 != 0';
    assert.deepEqual(
      await rows('att1 > 4', { where, ...asNull }),
      [null, null, null, false, true, true],
    );
    assert.deepEqual(
      await rows('att1 > 4', { where, ...asTrue }),
      [true, true, true, false, true, true],
    );
  });

  test('rows for which the filter is NULL count as filtered', async () => {
    const data = table('item STRING, champion STRING, runnerUp STRING', [
      ['1', 'USA', 'AUS'],
      ['2', 'GER', 'AUS'],
      ['3', 'USA', null],
      ['4', 'GER', null],
      ['5', 'USA', 'USA'],
    ]);
    const options = { where: "runnerUp = 'AUS'", ...asTrue };
    assert.deepEqual(
      await rows("champion IN ('USA', 'AUS')", options, data),
      [true, false, true, true, true],
    );
  });

  test('rows of a range', async () => {
    const predicate = '`att1` IS NULL OR (`att1` >= 2 AND `att1` <= 5)';
    const where = 'att1 < 4';
    const all = [false, true, true, true, true, false];
    assert.deepEqual(await rows(predicate), all);
    assert.deepEqual(await rows('att1 between 2 and 5'), all);
    assert.deepEqual(
      await rows('att1 between 2 and 5', { where, ...asNull }),
      [false, true, true, null, null, null],
    );
    assert.deepEqual(
      await rows(predicate, { where, ...asTrue }),
      [false, true, true, true, true, true],
    );
  });

  test('rows of a list of values', async () => {
    const predicate = "`att1` IS NULL OR `att1` IN ('3','4','5')";
    const where = 'att1 < 5';
    assert.deepEqual(await rows(predicate), [false, false, true, true, true, false]);
    assert.deepEqual(
      await rows(predicate, { where, ...asNull }),
      [false, false, true, true, null, null],
    );
    assert.deepEqual(
      await rows(predicate, { where, ...asTrue }),
      [false, false, true, true, true, true],
    );
  });
});

describe('PatternMatch', () => {
  const matching = (values: (string | null)[], pattern: string | RegExp) =>
    valueOf(new PatternMatch('some', pattern), column('some STRING', values));

  test('analyzers with the same pattern are the same', () => {
    const key = (pattern: string | RegExp) => new PatternMatch('col1', pattern).key;
    assert.equal(key('[a-z]'), key('[a-z]'));
    assert.equal(key(/[a-z]/g), key(/[a-z]/));
    assert.notEqual(key(/[a-z]/), key('[a-z]'));
    assert.notEqual(key(/[a-z]/iu), key(/[a-z]/i));
    assert.notEqual(key(/[a-z]/i), key('[a-z]'));
  });

  test('refuses columns that are not strings', async () => {
    assertFailed(
      await new PatternMatch('some', '\\d\\.\\d').calculate(
        column('some DOUBLE', [1.1, null, 3.2, 4.4]),
      ),
      'WRONG_COLUMN_TYPE',
      'Expected type of column some to be StringType, but found DoubleType instead!',
    );
  });

  test('finds digits', async () => {
    assert.equal(await matching(['1', 'a'], '\\d'), 0.5);
    assert.equal(await matching(['1', 'a'], /\d/), 0.5);
  });

  test('an empty match is none, and NULL does not match', async () => {
    assert.equal(await matching(['b', 'aab', null, 'ba'], 'a*'), 0.25);
    assert.equal(await matching(['b', 'aab', null, 'ba'], 'a'), 0.5);
  });

  test('finds matches of patterns that JavaScript does not have', async () => {
    assert.equal(await matching(['aa', 'aba', 'b', ''], '^(?:(a)|b)+\\1$'), 0.5);
    assert.equal(await matching(['aab', 'b', 'ab', null], '(a?)*'), 0.5);
  });

  test('reads strings as Java patterns and keeps the flags of regular expressions', async () => {
    assert.equal(await matching(['x1', '1', 'Y', 'é'], '^\\p{Alpha}'), 0.5);
    assert.equal(await matching(['x1', '1', 'Y', 'é'], '(?i)^[XY]++$'), 0.25);
    assert.equal(await matching(['x1', '1', 'Y', 'é'], /[xy]/i), 0.5);
    const sticky = /a/gy;
    assert.equal(await matching(['ba', 'a', 'a'], sticky), 1);
    assert.equal(sticky.lastIndex, 0);
  });

  test('email addresses', async () => {
    const addresses = ['someone@somewhere.org', 'someone@else'];
    assert.equal(await matching(addresses, Patterns.EMAIL), 0.5);
  });

  test('credit card numbers', async () => {
    const numbers = [
      '378282246310005',
      '6011111111111117',
      '6011 1111 1111 1117',
      '6011-1111-1111-1117',
      '5555555555554444',
      '5555 5555 5555 4444',
      '5555-5555-5555-4444',
      '4111111111111111',
      '4111 1111 1111 1111',
      '4111-1111-1111-1111',
      '0000111122223333',
      '000011112222333',
      '00001111222233',
    ];
    assert.equal(await matching(numbers, Patterns.CREDITCARD), 10 / 13);
  });

  test('web addresses', async () => {
    const addresses = [
      'http://foo.com/blah_blah',
      'http://foo.com/blah_blah_(wikipedia)',
      'http://foo.bar/?q=Test%20URL-encoded%20stuff',
      'http://➡.ws/䨹',
      'http://⌘.ws/',
      'http://☺.damowmow.com/',
      'http://例子.测试',
      'https://foo_bar.example.com/',
      'http://userid@example.com:8080',
      'http://foo.com/blah_(wikipedia)#cite-1',
      'http://../',
      'h://test',
      'http://.www.foo.bar/',
    ];
    assert.equal(await matching(addresses, Patterns.URL), 10 / 13);
  });

  test('US social security numbers', async () => {
    const numbers = [
      '111-05-1130',
      '111051130',
      '111-05-000',
      '111-00-000',
      '000-05-1130',
      '666-05-1130',
      '900-05-1130',
      '999-05-1130',
    ];
    assert.equal(await matching(numbers, Patterns.SOCIAL_SECURITY_NUMBER_US), 2 / 8);
  });

  const rows = async (name: string, pattern: string, options: RowLevelOptions = {}) => {
    const data = getDfWithStringColumns();
    const where = options.filteredRow === undefined ? undefined : 'id < 5';
    const analyzer = new PatternMatch(name, pattern, { where, ...options });
    return rowLevelValues(analyzer.rowLevelColumn(), data);
  };

  test('tells which rows match', async () => {
    assert.deepEqual(await rows('Address Line 1', '\\d'), Array(8).fill(true));
    assert.deepEqual(
      await rows('Address Line 1', '(^[0-4])'),
      [false, false, true, true, false, false, true, true],
    );
    assert.deepEqual(
      await rows('Address Line 1', '(^[0-4])', asTrue),
      [false, false, true, true, false, true, true, true],
    );
  });

  test('rows with NULL do not match', async () => {
    assert.deepEqual(
      await rows('Address Line 2', '\\w'),
      [true, true, true, true, false, true, true, false],
    );
    assert.deepEqual(
      await rows('Address Line 2', '\\w', asTrue),
      [true, true, true, true, false, true, true, true],
    );
    assert.deepEqual(
      await rows('Address Line 2', '\\w', asNull),
      [true, true, true, true, false, null, null, null],
    );
  });
});
