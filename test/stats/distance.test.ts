import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnalysisRunner, Dataset, Distance, Histogram, KLLSketch } from '../../src/index.ts';
import { Distribution } from '../../src/metrics/distribution.ts';
import { BucketDistribution } from '../../src/metrics/kll.ts';

const { categoricalDistance, numericalDistance, populationStabilityIndex } = Distance;

const counts = (entries: Record<string, number>) => new Map(Object.entries(entries));
const near = (actual: number, expected: number, tolerance = 1e-12) =>
  assert.ok(Math.abs(actual / expected - 1) <= tolerance, `${actual} is not ${expected}`);

const plain = { correctForSampleSize: false } as const;
const chiSquare = { method: 'chi-square' } as const;
const statisticOnly = { method: 'chi-square', result: 'statistic' } as const;
const sketch = (...levels: number[][]) => new BucketDistribution([], [0.64, 4], levels);

test('distance of two sketches', () => {
  const [a, b] = [sketch([1, 2, 3, 4]), sketch([2, 3, 4, 5])];
  assert.equal(numericalDistance(a, b, plain), 0.25);
  assert.equal(numericalDistance(a, b), 0);
});

test('equal totals preserve a one-rank difference at the threshold', () => {
  const values = [3, 1, 2];
  const a = sketch(values);
  const b = sketch([1, 2, 4]);
  assert.equal(numericalDistance(a, b, plain), 1 / 3);
  assert.equal(numericalDistance(b, a, plain), 1 / 3);
  assert.deepEqual(values, [3, 1, 2]);
  assert.equal(numericalDistance(sketch([NaN, -0, 0, NaN]), sketch([0, NaN]), plain), 0);
});

test('distance of two sketches with several levels and repeated values', () => {
  const [a, b] = [sketch([1, 1, 5, 9], [2, 2]), sketch([0, 2, 7], [5], [9])];
  // The shares up to 0, 1, 2, 5, 7 and 9, which stand for one, two or four values each.
  const [first, second] = [[0, 2, 6, 7, 7, 8], [1, 1, 2, 4, 5, 9]];
  const differences = first.map((rank, i) => Math.abs(rank / 8 - second[i] / 9));
  assert.equal(numericalDistance(a, b, plain), Math.max(...differences));
  assert.equal(numericalDistance(b, a, plain), Math.max(...differences));
  assert.equal(numericalDistance(a, a, plain), 0);
  assert.equal(numericalDistance(sketch([1, 2]), sketch([3, 4, 5]), plain), 1);
  assert.ok(Number.isNaN(numericalDistance(a, sketch([]))));
});

test('distances of metrics', async () => {
  const metricsOf = (rows: { city: string; price: number }[]) =>
    AnalysisRunner.onData(Dataset.fromRows(rows))
      .addAnalyzers([new KLLSketch('price'), new Histogram('city')])
      .run();
  const rows = Array.from({ length: 6000 }, (_, i) => ({ city: i % 4 ? 'Rome' : 'Oslo', price: i }));
  const changed = rows.map(({ city }, i) => ({ city: i % 2 ? city : 'Oslo', price: i + 1500 }));
  const [before, after] = [await metricsOf(rows), await metricsOf(changed)];
  const sketches = [after, before].map((context) => context.metric(new KLLSketch('price'))!.get());
  near(numericalDistance(sketches[0], sketches[1], plain), 0.25, 0.05);
  const [now, then] = [after, before].map((context) => context.metric(new Histogram('city'))!.get());
  near(categoricalDistance(now, then, plain), 0.25);
  near(categoricalDistance(now, new Map([['Rome', 3], ['Oslo', 1]]), plain), 0.25);
});

test('l-infinity distance of categories', () => {
  const sample = counts({ a: 10, b: 20, c: 25, d: 10, e: 5 });
  const similar = counts({ a: 11, b: 20, c: 25, d: 10, e: 10 });
  const other = counts({ f: 11, a: 20, c: 25, d: 10, e: 10 });
  assert.equal(categoricalDistance(sample, similar, plain), 0.06015037593984962);
  assert.equal(categoricalDistance(sample, similar), 0);
  assert.equal(categoricalDistance(sample, other, plain), 0.2857142857142857);
  assert.equal(categoricalDistance(sample, other), 0);
});

test('l-infinity distance with a significance level', () => {
  const sample = counts({ a: 207, b: 20, c: 25, d: 14, e: 25, g: 13 });
  const other = counts({ a: 22, b: 20, c: 25, d: 12, e: 13, f: 15 });
  const distance = (alpha: number) =>
    categoricalDistance(sample, other, { method: 'l-infinity', alpha });
  near(distance(0.003), 0.2726338046550349);
  near(distance(0.1), 0.33774199396969184);
});

