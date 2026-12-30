import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Size } from '../../src/analyzers/counts.ts';
import { Check } from '../../src/checks/check.ts';
import { AnalysisBasedConstraint } from '../../src/constraints/constraint.ts';
import { Dataset } from '../../src/data/dataset.ts';
import { VerificationSuite } from '../../src/verification/suite.ts';

const data = Dataset.fromRows([
  { 'move.id': 1, units: 1 }, { 'move.id': 1, units: 2 }, { 'move.id': null, units: 3 },
]);

test('checks on one column have distinct case names, including when exporting a subset', async () => {
  const first = new Check('warning', 'orders').isComplete('move.id').isUnique('move.id')
    .isComplete('units').hasSize(n => n === 3);
  const second = new Check('error', 'orders').isComplete('move.id');
  const reserved = new Check('error', 'orders (Completeness)').isComplete('move.id');
  const result = await new VerificationSuite().onData(data).addChecks([first, second, reserved]).run();
  const checks = result.openLineageAssertions();
  assert.deepEqual(checks.map(c => [c.name, c.column, c.status, c.actual]), [
    ['orders (Completeness) #2', 'move.id', 'fail', String(2 / 3)],
    ['orders (Uniqueness)', 'move.id', 'fail', '0'],
    ['orders', 'units', 'pass', '1'],
    ['orders', undefined, 'pass', '3'],
    ['orders (Completeness) #3', 'move.id', 'fail', String(2 / 3)],
    ['orders (Completeness)', 'move.id', 'fail', String(2 / 3)],
  ]);
  assert.deepEqual(result.openLineageAssertions([second]), [checks[4]]);
  assert.equal(checks[0].severity, 'warn');
  assert.equal(checks[4].severity, 'error');
});

test('an empty filter skips an unexecuted predicate while a measured zero still passes', async () => {
  let calls = 0;
  const where = 'units > 99';
  const check = new Check('error', 'sample')
    .hasCompleteness('units', () => { calls++; return false; }, { where })
    .hasSize(n => n === 0, { where });
  const result = await new VerificationSuite().onData(data).addCheck(check).run();
  assert.equal(result.status, 'success');
  assert.equal(calls, 0);
  const [skipped, count] = result.openLineageAssertions();
  assert.equal(skipped.status, 'skip');
  assert.equal(skipped.success, false);
  assert.equal(Object.hasOwn(skipped, 'actual'), false);
  assert.equal(count.status, 'pass');
  assert.equal(count.actual, '0');
});

test('lineage carries the chosen scalar once, including histogram counts and exact bigint values', async () => {
  let calls = 0;
  const exact = new AnalysisBasedConstraint(new Size(), n => n === 9007199254740993n, {
    valuePicker: () => { calls++; return 9007199254740993n; },
  });
  const check = new Check('error', 'distribution').hasNumberOfDistinctValues('units', n => n === 3)
    .addConstraint(exact);
  const result = await new VerificationSuite().onData(data).addCheck(check).run();
  assert.deepEqual(result.openLineageAssertions().map(c => c.actual), ['3', '9007199254740993']);
  assert.equal(result.openLineageAssertions()[1].actual, '9007199254740993');
  assert.equal(calls, 1);
});

test('picker failures carry a reason, and a throwing predicate retains the value it received', async () => {
  const unavailable = new AnalysisBasedConstraint(new Size(), () => true, {
    valuePicker: () => { throw new Error('missing bucket'); },
  });
  const check = new Check('warning', 'checks').addConstraint(unavailable)
    .hasSize(() => { throw new Error('offline'); });
  const result = await new VerificationSuite().onData(data).addCheck(check).run();
  const [picker, predicate] = result.openLineageAssertions();
  assert.equal(picker.status, 'error');
  assert.equal(Object.hasOwn(picker, 'actual'), false);
  assert.match(picker.description!, /missing bucket/);
  assert.equal(predicate.status, 'error');
  assert.equal(predicate.actual, '3');
  assert.match(predicate.description!, /offline/);
});
