import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Completeness, Size } from '../../src/analyzers/counts.ts';
import { Histogram } from '../../src/analyzers/histogram.ts';
import { Mean } from '../../src/analyzers/sums.ts';
import { Check, isOne } from '../../src/checks/check.ts';
import type { Dataset } from '../../src/data/dataset.ts';
import { FileSystemMetricsRepository } from '../../src/node.ts';
import { InMemoryMetricsRepository } from '../../src/repository/repository.ts';
import { InMemoryStateProvider } from '../../src/states/in-memory.ts';
import { VerificationSuite } from '../../src/verification/suite.ts';
import { table } from '../helpers.ts';
import { temporaryFolders } from '../node/files.ts';

const temporaryFolder = temporaryFolders();
const suite = new VerificationSuite();
const SCHEMA =
  'item STRING NOT NULL, origin STRING, sales INT NOT NULL, marketplace STRING NOT NULL';

/** Runs a check on each part of a table and keeps the states. */
function statesOf(check: Check<any, any>, parts: readonly Dataset[]) {
  return Promise.all(
    parts.map(async (part) => {
      const states = new InMemoryStateProvider();
      await suite.onData(part).addCheck(check).saveStatesWith(states).run();
      return states;
    }),
  );
}

test('a partition of unknown predicates still counts towards compliance', async () => {
  const schema = 'x INT, selected BOOLEAN';
  const unknown = table(schema, [[null, true], [null, true], [4, false]]);
  const positive = table(schema, [[1, true]]);
  const check = new Check('error', 'positive').satisfies('x > 0', 'rule', { where: 'selected' });
  const full = await suite.onData(unknown.union(positive)).addCheck(check).run();
  assert.equal(full.status, 'error');
  assert.equal(full.successMetricsAsRows()[0].value, 1 / 3);
  for (const parts of [[unknown, positive], [positive, unknown]]) {
    const states = await statesOf(check, parts);
    const incremental = await suite.onData(parts[1]).addCheck(check).aggregateWith(states[0]).run();
    assert.equal(incremental.status, 'error');
    assert.equal(incremental.successMetricsAsJson(), full.successMetricsAsJson());
    const merged = await suite.runOnAggregatedStates(schema, [check], states);
    assert.equal(merged.successMetricsAsJson(), full.successMetricsAsJson());
  }
  const states = await statesOf(check, [unknown, unknown]);
  const empty = await suite.runOnAggregatedStates(schema, [check], states);
  assert.equal(empty.metrics.allMetrics[0].error?.code, 'EMPTY_STATE');
  assert.equal(empty.successMetricsAsRows().length, 0);
});

test('a table in two partitions', async () => {
  const partitions = {
    partitionA: table(SCHEMA, [
      ['item1', 'US', 100, 'EU'],
      ['item2', 'DE', 20, 'EU'],
    ]),
    partitionB: table(SCHEMA, [
      ['item1', 'US', 1000, 'NA'],
      ['item2', 'DE', 333, 'typo'],
      ['item3', null, 12, 'NA'],
      ['item4', null, 45, 'NA'],
      ['item5', null, 123, 'NA'],
    ]),
  };
  const check = new Check('error', 'table checks')
    .isComplete('item')
    .isComplete('origin')
    .isContainedIn('marketplace', ['EU', 'NA'])
    .isNonNegative('sales');
  const repository = new FileSystemMetricsRepository(`${await temporaryFolder()}/metrics.json`);
  const keyOf = (target: string) => ({ dataSetDate: 1_530_403_200, tags: { target } });
  const valuesOf = async (target: string) =>
    (await repository.loadByKey(keyOf(target)))?.successMetricsAsRows().map(({ value }) => value);

  const partitionStates: InMemoryStateProvider[] = [];
  for (const [name, data] of Object.entries(partitions)) {
    const states = new InMemoryStateProvider();
    await suite
      .onData(data)
      .addCheck(check)
      .saveStatesWith(states)
      .useRepository(repository)
      .saveOrAppendResult(keyOf(name))
      .run();
    partitionStates.push(states);
  }
  const result = await suite.runOnAggregatedStates(SCHEMA, [check], partitionStates, {
    repository,
    saveOrAppendResultsWithKey: keyOf('table'),
  });

  assert.deepEqual(await valuesOf('partitionA'), [1, 1, 1, 1]);
  assert.deepEqual(await valuesOf('partitionB'), [1, 2 / 5, 4 / 5, 1]);
  assert.deepEqual(await valuesOf('table'), [1, 4 / 7, 6 / 7, 1]);
  const messages = result.checkResults.get(check)?.constraintResults.map(({ message }) => message);
  assert.equal(result.status, 'error');
  assert.deepEqual(messages, [
    undefined,
    'Value: 0.5714285714285714 does not meet the constraint requirement!',
    'Value: 0.8571428571428571 does not meet the constraint requirement!',
    undefined,
  ]);
});

