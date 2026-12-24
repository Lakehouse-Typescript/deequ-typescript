import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Dataset } from '../../src/data/dataset.ts';
import { EvaluateDataQuality } from '../../src/dqdl/evaluate.ts';
import { getDfFull, getDfWithNumericValues } from '../fixtures.ts';
import { table } from '../helpers.ts';
import { rowOutcomes, type Sources, testRules, unmet, unmetRatio } from './outcomes.ts';

const people = (...rows: [string, string | null][]) => table('id STRING, name STRING', rows);
const sql = (statement: string, rest = '') => `CustomSql "${statement}" ${rest}`.trimEnd();

test('a statement that returns a number', async () => {
  const count = 'select count(*) from primary';
  const metric = (value: number) => ({ 'Dataset.*.CustomSQL': value });
  await testRules(getDfWithNumericValues(), [
    [sql(count, '> 0'), 'passed', metric(6)],
    [sql(`${count} where att1 > 1 `, '= 5'), 'passed', metric(5)],
    [sql(`${count} where att1 > 1 `, 'between 0 and 6'), 'passed', metric(5)],
    [sql(`${count} where att1 > 1 `, 'between 0 and 5'), 'failed', metric(5), unmet('5.0')],
  ]);
  await testRules(getDfFull(), [[sql(count, '> 4'), 'failed', metric(4), unmet('4.0')]]);
  await testRules(
    people(['1', 'Alice'], ['2', 'Bob']),
    [
      [sql(count, '> 0'), 'passed', metric(2)],
      [
        sql('select count(*) from primary join ref on primary.id = ref.id', '= 1'),
        'passed',
        metric(1),
      ],
    ],
    { ref: people(['2', 'X'], ['3', 'Y']) },
  );
});

