import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Objective } from '../../src/anomaly/lbfgsb.ts';
import { minimizeWithinBounds } from '../../src/anomaly/lbfgsb.ts';

function reaches(actual: Float64Array, expected: number[]) {
  assert.equal(actual.length, expected.length);
  actual.forEach((v, i) =>
    assert.ok(Math.abs(v - expected[i]) < 1e-3, `${v} is not ${expected[i]}`),
  );
}

const bowl: Objective = ([x, y]) => (x - 2) ** 2 + 3 * (y + 1) ** 2 + x * y;
const valley: Objective = ([x, y]) => (1 - x) ** 2 + 100 * (y - x * x) ** 2;

test('a minimum inside the bounds', () => {
  reaches(minimizeWithinBounds(bowl, [0, 0], [-9, -9], [9, 9]), [30 / 11, -16 / 11]);
  reaches(minimizeWithinBounds(valley, [-1.2, 1], [-5, -5], [5, 5]), [1, 1]);
});

test('a minimum at a bound', () => {
  reaches(minimizeWithinBounds(bowl, [0, 0], [-1, -1], [1, 1]), [1, -1]);
  reaches(minimizeWithinBounds(valley, [-1.2, 1], [-2, -2], [0.5, 2]), [0.5, 0.25]);
});

test('a flat function stays where it is', () => {
  assert.deepEqual([...minimizeWithinBounds(() => 7, [0.3, 0.4], [0, 0], [1, 1])], [0.3, 0.4]);
});

test('a function that is not finite', () => {
  assert.throws(() => minimizeWithinBounds(() => Number.NaN, [0.3], [0], [1]), {
    code: 'INVALID_DATA',
  });
});
