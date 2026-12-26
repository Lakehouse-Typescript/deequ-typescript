import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Analyzer } from '../../src/analyzers/analyzer.ts';
import { ApproxCountDistinct } from '../../src/analyzers/approx-count-distinct.ts';
import { ByteReader, ByteWriter } from '../../src/analyzers/bytes.ts';
import { Completeness, Compliance, PatternMatch, Size } from '../../src/analyzers/counts.ts';
import { DataType } from '../../src/analyzers/data-type.ts';
import {
  MaxLength,
  Maximum,
  Minimum,
  MinLength,
  Range,
} from '../../src/analyzers/extremes.ts';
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
import {
  CorrelationState,
  KurtosisState,
  SkewnessState,
  StandardDeviationState,
  VarianceState,
} from '../../src/analyzers/state.ts';
import { Mean, RatioOfSums, Sum, ZerosCount } from '../../src/analyzers/sums.ts';
import type { Dataset } from '../../src/data/dataset.ts';
import type { Metric } from '../../src/metrics/metric.ts';
import { InMemoryMetricsRepository } from '../../src/repository/repository.ts';
import { AnalysisRunner } from '../../src/runners/analysis-runner.ts';
import { InMemoryStateProvider } from '../../src/states/in-memory.ts';
import { JavaRandom } from '../anomaly/java-random.ts';
import { getDfWithNumericValues } from '../fixtures.ts';
import { assertFailed, table } from '../helpers.ts';

/** Checks that a metric has the same numbers as another, up to errors of rounding. */
function assertSameMetric(actual: Metric, expected: Metric, message: string): void {
  assert.equal(actual.success, expected.success, message);
  if (!expected.success) {
    assert.equal(actual.error?.code, expected.error.code, message);
    return;
  }
  const flat = expected.flatten();
  const found = actual.flatten();
  assert.deepEqual(found.map(({ name }) => name), flat.map(({ name }) => name), message);
  found.forEach((metric, i) => {
    const [a, b] = [metric.get(), flat[i].get()];
    const isClose = Object.is(a, b) || Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));
    assert.ok(isClose, `${message}: ${metric.name} is ${a}, not ${b}`);
  });
}

/** Checks that the sum of the states of some parts gives the metric of all of the data. */
async function assertMergeable(analyzer: Analyzer, parts: Dataset[], whole: Dataset) {
  let merged: unknown;
  for (const part of parts) {
    const state = await analyzer.computeStateFrom(part);
    merged =
      merged === undefined || state === undefined
        ? (merged ?? state)
        : analyzer.mergeStates(merged, state);
  }
  assertSameMetric(
    analyzer.computeMetricFrom(merged),
    await analyzer.calculate(whole),
    String(analyzer),
  );
}

const SCHEMA = 'item STRING, att1 STRING, count INT';
const initial = table(SCHEMA, [['1', 'a', 12], ['2', null, 12], ['3', 'b', 12]]);
const delta = table(SCHEMA, [['4', 'b', 12], ['5', null, 12]]);
const moreDelta = table(SCHEMA, [['6', 'a', 12], ['7', null, 12]]);

describe('states of new data', () => {
  const cases: [Analyzer, initial: number, delta: number, both: number][] = [
    [new Size(), 3, 2, 5],
    [new Compliance('att1', "att1 = 'b'", { columns: ['att1'] }), 1 / 3, 0.5, 0.4],
    [new Completeness('att1'), 2 / 3, 0.5, 0.6],
    [new Uniqueness('att1'), 1, 1, 1 / 3],
    [new Uniqueness(['att1', 'count']), 1, 1, 0.2],
  ];
  for (const [analyzer, first, second, both] of cases) {
    test(`add up for ${analyzer}`, async () => {
      const a = await analyzer.computeStateFrom(initial);
      const b = await analyzer.computeStateFrom(delta);
      assert.equal(analyzer.computeMetricFrom(a).get(), first);
      assert.equal(analyzer.computeMetricFrom(b).get(), second);
      assert.equal(analyzer.computeMetricFrom(analyzer.mergeStates(a, b)).get(), both);
    });
  }

  test('add up for three snapshots', async () => {
    const analyzer = new Entropy('att1');
    await assertMergeable(analyzer, [initial], initial);
    await assertMergeable(analyzer, [initial, delta], initial.union(delta));
    const all = initial.union(delta).union(moreDelta);
    await assertMergeable(analyzer, [initial, delta, moreDelta], all);
  });
});

