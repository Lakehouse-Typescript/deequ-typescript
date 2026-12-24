import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Dataset } from '../../src/data/dataset.ts';
import { EvaluateDataQuality } from '../../src/dqdl/evaluate.ts';
import { getDfFull, getDfWithNumericValues } from '../fixtures.ts';
import { column, table } from '../helpers.ts';
import { rowOutcomes } from './outcomes.ts';

const people = (...rows: (string | null)[][]) => table('id STRING, name STRING', rows);

/** Whether each row passes a list of rules as a whole. */
async function resultsOf(data: Dataset, rules: string) {
  const { rowLevelOutcomes } = await EvaluateDataQuality.processRows(data, `Rules=[${rules}]`);
  const rows = await rowLevelOutcomes.toRows();
  return rows.map((row) => row.DataQualityEvaluationResult);
}

/** The rules that each row passes, those it fails, and those that say nothing about it. */
async function listsOf(data: Dataset, rules: string) {
  const { rowLevelOutcomes } = await EvaluateDataQuality.processRows(data, `Rules=[${rules}]`);
  const rows = await rowLevelOutcomes.toRows();
  return rows.map((row) => [
    row.DataQualityRulesPass,
    row.DataQualityRulesFail,
    row.DataQualityRulesSkip,
  ]);
}

describe('the result', () => {
  test('has the data, the outcomes of the rules and those of the rows', async () => {
    const data = getDfFull();
    const ruleset = 'Rules=[IsComplete "item"]';
    const result = await EvaluateDataQuality.processRows(data, ruleset);
    assert.deepEqual(Object.keys(result), ['originalData', 'ruleOutcomes', 'rowLevelOutcomes']);
    assert.equal(result.originalData, data);
    assert.deepEqual(await result.originalData.toRows(), await getDfFull().toRows());
    assert.deepEqual(result.ruleOutcomes, await EvaluateDataQuality.process(data, ruleset));
    assert.deepEqual(
      result.ruleOutcomes.map(({ outcome }) => outcome),
      ['passed'],
    );
    assert.deepEqual(
      await result.rowLevelOutcomes.toRows(),
      (await data.toRows()).map((row) => ({
        ...row,
        DataQualityRulesPass: ['IsComplete "item"'],
        DataQualityRulesFail: [],
        DataQualityRulesSkip: [],
        DataQualityEvaluationResult: 'Passed',
      })),
    );
  });

  test('takes arrays and keeps the types of their rows', async () => {
    const rows = [
      { id: 1, name: 'a' },
      { id: 2, name: null },
    ];
    const { rowLevelOutcomes } = await EvaluateDataQuality.processRows(
      rows,
      'Rules=[IsComplete "name"]',
    );
    const [first, second] = await rowLevelOutcomes.toRows();
    const ids: number[] = [first.id, second.id];
    assert.deepEqual(ids, [1, 2]);
    assert.deepEqual(first.DataQualityRulesPass, ['IsComplete "name"']);
    assert.equal(second.DataQualityEvaluationResult, 'Failed');
  });

  test('has columns even without rows', async () => {
    const { rowLevelOutcomes } = await EvaluateDataQuality.processRows(
      people(),
      'Rules=[IsComplete "id"]',
    );
    assert.equal(await rowLevelOutcomes.count(), 0);
    assert.deepEqual(rowLevelOutcomes.columns, [
      'id',
      'name',
      'DataQualityRulesPass',
      'DataQualityRulesFail',
      'DataQualityRulesSkip',
      'DataQualityEvaluationResult',
    ]);
  });

  test('has as many rows as the data', async () => {
    const data = getDfWithNumericValues();
    const { rowLevelOutcomes } = await EvaluateDataQuality.processRows(
      data,
      'Rules=[IsComplete "item", IsUnique "item", RowCount > 0]',
    );
    assert.equal(await rowLevelOutcomes.count(), await data.count());
  });

  test('replaces columns that have the same names', async () => {
    const data = table('DataQualityRulesFail INT, x INT', [[1, 1], [null, 2]]);
    const { originalData, rowLevelOutcomes } = await EvaluateDataQuality.processRows(
      data,
      'Rules = [ IsComplete "DataQualityRulesFail" ]',
    );
    assert.equal(originalData, data);
    assert.deepEqual(rowLevelOutcomes.columns, [
      'DataQualityRulesFail',
      'x',
      'DataQualityRulesPass',
      'DataQualityRulesSkip',
      'DataQualityEvaluationResult',
    ]);
    const rows = await rowLevelOutcomes.toRows();
    assert.deepEqual(rows.map(({ DataQualityRulesFail }) => DataQualityRulesFail), [
      [],
      ['IsComplete "DataQualityRulesFail"'],
    ]);
  });

  test('keeps many combinations of many rules apart', async () => {
    const rules = Array.from({ length: 70 }, (_, i) => `ColumnValues "x" != ${i}`);
    const data = column('x INT', Array.from({ length: 200 }, (_, i) => i % 100));
    const { rowLevelOutcomes } = await EvaluateDataQuality.processRows(
      data,
      `Rules = [ ${rules.join(', ')}, IsComplete "x", RowCount > 1 ]`,
    );
    for (const [i, row] of (await rowLevelOutcomes.toRows()).entries()) {
      const failing = rules.filter((_, rule) => rule === i % 100);
      assert.deepEqual(row.DataQualityRulesFail, failing);
      assert.equal(row.DataQualityRulesPass.length, 71 - failing.length);
      assert.deepEqual(row.DataQualityRulesSkip, ['RowCount > 1']);
      assert.equal(row.DataQualityEvaluationResult, i % 100 < 70 ? 'Failed' : 'Passed');
    }
  });

  test('is the same in small batches', async () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({
      id: i % 3 === 0 ? null : `${i % 7}`,
      name: i % 4 === 0 ? null : `${i}`,
    }));
    const rules = 'IsComplete "id", IsUnique "id", (IsComplete "id") or (IsComplete "name")';
    const [whole, parts] = [8192, 3].map((batchSize) => Dataset.fromRows(rows, { batchSize }));
    assert.deepEqual(await listsOf(parts, rules), await listsOf(whole, rules));
  });
});

