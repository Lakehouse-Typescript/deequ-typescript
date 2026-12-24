import assert from 'node:assert/strict';
import { test } from 'node:test';
import { castPairs, findColumns } from '../../src/comparison/columns.ts';
import { RowMatcher } from '../../src/comparison/row-matcher.ts';
import type { Dataset } from '../../src/data/dataset.ts';
import { ColumnReference, Scope } from '../../src/sql/expression.ts';
import { table } from '../helpers.ts';

/** The rows of a dataset that has one batch. */
async function scopeOf(data: Dataset): Promise<Scope> {
  for await (const batch of data.batches()) {
    return new Scope(batch);
  }
  throw new Error('There is no batch');
}

/** Looks for partners by all columns, which are compared with `=` or `<=>`. */
async function match(left: Dataset, right: Dataset, operators: readonly ('=' | '<=>')[]) {
  const pairs = operators.flatMap((operator, i) => {
    const { name, type } = right.schema.fields[i];
    const columns = {
      left: findColumns(left, [left.columns[i]]).found,
      right: [new ColumnReference(i, name, type)],
    };
    return castPairs(left, columns, operator);
  });
  const matcher = new RowMatcher(pairs, await scopeOf(right));
  const expression = matcher.hasPartner();
  const rows = await left.project([{ name: 'found', expression }]).toRows();
  return {
    found: rows.map(({ found }) => (found ? 'T' : 'F')).join(''),
    pairs: matcher.countPairs(await scopeOf(left)),
  };
}

test('all columns have to be equal', async () => {
  const left = table('id INT, name STRING', [[1, 'a'], [1, 'b'], [2, 'a'], [3, 'c'], [1, 'a']]);
  const right = table('id INT, name STRING', [[1, 'a'], [1, 'a'], [1, 'c'], [2, 'b'], [3, 'c']]);
  assert.deepEqual(await match(left, right, ['=', '=']), { found: 'TFFTT', pairs: 5 });
});

test('NULL is equal to NULL only when the comparison says so', async () => {
  const rows = [[null, 1], [2, null], [null, null], [2, 1]];
  const [left, right] = [table('a INT, b INT', rows), table('a INT, b INT', rows)];
  assert.deepEqual(await match(left, right, ['=', '=']), { found: 'FFFT', pairs: 1 });
  assert.deepEqual(await match(left, right, ['=', '<=>']), { found: 'FTFT', pairs: 2 });
  assert.deepEqual(await match(left, right, ['<=>', '<=>']), { found: 'TTTT', pairs: 4 });
});

test('numbers are compared as SQL does it', async () => {
  const left = table('x DOUBLE', [[NaN], [-0], [1], [1.5]]);
  const right = table('x DOUBLE', [[NaN], [0], [1]]);
  assert.deepEqual(await match(left, right, ['=']), { found: 'TTTF', pairs: 3 });
  assert.deepEqual(
    await match(left, table('x INT', [[1], [0]]), ['=']),
    { found: 'FTTF', pairs: 2 },
  );
});

test('many equal rows do not take longer than others', { timeout: 20_000 }, async () => {
  const rows = Array.from({ length: 100_000 }, (_, i) => [i % 2]);
  const data = table('x INT', rows, { batchSize: rows.length });
  const { found, pairs } = await match(data, data, ['<=>']);
  assert.equal(found, 'T'.repeat(rows.length));
  assert.equal(pairs, 5_000_000_000);
});
