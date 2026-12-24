import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Analyzer } from '../../src/analyzers/analyzer.ts';
import { ApproxCountDistinct } from '../../src/analyzers/approx-count-distinct.ts';
import { Completeness, Compliance, Size } from '../../src/analyzers/counts.ts';
import { DataType } from '../../src/analyzers/data-type.ts';
import {
  MaxLength,
  Maximum,
  Minimum,
  MinLength,
  Range,
} from '../../src/analyzers/extremes.ts';
import type { FrequenciesAndNumRows } from '../../src/analyzers/frequencies.ts';
import {
  CountDistinct,
  Distinctness,
  Entropy,
  MutualInformation,
  Uniqueness,
  UniqueValueRatio,
} from '../../src/analyzers/grouping.ts';
import { HistogramBinned } from '../../src/analyzers/histogram-binned.ts';
import { Histogram } from '../../src/analyzers/histogram.ts';
import { ApproxQuantile, InterquartileRange } from '../../src/analyzers/quantiles.ts';
import {
  Correlation,
  Kurtosis,
  Skewness,
  StandardDeviation,
  Variance,
} from '../../src/analyzers/spread.ts';
import { Mean, Sum } from '../../src/analyzers/sums.ts';
import type { MeanState } from '../../src/analyzers/state.ts';
import { Dataset } from '../../src/data/dataset.ts';
import { type DoubleMetric, doubleMetric, succeeded } from '../../src/metrics/metric.ts';
import { InMemoryMetricsRepository } from '../../src/repository/repository.ts';
import { AnalysisRunner } from '../../src/runners/analysis-runner.ts';
import { AnalyzerContext } from '../../src/runners/analyzer-context.ts';
import {
  getDfFull,
  getDfWithNumericValues,
  getDfWithPeriodInName,
  getDfWithVariableStringLengthValues,
} from '../fixtures.ts';
import { assertFailed, counted, rowLevelValues, table } from '../helpers.ts';

const run = (data: Dataset, ...analyzers: Analyzer[]) =>
  AnalysisRunner.onData(data).addAnalyzers(analyzers).run();

/** Checks that analyzers find the same in one pass as each of them on its own. */
async function assertSharesPass(...analyzers: Analyzer[]): Promise<void> {
  const { data, passes } = counted(getDfWithNumericValues());
  const context = await run(data, ...analyzers);
  assert.equal(passes(), 1);
  assert.equal(context.entries.length, analyzers.length);
  for (const analyzer of analyzers) {
    const alone = await analyzer.calculate(getDfWithNumericValues());
    assert.ok(alone.success, `${analyzer} fails`);
    assert.deepEqual(context.metric(analyzer)?.get(), alone.get(), String(analyzer));
  }
}

describe('AnalysisRunner reads the data once', () => {
  test('for analyzers of different kinds', async () => {
    await assertSharesPass(
      new Completeness('att1'),
      new Compliance('rule1', 'att1 > 3', { columns: ['att1'] }),
      new Completeness('att2'),
      new Compliance('rule1', 'att1 > 2', { columns: ['att1'] }),
      new Compliance('rule1', 'att2 > 2', { columns: ['att1'] }),
      new ApproxQuantile('att2', 0.5),
    );
  });

  test('for analyzers of the same columns', async () => {
    await assertSharesPass(new Entropy('att1'), new Uniqueness('att1'));
    const both = ['att1', 'att2'];
    await assertSharesPass(new Distinctness(both), new Uniqueness(both));
  });

  test('for analyzers with the same condition', async () => {
    const options = { where: 'att3 > 0' };
    const both = ['att1', 'att2'];
    await assertSharesPass(new Uniqueness('att1', options), new UniqueValueRatio('att1', options));
    await assertSharesPass(new Uniqueness(both, options), new UniqueValueRatio(both, options));
  });

  test('for analyzers with different conditions', async () => {
    await assertSharesPass(
      new UniqueValueRatio('att1'),
      new Uniqueness('att1', { where: 'att3 > 0' }),
      new Uniqueness('att1', { where: 'att3 = 0' }),
    );
  });

  test('for datasets, conditions and several columns in one run', async () => {
    await assertSharesPass(
      new Size(),
      new Completeness('att1', { where: 'att2 > 0' }),
      new Mean('att1'),
      new Maximum('att2'),
      new Minimum('att1'),
      new Correlation('att1', 'att2'),
      new InterquartileRange('att1'),
      new Histogram('att2'),
      new DataType('att1'),
    );
  });
});