test('chi-square statistic and p-value', () => {
  const sample = counts({ a: 207, b: 20, c: 25, d: 14, e: 25, g: 13 });
  const other = counts({ a: 223, b: 20, c: 25, d: 12, e: 13, f: 15 });
  near(categoricalDistance(sample, other, statisticOnly), 28.175042782458068);
  near(categoricalDistance(sample, other, chiSquare), 3.3640191298478506e-5, 1e-9);
  sample.delete('g');
  other.delete('f');
  near(categoricalDistance(sample, other, chiSquare), 0.013227994814265176, 1e-11);
  near(
    categoricalDistance(counts({ a: 30 }), counts({ a: 20, b: 20 }), chiSquare),
    4.3204630539861455e-8,
    1e-7,
  );
});

test('chi-square keeps small upper-tail probabilities', () => {
  const sample = counts({ a: 200, b: 0, c: 100 });
  const expected = counts({ a: 100, b: 100, c: 100 });
  // With two degrees of freedom the upper tail at x equals exp(-x / 2).
  assert.equal(categoricalDistance(sample, expected, statisticOnly), 200);
  near(categoricalDistance(sample, expected, chiSquare), Math.exp(-100));
});

test('chi-square joins small categories', () => {
  const statistic = (sample: Record<string, number>, expected: Record<string, number>) =>
    categoricalDistance(counts(sample), counts(expected), statisticOnly);
  near(
    statistic(
      { a: 100, b: 20, c: 25, d: 10, e: 5, f: 2 },
      { a: 100, b: 22, c: 25, d: 5, e: 13, f: 2 },
    ),
    8.789790456457125,
  );
  near(
    statistic({ a: 100, b: 40, c: 30, d: 10 }, { a: 100, b: 40, c: 30, e: 4 }),
    0.38754325259515626,
  );
  near(
    statistic({ a: 100, b: 4, c: 3, d: 27 }, { a: 100, b: 4, c: 3, d: 34 }),
    1.1507901668129925,
  );
  near(
    statistic(
      { a: 100, b: 4, c: 3, d: 27, e: 20, f: 20, g: 20, h: 20 },
      { a: 100, b: 2, c: 1, d: 34, e: 20, f: 20, g: 20, h: 20 },
    ),
    6.827423492761593,
  );
});

test('chi-square breaks ties by the surviving category’s original position', () => {
  const sample = counts({ a: 5, b: 4, c: 1, d: 2, e: 10, f: 10, g: 10, h: 8 });
  const expected = counts({ a: 1, b: 1, c: 2, d: 2, e: 10, f: 10, g: 10, h: 14 });
  // a joins b. Of the three twos, b then joins c and d stays separate.
  near(
    categoricalDistance(sample, expected, { ...statisticOnly, absThresholdYates: 4 }),
    36 / 4 + 36 / 14,
  );
});

test('chi-square applies the two-category threshold after a merge', () => {
  const sample = counts({ a: 1, b: 1, c: 18 });
  const expected = counts({ a: 3, b: 3, c: 14 });
  assert.ok(Number.isNaN(categoricalDistance(sample, expected, chiSquare)));
  near(
    categoricalDistance(sample, expected, { ...statisticOnly, absThresholdCochran: 6 }),
    16 / 6 + 16 / 14,
  );
});

test('chi-square merges thousands of equally small categories', () => {
  const sample = new Map<string, number>();
  const expected = new Map<string, number>();
  for (let i = 0; i < 4096; i++) {
    sample.set(String(i), i % 2 === 0 ? 0 : 2);
    expected.set(String(i), 1);
  }
  assert.equal(categoricalDistance(sample, expected, chiSquare), 1);
});

test('chi-square needs two categories', () => {
  const pValue = (sample: Record<string, number>, expected: Record<string, number>) =>
    categoricalDistance(counts(sample), counts(expected), chiSquare);
  assert.ok(Number.isNaN(pValue({ a: 100, b: 4, c: 3 }, { a: 100, b: 4, c: 3 })));
  assert.ok(Number.isNaN(pValue({ a: 10, b: 20 }, { b: 20 })));
  assert.ok(Number.isNaN(pValue({ a: 15, b: 20 }, { c: 20, d: 20 })));
});

test('population stability index of ten buckets', () => {
  const buckets = (values: number[]) => values.map((count) => ({ count }));
  near(
    populationStabilityIndex(
      buckets([426, 437, 429, 391, 469, 433, 360, 443, 371, 418]),
      buckets([428, 425, 414, 427, 440, 447, 380, 386, 444, 386]),
    ),
    0.007406694184014186,
  );
  const shares = (...counts: number[]) => buckets(counts);
  near(populationStabilityIndex(shares(1, 0, 3), shares(2, 0, 2)), 0.27465307216702745);
  assert.equal(populationStabilityIndex(shares(1, 0, 3), shares(2, 1, 2)), Infinity);
  assert.throws(() => populationStabilityIndex(shares(1), shares(1, 2)), {
    code: 'INVALID_ARGUMENT',
  });
});

