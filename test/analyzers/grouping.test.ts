import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ApproxCountDistinct } from '../../src/analyzers/approx-count-distinct.ts';
import {
  CountDistinct,
  Distinctness,
  DuplicateRowCount,
  Entropy,
  MutualInformation,
  Uniqueness,
  UniqueValueRatio,
} from '../../src/analyzers/grouping.ts';
import {
  getDfFull,
  getDfMissing,
  getDfWithConditionallyUninformativeColumns,
  getDfWithDistinctValues,
  getDfWithNestedColumn,
  getDfWithStringColumns,
  getDfWithUniqueColumns,
} from '../fixtures.ts';
import { assertFailed, column, parts, rowLevelValues, table, valueOf } from '../helpers.ts';

const ENTROPY = -(0.75 * Math.log(0.75) + 0.25 * Math.log(0.25));

describe('Uniqueness', () => {
  const uniqueness = async (columns: string | string[], data = getDfWithUniqueColumns()) =>
    parts(await new Uniqueness(columns).calculate(data));

  test('of single columns', async () => {
    assert.deepEqual(await uniqueness('att1', getDfMissing()), ['Column', 'Uniqueness', 'att1', 0]);
    assert.deepEqual(await uniqueness('att2', getDfMissing()), ['Column', 'Uniqueness', 'att2', 0]);
    assert.deepEqual(await uniqueness('att1', getDfFull()), ['Column', 'Uniqueness', 'att1', 0.25]);
    assert.deepEqual(await uniqueness('att2', getDfFull()), ['Column', 'Uniqueness', 'att2', 0.25]);
  });

  test('of combinations of columns', async () => {
    assert.deepEqual(await uniqueness('unique'), ['Column', 'Uniqueness', 'unique', 1]);
    assert.equal((await uniqueness('uniqueWithNulls'))[3], 1);
    assert.deepEqual(
      await uniqueness(['unique', 'nonUnique']),
      ['Multicolumn', 'Uniqueness', 'unique,nonUnique', 1],
    );
    assert.equal((await uniqueness(['unique', 'nonUniqueWithNulls']))[3], 1);
    assert.equal((await uniqueness(['nonUnique', 'onlyUniqueWithOtherNonUnique']))[3], 1);
  });

  test('of columns whose names need quotes', async () => {
    const data = getDfWithStringColumns();
    const names = ['Address Line 1', 'Address Line 2', 'Address Line 3'];
    assert.equal((await uniqueness('Address Line 1', data))[3], 1);
    assert.equal((await uniqueness(names, data))[3], 1);
  });

  test('of the filtered rows only', async () => {
    const data = table('value STRING, type STRING', [
      ['1', 'unique'],
      ['2', 'unique'],
      ['3', 'duplicate'],
      ['3', 'duplicate'],
      ['4', 'unique'],
    ]);
    assert.equal(await valueOf(new Uniqueness('value'), data), 0.6);
    assert.equal(await valueOf(new Uniqueness('value', { where: "type = 'unique'" }), data), 1);
  });

  test('fails for columns that do not exist, for nested ones and without any', async () => {
    const single = await new Uniqueness('nonExistingColumn').calculate(getDfWithUniqueColumns());
    assertFailed(single, 'NO_SUCH_COLUMN');
    assert.deepEqual(
      [single.entity, single.name, single.instance],
      ['Column', 'Uniqueness', 'nonExistingColumn'],
    );
    const several = await new Uniqueness(['nonExistingColumn', 'unique'])
      .calculate(getDfWithUniqueColumns());
    assertFailed(several, 'NO_SUCH_COLUMN');
    assert.deepEqual(
      [several.entity, several.name, several.instance],
      ['Multicolumn', 'Uniqueness', 'nonExistingColumn,unique'],
    );
    assertFailed(
      await new Uniqueness('source').calculate(getDfWithNestedColumn()),
      'WRONG_COLUMN_TYPE',
    );
    assertFailed(
      await new Uniqueness([]).calculate(getDfFull()),
      'NO_COLUMNS_SPECIFIED',
      'At least one column needs to be specified!',
    );
  });

  const rows = async (columns: string | string[], options = {}) => {
    const data = getDfWithUniqueColumns();
    const metric = await new Uniqueness(columns, options).calculate(data);
    return rowLevelValues(metric.rowLevelColumn, data);
  };

  test('tells which rows are unique', async () => {
    assert.deepEqual(
      await rows(['onlyUniqueWithOtherNonUnique', 'nonUniqueWithNulls']),
      [true, true, true, false, false, false],
    );
    assert.deepEqual(await rows('uniqueWithNulls'), Array(6).fill(true));
  });

  test('filtered rows are null or true, and only the others are counted', async () => {
    const one = 'onlyUniqueWithOtherNonUnique';
    const two = ['halfUniqueCombinedWithNonUnique', 'nonUnique'];
    const first = { where: 'unique < 4' };
    const last = { where: 'unique > 2' };
    assert.deepEqual(
      await rows(one, { ...first, filteredRow: 'null' }),
      [true, true, true, null, null, null],
    );
    assert.deepEqual(
      await rows(two, { ...last, filteredRow: 'null' }),
      [null, null, true, true, true, true],
    );
    assert.deepEqual(await rows(one, first), Array(6).fill(true));
    assert.deepEqual(await rows(two, last), Array(6).fill(true));
  });
});

