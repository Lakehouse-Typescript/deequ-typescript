import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DeequError } from '../../src/errors.ts';
import {
  type ConfidenceIntervalStrategy,
  WaldIntervalStrategy,
  WilsonScoreIntervalStrategy,
} from '../../src/suggestions/intervals.ts';

const wald = new WaldIntervalStrategy();
const wilson = new WilsonScoreIntervalStrategy();

describe('Confidence intervals', () => {
  type Case = readonly [ConfidenceIntervalStrategy, number, number, lower: number, upper: number];
  const cases: readonly Case[] = [
    [wald, 1, 20, 1, 1],
    [wald, 0.5, 100, 0.4, 0.6],
    [wald, 0.4, 100, 0.3, 0.5],
    [wald, 0.6, 100, 0.5, 0.7],
    [wald, 0.9, 100, 0.84, 0.96],
    [wald, 1, 100, 1, 1],
    [wilson, 0.01, 20, 0, 0.18],
    [wilson, 1, 20, 0.83, 1],
    [wilson, 0.5, 100, 0.4, 0.6],
    [wilson, 0.4, 100, 0.3, 0.5],
    [wilson, 0.6, 100, 0.5, 0.7],
    [wilson, 0.9, 100, 0.82, 0.95],
    [wilson, 1, 100, 0.96, 1],
    [wald, 0.1, 5, 0, 0.37],
    [wald, 0.9, 5, 0.63, 1],
  ];
  for (const [strategy, share, numRecords, lowerBound, upperBound] of cases) {
    test(`${strategy} for ${share} of ${numRecords} rows`, () => {
      assert.deepEqual(strategy.calculateTargetConfidenceInterval(share, numRecords), {
        lowerBound,
        upperBound,
      });
    });
  }

  test('cover everything when there must be no doubt', () => {
    for (const strategy of [wald, wilson]) {
      for (const share of [0, 0.3, 1]) {
        assert.deepEqual(strategy.calculateTargetConfidenceInterval(share, 10, 1), {
          lowerBound: 0,
          upperBound: 1,
        });
      }
    }
  });

  test('need shares and confidence levels from 0 to 1, and records', () => {
    for (const compute of [
      () => wald.calculateTargetConfidenceInterval(1.1, 10),
      () => wilson.calculateTargetConfidenceInterval(-0.1, 10),
      () => wald.calculateTargetConfidenceInterval(0.5, 10, 1.5),
      () => wald.calculateTargetConfidenceInterval(0.5, 0),
      () => wilson.calculateTargetConfidenceInterval(0.5, Number.NaN),
    ]) {
      assert.throws(compute, (error) => {
        assert.ok(error instanceof DeequError);
        return error.code === 'INVALID_ARGUMENT';
      });
    }
  });
});
