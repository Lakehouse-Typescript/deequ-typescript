import assert from 'node:assert/strict';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { Analyzer } from '../../src/analyzers/analyzer.ts';
import { ApproxCountDistinct } from '../../src/analyzers/approx-count-distinct.ts';
import {
  Completeness,
  Compliance,
  PatternMatch,
  Size,
} from '../../src/analyzers/counts.ts';
import { DataType } from '../../src/analyzers/data-type.ts';
import { MaxLength, Maximum, Minimum, MinLength, Range } from '../../src/analyzers/extremes.ts';
import type { FrequenciesAndNumRows } from '../../src/analyzers/frequencies.ts';
import { DuplicateRowCount, Entropy, Uniqueness } from '../../src/analyzers/grouping.ts';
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
import type { Dataset } from '../../src/data/dataset.ts';
import { FileSystemStateProvider } from '../../src/node/state-provider.ts';
import { AnalysisRunner } from '../../src/runners/analysis-runner.ts';
import { InMemoryStateProvider } from '../../src/states/in-memory.ts';
import { cellAt } from '../../src/vector/vector.ts';
import { table } from '../helpers.ts';
import { fixture, temporaryFolders } from './files.ts';

const newFolder = temporaryFolders();

/** The data of which the states in the fixtures were made. */
function someData(): Dataset {
  return table('item STRING, att1 STRING, count INT, price DOUBLE', [
    ['1', 'a', 17, 1.3],
    ['2', null, 12, 76],
    ['3', 'b', 15, 89],
    ['4', 'b', 12, 12.7],
    ['5', null, 1, 1],
    ['6', 'a', 21, 78],
    ['7', null, 12, 0],
  ]);
}

/** The analyzers with states in the fixtures and the numbers in the names of their files. */
const STORED: readonly (readonly [Analyzer, number])[] = [
  [new Size(), 669792474],
  [new ZerosCount('price'), -1973028236],
  [new Completeness('att1'), -325401123],
  [new Completeness('att1', { where: 'count > 12' }), -465683450],
  [new Compliance('rule1', "att1 = 'b'", { columns: ['att1'] }), 984885745],
  [new PatternMatch('att1', '[ab]'), 867779624],
  [new Sum('price'), -203192211],
  [new Mean('price'), -1306315805],
  [new Minimum('price'), -1582657611],
  [new Maximum('price'), 302978964],
  [new Range('price'), -1200433285],
  [new InterquartileRange('price'), -36203735],
  [new StandardDeviation('price'), 554049489],
  [new Variance('price'), 1882288027],
  [new Skewness('price'), -1787806260],
  [new Kurtosis('price'), 457977144],
  [new MaxLength('att1'), -1390655189],
  [new MinLength('att1'), -195061664],
  [new DataType('item'), -769904407],
  [new ApproxCountDistinct('att1'), 930327567],
  [new Correlation('count', 'price'), 127767447],
  [new ApproxQuantile('price', 0.5), -795465079],
  [new ExactQuantile('price', 0.5), -781920904],
];
const STORED_AS_TABLE: readonly (readonly [Analyzer, number])[] = [
  [new Uniqueness('att1'), -2060460392],
  [new Uniqueness(['att1', 'count']), -1933702194],
  [new Histogram('att1'), -675964635],
];

async function stateOf<S>(analyzer: Analyzer<S>, data = someData()): Promise<S> {
  const state = await analyzer.computeStateFrom(data);
  assert.ok(state !== undefined);
  return state;
}

/** The combinations and their counts in an order that does not depend on the state. */
function content(state: FrequenciesAndNumRows): unknown {
  const showBigInt = (_: string, value: unknown) =>
    typeof value === 'bigint' ? String(value) : value;
  const groups = Array.from(state.counts, (count, i) =>
    JSON.stringify([...state.keys.map((key) => cellAt(key, i)), count], showBigInt),
  );
  return [state.numRows, state.columns.map((column) => column.name), groups.sort()];
}