describe('AnalysisRunner', () => {
  test('returns the metrics in the order of the analyzers', async () => {
    const context = await run(
      getDfFull(),
      new Size(),
      new Distinctness('item'),
      new Completeness('att1'),
      new Uniqueness(['att1', 'att2']),
    );
    assert.deepEqual(context.successMetricsAsRows(), [
      { entity: 'Dataset', instance: '*', name: 'Size', value: 4 },
      { entity: 'Column', instance: 'item', name: 'Distinctness', value: 1 },
      { entity: 'Column', instance: 'att1', name: 'Completeness', value: 1 },
      { entity: 'Multicolumn', instance: 'att1,att2', name: 'Uniqueness', value: 0.25 },
    ]);
  });

  test('takes quoted names of columns, in any case', async () => {
    const quoted = await run(getDfWithPeriodInName(), new Distinctness('`item.one`'));
    assert.deepEqual(quoted.successMetricsAsRows(), [
      { entity: 'Column', instance: '`item.one`', name: 'Distinctness', value: 1 },
    ]);
    const upper = await run(
      getDfFull(),
      new Distinctness('ITEM'),
      new Completeness('ATT1'),
      new Uniqueness(['ATT1', 'ATT2']),
    );
    assert.deepEqual(upper.successMetricsAsRows(), [
      { entity: 'Column', instance: 'ITEM', name: 'Distinctness', value: 1 },
      { entity: 'Column', instance: 'ATT1', name: 'Completeness', value: 1 },
      { entity: 'Multicolumn', instance: 'ATT1,ATT2', name: 'Uniqueness', value: 0.25 },
    ]);
  });

  test('computes basic statistics', async () => {
    const context = await run(
      getDfWithNumericValues(),
      new Mean('att1'),
      new StandardDeviation('att1'),
      new Variance('att1'),
      new Skewness('att1'),
      new Kurtosis('att1'),
      new Minimum('att1'),
      new Maximum('att1'),
      new Range('att1'),
      new InterquartileRange('att1'),
      new ApproxQuantile('att1', 0.5),
      new ApproxCountDistinct('att1'),
      new CountDistinct('att1'),
    );
    assert.deepEqual(
      context.allMetrics.map((metric) => [metric.name, metric.get()]),
      [
        ['Mean', 3.5],
        ['StandardDeviation', 1.707825127659933],
        ['Variance', 2.9166666666666665],
        ['Skewness', 0],
        ['Kurtosis', -1.2685714285714285],
        ['Minimum', 1],
        ['Maximum', 6],
        ['Range', 5],
        ['InterquartileRange', 2.5],
        ['ApproxQuantile-0.5', 3],
        ['ApproxCountDistinct', 6],
        ['CountDistinct', 6],
      ],
    );
    assert.ok(context.metric(new Minimum('att1'))?.rowLevelColumn);
    assert.ok(context.metric(new Maximum('att1'))?.rowLevelColumn);
  });

  test('computes the lengths of texts', async () => {
    const data = getDfWithVariableStringLengthValues();
    const context = await run(data, new MaxLength('att1'), new MinLength('att1'));
    assert.deepEqual(
      context.allMetrics.map((metric) => [metric.name, metric.get()]),
      [['MaxLength', 4], ['MinLength', 0]],
    );
    assert.ok(context.metric(new MaxLength('att1'))?.rowLevelColumn);
    assert.ok(context.metric(new MinLength('att1'))?.rowLevelColumn);
  });

  test('works for columns that are called like a function', async () => {
    const data = table('flower_type STRING, length INT', [
      ['setosa', 5],
      ['setosa', 4],
      ['versicolor', 6],
      ['versicolor', 7],
      ['virginica', 6],
    ]);
    const context = await run(
      data,
      new Completeness('length'),
      new Mean('length'),
      new Maximum('length'),
      new Compliance('long', 'length > 5'),
    );
    assert.deepEqual(context.allMetrics.map((metric) => metric.get()), [1, 5.6, 7, 0.6]);
  });

  test('works for histograms with a function', async () => {
    const analyzer = new Histogram('att1', { binningFunction: (value: number) => value > 2 });
    const context = await run(getDfWithNumericValues(), analyzer);
    assert.deepEqual(
      context.metric(analyzer)?.get().values,
      new Map([
        ['true', { absolute: 4, ratio: 4 / 6 }],
        ['false', { absolute: 2, ratio: 2 / 6 }],
      ]),
    );
  });

  test('returns nothing without analyzers', async () => {
    assert.deepEqual((await run(getDfFull())).entries, []);
  });

  test('takes an array of rows', async () => {
    const rows = [{ a: 1 }, { a: 3 }];
    const context = await AnalysisRunner.onData(rows).addAnalyzer(new Mean('a')).run();
    assert.equal(context.metric(new Mean('a'))?.get(), 2);
  });

  test('refuses the same analyzer twice, but not with other conditions', async () => {
    const data = getDfWithNumericValues();
    await assert.rejects(run(data, new Size(), new Completeness('item'), new Size()), {
      code: 'INVALID_ARGUMENT',
      message: 'Duplicate analyzers found: List(Size(None))',
    });
    const context = await run(
      data,
      new Size(),
      new Size({ where: 'att1 = 0' }),
      new Size({ where: 'att2 > 0' }),
    );
    assert.deepEqual(context.allMetrics.map((metric) => metric.get()), [6, 0, 3]);
  });
});