describe('a statement that returns rows', () => {
  /** Tests a statement by the letters of the rows it passes. */
  async function testStatement(
    data: Dataset,
    statement: string,
    rows: string,
    { sources, threshold }: { sources?: Sources; threshold?: string } = {},
  ): Promise<void> {
    const isFailing = rows.includes('F') && threshold === undefined;
    const ratio = [...rows].filter((letter) => letter === 'T').length / rows.length;
    const metrics = { 'Dataset.*.CustomSQL.Compliance': ratio };
    const rule = sql(statement, threshold && `with threshold ${threshold}`);
    await testRules(
      data,
      [isFailing ? [rule, 'failed', metrics, unmetRatio(ratio)] : [rule, 'passed', metrics]],
      sources,
    );
    assert.equal(await rowOutcomes(data, rule, sources), rows, statement);
  }

  const nullable = people(['1', 'Alice'], ['2', null], ['3', 'Charlie']);
  const named = 'SELECT id, name FROM primary WHERE name IS NOT NULL';

  test('its rows are fine', async () => {
    await testStatement(people(['1', 'Alice'], ['2', 'Bob'], ['3', 'Charlie']), named, 'TTT');
    await testStatement(nullable, named, 'TFT');
    await testStatement(nullable, 'SELECT id, name FROM primary', 'TTT');
    await testStatement(nullable, "SELECT id, name FROM primary WHERE id != '2'", 'TFT');
    const ages = table('id STRING, name STRING, age INT', [
      ['1', 'Alice', 25],
      ['2', 'Bob', 30],
      ['3', 'Charlie', 35],
    ]);
    await testStatement(ages, 'SELECT id, name, age FROM primary WHERE age >= 30', 'FTT');
    await testStatement(ages, 'SELECT id FROM primary WHERE age > 18', 'TTT');
  });

  test('thresholds', async () => {
    await testStatement(nullable, named, 'TFT', { threshold: '> 0.5' });
    const rule = sql(named, 'with threshold > 0.9');
    const metrics = { 'Dataset.*.CustomSQL.Compliance': 2 / 3 };
    await testRules(nullable, [[rule, 'failed', metrics, unmetRatio(2 / 3)]]);
    assert.equal(await rowOutcomes(nullable, rule), 'TFT');
  });

  test('rows that it returns more than once count once', async () => {
    const twice = people(['1', 'Alice'], ['2', 'Alice'], ['3', 'Bob'], ['4', 'Bob']);
    await testStatement(twice, "SELECT name FROM primary WHERE name = 'Alice'", 'TTFF');
    const same = people(['1', 'Alice'], ['1', 'Alice'], ['2', 'Bob']);
    await testStatement(same, "SELECT id, name FROM primary WHERE name = 'Alice'", 'TTF');
  });

  test('it can use other datasets', async () => {
    const sources = {
      ref: table('id STRING, code STRING', [
        ['1', 'X'],
        ['2', 'Y'],
      ]),
    };
    const statement = 'SELECT primary.id FROM primary JOIN ref ON primary.id = ref.id';
    await testStatement(people(['1', 'Alice'], ['2', 'Bob']), statement, 'TT', { sources });
    await testStatement(people(['1', 'Alice'], ['3', 'Bob']), statement, 'TF', { sources });
    await testStatement(people(['1', 'Alice'], ['3', 'Bob']), 'SELECT id FROM ref', 'TF', {
      sources,
    });
  });

  test('no row passes a statement that is of no use', async () => {
    const data = people(['1', 'Alice'], ['2', 'Bob']);
    const ref = table('id STRING, amount INT', [
      ['1', 100],
      ['2', 200],
    ]);
    const foreign =
      'The columns returned from the SQL statement should only belong to the primary table. ' +
      'Columns not found: amount';
    for (const [statement, reason] of [
      ['SELECT id, amount FROM ref', foreign],
      ['SELECT ref.id, ref.amount FROM primary JOIN ref ON primary.id = ref.id', foreign],
      [
        'SELECT amount FROM ref',
        'The output from CustomSQL must contain at least one column that matches the input ' +
          'dataset. Ensure that matching columns are returned from the SQL.',
      ],
      [
        'SELECT nonexistent FROM primary',
        'Error executing SQL statement: Cannot resolve the column `nonexistent`. ' +
          'Did you mean one of: name, id?',
      ],
    ]) {
      await testRules(data, [[sql(statement), 'failed', {}, reason]], { ref });
      assert.equal(await rowOutcomes(data, sql(statement), { ref }), 'FF');
    }
  });

  test('no data', async () => {
    const reason = 'Custom SQL rule could not be evaluated due to data frame being empty';
    const rule = sql('SELECT id, name FROM primary');
    await testRules(people(), [[rule, 'failed', {}, reason]]);
    assert.equal(await rowOutcomes(people(), rule), '');
  });

  test('next to other rules', async () => {
    const data = people(['1', 'Alice'], ['2', 'Bob']);
    const rules = [sql('SELECT COUNT(*) FROM primary', '> 0'), sql(named), 'RowCount < 10'];
    const { ruleOutcomes, rowLevelOutcomes } = await EvaluateDataQuality.processRows(
      data,
      `Rules = [ ${rules.join(', ')} ]`,
    );
    assert.deepEqual(
      ruleOutcomes.map(({ outcome, evaluatedMetrics }) => [outcome, evaluatedMetrics]),
      [
        ['passed', { 'Dataset.*.CustomSQL': 2 }],
        ['passed', { 'Dataset.*.CustomSQL.Compliance': 1 }],
        ['passed', { 'Dataset.*.RowCount': 2 }],
      ],
    );
    const rows = await rowLevelOutcomes.toRows();
    assert.deepEqual(
      rows.map((row) => [
        row.DataQualityRulesPass,
        row.DataQualityRulesSkip,
        row.DataQualityEvaluationResult,
      ]),
      [1, 2].map(() => [[rules[1]], [rules[0], rules[2]], 'Passed']),
    );
  });
});
