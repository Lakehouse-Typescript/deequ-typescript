import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Dataset } from '../../src/data/dataset.ts';
import { getDfWithConditionallyInformativeColumns } from '../fixtures.ts';
import { check, messagesOf, statusesOf, unmet } from './helpers.ts';

const data = getDfWithConditionallyInformativeColumns();
const renamed = data.selectExpr('att1 AS att1_renamed', 'att2');
const fewer = data.where('att1 > 2');
const modified = data.withColumn('att1', 'CASE WHEN att1 = 3 THEN 4 ELSE att1 END');
const hint = 'must be in sync';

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
      assert.equal(
        await message(renamed, keys, 0.9),
        'The following key columns were not found in the second dataset: att1',
      );
    });

    test('of different sizes', async () => {
      assert.equal(
        await message(fewer, keys, 0.9),
        'The row counts of the two data frames do not match.',
      );
    });

    test('of which one row differs', async () => {
      assert.equal(await message(modified, keys, 0.9), unmet('0.6666666666666666', hint));
      assert.equal(await message(modified, keys, 0.6), '');
    });
  });
}
