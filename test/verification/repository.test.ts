import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Analyzer } from '../../src/analyzers/analyzer.ts';
import { Completeness, Size } from '../../src/analyzers/counts.ts';
import { Maximum, Minimum } from '../../src/analyzers/extremes.ts';
import { Distinctness, Uniqueness } from '../../src/analyzers/grouping.ts';
import { Mean, Sum } from '../../src/analyzers/sums.ts';
import { NumMatchesAndCount, SumState } from '../../src/analyzers/state.ts';
import {
  AbsoluteChangeStrategy,
  OnlineNormalStrategy,
  RelativeRateOfChangeStrategy,
} from '../../src/anomaly/index.ts';
import { Check } from '../../src/checks/check.ts';
import { Dataset } from '../../src/data/dataset.ts';
import { doubleMetric, succeeded } from '../../src/metrics/metric.ts';
import { FileSystemMetricsRepository } from '../../src/node.ts';
import {
  InMemoryMetricsRepository,
  type MetricsRepository,
} from '../../src/repository/repository.ts';
import { AnalyzerContext } from '../../src/runners/analyzer-context.ts';
import { VerificationSuite } from '../../src/verification/suite.ts';
import { getDfWithNRows, getDfWithNumericValues } from '../fixtures.ts';
import { table } from '../helpers.ts';
import { temporaryFolders } from '../node/files.ts';

const temporaryFolder = temporaryFolders();
const onData = (data: Dataset) => new VerificationSuite().onData(data);
const key = { dataSetDate: 0 };
const size = new Size();

describe('stored results', () => {
  const data = getDfWithNumericValues();
  const completeness = new Completeness('item');
  const analyzers: Analyzer[] = [size, completeness];

  /** The data as a source that counts how often it is read. */
  function countedData() {
    const counted = { passes: 0 };
    const source = () => {
      counted.passes++;
      return data.batches();
    };
    return Object.assign(counted, { data: Dataset.fromBatches(data.schema, source) });
  }

  test('are reused', async () => {
    const stored = new Distinctness(['att1', 'att2']);
    const missing = new Uniqueness(['att2', 'item']);
    const repository = new InMemoryMetricsRepository();
    const first = await onData(data).addRequiredAnalyzer(stored).run();
    repository.save(key, first.metrics);

    const counted = countedData();
    const reusing = onData(counted.data)
      .useRepository(repository)
      .reuseExistingResultsForKey(key)
      .addRequiredAnalyzer(stored);
    const reused = await reusing.run();
    assert.equal(counted.passes, 0);
    assert.equal(reused.metric(stored), first.metric(stored));

    const { metrics } = await reusing.addRequiredAnalyzer(missing).run();
    assert.equal(counted.passes, 1);
    for (const analyzer of [stored, missing]) {
      assert.equal(metrics.metric(analyzer)?.value, (await analyzer.calculate(data)).value);
    }
  });

  test('can be required', async () => {
    const repository = new InMemoryMetricsRepository();
    repository.save(key, (await onData(data).addRequiredAnalyzer(size).run()).metrics);
    const run = () =>
      onData(data)
        .addCheck(new Check('error', 'check').hasSize((value) => value === 6))
        .useRepository(repository)
        .reuseExistingResultsForKey(key, { failIfResultsMissing: true });
    assert.equal((await run().run()).status, 'success');
    await assert.rejects(run().addRequiredAnalyzer(completeness).run(), {
      code: 'REUSING_NOT_POSSIBLE_RESULTS_MISSING',
      message:
        'Could not find all necessary results in the MetricsRepository, the calculation of ' +
        'the metrics for these analyzers would be needed: Completeness(item,None,None)',
    });
  });

  test('are saved', async () => {
    const repository = new InMemoryMetricsRepository();
    const { metrics } = await onData(data)
      .useRepository(repository)
      .addRequiredAnalyzers(analyzers)
      .saveOrAppendResult(key)
      .run();
    assert.equal(metrics.entries.length, 2);
    assert.deepEqual(repository.loadByKey(key)?.entries, metrics.entries);

    for (const analyzer of analyzers) {
      await onData(data)
        .useRepository(repository)
        .addRequiredAnalyzer(analyzer)
        .saveOrAppendResult(key)
        .run();
    }
    assert.deepEqual(
      repository.loadByKey(key)?.successMetricsAsRows(),
      metrics.successMetricsAsRows(),
    );
  });

  test('are replaced by newer ones', async () => {
    const repository = new InMemoryMetricsRepository();
    const old = doubleMetric('Dataset', '', '', succeeded(100));
    repository.save(key, new AnalyzerContext([[size, old]]));
    const { metrics } = await onData(data)
      .useRepository(repository)
      .addRequiredAnalyzers(analyzers)
      .saveOrAppendResult(key)
      .run();
    const stored = repository.loadByKey(key)!;
    assert.deepEqual(stored.successMetricsAsRows(), metrics.successMetricsAsRows());
    assert.equal(stored.metric(size)?.value, 6);
  });

  test('need a repository', async () => {
    const strategy = new AbsoluteChangeStrategy({ maxRateIncrease: 1 });
    for (const run of [
      onData(data).reuseExistingResultsForKey(key),
      onData(data).saveOrAppendResult(key),
      onData(data).addAnomalyCheck(strategy, size),
    ]) {
      await assert.rejects(run.run(), { code: 'INVALID_ARGUMENT' });
    }
  });
});

