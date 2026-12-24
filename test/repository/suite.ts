import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Analyzer } from '../../src/analyzers/analyzer.ts';
import { Completeness, Size } from '../../src/analyzers/counts.ts';
import { Distinctness, Uniqueness } from '../../src/analyzers/grouping.ts';
import { doubleMetric, failed, type Metric, succeeded } from '../../src/metrics/metric.ts';
import type { MetricsRepository } from '../../src/repository/repository.ts';
import { AnalysisRunner } from '../../src/runners/analysis-runner.ts';
import { AnalyzerContext } from '../../src/runners/analyzer-context.ts';
import { getDfFull } from '../fixtures.ts';

export const DATE_ONE = Date.UTC(2017, 9, 14, 10, 10, 10) / 1000;
export const DATE_TWO = Date.UTC(2017, 9, 15, 10, 10, 10) / 1000;
export const DATE_THREE = Date.UTC(2017, 9, 16, 10, 10, 10) / 1000;
export const REGION_EU = { Region: 'EU' };
export const REGION_NA = { Region: 'NA' };

const ATT1 = new Completeness('att1');
const BOTH = new Uniqueness(['att1', 'att2']);
export const ANALYZERS: readonly Analyzer[] = [new Size(), new Distinctness('item'), ATT1, BOTH];

/** The metrics that all tests of repositories store. */
export function analyze(): Promise<AnalyzerContext> {
  return AnalysisRunner.onData(getDfFull()).addAnalyzers(ANALYZERS).run();
}

/** The rows for the metrics of {@link analyze}, or for those with the given names. */
export function rows(
  date: number,
  tags: Readonly<Record<string, string | null>>,
  names: readonly string[] = ['Size', 'Distinctness', 'Completeness', 'Uniqueness'],
): Record<string, unknown>[] {
  return [
    { entity: 'Dataset', instance: '*', name: 'Size', value: 4 },
    { entity: 'Column', instance: 'item', name: 'Distinctness', value: 1 },
    { entity: 'Column', instance: 'att1', name: 'Completeness', value: 1 },
    { entity: 'Multicolumn', instance: 'att1,att2', name: 'Uniqueness', value: 0.25 },
  ]
    .filter(({ name }) => names.includes(name))
    .map((row) => ({ ...row, dataset_date: date, ...tags }));
}

/** Compares contexts by what their metrics say. */
export function assertSameContext(
  actual: AnalyzerContext | undefined,
  expected: AnalyzerContext,
): void {
  const describeEntry = ([analyzer, metric]: readonly [Analyzer, Metric]) => [
    analyzer.key,
    metric.entity,
    metric.instance,
    metric.name,
    metric.get(),
  ];
  assert.ok(actual);
  assert.deepEqual(actual.entries.map(describeEntry), expected.entries.map(describeEntry));
}

/** The cases that Deequ tests for each of its repositories. */
export function testRepository(name: string, create: () => Promise<MetricsRepository>): void {
  async function twoResults(): Promise<MetricsRepository> {
    const results = await analyze();
    const repository = await create();
    await repository.save({ dataSetDate: DATE_ONE, tags: REGION_EU }, results);
    await repository.save({ dataSetDate: DATE_TWO, tags: REGION_NA }, results);
    return repository;
  }

  describe(name, () => {
    test('saves and retrieves analyzer contexts', async () => {
      const results = await analyze();
      const repository = await create();
      const resultKey = { dataSetDate: DATE_ONE, tags: REGION_EU };
      await repository.save(resultKey, results);
      assertSameContext(await repository.loadByKey(resultKey), results);
      assert.equal(await repository.loadByKey({ dataSetDate: DATE_ONE }), undefined);
    });

    test('replaces what was stored under the same key', async () => {
      const results = await analyze();
      const repository = await create();
      await repository.save({ dataSetDate: 1, tags: { a: '1', b: '2' } }, results);
      const other = results.filter((analyzer) => analyzer === ATT1);
      await repository.save({ dataSetDate: 1, tags: { b: '2', a: '1' } }, other);
      assertSameContext(
        await repository.loadByKey({ dataSetDate: 1, tags: { a: '1', b: '2' } }),
        other,
      );
      assert.equal((await repository.load().get()).length, 1);
    });

    test('ignores failed metrics when saving', async () => {
      const size = [
        new Size(),
        doubleMetric('Column', 'Size', '*', succeeded(5)),
      ] as const;
      const failure = failed(new Error('error'));
      const mixed = new AnalyzerContext([
        size,
        [new Completeness('ColumnA'), doubleMetric('Column', 'Completeness', 'ColumnA', failure)],
      ]);
      const repository = await create();
      await repository.save({ dataSetDate: DATE_ONE, tags: REGION_EU }, mixed);
      assertSameContext(
        await repository.loadByKey({ dataSetDate: DATE_ONE, tags: REGION_EU }),
        new AnalyzerContext([size]),
      );
    });

    test('saves and retrieves analysis results', async () => {
      const loaded = (await twoResults()).load().after(DATE_ONE);
      assert.deepEqual(await loaded.getSuccessMetricsAsRows(), [
        ...rows(DATE_ONE, { region: 'EU' }),
        ...rows(DATE_TWO, { region: 'NA' }),
      ]);
    });

    test('only loads results within a time frame', async () => {
      const repository = await twoResults();
      await repository.save({ dataSetDate: DATE_THREE, tags: REGION_NA }, await analyze());
      const loaded = repository.load().after(DATE_TWO).before(DATE_TWO);
      assert.deepEqual(await loaded.getSuccessMetricsAsRows(), rows(DATE_TWO, { region: 'NA' }));
    });

    test('only loads results with certain tags', async () => {
      const loaded = (await twoResults()).load().after(DATE_ONE).withTagValues(REGION_EU);
      assert.deepEqual(await loaded.getSuccessMetricsAsRows(), rows(DATE_ONE, { region: 'EU' }));
    });

    test('only includes certain metrics', async () => {
      const loaded = (await twoResults()).load().after(DATE_ONE).forAnalyzers([ATT1, BOTH]);
      const names = ['Completeness', 'Uniqueness'];
      assert.deepEqual(await loaded.getSuccessMetricsAsRows(), [
        ...rows(DATE_ONE, { region: 'EU' }, names),
        ...rows(DATE_TWO, { region: 'NA' }, names),
      ]);
    });

    test('includes no metrics if asked for none', async () => {
      const loaded = (await twoResults()).load().after(DATE_ONE).forAnalyzers([]);
      assert.deepEqual(await loaded.getSuccessMetricsAsRows(), []);
    });

    test('loads nothing when the conditions exclude everything', async () => {
      const loaded = (await twoResults()).load().after(DATE_TWO).before(DATE_ONE);
      assert.deepEqual(await loaded.get(), []);
    });
  });
}
