import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Check, Completeness, Dataset, type ResultKey, VerificationSuite } from 'deequ-typescript';
import { FileSystemMetricsRepository } from 'deequ-typescript/node';
import { items } from './items.ts';

const folder = await mkdtemp(join(tmpdir(), 'deequ-'));
const repository = new FileSystemMetricsRepository(join(folder, 'metrics.json'));

// Results are stored under a time and any tags.
const resultKey: ResultKey = { dataSetDate: Date.now(), tags: { tag: 'repositoryExample' } };

await new VerificationSuite()
  .onData(Dataset.fromRows(items))
  .addCheck(
    new Check('error', 'integrity checks')
      .hasSize((size) => size === 5)
      .isComplete('id')
      .isComplete('productName')
      .isContainedIn('priority', ['high', 'low'])
      .isNonNegative('numViews'),
  )
  .useRepository(repository)
  .saveOrAppendResult(resultKey)
  .run();

// One metric of one result
const stored = await repository.loadByKey(resultKey);
const completeness = stored?.metric(new Completeness('productName'));
console.log(`The completeness of the productName column is ${completeness?.get()}`);

// All metrics of the last ten minutes
const json = await repository
  .load()
  .after(Date.now() - 10 * 60 * 1000)
  .getSuccessMetricsAsJson();
console.log(`Metrics from the last 10 minutes:\n${json}`);

// All metrics with a tag
console.table(
  await repository.load().withTagValues({ tag: 'repositoryExample' }).getSuccessMetricsAsRows(),
);
await rm(folder, { recursive: true });
