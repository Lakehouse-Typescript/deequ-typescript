import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Analyzer } from '../../src/analyzers/analyzer.ts';
import { Completeness, Size } from '../../src/analyzers/counts.ts';
import { MutualInformation, Uniqueness } from '../../src/analyzers/grouping.ts';
import { Check, isOne } from '../../src/checks/check.ts';
import { completenessConstraint, complianceConstraint } from '../../src/constraints/factories.ts';
import type { Dataset } from '../../src/data/dataset.ts';
import { VerificationSuite } from '../../src/verification/suite.ts';
import {
  getDateDf,
  getDfCompleteAndInCompleteColumns,
  getDfCompleteAndInCompleteColumnsWithPeriod,
  getDfFull,
  getDfWithDistinctValuesQuotes,
  getDfWithEscapeCharacters,
  getDfWithNameAndAge,
  getDfWithNumericValues,
  getDfWithVariableStringLengthValues,
} from '../fixtures.ts';
import { column } from '../helpers.ts';

const error = (description = 'check') => new Check('error', description);
const unmet = 'does not meet the constraint requirement!';

/** The message of the first constraint of each check, or undefined when it is met. */
async function messagesOf(data: Dataset, checks: Check<any, any>[]) {
  const { checkResults } = await new VerificationSuite().onData(data).addChecks(checks).run();
  return checks.map((check) => {
    const { status, constraintResults } = checkResults.get(check)!;
    const [{ message }] = constraintResults;
    assert.equal(status, message === undefined ? 'success' : check.level);
    return message;
  });
}

describe('the status', () => {
  test('keeps every result when the check count exceeds the argument limit', async () => {
    const checks = Array.from({ length: 150_000 }, () => error());
    const failure = error('failed').hasSize(() => false);
    const result = await new VerificationSuite()
      .onData([{ id: 1 }])
      .addCheck(failure)
      .addChecks(checks)
      .run();
    assert.equal(result.status, 'error');
    assert.equal(result.checkResults.size, checks.length + 1);
    assert.equal(result.checkResults.get(checks[checks.length - 1])?.status, 'success');
  });

  const isFull = (value: number) => value === 1;
  const isMostlyFull = (value: number) => value > 0.8;
  const isSparse = (value: number) => value < 0.8;

  for (const [name, data, fine, bad, doubtful] of [
    [
      'plain names',
      getDfCompleteAndInCompleteColumns(),
      error('group-1')
        .isComplete('att1')
        .hasColumnCount((count) => count === 3)
        .hasCompleteness('att1', isFull),
      error('group-2-E').hasCompleteness('att2', isMostlyFull),
      new Check('warning', 'group-2-W').hasCompleteness('item', isSparse),
    ],
    [
      'names with periods',
      getDfCompleteAndInCompleteColumnsWithPeriod(),
      error('group-1').isComplete('`att.1`').hasCompleteness('`att.1`', isFull),
      error('group-2-E').hasCompleteness('`att.2`', isMostlyFull),
      new Check('warning', 'group-2-W').hasCompleteness('`item.one`', isSparse),
    ],
  ] as const) {
    test(`is the worst of the checks in any order: ${name}`, async () => {
      for (const [checks, status] of [
        [[fine], 'success'],
        [[bad], 'error'],
        [[doubtful], 'warning'],
        [[fine, bad], 'error'],
        [[bad, fine], 'error'],
        [[fine, doubtful], 'warning'],
        [[doubtful, fine], 'warning'],
        [[doubtful, bad], 'error'],
        [[bad, doubtful], 'error'],
        [[fine, doubtful, bad], 'error'],
        [[fine, bad, doubtful], 'error'],
        [[doubtful, fine, bad], 'error'],
        [[doubtful, bad, fine], 'error'],
        [[bad, fine, doubtful], 'error'],
        [[bad, doubtful, fine], 'error'],
      ] as const) {
        const result = await new VerificationSuite().onData(data).addChecks(checks).run();
        assert.equal(result.status, status);
        assert.deepEqual([...result.checkResults.keys()], checks);
      }
    });
  }

  test('is success without checks', async () => {
    const size = new Size();
    const data = getDfFull();
    const result = await new VerificationSuite().onData(data).addRequiredAnalyzer(size).run();
    assert.equal(result.status, 'success');
    assert.deepEqual(result.successMetricsAsRows(), [
      { entity: 'Dataset', instance: '*', name: 'Size', value: 4 },
    ]);
    const nothing = await new VerificationSuite().onData(data).run();
    assert.deepEqual([nothing.status, nothing.metrics.entries], ['success', []]);
  });
});

