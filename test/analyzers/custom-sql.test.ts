import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { CustomSql } from '../../src/analyzers/custom-sql.ts';
import { AnalysisRunner } from '../../src/runners/analysis-runner.ts';
import { getDfWithStringColumns } from '../fixtures.ts';
import { assertFailed, column, parts } from '../helpers.ts';

const data = getDfWithStringColumns();
const COUNT = 'SELECT COUNT(*) FROM primary WHERE `Address Line 2` IS NOT NULL';

describe('CustomSql', () => {
  test('gives the only value a statement returns', async () => {
    const metric = await new CustomSql(COUNT).calculate(data);
    assert.deepEqual(parts(metric), ['Dataset', 'CustomSQL', '*', 6]);
  });

  test('names the metric after the disambiguator', async () => {
    const metric = await new CustomSql(COUNT, { disambiguator: 'statement1' }).calculate(data);
    assert.deepEqual(parts(metric), ['Dataset', 'CustomSQL', 'statement1', 6]);
  });

  test('fails for several rows', async () => {
    const sql = 'Select `Address Line 2` FROM primary WHERE `Address Line 2` is NOT NULL';
    assertFailed(
      await new CustomSql(sql).calculate(data),
      'INVALID_SQL',
      'Custom SQL did not return exactly 1 row',
    );
  });

  test('fails for several columns', async () => {
    const sql =
      'Select `Address Line 1`, `Address Line 2` FROM primary ' +
      "WHERE `Address Line 3` like 'Bandra%'";
    assertFailed(
      await new CustomSql(sql).calculate(data),
      'INVALID_SQL',
      'Custom SQL did not return exactly 1 column',
    );
  });

  test('fails for a column that is not there', async () => {
    const metric = await new CustomSql('Select `foo` from primary').calculate(data);
    assert.equal(metric.success, false);
    assert.match(metric.error!.message, /foo/);
  });

  test('fails for a statement with a syntax error', async () => {
    const metric = await new CustomSql('SELECT COUNT( FROM primary').calculate(data);
    assert.equal(metric.success, false);
  });

  test('reads NULL as 0', async () => {
    const empty = column('x INT', []);
    const metric = await new CustomSql('SELECT SUM(x) FROM primary').calculate(empty);
    assert.equal(metric.get(), 0);
  });

  test('reads other tables', async () => {
    const analyzer = new CustomSql('SELECT COUNT(*) FROM primary p JOIN other o ON p.x = o.x', {
      tables: { other: column('x INT', [2, 3, 4]) },
    });
    assert.equal((await analyzer.calculate(column('x INT', [1, 2, 3]))).get(), 2);
  });

  test('runs together with others, of which one may fail', async () => {
    const first = new CustomSql(COUNT, { disambiguator: 'a' });
    const broken = new CustomSql('SELECT nope FROM primary');
    const context = await AnalysisRunner.onData(data).addAnalyzers([first, broken]).run();
    assert.equal(context.metric(first)?.get(), 6);
    assert.equal(context.metric(broken)?.success, false);
  });
});
