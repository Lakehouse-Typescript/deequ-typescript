import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Dataset } from '../../src/data/dataset.ts';
import { getDfWithConditionallyInformativeColumns } from '../fixtures.ts';
import { check, messagesOf, statusesOf, unmet } from './helpers.ts';

const data = getDfWithConditionallyInformativeColumns();
const renamed = data.selectExpr('att1 AS att1_renamed', 'att2');
const fewer = data.where('att1 > 2');
const modified = data.withColumn('att1', 'CASE WHEN att1 = 3 THEN 4 ELSE att1 END');
const hint = 'must be in sync';

test('checks with the same assertion can request distinct keys after conversion', async () => {
  const ids = Dataset.fromRows([{ id: '01', value: 'x' }, { id: '1', value: 'x' }]);
  const copy = Dataset.fromRows([{ id: 1, value: 'x' }, { id: 2, value: 'y' }]);
  const all = (ratio: number) => ratio === 1;
  const keys = { id: 'id' };
  const normal = check('by value').doesDatasetMatch(copy, keys, all);
  const strict = check('one to one').doesDatasetMatch(copy, keys, all, { strictKeys: true });
  assert.deepEqual(await statusesOf(ids, normal, strict), ['success', 'error']);
  const [message] = await messagesOf(ids, strict);
  assert.match(message, /after SQL type conversion/);
});

async function message(
  other: Dataset<any>,
  keys: Record<string, string>,
  least: number,
  matchColumnMappings?: Record<string, string>,
): Promise<string> {
  const tested = check().doesDatasetMatch(other, keys, (value) => value > least, {
    hint,
    matchColumnMappings,
  });
  const [text] = await messagesOf(data, tested);
  assert.deepEqual(await statusesOf(data, tested), [text === '' ? 'success' : 'error']);
  return text;
}

for (const [columns, keys] of [
  ['one key column', { att1: 'att1' }],
  ['two key columns', { att1: 'att1', att2: 'att2' }],
] as const) {
  describe(`datasets with ${columns}`, () => {
    test('that are equal', async () => {
      assert.equal(await message(data, keys, 0.9), '');
      assert.equal(await message(data, keys, 0.9, { att1: 'att1' }), '');
    });

    test('of which one lacks a column', async () => {
      assert.match(await message(renamed, keys, 0.9), /^The following key columns were not found/);
    });

    test('of different sizes', async () => {
      const text = 'The row counts of the two data frames do not match.';
      assert.equal(await message(fewer, keys, 0.9), text);
    });

    test('of which one row differs', async () => {
      assert.equal(await message(modified, keys, 0.9), unmet('0.6666666666666666', hint));
      assert.equal(await message(modified, keys, 0.6), '');
    });
  });
}
