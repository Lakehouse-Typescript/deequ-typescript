import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { AnalysisRunner, Check, Completeness, Dataset, VerificationSuite } from '../../src/index.ts';

interface Person {
  id: number;
  name: string;
  address: { city: string } | null;
}

const people: Person[] = [
  { id: 1, name: 'Ada', address: { city: 'London' } },
  { id: 2, name: 'Bob', address: null },
];

/** Compiles a run without starting it. */
const verify = () => new VerificationSuite().onData(people);

describe('the compiler compares columns with the row type', () => {
  test('of checks', () => {
    verify().addCheck(new Check('error', 'a').isComplete('id').isUnique('`name`'));
    verify().addCheck(new Check('error', 'a').isComplete('address.city'));
    // @ts-expect-error
    verify().addCheck(new Check('error', 'a').isComplete('id').isUnique('nam'));
    // @ts-expect-error
    verify().addCheck(new Check('error', 'a').isComplete('name.first'));
    // @ts-expect-error
    assert.throws(() => new Check('fatal', 'a'), /The level of a check is 'error' or 'warning'/);
  });

  test('of checks that are created in place', () => {
    verify().addCheck('error', 'a', (check) => {
      let all = check.hasSize((size) => size > 0);
      for (const column of ['id', 'name'] as const) {
        all = all.isComplete(column);
      }
      return all;
    });
    // @ts-expect-error
    verify().addCheck('error', 'a', (check) => check.isComplete('nam'));
  });

  test('of analyzers', () => {
    const run = AnalysisRunner.onData(people);
    run.addAnalyzer(new Completeness('address.city'));
    // @ts-expect-error
    run.addAnalyzer(new Completeness('adress.city'));
  });
});

test('Check stands for a check of any columns', async () => {
  const complete = (columns: readonly string[]): Check => {
    let check: Check = new Check('error', 'complete');
    for (const column of columns) {
      check = check.isComplete(column);
    }
    return check;
  };
  const checks: Check[] = [complete(['id', 'name']), new Check('warning', 'b').isUnique('id')];
  const result = await new VerificationSuite().onData(people).addChecks(checks).run();
  assert.equal(result.status, 'success');
  assert.ok(checks[0] instanceof Check);
  const untyped: Dataset<any> = Dataset.fromRows(people);
  const run = new VerificationSuite().onData(untyped);
  assert.equal((await run.addCheck(complete(['nam'])).run()).status, 'error');
});