describe('errors in an analysis', () => {
  test('of arguments end up in the metrics', async () => {
    const failing: [Analyzer, Parameters<typeof assertFailed>[1]][] = [
      [new Mean('nonExistingColumnName'), 'NO_SUCH_COLUMN'],
      [new Mean('item'), 'WRONG_COLUMN_TYPE'],
      [new Distinctness([]), 'NO_COLUMNS_SPECIFIED'],
      [new MutualInformation(['att2']), 'NUMBER_OF_SPECIFIED_COLUMNS'],
      [new Histogram('att2', { maxDetailBins: 2 ** 31 - 1 }), 'ILLEGAL_ANALYZER_PARAMETER'],
      [new ApproxQuantile('att2', 1.1), 'ILLEGAL_ANALYZER_PARAMETER'],
      [new ApproxQuantile('att2', 0.5, { relativeError: -0.1 }), 'ILLEGAL_ANALYZER_PARAMETER'],
      [new HistogramBinned('att2', { binCount: 1001 }), 'ILLEGAL_ANALYZER_PARAMETER'],
    ];
    const size = new Size();
    const context = await run(getDfWithNumericValues(), ...failing.map(([a]) => a), size);
    for (const [analyzer, code] of failing) {
      assertFailed(context.metric(analyzer), code);
    }
    assert.equal(context.metric(size)?.get(), 6);
  });

  test('of a condition leave the other analyzers alone', async () => {
    const broken: Analyzer[] = [
      new Completeness('att1', { where: 'att1 >' }),
      new Mean('att1', { where: 'noSuchColumn = 1' }),
      new Uniqueness('att1', { where: 'att1 + 1' }),
      new Compliance('rule', 'noSuchFunction(att1)'),
      new Histogram('att1', { where: ')' }),
      new HistogramBinned('att1', { binCount: 2, where: ')' }),
    ];
    const fine = [new Completeness('att1'), new Mean('att1'), new Uniqueness('att1')];
    const context = await run(getDfWithNumericValues(), ...broken, ...fine);
    for (const analyzer of broken) {
      assertFailed(context.metric(analyzer), 'INVALID_SQL');
    }
    assert.deepEqual(fine.map((analyzer) => context.metric(analyzer)?.get()), [1, 3.5, 1]);
  });

  test('of an analyzer leave the other analyzers alone', async () => {
    class FailingMean extends Mean {
      override computeMetricFrom(_: MeanState | undefined): never {
        throw new Error('-test-mean-failing-');
      }
    }
    class FailingScan extends Mean {
      override scan(): never {
        throw new Error('-test-scan-failing-');
      }
    }
    class FailingDistinctness extends Distinctness {
      protected override compute(_: FrequenciesAndNumRows): never {
        throw new Error('-test-distinctness-failing-');
      }
    }
    for (const [failing, message] of [
      [new FailingMean('att1'), '-test-mean-failing-'],
      [new FailingScan('att1'), '-test-scan-failing-'],
      [new FailingDistinctness('att1'), '-test-distinctness-failing-'],
    ] as const) {
      const fine = [new Minimum('att1'), new Maximum('att1'), new Uniqueness('att1')];
      const context = await run(getDfWithNumericValues(), failing, ...fine);
      assertFailed(context.metric<any>(failing), 'METRIC_CALCULATION', message);
      assert.deepEqual(fine.map((analyzer) => context.metric(analyzer)?.get()), [1, 6, 1]);
    }
  });

  test('of the data end up in all metrics that need it', async () => {
    const good = getDfWithNumericValues();
    const data = Dataset.fromBatches(good.schema, async function* () {
      yield* good.batches();
      throw new Error('connection lost');
    });
    const analyzers: Analyzer[] = [
      new Size(),
      new Mean('att1'),
      new Uniqueness('att1'),
      new HistogramBinned('att1', { binCount: 2 }),
    ];
    const context = await run(data, ...analyzers, new Mean('nope'));
    for (const analyzer of analyzers) {
      assertFailed(context.metric(analyzer), 'METRIC_CALCULATION', 'connection lost');
      assertFailed(await analyzer.calculate(data), 'METRIC_CALCULATION', 'connection lost');
    }
    assertFailed(context.metric(new Mean('nope')), 'NO_SUCH_COLUMN');
  });
});