describe('states written by Deequ', () => {
  const provider = new FileSystemStateProvider(fixture('states/some'));

  for (const [analyzer] of [...STORED, ...STORED_AS_TABLE]) {
    test(`give the metric of ${analyzer}`, async () => {
      const state = await provider.load(analyzer);
      assert.ok(state !== undefined);
      const metric = analyzer.computeMetricFrom(state);
      assert.deepEqual(metric.get(), (await analyzer.calculate(someData())).get());
    });
  }

  test('can be merged with new data', async () => {
    const analyzers = [new Size(), new Mean('price'), new Uniqueness('att1')];
    const data = table('item STRING, att1 STRING, count INT, price DOUBLE', [['8', 'c', 1, 5]]);
    const all = await AnalysisRunner.onData(someData().union(data)).addAnalyzers(analyzers).run();
    const merged = await AnalysisRunner.onData(data)
      .addAnalyzers(analyzers)
      .aggregateWith(provider)
      .run();
    for (const analyzer of analyzers) {
      assert.equal(merged.metric(analyzer)?.get(), all.metric(analyzer)?.get());
    }
    assert.equal(merged.metric(analyzers[2])?.get(), 1 / 5);
  });
});

describe('states written by this library', () => {
  for (const [analyzer, id] of STORED) {
    test(`are the same bytes as those of Deequ for ${analyzer}`, async () => {
      const prefix = join(await newFolder(), 'some');
      await new FileSystemStateProvider(prefix).persist(analyzer, await stateOf(analyzer));
      const [written, expected] = await Promise.all(
        [prefix, fixture('states/some')].map((path) => readFile(`${path}-${id}.bin`)),
      );
      assert.deepEqual(written, expected);
    });
  }

  for (const [analyzer, id] of STORED_AS_TABLE) {
    test(`have the files of Deequ for ${analyzer}`, async () => {
      const folder = await newFolder();
      const state: FrequenciesAndNumRows = await stateOf(analyzer);
      await new FileSystemStateProvider(join(folder, 'some')).persist(analyzer, state);
      assert.deepEqual((await readdir(folder)).sort(), [
        `some-${id}-frequencies.pqt`,
        `some-${id}-num_rows.bin`,
      ]);
      const parts = await readdir(join(folder, `some-${id}-frequencies.pqt`));
      assert.match(parts.sort().join(), /^_SUCCESS,part-00000-[\w-]{36}-c000\.snappy\.parquet$/);
      const restored = await new FileSystemStateProvider(join(folder, 'some')).load(analyzer);
      assert.deepEqual(content(restored), content(state));
    });
  }

  test('keep keys of every type', async () => {
    const fields = {
      'a.b c': 'boolean',
      tiny: 'byte',
      long: 'long',
      real: 'float',
      dec: 'decimal(20,3)',
      text: 'string',
      bytes: 'binary',
      day: 'date',
      at: 'timestamp',
      local: 'timestamp_ntz',
      list: 'array<int>',
      struct: 'struct<x: int, y: string>',
    };
    const at = '2017-10-14 10:10:10.123456';
    const zero = new Uint8Array(1);
    const data = table(fields, [
      [true, 1, 2n ** 60n, 1.5, '-0.001', '', zero, '1900-01-01', at, at, [1], [1, 'x']],
      [null, -1, null, 0, '5', 'ü', new Uint8Array(), null, null, null, [null], [null, null]],
      [null, null, null, null, null, null, null, null, null, null, null, null],
    ]);
    const analyzer = new Uniqueness(Object.keys(fields).map((name) => `\`${name}\``));
    const provider = new FileSystemStateProvider(join(await newFolder(), 'x'));
    const state = await stateOf(analyzer, data);
    await provider.persist(analyzer, state);
    const restored = await provider.load(analyzer);
    assert.ok(restored);
    assert.deepEqual(content(restored), content(state));
    assert.deepEqual(content(restored.sum(state)), content(state.sum(state)));
  });

  test('do not get mixed up when only the binning function differs', async () => {
    const provider = new FileSystemStateProvider(join(await newFolder(), 'x'));
    const byLength = new Histogram('att1', { binningFunction: (value) => String(value).length });
    const byText = new Histogram('att1', { binningFunction: (value) => String(value) });
    await provider.persist(byLength, await stateOf(byLength));
    assert.equal(await provider.load(byText), undefined);
    assert.ok((await provider.load(byLength)) !== undefined);
  });

  test('detect a legacy state saved for a different set of columns', async () => {
    const provider = new FileSystemStateProvider(join(await newFolder(), 'state'));
    const data = table({ 'a, b': 'string' }, [['x'], ['x']]);
    const pair = new Uniqueness(['a', 'b']);
    // Earlier versions used the same file name for both column lists.
    await provider.persist(pair, await stateOf(new Uniqueness('a, b'), data));
    await assert.rejects(provider.load(pair), { code: 'INVALID_DATA', message: /Stored columns/ });
  });
});

