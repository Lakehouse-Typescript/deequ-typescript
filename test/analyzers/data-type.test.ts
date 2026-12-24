import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  DATA_TYPE_INSTANCES,
  DataType,
  DataTypeHistogram,
  type DataTypeInstance,
} from '../../src/analyzers/data-type.ts';
import type { Dataset } from '../../src/data/dataset.ts';
import {
  getDfFractionalIntegralTypes,
  getDfFractionalStringTypes,
  getDfFull,
  getDfIntegralStringTypes,
  getDfWithNegativeNumbers,
  getDfWithNestedColumn,
  getDfWithNumericFractionalValues,
  getDfWithNumericValues,
  getDfWithUniqueColumns,
} from '../fixtures.ts';
import { assertFailed, column, valueOf } from '../helpers.ts';

type Shares = Partial<Record<DataTypeInstance, [absolute: number, ratio: number]>>;

async function assertKinds(data: Dataset, name: string, expected: Shares): Promise<void> {
  const distribution = await valueOf(new DataType(name), data);
  assert.equal(distribution.numberOfBins, 5);
  assert.deepEqual(
    Object.fromEntries(distribution.values),
    Object.fromEntries(
      DATA_TYPE_INSTANCES.map((kind) => {
        const [absolute, ratio] = expected[kind] ?? [0, 0];
        return [kind, { absolute, ratio }];
      }),
    ),
  );
}

describe('DataType', () => {
  test('fails for nested columns', async () => {
    const metric = await new DataType('source').calculate(getDfWithNestedColumn());
    assertFailed(metric, 'WRONG_COLUMN_TYPE');
  });

  test('of a column with a type of its own', async () => {
    await assertKinds(getDfWithNumericValues(), 'att1', { Integral: [6, 1] });
    const float = getDfWithNumericValues().withColumn('att1_float', 'cast(att1 as float)');
    await assertKinds(float, 'att1_float', { Fractional: [6, 1] });
    await assertKinds(column('v BOOLEAN', [true, null]), 'v', {
      Unknown: [1, 0.5],
      Boolean: [1, 0.5],
    });
  });

  test('of numbers written as text', async () => {
    const integers = getDfWithNumericValues().withColumn('text', 'cast(att1 as string)');
    await assertKinds(integers, 'text', { Integral: [6, 1] });
    const fractions = getDfWithNumericFractionalValues()
      .withColumn('text', 'cast(att1 as string)');
    await assertKinds(fractions, 'text', { Fractional: [6, 1] });
  });

  test('of negative numbers written as text', async () => {
    await assertKinds(getDfWithNegativeNumbers(), 'att1', { Integral: [4, 1] });
    await assertKinds(getDfWithNegativeNumbers(), 'att2', { Fractional: [4, 1] });
  });

  test('of other text', async () => {
    await assertKinds(getDfFull(), 'att1', { String: [4, 1] });
  });

  test('of different kinds of text', async () => {
    const half: [number, number] = [1, 0.5];
    await assertKinds(getDfFractionalIntegralTypes(), 'att1', { Fractional: half, Integral: half });
    await assertKinds(getDfFractionalStringTypes(), 'att1', { Fractional: half, String: half });
    await assertKinds(getDfIntegralStringTypes(), 'att1', { Integral: half, String: half });
  });

  test('of NULL is unknown', async () => {
    await assertKinds(getDfWithUniqueColumns(), 'uniqueWithNulls', {
      Unknown: [1, 1 / 6],
      Integral: [5, 5 / 6],
    });
  });

  test('of booleans written as text', async () => {
    await assertKinds(column('v STRING', ['true', 'false']), 'v', { Boolean: [2, 1] });
    await assertKinds(column('v STRING', ['true', 'false', null, '2.0']), 'v', {
      Fractional: [1, 0.25],
      Unknown: [1, 0.25],
      Boolean: [2, 0.5],
    });
  });

  test('sums states', async () => {
    const analyzer = new DataType('v');
    const texts = (values: (string | null)[]) =>
      analyzer.computeStateFrom(column('v STRING', values));
    const first = await texts([null, '1', '2.5', 'true', 'text', '1e3']);
    const second = await texts([null, '-2', 'false']);
    assert.ok(first && second);
    assert.deepEqual(first.sum(second), new DataTypeHistogram([2, 2, 2, 2, 1]));
  });

  test('knows the ways to write a number', async () => {
    const texts = [null, '', '0', '-2', '+ 3', '2.5', '-1E-4', 'true', 'TRUE', 'text', '.5', '1.'];
    assert.deepEqual(
      await new DataType('v').computeStateFrom(column('v STRING', texts)),
      new DataTypeHistogram([1, 2, 3, 1, 5]),
    );
  });
});

describe('the type of a distribution', () => {
  const typeOf = (counts: number[]) =>
    DataTypeHistogram.determineType(new DataTypeHistogram(counts).toDistribution());

  test('fits all values', () => {
    assert.equal(typeOf([3, 0, 0, 0, 0]), 'Unknown');
    assert.equal(typeOf([1, 0, 2, 0, 0]), 'Integral');
    assert.equal(typeOf([1, 1, 2, 0, 0]), 'Fractional');
    assert.equal(typeOf([1, 0, 0, 2, 0]), 'Boolean');
    assert.equal(typeOf([0, 0, 1, 2, 0]), 'String');
    assert.equal(typeOf([0, 1, 1, 0, 1]), 'String');
  });
});
