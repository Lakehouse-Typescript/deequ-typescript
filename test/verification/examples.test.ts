import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Completeness } from '../../src/analyzers/counts.ts';
import { Check, isOne } from '../../src/checks/check.ts';
import { InMemoryMetricsRepository } from '../../src/repository/repository.ts';
import { VerificationSuite } from '../../src/verification/suite.ts';
import { table } from '../helpers.ts';

// The data of the examples that come with Deequ.
const items = table(
  'id LONG NOT NULL, productName STRING, description STRING, priority STRING, ' +
    'numViews LONG NOT NULL',
  [
    [1, 'Thingy A', 'awesome thing.', 'high', 0],
    [2, 'Thingy B', 'available at http://thingb.com', null, 0],
    [3, null, null, 'low', 5],
    [4, 'Thingy D', 'checkout https://thingd.ca', 'low', 10],
    [5, 'Thingy E', null, 'high', 12],
  ],
);
const integrity = new Check('error', 'integrity checks').hasSize((size) => size === 5);

test('a first example', async () => {
  const result = await new VerificationSuite()
    .onData(items)
    .addCheck(
      integrity
        .isComplete('id')
        .isUnique('id')
        .isComplete('productName')
        .isContainedIn('priority', ['high', 'low'])
        .isNonNegative('numViews'),
    )
    .addCheck(
      new Check('warning', 'distribution checks')
        .containsURL('description', (share) => share >= 0.5)
        .hasApproxQuantile('numViews', 0.5, (median) => median <= 10),
    )
    .run();
  assert.equal(result.status, 'error');
  assert.deepEqual(
    result.failures.map(({ constraint, message }) => `${constraint} failed: ${message}`),
    [
      'CompletenessConstraint(Completeness(productName,None,None)) failed: ' +
        'Value: 0.8 does not meet the constraint requirement!',
      'containsURL(description) failed: Value: 0.4 does not meet the constraint requirement!',
    ],
  );
});

test('a KLL sketch', async () => {
  const result = await new VerificationSuite()
    .onData(items.selectExpr('CAST(numViews AS DOUBLE) AS numViews'))
    .addCheck(
      integrity
        .hasMax('numViews', (value) => value <= 10)
        .kllSketchSatisfies('numViews', ({ parameters }) => parameters[1] >= 16, {
          sketchSize: 2,
          shrinkingFactor: 0.64,
          numberOfBuckets: 2,
        }),
    )
    .run();
  const [size, maximum, sketch] = result.checkResultsAsRows();
  assert.equal(size.constraint_status, 'Success');
  assert.equal(
    maximum.constraint_message,
    'Value: 12.0 does not meet the constraint requirement!',
  );
  assert.match(
    sketch.constraint_message,
    /^Value: BucketDistribution\(List\(BucketValue\(0.0,6.0,4\), BucketValue\(6.0,12.0,1\)\),/,
  );
});

test('metrics in a repository', async () => {
  const repository = new InMemoryMetricsRepository();
  const key = { dataSetDate: Date.now(), tags: { tag: 'repositoryExample' } };
  await new VerificationSuite()
    .onData(items)
    .addCheck(integrity.isComplete('id').hasCompleteness('productName', isOne))
    .useRepository(repository)
    .saveOrAppendResult(key)
    .run();
  assert.equal(repository.loadByKey(key)?.metric(new Completeness('productName'))?.value, 0.8);
  const recent = await repository.load().after(key.dataSetDate - 10_000).getSuccessMetricsAsRows();
  const tagged = await repository.load().withTagValues(key.tags).getSuccessMetricsAsRows();
  assert.deepEqual(recent, tagged);
  assert.deepEqual(tagged.map(({ value }) => value), [5, 1, 0.8]);
});
