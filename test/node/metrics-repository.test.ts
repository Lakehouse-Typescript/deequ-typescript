import assert from 'node:assert/strict';
import { copyFile, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Completeness, PatternMatch, Size } from '../../src/analyzers/counts.ts';
import { Maximum } from '../../src/analyzers/extremes.ts';
import { CountDistinct, Uniqueness } from '../../src/analyzers/grouping.ts';
import { Histogram } from '../../src/analyzers/histogram.ts';
import { Dataset } from '../../src/data/dataset.ts';
import { doubleMetric, succeeded } from '../../src/metrics/metric.ts';
import { FileSystemMetricsRepository } from '../../src/node/metrics-repository.ts';
import { AnalysisRunner } from '../../src/runners/analysis-runner.ts';
import { AnalyzerContext } from '../../src/runners/analyzer-context.ts';
import { analyze, assertSameContext, testRepository } from '../repository/suite.ts';
import { fixture, temporaryFolders } from './files.ts';

const newFolder = temporaryFolders();
const newFile = async () => join(await newFolder(), 'metrics.json');

testRepository(
  'FileSystemMetricsRepository',
  async () => new FileSystemMetricsRepository(await newFile()),
);

describe('the file of a FileSystemMetricsRepository', () => {
  test('may be missing', async () => {
    const repository = new FileSystemMetricsRepository(await newFile());
    assert.deepEqual(await repository.load().get(), []);
    assert.equal(await repository.loadByKey({ dataSetDate: 1 }), undefined);
  });

  test('is created together with its folder', async () => {
    const path = join(await newFolder(), 'some', 'folder', 'metrics.json');
    await new FileSystemMetricsRepository(pathToFileURL(path)).save(
      { dataSetDate: 1 },
      await analyze(),
    );
    assert.match(await readFile(path, 'utf8'), /^\[\n {2}\{\n {4}"resultKey": \{/);
  });

  test('holds many long results', async () => {
    const results = await analyze();
    const path = await newFile();
    const repository = new FileSystemMetricsRepository(path);
    await Promise.all(
      Array.from({ length: 200 }, (_, i) => repository.save({ dataSetDate: i + 1 }, results)),
    );
    const other = new FileSystemMetricsRepository(path);
    assertSameContext(await other.loadByKey({ dataSetDate: 200 }), results);
    assert.equal((await other.load().get()).length, 200);
  });

  test('is read again after somebody else has changed it', async () => {
    const results = await analyze();
    const path = await newFile();
    const [one, two] = [1, 2].map(() => new FileSystemMetricsRepository(path));
    await one.save({ dataSetDate: 1 }, results);
    await two.save({ dataSetDate: 2 }, results);
    await one.save({ dataSetDate: 3 }, results);
    const dates = (await two.load().get()).map(({ resultKey }) => resultKey.dataSetDate);
    assert.deepEqual(dates, [1, 2, 3]);
  });

  test('replaces one of Deequ and its checksum, and leaves nothing else behind', async () => {
    const path = await newFile();
    await copyFile(fixture('repository.json'), path);
    await writeFile(join(path, '..', '.metrics.json.crc'), 'crc');
    const repository = new FileSystemMetricsRepository(path);
    const size = doubleMetric('Dataset', 'Size', '*', succeeded(1));
    await repository.save({ dataSetDate: 1 }, new AnalyzerContext([[new Size(), size]]));
    assert.deepEqual(await readdir(join(path, '..')), ['metrics.json']);
    const before = await readFile(fixture('repository.json'), 'utf8');
    assert.ok((await readFile(path, 'utf8')).startsWith(before.slice(0, -2)));
  });

  test('gives the metrics that Deequ has stored', async () => {
    const repository = new FileSystemMetricsRepository(fixture('repository.json'));
    const context = await repository.loadByKey({
      dataSetDate: 1507975810000,
      tags: { name: "Bob's <table>", Region: 'EU' },
    });
    assert.equal(context?.metric(new Size())?.get(), 7);
    assert.equal(context?.metric(new Completeness('att1'))?.get(), 4 / 7);
    const distribution = context?.metric(new Histogram('att1'))?.get();
    assert.deepEqual(distribution?.values.get('NullValue'), { absolute: 3, ratio: 3 / 7 });
  });

  test('is named when it cannot be read', async () => {
    const path = await newFile();
    await writeFile(path, '[');
    await assert.rejects(new FileSystemMetricsRepository(path).load().get(), {
      code: 'INVALID_DATA',
      message: `${path}: The text is not valid JSON`,
    });
  });

  const metric = doubleMetric('Column', 'any', 'a', succeeded(1));

  test('survives a save that fails', async () => {
    const file = await newFile();
    await writeFile(file, 'not JSON');
    const repository = new FileSystemMetricsRepository(file);
    const context = new AnalyzerContext([[new Size(), metric]]);
    const failing = repository.save({ dataSetDate: 1 }, context);
    const working = failing
      .catch(() => writeFile(file, '[]'))
      .then(() => repository.save({ dataSetDate: 2 }, context));
    await assert.rejects(failing, { code: 'INVALID_DATA' });
    await working;
    assert.equal((await repository.load().get()).length, 1);
  });

  test('holds the metrics that Deequ has a format for', async () => {
    const repository = new FileSystemMetricsRepository(await newFile());
    const binning = new Histogram('a', { binningFunction: String });
    const context = new AnalyzerContext([[binning, metric], [new Size(), metric]]);
    await repository.save({ dataSetDate: 1 }, context);
    const stored = await repository.loadByKey({ dataSetDate: 1 });
    assert.deepEqual(stored?.analyzers.map(String), ['Size(None)']);
  });

  test('keeps the results of runs that end at the same time', async () => {
    const file = await newFile();
    const data = Dataset.fromRows([{ a: 1, b: 2, c: 3, d: 4 }]);
    const key = { dataSetDate: 1 };
    await Promise.all(
      (['a', 'b', 'c', 'd'] as const).map((column, i) =>
        AnalysisRunner.onData(data)
          .useRepository(new FileSystemMetricsRepository(i % 2 === 0 ? file : relative('', file)))
          .addAnalyzer(new Maximum(column))
          .saveOrAppendResult(key)
          .run(),
      ),
    );
    const stored = await new FileSystemMetricsRepository(file).loadByKey(key);
    assert.deepEqual(stored?.allMetrics.map((item) => item.get()).toSorted(), [1, 2, 3, 4]);
  });

  test('tells JavaScript patterns from Java patterns', async () => {
    const repository = new FileSystemMetricsRepository(await newFile());
    const patterns = [/^a/i, /^a/iu, '(?i)^a'].map((pattern) => new PatternMatch('a', pattern));
    const context = new AnalyzerContext(patterns.map((analyzer) => [analyzer, metric]));
    await repository.save({ dataSetDate: 1 }, context);
    const stored = await repository.loadByKey({ dataSetDate: 1 });
    assert.deepEqual(stored?.analyzers, patterns);
  });

  test('reuses each column list and pattern independently of the display text', async () => {
    const file = await newFile();
    const key = { dataSetDate: 1 };
    const data = Dataset.fromRows([
      { 'last, first': 'same', last: 'Jones', first: 'Pat' },
      { 'last, first': 'same', last: 'Smith', first: 'Sam' },
    ]);
    const analyzers = [
      new Uniqueness('last, first'),
      new Uniqueness(['last', 'first']),
      new CountDistinct('last, first'),
      new CountDistinct(['last', 'first']),
      new PatternMatch('last', /Jones/),
      new PatternMatch('last', '/Jones/'),
    ] as const;
    assert.equal(String(analyzers[0]), String(analyzers[1]));
    assert.equal(analyzers[1].key, String(analyzers[1]));
    await AnalysisRunner.onData(data)
      .addAnalyzers(analyzers)
      .useRepository(new FileSystemMetricsRepository(file))
      .saveOrAppendResult(key)
      .run();
    const reused = await AnalysisRunner.onData(data)
      .addAnalyzers(analyzers.toReversed())
      .useRepository(new FileSystemMetricsRepository(file))
      .reuseExistingResultsForKey(key, { failIfResultsMissing: true })
      .run();
    assert.deepEqual(analyzers.map((a) => reused.metric(a)?.get()), [0, 1, 1, 2, 0.5, 0]);
  });

  test('has to be a local one', () => {
    assert.throws(() => new FileSystemMetricsRepository('s3://bucket/metrics.json'), {
      code: 'UNSUPPORTED',
      message: 'Only local files can be used, not s3: s3://bucket/metrics.json',
    });
  });
});
