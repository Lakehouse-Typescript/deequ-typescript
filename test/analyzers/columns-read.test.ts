import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Analyzer } from '../../src/analyzers/analyzer.ts';
import { ApproxCountDistinct } from '../../src/analyzers/approx-count-distinct.ts';
import { ColumnCount, ColumnExists } from '../../src/analyzers/columns.ts';
import { Completeness, Compliance, PatternMatch, Size } from '../../src/analyzers/counts.ts';
import { DataType } from '../../src/analyzers/data-type.ts';
import {
  MaxLength,
  Maximum,
  Minimum,
  MinLength,
  Range,
} from '../../src/analyzers/extremes.ts';
import { MutualInformation, Uniqueness } from '../../src/analyzers/grouping.ts';
import { HistogramBinned } from '../../src/analyzers/histogram-binned.ts';
import { Histogram } from '../../src/analyzers/histogram.ts';
import { KLLSketch } from '../../src/analyzers/kll-sketch.ts';
import {
  ApproxQuantile,
  ApproxQuantiles,
  ExactQuantile,
  InterquartileRange,
} from '../../src/analyzers/quantiles.ts';
import {
  Correlation,
  Kurtosis,
  Skewness,
  StandardDeviation,
  Variance,
} from '../../src/analyzers/spread.ts';
import { Mean, RatioOfSums, Sum, ZerosCount } from '../../src/analyzers/sums.ts';

function assertColumns(expected: string[], analyzers: Analyzer[]): void {
  for (const analyzer of analyzers) {
    assert.deepEqual(analyzer.columns, expected, String(analyzer));
  }
}

test('analyzers name the columns they read', () => {
  assertColumns(['a'], [
    new Completeness('a'),
    new Mean('a'),
    new Maximum('a'),
    new Minimum('a'),
    new Range('a'),
    new InterquartileRange('a'),
    new Sum('a'),
    new StandardDeviation('a'),
    new Variance('a'),
    new Skewness('a'),
    new Kurtosis('a'),
    new ApproxCountDistinct('a'),
    new DataType('a'),
    new PatternMatch('a', '.*'),
    new MaxLength('a'),
    new MinLength('a'),
    new ExactQuantile('a', 0.5),
    new ApproxQuantile('a', 0.5),
    new ApproxQuantiles('a', [0.25, 0.75]),
    new ZerosCount('a'),
    new KLLSketch('a'),
    new Histogram('a'),
    new Uniqueness('a'),
  ]);
  assertColumns(['a', 'b'], [
    new Correlation('a', 'b'),
    new RatioOfSums('a', 'b'),
    new Uniqueness(['a', 'b']),
    new MutualInformation(['a', 'b']),
    new Histogram('a', { aggregate: { sum: 'b' } }),
    new HistogramBinned('a', { binCount: 2, aggregate: { sum: 'b' } }),
    new Compliance('rule', 'a > b', { columns: ['a', 'b'] }),
  ]);
});

test('analyzers of the whole dataset name no columns', () => {
  assertColumns([], [new Size(), new ColumnCount(), new ColumnExists('a')]);
  assertColumns([], [new Compliance('rule', 'a > 0')]);
});
