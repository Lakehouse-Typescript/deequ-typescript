import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KllSketch } from '../../src/stats/kll.ts';
import { JavaRandom } from '../anomaly/java-random.ts';

const LENGTH = 1_000_000;

function assertRanks(sketch: KllSketch, k: number, length: number): void {
  const epsilon = 100 / k;
  const step = Math.ceil(Math.max(epsilon * 0.2 * length, 1));
  for (let value = 1; value < length; value += step) {
    assert.ok(Math.abs(sketch.rank(value) - value) < epsilon * length, `rank of ${value}`);
  }
}

for (const k of [100, 1000, 50000]) {
  test(`ranks of values from both ends, sketch size ${k}`, () => {
    const sketch = new KllSketch(k);
    for (let i = 1; i <= LENGTH / 2; i++) {
      sketch.add(i);
      sketch.add(LENGTH + 1 - i);
    }
    assertRanks(sketch, k, LENGTH);
  });

  test(`ranks of shuffled values, sketch size ${k}`, () => {
    const values = Array.from({ length: LENGTH - 1 }, (_, i) => i + 1);
    const sketch = new KllSketch(k);
    new JavaRandom(1).shuffle(values).forEach((value) => sketch.add(value));
    assertRanks(sketch, k, LENGTH);
  });

  test(`ranks after merging ten parts, sketch size ${k}`, () => {
    const part = LENGTH / 10;
    let merged = new KllSketch(k);
    for (let n = 0; n < 10; n++) {
      const sketch = new KllSketch(k);
      for (let i = 1; i <= part / 2; i++) {
        sketch.add(i + n * part);
        sketch.add(n * part + part + 1 - i);
      }
      merged = merged.merge(sketch);
    }
    assertRanks(merged, k, LENGTH);
  });
}

test('repeated values count every time', () => {
  const sketch = new KllSketch(4);
  [1, 1, 2].forEach((value) => sketch.add(value));
  assert.deepEqual([...sketch.rankMap()], [
    [1, 2],
    [2, 3],
  ]);
  assert.deepEqual(sketch.cdf(), [
    [1, 2 / 3],
    [2, 1],
  ]);
});

test('the highest rank is the number of values', () => {
  const sketch = new KllSketch(4);
  [3, 3, 3, 7, 7, 9].forEach((value) => sketch.add(value));
  assert.equal([...sketch.rankMap().values()].at(-1), 6);
});

test('ranks, shares and quantiles of repeated values agree', () => {
  const sketch = new KllSketch(256);
  for (let i = 0; i < 1000; i++) {
    sketch.add(i % 10);
  }
  assert.equal(sketch.rankMap().get(9), 1000);
  assert.ok(Math.abs(new Map(sketch.cdf()).get(4)! - 0.5) <= 0.01);
  assert.deepEqual(sketch.quantiles(4), [2, 5, 7]);
});
