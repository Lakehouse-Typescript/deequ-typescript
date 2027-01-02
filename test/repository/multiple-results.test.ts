import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  InMemoryMetricsRepository,
  type MetricsRepositoryMultipleResultsLoader,
  type ResultKey,
} from '../../src/repository/repository.ts';
import { AnalyzerContext } from '../../src/runners/analyzer-context.ts';
import { analyze, ANALYZERS, DATE_ONE, DATE_TWO, REGION_EU, REGION_NA, rows } from './suite.ts';

async function load(...keys: ResultKey[]): Promise<MetricsRepositoryMultipleResultsLoader> {
  const repository = new InMemoryMetricsRepository();
  const results = await analyze();
  for (const key of keys) {
    repository.save(key, results);
  }
  return repository.load();
}

/** Checks the rows and that the JSON says the same. */
async function assertRows(
  loader: MetricsRepositoryMultipleResultsLoader,
  expected: readonly Record<string, unknown>[],
  withTags?: readonly string[],
): Promise<void> {
  assert.deepEqual(await loader.getSuccessMetricsAsRows(withTags), expected);
  assert.deepEqual(JSON.parse(await loader.getSuccessMetricsAsJson(withTags)), expected);
}

describe('rows of one result', () => {
  const save = (tags: Readonly<Record<string, string>>) => load({ dataSetDate: DATE_ONE, tags });

  test('have the date and the tags', async () => {
    await assertRows(await save(REGION_EU), rows(DATE_ONE, { region: 'EU' }));
  });

  test('only include requested metrics', async () => {
    const loader = (await save(REGION_EU)).forAnalyzers([ANALYZERS[2], ANALYZERS[3]]);
    const names = ['Completeness', 'Uniqueness'];
    await assertRows(loader, rows(DATE_ONE, { region: 'EU' }, names));
  });

  test('turn tags into valid column names', async () => {
    await assertRows(await save({ 'Re%%^gion!/': 'EU' }), rows(DATE_ONE, { region: 'EU' }));
  });

  test('avoid duplicate column names', async () => {
    await assertRows(await save({ name: 'EU' }), rows(DATE_ONE, { name_2: 'EU' }));
  });

  test('only include some tags if requested', async () => {
    const loader = await save({ Region: 'EU', 'Data Set Name': 'Some' });
    await assertRows(loader, rows(DATE_ONE, { region: 'EU' }), ['Region']);
  });

  test('are empty for a context without entries', async () => {
    const repository = new InMemoryMetricsRepository();
    repository.save({ dataSetDate: DATE_ONE, tags: REGION_EU }, AnalyzerContext.empty);
    await assertRows(repository.load(), []);
  });
});

describe('rows of several results', () => {
  const EU = { dataSetDate: DATE_ONE, tags: REGION_EU };
  const NA = { dataSetDate: DATE_TWO, tags: REGION_NA };

  test('keep separate columns for tags that normalize to the same name', async () => {
    const loader = await load(
      { dataSetDate: DATE_ONE, tags: { AB: 'one' } },
      { dataSetDate: DATE_TWO, tags: { 'A B': 'two', AB: 'three' } },
    );
    await assertRows(loader, [
      ...rows(DATE_ONE, { ab: 'one', ab_2: null }),
      ...rows(DATE_TWO, { ab: 'three', ab_2: 'two' }),
    ]);
    await assertRows(loader, [
      ...rows(DATE_ONE, { ab: null }),
      ...rows(DATE_TWO, { ab: 'two' }),
    ], ['A B']);
  });

  test('follow each other', async () => {
    await assertRows(await load(EU, NA), [
      ...rows(DATE_ONE, { region: 'EU' }),
      ...rows(DATE_TWO, { region: 'NA' }),
    ]);
  });

  test('are empty when no result fits', async () => {
    await assertRows((await load(EU, NA)).after(DATE_TWO).before(DATE_ONE), []);
  });

  test('have null for tags that only others have', async () => {
    const loader = await load(
      { dataSetDate: DATE_ONE, tags: { Region: 'EU', dataset_name: 'Some' } },
      { dataSetDate: DATE_TWO, tags: { Region: 'NA', dataset_version: '2.0' } },
    );
    await assertRows(loader, [
      ...rows(DATE_ONE, { region: 'EU', dataset_name: 'Some', dataset_version: null }),
      ...rows(DATE_TWO, { region: 'NA', dataset_name: null, dataset_version: '2.0' }),
    ]);
  });
});
