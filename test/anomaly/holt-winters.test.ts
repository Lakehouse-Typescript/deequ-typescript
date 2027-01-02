import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HoltWintersOptions } from '../../src/anomaly/index.ts';
import { HoltWinters } from '../../src/anomaly/index.ts';
import { fitSmoothing } from '../../src/anomaly/holt-winters.ts';
import { found, invalid } from './expect.ts';
import { JavaRandom } from './java-random.ts';

const random = new JavaRandom(42);
const week = [1, 1, 1.2, 1.3, 1.5, 2.1, 1.9];
const twoWeeks = [...week, ...week].map((value) => value + random.nextGaussian());
const weekly = new HoltWinters({ metricsInterval: 'daily', seriesSeasonality: 'weekly' });

// Four years of milk production per cow and of car sales in Quebec, and a week of traffic.
const milkProduction = [
  589, 561, 640, 656, 727, 697, 640, 599, 568, 577, 553, 582,
  600, 566, 653, 673, 742, 716, 660, 617, 583, 587, 565, 598,
  628, 618, 688, 705, 770, 736, 678, 639, 604, 611, 594, 634,
  658, 622, 709, 722, 782, 756, 702, 653, 615, 621, 602, 635,
];
const carSales = [
  6550, 8728, 12026, 14395, 14587, 13791, 9498, 8251, 7049, 9545, 9364, 8456,
  7237, 9374, 11837, 13784, 15926, 13821, 11143, 7975, 7610, 10015, 12759, 8816,
  10677, 10947, 15200, 17010, 20900, 16205, 12143, 8997, 5568, 11474, 12256, 10583,
  10862, 10965, 14405, 20379, 20128, 17816, 12268, 8642, 7962, 13932, 15936, 12628,
];
const hourlyTraffic = [
  15, 13, 10, 7, 9, 6, 9, 8, 11, 12, 15, 17, 16, 15, 16, 12, 12, 16, 17, 20, 17, 19, 20, 15,
  14, 12, 14, 12, 12, 11, 13, 14, 12, 22, 32, 31, 35, 26, 34, 30, 27, 27, 24, 26, 29, 32, 30, 27,
  21, 18, 19, 13, 11, 11, 11, 14, 15, 29, 33, 32, 32, 29, 27, 26, 28, 26, 25, 29, 26, 24, 25, 20,
  18, 18, 13, 13, 10, 12, 13, 11, 13, 22, 26, 27, 31, 24, 23, 26, 26, 24, 23, 25, 26, 24, 26, 24,
  19, 20, 18, 13, 13, 9, 12, 12, 15, 16, 23, 24, 25, 24, 26, 22, 20, 20, 22, 26, 22, 21, 21, 21,
  16, 18, 19, 14, 12, 13, 14, 14, 13, 20, 22, 26, 26, 21, 23, 23, 19, 19, 20, 24, 18, 19, 16, 17,
  16, 16, 10, 9, 8, 7, 9, 8, 12, 13, 17, 14, 14, 14, 14, 11, 15, 13, 12, 17, 18, 17, 16, 15,
];

test('Holt-Winters: wrong intervals and too little data', () => {
  const everything = [0, 2 ** 31 - 1] as const;
  invalid(() => weekly.detect(twoWeeks, [1, 1]), 'Start must be before end');
  invalid(() => weekly.detect([], everything), 'Provided data series is empty');
  invalid(
    () => weekly.detect(twoWeeks, [-2, -1]),
    'The search interval needs to be strictly positive',
  );
  const tooFew = 'Need at least two full cycles of data to estimate model';
  invalid(() => weekly.detect([1, 2, 3], everything), tooFew);
  invalid(() => weekly.detect(twoWeeks, everything), tooFew);
  invalid(
    // @ts-expect-error the interval is missing
    () => weekly.detect([...twoWeeks, ...twoWeeks]),
    'HoltWinters needs a search interval, because it learns from the values before it.',
  );
});

test('Holt-Winters: no anomalies', () => {
  assert.deepEqual(weekly.detect(twoWeeks, [100, 110]), []);
  assert.deepEqual(weekly.detect([...twoWeeks, twoWeeks[0]], [14, 15]), []);
  assert.deepEqual(weekly.detect([...twoWeeks, ...twoWeeks], [26, Infinity]), []);
  assert.deepEqual(weekly.detect(Array(21).fill(1), [14, Infinity]), []);
});

test('Holt-Winters: rounding errors of a perfect fit are no anomalies', () => {
  for (const value of [0.04, 0.9, 0.97, 1e9 / 3]) {
    assert.deepEqual(weekly.detect(Array(22).fill(value), [21, 22]), []);
  }
  const days = [0.12, 0.34, 0, 0.71, 0.29, 0.57, 0.93];
  for (let i = 0; i < 7; i++) {
    const series = Array.from({ length: 29 }, (_, t) => days[(t + i) % 7]);
    assert.deepEqual(weekly.detect(series, [28, 29]), []);
    const moved = series.with(28, series[28] + 0.001);
    assert.deepEqual(found(weekly.detect(moved, [28, 29])), [[28, moved[28]]]);
  }
});