describe('state providers', () => {
  const ANALYZERS = [
    ...[...STORED, ...STORED_AS_TABLE].map(([analyzer]) => analyzer),
    new Entropy('att1'),
    new DuplicateRowCount(['att1', 'count']),
    new ApproxQuantiles('price', [0.1, 0.5]),
  ];
  const providers = {
    'in memory': async () => new InMemoryStateProvider(),
    'with files': async () => new FileSystemStateProvider(join(await newFolder(), 'state')),
  };
  for (const [name, create] of Object.entries(providers)) {
    test(`separate states with the same display text ${name}`, async () => {
      const provider = await create();
      const data = table({ 'a, b': 'string', a: 'string', b: 'string' }, [
        ['same', '🐧', 'one'],
        ['same', 'A', 'two'],
      ]);
      const analyzers = [
        new Uniqueness('a, b'),
        new Uniqueness(['a', 'b']),
        new PatternMatch('a', /^.$/),
        new PatternMatch('a', /^.$/u),
        new PatternMatch('a', '^.$'),
        new PatternMatch('a, b', 'same'),
        new PatternMatch('a', ' b,same'),
      ];
      const computed = await AnalysisRunner.onData(data)
        .addAnalyzers(analyzers)
        .saveStatesWith(provider)
        .run();
      const expected = [0, 1, 0.5, 1, 1, 1, 0];
      assert.deepEqual(analyzers.map((a) => computed.metric(a)?.get()), expected);
      const restored = await AnalysisRunner.runOnAggregatedStates(data.schema, analyzers, [provider]);
      assert.deepEqual(analyzers.map((a) => restored.metric(a)?.get()), expected);
    });

    test(`restore all states ${name}`, async () => {
      const provider = await create();
      for (const analyzer of ANALYZERS) {
        assert.equal(await provider.load(analyzer), undefined);
        const state = await stateOf(analyzer);
        await provider.persist(analyzer, state);
        const restored = await provider.load(analyzer);
        assert.deepEqual(
          analyzer.computeMetricFrom(restored).get(),
          analyzer.computeMetricFrom(state).get(),
          String(analyzer),
        );
      }
    });
  }

  test('in memory keep the states of binned histograms', async () => {
    const provider = new InMemoryStateProvider();
    const analyzer = new HistogramBinned('count', { binCount: 5 });
    await AnalysisRunner.onData(someData()).addAnalyzer(analyzer).saveStatesWith(provider).run();
    assert.ok(provider.load(analyzer) !== undefined);
  });

  test('with files refuse states that Deequ cannot store', async () => {
    const provider = new FileSystemStateProvider(join(await newFolder(), 'state'));
    const analyzers = [
      new HistogramBinned('count', { binCount: 5 }),
      new KLLSketch('count'),
      new RatioOfSums('count', 'price'),
    ];
    const reason =
      'Deequ has no file format for this kind of state; ' +
      'InMemoryStateProvider keeps states of every kind.';
    for (const analyzer of analyzers) {
      await assert.rejects(provider.persist<any>(analyzer, {}), {
        code: 'UNSUPPORTED',
        message: `Unable to persist state for analyzer ${analyzer}. ${reason}`,
      });
      await assert.rejects(provider.load<any>(analyzer), {
        code: 'UNSUPPORTED',
        message: `Unable to load state for analyzer ${analyzer}. ${reason}`,
      });
    }
  });
});

