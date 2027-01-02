import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BatchNormalStrategy, OnlineNormalStrategy } from '../../src/anomaly/index.ts';
import { meanAndDeviation } from '../../src/anomaly/normal.ts';
import { found, invalid, positions } from './expect.ts';
import { JavaRandom } from './java-random.ts';

const random = new JavaRandom(1);
const gaussians = Array.from({ length: 51 }, () => random.nextGaussian());
const online = gaussians.map((v, i) => (i >= 20 && i <= 30 ? v + i + (i % 2) * -2 * i : v));
const batch = online.slice(0, 50);
const details = (anomalies: ReturnType<BatchNormalStrategy['detect']>) =>
  anomalies.map(([, { detail }]) => detail);

test('batch: anomalies in an interval', () => {
  const strategy = new BatchNormalStrategy({ lowerDeviationFactor: 1, upperDeviationFactor: 1 });
  assert.deepEqual(found(strategy.detect(batch, [25, 50])), positions(batch, 25, 30));
});

test('normal strategies search integer positions inside fractional intervals', () => {
  const values = [1, 100, 1];
  const detectors = [new BatchNormalStrategy(), new OnlineNormalStrategy({ upperDeviationFactor: 0 })];
  for (const detector of detectors) {
    assert.deepEqual(found(detector.detect(values, [0.5, 1.5])), [[1, 100]]);
    assert.deepEqual(detector.detect(values, [1.1, 1.9]), []);
  }
});

test('batch: only one factor', () => {
  const upper = new BatchNormalStrategy({ lowerDeviationFactor: null, upperDeviationFactor: 1 });
  assert.deepEqual(found(upper.detect(batch, [20, 31])), positions(batch, 20, 30, 2));
  const lower = new BatchNormalStrategy({ lowerDeviationFactor: 1, upperDeviationFactor: null });
  assert.deepEqual(found(lower.detect(batch, [10, 30])), positions(batch, 21, 29, 2));
  const none = new BatchNormalStrategy({
    lowerDeviationFactor: Number.MAX_VALUE,
    upperDeviationFactor: Number.MAX_VALUE,
  });
  assert.deepEqual(none.detect(batch, [30, 51]), []);
});

test('no limit on a side also holds for a series that never changes', () => {
  const series = [5, 5, 5, 5, 5, 5, 6];
  const [upwards, downwards] = [{ upperDeviationFactor: null }, { lowerDeviationFactor: null }];
  assert.deepEqual(new BatchNormalStrategy(upwards).detect(series, [6, 7]), []);
  assert.deepEqual(found(new BatchNormalStrategy(downwards).detect(series, [6, 7])), [[6, 6]]);
});

test('batch: the interval does not count for the mean', () => {
  const strategy = new BatchNormalStrategy({ lowerDeviationFactor: 3, upperDeviationFactor: 3 });
  const data = [1, 1, 1, 1000, 500, 1];
  assert.deepEqual(found(strategy.detect(data, [3, 5])), [[3, 1000], [4, 500]]);
});

test('batch: details', () => {
  const data = [1, 2, 1.5, 1.7, 40, -3, 1.2];
  const bounds = 'is not in bounds [0.2913032346304629, 2.6686967653695373].';
  assert.deepEqual(details(new BatchNormalStrategy().detect(data, [4, 6])), [
    `[BatchNormalStrategy]: Value 40.0 ${bounds}`,
    `[BatchNormalStrategy]: Value -3.0 ${bounds}`,
  ]);
  const included = new BatchNormalStrategy({
    lowerDeviationFactor: null,
    upperDeviationFactor: 1,
    includeInterval: true,
  });
  assert.deepEqual(details(included.detect(data)), [
    '[BatchNormalStrategy]: Value 40.0 is not in bounds [-Infinity, 21.281381963251018].',
  ]);
});

test('batch: only existing positions count toward the excluded interval', () => {
  const strategy = new BatchNormalStrategy();
  assert.deepEqual(found(strategy.detect([1, 1, 99], [2, Infinity])), [[2, 99]]);
  assert.deepEqual(found(strategy.detect([99, 1, 1], [-10, 1])), [[0, 99]]);
  assert.deepEqual(strategy.detect([1, 1, 99], [3, 100]), []);
});

test('batch: wrong arguments', () => {
  invalid(
    () => new BatchNormalStrategy({ lowerDeviationFactor: null, upperDeviationFactor: null }),
    'At least one factor has to be specified.',
  );
  invalid(
    () => new BatchNormalStrategy({ lowerDeviationFactor: null, upperDeviationFactor: -3 }),
    'Factors cannot be smaller than zero.',
  );
  invalid(
    () => new BatchNormalStrategy({ lowerDeviationFactor: -3, upperDeviationFactor: null }),
    'Factors cannot be smaller than zero.',
  );
  const strategy = new BatchNormalStrategy();
  invalid(
    () => strategy.detect(batch),
    'BatchNormalStrategy needs a search interval, because it learns from the values outside of ' +
      'it. With includeInterval it can search the whole series.',
  );
  invalid(
    () => strategy.detect(batch, [0, 50]),
    'Excluding values in searchInterval from calculation but not enough values remain to ' +
      'calculate mean and stdDev.',
  );
  invalid(
    () => strategy.detect([], [0, 0]),
    "Data series is empty. Can't calculate mean/ stdDev.",
  );
  invalid(
    () => strategy.detect(batch, [2, 1]),
    "The start of the interval can't be larger than the end.",
  );
});

