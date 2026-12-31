import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Size } from '../../src/analyzers/counts.ts';
import { DataType } from '../../src/analyzers/data-type.ts';
import { HistogramBinned } from '../../src/analyzers/histogram-binned.ts';
import { Histogram } from '../../src/analyzers/histogram.ts';
import { Check } from '../../src/checks/check.ts';
import { VerificationSuite } from '../../src/verification/suite.ts';
import { assertFailed, table, valueOf } from '../helpers.ts';

const data = table('id INT, text STRING, price DOUBLE', [
  [1, '1', 1],
  [2, '2', 1],
  [3, 'x', 5],
  [4, null, 9],
  [5, 'y', 9],
]);

describe('a condition leaves rows out of', () => {
  test('the ratios of a histogram', async () => {
    const { values } = await valueOf(new Histogram('price', { where: 'id < 4' }), data);
    assert.deepEqual(
      [...values],
      [
        ['1.0', { absolute: 2, ratio: 2 / 3 }],
        ['5.0', { absolute: 1, ratio: 1 / 3 }],
      ],
    );
    const sums = new Histogram('text', { where: 'id < 3', aggregate: { sum: 'id' } });
    const totals = (await valueOf(sums, data)).values;
    assert.deepEqual(totals.get('2'), { absolute: 2, ratio: 2 / 3 });
  });

  test('the ratios of a binned histogram', async () => {
    const analyzer = new HistogramBinned('price', { customEdges: [0, 4, 8], where: 'id < 4' });
    const { bins } = await valueOf(analyzer, data);
    assert.deepEqual(bins.map(({ ratio }) => ratio), [2 / 3, 1 / 3]);
  });

  test('the kinds of values', async () => {
    const kinds = await valueOf(new DataType('text', { where: 'id <= 2' }), data);
    assert.deepEqual(kinds.values.get('Integral'), { absolute: 2, ratio: 1 });
    assert.deepEqual(kinds.values.get('Unknown'), { absolute: 0, ratio: 0 });
    assertFailed(await new DataType('text', { where: 'id > 9' }).calculate(data), 'EMPTY_STATE');
  });

  test('a check for missing values', async () => {
    const check = new Check('error', 'types')
      .hasDataType('text', 'null', (share) => share === 0)
      .where('id <= 3');
    const result = await new VerificationSuite().onData(data).addCheck(check).run();
    assert.equal(result.status, 'success');
  });
});

test('a precise decimal filter keeps large integer IDs in a completeness check', async () => {
  const rows = table('id BIGINT, name STRING', [
    [9223372036854775807n, null],
    [1n, 'present'],
    [0n, null],
  ]);
  const check = new Check('error', 'names')
    .isComplete('name', { where: 'id > 0.00000000000000000001' });
  const result = await new VerificationSuite().onData(rows).addCheck(check).run();
  assert.equal(result.status, 'error');
  assert.equal(result.successMetricsAsRows()[0].value, 0.5);
});

test('no row is a size of 0', async () => {
  const size = (where: string) => new Size({ where });
  assert.equal(await valueOf(size('id > 9'), data), 0);
  assert.equal(await valueOf(size('id > NULL'), data), 0);
  assert.equal(await valueOf(size('id > 1'), table('id INT', [])), 0);
});
