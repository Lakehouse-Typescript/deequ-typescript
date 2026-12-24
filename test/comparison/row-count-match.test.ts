import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RowCountMatch } from '../../src/comparison/index.ts';
import { table } from './tables.ts';

const { matchRowCounts } = RowCountMatch;
const rows = (count: number) => table('a', new Array(count).fill([1]));

test('row count match: the ratio is given to the assertion', async () => {
  for (const [primary, reference, assertion, status] of [
    [3, 3, (r: number) => r === 1, 'succeeded'],
    [4, 7, (r: number) => r === 1, 'failed'],
    [4, 7, (r: number) => r !== 1, 'succeeded'],
    [4, 7, (r: number) => r >= 0.57, 'succeeded'],
    [4, 7, (r: number) => r >= 0.8 && r <= 0.9, 'failed'],
    [4, 7, (r: number) => !(r >= 0.5 && r <= 0.58), 'failed'],
    [4, 7, (r: number) => r < 0.58, 'succeeded'],
    [6, 4, (r: number) => r >= 1, 'succeeded'],
    [6, 4, (r: number) => r < 1, 'failed'],
    [6, 4, (r: number) => r >= 0.9 && r <= 1.2, 'failed'],
    [6, 4, (r: number) => r >= 0.9 && r <= 1.55, 'succeeded'],
    [1, 0, (r: number) => r === Infinity, 'succeeded'],
  ] as const) {
    const result = await matchRowCounts(rows(primary), rows(reference), assertion);
    assert.equal(result.status, status);
    assert.equal(result.ratio, primary / reference);
  }
});

test('row count match: messages', async () => {
  assert.deepEqual(await matchRowCounts(rows(1), rows(3), (r) => r > 0.5), {
    status: 'failed',
    errorMessage: 'Value: 0.3333333333333333 does not meet the constraint requirement.',
    ratio: 1 / 3,
  });
  assert.deepEqual(await matchRowCounts(rows(0), rows(0), (r) => r >= 0.9), {
    status: 'failed',
    errorMessage: 'Value: NaN does not meet the constraint requirement.',
    ratio: NaN,
  });
});

test('row count match: arrays of rows', async () => {
  const result = await matchRowCounts([{ a: 1 }, { a: 2 }], [{ b: 1 }], () => true);
  assert.deepEqual(result, { status: 'succeeded', ratio: 2 });
});