const strict = { lowerDeviationFactor: 1.5, upperDeviationFactor: 1.5 };
const strategy = new OnlineNormalStrategy({ ...strict, ignoreStartPercentage: 0.2 });

test('online: anomalies in the series and in an interval', () => {
  const wide = new OnlineNormalStrategy({
    lowerDeviationFactor: 3.5,
    upperDeviationFactor: 3.5,
    ignoreStartPercentage: 0.2,
  });
  assert.deepEqual(found(wide.detect(online)), positions(online, 20, 30));
  assert.deepEqual(found(strategy.detect(online, [25, 31])), positions(online, 25, 30));
  assert.deepEqual(strategy.detect([]), []);
});

test('online: only one factor', () => {
  const upper = new OnlineNormalStrategy({ ...strict, lowerDeviationFactor: null });
  assert.deepEqual(found(upper.detect(online)), positions(online, 20, 30, 2));
  const lower = new OnlineNormalStrategy({ ...strict, upperDeviationFactor: null });
  assert.deepEqual(found(lower.detect(online)), positions(online, 21, 29, 2));
  const none = new OnlineNormalStrategy({
    lowerDeviationFactor: Number.MAX_VALUE,
    upperDeviationFactor: Number.MAX_VALUE,
  });
  assert.deepEqual(none.detect(online), []);
});

test('online: judges from the 11th value on, and earlier with a smaller factor', () => {
  const jumpAfter = (length: number) => [...Array(length).fill(5), 100];
  const usual = new OnlineNormalStrategy();
  assert.deepEqual(usual.detect(jumpAfter(9)), []);
  assert.deepEqual(found(usual.detect(jumpAfter(10))), [[10, 100]]);
  const strict = new OnlineNormalStrategy({ upperDeviationFactor: 2 });
  assert.deepEqual(strict.detect(jumpAfter(4)), []);
  assert.deepEqual(found(strict.detect(jumpAfter(5))), [[5, 100]]);
});

test('online: running mean and deviation', () => {
  const data = Array.from({ length: 1000 }, (_, i) => random.nextGaussian() * (5000 / (i + 1)));
  const last = strategy.computeStatsAndAnomalies(data)[999];
  const [mean, deviation] = meanAndDeviation(data);
  assert.equal(last.mean, mean);
  assert.ok(Math.abs(last.stdDev - deviation) < deviation * 0.001);
});

test('online: anomalies count for the mean only if wanted', () => {
  const data = [1, 1, 1, 2, 1, 1, 1];
  const ignoring = strategy.computeStatsAndAnomalies(data)[6];
  assert.deepEqual(ignoring, { mean: 1, stdDev: 0, isAnomaly: false });

  const counting = new OnlineNormalStrategy({
    ...strict,
    ignoreStartPercentage: 0.2,
    ignoreAnomalies: false,
  });
  const last = counting.computeStatsAndAnomalies(data)[6];
  const [mean, deviation] = meanAndDeviation(data);
  assert.equal(last.mean, mean);
  assert.ok(Math.abs(last.stdDev - deviation) < deviation * 0.1);
});

test('online: details', () => {
  const data = [1, 2, 1.5, 1.7, 40, -3, 1.2, 1.4];
  assert.deepEqual(details(new OnlineNormalStrategy(strict).detect(data)), [
    '[OnlineNormalStrategy]: Value 40.0 is not in ' +
      'bounds [-21.525168471757688, 24.62516847175769].',
    '[OnlineNormalStrategy]: Value -3.0 is not in ' +
      'bounds [-1.0323015412612058, 4.132301541261206].',
  ]);
  const everything = new OnlineNormalStrategy({ ...strict, ignoreStartPercentage: 0 });
  assert.deepEqual(details(everything.detect([1, 2, Number.NaN, 1.5])), [
    '[OnlineNormalStrategy]: Value NaN is not in bounds [NaN, NaN].',
  ]);
});

test('online: wrong arguments', () => {
  invalid(
    () => new OnlineNormalStrategy({ lowerDeviationFactor: null, upperDeviationFactor: null }),
    'At least one factor has to be specified.',
  );
  invalid(
    () => new OnlineNormalStrategy({ lowerDeviationFactor: null, upperDeviationFactor: -3 }),
    'Factors cannot be smaller than zero.',
  );
  invalid(
    () => new OnlineNormalStrategy({ lowerDeviationFactor: -3, upperDeviationFactor: null }),
    'Factors cannot be smaller than zero.',
  );
  for (const ignoreStartPercentage of [1.5, -1]) {
    invalid(
      () => new OnlineNormalStrategy({ ignoreStartPercentage }),
      'Percentage of start values to ignore must be in interval [0, 1].',
    );
  }
  invalid(
    () => strategy.detect(online, [2, 1]),
    "The start of the interval can't be larger than the end.",
  );
});