describe('UniqueValueRatio', () => {
  test('is the share of distinct values that occur once', async () => {
    const data = getDfWithDistinctValues();
    assert.deepEqual(
      parts(await new UniqueValueRatio('att1').calculate(data)),
      ['Column', 'UniqueValueRatio', 'att1', 1 / 3],
    );
    assert.equal(await valueOf(new UniqueValueRatio(['att1', 'att2']), data), 0.5);
  });
});

describe('DuplicateRowCount', () => {
  const both = ['col1', 'col2'];
  const duplicates = (rows: unknown[][], columns: string[] = both) =>
    valueOf(new DuplicateRowCount(columns), table('col1 STRING, col2 INT', rows));

  test('counts the rows that are there more than once', async () => {
    assert.equal(await duplicates([['a', 1], ['b', 2], ['a', 1], ['c', 3]]), 2);
    assert.equal(await duplicates([['a', 1], ['b', 2], ['a', 1], ['c', 3], ['a', 1]]), 3);
    assert.equal(await duplicates([['a', 1], ['b', 2], ['a', 1], ['b', 2], ['c', 3]]), 4);
    assert.equal(await duplicates([['a', 1], ['a', 1], ['a', 1]]), 3);
  });

  test('is 0 without duplicates', async () => {
    assert.equal(await duplicates([['a', 1], ['b', 2], ['c', 3]]), 0);
    assert.equal(await duplicates([['a', 1]]), 0);
    assert.equal(await duplicates([]), 0);
  });

  test('NULLs are the same, but rows without any value do not count', async () => {
    assert.equal(await duplicates([['a', 1], ['a', null], ['a', null]]), 2);
    assert.equal(await duplicates([[null, null], [null, null], ['a', 1]]), 0);
  });

  test('of some or all columns', async () => {
    assert.equal(await duplicates([['a', 1], ['a', 2], ['b', 3]], ['col1']), 2);
    assert.equal(await duplicates([['a', 1], ['b', 2], ['a', 1], ['c', 3]], []), 2);
    const data = table('col1 STRING', [['a'], ['a']]);
    assert.deepEqual(
      parts(await new DuplicateRowCount().calculate(data)),
      ['Dataset', 'DuplicateRowCount', '*', 2],
    );
  });

  test('of the filtered rows only', async () => {
    const data = table('col1 STRING, col2 INT, status STRING', [
      ['a', 1, 'active'],
      ['a', 1, 'inactive'],
      ['a', 1, 'active'],
      ['b', 2, 'active'],
    ]);
    const count = (where: string, columns = [...both, 'status']) =>
      valueOf(new DuplicateRowCount(columns, { where }), data);
    assert.equal(await count("status = 'active'"), 2);
    assert.equal(await count("status = 'nonexistent'"), 0);
    assert.equal(await count("status = 'inactive'", both), 0);
  });

  test('sums states', async () => {
    const schema = 'col1 STRING, col2 INT';
    const analyzer = new DuplicateRowCount(both);
    const state = (rows: unknown[][]) => analyzer.computeStateFrom(table(schema, rows));
    const first = await state([['a', 1], ['b', 2]]);
    const second = await state([['a', 1], ['c', 3]]);
    const third = await state([['a', 1], ['a', 1], ['b', 2]]);
    assert.ok(first && second && third);
    assert.equal(analyzer.computeMetricFrom(first.sum(second)).get(), 2);
    assert.equal(analyzer.computeMetricFrom(third.sum(second)).get(), 3);
  });

  test('tells which rows have no duplicate', async () => {
    const data = table('col1 STRING, col2 INT', [['a', 1], ['b', 2], ['a', 1], ['c', 3]]);
    for (const columns of [both, []]) {
      const metric = await new DuplicateRowCount(columns).calculate(data);
      assert.deepEqual(
        await rowLevelValues(metric.rowLevelColumn, data),
        [false, true, false, true],
      );
    }
  });
});

