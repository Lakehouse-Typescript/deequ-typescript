import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Analyzer } from '../../src/analyzers/analyzer.ts';
import { ColumnCount, ColumnExists } from '../../src/analyzers/columns.ts';
import { Size } from '../../src/analyzers/counts.ts';
import {
  CountDistinct,
  Distinctness,
  Entropy,
  Uniqueness,
  UniqueValueRatio,
} from '../../src/analyzers/grouping.ts';
import { Histogram } from '../../src/analyzers/histogram.ts';
import { Mean, Sum } from '../../src/analyzers/sums.ts';
import type { Dataset } from '../../src/data/dataset.ts';
import type { Metric } from '../../src/metrics/metric.ts';
import { AnalysisRunner } from '../../src/runners/analysis-runner.ts';
import { InMemoryStateProvider } from '../../src/states/in-memory.ts';
import { column, table } from '../helpers.ts';

/** The metric of an analyzer over two datasets, by way of their states. */
async function merged<M extends Metric>(
  analyzer: Analyzer<any, M>,
  first: Dataset,
  second: Dataset,
): Promise<M> {
  const states = new InMemoryStateProvider();
  await analyzer.calculate(first, { saveStatesWith: states });
  return analyzer.calculate(second, { aggregateWith: states });
}

describe('states of a column whose type has changed', () => {
  test('keep the values of both types', async () => {
    const whole = column('x BIGINT', [1n, 2n]);
    const parts = column('x DOUBLE', [1.5, 2, 2.5]);
    for (const [a, b] of [[whole, parts], [parts, whole]]) {
      assert.equal((await merged(new CountDistinct('x'), a, b)).get(), 4);
      assert.equal((await merged(new Uniqueness('x'), a, b)).get(), 3 / 5);
    }
  });

  test('become text when nothing else fits', async () => {
    const flags = column('x BOOLEAN', [true, false]);
    const numbers = column('x INT', [1, 2]);
    assert.equal((await merged(new CountDistinct('x'), flags, numbers)).get(), 4);
  });
});

test('a histogram without ratios repeats the counts of merged states', async () => {
  const data = column('x STRING', ['a', 'a', 'b']);
  const analyzer = new Histogram('x', { computeFrequenciesAsRatio: false });
  const { values } = (await merged(analyzer, data, data)).get();
  assert.deepEqual(values.get('a'), { absolute: 4, ratio: 4 });
});

test('sums of longs keep growing', async () => {
  const data = column('x BIGINT', [2n ** 62n, 2n ** 62n]);
  assert.equal((await merged(new Sum('x'), data, data)).get(), 2 ** 64);
  assert.equal((await merged(new Mean('x'), data, data)).get(), 2 ** 62);
});