test('analyzers in addition to those of the checks', async () => {
  const analyzers: Analyzer[] = [
    new Size(),
    new Completeness('att2'),
    new Uniqueness('att2'),
    new MutualInformation(['att1', 'att2']),
  ];
  const result = await new VerificationSuite()
    .onData(getDfFull())
    .addCheck(error('group-1').isComplete('att1').hasCompleteness('att1', isOne))
    .addRequiredAnalyzers(analyzers)
    .run();
  assert.equal(result.status, 'success');
  assert.equal(result.metrics.entries.length, 5);
  assert.equal(result.metric(new Completeness('att1'))?.value, 1);
  assert.deepEqual(
    analyzers.map((analyzer) => result.metric(analyzer)?.get()),
    [4, 1, 0.25, -(0.75 * Math.log(0.75) + 0.25 * Math.log(0.25))],
  );
});

test('metrics of constraints with filters', async () => {
  const result = await new VerificationSuite()
    .onData(getDfCompleteAndInCompleteColumns())
    .addCheck(error('group-1').hasCompleteness('att2', (value) => value > 0.7).where('att1 = "a"'))
    .addCheck(error('group-2').isUnique('att1').where('item < 3'))
    .run();
  assert.equal(result.status, 'success');
  assert.deepEqual(result.successMetricsAsRows(), [
    {
      entity: 'Column',
      instance: 'att2',
      name: 'Completeness (where: att1 = "a")',
      value: 0.75,
    },
    { entity: 'Column', instance: 'att1', name: 'Uniqueness (where: item < 3)', value: 1 },
  ]);
});

test('constraints keep their order', async () => {
  const constraints = [
    completenessConstraint('att1', isOne),
    complianceConstraint('att1 is positive', 'att1', isOne, { columns: ['att1'] }),
  ] as const;
  const check = error().addConstraint(constraints[0]).addConstraint(constraints[1]);
  assert.deepEqual(check.constraints, constraints);
  const data = getDfWithNumericValues();
  const result = await new VerificationSuite().onData(data).addCheck(check).run();
  const { constraintResults } = result.checkResults.get(check)!;
  constraintResults.forEach(({ constraint }, i) => assert.equal(constraint, constraints[i]));
});

describe('a check that cannot be applied leaves the others alone', () => {
  const missing = 'Input data does not include column fake!';

  test('of different kinds', async () => {
    const data = getDfWithNameAndAge();
    const messages = await messagesOf(data, [
      error('1').isComplete('name'),
      error('2').isComplete('fake'),
      error('3').isContainedIn('age', { lowerBound: 1, upperBound: 100 }),
      error('4').isContainedIn('age', { lowerBound: 1, upperBound: 19 }),
      error('5').isContainedIn('fakeColumn', { lowerBound: 10, upperBound: 90 }),
      error('6').isContainedIn('name', { lowerBound: 1, upperBound: 3 }),
      error('7').hasCompleteness('fake', (value) => value > 0),
      error('8').doesDatasetMatch(data, { age: 'age' }, (value) => value > 0.99, {
        hint: 'shouldPass',
      }),
    ]);
    assert.deepEqual(messages, [
      undefined,
      missing,
      undefined,
      `Value: 0.0 ${unmet}`,
      'Input data does not include column fakeColumn!',
      'Empty state for analyzer Compliance(name between 1.0 and 3.0,`name` IS NULL OR ' +
        '(`name` >= 1.0 AND `name` <= 3.0),None,List(name),None), all input values were NULL.',
      missing,
      undefined,
    ]);
  });

  test('when an assertion throws', async () => {
    const messages = await messagesOf(getDfWithNameAndAge(), [
      error('1').isComplete('name'),
      error('2').hasSize(() => {
        throw new Error('borked');
      }),
      error('3').isComplete('fake'),
      error('4').isContainedIn('age', { lowerBound: 1, upperBound: 100 }),
    ]);
    const thrown = "Can't execute the assertion: borked!";
    assert.deepEqual(messages, [undefined, thrown, missing, undefined]);
  });

  test('when there is only one column', async () => {
    const checks = [error('1').isComplete('att1'), error('2').isComplete('fake')];
    const messages = await messagesOf(getDfWithVariableStringLengthValues(), checks);
    assert.deepEqual(messages, [undefined, missing]);
  });
});