describe('analysis with a repository', () => {
  const key = { dataSetDate: 0, tags: {} };
  const pair = ['att1', 'att2'];

  test('computes only what is not stored', async () => {
    const repository = new InMemoryMetricsRepository();
    const stored = new Distinctness(pair);
    repository.save(key, new AnalyzerContext([
      [stored, doubleMetric('Multicolumn', 'Distinctness', 'att1,att2', succeeded(0.123))],
    ]));
    const { data, passes } = counted(getDfWithNumericValues());
    const reuse = AnalysisRunner.onData(data)
      .useRepository(repository)
      .reuseExistingResultsForKey(key)
      .addAnalyzer(stored);
    assert.equal((await reuse.run()).metric(stored)?.get(), 0.123);
    assert.equal(passes(), 0);
    const other = new Uniqueness(['att2', 'item']);
    const context = await reuse.addAnalyzer(other).run();
    assert.equal(context.metric(stored)?.get(), 0.123);
    assert.equal(context.metric(other)?.get(), 1);
    assert.equal(passes(), 1);
  });

  test('can refuse to compute anything', async () => {
    const repository = new InMemoryMetricsRepository();
    const stored = new Distinctness(pair);
    repository.save(key, await run(getDfWithNumericValues(), stored));
    const runner = AnalysisRunner.onData(getDfWithNumericValues())
      .useRepository(repository)
      .reuseExistingResultsForKey(key, { failIfResultsMissing: true })
      .addAnalyzer(stored);
    assert.equal((await runner.run()).metric(stored)?.get(), 1);
    runner.addAnalyzers([new Uniqueness(['item', 'att2']), new Size()]);
    await assert.rejects(runner.run(), {
      code: 'REUSING_NOT_POSSIBLE_RESULTS_MISSING',
      message:
        'Could not find all necessary results in the MetricsRepository, the calculation of ' +
        'the metrics for these analyzers would be needed: ' +
        'Uniqueness(List(item, att2),None,None), Size(None)',
    });
  });

  const save = (repository: InMemoryMetricsRepository, ...analyzers: Analyzer[]) =>
    AnalysisRunner.onData(getDfWithNumericValues())
      .useRepository(repository)
      .addAnalyzers(analyzers)
      .saveOrAppendResult(key)
      .run();

  test('stores the results next to others', async () => {
    const repository = new InMemoryMetricsRepository();
    const rows = async () => (await repository.loadByKey(key))?.successMetricsAsRows();
    const size = { entity: 'Dataset', instance: '*', name: 'Size', value: 6 };
    const completeness = { entity: 'Column', instance: 'item', name: 'Completeness', value: 1 };
    await save(repository, new Size());
    assert.deepEqual(await rows(), [size]);
    await save(repository, new Completeness('item'));
    assert.deepEqual(await rows(), [size, completeness]);
    await save(repository, new Size());
    assert.deepEqual(await rows(), [size, completeness]);
  });

  test('prefers new results over stored ones', async () => {
    const repository = new InMemoryMetricsRepository();
    const old = doubleMetric('Dataset', '', '', succeeded(100));
    repository.save(key, new AnalyzerContext([[new Size(), old]]));
    await save(repository, new Size(), new Completeness('item'));
    const context = await repository.loadByKey(key);
    assert.deepEqual(context?.allMetrics.map((metric) => metric.get()), [6, 1]);
  });

  test('needs a repository to reuse or store results', async () => {
    const runner = () => AnalysisRunner.onData(getDfFull()).addAnalyzer(new Size());
    const error = { code: 'INVALID_ARGUMENT', message: /useRepository\(\)/ };
    await assert.rejects(runner().saveOrAppendResult(key).run(), error);
    await assert.rejects(runner().reuseExistingResultsForKey(key).run(), error);
  });
});

