import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  AnalysisRunner,
  Compliance,
  Correlation,
  CustomSql,
  Dataset,
  DatasetMatchAnalyzer,
  InMemoryStateProvider,
  PatternMatch,
  RatioOfSums,
} from '../../src/index.ts';
import { FileSystemMetricsRepository, FileSystemStateProvider } from '../../src/node.ts';
import { rowLevelValues } from '../helpers.ts';
import { temporaryFolders } from './files.ts';

const folder = temporaryFolders();
const data = Dataset.fromRows([
  { 'a,b': 1, c: 2, a: 2, 'b,c': 30, 'b, c': 0, b: 0, v: 'aa' },
  { 'a,b': 2, c: 4, a: 1, 'b,c': 60, 'b, c': 1, b: 0, v: 'ab' },
  { 'a,b': 3, c: 6, a: 0, 'b,c': 90, 'b, c': 2, b: 0, v: 'b' },
]);

test('correlations remain distinct in memory and in saved state', async () => {
  const first = new Correlation('a,b', 'c');
  const second = new Correlation('a', 'b,c');
  assert.equal(String(first), String(second));
  const memory = new InMemoryStateProvider();
  const result = await AnalysisRunner.onData(data).addAnalyzer(first).saveStatesWith(memory).run();
  assert.equal(result.has(second), false);
  assert.equal(memory.load(second), undefined);
  const path = join(await folder(), 'correlations');
  const files = new FileSystemStateProvider(path);
  await files.persist(first, memory.load(first)!);
  assert.equal(await files.load(second), undefined);
  await AnalysisRunner.onData(data).addAnalyzer(second).saveStatesWith(files).run();
  const reopened = new FileSystemStateProvider(path);
  assert.equal(first.computeMetricFrom(await reopened.load(first)).get(), 1);
  assert.equal(second.computeMetricFrom(await reopened.load(second)).get(), -1);
});

test('a cached result for another column pair cannot satisfy the requested ratio', async () => {
  const repository = new FileSystemMetricsRepository(join(await folder(), 'ratios.json'));
  const key = { dataSetDate: 1 };
  const first = new RatioOfSums('a,b', 'c');
  const second = new RatioOfSums('a', 'b,c');
  assert.equal(String(first), String(second));
  await AnalysisRunner.onData(data).addAnalyzer(first).useRepository(repository).saveOrAppendResult(key).run();
  const result = await AnalysisRunner.onData(data).addAnalyzer(second)
    .useRepository(repository).reuseExistingResultsForKey(key).run();
  assert.equal(result.metric(second)?.get(), 1 / 60);
  const both = await AnalysisRunner.onData(data).addAnalyzers([first, second]).run();
  assert.equal(both.metric(first)?.get(), 0.5);
  assert.equal(both.metric(second)?.get(), 1 / 60);
});

test('compliance keeps the instance, predicate and column boundaries', async () => {
  const checks = [
    new Compliance('check', 'false --,true'),
    new Compliance('check,false --', 'true'),
    new Compliance('rule', 'b = 0', { columns: ['b, c'] }),
    new Compliance('rule', 'b = 0', { columns: ['b', 'c'] }),
  ] as const;
  assert.equal(String(checks[0]), String(checks[1]));
  assert.equal(String(checks[2]), String(checks[3]));
  const store = new FileSystemStateProvider(join(await folder(), 'checks'));
  const result = await AnalysisRunner.onData(data).addAnalyzers(checks).saveStatesWith(store).run();
  assert.deepEqual(checks.map((a) => result.metric(a)?.get()), [0, 1, 1, 1]);
  assert.equal(checks[0].computeMetricFrom(await store.load(checks[0])).get(), 0);
  assert.equal(checks[1].computeMetricFrom(await store.load(checks[1])).get(), 1);
});

test('two pattern checks can report different filtered row outcomes after reload', async () => {
  const file = join(await folder(), 'patterns.json');
  const key = { dataSetDate: 1 };
  const checks = (['true', 'null'] as const).map((filteredRow) =>
    new PatternMatch('v', /^a/u, { where: 'a > 0', filteredRow }));
  await AnalysisRunner.onData(data).addAnalyzers(checks)
    .useRepository(new FileSystemMetricsRepository(file)).saveOrAppendResult(key).run();
  const restored = await new FileSystemMetricsRepository(file).loadByKey(key);
  for (const check of checks) assert.equal(restored?.metric(check)?.get(), 1);
  assert.notEqual(checks[0].key, checks[1].key);
  assert.ok(restored);
  for (const check of restored.analyzers) {
    assert.ok(check instanceof PatternMatch);
    assert.deepEqual(await rowLevelValues(check.rowLevelColumn(), data), [
      true, true, check.filteredRow === 'null' ? null : true,
    ]);
  }
});

test('ordinary identifiers keep Deequ state names and identical checks still count as duplicates', async () => {
  for (const analyzer of [new Correlation('a', 'b'), new RatioOfSums('a', 'c'), new Compliance('rule', 'a > 0')]) {
    assert.equal(analyzer.key, String(analyzer));
  }
  await assert.rejects(AnalysisRunner.onData(data)
    .addAnalyzers([new Correlation('a,b', 'c'), new Correlation('a,b', 'c')]).run(), /Duplicate analyzers/);
});

test('custom SQL keeps the statement separate from its label', async () => {
  const joined = new CustomSql('SELECT COUNT(*) FROM primary p, primary q', { disambiguator: 'tag' });
  const single = new CustomSql('SELECT COUNT(*) FROM primary p', { disambiguator: ' primary q,tag' });
  assert.equal(String(joined), String(single));
  const result = await AnalysisRunner.onData(data).addAnalyzers([joined, single]).run();
  assert.equal(result.metric(joined)?.get(), 9);
  assert.equal(result.metric(single)?.get(), 3);
});

test('a mapping arrow inside a column name is part of the name', async () => {
  const rows = Dataset.fromRows([{ v: 0, 'a -> b': 1, a: 2 }, { v: 0, 'a -> b': 2, a: 3 }]);
  const right = Dataset.fromRows([{ v: 0, c: 1, 'b -> c': 1 }, { v: 0, c: 2, 'b -> c': 2 }]);
  const passes = (value: number) => value === 1;
  const options = { matchColumnMappings: { v: 'v' } };
  const leftArrow = new DatasetMatchAnalyzer(right, { 'a -> b': 'c' }, passes, options);
  const rightArrow = new DatasetMatchAnalyzer(right, { a: 'b -> c' }, passes, options);
  assert.equal(String(leftArrow), String(rightArrow));
  const result = await AnalysisRunner.onData(rows).addAnalyzers([leftArrow, rightArrow]).run();
  assert.equal(result.metric(leftArrow)?.get(), 1);
  assert.equal(result.metric(rightArrow)?.get(), 0.5);
});