describe('allowed values', () => {
  test('with quotes', async () => {
    const messages = await messagesOf(getDfWithDistinctValuesQuotes(), [
      error('1').isContainedIn('att2', ["can't", 'help', 'but', "wouldn't"]),
      error('2').isContainedIn('reason', ['Already Has ', " Can't Proceed"]),
    ]);
    assert.deepEqual(messages, [undefined, undefined]);

    const values = ['Versicolor', "Virginica's", 'Setosa', 'Versicolor', "Virginica's"];
    const check = error().isContainedIn('variety', ['Versicolor', "Virginica's", 'Setosa']);
    const result = await new VerificationSuite()
      .onData(column('variety STRING', values))
      .addCheck(check)
      .run();
    assert.equal(result.status, 'success');
    assert.equal(result.metric(check.requiredAnalyzers()[0])?.value, 1);
  });

  test('with other special characters', async () => {
    const data = getDfWithEscapeCharacters();
    const names = (await data.toRows()).map(({ name }) => name as string);
    const messages = await messagesOf(data, [
      error('1').isContainedIn('name', names),
      error('2').isContainedIn('age', ['22', '25', '29', '33', '50']),
      error('3').isContainedIn('age', [22, 25, 29, 33, 50]),
      error('4').isContainedIn('name', []),
      error('5').isContainedIn('name', ['']),
    ]);
    const [none, onlyEmpty] = [`Value: 0.0 ${unmet}`, `Value: 0.125 ${unmet}`];
    assert.deepEqual(messages, [undefined, undefined, undefined, none, onlyEmpty]);
  });
});

describe('comparison with another dataset', () => {
  const data = getDateDf().select('id', 'product', 'product_id', 'units') as Dataset;
  const modified = data.withColumn('id', 'CASE WHEN id = 100 THEN 99 ELSE id END');
  const renamed = data.selectExpr('id AS id_renamed', 'product', 'product_id', 'units');
  const empty = data.limit(0);
  const low = (value: number) => value < 0.5;
  const sizes = 'The row counts of the two data frames do not match.';
  const notFound = (which: string) =>
    `The following key columns were not found in the ${which} dataset: id2`;
  const tooLow = `Value: 0.8 ${unmet}`;

  test('by one column', async () => {
    const id = { id: 'id' };
    const messages = await messagesOf(data, [
      error('1').doesDatasetMatch(modified, id, (value) => value > 0.7, { hint: 'shouldPass' }),
      error('2').doesDatasetMatch(modified, id, (value) => value > 0.9, { hint: 'shouldFail' }),
      error('3').doesDatasetMatch(empty, id, low),
      error('4').doesDatasetMatch(modified, { id: 'id2' }, low),
      error('5').doesDatasetMatch(modified, { id2: 'id' }, low),
      error('6').doesDatasetMatch(renamed, { id: 'id_renamed' }, isOne),
      error('7').doesDatasetMatch(data, id, isOne),
    ]);
    const expected = [undefined, `${tooLow} shouldFail`, sizes];
    const missingKeys = [notFound('second'), notFound('first')];
    assert.deepEqual(messages, [...expected, ...missingKeys, undefined, undefined]);
  });

  test('by several columns', async () => {
    const keys = { id: 'id', product: 'product' };
    const options = { matchColumnMappings: { product: 'product' }, hint: 'match columns' };
    const extended = data.withColumn('newColumn', '1');
    const enough = (value: number) => value > 0.7;
    const messages = await messagesOf(data, [
      error('1').doesDatasetMatch(modified, keys, enough, { hint: 'shouldPass' }),
      error('2').doesDatasetMatch(modified, keys, (value) => value > 0.9, { hint: 'shouldFail' }),
      error('3').doesDatasetMatch(empty, keys, low),
      error('4').doesDatasetMatch(modified, keys, (value) => value > 0.9),
      error('5').doesDatasetMatch(modified, { id2: 'id', product: 'product' }, low),
      error('6').doesDatasetMatch(renamed, { id: 'id_renamed', product: 'product' }, isOne),
      error('7').doesDatasetMatch(data, keys, isOne, { hint: 'shouldPass' }),
      error('8').doesDatasetMatch(data, keys, enough, options),
      error('9').doesDatasetMatch(extended, keys, enough, options),
    ]);
    const expected = [undefined, `${tooLow} shouldFail`, sizes, tooLow, notFound('first')];
    assert.deepEqual(messages, [...expected, undefined, undefined, undefined, undefined]);
  });
});