describe('Distinctness', () => {
  test('is the number of values divided by the number of rows that have one', async () => {
    const data = getDfWithDistinctValues();
    assert.deepEqual(
      parts(await new Distinctness('att1').calculate(data)),
      ['Column', 'Distinctness', 'att1', 3 / 5],
    );
    assert.equal(await valueOf(new Distinctness(['att1', 'att2']), data), 4 / 6);
  });
});

describe('CountDistinct', () => {
  test('counts the values, but not NULL', async () => {
    const data = getDfWithUniqueColumns();
    assert.equal(await valueOf(new CountDistinct('uniqueWithNulls'), data), 5);
    assert.equal(await valueOf(new CountDistinct('att1'), getDfWithDistinctValues()), 3);
  });
});

describe('ApproxCountDistinct', () => {
  test('counts few values exactly', async () => {
    const data = getDfWithUniqueColumns();
    assert.deepEqual(
      parts(await new ApproxCountDistinct('uniqueWithNulls').calculate(data)),
      ['Column', 'ApproxCountDistinct', 'uniqueWithNulls', 5],
    );
    const analyzer = new ApproxCountDistinct('uniqueWithNulls', { where: 'unique < 4' });
    assert.equal(await valueOf(analyzer, data), 2);
  });

  test('is not far off for many values', async () => {
    const data = column('id BIGINT', Array.from({ length: 50_000 }, (_, i) => i % 20_000));
    const count = await valueOf(new ApproxCountDistinct('id'), data);
    assert.ok(Math.abs(count / 20_000 - 1) < 0.1, `${count} is too far off`);
  });
});

describe('Entropy', () => {
  test('of two values', async () => {
    const data = getDfFull();
    assert.deepEqual(
      parts(await new Entropy('att1').calculate(data)),
      ['Column', 'Entropy', 'att1', ENTROPY],
    );
    assert.equal(await valueOf(new Entropy('att2'), data), ENTROPY);
  });
});

describe('MutualInformation', () => {
  test('of columns that determine each other is their entropy', async () => {
    const metric = await new MutualInformation(['att1', 'att2']).calculate(getDfFull());
    assert.deepEqual(parts(metric), ['Multicolumn', 'MutualInformation', 'att1,att2', ENTROPY]);
  });

  test('is 0 when one column is constant', async () => {
    const data = getDfWithConditionallyUninformativeColumns();
    assert.equal(await valueOf(new MutualInformation(['att1', 'att2']), data), 0);
  });

  test('of a column with itself is its entropy', async () => {
    const data = getDfFull();
    const information = await valueOf(new MutualInformation(['att1', 'att1']), data);
    assert.equal(information, await valueOf(new Entropy('att1'), data));
  });

  test('takes exactly two columns', async () => {
    assertFailed(
      await new MutualInformation(['att1']).calculate(getDfFull()),
      'NUMBER_OF_SPECIFIED_COLUMNS',
      '2 columns have to be specified! Currently, columns contains only 1 column(s): att1!',
    );
  });
});

describe('FrequenciesAndNumRows', () => {
  test('sums how often each value occurs', async () => {
    const analyzer = new CountDistinct('att1');
    const first = await analyzer.computeStateFrom(column('att1 STRING', ['A', 'A', 'B']));
    const second = await analyzer.computeStateFrom(column('att1 STRING', ['A', 'C', 'C']));
    assert.ok(first && second);
    const both = first.sum(second);
    const values = both.key('att1').values as string[];
    const counts = Object.fromEntries([0, 1, 2].map((i) => [values[i], both.counts[i]]));
    assert.deepEqual(counts, { A: 3, B: 1, C: 2 });
    assert.deepEqual([both.size, both.numRows], [3, 6]);
  });
});
