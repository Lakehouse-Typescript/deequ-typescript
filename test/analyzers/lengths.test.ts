import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { MaxLength, MinLength } from '../../src/analyzers/extremes.ts';
import type { NullBehavior } from '../../src/analyzers/options.ts';
import {
  getDfWithNumericValues,
  getDfWithStringColumns,
  getDfWithVariableStringLengthValues,
  getEmptyColumnDataDf,
} from '../fixtures.ts';
import { assertFailed, column, parts, rowLevelValues, valueOf } from '../helpers.ts';

for (const [Length, name, length, where, filteredLength, worst] of [
  [MinLength, 'MinLength', 0, "att1 != ''", 1, -Number.MAX_VALUE],
  [MaxLength, 'MaxLength', 4, "att1 != 'dddd'", 3, Number.MAX_VALUE],
] as const) {
  describe(name, () => {
    test('of texts', async () => {
      const data = getDfWithVariableStringLengthValues();
      assert.deepEqual(
        parts(await new Length('att1').calculate(data)),
        ['Column', name, 'att1', length],
      );
      assert.equal(await valueOf(new Length('att1', { where }), data), filteredLength);
    });

    test('counts characters, not UTF-16 units', async () => {
      assert.equal(await valueOf(new Length('v'), column('v STRING', ['a😀é'])), 3);
    });

    test('fails for other types and without any text', async () => {
      assertFailed(
        await new Length('att1').calculate(getDfWithNumericValues()),
        'WRONG_COLUMN_TYPE',
        'Expected type of column att1 to be StringType, but found IntegerType instead!',
      );
      const nulls = column('v STRING', [null, null]);
      assertFailed(await new Length('v').calculate(nulls), 'EMPTY_STATE');
    });

    test('counts NULL as told', async () => {
      const data = column('v STRING', ['a', null, 'abc']);
      const nullBehavior = async (behavior?: NullBehavior) =>
        valueOf(new Length('v', { nullBehavior: behavior }), data);
      const ofValues = name === 'MinLength' ? 1 : 3;
      assert.equal(await nullBehavior(), ofValues);
      assert.equal(await nullBehavior('ignore'), ofValues);
      assert.equal(await nullBehavior('empty-string'), name === 'MinLength' ? 0 : 3);
      assert.equal(await nullBehavior('fail'), worst);
    });

    const rows = async (
      columnName: string,
      nullBehavior?: NullBehavior,
      data = getEmptyColumnDataDf(),
    ) => {
      const metric = await new Length(columnName, { nullBehavior }).calculate(data);
      return rowLevelValues(metric.rowLevelColumn, data);
    };

    test('gives every row its length', async () => {
      const countries = await rows('Country', undefined, getDfWithStringColumns());
      assert.deepEqual(countries, Array(8).fill(5));
      assert.deepEqual(await rows('att1'), Array(6).fill(0));
    });

    test('gives NULL a length as told', async () => {
      assert.deepEqual(await rows('att3'), [1, 1, null, 1, null, 1]);
      assert.deepEqual(await rows('att3', 'fail'), [1, 1, worst, 1, worst, 1]);
      assert.deepEqual(await rows('att3', 'empty-string'), [1, 1, 0, 1, 0, 1]);
    });
  });
}