const FACETS = [
  ['B00BJXTG66', '2nd story llc-0-$ims_facets-0-', 'extended'],
  ['B00BJXTG66', '2nd story llc-0-value', 'Intimate Organics'],
  ['B00DLT13JY', 'Binding-0-$ims_facets-0-', 'extended'],
  ['B00ICANXP4', 'Binding-0-$ims_facets-0-', 'extended'],
  ['B00DLT13JY', 'Binding-0-value', 'consumer_electronics'],
  ['B00ICANXP4', 'Binding-0-value', 'pc'],
  ['B00MG1DSWI', 'Binding-0-value', 'toy'],
  ['B0012P3IYC', 'CATEGORY-0-$ims_facets-0-', 'extended'],
  ['B001FFEJY2', 'CATEGORY-0-$ims_facets-0-', 'extended'],
  ['B001GF63ZO', 'CATEGORY-0-$ims_facets-0-', 'extended'],
];
const KEYWORDS = [
  ['B008FZTBAW', 'BroadITKitem_type_keyword-0-', 'jewelry-products'],
  ['B00BUU5R02', 'BroadITKitem_type_keyword-0-', 'kitchen-products'],
  ['B0054UJNJK', 'BroadITKitem_type_keyword-0-', 'lighting-products'],
  ['B00575Q69M', 'BroadITKitem_type_keyword-0-', 'lighting-products'],
  ['B005F2OSTC', 'BroadITKitem_type_keyword-0-', 'lighting-products'],
];

/** Items of a marketplace with two columns of random numbers. */
function items(rows: string[][], seed: number): Dataset {
  const random = new JavaRandom(seed);
  return table(
    'marketplace_id INT, item STRING, attribute STRING, value STRING, a DOUBLE, b DOUBLE',
    rows.map((row) => [1, ...row, random.nextDouble(), random.nextDouble()]),
  );
}

describe('an incremental analysis', () => {
  const first = items(FACETS, 1);
  const second = items(KEYWORDS, 2);
  const both = first.union(second);

  test('finds the same as one of all data', async () => {
    const like = (name: string, pattern: string) =>
      new Compliance(name, `attribute LIKE '${pattern}'`, { columns: ['attribute'] });
    const analyzers = [
      new Size(),
      new Uniqueness('marketplace_id'),
      new Completeness('item'),
      new Completeness('attribute'),
      new Entropy('attribute'),
      new Uniqueness('value'),
      new Entropy('value'),
      new Compliance('attributeNonNull', 'attribute IS NOT NULL', { columns: ['attribute'] }),
      like('categoryAttribute', 'CATEGORY%'),
      like('attributeKeyword', '%keyword%'),
    ];
    const states = new InMemoryStateProvider();
    const run = (data: Dataset) => AnalysisRunner.onData(data).addAnalyzers(analyzers);
    await run(first).saveStatesWith(states).run();
    const incremental = await run(second).aggregateWith(states).run();
    const whole = await run(both).run();
    assert.equal(whole.successMetricsAsRows().length, analyzers.length);
    for (const [analyzer, metric] of whole.entries) {
      const found = incremental.metric(analyzer);
      assert.ok(found);
      assertSameMetric(found, metric, String(analyzer));
    }
  });

  test('adds up states outside of a run', async () => {
    for (const analyzer of [
      new Size(),
      new Uniqueness(['attribute', 'value']),
      new Distinctness('attribute'),
      new CountDistinct('value'),
      new UniqueValueRatio(['attribute', 'value']),
      new Completeness('attribute'),
      new Compliance('attribute', "attribute like '%facets%'", { columns: ['attribute'] }),
      new ApproxCountDistinct('attribute'),
      new MutualInformation(['a', 'b']),
      new Correlation('a', 'b'),
    ]) {
      await assertMergeable(analyzer, [first, second], both);
    }
  });
});

