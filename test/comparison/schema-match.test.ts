import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SchemaMatch } from '../../src/comparison/index.ts';
import { Dataset } from '../../src/data/dataset.ts';
import type { SchemaInput } from '../../src/types/schema.ts';

function match(
  primary: SchemaInput,
  reference: SchemaInput,
  assertion: (ratio: number) => boolean,
) {
  const [first, second] = [primary, reference].map((schema) => Dataset.fromRows([], { schema }));
  return SchemaMatch.matchSchema(first, second, assertion);
}

test('schema match: the share of columns with the same name and type', async () => {
  const columns = 'id int, `State Name` string, `State Abbreviation` string';
  for (const [primary, reference, assertion, ratio] of [
    [columns, columns, (r: number) => r > 0.9, 1],
    [columns, 'id int, `State Name` string, Abbreviation string', (r: number) => r > 0.65, 2 / 3],
    ['id int, state string', 'state string, id int', (r: number) => r === 1, 1],
    // Only the outermost type counts, apart from the digits of decimals.
    ['a array<int>, b decimal(3,1)', 'a array<string>, b decimal(3,1)', () => true, 1],
  ] as const) {
    assert.deepEqual(await match(primary, reference, assertion), { status: 'succeeded', ratio });
  }
});

test('schema match: failures', async () => {
  const isOne = (ratio: number) => ratio === 1;
  const failed = (errorMessage: string, ratio = 0) => ({ status: 'failed', errorMessage, ratio });
  for (const [primary, reference, expected] of [
    ['id int, name string', 'number int, name string, nick string', 'Column counts do not match'],
    ['id int, name string', '', 'One or both DataFrames have no columns'],
  ] as const) {
    const schema = reference === '' ? [] : reference;
    assert.deepEqual(await match(primary, schema, isOne), failed(expected));
  }
  assert.deepEqual(
    await match('id int, name string', 'id string, name string', isOne),
    failed('50.00% of columns passed the threshold', 0.5),
  );
  assert.deepEqual(
    await match('id int, b decimal(3,1), c int', 'ID int, b decimal(3,2), c int', isOne),
    failed('33.33% of columns passed the threshold', 1 / 3),
  );
});

test('schema match: arrays of rows', async () => {
  const result = await SchemaMatch.matchSchema([{ a: 1, b: 'x' }], [{ b: 'y', a: 'z' }], () => true);
  assert.deepEqual(result, { status: 'succeeded', ratio: 0.5 });
});
