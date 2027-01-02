import assert from 'node:assert/strict';
import test from 'node:test';
import { AnomalyDetector, HoltWinters } from '../src/anomaly/index.ts';

const detector = new AnomalyDetector(new HoltWinters({ seriesPeriodicity: 2 }));
const history = [2, 4, 1, 3].map((time) => ({ time, value: 10 }));

test('a missing new measurement has no anomaly even with a seasonal strategy', () => {
  assert.deepEqual(detector.isNewPointAnomalous(history, { time: 5 }), { anomalies: [] });
});

test('missing measurements still require valid timestamps and a newer point', () => {
  const points = [...history, { time: 6 }];
  assert.throws(() => detector.isNewPointAnomalous(points, { time: 5 }), /history range \(1 - 6\)/);
  assert.throws(() => detector.isNewPointAnomalous(history, { time: 4 }), /history range/);
  assert.throws(() => detector.isNewPointAnomalous([{ time: NaN }], { time: 5 }), /NaN/);
  assert.throws(() => detector.isNewPointAnomalous([], { time: 5 }), /empty/);
});

test('a measured zero is evaluated against chronological history', () => {
  const probe = new AnomalyDetector({
    detect(values, interval) {
      assert.deepEqual(values, [1, 2, 3, 4, 0]);
      assert.deepEqual(interval, [4, 5]);
      return [[4, { confidence: 1 }]];
    },
  });
  const points = history.map(({ time }) => ({ time, value: time }));
  const result = probe.isNewPointAnomalous(points, { time: 5, value: 0 });
  assert.deepEqual(result.anomalies, [[5, { confidence: 1 }]]);
});
