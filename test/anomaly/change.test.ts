import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AbsoluteChangeStrategy, RelativeRateOfChangeStrategy } from '../../src/anomaly/index.ts';
import { found, invalid, positions } from './expect.ts';

const series = (odd: (i: number) => number) =>
  Array.from({ length: 51 }, (_, i) => (i < 20 || i > 30 ? 1 : i % 2 === 0 ? i : odd(i)));

const near = (actual: number[], expected: number[]) => {
  assert.equal(actual.length, expected.length);
  actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) < 1e-9, `${v} ${expected[i]}`));
};

const absolute = new AbsoluteChangeStrategy({ maxRateDecrease: -2, maxRateIncrease: 2 });
const swinging = series((i) => -i);

test('absolute change: anomalies in the series and in an interval', () => {
  assert.deepEqual(found(absolute.detect(swinging)), positions(swinging, 20, 31));
  assert.deepEqual(found(absolute.detect(swinging, [25, 50])), positions(swinging, 25, 31));
  assert.deepEqual(absolute.detect([]), []);
});

test('absolute change: only one limit', () => {
  const increase = new AbsoluteChangeStrategy({ maxRateIncrease: 1 });
  assert.deepEqual(found(increase.detect(swinging)), positions(swinging, 20, 30, 2));
  const decrease = new AbsoluteChangeStrategy({ maxRateDecrease: -1 });
  assert.deepEqual(found(decrease.detect(swinging)), positions(swinging, 21, 31, 2));
  const none = new AbsoluteChangeStrategy({
    maxRateDecrease: -Number.MAX_VALUE,
    maxRateIncrease: Number.MAX_VALUE,
  });
  assert.deepEqual(none.detect(swinging), []);
});

test('absolute change: differences of higher orders', () => {
  const data = [1, 2, 4, 1, 2, 8];
  assert.deepEqual(absolute.diff(data, 0), data);
  assert.deepEqual(absolute.diff(data, 1), [1, 2, -3, 1, 6]);
  assert.deepEqual(absolute.diff(data, 2), [1, -5, 4, 5]);
  assert.deepEqual(absolute.diff(data, 7), []);
  near(absolute.diff([1, 5, -10, 3, 100, 0.01, 0.0065], 3), [47, 56, -280.99, 296.9765]);
});

test('absolute change: positions with higher orders', () => {
  const data = [0, 1, 3, 6, 18, 72];
  const second = new AbsoluteChangeStrategy({ maxRateIncrease: 8, order: 2 });
  assert.deepEqual(found(second.detect(data)), [[4, 18], [5, 72]]);
  assert.deepEqual(found(second.detect(data, [5, 6])), [[5, 72]]);
});

test('absolute change: order 0 compares the values themselves', () => {
  const plain = new AbsoluteChangeStrategy({ maxRateDecrease: -2, maxRateIncrease: 2, order: 0 });
  assert.deepEqual(found(plain.detect([1, -1, 4, -7])), [[2, 4], [3, -7]]);
  assert.deepEqual(found(absolute.detect([1, -1, 4, -7])), [[2, 4], [3, -7]]);
});

test('absolute change: details', () => {
  const second = new AbsoluteChangeStrategy({
    maxRateDecrease: -2,
    maxRateIncrease: 2,
    order: 2,
  });
  const details = (s: AbsoluteChangeStrategy, data: number[]) =>
    s.detect(data).map(([, { detail }]) => detail);
  assert.deepEqual(details(second, [1, 2, 4, 1, 2, 8]), [
    '[AbsoluteChangeStrategy]: Change of -5.0 is not in bounds [-2.0, 2.0]. Order=2',
    '[AbsoluteChangeStrategy]: Change of 4.0 is not in bounds [-2.0, 2.0]. Order=2',
    '[AbsoluteChangeStrategy]: Change of 5.0 is not in bounds [-2.0, 2.0]. Order=2',
  ]);
  assert.deepEqual(
    details(new AbsoluteChangeStrategy({ maxRateIncrease: 0.05 }), [0.1, 0.3, 0.2]),
    [
      '[AbsoluteChangeStrategy]: Change of 0.19999999999999998 is not in bounds ' +
        '[-1.7976931348623157E308, 0.05]. Order=1',
    ],
  );
});

test('absolute change: wrong arguments', () => {
  invalid(
    () => new AbsoluteChangeStrategy({ maxRateDecrease: -2, maxRateIncrease: -3 }),
    'The maximal rate of increase has to be bigger than the maximal rate of decrease.',
  );
  invalid(
    () => new AbsoluteChangeStrategy({}),
    'At least one of the two limits (maxRateDecrease or maxRateIncrease) has to be specified.',
  );
  invalid(
    () => new AbsoluteChangeStrategy({ maxRateIncrease: 1, order: -1 }),
    'Order of derivative cannot be negative.',
  );
  invalid(
    () => absolute.detect(swinging, [2, 1]),
    'The start of the interval cannot be larger than the end.',
  );
});

const relative = new RelativeRateOfChangeStrategy({ maxRateDecrease: 0.5, maxRateIncrease: 2 });
const jumping = series(() => 1);

test('relative change: anomalies in the series and in an interval', () => {
  assert.deepEqual(found(relative.detect(jumping)), positions(jumping, 20, 31));
  assert.deepEqual(found(relative.detect(jumping, [25, 50])), positions(jumping, 25, 31));
  assert.deepEqual(relative.detect([]), []);
});

