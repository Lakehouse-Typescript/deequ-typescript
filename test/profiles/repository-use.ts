import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Completeness, Size } from '../../src/analyzers/counts.ts';
import type { Dataset } from '../../src/data/dataset.ts';
import { doubleMetric, succeeded } from '../../src/metrics/metric.ts';
import {
  InMemoryMetricsRepository,
  type MetricsRepository,
  type ResultKey,
} from '../../src/repository/repository.ts';
import { AnalysisRunner } from '../../src/runners/analysis-runner.ts';
import { AnalyzerContext } from '../../src/runners/analyzer-context.ts';
import { getDfWithNumericValues } from '../fixtures.ts';

const KEY = { dataSetDate: 0, tags: {} };

interface ProfilingRun {
  useRepository(repository: MetricsRepository): this;
  saveOrAppendResult(key: ResultKey): this;
  reuseExistingResultsForKey(key: ResultKey, options?: { failIfResultsMissing?: boolean }): this;
  run(): Promise<unknown>;
}

/** Tests how a run that profiles data stores and reuses metrics. */
export function describeRepositoryUse(onData: (data: Dataset) => ProfilingRun): void {
  const analyzers = [new Size(), new Completeness('item')];
  const save = (repository: MetricsRepository) =>
    onData(getDfWithNumericValues()).useRepository(repository).saveOrAppendResult(KEY).run();
  const expected = () =>
    AnalysisRunner.onData(getDfWithNumericValues()).addAnalyzers(analyzers).run();
  const assertStored = async (repository: MetricsRepository) => {
    const stored = await repository.loadByKey(KEY);
    for (const [analyzer, metric] of (await expected()).entries) {
      assert.equal(stored?.metric(analyzer)?.get(), metric.get(), String(analyzer));
    }
  };

  test('saves results that other runners can reuse', async () => {
    const repository = new InMemoryMetricsRepository();
    await save(repository);
    await assertStored(repository);
  });

  test('keeps the results of other runs', async () => {
    const repository = new InMemoryMetricsRepository();
    const other = new Completeness('item', { where: 'att1 > 3' });
    await AnalysisRunner.onData(getDfWithNumericValues())
      .addAnalyzers([...analyzers, other])
      .useRepository(repository)
      .saveOrAppendResult(KEY)
      .run();
    await save(repository);
    await save(repository);
    await assertStored(repository);
    assert.equal((await repository.loadByKey(KEY))?.metric(other)?.get(), 1);
  });

  test('replaces earlier results of the same analyzers', async () => {
    const repository = new InMemoryMetricsRepository();
    const wrong = doubleMetric('Dataset', '', '', succeeded(100));
    await repository.save(KEY, new AnalyzerContext([[new Size(), wrong]]));
    await save(repository);
    await assertStored(repository);
  });

  test('fails when results are missing, if told to', async () => {
    const run = onData(getDfWithNumericValues())
      .useRepository(new InMemoryMetricsRepository())
      .reuseExistingResultsForKey(KEY, { failIfResultsMissing: true });
    await assert.rejects(run.run(), { code: 'REUSING_NOT_POSSIBLE_RESULTS_MISSING' });
  });
}