describe('states of partitions', () => {
  const sales = table('item STRING, origin STRING, sales INT, marketplace STRING', [
    ['item1', 'US', 100, 'EU'],
    ['item1', 'US', 1000, 'NA'],
    ['item1', 'US', 20, 'IN'],
    ['item2', 'DE', 20, 'EU'],
    ['item2', 'DE', 333, 'NA'],
    ['item3', null, 12, 'NA'],
    ['item4', null, 45, 'NA'],
    ['item5', null, 123, 'NA'],
  ]);
  const partitions = ['NA', 'EU', 'IN'].map((name) => sales.where(`marketplace = '${name}'`));

  test('add up to the state of the table', async () => {
    for (const analyzer of [
      new Completeness('origin'),
      new StandardDeviation('sales'),
      new Variance('sales'),
      new Distinctness('item'),
    ]) {
      await assertMergeable(analyzer, partitions, sales);
    }
  });

  test('give the metrics of the table without its data', async () => {
    const analyzers = [
      new Completeness('item'),
      new Compliance('non-negative', 'COALESCE(sales, 0.0) >= 0', { columns: ['sales'] }),
      new Compliance('contained', "marketplace IN ('EU','NA','IN')", { columns: ['marketplace'] }),
      new ApproxCountDistinct('item'),
      new Uniqueness('item'),
      new UniqueValueRatio('item'),
      new Histogram('origin'),
    ];
    const loaders = [];
    for (const partition of partitions) {
      const states = new InMemoryStateProvider();
      await AnalysisRunner.onData(partition).addAnalyzers(analyzers).saveStatesWith(states).run();
      loaders.push(states);
    }
    const target = new InMemoryStateProvider();
    const context = await AnalysisRunner.runOnAggregatedStates(
      sales.schema,
      [...analyzers, new Mean('nope'), new Mean('sales')],
      loaders,
      { saveStatesWith: target, allowMissingStates: true },
    );
    const direct = await AnalysisRunner.onData(sales).addAnalyzers(analyzers).run();
    assert.equal(context.successMetricsAsJson(analyzers), direct.successMetricsAsJson());
    assertFailed(context.metric(new Mean('nope')), 'NO_SUCH_COLUMN');
    assert.equal(context.metric(new Mean('sales')), undefined);
    assert.ok(target.load(new Uniqueness('item')) ?? target.load(new UniqueValueRatio('item')));
    assert.ok(target.load(new Completeness('item')));
    assert.ok(target.load(new ApproxCountDistinct('item')));
  });

  test('give metrics of the table to store next to those of the partitions', async () => {
    const analyzers = [
      new Completeness('item'),
      new Completeness('origin'),
      new Compliance('known', "marketplace IN ('EU', 'NA')", { columns: ['marketplace'] }),
      new Compliance('non-negative', 'COALESCE(sales, 0.0) >= 0', { columns: ['sales'] }),
    ];
    const repository = new InMemoryMetricsRepository();
    const key = (target: string) => ({ dataSetDate: 1, tags: { target } });
    const loaders = [];
    for (const [i, partition] of partitions.entries()) {
      const states = new InMemoryStateProvider();
      await AnalysisRunner.onData(partition)
        .addAnalyzers(analyzers)
        .saveStatesWith(states)
        .useRepository(repository)
        .saveOrAppendResult(key(`partition${i}`))
        .run();
      loaders.push(states);
    }
    await AnalysisRunner.runOnAggregatedStates(sales.schema, analyzers, loaders, {
      repository,
      saveOrAppendResultsWithKey: key('table'),
    });
    const stored = async (target: string) => {
      const result = await repository.loadByKey(key(target));
      return analyzers.map((analyzer) => result?.metric(analyzer)?.get());
    };
    assert.deepEqual(await stored('partition0'), [1, 0.4, 1, 1]);
    assert.deepEqual(await stored('partition1'), [1, 1, 1, 1]);
    assert.deepEqual(await stored('partition2'), [1, 1, 0, 1]);
    assert.deepEqual(await stored('table'), [1, 0.625, 0.875, 1]);
  });

  test('can be merged into a third place', async () => {
    const analyzer = new Sum('sales');
    const [a, b, both] = Array.from({ length: 3 }, () => new InMemoryStateProvider());
    await analyzer.calculate(partitions[0], { saveStatesWith: a });
    await analyzer.calculate(partitions[1], { saveStatesWith: b });
    await analyzer.aggregateStateTo(a, b, both);
    assert.equal(both.load(analyzer)?.total, 1000 + 333 + 12 + 45 + 123 + 100 + 20);
    const onlyA = new InMemoryStateProvider();
    await analyzer.aggregateStateTo(a, new InMemoryStateProvider(), onlyA);
    assert.equal(onlyA.load(analyzer)?.total, 1000 + 333 + 12 + 45 + 123);
  });
});

