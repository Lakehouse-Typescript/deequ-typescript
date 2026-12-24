import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  Distribution,
  DistributionBinned,
  histogramMetric,
} from '../../src/metrics/distribution.ts';
import { BucketDistribution } from '../../src/metrics/kll.ts';
import {
  attributeDoubleMetric,
  doubleMetric,
  failed,
  keyedDoubleMetric,
  succeeded,
} from '../../src/metrics/metric.ts';
import { assertFailed, parts } from '../helpers.ts';

const SAMPLE_ERROR = new Error('sample');

describe('metrics of a single number', () => {
  test('flatten to themselves', () => {
    const metric = doubleMetric('Column', 'metric-name', 'instance-name', succeeded(50));
    assert.deepEqual(metric.flatten(), [metric]);
    assert.deepEqual(parts(metric), ['Column', 'metric-name', 'instance-name', 50]);
  });

  test('flatten to themselves when they failed', () => {
    const metric = doubleMetric('Column', 'metric-name', 'instance-name', failed(SAMPLE_ERROR));
    assert.deepEqual(metric.flatten(), [metric]);
    assert.equal(metric.value, undefined);
    assertFailed(metric, 'METRIC_CALCULATION', 'sample');
    assert.throws(() => metric.get(), { message: 'sample', cause: SAMPLE_ERROR });
  });
});

describe('metrics of several numbers', () => {
  test('flatten to one metric for each key', () => {
    const values = new Map([['a', 1], ['b', 2]]);
    assert.deepEqual(
      keyedDoubleMetric('Column', 'Quantiles', 'x', succeeded(values)).flatten().map(parts),
      [['Column', 'Quantiles-a', 'x', 1], ['Column', 'Quantiles-b', 'x', 2]],
    );
    assert.deepEqual(
      attributeDoubleMetric('Column', 'Sales', 'x', succeeded(values)).flatten().map(parts),
      [['Column', 'Sales.a', 'x', 1], ['Column', 'Sales.b', 'x', 2]],
    );
  });

  test('flatten to one failed metric', () => {
    for (const metric of [
      keyedDoubleMetric('Column', 'Quantiles', 'x', failed(SAMPLE_ERROR)),
      attributeDoubleMetric('Column', 'Sales', 'x', failed(SAMPLE_ERROR)),
    ]) {
      const flat = metric.flatten();
      assert.equal(flat.length, 1);
      assertFailed(flat[0], 'METRIC_CALCULATION', 'sample');
    }
  });
});

describe('metrics of a histogram', () => {
  test('flatten to counts and ratios', () => {
    const distribution = new Distribution(
      { a: { absolute: 6, ratio: 0.6 }, b: { absolute: 4, ratio: 0.4 } },
      2,
    );
    const metric = histogramMetric('instance-name', succeeded(distribution));
    assert.deepEqual(metric.flatten().map(parts), [
      ['Column', 'Histogram.bins', 'instance-name', 2],
      ['Column', 'Histogram.abs.a', 'instance-name', 6],
      ['Column', 'Histogram.ratio.a', 'instance-name', 0.6],
      ['Column', 'Histogram.abs.b', 'instance-name', 4],
      ['Column', 'Histogram.ratio.b', 'instance-name', 0.4],
    ]);
  });

  test('flatten to one failed metric', () => {
    const [flat, ...rest] = histogramMetric('instance-name', failed(SAMPLE_ERROR)).flatten();
    assert.deepEqual(rest, []);
    assert.deepEqual([flat.entity, flat.name, flat.instance], [
      'Column',
      'Histogram.bins',
      'instance-name',
    ]);
    assertFailed(flat, 'METRIC_CALCULATION', 'sample');
  });
});

describe('distributions', () => {
  test('find the most frequent value', () => {
    const share = (absolute: number) => ({ absolute, ratio: absolute / 10 });
    assert.equal(new Distribution({ a: share(2), b: share(5), c: share(3) }, 3).argmax, 'b');
    assert.equal(new Distribution({ a: share(5), b: share(5) }, 2).argmax, 'a');
    assert.throws(() => new Distribution({}, 0).argmax, { code: 'INVALID_ARGUMENT' });
  });

  test('refuse values and bins that are not there', () => {
    const missing = { code: 'INVALID_ARGUMENT', message: /has no/ };
    assert.throws(() => new Distribution({}, 0).get('a'), missing);
    assert.throws(() => new DistributionBinned([], 0).get(0), missing);
    assert.throws(() => new BucketDistribution([], [0.64, 2048], []).get(1), missing);
  });

  test('round the bounds of intervals half up', () => {
    const interval = (binStart: number, binEnd: number) =>
      new DistributionBinned([{ binStart, binEnd, frequency: 1, ratio: 1 }], 1).getInterval(0);
    assert.equal(interval(0.125, 1.005), '[0.13, 1.01]');
    assert.equal(interval(-0.125, 1e21), '[-0.13, 1000000000000000000000.00]');
    assert.equal(interval(-Infinity, Infinity), '(-Inf, Inf)');
  });
});
