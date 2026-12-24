import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  getDfCompleteAndInCompleteColumnsAndVarLengthStrings,
  getDfFull,
  getDfWithConditionallyInformativeColumns,
  getDfWithConditionallyUninformativeColumns,
  getDfWithNumericValues,
  getDfWithVariableStringLengthValues,
} from '../fixtures.ts';
import { check, equals, messagesOf, unmet } from './helpers.ts';

test('entropy', async () => {
  const expected = -(0.75 * Math.log(0.75) + 0.25 * Math.log(0.25));
  const tested = check()
    .hasEntropy('att1', equals(expected))
    .hasEntropy('att1', equals(0))
    .where("att2 = 'c'")
    .hasEntropy('att1', (value) => value !== expected);
  assert.deepEqual(await messagesOf(getDfFull(), tested), ['', '', unmet(`${expected}`)]);
});

test('mutual information', async () => {
  const tested = check()
    .hasMutualInformation('att1', 'att2', (value) => Math.abs(value - 0.5623) <= 0.0001)
    .hasMutualInformation('att1', 'att2', equals(0))
    .where("att2 = 'c'");
  assert.deepEqual(await messagesOf(getDfFull(), tested), ['', '']);
});

test('basic statistics', async () => {
  const tested = check()
    .hasMin('att1', equals(1))
    .hasMax('att1', equals(6))
    .hasRange('att1', equals(5))
    .hasInterquartileRange('att1', equals(2.5))
    .hasMean('att1', equals(3.5))
    .hasSum('att1', equals(21))
    .hasStandardDeviation('att1', equals(1.707825127659933))
    .hasVariance('att1', equals(2.9166666666666665))
    .hasSkewness('att1', equals(0))
    .hasKurtosis('att1', (value) => value < 0)
    .hasApproxCountDistinct('att1', equals(6))
    .hasApproxQuantile('att1', 0.5, equals(3))
    .hasExactQuantile('att1', 0.5, equals(3.5));
  assert.deepEqual(await messagesOf(getDfWithNumericValues(), tested), Array(13).fill(''));
});

test('correlation', async () => {
  const perfect = check().hasCorrelation('att1', 'att2', equals(1));
  assert.deepEqual(await messagesOf(getDfWithConditionallyInformativeColumns(), perfect), ['']);
  const unknown = check().hasCorrelation('att1', 'att2', Number.isNaN);
  assert.deepEqual(await messagesOf(getDfWithConditionallyUninformativeColumns(), unknown), ['']);
});

test('means and quantiles with a filter', async () => {
  const tested = check()
    .hasMean('att1', equals(3.5))
    .hasMean('att1', equals(5))
    .where('att2 > 0')
    .hasApproxQuantile('att1', 0.5, equals(3))
    .hasApproxQuantile('att1', 0.5, equals(5))
    .where('att2 > 0')
    .hasExactQuantile('att1', 0.5, equals(3.5))
    .hasExactQuantile('att1', 0.5, equals(5))
    .where('att2 > 0');
  assert.deepEqual(await messagesOf(getDfWithNumericValues(), tested), Array(6).fill(''));
});

test('lengths', async () => {
  const lengths = check().hasMinLength('att1', equals(0)).hasMaxLength('att1', equals(4));
  assert.deepEqual(await messagesOf(getDfWithVariableStringLengthValues(), lengths), ['', '']);

  const options = { nullBehavior: 'empty-string' } as const;
  const filtered = check()
    .hasMinLength('item', equals(4), options)
    .where('val1 > 3')
    .hasMaxLength('item', equals(3), options)
    .where('val1 <= 3');
  const data = getDfCompleteAndInCompleteColumnsAndVarLengthStrings();
  assert.deepEqual(await messagesOf(data, filtered), ['', '']);
});