test('Holt-Winters: exact trend and seasonality', () => {
  const line = Array.from({ length: 48 }, (_, t) => t);
  assert.deepEqual(weekly.detect(line, [36, Infinity]), []);
  const wave = line.map((t) => Math.sin(((2 * Math.PI) / 7) * t) + t);
  assert.deepEqual(weekly.detect(wave, [36, Infinity]), []);
});

test('Holt-Winters: single anomalies', () => {
  assert.deepEqual(weekly.detect([...twoWeeks, 0], [14, Infinity]), [
    [
      14,
      {
        value: 0,
        confidence: 1,
        detail: 'Forecasted 2.5082903489184347 for observed value 0.0',
      },
    ],
  ]);
  const constant = [...Array(20).fill(1), 0];
  assert.deepEqual(found(weekly.detect(constant, [14, Infinity])), [[20, 0]]);
  const training = [0, 1, 1, 1, 1, 1, 1, 0, 1, 1, 1, 1, 1, 1];
  const wrong = [...training, 1, 1, 1, 1, 1, 1, 1];
  assert.deepEqual(found(weekly.detect(wrong, [14, 21])), [[14, 1]]);
});

test('Holt-Winters: monthly data', () => {
  const forecasts = (options: HoltWintersOptions, series: number[]) =>
    new HoltWinters(options)
      .detect(series, [36, 48])
      .map(([i, { detail }]) => [i, Number(detail?.split(' ')[1])]);
  const yearly = { metricsInterval: 'monthly', seriesSeasonality: 'yearly' } as const;
  const milk = [
    [36, 642.1875],
    [38, 695.5625],
    [39, 712.75],
    [44, 630.6875],
    [45, 640.875],
    [46, 618.0625],
    [47, 648.25],
  ];
  assert.deepEqual(forecasts(yearly, milkProduction), milk);
  assert.deepEqual(forecasts({ seriesPeriodicity: 12 }, milkProduction), milk);
  assert.deepEqual(forecasts(yearly, carSales), [
    [39, 16414.247363785442],
    [41, 15144.056203501606],
    [46, 13344.463222169843],
  ]);
});

test('Holt-Winters: hourly data', () => {
  const daily = new HoltWinters({ metricsInterval: 'hourly', seriesSeasonality: 'daily' });
  assert.deepEqual(
    daily.detect(hourlyTraffic, [144, 168]).map(([i, { detail }]) => [i, detail]),
    [
      [155, 'Forecasted 19.413321338044753 for observed value 14.0'],
      [156, 'Forecasted 18.835449262999603 for observed value 14.0'],
    ],
  );
});

test('Holt-Winters: parameters are those of Breeze', () => {
  const fit = (series: number[], periodicity: number) =>
    Object.values(fitSmoothing(series, periodicity)).map((v) => v + 0);
  assert.deepEqual(fit([...twoWeeks, ...twoWeeks].slice(0, 26), 7), [0, 0, 0.3207387362940081]);
  assert.deepEqual(fit(milkProduction.slice(0, 36), 12), [1, 0, 0]);
  assert.deepEqual(fit(carSales.slice(0, 36), 12), [0.2941676462359369, 0, 0.6764544488690419]);
  assert.deepEqual(
    fit(hourlyTraffic.slice(0, 144), 24),
    [0.6997583336221433, 0.010799792633511739, 0.21640930642821088],
  );
  const line = Array.from({ length: 36 }, (_, t) => t);
  assert.deepEqual(fit(line, 7), [0.3647032823237039, 0, 0.6403891055621581]);
});

test('Holt-Winters: a series on which Breeze fails', () => {
  const series = [10, 13, 15, 12, 11, 8, 9, 11, 13, 13, 12, 11, 10, 9, 13, 13, 15, 13, 11, 7, 9];
  assert.deepEqual(found(weekly.detect([...series, 11, 30], [21, 23])), [[22, 30]]);
});

test('Holt-Winters: values that cannot be fitted', () => {
  const series = [...twoWeeks, 1];
  for (const value of [Number.NaN, Infinity, 1e200]) {
    assert.throws(() => weekly.detect(series.with(3, value), [14, 15]), {
      code: 'INVALID_DATA',
      message: 'Cannot estimate the model: the series has missing, infinite or too large values.',
    });
  }
});

test('Holt-Winters: periodicity', () => {
  assert.equal(weekly.seriesPeriodicity, 7);
  invalid(
    () => new HoltWinters({ seriesPeriodicity: 0 }),
    'The periodicity of the series has to be a positive integer.',
  );
  invalid(
    // @ts-expect-error only some pairs make sense
    () => new HoltWinters({ metricsInterval: 'hourly', seriesSeasonality: 'weekly' }),
    'The interval hourly and the seasonality weekly do not go together. ' +
      'Use seriesPeriodicity for other cycles.',
  );
});

test('Holt-Winters: fractional bounds keep the full training prefix and integer positions', () => {
  const data = [...Array(15).fill(1), 100];
  assert.deepEqual(found(weekly.detect(data, [14.5, 15.5])), [[15, 100]]);
  assert.deepEqual(weekly.detect(data, [14.5, 15]), []);
});