describe('runs on saved states', () => {
  const data = table('a INT, b INT', [[1, 1], [1, 2], [2, 3]]);
  const schema = data.schema;

  test('find the frequencies for each analyzer that used them', async () => {
    const states = new InMemoryStateProvider();
    const analyzers = [new Uniqueness('a'), new Distinctness('a'), new Entropy('a')];
    await AnalysisRunner.onData(data).addAnalyzers(analyzers).saveStatesWith(states).run();
    for (const analyzer of analyzers) {
      const context = await AnalysisRunner.runOnAggregatedStates(schema, [analyzer], [states]);
      assert.equal(context.metric(analyzer)?.success, true, String(analyzer));
    }
    const copy = new InMemoryStateProvider();
    await AnalysisRunner.runOnAggregatedStates(schema, analyzers, [states], {
      saveStatesWith: copy,
    });
    assert.ok(copy.load(analyzers[2]));
  });

  test('take what is about columns from the schema', async () => {
    const analyzers: Analyzer[] = [new ColumnCount(), new ColumnExists('b'), new Size()];
    const states = new InMemoryStateProvider();
    const run = () =>
      AnalysisRunner.onData(data)
        .addAnalyzers(analyzers)
        .aggregateWith(states)
        .saveStatesWith(states)
        .run();
    await run();
    const twice = await run();
    assert.deepEqual(twice.allMetrics.map((metric) => metric.get()), [2, 1, 6]);
    assert.equal(states.load(analyzers[0]), undefined);
    const context = await AnalysisRunner.runOnAggregatedStates(schema, analyzers, [states]);
    assert.deepEqual(context.allMetrics.map((metric) => metric.get()), [2, 1, 6]);
  });

  test('reject partial partitions before publishing any merged state', async () => {
    const mean = new Mean('b');
    const unique = new Uniqueness('a');
    const complete = new InMemoryStateProvider();
    const partial = new InMemoryStateProvider();
    const target = new InMemoryStateProvider();
    await AnalysisRunner.onData(data).addAnalyzers([mean, unique]).saveStatesWith(complete).run();
    await unique.calculate(data, { saveStatesWith: partial });
    const loaders = [complete, partial];
    await assert.rejects(
      AnalysisRunner.runOnAggregatedStates(schema, [mean, unique], loaders, {
        saveStatesWith: target,
      }),
      { code: 'MISSING_STATES', message: /loader 2 of 2 has no state for Mean/ },
    );
    assert.equal(target.load(unique), undefined);
    const result = await AnalysisRunner.runOnAggregatedStates(schema, [mean, unique], loaders, {
      allowMissingStates: true,
    });
    assert.equal(result.metric(mean)?.get(), 2);
    assert.equal(result.metric(unique)?.get(), 0);
  });

  test('do not mix new rows with partially saved history', async () => {
    const mean = new Mean('b');
    const unique = new Uniqueness('a');
    const saved = new InMemoryStateProvider();
    await mean.calculate(data, { saveStatesWith: saved });
    const next = table('a INT, b INT', [[1, 6]]);
    const run = () => AnalysisRunner.onData(next).addAnalyzers([mean, unique]);
    await assert.rejects(run().aggregateWith(saved).saveStatesWith(saved).run(), {
      code: 'MISSING_STATES',
      message: /Uniqueness/,
    });
    assert.equal(saved.load(unique), undefined);
    const partial = await run().aggregateWith(saved, { allowMissingStates: true }).run();
    assert.equal(partial.metric(mean)?.get(), 3);
    assert.equal(partial.metric(unique)?.get(), 1);
    await unique.calculate(data, { saveStatesWith: saved });
    const complete = await run().aggregateWith(saved).run();
    assert.equal(complete.metric(mean)?.get(), 3);
    assert.equal(complete.metric(unique)?.get(), 1 / 4);
  });

  test('accept a shared frequency state under either analyzer in each partition', async () => {
    const unique = new Uniqueness('a');
    const distinct = new Distinctness('a');
    const left = new InMemoryStateProvider();
    const right = new InMemoryStateProvider();
    await unique.calculate(data, { saveStatesWith: left });
    await distinct.calculate(data, { saveStatesWith: right });
    const context = await AnalysisRunner.runOnAggregatedStates(
      schema,
      [unique, distinct],
      [left, right],
    );
    assert.equal(context.metric(unique)?.get(), 0);
    assert.equal(context.metric(distinct)?.get(), 1 / 3);
  });

  test('need a state from every loader', async () => {
    const analyzer = new UniqueValueRatio('a');
    const states = new InMemoryStateProvider();
    await analyzer.calculate(data, { saveStatesWith: states });
    const loaders = [states, new InMemoryStateProvider()];
    await assert.rejects(AnalysisRunner.runOnAggregatedStates(schema, [analyzer], loaders), {
      code: 'MISSING_STATES',
      message: /^State loader 2 of 2 has no state for UniqueValueRatio/,
    });
    const context = await AnalysisRunner.runOnAggregatedStates(schema, [analyzer], loaders, {
      allowMissingStates: true,
    });
    assert.equal(context.metric(analyzer)?.get(), 1 / 2);
  });
});
