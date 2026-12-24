import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, test } from 'node:test';
import type { Analyzer } from '../../src/analyzers/analyzer.ts';
import { ApproxCountDistinct } from '../../src/analyzers/approx-count-distinct.ts';
import { ColumnCount } from '../../src/analyzers/columns.ts';
import { Completeness, Compliance, PatternMatch, Size } from '../../src/analyzers/counts.ts';
import { DataType } from '../../src/analyzers/data-type.ts';
import { MaxLength, Maximum, Minimum, MinLength, Range } from '../../src/analyzers/extremes.ts';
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
import { Mean, RatioOfSums, Sum, ZerosCount } from '../../src/analyzers/sums.ts';
import type { DeequErrorCode } from '../../src/errors.ts';
import {
  Distribution,
  DistributionBinned,
  histogramBinnedMetric,
  histogramMetric,
} from '../../src/metrics/distribution.ts';
import { BucketDistribution, kllMetric } from '../../src/metrics/kll.ts';
import {
  doubleMetric,
  failed,
  keyedDoubleMetric,
  type Metric,
  succeeded,
} from '../../src/metrics/metric.ts';
import type { ResultKey } from '../../src/repository/repository.ts';
import {
  deserializeAnalysisResults as deserialize,
  serializeAnalysisResults as serialize,
} from '../../src/repository/serde.ts';
import { AnalyzerContext } from '../../src/runners/analyzer-context.ts';
import { assertSameContext, DATE_ONE } from './suite.ts';

type Entry = readonly [Analyzer, Metric];

const double = (name: string, value: number, instance = 'ColumnA') =>
  doubleMetric('Column', name, instance, succeeded(value));

const distribution = (
  values: Record<string, [number, number]>,
  numberOfBins: number,
  tailCount?: number,
) => {
  const entries = Object.entries(values).map(
    ([key, [absolute, ratio]]) => [key, { absolute, ratio }] as const,
  );
  const value = new Distribution(new Map(entries), numberOfBins, tailCount);
  return histogramMetric('columnA', succeeded(value));
};

const binned = (column: string, bins: readonly (readonly number[])[], nullCount?: number) =>
  histogramBinnedMetric(
    column,
    succeeded(
      new DistributionBinned(
        bins.map(([binStart, binEnd, frequency, ratio]) => {
          return { binStart, binEnd, frequency, ratio };
        }),
        bins.length,
        nullCount,
      ),
    ),
  );

const oneResult = (...entries: Entry[]) => [
  { resultKey: { dataSetDate: 0, tags: {} }, analyzerContext: new AnalyzerContext(entries) },
];

/** Writes entries, reads them again and compares. */
function assertRestored(...entries: Entry[]): string {
  const [result] = oneResult(...entries);
  const text = serialize([result]);
  const restored = deserialize(text);
  assert.equal(restored.length, 1);
  assertSameContext(restored[0].analyzerContext, result.analyzerContext);
  return text;
}

/** The JSON of one entry in the layout that Gson gives a file. */
function fileText(analyzer: object, metric: string): string {
  const fields = JSON.stringify(analyzer, null, 2).replaceAll('\n', '\n          ');
  return `[
  {
    "resultKey": {
      "dataSetDate": 0,
      "tags": {}
    },
    "analyzerContext": {
      "metricMap": [
        {
          "analyzer": ${fields},
          "metric": ${metric}
        }
      ]
    }
  }
]`;
}

