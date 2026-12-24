import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { NumericColumnProfile } from '../../src/profiles/column-profile.ts';
import {
  type ColumnProfilerRunBuilder,
  ColumnProfilerRunner,
} from '../../src/profiles/column-profiler-runner.ts';
import { InMemoryMetricsRepository } from '../../src/repository/repository.ts';
import { getDfWithNumericValues } from '../fixtures.ts';
import { counted } from '../helpers.ts';
import { describeRepositoryUse } from './repository-use.ts';

const KEY = { dataSetDate: 0, tags: {} };

describe('ColumnProfilerRunner', () => {
  describeRepositoryUse((data) => new ColumnProfilerRunner().onData(data));

  test('reads the data three times, and not at all when everything is stored', async () => {
    const repository = new InMemoryMetricsRepository();
    const { data, passes } = counted(getDfWithNumericValues());
    const run = (configure = (builder: ColumnProfilerRunBuilder) => builder) =>
      configure(new ColumnProfilerRunner().onData(data)).run();
    await run((builder) => builder.useRepository(repository).saveOrAppendResult(KEY));

    const before = passes();
    const separate = await run();
    assert.equal(passes() - before, 3);
    const reused = await run((builder) =>
      builder.useRepository(repository).reuseExistingResultsForKey(KEY),
    );
    assert.equal(passes() - before, 3);
    assert.deepEqual(reused, separate);
    assert.equal(reused.profilesAsJson(), separate.profilesAsJson());
  });

  test('sketches distributions only when asked to', async () => {
    const run = new ColumnProfilerRunner().onData(getDfWithNumericValues());
    const plain = await run.run();
    const sketched = await run.withKLLProfiling().run();
    const coarse = await run.withKLLProfiling({ sketchSize: 16, numberOfBuckets: 2 }).run();
    for (const name of ['att1', 'att2', 'att3']) {
      assert.equal((plain.get(name) as NumericColumnProfile).kll, undefined);
      assert.deepEqual((sketched.get(name) as NumericColumnProfile).kll?.parameters, [0.64, 2048]);
      const { kll } = coarse.get(name) as NumericColumnProfile;
      assert.deepEqual(kll?.parameters, [0.64, 16]);
      assert.equal(kll.buckets.length, 2);
    }
  });

  test('checks the parameters of sketches', () => {
    const run = new ColumnProfilerRunner().onData(getDfWithNumericValues());
    for (const [parameters, message] of [
      [{ sketchSize: 0 }, 'The sketch size has to be a positive integer, but is 0'],
      [{ sketchSize: 1.5 }, 'The sketch size has to be a positive integer, but is 1.5'],
      [
        { shrinkingFactor: 1.1 },
        'The shrinking factor has to be above 0 and at most 1, but is 1.1',
      ],
      [
        { numberOfBuckets: 101 },
        'The number of buckets has to be an integer from 1 to 100, but is 101',
      ],
    ] as const) {
      const error = { code: 'INVALID_ARGUMENT', message };
      assert.throws(() => run.withKLLProfiling(parameters), error);
    }
  });

  test('needs a repository to reuse results', async () => {
    const run = new ColumnProfilerRunner()
      .onData(getDfWithNumericValues())
      .reuseExistingResultsForKey(KEY);
    await assert.rejects(run.run(), { code: 'INVALID_ARGUMENT' });
  });
});
