import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Analyzer } from '../../src/analyzers/analyzer.ts';
import { Size } from '../../src/analyzers/counts.ts';
import { Distinctness } from '../../src/analyzers/grouping.ts';
import {
  type AnomalyDetectionStrategy,
  type SearchInterval,
  SimpleThresholdStrategy,
} from '../../src/anomaly/index.ts';
import { anomalyConstraint, type HistoryOptions } from '../../src/checks/anomaly.ts';
import { type DoubleMetric, doubleMetric, succeeded } from '../../src/metrics/metric.ts';
import { InMemoryMetricsRepository } from '../../src/repository/repository.ts';
import { AnalyzerContext } from '../../src/runners/analyzer-context.ts';
import { getDfEmpty, getDfWithNRows } from '../fixtures.ts';
import { check, messagesOf, resultsOf, unmet } from './helpers.ts';

const size = new Size();
const distinctness = new Distinctness(['c0', 'c1']);

/** Four earlier results whose values are their times: two of the EU and two of NA. */
async function createRepository(): Promise<InMemoryMetricsRepository> {
  const repository = new InMemoryMetricsRepository();
  for (const time of [1, 2, 3, 4]) {
    const metric = doubleMetric('Column', '', '', succeeded(time));
    await repository.save(
      { dataSetDate: time, tags: { Region: time <= 2 ? 'EU' : 'NA' } },
      new AnalyzerContext([
        [size, metric],
        [distinctness, metric],
      ]),
    );
  }
  return repository;
}

/** Finds something in the second series it gets, and refuses more than two. */
class FakeStrategy implements AnomalyDetectionStrategy {
  readonly calls: [series: readonly number[], interval?: SearchInterval][] = [];

  detect(series: readonly number[], interval?: SearchInterval) {
    this.calls.push([series, interval]);
    assert.ok(this.calls.length <= 2, 'unexpected');
    const anomaly = { value: 4, confidence: 1 };
    return this.calls.length === 2 ? [[series.length - 1, anomaly] as const] : [];
  }
}

/** Compares data with 11, 4 and no rows with the history. */
async function testHistory(
  analyzer: Analyzer<any, DoubleMetric>,
  options: HistoryOptions,
  history: readonly number[],
  newest: readonly [number, number],
  ...messages: readonly string[]
): Promise<void> {
  const strategy = new FakeStrategy();
  const constraint = anomalyConstraint(await createRepository(), strategy, analyzer, options);
  const tested = check('anomaly test').addConstraint(constraint);
  const found = [];
  for (const data of [getDfWithNRows(11), getDfWithNRows(4), getDfEmpty()]) {
    found.push(...(await messagesOf(data, tested)));
  }
  assert.deepEqual(found, ['', ...messages]);
  assert.deepEqual(
    strategy.calls.slice(0, 2),
    newest.map((value) => [[...history, value], [history.length, history.length + 1]]),
  );
}

const refused = "Can't execute the assertion: unexpected!";

test('anomaly: different analyzers', async () => {
  await testHistory(size, {}, [1, 2, 3, 4], [11, 4], unmet('4.0'), refused);
  const missing = 'Input data does not include column c0!';
  await testHistory(distinctness, {}, [1, 2, 3, 4], [1, 1], unmet('1.0'), missing);
});

test('anomaly: only results with some tags', async () => {
  const options = { withTagValues: { Region: 'EU' } };
  await testHistory(size, options, [1, 2], [11, 4], unmet('4.0'), refused);
});

test('anomaly: only results from a time on', async () => {
  await testHistory(size, { afterDate: 3 }, [3, 4], [11, 4], unmet('4.0'), refused);
});

test('anomaly: only results up to a time', async () => {
  await testHistory(size, { beforeDate: 2 }, [1, 2], [11, 4], unmet('4.0'), refused);
});

test('anomaly: the message says what stands out', async () => {
  const strategy = new SimpleThresholdStrategy({ lowerBound: 5, upperBound: 11 });
  const constraint = anomalyConstraint(await createRepository(), strategy, size, {
    hint: 'too small',
  });
  const [{ constraintResults }] = await resultsOf(
    getDfWithNRows(4),
    check().addConstraint(constraint),
  );
  const [result] = constraintResults;
  assert.equal(result.constraint, constraint);
  assert.equal(result.metric?.value, 4);
  assert.equal(
    result.message,
    `${unmet('4.0', 'too small')} [SimpleThresholdStrategy]: ` +
      'Value 4.0 is not in bounds [5.0, 11.0]',
  );
  assert.deepEqual(await messagesOf(getDfWithNRows(11), check().addConstraint(constraint)), ['']);
});

test('anomaly: a history is needed', async () => {
  const constraint = anomalyConstraint(await createRepository(), new FakeStrategy(), size, {
    afterDate: 5,
    hint: 'too early',
  });
  assert.equal(constraint.toString(), 'AnomalyConstraint(Size(None))');
  const messages = await messagesOf(getDfWithNRows(4), check().addConstraint(constraint));
  assert.deepEqual(messages, [
    "Can't execute the assertion: There have to be previous results in the MetricsRepository!!",
  ]);
});