describe('serialization of analysis results', () => {
  test('restores metrics of all kinds of analyzers', () => {
    const value = double('Completeness', 5);
    const where = 'test';
    const nullBehavior = 'ignore';
    const entries: Entry[] = [
      [new Size(), double('Size', 5, '*')],
      [new ZerosCount('ColumnA'), double('ZerosCount', 0)],
      [new DuplicateRowCount(['ColumnA', 'ColumnB']), double('DuplicateRowCount', 5)],
      [new Completeness('ColumnA', { filteredRow: 'null' }), value],
      [new Compliance('rule1', 'att1 > 3', { columns: ['att1'], filteredRow: 'true' }), value],
      [new ApproxCountDistinct('columnA', { where }), value],
      [new CountDistinct(['columnA', 'columnB']), value],
      [new Distinctness(['columnA', 'columnB']), value],
      [new Correlation('firstColumn', 'secondColumn', { where }), value],
      [new UniqueValueRatio(['columnA', 'columnB']), value],
      [new Uniqueness('ColumnA'), value],
      [new Uniqueness(['ColumnA', 'ColumnB']), value],
      [new Histogram('ColumnA'), distribution({ some: [10, 0.5], other: [0, 0] }, 10)],
      [new Histogram('ColumnA', { maxDetailBins: 5 }), distribution({ some: [10, 0.5] }, 10)],
      [new Histogram('ColumnA', { where: 'id > 5' }), distribution({ some: [3, 0.6] }, 5)],
      [new HistogramBinned('ColumnA', { binCount: 5 }), binned('ColumnA', [[0, 10, 5, 0.5]])],
      [new HistogramBinned('ColumnA', { binCount: 3 }), binned('ColumnA', [[0, 15, 4, 0.4]], 2)],
      [
        new HistogramBinned('ColumnA', { binCount: 5, where: 'id > 3' }),
        binned('ColumnA', [[0, 10, 3, 0.6]]),
      ],
      [new Entropy('ColumnA'), value],
      [new MutualInformation(['ColumnA', 'ColumnB']), value],
      [new Minimum('ColumnA'), value],
      [new Maximum('ColumnA', { nullBehavior }), value],
      [new Range('ColumnA'), double('Range', 5)],
      [new InterquartileRange('ColumnA'), double('InterquartileRange', 2.5)],
      [new Mean('ColumnA'), value],
      [new Sum('ColumnA'), value],
      [new RatioOfSums('ColumnA', 'ColumnB'), double('RatioOfSums', 5)],
      [new StandardDeviation('ColumnA'), value],
      [new Variance('ColumnA'), double('Variance', 5)],
      [new Skewness('ColumnA'), double('Skewness', 0)],
      [new Kurtosis('ColumnA'), double('Kurtosis', 0)],
      [new DataType('ColumnA'), value],
      [new MinLength('ColumnA', { nullBehavior: 'fail' }), double('MinLength', 5)],
      [new MaxLength('ColumnA', { nullBehavior: 'empty-string' }), double('MaxLength', 5)],
      [new ExactQuantile('ColumnA', 0.5), value],
      [
        new KLLSketch('ColumnA'),
        kllMetric(
          'ColumnA',
          succeeded(
            new BucketDistribution(
              [{ lowValue: 0, highValue: 5, count: 2 }],
              [200, 0.5],
              [[1, 2]],
            ),
          ),
        ),
      ],
      [
        new KLLSketch('col', { sketchSize: 200, shrinkingFactor: 2 / 3, numberOfBuckets: 10 }),
        kllMetric(
          'col',
          succeeded(
            new BucketDistribution(
              [
                { lowValue: 0, highValue: 10, count: 5 },
                { lowValue: 10, highValue: 20, count: 3 },
              ],
              [200, 2 / 3],
              [
                [1, 2],
                [3, 4],
              ],
            ),
          ),
        ),
      ],
      [new ApproxQuantile('col', 0.5, { relativeError: 0.2 }), double('ApproxQuantile', 0.5)],
      [
        new ApproxQuantiles('col', [0.25, 0.5, 0.75], { relativeError: 0.2 }),
        keyedDoubleMetric(
          'Column',
          'ApproxQuantiles',
          'col',
          succeeded(
            new Map([
              ['0.25', 10],
              ['0.5', 20],
              ['0.75', 30],
            ]),
          ),
        ),
      ],
    ];
    assertRestored(...entries);
  });

  test('restores the keys', () => {
    const analyzerContext = AnalyzerContext.empty;
    const keys: ResultKey[] = [
      { dataSetDate: DATE_ONE, tags: { Region: 'EU', 'a<b>': "it's" } },
      { dataSetDate: DATE_ONE, tags: {} },
    ];
    const text = serialize(keys.map((resultKey) => ({ resultKey, analyzerContext })));
    assert.deepEqual(
      deserialize(text).map(({ resultKey }) => resultKey),
      keys,
    );
  });

  test('restores patterns with quotes, backslashes and equal signs', () => {
    const pattern = /^[^\s=<>'"\\]+==?"\d+"$/;
    assertRestored([new PatternMatch('ColumnA', pattern), double('PatternMatch', 5)]);
  });

  test('restores numbers that JSON does not have', () => {
    const numbers = [Number.NaN, Infinity, -Infinity, 1e300, 5e-324, 1e7, 0.001, 1 / 3];
    const entries = numbers.map(
      (number): Entry => [new Mean(`NaN "${number}" Infinity`), double('Mean', number)],
    );
    const text = assertRestored(...entries);
    const written = ['NaN', 'Infinity', '-Infinity', '1.0E300', '4.9E-324', '1.0E7', '0.001'];
    for (const number of written) {
      assert.ok(text.includes(`"value": ${number}\n`), number);
    }
  });

  test('fails for metrics without a value', () => {
    const failure = failed(new Error('Some'));
    const results = oneResult(
      [new Size(), double('Size', 5, '*')],
      [new Completeness('ColumnA'), doubleMetric('Column', 'Completeness', 'ColumnA', failure)],
    );
    assert.throws(() => serialize(results), {
      code: 'UNSUPPORTED',
      message:
        'Unable to serialize the failed metric of analyzer Completeness(ColumnA,None,None): Some',
    });
  });

  test('fails for analyzers that Deequ cannot store', () => {
    const binning = new Histogram('ColumnA', { binningFunction: String });
    assert.throws(() => serialize(oneResult([new ColumnCount(), double('ColumnCount', 5)])), {
      code: 'UNSUPPORTED',
      message: 'Unable to serialize analyzer ColumnCount(): Deequ has no format for it.',
    });
    assert.throws(() => serialize(oneResult([binning, distribution({}, 0)])), {
      code: 'UNSUPPORTED',
      message: /^Unable to serialize analyzer Histogram\(.*: a binningFunction cannot be stored\.$/,
    });
  });

  test('tells analyzers apart whose condition Deequ does not store', () => {
    const analyzers = (where?: string) => [
      new Entropy('a', { where }),
      new Uniqueness('a', { where }),
      new UniqueValueRatio('a', { where }),
      new Distinctness('a', { where }),
      new MutualInformation(['a', 'b'], { where }),
      new ApproxQuantile('a', 0.5, { where }),
      new ExactQuantile('a', 0.5, { where }),
      new Histogram('a', { where, computeFrequenciesAsRatio: where === undefined }),
      new HistogramBinned('a', {
        where,
        binCount: 2,
        aggregate: where === undefined ? 'count' : { sum: 'b' },
      }),
    ];
    const entries = [...analyzers(), ...analyzers('b > 1')].map(
      (analyzer, i): Entry => [analyzer, double('any', i)],
    );
    assertRestored(...entries);
  });
});

const HISTOGRAM = `{
            "metricName": "HistogramMetric",
            "column": "columnA",
            "numberOfBins": 10,
            "value": {
              "numberOfBins": 10,
              "values": {
                "some": {
                  "absolute": 10,
                  "ratio": 0.5
                }
              }
            }
          }`;

const BINNED = `{
            "metricName": "HistogramBinnedMetric",
            "column": "columnA",
            "numberOfBins": 2,
            "value": {
              "numberOfBins": 2,
              "bins": [
                {
                  "binStart": 0.0,
                  "binEnd": 15.0,
                  "frequency": 4,
                  "ratio": 0.4
                },
                {
                  "binStart": 15.0,
                  "binEnd": 30.0,
                  "frequency": 4,
                  "ratio": 0.4
                }
              ],
              "nullCount": 2
            }
          }`;

describe('the text of a file', () => {
  const some = distribution({ some: [10, 0.5] }, 10);
  const twoBins = [
    [0, 15, 4, 0.4],
    [15, 30, 4, 0.4],
  ];

  function assertText(entry: Entry, text: string): void {
    assert.equal(assertRestored(entry), text);
  }

  test('of a histogram of counts', () => {
    const analyzer = { analyzerName: 'Histogram', column: 'columnA', maxDetailBins: 1000 };
    assertText([new Histogram('columnA'), some], fileText(analyzer, HISTOGRAM));
  });

  test('of a histogram of sums', () => {
    const analyzer = {
      analyzerName: 'Histogram',
      column: 'columnA',
      maxDetailBins: 1000,
      aggregateFunction: 'sum',
      aggregateColumn: 'columnB',
    };
    const histogram = new Histogram('columnA', { aggregate: { sum: 'columnB' } });
    assertText([histogram, some], fileText(analyzer, HISTOGRAM));
  });

  test('of a histogram with equal bins', () => {
    const analyzer = { analyzerName: 'HistogramBinned', column: 'columnA', binCount: 3 };
    const histogram = new HistogramBinned('columnA', { binCount: 3 });
    assertText([histogram, binned('columnA', twoBins, 2)], fileText(analyzer, BINNED));
  });

  test('of a histogram without NULLs', () => {
    const analyzer = { analyzerName: 'HistogramBinned', column: 'columnA', binCount: 5 };
    const histogram = new HistogramBinned('columnA', { binCount: 5 });
    const metric = BINNED.replace(/,\s+"nullCount": 2/, '');
    assertText([histogram, binned('columnA', twoBins)], fileText(analyzer, metric));
  });

  test('of a histogram with given edges', () => {
    const histogram = new HistogramBinned('columnA', { customEdges: [0, 40_000, 1e8] });
    const text = assertRestored([histogram, binned('columnA', twoBins, 2)]);
    assert.ok(
      text.includes(`"customEdges": [
              0.0,
              40000.0,
              1.0E8
            ]
          },`),
    );
  });

  test('of a histogram with overflow bins', () => {
    const histogram = new HistogramBinned('columnA', {
      customEdges: [0, 10],
      includeOverflowBins: true,
    });
    const bins = [
      [-Infinity, 0, 1, 0.25],
      [0, 10, 1, 0.25],
      [10, Infinity, 2, 0.5],
    ];
    assertRestored([histogram, binned('columnA', bins)]);
  });

  test('names the number of values without details only if there are any', () => {
    const histogram = new Histogram('columnA', { maxDetailBins: 3 });
    const values = { A: [5, 0.5], B: [3, 0.3] } satisfies Record<string, [number, number]>;
    const withTail = assertRestored([histogram, distribution(values, 5, 2)]);
    const withoutTail = assertRestored([histogram, distribution(values, 2, 0)]);
    assert.ok(withTail.includes('"tailCount": 2'));
    assert.ok(!withoutTail.includes('tailCount'));
  });
});

describe('a file written by Deequ', () => {
  test('is read and written again without a difference', async () => {
    const text = await readFile(new URL('../fixtures/repository.json', import.meta.url), 'utf8');
    const results = deserialize(text);
    assert.deepEqual(
      results.map(({ resultKey }) => resultKey),
      [
        { dataSetDate: 1507975810000, tags: { Region: 'EU', name: "Bob's <table>" } },
        { dataSetDate: 1508062210000, tags: {} },
      ],
    );
    assert.deepEqual(
      results.map(({ analyzerContext }) => analyzerContext.entries.length),
      [38, 4],
    );
    assert.equal(serialize(results), text);
  });
});

describe('reading fails with a clear error', () => {
  const cases: readonly [string, DeequErrorCode, string, RegExp][] = [
    ['broken JSON', 'INVALID_DATA', '[{', /^The text is not valid JSON$/],
    ['another structure', 'INVALID_DATA', '{}', /^Expected a list in 'results' of the file$/],
    [
      'an unknown analyzer',
      'INVALID_DATA',
      fileText({ analyzerName: 'Magic' }, HISTOGRAM),
      /^Unable to deserialize analyzer Magic\.$/,
    ],
    [
      'an unknown metric',
      'INVALID_DATA',
      fileText({ analyzerName: 'Size' }, '{ "metricName": "Magic" }'),
      /^Unable to deserialize metric Magic\.$/,
    ],
    [
      'a missing field',
      'INVALID_DATA',
      fileText({ analyzerName: 'Sum' }, HISTOGRAM),
      /^Expected a text in 'column' of 'analyzer'$/,
    ],
  ];
  for (const [name, code, text, message] of cases) {
    test(`for ${name}`, () => {
      assert.throws(() => deserialize(text), { code, message });
    });
  }
});
