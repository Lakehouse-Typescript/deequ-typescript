import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Analyzer } from '../../src/analyzers/analyzer.ts';
import { ApproxCountDistinct } from '../../src/analyzers/approx-count-distinct.ts';
import { Maximum, Minimum, Range } from '../../src/analyzers/extremes.ts';
import {
  CountDistinct,
  Distinctness,
  Uniqueness,
  UniqueValueRatio,
} from '../../src/analyzers/grouping.ts';
import { Histogram } from '../../src/analyzers/histogram.ts';
import {
  Kurtosis,
  Skewness,
  StandardDeviation,
  Variance,
} from '../../src/analyzers/spread.ts';
import { Mean, Sum, ZerosCount } from '../../src/analyzers/sums.ts';
import type { Dataset } from '../../src/data/dataset.ts';
import type { DoubleMetric } from '../../src/metrics/metric.ts';
import { assertFailed, column, valueOf } from '../helpers.ts';

type NumberAnalyzer = Analyzer<any, DoubleMetric>;

async function assertValues(data: Dataset, expected: [NumberAnalyzer, number][]): Promise<void> {
  for (const [analyzer, value] of expected) {
    assert.equal(await valueOf(analyzer, data), value, String(analyzer));
  }
}

async function bins(data: Dataset): Promise<[string, number][]> {
  const { values } = await valueOf(new Histogram('x'), data);
  return [...values].map(([value, { absolute }]) => [value, absolute]);
}

const NINES = '9'.repeat(38);

describe('numbers at the limits of their types', () => {
  test('doubles whose squares are too large', async () => {
    await assertValues(column('x DOUBLE', [1e200, 0]), [
      [new Variance('x'), NaN],
      [new StandardDeviation('x'), NaN],
      [new Skewness('x'), NaN],
      [new Kurtosis('x'), NaN],
    ]);
    await assertValues(column('x DOUBLE', [1e300, -1e300]), [
      [new Variance('x'), Infinity],
      [new StandardDeviation('x'), Infinity],
      [new Skewness('x'), NaN],
      [new Kurtosis('x'), NaN],
    ]);
  });

  test('NaN is greater than infinity', async () => {
    await assertValues(column('x DOUBLE', [NaN, 1, -Infinity]), [
      [new Minimum('x'), -Infinity],
      [new Maximum('x'), NaN],
      [new Sum('x'), NaN],
      [new Range('x'), NaN],
      [new Variance('x'), NaN],
    ]);
    await assertValues(column('x DOUBLE', [Infinity, -Infinity, 1]), [
      [new Maximum('x'), Infinity],
      [new Mean('x'), NaN],
      [new Range('x'), Infinity],
    ]);
  });

  test('zeros and NaN are each one value, but -0.0 has a bin of its own', async () => {
    const data = column('x DOUBLE', [0, -0, 0, NaN, NaN]);
    await assertValues(data, [
      [new CountDistinct('x'), 2],
      [new ApproxCountDistinct('x'), 2],
      [new Uniqueness('x'), 0],
      [new Distinctness('x'), 0.4],
      [new UniqueValueRatio('x'), 0],
      [new ZerosCount('x'), 3],
    ]);
    assert.deepEqual(await bins(data), [['0.0', 2], ['NaN', 2], ['-0.0', 1]]);
  });

  test('floats are added up as doubles', async () => {
    const data = column('x FLOAT', [0.1, 0.1, 0.3]);
    await assertValues(data, [
      [new Sum('x'), 0.5000000149011612],
      [new Mean('x'), 0.1666666716337204],
      [new Range('x'), 0.20000001043081284],
    ]);
    assert.deepEqual(await bins(data), [['0.1', 2], ['0.3', 1]]);
  });

  test('longs beyond 2^53 are added up exactly', async () => {
    await assertValues(column('x BIGINT', [9007199254740993n, -9007199254740992n]), [
      [new Sum('x'), 1],
      [new Mean('x'), 0.5],
    ]);
    await assertValues(column('x BIGINT', [9223372036854775807n, 1n]), [
      [new Sum('x'), 2 ** 63],
      [new Mean('x'), 2 ** 62],
      [new Maximum('x'), 2 ** 63],
    ]);
  });

  test('longs beyond 2^53 stay distinct', async () => {
    const data = column('x BIGINT', [9007199254740993n, 9007199254740992n]);
    await assertValues(data, [
      [new CountDistinct('x'), 2],
      [new ApproxCountDistinct('x'), 2],
      [new Uniqueness('x'), 1],
    ]);
    assert.deepEqual(await bins(data), [['9007199254740992', 1], ['9007199254740993', 1]]);
  });

  test('decimals with 38 digits', async () => {
    const data = column('x DECIMAL(38, 0)', [NINES, `${NINES.slice(1)}8`]);
    await assertValues(data, [
      [new CountDistinct('x'), 2],
      [new ApproxCountDistinct('x'), 2],
      [new Minimum('x'), 1e38],
    ]);
    assert.deepEqual(await bins(data), [[`${NINES.slice(1)}8`, 1], [NINES, 1]]);
    const ones = `0.${'1'.repeat(38)}`;
    await assertValues(column('x DECIMAL(38, 38)', [ones, `-${ones}`]), [
      [new Sum('x'), 0],
      [new Range('x'), 2 / 9],
    ]);
  });

  test('sums of decimals without room for all digits are missing', async () => {
    const tooLarge = column('x DECIMAL(38, 0)', [NINES, '1']);
    assertFailed(await new Sum('x').calculate(tooLarge), 'EMPTY_STATE');
    assertFailed(await new Mean('x').calculate(tooLarge), 'EMPTY_STATE');
    assert.equal(await valueOf(new Sum('x'), column('x DECIMAL(38, 0)', [NINES, '1', '-1'])), 1e38);
  });
});
