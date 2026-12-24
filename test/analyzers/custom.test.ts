import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ColumnCount, ColumnExists } from '../../src/analyzers/columns.ts';
import { AggregatedMetricState, CustomAggregator } from '../../src/analyzers/custom.ts';
import type { Dataset } from '../../src/data/dataset.ts';
import { getDfWithStringColumns } from '../fixtures.ts';
import { assertFailed, parts, table, valueOf } from '../helpers.ts';

/** Adds up some columns of the rows with the same value in another one. */
const totalsBy = (group: string, names: string[]) => async (data: Dataset) => {
  const totals = new Map<string, number>();
  let all = 0;
  for (const row of (await data.toRows()) as Record<string, any>[]) {
    const amount = names.reduce((sum, name) => sum + row[name], 0);
    totals.set(row[group], (totals.get(row[group]) ?? 0) + amount);
    all += amount;
  }
  return new AggregatedMetricState(totals, all);
};

const products = table('product STRING, region STRING', [
  ['ProductA', 'North'],
  ['ProductA', 'South'],
  ['ProductB', 'East'],
  ['ProductA', 'West'],
]);

describe('CustomAggregator', () => {
  test('divides the counts by the total', async () => {
    const analyzer = new CustomAggregator(
      () => new AggregatedMetricState({ ProductA: 50, ProductB: 45 }, 100),
      'ProductSales',
      'category',
    );
    const shares = new Map([['ProductA', 0.5], ['ProductB', 0.45]]);
    const metric = await analyzer.calculate(products);
    assert.deepEqual(parts(metric), ['Column', 'ProductSales', 'category', shares]);
  });

  test('may have no counts', async () => {
    const analyzer = new CustomAggregator(
      () => new AggregatedMetricState({}, 100),
      'WebsiteTraffic',
      'page',
    );
    assert.deepEqual(await valueOf(analyzer, products), new Map());
  });

  test('fails when the function does', async () => {
    const analyzer = new CustomAggregator(() => {
      throw new Error('Test failure');
    }, 'ProductSales', 'category');
    const metric = await analyzer.calculate(products);
    assertFailed(metric, 'METRIC_CALCULATION', 'Metric computation failed: Test failure');
    assert.deepEqual([metric.name, metric.instance], ['ProductSales', 'category']);
  });

  test('gives the function the data', async () => {
    const analyzer = new CustomAggregator(async (data) => {
      if ((await data.count()) === 0) {
        throw new Error('No data to analyze');
      }
      return new AggregatedMetricState({ ProductA: 0, ProductB: 0 }, 1);
    }, 'ProductSales');
    assert.equal((await analyzer.calculate(products)).success, true);
    assertFailed(
      await analyzer.calculate(products.where('false')),
      'METRIC_CALCULATION',
      'Metric computation failed: No data to analyze',
    );
  });

  test('shares of the rows with a status', async () => {
    const data = table('productName STRING, status STRING', [
      ['thingA', 'IN_TRANSIT'],
      ['thingA', 'DELAYED'],
      ['thingB', 'DELAYED'],
      ['thingC', 'IN_TRANSIT'],
      ['thingD', 'DELAYED'],
      ['thingC', 'UNKNOWN'],
      ['thingC', 'UNKNOWN'],
      ['thingE', 'DELAYED'],
    ]).withColumn('one', '1');
    const analyzer = new CustomAggregator(totalsBy('status', ['one']), 'ProductStatus');
    const metric = await analyzer.calculate(data);
    assert.equal(metric.instance, 'Dataset');
    assert.deepEqual(
      metric.get(),
      new Map([['IN_TRANSIT', 0.25], ['DELAYED', 0.5], ['UNKNOWN', 0.25]]),
    );
  });

  test('shares of several numbers added up', async () => {
    const percentages = async (aggregator: ReturnType<typeof totalsBy>, data: Dataset) => {
      const shares = await valueOf(new CustomAggregator(aggregator, 'Usage'), data);
      return Object.fromEntries(
        [...shares].map(([name, share]) => [name, Math.floor(share * 100)]),
      );
    };
    const content = table('type STRING, views INT, likes INT, shares INT', [
      ['Video', 1000, 150, 300],
      ['Article', 500, 100, 150],
      ['Video', 1500, 200, 450],
      ['Article', 300, 50, 70],
      ['Video', 1200, 180, 320],
    ]);
    assert.deepEqual(
      await percentages(totalsBy('type', ['views', 'likes', 'shares']), content),
      { Video: 81, Article: 18 },
    );
    const resources = table('service STRING, cpu INT, memory INT, storage INT', [
      ['Compute', 400, 120, 150],
      ['Storage', 100, 30, 500],
      ['Database', 200, 80, 100],
      ['Compute', 450, 130, 250],
      ['Database', 230, 95, 120],
    ]);
    assert.deepEqual(
      await percentages(totalsBy('service', ['cpu', 'memory', 'storage']), resources),
      { Compute: 50, Storage: 21, Database: 27 },
    );
  });
});

describe('ColumnCount and ColumnExists', () => {
  test('counts the columns', async () => {
    const metric = await new ColumnCount().calculate(getDfWithStringColumns());
    assert.deepEqual(parts(metric), ['Dataset', 'ColumnCount', '*', 5]);
    assert.equal(new ColumnCount().rowLevelColumn(), undefined);
  });

  test('is 1 for a column of that name, in the same case', async () => {
    const data = getDfWithStringColumns();
    assert.deepEqual(
      parts(await new ColumnExists('Address Line 1').calculate(data)),
      ['Dataset', 'ColumnExists', 'Address Line 1', 1],
    );
    assert.equal(await valueOf(new ColumnExists('address line 1'), data), 0);
    assert.equal(await valueOf(new ColumnExists('City'), data), 0);
  });
});