test('relative change: only one limit', () => {
  const increase = new RelativeRateOfChangeStrategy({ maxRateIncrease: 1 });
  assert.deepEqual(found(increase.detect(jumping)), positions(jumping, 20, 30, 2));
  const decrease = new RelativeRateOfChangeStrategy({ maxRateDecrease: 0.5 });
  assert.deepEqual(found(decrease.detect(jumping)), positions(jumping, 21, 31, 2));
  const none = new RelativeRateOfChangeStrategy({
    maxRateDecrease: -Number.MAX_VALUE,
    maxRateIncrease: Number.MAX_VALUE,
  });
  assert.deepEqual(none.detect(jumping), []);
});

test('relative change: ratios of higher orders', () => {
  const data = [1, 2, 4, 1, 2, 8];
  assert.deepEqual(relative.diff(data, 1), [2, 2, 0.25, 2, 4]);
  assert.deepEqual(relative.diff(data, 2), [4, 0.5, 0.5, 8]);
  assert.deepEqual(relative.diff([1, 5, -10, 3, 100, 0.01, 0.006], 3), [3, 20, -0.001, 0.002]);
});

test('relative change: positions with higher orders', () => {
  const data = [0, 1, 3, 6, 18, 72];
  const second = new RelativeRateOfChangeStrategy({ maxRateIncrease: 8, order: 2 });
  assert.deepEqual(found(second.detect(data)), [[2, 3], [5, 72]]);
  assert.deepEqual(found(second.detect(data, [5, 6])), [[5, 72]]);
});

test('relative change: details and division by zero', () => {
  const tight = new RelativeRateOfChangeStrategy({ maxRateDecrease: 0.9, maxRateIncrease: 1.1 });
  const name = '[RelativeRateOfChangeStrategy]';
  assert.deepEqual(
    tight.detect([0, 3, 3, 1, 0, 0]).map(([i, { detail }]) => [i, detail]),
    [
      [1, `${name}: Change of Infinity is not in bounds [0.9, 1.1]. Order=1`],
      [3, `${name}: Change of 0.3333333333333333 is not in bounds [0.9, 1.1]. Order=1`],
      [4, `${name}: Change of 0.0 is not in bounds [0.9, 1.1]. Order=1`],
    ],
  );
});

test('relative change: wrong arguments', () => {
  invalid(
    () => new RelativeRateOfChangeStrategy({ maxRateDecrease: -2, maxRateIncrease: -3 }),
    'The maximal rate of increase has to be bigger than the maximal rate of decrease.',
  );
  invalid(
    () => new RelativeRateOfChangeStrategy({}),
    'At least one of the two limits (maxRateDecrease or maxRateIncrease) has to be specified.',
  );
  invalid(
    () => new RelativeRateOfChangeStrategy({ maxRateIncrease: 1, order: 0 }),
    'The order of a relative change has to be at least 1.',
  );
  invalid(() => relative.diff([1, 2], 0), 'Order of diff cannot be zero or negative');
});

test('changes: a series that is shorter than the order has none', () => {
  const options = { maxRateIncrease: 1, order: 3 };
  for (const Strategy of [AbsoluteChangeStrategy, RelativeRateOfChangeStrategy]) {
    assert.deepEqual(new Strategy(options).detect([1, 9]), []);
    assert.deepEqual(new Strategy(options).detect([1, 9], [1, 2]), []);
  }
});

test('changes: direct differences require integer orders', () => {
  for (const strategy of [absolute, relative]) {
    for (const order of [1.5, Infinity]) {
      invalid(() => strategy.diff([1, 2, 4], order), 'Order of diff has to be an integer.');
    }
  }
});

test('changes: fractional interval bounds select whole positions', () => {
  const data = [1, 10, 100, 1000];
  const strategy = new RelativeRateOfChangeStrategy({ maxRateIncrease: 2 });
  for (const check of [absolute, strategy]) {
    assert.deepEqual(found(check.detect(data, [1.5, 2.5])), [[2, 100]]);
  }
});

test('higher differences match diff over fractional intervals, including custom overrides', () => {
  class Custom extends AbsoluteChangeStrategy {
    override diff(data: readonly number[], order: number) {
      return super.diff(data, order).map((value) => -value);
    }
  }
  const data = [1, 2, 5, 10, 30, 70, 42, 18];
  for (const Strategy of [AbsoluteChangeStrategy, Custom]) {
    for (const order of [2, 3, 4]) {
      const strategy = new Strategy({ order, maxRateIncrease: 0 });
      const expected = strategy.diff(data, order).flatMap((value, i) => {
        const index = i + order;
        return value > 0 && index >= 3.5 && index < 6.5 ? [[index, data[index]]] : [];
      });
      assert.deepEqual(found(strategy.detect(data, [3.5, 6.5])), expected);
    }
  }
});

test('changes: only configured limits flag infinite changes', () => {
  const max = Number.MAX_VALUE;
  for (const Strategy of [AbsoluteChangeStrategy, RelativeRateOfChangeStrategy]) {
    const up = Strategy === AbsoluteChangeStrategy ? [-max, max] : [0, 5];
    const down = Strategy === AbsoluteChangeStrategy ? [max, -max] : [0, -5];
    const lower = new Strategy({ maxRateDecrease: -max });
    const upper = new Strategy({ maxRateIncrease: max });
    assert.deepEqual(lower.detect(up), []);
    assert.deepEqual(upper.detect(down), []);
    assert.equal(lower.detect(down).length, 1);
    assert.equal(upper.detect(up).length, 1);
  }
  assert.deepEqual(relative.diff([0, 0, 5, 0, -5], 1), [NaN, Infinity, 0, -Infinity]);
  assert.deepEqual(relative.diff([1, 2], 3), []);
});