describe('storing the state of an analyzer again', () => {
  const analyzers: readonly Analyzer[] = [new Uniqueness('att1'), new Size()];

  test('an unrepresentable state leaves the last good file alone', async () => {
    const prefix = join(await newFolder(), 'state');
    const files = new FileSystemStateProvider(prefix, { allowOverwrite: true });
    const part = (...values: (string | null)[]) =>
      table('x DECIMAL(38,0)', values.map((x) => [x]));
    const nines = '9'.repeat(38);
    const cases: [Analyzer, Dataset, string][] = [
      [new Sum('x'), part(nines, '1'), 'EMPTY_STATE'],
      [new Mean('x'), part(nines, '1'), 'EMPTY_STATE'],
      [new Compliance('positive', 'x > 0'), part(null, null), 'UNSUPPORTED'],
    ];
    for (const [analyzer, invalid, code] of cases) {
      const saved = await stateOf(analyzer, part('1'));
      await files.persist(analyzer, saved);
      const result = await analyzer.calculate(invalid, { saveStatesWith: files });
      assert.equal(result.error?.code, code);
      assert.equal(analyzer.computeMetricFrom(await files.load(analyzer)).get(), 1);
    }
  });

  test('NULL predicates contribute to a count loaded from disk', async () => {
    const prefix = join(await newFolder(), 'state');
    const files = new FileSystemStateProvider(prefix, { allowOverwrite: true });
    const analyzer = new Compliance('positive', 'x > 0');
    await analyzer.calculate(table('x INT', [[1]]), { saveStatesWith: files });
    const combined = await analyzer.calculate(table('x INT', [[null], [null]]), {
      aggregateWith: files,
      saveStatesWith: files,
    });
    assert.equal(combined.get(), 1 / 3);
    assert.equal(analyzer.computeMetricFrom(await files.load(analyzer)).get(), 1 / 3);
  });

  test('fails by default', async () => {
    const provider = new FileSystemStateProvider(join(await newFolder(), 'state'));
    for (const analyzer of analyzers) {
      const state = await stateOf(analyzer);
      await provider.persist(analyzer, state);
      await assert.rejects(provider.persist(analyzer, state), {
        code: 'IO',
        message: /state-.*(pqt|bin) already exists; allowOverwrite: true replaces it$/,
      });
      assert.ok((await provider.load(analyzer)) !== undefined);
    }
  });

  test('replaces the state and the checksum if allowed', async () => {
    const folder = await newFolder();
    await cp(fixture('states'), folder, { recursive: true });
    await writeFile(join(folder, '.some-669792474.bin.crc'), 'crc');
    await writeFile(join(folder, '.some--2060460392-num_rows.bin.crc'), 'crc');
    const provider = new FileSystemStateProvider(join(folder, 'some'), { allowOverwrite: true });
    const filtered = someData().where("att1 = 'a'");
    for (const analyzer of analyzers) {
      const state = await stateOf(analyzer, filtered);
      await provider.persist(analyzer, state);
      assert.deepEqual(
        analyzer.computeMetricFrom(await provider.load(analyzer)).get(),
        analyzer.computeMetricFrom(state).get(),
      );
    }
    const names = await readdir(folder, { recursive: true });
    assert.deepEqual(names.filter((name) => /^\.|60392.*crc$|tmp$/.test(name)), []);
  });
});

describe('a damaged state', () => {
  test('is an error when its file is too short', async () => {
    const prefix = join(await newFolder(), 'some');
    await writeFile(`${prefix}-669792474.bin`, 'x');
    await assert.rejects(new FileSystemStateProvider(prefix).load<unknown>(new Size()), {
      code: 'INVALID_DATA',
      message: `${prefix}-669792474.bin: The state ends early`,
    });
  });

  test('is an error when one of its files is missing', async () => {
    const folder = await newFolder();
    await cp(fixture('states'), folder, { recursive: true });
    await rm(join(folder, 'some--2060460392-num_rows.bin'));
    await rm(join(folder, 'some--675964635-frequencies.pqt'), { recursive: true });
    const provider = new FileSystemStateProvider(join(folder, 'some'));
    for (const analyzer of [new Uniqueness('att1'), new Histogram('att1')]) {
      await assert.rejects(provider.load<unknown>(analyzer), {
        code: 'INVALID_DATA',
        message: /is not complete$/,
      });
    }
  });

  test('is an error when its folder has no data', async () => {
    const folder = await newFolder();
    await writeFile(join(folder, 'some--2060460392-num_rows.bin'), new Uint8Array(8));
    await mkdir(join(folder, 'some--2060460392-frequencies.pqt'));
    const provider = new FileSystemStateProvider(join(folder, 'some'));
    await assert.rejects(provider.load<unknown>(new Uniqueness('att1')), {
      code: 'IO',
      message: /^There are no files with data in /,
    });
  });
});
