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
    for (const name of ['att1', 'att2', 'att3']) {
      assert.equal((plain.get(name) as NumericColumnProfile).kll, undefined);
      assert.ok((sketched.get(name) as NumericColumnProfile).kll);
    }
  });

  test('needs a repository to reuse results', async () => {
    const run = new ColumnProfilerRunner()
      .onData(getDfWithNumericValues())
      .reuseExistingResultsForKey(KEY);
    await assert.rejects(run.run(), { code: 'INVALID_ARGUMENT' });
  });
});