test('results do not depend on where batches end', async () => {
  const rows = await getDfWithNumericValues().toRows();
  const analyzers = [
    new Size(),
    new Sum('att2'),
    new Kurtosis('att1'),
    new Correlation('att1', 'att2'),
    new Entropy('att2'),
    new Histogram('att2'),
    new HistogramBinned('attNull', { binCount: 2 }),
    new ApproxQuantile('att1', 0.25),
  ];
  const { schema } = getDfWithNumericValues();
  const whole = await run(Dataset.fromRows(rows, { schema }), ...analyzers);
  for (const batchSize of [1, 2, 4]) {
    const context = await run(Dataset.fromRows(rows, { schema, batchSize }), ...analyzers);
    assert.equal(context.successMetricsAsJson(), whole.successMetricsAsJson());
  }
});

test('row-level results do not depend on where batches end', async () => {
  const rows = await getDfFull().toRows();
  const { schema } = getDfFull();
  const completeness = new Completeness('att2', { where: "att1 = 'a'" });
  const uniqueness = new Uniqueness(['att1', 'att2']);
  for (const batchSize of [1, 3, 10]) {
    const data = Dataset.fromRows(rows, { schema, batchSize });
    const context = await run(data, completeness, uniqueness);
    const levels = (analyzer: Analyzer<any, DoubleMetric>) =>
      rowLevelValues(context.metric(analyzer)?.rowLevelColumn, data);
    assert.deepEqual(await levels(completeness), [true, true, true, true]);
    assert.deepEqual(await levels(uniqueness), [false, false, false, true]);
  }
});
