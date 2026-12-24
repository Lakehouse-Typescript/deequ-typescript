import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Assertion } from '../../src/constraints/factories.ts';
import { VerificationSuite } from '../../src/verification/suite.ts';
import { getDfCompleteAndInCompleteColumns } from '../fixtures.ts';
import { column } from '../helpers.ts';
import { check, equals, messagesOf, unmet } from './helpers.ts';

const data = getDfCompleteAndInCompleteColumns();
const messageOf = async (sql: string, assertion: Assertion): Promise<string> =>
  (await messagesOf(data, check().customSql(sql, assertion)))[0];

test('custom SQL: the metric', async () => {
  const tested = check('custom-sql-test').customSql('SELECT COUNT(*) FROM primary', equals(6));
  const result = await new VerificationSuite().onData(data).addCheck(tested).run();
  assert.equal(result.status, 'success');
  assert.deepEqual(result.successMetricsAsRows(), [
    { entity: 'Dataset', instance: '*', name: 'CustomSQL', value: 6 },
  ]);
});

test('custom SQL: assertions', async () => {
  const count = 'SELECT COUNT(*) FROM primary';
  assert.equal(await messageOf(count, (value) => value > 10), unmet('6.0'));
  assert.equal(await messageOf(`${count} WHERE att2 IS NOT NULL`, equals(4)), '');
});

test('custom SQL: statements that do not return a single number', async () => {
  const two = 'Custom SQL did not return exactly 1 column';
  assert.equal(await messageOf('SELECT 1, 2', equals(1)), two);
  const rows = 'Custom SQL did not return exactly 1 row';
  assert.equal(await messageOf('SELECT item FROM primary', equals(1)), rows);
});

test('custom SQL: other datasets', async () => {
  const sql = 'SELECT COUNT(*) FROM primary JOIN allowed ON att1 = value';
  const options = { tables: { allowed: column('value STRING', ['b']) }, disambiguator: 'joined' };
  assert.deepEqual(await messagesOf(data, check().customSql(sql, equals(2), options)), ['']);
});
