import assert from 'node:assert/strict';
import test from 'node:test';
import { Dataset } from '../src/data/dataset.ts';

test('randomSplit preserves seeded partitions when finite weights overflow the total', async () => {
  const data = Dataset.fromRows(Array.from({ length: 1024 }, (_, id) => ({ id })));
  const max = Number.MAX_VALUE;
  const parts = await data.randomSplit([0, max, 0, max / 2, 0], 42);
  const expected = await data.randomSplit([2, 1], 42);
  const rows = await Promise.all(parts.map((part) => part.toRows()));
  assert.deepEqual(rows, [[], await expected[0].toRows(), [], await expected[1].toRows(), []]);
  assert.deepEqual(
    rows.flat().map(({ id }) => id).sort((a, b) => a - b),
    Array.from({ length: 1024 }, (_, i) => i),
  );
});