describe('states of parts', () => {
  const sales = table(SCHEMA, [
    ['item1', 'US', 100, 'EU'],
    ['item1', 'US', 1000, 'NA'],
    ['item1', 'US', 20, 'IN'],
    ['item2', 'DE', 20, 'EU'],
    ['item2', 'DE', 333, 'NA'],
    ['item3', null, 12, 'NA'],
    ['item4', null, 45, 'NA'],
    ['item5', null, 123, 'NA'],
  ]);
  const parts = ['NA', 'EU', 'IN'].map((name) => sales.where(`marketplace = '${name}'`));

  test('give the same results as all data', async () => {
    const moreThanHalf = (value: number) => value > 0.5;
    const check = new Check('error', 'check')
      .isComplete('item')
      .isNonNegative('sales')
      .isContainedIn('marketplace', ['EU', 'NA', 'IN'])
      .hasApproxCountDistinct('item', (value) => value < 10)
      .hasUniqueness(['item'], moreThanHalf)
      .hasUniqueValueRatio(['item'], moreThanHalf);
    const states = await statesOf(check, parts);
    const merged = await suite.runOnAggregatedStates(SCHEMA, [check], states);
    const direct = await suite.onData(sales).addCheck(check).run();
    assert.equal(merged.checkResultsAsJson(), direct.checkResultsAsJson());
    assert.equal(merged.successMetricsAsJson(), direct.successMetricsAsJson());
    assert.deepEqual(
      merged.failures.map(({ message }) => message),
      ['Value: 0.375 does not meet the constraint requirement!'],
    );
  });

  test('are replaced when a part changes', async () => {
    const schema = 'id LONG NOT NULL, manufacturerName STRING, countryCode STRING NOT NULL';
    const [de, us, cn, updated] = [
      [
        [1, 'ManufacturerA', 'DE'],
        [2, 'ManufacturerB', 'DE'],
      ],
      [
        [3, 'ManufacturerD', 'US'],
        [4, 'ManufacturerE', 'US'],
        [5, 'ManufacturerF', 'US'],
      ],
      [
        [6, 'ManufacturerG', 'CN'],
        [7, 'ManufacturerH', 'CN'],
      ],
      [
        [3, 'ManufacturerDNew', 'US'],
        [4, null, 'US'],
        [5, 'ManufacturerFNew http://clickme.com', 'US'],
      ],
    ].map((rows) => table(schema, rows));
    const check = new Check('warning', 'a check')
      .isComplete('manufacturerName')
      .containsURL('manufacturerName', (value) => value === 0)
      .isContainedIn('countryCode', ['DE', 'US', 'CN']);
    const [deStates, usStates, cnStates, updatedStates] = await statesOf(check, [
      de,
      us,
      cn,
      updated,
    ]);
    const run = (states: InMemoryStateProvider) =>
      suite.runOnAggregatedStates(schema, [check], [deStates, states, cnStates]);
    const valuesOf = async (states: InMemoryStateProvider) =>
      (await run(states)).successMetricsAsRows().map(({ value }) => value);
    assert.equal((await run(usStates)).status, 'success');
    assert.deepEqual(await valuesOf(usStates), [1, 0, 1]);
    assert.equal((await run(updatedStates)).status, 'warning');
    assert.deepEqual(await valuesOf(updatedStates), [6 / 7, 1 / 7, 1]);
  });

  test('can come with more analyzers and be saved again', async () => {
    const check = new Check('error', 'check').isComplete('origin');
    const [size, mean] = [new Size(), new Mean('sales')];
    const loaders = await Promise.all(
      parts.map(async (part) => {
        const states = new InMemoryStateProvider();
        const run = suite.onData(part).addCheck(check).addRequiredAnalyzers([size, mean]);
        await run.saveStatesWith(states).run();
        return states;
      }),
    );
    const [repository, all] = [new InMemoryMetricsRepository(), new InMemoryStateProvider()];
    const key = { dataSetDate: 1 };
    repository.save(key, (await suite.onData(sales).addRequiredAnalyzer(size).run()).metrics);
    const result = await suite.runOnAggregatedStates(sales.schema, [check], loaders, {
      requiredAnalyzers: [mean],
      saveStatesWith: all,
      repository,
      saveOrAppendResultsWithKey: key,
    });
    assert.equal(result.metric(mean)?.value, 1653 / 8);
    assert.deepEqual(repository.loadByKey(key)?.analyzers, [
      size,
      mean,
      new Completeness('origin'),
    ]);
    const again = await suite.runOnAggregatedStates(sales.schema, [check], [all], {
      requiredAnalyzers: [mean],
    });
    assert.equal(again.successMetricsAsJson(), result.successMetricsAsJson());
  });

  test('may be missing or not fit the schema', async () => {
    const check = new Check('error', 'check')
      .isComplete('item')
      .isComplete('nope')
      .hasMean('item', isOne);
    const states = await statesOf(new Check('error', '').hasSize(isOne), parts);
    const { checkResults } = await suite.runOnAggregatedStates(SCHEMA, [check], states, {
      allowMissingStates: true,
    });
    assert.deepEqual(
      checkResults.get(check)?.constraintResults.map(({ message }) => message),
      [
        "Missing Analysis, can't run the constraint!",
        'Input data does not include column nope!',
        'Expected type of column item to be one of (ByteType,ShortType,IntegerType,LongType,' +
          'FloatType,DoubleType,DecimalType), but found StringType instead!',
      ],
    );
  });
});

test('histograms of the same data can be added', async () => {
  const data = table('id LONG', [[1], [2], [3], [4], [5]]);
  const analyzer = new Histogram('id');
  const once = await analyzer.computeStateFrom(data);
  assert.ok(once);
  const twice = analyzer.computeMetricFrom(once.sum(once));
  const counts = [...twice.get().values.values()].map(({ absolute }) => absolute);
  assert.deepEqual(counts, [2, 2, 2, 2, 2]);
});
