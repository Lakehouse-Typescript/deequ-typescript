import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Dataset } from '../../src/data/dataset.ts';
import { InMemoryMetricsRepository } from '../../src/repository/repository.ts';
import {
  CategoricalRangeRule,
  NonNegativeNumbersRule,
  Rules,
  UniqueIfApproximatelyUniqueRule,
} from '../../src/suggestions/rules.ts';
import {
  type ConstraintSuggestionRunBuilder,
  ConstraintSuggestionRunner,
} from '../../src/suggestions/runner.ts';
import { statusesOf } from '../checks/helpers.ts';
import { getDfFull, getDfWithNumericValues, getDfWithPeriodInName } from '../fixtures.ts';
import { column, counted } from '../helpers.ts';
import { describeRepositoryUse } from '../profiles/repository-use.ts';
import { checkFromCode } from './check-from-code.ts';

const KEY = { dataSetDate: 0, tags: {} };

const suggest = (data: Dataset) =>
  new ConstraintSuggestionRunner()
    .onData(data)
    .addConstraintRules(Rules.DEFAULT)
    .addConstraintRule(new UniqueIfApproximatelyUniqueRule());

describe('ConstraintSuggestionRunner', () => {
  describeRepositoryUse(suggest);

  test('reads the data three times, and not at all when everything is stored', async () => {
    const repository = new InMemoryMetricsRepository();
    const { data, passes } = counted(getDfWithNumericValues());
    const run = (configure = (builder: ConstraintSuggestionRunBuilder) => builder) =>
      configure(suggest(data)).run();
    await run((builder) => builder.useRepository(repository).saveOrAppendResult(KEY));

    const before = passes();
    const separate = await run();
    assert.equal(passes() - before, 3);
    const reused = await run((builder) =>
      builder.useRepository(repository).reuseExistingResultsForKey(KEY),
    );
    assert.equal(passes() - before, 3);
    assert.deepEqual(reused.columnProfiles, separate.columnProfiles);
    assert.equal(reused.constraintSuggestionsAsJson(), separate.constraintSuggestionsAsJson());
  });

  test('suggests types that hold, also next to NULLs', async () => {
    const numbers = ['0', '1', '200', '40', '12002452'];
    for (const values of [numbers, [...numbers, null]]) {
      const data = column('value STRING', values);
      const { allSuggestions } = await suggest(data).run();
      const code = allSuggestions
        .map(({ codeForConstraint }) => codeForConstraint)
        .find((text) => text.startsWith('.hasDataType('));
      assert.ok(code);
      assert.deepEqual(await statusesOf(data, checkFromCode(code)), ['success']);
    }
  });

  test('tests the suggestions on a part of the data', async () => {
    const data = column('n INT', Array.from({ length: 200 }, (_, i) => (i % 5) + 1));
    const run = () =>
      new ConstraintSuggestionRunner()
        .onData(data)
        .addConstraintRules([new CategoricalRangeRule(), new NonNegativeNumbersRule()])
        .useTrainTestSplitWithTestsetRatio(0.25, 7)
        .run();
    const result = await run();
    const { numRecordsUsedForProfiling, verificationResult } = result;
    assert.ok(numRecordsUsedForProfiling > 120 && numRecordsUsedForProfiling < 180);
    assert.equal(verificationResult?.status, 'success');
    const { constraint_suggestions: rows } = JSON.parse(result.evaluationResultsAsJson());
    assert.deepEqual(
      rows.map((row: Record<string, unknown>) => row.constraint_result_on_test_set),
      ['Success', 'Success'],
    );
    assert.equal((await run()).numRecordsUsedForProfiling, numRecordsUsedForProfiling);
  });

  test('needs a test set ratio between 0 and 1', async () => {
    for (const ratio of [0, 1, -0.5, Number.NaN]) {
      const run = suggest(getDfFull()).useTrainTestSplitWithTestsetRatio(ratio);
      await assert.rejects(run.run(), {
        code: 'INVALID_ARGUMENT',
        message: 'Testset ratio must be in ]0, 1[',
      });
    }
  });

  test('looks at some of the columns when asked to', async () => {
    const run = suggest(getDfFull()).restrictToColumns(['att1', 'att2']);
    const { columnProfiles, constraintSuggestions } = await run.run();
    assert.deepEqual([...columnProfiles.keys()], ['att1', 'att2']);
    assert.deepEqual([...constraintSuggestions.keys()], ['att1', 'att2']);
  });
});

