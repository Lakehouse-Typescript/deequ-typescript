import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { Completeness, Size } from '../../src/analyzers/counts.ts';
import { Distinctness, Uniqueness } from '../../src/analyzers/grouping.ts';
import { Check } from '../../src/checks/check.ts';
import { writeTextFile } from '../../src/node.ts';
import { AnalysisRunner } from '../../src/runners/analysis-runner.ts';
import { VerificationSuite } from '../../src/verification/suite.ts';
import { getDfFull } from '../fixtures.ts';
import { temporaryFolders } from '../node/files.ts';

const temporaryFolder = temporaryFolders();

const uniqueness = new Uniqueness(['att1', 'att2']);
const checks = [
  new Check('error', 'group-1').isComplete('att1'),
  new Check('error', 'group-2-E')
    .hasSize((size) => size > 5, { hint: 'Should be greater than 5!' })
    .hasCompleteness('att2', (value) => value === 1, { hint: 'Should equal 1!' }),
  new Check('warning', 'group-2-W').hasDistinctness(['item'], (value) => value < 0.8, {
    hint: 'Should be smaller than 0.8!',
  }),
];
const result = await new VerificationSuite()
  .onData(getDfFull())
  .addRequiredAnalyzer(uniqueness)
  .addChecks(checks)
  .run();

const METRICS = [
  { entity: 'Column', instance: 'att1', name: 'Completeness', value: 1 },
  { entity: 'Column', instance: 'att2', name: 'Completeness', value: 1 },
  { entity: 'Column', instance: 'item', name: 'Distinctness', value: 1 },
  { entity: 'Dataset', instance: '*', name: 'Size', value: 4 },
  { entity: 'Multicolumn', instance: 'att1,att2', name: 'Uniqueness', value: 0.25 },
];
const SOME_METRICS = [METRICS[0], METRICS[4]];
const sorted = (rows: readonly object[]) =>
  rows.map((row) => JSON.stringify(row, Object.keys(row).sort())).sort();

const UNMET = 'does not meet the constraint requirement!';
const ROWS = [
  ['Success', 'CompletenessConstraint(Completeness(att1,None,None))', 'Success', ''],
  [
    'Error',
    'SizeConstraint(Size(None))',
    'Failure',
    `Value: 4 ${UNMET} Should be greater than 5!`,
  ],
  ['Error', 'CompletenessConstraint(Completeness(att2,None,None))', 'Success', ''],
  [
    'Warning',
    'DistinctnessConstraint(Distinctness(List(item),None))',
    'Failure',
    `Value: 1.0 ${UNMET} Should be smaller than 0.8!`,
  ],
].map(([check_status, constraint, constraint_status, constraint_message], i) => ({
  check: ['group-1', 'group-2-E', 'group-2-E', 'group-2-W'][i],
  check_level: i === 3 ? 'Warning' : 'Error',
  check_status,
  constraint,
  constraint_status,
  constraint_message,
}));

test('metrics as rows', () => {
  assert.deepEqual(sorted(result.successMetricsAsRows()), sorted(METRICS));
  const some = [new Completeness('att1'), uniqueness];
  assert.deepEqual(sorted(result.successMetricsAsRows(some)), sorted(SOME_METRICS));
});

test('metrics as JSON', () => {
  assert.deepEqual(sorted(JSON.parse(result.successMetricsAsJson())), sorted(METRICS));
  const some = [new Completeness('att1'), uniqueness];
  const text = result.successMetricsAsJson(some);
  assert.deepEqual(sorted(JSON.parse(text)), sorted(SOME_METRICS));
  assert.match(text, /"value":1\.0\b/);
});

test('constraints as rows', () => {
  assert.deepEqual(result.checkResultsAsRows(), ROWS);
  assert.deepEqual(result.checkResultsAsRows([checks[1]]), ROWS.slice(1, 3));
});

test('constraints as JSON', () => {
  assert.deepEqual(JSON.parse(result.checkResultsAsJson()), ROWS);
  assert.deepEqual(JSON.parse(result.checkResultsAsJson([checks[2]])), ROWS.slice(3));
});

test('results in files', async () => {
  const folder = await temporaryFolder();
  for (const text of [result.checkResultsAsJson(), result.successMetricsAsJson()]) {
    const path = `${folder}/results.json`;
    await writeTextFile(path, text, { overwrite: true });
    assert.equal(await readFile(path, 'utf8'), `${text}\n`);
  }
});

test('the status, single metrics and failures', () => {
  assert.equal(result.status, 'error');
  assert.equal(result.metric(uniqueness)?.value, 0.25);
  assert.equal(result.metric(new Size())?.value, 4);
  assert.equal(result.metric(new Distinctness('att1')), undefined);
  const failures = result.failures.map(({ check, constraint }) => [check, String(constraint)]);
  assert.deepEqual(failures, [
    [checks[1], ROWS[1].constraint],
    [checks[2], ROWS[3].constraint],
  ]);
});

test('a result as plain values', async () => {
  const plain = { status: 'error', checkResults: ROWS };
  const { metrics, ...rest } = JSON.parse(JSON.stringify(result));
  assert.deepEqual(rest, plain);
  assert.deepEqual(sorted(metrics), sorted(METRICS));
  assert.match(inspect(result), /^VerificationResult \{\n  status: 'error',\n  checkResults: \[/);
  assert.match(inspect(result.metrics), /^AnalyzerContext \[\n  \{\n    entity: 'Multicolumn',/);

  const analyzer = new Completeness('att3', { where: 'item > 1' });
  const context = await AnalysisRunner.onData(getDfFull()).addAnalyzer(analyzer).run();
  assert.deepEqual(context.toJSON(), [
    {
      entity: 'Column',
      instance: 'att3',
      name: 'Completeness (where: item > 1)',
      error: 'Input data does not include column att3! Did you mean att1?',
    },
  ]);
});

test('OpenLineage assertions keep each verdict separate from the check level', async () => {
  assert.deepEqual(result.openLineageAssertions(), ROWS.map((row, index) => ({
    assertion: row.constraint,
    name: row.check,
    actual: ['1', '4', '1', '1'][index],
    success: row.constraint_status === 'Success',
    severity: index === 3 ? 'warn' : 'error',
    status: row.constraint_status === 'Success' ? 'pass' : 'fail',
    ...(index !== 1 && { column: ['att1', undefined, 'att2', 'item'][index] }),
    ...(row.constraint_message && { description: row.constraint_message }),
  })));
  assert.deepEqual(result.openLineageAssertions([checks[1]]), result.openLineageAssertions().slice(1, 3));
  const checksWithError = new Check('warning', 'identifiers')
    .areUnique(['att1', 'att2'])
    .hasSize(() => { throw new Error('rule unavailable'); });
  const report = await new VerificationSuite().onData(getDfFull()).addCheck(checksWithError).run();
  const [duplicate, unavailable] = report.openLineageAssertions();
  assert.equal(duplicate.status, 'fail');
  assert.equal(duplicate.column, undefined);
  assert.equal(unavailable.status, 'error');
  assert.equal(unavailable.success, false);
  assert.equal(unavailable.severity, 'warn');
  assert.match(unavailable.description!, /rule unavailable/);
});
