import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Dataset } from '../../src/data/dataset.ts';
import { runSql } from '../../src/data/run-sql.ts';
import { CustomSql } from '../../src/analyzers/custom-sql.ts';
import { valueOf } from '../helpers.ts';

const orders = [
  { id: 1, customer: 1, price: 10 },
  { id: 2, customer: 2, price: 5 },
  { id: 3, customer: 1, price: 7 },
];
const customers = Dataset.fromRows([{ id: 1, name: 'Ann' }, { id: 2, name: 'Bob' }]);

describe('runSql', () => {
  test('joins datasets and arrays', async () => {
    const result = await runSql<{ name: string; total: number }>(
      `SELECT c.name, sum(o.price) AS total FROM orders o JOIN customers c ON o.customer = c.id
       GROUP BY c.name ORDER BY total DESC`,
      { orders, customers },
    );
    assert.equal(String(result.schema), 'name STRING, total BIGINT');
    assert.deepEqual(await result.toRows(), [{ name: 'Ann', total: 17 }, { name: 'Bob', total: 5 }]);
    assert.deepEqual(await result.where('total > 10').toRows(), [{ name: 'Ann', total: 17 }]);
  });

  test('uses the time zone of the first dataset, or the one of the options', async () => {
    const rows = [{ at: new Date('2024-07-01T22:30:00Z') }];
    const events = Dataset.fromRows(rows, { timeZone: 'Europe/Berlin' });
    const hours = async (timeZone?: string): Promise<unknown> => {
      const result = await runSql('SELECT hour(at) AS hour FROM events', { events }, { timeZone });
      assert.equal(result.timeZone.id, timeZone ?? 'Europe/Berlin');
      return (await result.toRows())[0].hour;
    };
    assert.equal(await hours(), 0);
    assert.equal(await hours('UTC'), 22);
  });

  test('needs no tables', async () => {
    assert.deepEqual(await (await runSql('SELECT 1 + 1 AS two', {})).toRows(), [{ two: 2 }]);
  });
});

test('the statement of CustomSql can read arrays', async () => {
  const analyzer = new CustomSql(
    'SELECT count(*) FROM primary LEFT ANTI JOIN orders ON primary.id = orders.customer',
    { tables: { orders: orders.slice(1, 2) } },
  );
  assert.equal(await valueOf(analyzer, customers), 1);
});
