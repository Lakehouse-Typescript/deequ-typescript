import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Completeness, Compliance } from '../../src/analyzers/counts.ts';
import { table } from '../helpers.ts';
import { check, statusesOf } from './helpers.ts';

test('filters belong to the constraint before them', () => {
  const analyzers = check('someCheck')
    .isComplete('col1')
    .isComplete('col2')
    .where("marketplace = 'EU'")
    .hasCompleteness('col3', (value) => value >= 0.9)
    .where("marketplace = 'NA'")
    .satisfies('someCol > 5', 'const1', { columns: ['someCol'] })
    .satisfies('someCol > 10', 'const2', { columns: ['someCol'] })
    .where("marketplace = 'EU'")
    .requiredAnalyzers();
  const filters = analyzers.map((analyzer) => {
    assert.ok(analyzer instanceof Completeness || analyzer instanceof Compliance);
    return [analyzer.instance, analyzer.where];
  });
  assert.deepEqual(filters, [
    ['col1', undefined],
    ['col2', "marketplace = 'EU'"],
    ['col3', "marketplace = 'NA'"],
    ['const1', undefined],
    ['const2', "marketplace = 'EU'"],
  ]);
});

test('a filter keeps the other options of its constraint', () => {
  const [analyzer] = check()
    .isComplete('a', { filteredRow: 'null', hint: 'hint' })
    .where('b > 2')
    .requiredAnalyzers();
  const expected = new Completeness('a', { filteredRow: 'null', where: 'b > 2' });
  assert.equal(analyzer.toString(), expected.toString());
});

test('a filter comes in addition to the one in the options', async () => {
  const both = check().hasSize((size) => size === 2, { where: 'a > 1 OR b' }).where('a < 4');
  const [{ where }] = both.requiredAnalyzers();
  assert.equal(where, '(a > 1 OR b) AND (a < 4)');
  const data = table('a INT, b BOOLEAN', [[1, false], [2, false], [3, true], [4, true]]);
  assert.deepEqual(await statusesOf(data, both), ['success']);
});

test('conditions on several columns', () => {
  const columns = ['att1', 'att2', 'att3'];
  const [all, any] = check().areComplete(columns).areAnyComplete(columns).requiredAnalyzers();
  assert.ok(all instanceof Compliance && any instanceof Compliance);
  assert.equal(
    all.predicate,
    '(((att1 IS NOT NULL) AND (att2 IS NOT NULL)) AND (att3 IS NOT NULL))',
  );
  assert.equal(
    any.predicate,
    '(((att1 IS NOT NULL) OR (att2 IS NOT NULL)) OR (att3 IS NOT NULL))',
  );
});