describe('The JSON of suggestions', () => {
  const COMPLETE = 'If a column is complete in the sample, we suggest a NOT NULL constraint';
  const isComplete = (name: string, raw = name) => ({
    constraint_name: `CompletenessConstraint(Completeness(${name},None,None))`,
    column_name: name,
    current_value: 'Completeness: 1.0',
    description: `'${name}' is not null`,
    suggesting_rule: 'CompleteIfCompleteRule()',
    rule_description: COMPLETE,
    code_for_constraint: `.isComplete("${raw}")`,
  });
  const expected = (item: string, raw = item) => [
    isComplete(item, raw),
    {
      constraint_name:
        `AnalysisBasedConstraint(DataType(${item},None),<function1>,Some(<function1>),None)`,
      column_name: item,
      current_value: 'DataType: Integral',
      description: `'${item}' has type Integral`,
      suggesting_rule: 'RetainTypeRule()',
      rule_description: 'If we detect a non-string type, we suggest a type constraint',
      code_for_constraint: `.hasDataType("${raw}", "integral")`,
    },
    {
      constraint_name:
        `ComplianceConstraint(Compliance('${item}' has no negative values,` +
        `COALESCE(CAST(${item} AS DOUBLE), 0.0) >= 0,None,List(${item}),None))`,
      column_name: item,
      current_value: 'Minimum: 1.0',
      description: `'${item}' has no negative values`,
      suggesting_rule: 'NonNegativeNumbersRule()',
      rule_description:
        'If we see only non-negative numbers in a column, we suggest a corresponding constraint',
      code_for_constraint: `.isNonNegative("${raw}")`,
    },
    {
      constraint_name: `UniquenessConstraint(Uniqueness(List(${item}),None,None))`,
      column_name: item,
      current_value: 'ApproxDistinctness: 1.0',
      description: `'${item}' is unique`,
      suggesting_rule: 'UniqueIfApproximatelyUniqueRule()',
      rule_description:
        'If the ratio of approximate num distinct values in a column is close to the number of ' +
        'records (within the error of the HLL sketch), we suggest a UNIQUE constraint',
      code_for_constraint: `.isUnique("${raw}")`,
    },
    isComplete('att1'),
    isComplete('att2'),
  ];
  const rowsOf = (json: string) => JSON.parse(json).constraint_suggestions;

  test('describes the constraints', async () => {
    const result = await suggest(getDfFull()).run();
    assert.deepEqual(rowsOf(result.constraintSuggestionsAsJson()), expected('item'));
  });

  test('describes constraints on columns with a period in the name', async () => {
    const result = await suggest(getDfWithPeriodInName()).run();
    const rows = rowsOf(result.constraintSuggestionsAsJson());
    assert.deepEqual(rows, expected('`item.one`', 'item.one'));
  });

  test('says how the constraints do on the test set', async () => {
    const run = suggest(getDfFull()).useTrainTestSplitWithTestsetRatio(0.1, 0);
    const rows = rowsOf((await run.run()).evaluationResultsAsJson());
    assert.deepEqual(
      rows,
      expected('item').map((row) => ({ ...row, constraint_result_on_test_set: 'Failure' })),
    );
  });

  test('knows no outcome without a test set', async () => {
    const result = await suggest(getDfFull()).run();
    assert.deepEqual(
      rowsOf(result.evaluationResultsAsJson()),
      expected('item').map((row) => ({ ...row, constraint_result_on_test_set: 'Unknown' })),
    );
  });
});
