import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SimpleThresholdStrategy } from '../../src/anomaly/index.ts';
import { found, invalid } from './expect.ts';

const strategy = new SimpleThresholdStrategy({ upperBound: 1 });
const data = [-1, 2, 3, 0.5];

test('threshold: values above the bound', () => {
  assert.deepEqual(found(strategy.detect(data, [0, 4])), [[1, 2], [2, 3]]);
  assert.deepEqual(found(strategy.detect(data)), [[1, 2], [2, 3]]);
  assert.deepEqual(found(strategy.detect(data, [2, 9])), [[2, 3]]);
  assert.deepEqual(found(strategy.detect(data, [0.5, 2.5])), [[1, 2], [2, 3]]);
  assert.deepEqual(found(strategy.detect(data, [0.5, 2])), [[1, 2]]);
  assert.deepEqual(strategy.detect([]), []);
});

test('threshold: values on both sides', () => {
  const both = new SimpleThresholdStrategy({ lowerBound: -0.5, upperBound: 1 });
  assert.deepEqual(found(both.detect(data)), [[0, -1], [1, 2], [2, 3]]);
});

test('threshold: details', () => {
  assert.deepEqual(strategy.detect([-1, 2e7, Number.NaN]), [
    [
      1,
      {
        value: 2e7,
        confidence: 1,
        detail:
          '[SimpleThresholdStrategy]: Value 2.0E7 is not in ' +
          'bounds [-1.7976931348623157E308, 1.0]',
      },
    ],
  ]);
  const both = new SimpleThresholdStrategy({ lowerBound: -0.5, upperBound: 1 });
  assert.deepEqual(
    both.detect([-0.001, Infinity, -12345678]).map(([, { detail }]) => detail),
    [
      '[SimpleThresholdStrategy]: Value Infinity is not in bounds [-0.5, 1.0]',
      '[SimpleThresholdStrategy]: Value -1.2345678E7 is not in bounds [-0.5, 1.0]',
    ],
  );
});

test('threshold: wrong arguments', () => {
  invalid(
    () => new SimpleThresholdStrategy({ lowerBound: 2, upperBound: 1 }),
    'The lower bound must be smaller or equal to the upper bound.',
  );
  invalid(
    () => strategy.detect(data, [2, 1]),
    "The start of the interval can't be larger than the end.",
  );
});
