import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Analyzer } from '../../src/analyzers/analyzer.ts';
import { ApproxCountDistinct } from '../../src/analyzers/approx-count-distinct.ts';
import { Completeness, Compliance, PatternMatch, Size } from '../../src/analyzers/counts.ts';
import { DataType, DataTypeHistogram } from '../../src/analyzers/data-type.ts';
import { MaxLength, Maximum, Minimum, MinLength } from '../../src/analyzers/extremes.ts';
import {
  CountDistinct,
  Distinctness,
  DuplicateRowCount,
  Entropy,
  MutualInformation,
  Uniqueness,
  UniqueValueRatio,
} from '../../src/analyzers/grouping.ts';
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
import { NumMatches, NumMatchesAndCount } from '../../src/analyzers/state.ts';
import { Mean, RatioOfSums, Sum, ZerosCount } from '../../src/analyzers/sums.ts';
import { AnalysisRunner } from '../../src/runners/analysis-runner.ts';
import { assertFailed, table, valueOf } from '../helpers.ts';

const SCHEMA = 'text STRING, a DOUBLE, b DOUBLE, c DOUBLE';
const nulls = table(SCHEMA, Array.from({ length: 8 }, (_, i) => [null, null, null, i + 1]));
const empty = table(SCHEMA, []);

/** Analyzers that have no metric without a value. */
const WITHOUT_METRIC: Analyzer[] = [
  new Mean('a'),
  new Sum('a'),
  new StandardDeviation('a'),
  new Variance('a'),
  new Skewness('a'),
  new Kurtosis('a'),
  new Minimum('a'),
  new Maximum('a'),
  new InterquartileRange('a'),
  new ExactQuantile('a', 0.5),
  new ApproxQuantile('a', 0.5),
  new RatioOfSums('a', 'b'),
  new Correlation('a', 'b'),
  new KLLSketch('a'),
  new MinLength('text'),
  new MaxLength('text'),
];

/** Analyzers that have a state, but no metric without a value. */
const WITH_EMPTY_STATE: Analyzer[] = [
  new Compliance('rule', 'a > 0'),
  new Entropy('text'),
  new Uniqueness('text'),
  new UniqueValueRatio('text'),
  new Distinctness('text'),
  new MutualInformation(['a', 'b']),
];

describe('columns with nothing but NULL', () => {
  test('have no state for most analyzers', async () => {
    for (const analyzer of WITHOUT_METRIC) {
      assert.equal(await analyzer.computeStateFrom(nulls), undefined, String(analyzer));
    }
  });

  test('have a state for analyzers that count', async () => {
    assert.deepEqual(
      await new Compliance('rule', 'a > 0').computeStateFrom(nulls),
      new NumMatchesAndCount(0, 8, false),
    );
    assert.deepEqual(await new Size().computeStateFrom(nulls), new NumMatches(8));
    assert.deepEqual(
      await new Completeness('text').computeStateFrom(nulls),
      new NumMatchesAndCount(0, 8),
    );
    assert.deepEqual(
      await new DataType('text').computeStateFrom(nulls),
      new DataTypeHistogram([8, 0, 0, 0, 0]),
    );
    for (const analyzer of [new CountDistinct('text'), new MutualInformation(['a', 'b'])]) {
      const state = await analyzer.computeStateFrom(nulls);
      assert.deepEqual([state?.numRows, state?.size], [0, 0]);
    }
  });

  test('fail for want of a value, alone and together with others', async () => {
    const analyzers = [
      ...WITHOUT_METRIC,
      ...WITH_EMPTY_STATE,
      new Correlation('a', 'c'),
    ];
    const context = await AnalysisRunner.onData(nulls).addAnalyzers(analyzers).run();
    for (const analyzer of analyzers) {
      const message = `Empty state for analyzer ${analyzer}, all input values were NULL.`;
      assertFailed(await analyzer.calculate(nulls), 'EMPTY_STATE', message);
      assertFailed(context.metric(analyzer), 'EMPTY_STATE', message);
    }
    assertFailed(await new MutualInformation(['a', 'c']).calculate(nulls), 'EMPTY_STATE');
  });

  test('have a metric for analyzers that count', async () => {
    const values: [Analyzer, number][] = [
      [new Size(), 8],
      [new Completeness('text'), 0],
      [new PatternMatch('text', '.*'), 0],
      [new CountDistinct('text'), 0],
      [new ApproxCountDistinct('text'), 0],
      [new DuplicateRowCount('text'), 0],
      [new ZerosCount('a'), 0],
    ];
    for (const [analyzer, value] of values) {
      assert.equal(await valueOf(analyzer, nulls), value, String(analyzer));
    }
    assert.equal((await valueOf(new DataType('text'), nulls)).get('Unknown').ratio, 1);
    assert.deepEqual(await valueOf(new ApproxQuantiles('a', [0.5]), nulls), new Map());
  });
});

describe('data without rows', () => {
  test('fails for most analyzers', async () => {
    const analyzers = [
      ...WITHOUT_METRIC,
      ...WITH_EMPTY_STATE,
      new Completeness('text'),
      new PatternMatch('text', '.*'),
    ];
    const context = await AnalysisRunner.onData(empty).addAnalyzers(analyzers).run();
    for (const analyzer of analyzers) {
      assertFailed(await analyzer.calculate(empty), 'EMPTY_STATE');
      assertFailed(context.metric(analyzer), 'EMPTY_STATE');
    }
  });

  test('has a metric for analyzers that count', async () => {
    assert.equal(await valueOf(new Size(), empty), 0);
    assert.equal(await valueOf(new CountDistinct('text'), empty), 0);
    assert.equal(await valueOf(new ApproxCountDistinct('text'), empty), 0);
    assert.equal(await valueOf(new DuplicateRowCount(), empty), 0);
    assert.equal((await valueOf(new Histogram('text'), empty)).numberOfBins, 0);
    const binned = await valueOf(new HistogramBinned('a', { binCount: 2 }), empty);
    assert.deepEqual([binned.numberOfBins, binned.nullCount], [0, 0]);
  });
});