describe('anomaly checks', () => {
  /** Sizes from 1 to 4 at the times 1 to 4. */
  function createRepository(): MetricsRepository {
    const repository = new InMemoryMetricsRepository();
    for (const time of [1, 2, 3, 4]) {
      const context = new AnalyzerContext([
        [size, doubleMetric('Column', '', '', succeeded(time))],
      ]);
      const Region = time <= 2 ? 'EU' : 'NA';
      repository.save({ dataSetDate: time, tags: { Region } }, context);
    }
    return repository;
  }
  const change = (limit: number) =>
    new AbsoluteChangeStrategy({ maxRateDecrease: -limit, maxRateIncrease: limit });
  const run = (repository: MetricsRepository) =>
    onData(getDfWithNRows(11))
      .useRepository(repository)
      .addRequiredAnalyzer(new Completeness('item'))
      .saveOrAppendResult({ dataSetDate: 5 });

  test('compare with the history before the results are saved', async () => {
    const repository = createRepository();
    const failing = await run(repository)
      .addAnomalyCheck(change(2), size, { level: 'warning', description: 'Anomaly check to fail' })
      .run();
    assert.equal(failing.status, 'warning');
    assert.deepEqual(failing.checkResultsAsRows(), [
      {
        check: 'Anomaly check to fail',
        check_level: 'Warning',
        check_status: 'Warning',
        constraint: 'AnomalyConstraint(Size(None))',
        constraint_status: 'Failure',
        constraint_message:
          'Value: 11.0 does not meet the constraint requirement! [AbsoluteChangeStrategy]: ' +
          'Change of 7.0 is not in bounds [-2.0, 2.0]. Order=1',
      },
    ]);

    const limited = await run(repository)
      .addAnomalyCheck(change(7), size, {
        level: 'error',
        description: 'Anomaly check to succeed',
        withTagValues: {},
        afterDate: 0,
        beforeDate: 11,
      })
      .run();
    assert.equal(limited.status, 'success');

    const byDefault = await run(repository).addAnomalyCheck(change(7), size).run();
    const [check] = byDefault.checkResults.keys();
    assert.equal(byDefault.status, 'success');
    assert.deepEqual(
      [check.level, check.description],
      ['warning', 'Anomaly check for Size(None)'],
    );
  });

  test('put the hint before what stands out', async () => {
    const { failures } = await run(createRepository())
      .addAnomalyCheck(change(2), size, { hint: 'Too many rows.' })
      .run();
    assert.deepEqual(
      failures.map(({ message, check }) => [check.level, message]),
      [
        [
          'warning',
          'Value: 11.0 does not meet the constraint requirement! Too many rows. ' +
            '[AbsoluteChangeStrategy]: Change of 7.0 is not in bounds [-2.0, 2.0]. Order=1',
        ],
      ],
    );
  });

  test('share the analyzer of another check', async () => {
    const repository = createRepository();
    const failing = await run(repository)
      .addCheck(new Check('error', 'group-1').hasSize((value) => value === 11))
      .addAnomalyCheck(change(2), size, { description: 'Anomaly check to fail' })
      .run();
    const statuses = [...failing.checkResults.values()].map(({ status }) => status);
    assert.deepEqual(statuses, ['success', 'warning']);
    const succeeding = await run(repository)
      .addAnomalyCheck(change(7), size, { level: 'error', afterDate: 0, beforeDate: 11 })
      .run();
    assert.equal(succeeding.status, 'success');
  });

  const SCHEMA = 'item STRING, origin STRING, sales INT, marketplace STRING';
  const day = (month: number, date: number) => Date.UTC(2018, month - 1, date) / 1000;

  for (const [name, create] of [
    ['in memory', () => new InMemoryMetricsRepository()],
    [
      'in a file',
      async () => new FileSystemMetricsRepository(`${await temporaryFolder()}/metrics.json`),
    ],
  ] as const) {
    test(`with a month of results ${name}`, async () => {
      const repository = await create();
      const mean = new Mean('sales');
      for (let date = 1; date <= 30; date++) {
        for (const [marketplace, rows, sales] of [
          ['EU', Math.floor(date / 3), date * 7],
          ['NA', date, date * 9],
        ] as const) {
          await repository.save(
            { dataSetDate: day(7, date), tags: { marketplace } },
            new AnalyzerContext([
              [size, doubleMetric('Dataset', '*', 'Size', succeeded(rows))],
              [mean, doubleMetric('Column', 'sales', 'Mean', succeeded(sales))],
            ]),
          );
        }
      }
      const data = table(SCHEMA, [
        ['item1', 'US', 100, 'EU'],
        ['item1', 'US', 1000, 'EU'],
        ['item1', 'US', 20, 'EU'],
        ['item2', 'DE', 20, 'EU'],
        ['item2', 'DE', 333, 'EU'],
        ['item3', null, 12, 'EU'],
        ['item4', null, 45, 'EU'],
        ['item5', null, 123, 'EU'],
      ]);
      const history = {
        withTagValues: { marketplace: 'EU' },
        afterDate: day(1, 1),
        beforeDate: day(8, 1),
      };
      const today = { dataSetDate: day(8, 1), tags: { marketplace: 'EU' } };
      const result = await onData(data)
        .addCheck('error', 'check', (check) =>
          check
            .isComplete('item')
            .isComplete('origin')
            .isContainedIn('marketplace', ['EU'])
            .isNonNegative('sales'),
        )
        .addRequiredAnalyzers([new Maximum('sales'), new Minimum('sales')])
        .useRepository(repository)
        .addAnomalyCheck(new AbsoluteChangeStrategy({ maxRateDecrease: 0 }), size, {
          level: 'error',
          description: 'Size only increases',
          ...history,
        })
        .addAnomalyCheck(
          new OnlineNormalStrategy({ upperDeviationFactor: 2, ignoreAnomalies: false }),
          mean,
          { description: 'Sales mean within 2 standard deviations', ...history },
        )
        .saveOrAppendResult(today)
        .run();
      const statuses = [...result.checkResults].map(([check, { status }]) => [
        check.description,
        status,
      ]);
      assert.deepEqual(statuses, [
        ['check', 'error'],
        ['Size only increases', 'error'],
        ['Sales mean within 2 standard deviations', 'success'],
      ]);
      assert.equal((await repository.loadByKey(today))?.metric(mean)?.value, 206.625);
    });
  }

  test('require a measurement of the requested metric after filtering, including zero', async () => {
    const repository = new InMemoryMetricsRepository();
    const orders = { table: 'orders' };
    const data = getDfWithNRows(1);
    for (const [dataSetDate, tags, rows, analyzer] of [
      [1, orders, 0, size],
      [2, orders, 1, new Completeness('c0')],
      [3, { table: 'items' }, 1, size],
    ] as const) {
      await onData(getDfWithNRows(rows))
        .useRepository(repository)
        .saveOrAppendResult({ dataSetDate, tags })
        .addRequiredAnalyzer(analyzer)
        .run();
    }

    const check = (afterDate: number) =>
      onData(data)
        .useRepository(repository)
        .addAnomalyCheck(change(0), size, { level: 'error', withTagValues: orders, afterDate })
        .run();
    const missing = await check(2);
    assert.equal(missing.status, 'error');
    assert.equal(
      missing.failures[0].message,
      "Can't execute the assertion: There have to be previous results in the MetricsRepository!!",
    );
    const fromZero = await check(1);
    assert.match(fromZero.failures[0].message ?? '', /Change of 1\.0 /u);
  });

  test('without a history', async () => {
    const repository = new InMemoryMetricsRepository();
    const strategy = new RelativeRateOfChangeStrategy({ maxRateIncrease: 2 });
    const check = (rows: number, dataSetDate: number) =>
      onData(getDfWithNRows(rows))
        .useRepository(repository)
        .saveOrAppendResult({ dataSetDate })
        .addAnomalyCheck(strategy, size)
        .run();
    const [yesterday, today] = [await check(2, 1), await check(5, 2)];
    assert.deepEqual(yesterday.failures.map(({ message }) => message), [
      "Can't execute the assertion: There have to be previous results in the MetricsRepository!!",
    ]);
    assert.deepEqual(today.failures.map(({ message }) => message), [
      'Value: 5.0 does not meet the constraint requirement! [RelativeRateOfChangeStrategy]: ' +
        'Change of 2.5 is not in bounds [-1.7976931348623157E308, 2.0]. Order=1',
    ]);
    const rows = await repository.load().forAnalyzers([size]).getSuccessMetricsAsRows();
    const sizes = rows.map(({ dataset_date, value }) => [dataset_date, value]);
    assert.deepEqual(sizes, [
      [1, 2],
      [2, 5],
    ]);
  });
});

describe('states', () => {
  const data = getDfWithNumericValues();
  const [sum, completeness] = [new Sum('att2'), new Completeness('att1')];

  test('are given to the persister', async () => {
    const states: [Analyzer, unknown][] = [];
    await onData(data)
      .addRequiredAnalyzers([sum, completeness])
      .saveStatesWith({
        persist: (analyzer, state) => {
          states.push([analyzer, state]);
        },
      })
      .run();
    assert.deepEqual(states, [
      [sum, new SumState(18)],
      [completeness, new NumMatchesAndCount(6, 6)],
    ]);
  });

  test('of earlier data are added', async () => {
    const load = (analyzer: Analyzer): any =>
      analyzer.key === sum.key ? new SumState(18) : new NumMatchesAndCount(0, 6);
    const result = await onData(data)
      .addRequiredAnalyzers([sum, completeness])
      .aggregateWith({ load })
      .run();
    assert.equal(result.metric(sum)?.value, 36);
    assert.equal(result.metric(completeness)?.value, 0.5);
  });
});
