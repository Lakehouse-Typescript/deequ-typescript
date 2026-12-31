import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { KLLSketch } from '../../src/analyzers/kll-sketch.ts';
import {
  ApproxQuantile,
  type ApproxQuantileOptions,
  ApproxQuantiles,
} from '../../src/analyzers/quantiles.ts';
import type { BucketDistribution } from '../../src/metrics/kll.ts';
import {
  getDfFull,
  getDfWithNumericFractionalValues,
  getDfWithNumericFractionalValuesForKLL,
  getDfWithNumericValues,
} from '../fixtures.ts';
import { assertFailed, column, parts, valueOf } from '../helpers.ts';

const THOUSANDS = column('att1 BIGINT', Array.from({ length: 2000 }, (_, i) => i - 1000));

describe('ApproxQuantile', () => {
  test('is close to the exact quantile', async () => {
    for (const [quantile, exact] of [[0.5, 0], [0.25, -500], [0.75, 500]]) {
      const value = await valueOf(new ApproxQuantile('att1', quantile), THOUSANDS);
      assert.ok(Math.abs(value - exact) < 20, `${value} is too far from ${exact}`);
    }
  });

  test('describes its metric', async () => {
    const metric = await new ApproxQuantile('att1', 0.5).calculate(getDfWithNumericValues());
    assert.deepEqual(parts(metric), ['Column', 'ApproxQuantile-0.5', 'att1', 3]);
  });

  test('checks its parameters', async () => {
    const fails = async (quantile: number, options: ApproxQuantileOptions, message: string) =>
      assertFailed(
        await new ApproxQuantile('att1', quantile, options).calculate(getDfWithNumericValues()),
        'ILLEGAL_ANALYZER_PARAMETER',
        message,
      );
    const text = 'parameter must be in the closed interval [0, 1]. Currently, the value is:';
    await fails(0.5, { relativeError: 1.1 }, `Relative error ${text} 1.1!`);
    await fails(0.5, { relativeError: -0.1 }, `Relative error ${text} -0.1!`);
    await fails(-0.1, {}, `Quantile ${text} -0.1!`);
    await fails(1.1, {}, `Quantile ${text} 1.1!`);
    await fails(NaN, {}, `Quantile ${text} NaN!`);
  });

  test('sums states', async () => {
    const analyzer = new ApproxQuantile('att1', 0.5);
    const first = await analyzer.computeStateFrom(column('att1 DOUBLE', [0, 1, 2]));
    const second = await analyzer.computeStateFrom(column('att1 DOUBLE', [-2, -1]));
    assert.ok(first && second);
    assert.equal(analyzer.computeMetricFrom(first.sum(second)).get(), 0);
    const both = column('att1 DOUBLE', [0, 1, 2, -2, -1]);
    assert.equal(await valueOf(analyzer, both), 0);
  });
});

describe('ApproxQuantiles', () => {
  test('keeps the only number alongside NaNs and ignores NULL', async () => {
    const data = column('x DOUBLE', [NaN, null, 7, NaN]);
    const values = await valueOf(new ApproxQuantiles('x', [0, 0.3, 0.5, 1]), data);
    assert.deepEqual([...values.values()], [7, 7, NaN, NaN]);
  });

  test('orders signed zeros, infinities and NaNs the same way across partitions', async () => {
    const analyzer = new ApproxQuantiles('x', [0, 0.25, 0.5, 0.75, 1], { relativeError: 0 });
    const a = await analyzer.computeStateFrom(column('x DOUBLE', [0, -Infinity, Infinity]));
    const b = await analyzer.computeStateFrom(column('x DOUBLE', [NaN, -0, NaN, 1, 2]));
    assert.ok(a && b);
    for (const merged of [a.sum(b), b.sum(a)]) {
      const values = analyzer.computeMetricFrom(merged).get();
      assert.deepEqual([...values.values()], [-Infinity, -0, 1, Infinity, NaN]);
    }
  });

  test('has a value for each quantile', async () => {
    const analyzer = new ApproxQuantiles('att1', [0.25, 0.5, 1]);
    const metric = await analyzer.calculate(getDfWithNumericValues());
    const values = new Map([['0.25', 2], ['0.5', 3], ['1.0', 6]]);
    assert.deepEqual(parts(metric), ['Column', 'ApproxQuantiles', 'att1', values]);
    assert.deepEqual(
      metric.flatten().map(({ name, value }) => [name, value]),
      [['ApproxQuantiles-0.25', 2], ['ApproxQuantiles-0.5', 3], ['ApproxQuantiles-1.0', 6]],
    );
  });

  test('checks every quantile', async () => {
    const metric = await new ApproxQuantiles('att1', [0.5, 2]).calculate(getDfWithNumericValues());
    assertFailed(metric, 'ILLEGAL_ANALYZER_PARAMETER');
  });
});