/** Rows with values of several types, some of them NULL. */
function randomRows(random: JavaRandom, count: number): unknown[][] {
  const maybe = (value: unknown) => (random.nextInt(8) === 0 ? null : value);
  return Array.from({ length: count }, () => [
    maybe(random.nextInt(20) - 5),
    maybe(random.nextGaussian() * 100),
    maybe((random.nextInt(2000) - 500) / 100),
    maybe(['a', 'bb', 'ccc', '', '17', '2.5', 'true'][random.nextInt(7)]),
    maybe(random.nextInt(2) === 0),
  ]);
}

const RANDOM_SCHEMA = 'i INT, d DOUBLE, dec DECIMAL(10, 2), s STRING, b BOOLEAN';
const where = 'i > 0';

const MERGEABLE: Analyzer[] = [
  new Size(),
  new Size({ where }),
  new Completeness('i'),
  new Completeness('i', { where: 'd > 0' }),
  new Compliance('rule', 'd > 0', { where }),
  new PatternMatch('s', '[a-c]+', { where }),
  new Sum('i', { where }),
  new Sum('d'),
  new Sum('dec'),
  new Mean('d', { where }),
  new RatioOfSums('d', 'i'),
  new ZerosCount('i'),
  new Minimum('d', { where }),
  new Maximum('dec'),
  new Range('d'),
  new MinLength('s', { nullBehavior: 'empty-string' }),
  new MaxLength('s'),
  new StandardDeviation('d'),
  new Variance('d', { where }),
  new Skewness('d'),
  new Kurtosis('d'),
  new Correlation('d', 'dec', { where }),
  new ApproxCountDistinct('d', { where }),
  new DataType('s'),
  new Uniqueness('i', { where }),
  new Uniqueness(['i', 's']),
  new UniqueValueRatio(['s', 'b']),
  new DuplicateRowCount(),
  new DuplicateRowCount('dec'),
  new Distinctness(['i', 'b']),
  new CountDistinct('dec'),
  new Entropy('s'),
  new MutualInformation(['i', 's']),
  new Histogram('s'),
  new Histogram('dec', { where, maxDetailBins: 3 }),
  new Histogram('b', { aggregate: { sum: 'i' } }),
];

