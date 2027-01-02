import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Anomaly, DataPoint, SearchInterval } from '../../src/anomaly/index.ts';
import { AnomalyDetector, SimpleThresholdStrategy } from '../../src/anomaly/index.ts';
import { found, invalid } from './expect.ts';

const points = (pairs: [time: number, value?: number][]): DataPoint[] =>
  pairs.map(([time, value]) => ({ time, value }));

/** A strategy that expects certain arguments and flags the given positions. */
function detectorFor(values: number[], interval: SearchInterval, flagged: number[]) {
  return new AnomalyDetector({
    detect(dataSeries, searchInterval) {
      assert.deepEqual([dataSeries, searchInterval], [values, interval]);
      return flagged.map((i): [number, Anomaly] => [i, { value: values[i], confidence: 1 }]);
    },
  });
}

const data = points([[0, -1], [1, 2], [2, 3], [3, 0.5]]);

test('detector: missing values are left out', () => {
  const detector = detectorFor([1, 2, 1], [0, 3], [1]);
  const series = points([[0, 1], [1, 2], [2], [3, 1]]);
  assert.deepEqual(detector.detectAnomaliesInHistory(series, [0, 4]), {
    anomalies: [[1, { value: 2, confidence: 1 }]],
  });
});

test('detector: only times in the interval', () => {
  const { anomalies } = detectorFor([-1, 2, 3, 0.5], [2, 4], [2])
    .detectAnomaliesInHistory(data, [2, 4]);
  assert.deepEqual(found(anomalies), [[2, 3]]);
  invalid(
    () => detectorFor([], [0, 0], []).detectAnomaliesInHistory(data, [4, 2]),
    'The first interval element has to be smaller or equal to the last.',
  );
});

test('detector: ordered values with gaps', () => {
  const series = points(Array.from({ length: 10 }, (_, i) => [(i + 1) * 200, 5]));
  const { anomalies } = detectorFor(Array(10).fill(5), [0, 2], [0, 1])
    .detectAnomaliesInHistory(series, [200, 401]);
  assert.deepEqual(found(anomalies), [[200, 5], [400, 5]]);
});

test('detector: unordered values', () => {
  const gaps = points([[10, -1], [25, 2], [11, 3], [0, 0.5]]);
  const withGaps = detectorFor([0.5, -1, 3, 2], [0, 4], [1, 2, 3]).detectAnomaliesInHistory(gaps);
  assert.deepEqual(found(withGaps.anomalies), [[10, -1], [11, 3], [25, 2]]);

  const threshold = new SimpleThresholdStrategy({ lowerBound: -0.5, upperBound: 1 });
  const real = new AnomalyDetector(threshold).detectAnomaliesInHistory(gaps);
  assert.deepEqual(found(real.anomalies), [[10, -1], [11, 3], [25, 2]]);

  const close = points([[1, -1], [3, 2], [2, 3], [0, 0.5]]);
  const { anomalies } = detectorFor([0.5, -1, 3, 2], [0, 4], [1, 2, 3])
    .detectAnomaliesInHistory(close);
  assert.deepEqual(found(anomalies), [[1, -1], [2, 3], [3, 2]]);
});

test('detector: a new point', () => {
  const detector = detectorFor([-1, 2, 3, 0.5, 7], [4, 5], [4]);
  const { anomalies } = detector.isNewPointAnomalous(data.toReversed(), { time: 9, value: 7 });
  assert.deepEqual(found(anomalies), [[9, 7]]);
  const missing = detectorFor([-1, 2, 3, 0.5], [4, 4], []);
  assert.deepEqual(missing.isNewPointAnomalous(data, { time: 9 }), { anomalies: [] });
});

test('detector: appending a point preserves equal-time order and the input history', () => {
  const history = Object.freeze(points([[2, 4], [1], [2, 3], [0, 5]]));
  const detector = detectorFor([5, 4, 3, 9], [3, 4], [3]);
  const { anomalies } = detector.isNewPointAnomalous(history, { time: 3, value: 9 });
  assert.deepEqual(found(anomalies), [[3, 9]]);
  assert.deepEqual(history.map((point) => point.time), [2, 1, 2, 0]);
});

test('detector: a new point needs an older history', () => {
  const detector = new AnomalyDetector(new SimpleThresholdStrategy({ upperBound: 1 }));
  invalid(
    () => detector.isNewPointAnomalous([], { time: 1, value: 1 }),
    'historicalDataPoints must not be empty!',
  );
  invalid(
    () => detector.isNewPointAnomalous(data, { time: 3, value: 1 }),
    "Can't decide which range to use for anomaly detection. New data point with time 3 " +
      'is in history range (0 - 3)!',
  );
});

test('detector: rejects NaN timestamps before sorting or appending', () => {
  const detector = detectorFor([], [0, 0], []);
  const history = points([[3, 3], [NaN, 0], [1, 1], [2, 2]]);
  const message = 'Timestamp cannot be NaN.';
  invalid(() => detector.detectAnomaliesInHistory(history, [1, 3]), message);
  invalid(() => detector.isNewPointAnomalous(history, { time: 4 }), message);
  invalid(() => detector.isNewPointAnomalous(points([[1, 1]]), { time: NaN }), message);
});

test('detector: an infinite timestamp is included unless excluded by an explicit end', () => {
  const detector = new AnomalyDetector(new SimpleThresholdStrategy({ upperBound: 1 }));
  const history = points([[1, 0], [2]]);
  const next = { time: Infinity, value: 7 };
  const all = [...history, next];
  assert.deepEqual(found(detector.isNewPointAnomalous(history, next).anomalies), [[Infinity, 7]]);
  assert.deepEqual(found(detector.detectAnomaliesInHistory(all).anomalies), [[Infinity, 7]]);
  assert.deepEqual(detector.detectAnomaliesInHistory(all, [0, Infinity]).anomalies, []);
});

test('detector: trailing missing values do not extend the history or search interval', () => {
  const history = points([[1, 4], [2, 5], [3], [4]]);
  detectorFor([4, 5], [1, 2], []).detectAnomaliesInHistory(history, [2, 5]);
  detectorFor([4, 5], [0, 2], []).detectAnomaliesInHistory(history);
});