test('wrong significance levels', () => {
  for (const alpha of [0, 1, -0.1, Number.NaN]) {
    assert.throws(() => numericalDistance(sketch([1]), sketch([1]), { alpha }), {
      message: 'alpha must be between 0 and 1',
    });
  }
});

test('population stability needs observations in both samples', () => {
  assert.ok(Number.isNaN(populationStabilityIndex([], [])));
  assert.ok(Number.isNaN(populationStabilityIndex([{ count: 0 }], [{ count: 1 }])));
});

test('population stability preserves a one-count change in equally sized samples', () => {
  const n = 1e15;
  const actual = [{ count: n + 1 }, { count: n - 1 }];
  const expected = [{ count: n }, { count: n }];
  near(populationStabilityIndex(actual, expected), 1e-30);
  near(populationStabilityIndex(expected, actual), 1e-30);
});

test('the largest category difference can be absent from either sample', () => {
  const a = counts({ x: 1, y: 1 });
  const b = counts({ x: 1, y: 1, z: 8 });
  assert.equal(categoricalDistance(a, b, plain), 0.8);
  assert.equal(categoricalDistance(b, a, plain), 0.8);
});

test('the smallest positive alpha still detects disjoint samples', () => {
  const a = counts({ a: 1_000_000 });
  const b = counts({ b: 1_000_000 });
  near(categoricalDistance(a, b, { alpha: Number.MIN_VALUE }), 0.9727028715960462);
});

test('weighted ranks group signed zeros and repeated NaNs across levels', () => {
  const a = sketch([-0, NaN], [0, NaN]);
  const b = sketch([0, 0, 0, NaN, NaN, NaN]);
  assert.equal(numericalDistance(a, b, plain), 0);
  assert.equal(numericalDistance(a, sketch([0]), plain), 0.5);
});

test('categorical distance preserves one-count changes in equally sized samples', () => {
  const sample = counts({ a: 5e14 + 1, b: 5e14 - 1 });
  const expected = counts({ a: 5e14, b: 5e14 });
  assert.equal(categoricalDistance(sample, expected, plain), 1e-15);
});

test('chi-square keeps exact counts at the two-category threshold', () => {
  const histogram = new Distribution({
    a: { absolute: 10, ratio: 10 / 77 },
    b: { absolute: 67, ratio: 67 / 77 },
  }, 2);
  assert.equal(categoricalDistance(histogram, histogram, chiSquare), 1);
  assert.equal(categoricalDistance(counts({ a: 10, b: 67 }), histogram, statisticOnly), 0);
  assert.equal(categoricalDistance(histogram, counts({ a: 10, b: 67 }), chiSquare), 1);
});

test('numerical distance preserves one-count changes in equally sized sketches', () => {
  const levels = Array.from({ length: 50 }, (): number[] => []);
  const a = sketch([1, 2, 2], ...levels, [1, 1, 1]);
  const b = sketch([1, 1, 2], ...levels, [1, 1, 1]);
  assert.equal(numericalDistance(a, b, plain), 1 / (3 * 2 ** 51 + 3));
});

test('sample size correction handles large finite totals', () => {
  const large = counts({ a: 1e308 });
  near(categoricalDistance(large, counts({ b: 100 })), 0.82);
  assert.equal(categoricalDistance(large, counts({ b: 1e308 })), 1);
});

test('empty categories still validate alpha', () => {
  const sample = counts({ a: 1 });
  assert.ok(Number.isNaN(categoricalDistance(sample, counts({}))));
  assert.ok(Number.isNaN(categoricalDistance(counts({}), sample, plain)));
  assert.throws(() => categoricalDistance(sample, counts({}), { alpha: 0 }), /alpha/);
});

test('chi-square keeps scaled counts at the Cochran threshold', () => {
  const sample = counts({ a: 10, b: 67, extra: 500 });
  const expected = counts({ a: 20, b: 134 });
  assert.equal(categoricalDistance(sample, expected, statisticOnly), 0);
  assert.equal(categoricalDistance(sample, expected, chiSquare), 1);
  assert.ok(Number.isNaN(categoricalDistance(sample, counts({ a: 19, b: 135 }), chiSquare)));
});

test('chi-square scales large reference counts without crossing merge thresholds', () => {
  const scale = 1e14;
  const sample = counts({ a: 10, b: 67 });
  const expected = counts({ a: 10 * scale, b: 67 * scale });
  assert.equal(categoricalDistance(sample, expected, statisticOnly), 0);
  assert.equal(categoricalDistance(sample, expected, chiSquare), 1);

  const observed = counts({ a: 6, b: 29, c: 42 });
  const reference = counts({ a: 5 * scale, b: 30 * scale, c: 42 * scale });
  near(categoricalDistance(observed, reference, statisticOnly), 1 / 5 + 1 / 30);
});