describe('KLLSketch', () => {
  const small = { sketchSize: 2, shrinkingFactor: 0.64, numberOfBuckets: 2 };

  const assertSketch = (
    distribution: BucketDistribution,
    buckets: [low: number, high: number, count: number][],
    data: number[][],
  ) => {
    assert.deepEqual(
      distribution.buckets,
      buckets.map(([lowValue, highValue, count]) => ({ lowValue, highValue, count })),
    );
    assert.deepEqual(distribution.parameters, [0.64, 2]);
    assert.deepEqual(distribution.data, data);
  };

  test('of a few numbers', async () => {
    const distribution = await valueOf(
      new KLLSketch('att1', small),
      getDfWithNumericFractionalValues(),
    );
    assertSketch(distribution, [[1, 3.5, 4], [3.5, 6, 2]], [[5, 6], [1, 3]]);
    assert.equal(distribution.argmax, 0);
  });

  test('of numbers on several levels', async () => {
    const distribution = await valueOf(
      new KLLSketch('att1', small),
      getDfWithNumericFractionalValuesForKLL(),
    );
    const levels = [[27, 28, 29, 30], [25], [1, 6, 10, 15, 19, 23]];
    assertSketch(distribution, [[1, 15.5, 16], [15.5, 30, 14]], levels);
  });

  test('of small integers and NULL', async () => {
    const distribution = await valueOf(
      new KLLSketch('attribute', small),
      column('attribute SMALLINT', [1, 2, 3, 4, 5, 6, null]),
    );
    assertSketch(distribution, [[1, 3.5, 4], [3.5, 6, 2]], [[5, 6], [1, 3]]);
  });

  test('sums states', async () => {
    const analyzer = new KLLSketch('v');
    const first = await analyzer.computeStateFrom(column('v DOUBLE', [1, null, 3]));
    const second = await analyzer.computeStateFrom(column('v DOUBLE', [2, 4]));
    assert.ok(first && second);
    const both = first.sum(second);
    assert.deepEqual([both.globalMin, both.globalMax], [1, 4]);
    assert.deepEqual([1, 2, 3, 4].map((value) => both.sketch.rank(value)), [1, 2, 3, 4]);
  });

  test('begins and ends with the numbers themselves, however large', async () => {
    const first = 1_700_000_000_000;
    const data = column('x BIGINT', Array.from({ length: 100 }, (_, i) => BigInt(first + i)));
    const { buckets } = await valueOf(new KLLSketch('x', { numberOfBuckets: 2 }), data);
    assert.deepEqual(buckets, [
      { lowValue: first, highValue: first + 49.5, count: 50 },
      { lowValue: first + 49.5, highValue: first + 99, count: 50 },
    ]);
  });

  test('keeps every copy of a maximum that would round down at the last edge', async () => {
    const analyzer = new KLLSketch('x', { numberOfBuckets: 3 });
    const data = column('x DOUBLE', [0, 0.7, 0.7, null]);
    const { buckets } = await valueOf(analyzer, data);
    assert.equal(buckets.at(-1)?.highValue, 0.7);
    assert.deepEqual(buckets.map(({ count }) => count), [1, 0, 2]);
  });

  test('keeps finite bucket edges when the span or an intermediate product overflows', async () => {
    const cases = [
      [-1e308, -5e307, 0, 5e307, 1e308],
      [0, 5e307, 1e308, 1.5e308],
    ];
    for (const edges of cases) {
      const analyzer = new KLLSketch('x', { numberOfBuckets: edges.length - 1 });
      const { buckets } = await valueOf(analyzer, column('x DOUBLE', edges));
      assert.deepEqual(buckets, edges.slice(1).map((highValue, i) => ({
        lowValue: edges[i],
        highValue,
        count: i === buckets.length - 1 ? 2 : 1,
      })));
    }
  });

  test('describes its metric', async () => {
    const analyzer = new KLLSketch('att1', small);
    const metric = await analyzer.calculate(getDfWithNumericFractionalValues());
    assert.deepEqual([metric.entity, metric.name, metric.instance], ['Column', 'KLL', 'att1']);
    assert.deepEqual(metric.flatten().map(({ name, value }) => [name, value]), [
      ['KLL.buckets', 2],
      ['KLL.low', 1],
      ['KLL.high', 3.5],
      ['KLL.count', 4],
      ['KLL.low', 3.5],
      ['KLL.high', 6],
      ['KLL.count', 2],
    ]);
  });

  test('has percentiles', async () => {
    const values = Array.from({ length: 1000 }, (_, i) => i + 1);
    const distribution = await valueOf(new KLLSketch('v'), column('v INT', values));
    const percentiles = distribution.computePercentiles();
    assert.equal(percentiles.length, 99);
    percentiles.forEach((value, i) => {
      assert.ok(Math.abs(value - 10 * (i + 1)) <= 1, `${value} at ${i}`);
    });
  });

  test('takes numbers and up to 100 buckets', async () => {
    assertFailed(await new KLLSketch('att1').calculate(getDfFull()), 'WRONG_COLUMN_TYPE');
    assertFailed(
      await new KLLSketch('att1', { numberOfBuckets: 101 }).calculate(getDfWithNumericValues()),
      'ILLEGAL_ANALYZER_PARAMETER',
      'Cannot return KLL Sketch related values for more than 100 values',
    );
  });
});
