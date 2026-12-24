import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatasetMatchAnalyzer, DatasetMatchState } from '../../src/analyzers/dataset-match.ts';
import type { Dataset } from '../../src/data/dataset.ts';
import { AnalysisRunner } from '../../src/runners/analysis-runner.ts';
import { table } from './tables.ts';

const ROWS = [
  [100, 'Furniture', 'Product 1', 25],
  [101, 'Cosmetics', 'Product 2', 20],
  [102, 'Furniture', 'Product 3', 30],
  [103, 'Electronics', 'Product 4', 10],
  [104, 'Electronics', 'Product 5', 50],
];
const data = table('id|product|product_id|units', ROWS);
const modified = table(
  'id|product|product_id|units',
  ROWS.map(([id, ...rest]) => [id === 100 ? 99 : id, ...rest]),
);
const renamed = table('id_renamed|product|product_id|units', ROWS);
const always = () => true;

test('dataset match: the metric', async () => {
  const product = { product: 'product' };
  for (const [other, keys, matchColumnMappings, value] of [
    [modified, { id: 'id' }, undefined, 0.8],
    [data, { id: 'id' }, undefined, 1],
    [renamed, { id: 'id_renamed' }, undefined, 1],
    [modified, { id: 'id', product: 'product' }, undefined, 0.8],
    [renamed, { id: 'id_renamed', product: 'product' }, undefined, 1],
    [data, { id: 'id', product: 'product' }, product, 1],
    [data.withColumn('newColumn', '1'), { id: 'id', product: 'product' }, product, 1],
  ] as [Dataset<any>, Record<string, string>, Record<string, string> | undefined, number][]) {
    const analyzer = new DatasetMatchAnalyzer(other, keys, always, { matchColumnMappings });
    const metric = await analyzer.calculate(data);
    assert.equal(metric.value, value);
    assert.deepEqual(
      [metric.entity, metric.name, metric.instance],
      ['Dataset', 'DataSynchronization', ''],
    );
  }
});

test('dataset match: datasets that cannot be compared', async () => {
  const dates = data.selectExpr("date_add(DATE '2024-01-01', id) AS id", 'product', 'units');
  for (const [other, keys, message] of [
    [dates, { id: 'id' }, 'Non key columns in the given data frames do not match.'],
    [dates, { units: 'id' }, 'Comparison failed due to Cannot apply = to INT and DATE'],
    [data, { id: 'id2' }, 'The following key columns were not found in the second dataset: id2'],
    [data, { id2: 'id' }, 'The following key columns were not found in the first dataset: id2'],
    [data.limit(4), { id: 'id' }, 'The row counts of the two data frames do not match.'],
  ] as [Dataset<any>, Record<string, string>, string][]) {
    const analyzer = new DatasetMatchAnalyzer(other, keys, always, {
      matchColumnMappings: 'units' in keys ? { product: 'product' } : undefined,
    });
    const metric = await analyzer.calculate(data);
    assert.equal(metric.error?.code, 'METRIC_CALCULATION');
    assert.equal(metric.error?.message, message);
  }
  const none = new DatasetMatchAnalyzer(data.limit(0), { id: 'id' }, always);
  assert.equal((await none.calculate(data.limit(0))).value, NaN);
});

test('dataset match: states', async () => {
  const analyzer = new DatasetMatchAnalyzer(modified, { id: 'id' }, () => false);
  const state = await analyzer.computeStateFrom(data);
  assert.deepEqual(state, new DatasetMatchState(4, 5));
  assert.equal(state.sum(new DatasetMatchState(1, 5)).metricValue(), 0.5);
  assert.equal(new DatasetMatchState(0, 0).metricValue(), NaN);
  const failure = analyzer.computeMetricFrom(undefined);
  assert.equal(failure.error?.message, 'No state available for DataSynchronizationAnalyzer');
});

test('dataset match: text and identity', async () => {
  const mapping = { id: 'id', product: 'product' };
  const analyzer = new DatasetMatchAnalyzer(modified, mapping, always, {
    matchColumnMappings: { units: 'units' },
  });
  assert.equal(
    analyzer.toString(),
    'DatasetMatchAnalyzer([id: int, product: string ... 2 more fields],' +
      'Map(id -> id, product -> product),<function1>,Some(Map(units -> units)))',
  );
  assert.deepEqual(analyzer.columns, ['id', 'product', 'units']);
  const small = new DatasetMatchAnalyzer(data.select('id'), { id: 'id' }, always);
  assert.equal(small.toString(), 'DatasetMatchAnalyzer([id: int],Map(id -> id),<function1>,None)');

  const byId = [data, modified].map(
    (other) => new DatasetMatchAnalyzer(other, { id: 'id' }, always),
  );
  assert.equal(byId[0].toString(), byId[1].toString());
  const context = await AnalysisRunner.onData(data).addAnalyzers(byId).run();
  assert.deepEqual(byId.map((item) => context.metric(item)?.value), [1, 0.8]);
});