describe('single rules', () => {
  test('completeness', async () => {
    const data = people(['1', 'a'], [null, 'b'], ['3', 'c'], [null, 'd']);
    assert.equal(await rowOutcomes(data, 'IsComplete "id"'), 'TFTF');
    assert.equal(await rowOutcomes(data, 'Completeness "id" > 0.1'), 'TFTF');
  });

  test('uniqueness', async () => {
    const data = people(['1', 'a'], ['1', 'b'], ['2', 'c']);
    assert.equal(await rowOutcomes(data, 'IsUnique "id"'), 'FFT');
    assert.equal(await rowOutcomes(data, 'IsPrimaryKey "id"'), 'FFT');
    assert.equal(await rowOutcomes(data, 'IsPrimaryKey "name"'), 'TTT');
  });

  test('values', async () => {
    const data = table('id INT, value STRING', [
      [1, 'a'],
      [null, 'b'],
      [3, 'c'],
    ]);
    assert.equal(await rowOutcomes(data, 'ColumnValues "value" in ["a", "b"]'), 'TTF');
    assert.equal(await rowOutcomes(data, 'ColumnValues "value" not in ["c"]'), 'TTF');
    assert.equal(await rowOutcomes(data, 'ColumnValues "id" != NULL'), 'TFT');
  });

  test('duplicates', async () => {
    const rows = [['a', 1], ['b', 1], ['a', 1], [null, 2], [null, 2], ['a', 2]];
    const data = table('name STRING, `a b` INT', rows);
    for (const [rule, expected] of [
      ['DuplicateRowCount "name" "a b" = 0', 'FTFFFT'],
      ['DuplicateRowCount = 0', 'FTFFFT'],
      ['DuplicateRowCount = 0 where "name = \'a\'"', 'FTFTTT'],
    ]) {
      assert.equal(await rowOutcomes(data, rule), expected, rule);
    }
  });

  test('rules on the data as a whole say nothing about rows', async () => {
    const data = getDfWithNumericValues();
    for (const rule of [
      'RowCount > 0',
      'Mean "att2" > 0',
      'Sum "att3" > 0',
      'ColumnCount > 10',
      'ColumnDataType "att1" = "INTEGER"',
      'DataFreshness "item" <= 3 days',
      '(IsComplete "item") and (Mean "att2" > 0)',
      '(IsComplete "item") and (DataFreshness "item" <= 3 days)',
      '(RowCount > 0) or ((IsComplete "item") and (IsComplete "att1"))',
    ]) {
      assert.equal(await rowOutcomes(data, rule), 'NNNNNN', rule);
    }
  });

  test('other datasets', async () => {
    for (const [data, rule, ref] of [
      [
        people(['1', 'a'], ['2', 'b'], ['3', 'c']),
        'RowCountMatch "ref" >= 0.5',
        people(['1', 'x'], ['2', 'y'], ['3', 'z'], ['4', 'z']),
      ],
      [
        table('code STRING, name STRING', [
          ['CA', 'California'],
          ['TX', 'Texas'],
          ['ZZ', 'Invalid'],
        ]),
        'ReferentialIntegrity "code" "ref.state_code" >= 0.6',
        column('state_code STRING', ['CA', 'NY', 'TX']),
      ],
    ] as const) {
      const { ruleOutcomes } = await EvaluateDataQuality.processRows(data, `Rules=[${rule}]`, {
        additionalDataSources: { ref },
      });
      assert.equal(ruleOutcomes[0].outcome, 'passed', rule);
      assert.equal(await rowOutcomes(data, rule, { ref }), 'NNN', rule);
    }
  });
});