describe('states of random parts', () => {
  for (const [seed, length] of [[1, 0], [2, 3], [3, 40], [4, 500]]) {
    test(`add up to the state of ${length} rows`, async () => {
      const random = new JavaRandom(seed);
      const rows = randomRows(random, length);
      const cuts = [random.nextInt(length + 1), random.nextInt(length + 1), length]
        .sort((a, b) => a - b);
      const ranges = cuts.map((end, i) => rows.slice(i === 0 ? 0 : cuts[i - 1], end));
      const tables = ranges.map((range) => table(RANDOM_SCHEMA, range));
      for (const analyzer of MERGEABLE) {
        await assertMergeable(analyzer, tables, table(RANDOM_SCHEMA, rows));
      }
    });
  }

  test('add up to about the same quantiles', async () => {
    const random = new JavaRandom(5);
    const tables = [3000, 10, 4000].map((n) => table(RANDOM_SCHEMA, randomRows(random, n)));
    const whole = tables[0].union(tables[1]).union(tables[2]);
    for (const analyzer of [
      new ApproxQuantile('d', 0.5),
      new ApproxQuantiles('d', [0.1, 0.5, 0.9]),
      new KLLSketch('d', { numberOfBuckets: 1 }),
    ] as Analyzer[]) {
      const [a, b, c] = await Promise.all(tables.map((part) => analyzer.computeStateFrom(part)));
      const merged = analyzer.mergeStates(analyzer.mergeStates(a, b), c);
      const flat = analyzer.computeMetricFrom(merged).flatten();
      const expected = (await analyzer.calculate(whole)).flatten();
      assert.equal(flat.length, expected.length);
      flat.forEach((metric, i) => {
        assert.ok(Math.abs(metric.get() - expected[i].get()) < 10, `${analyzer} ${metric.name}`);
      });
    }
  });

  test('cannot be added up for exact quantiles and bins', async () => {
    const data = getDfWithNumericValues();
    for (const analyzer of [
      new ExactQuantile('att1', 0.5),
      new InterquartileRange('att1'),
      new HistogramBinned('att1', { binCount: 2 }),
    ] as Analyzer[]) {
      const state = await analyzer.computeStateFrom(data);
      assert.throws(() => analyzer.mergeStates(state, state), { code: 'UNSUPPORTED' });
      const states = new InMemoryStateProvider();
      await analyzer.calculate(data, { saveStatesWith: states });
      assertFailed(await analyzer.calculate(data, { aggregateWith: states }), 'UNSUPPORTED');
    }
  });
});

describe('a state', () => {
  test('of moments needs at least one number', () => {
    const none = { n: 0, avg: 0, m2: 0, m3: 0, m4: 0 };
    const invalid = (name: string) => ({
      code: 'INVALID_ARGUMENT',
      message: `${name} undefined for n = 0.`,
    });
    assert.throws(() => new VarianceState(none), invalid('Variance is'));
    assert.throws(() => new StandardDeviationState(none), invalid('Standard deviation is'));
    assert.throws(() => new SkewnessState(none), invalid('Skewness is'));
    assert.throws(() => new KurtosisState(none), invalid('Kurtosis is'));
    const pairs = { n: 0, xAvg: 0, yAvg: 0, ck: 0, xMk: 0, yMk: 0 };
    assert.throws(() => new CorrelationState(pairs), invalid('Correlation'));
  });

  test('is the same after it was written and read', async () => {
    const data = table(RANDOM_SCHEMA, randomRows(new JavaRandom(6), 200));
    const withCodec = [
      ...MERGEABLE,
      new ApproxQuantile('d', 0.5),
      new ExactQuantile('d', 0.5),
      new InterquartileRange('d'),
    ].filter(({ stateCodec }) => stateCodec !== undefined) as Analyzer[];
    assert.ok(withCodec.length > 20);
    for (const analyzer of withCodec) {
      const state = await analyzer.computeStateFrom(data);
      const out = new ByteWriter();
      analyzer.stateCodec!.write(state, out);
      const copy = analyzer.stateCodec!.read(new ByteReader(out.finish()));
      assert.deepEqual(
        analyzer.computeMetricFrom(copy).get(),
        analyzer.computeMetricFrom(state).get(),
        String(analyzer),
      );
    }
  });
});