test('several rules', async () => {
  const data = people(['1', 'a'], [null, 'b'], ['3', null], [null, null]);
  const [id, name, count] = ['IsComplete "id"', 'IsComplete "name"', 'RowCount > 0'];
  assert.deepEqual(await listsOf(data, [id, name, count].join(', ')), [
    [[id, name], [], [count]],
    [[name], [id], [count]],
    [[id], [name], [count]],
    [[], [id, name], [count]],
  ]);
  assert.deepEqual(await resultsOf(data, `${id}, ${name}`), [
    'Passed',
    'Failed',
    'Failed',
    'Failed',
  ]);
  const nothing = people([null, null], [null, null]);
  assert.deepEqual(await listsOf(nothing, `${id}, ${name}`), [
    [[], [id, name], []],
    [[], [id, name], []],
  ]);
  assert.deepEqual(await resultsOf(nothing, `${id}, ${name}`), ['Failed', 'Failed']);
  const skipped = [count, 'Mean "att2" > 0', 'Sum "att3" > 0'];
  const numbers = getDfWithNumericValues();
  assert.deepEqual(
    await listsOf(numbers, skipped.join(', ')),
    Array.from({ length: 6 }, () => [[], [], skipped]),
  );
  assert.deepEqual(
    await resultsOf(numbers, skipped.join(', ')),
    Array.from({ length: 6 }, () => 'Passed'),
  );
});

describe('composite rules', () => {
  const [a, b, c, d] = ['id', 'name', 'code', 'flag'].map((name) => `(IsComplete "${name}")`);
  const pairs = people(['1', 'a'], [null, 'b'], ['3', null], [null, null]);
  const wide = table('id STRING, name STRING, code STRING, flag STRING', [
    ['1', 'a', 'x', 'p'],
    [null, 'b', 'y', 'q'],
    [null, null, 'z', 'r'],
  ]);

  test('and, or', async () => {
    assert.equal(await rowOutcomes(pairs, `${a} or ${b}`), 'TTTF');
    assert.equal(await rowOutcomes(pairs, `${a} and ${b}`), 'TFFF');
    const numbers = getDfWithNumericValues();
    assert.equal(
      await rowOutcomes(numbers, '(IsComplete "att2") and (IsComplete "att3")'),
      'TTTTTT',
    );
  });

  test('nested', async () => {
    assert.equal(await rowOutcomes(wide, `${a} or (${b} and ${c})`), 'TTF');
    assert.equal(await rowOutcomes(wide, `(${a} or ${b}) and (${c} or ${d})`), 'TTF');
  });

  test('several of them, with rules in common', async () => {
    assert.deepEqual(await resultsOf(pairs, `${a} or ${b}, ${a} and ${b}`), [
      'Passed',
      'Failed',
      'Failed',
      'Failed',
    ]);
    const [either, both] = [`${a} or ${b}`, `${a} and ${c}`];
    const texts = [either.replace('or', 'OR'), both.replace('and', 'AND')];
    assert.deepEqual(await listsOf(wide, `${either}, ${both}`), [
      [texts, [], []],
      [[texts[0]], [texts[1]], []],
      [[], texts, []],
    ]);
  });

  test('NULL', async () => {
    const data = table('id STRING, value STRING', [
      ['1', 'a'],
      [null, 'b'],
    ]);
    assert.equal(await rowOutcomes(data, '(IsComplete "id") and (IsUnique "id")'), 'TF');
  });
});

describe('where', () => {
  test('rows that are left out pass', async () => {
    const data = table('id STRING, status STRING', [
      ['1', 'active'],
      [null, 'active'],
      ['3', 'inactive'],
      [null, 'inactive'],
    ]);
    assert.equal(
      await rowOutcomes(data, `IsComplete "id" where "status = 'active'"`),
      'TFTT',
    );
    assert.equal(await rowOutcomes(data, `IsComplete "id" where "status = 'gone'"`), 'TTTT');
  });

  test('without any row left', async () => {
    const data = table('action STRING, value INT, day STRING', [
      ['D', 10, '2025-01-01'],
      ['D', -20, '2025-06-15'],
      ['D', null, '2022-12-31'],
    ]);
    const where = `where "action in ('I','U')"`;
    for (const rule of [
      `ColumnValues "value" >= 0 ${where}`,
      `ColumnValues "value" < 0 ${where}`,
      `ColumnValues "value" = 0 ${where}`,
      `ColumnValues "value" between 0 and 1 ${where}`,
      `ColumnValues "value" in [0] ${where}`,
      `ColumnValues "day" > "2024-01-01" ${where}`,
    ]) {
      const { ruleOutcomes } = await EvaluateDataQuality.processRows(data, `Rules=[${rule}]`);
      assert.equal(ruleOutcomes[0].outcome, 'passed', rule);
      assert.equal(await rowOutcomes(data, rule), 'TTT', rule);
    }
  });
});
