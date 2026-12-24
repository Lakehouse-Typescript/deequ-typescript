import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Dataset } from '../../src/data/dataset.ts';
import { runQuery } from '../../src/sql/query.ts';
import { sqlTypeName } from '../../src/types/data-type.ts';
import { table } from '../helpers.ts';

// Several batches, so that every step has to deal with rows that come in parts.
const options = { batchSize: 3 };

const tables = {
  sales: table(
    'id INT, shop STRING, item STRING, amount INT, price DOUBLE, cost DECIMAL(10,2), day DATE',
    [
      [1, 'north', 'tea', 3, 2.5, '1.20', '2024-01-01'],
      [2, 'north', 'milk', 1, 0.5, '0.30', '2024-01-01'],
      [3, 'south', 'tea', null, 2.5, '1.25', '2024-01-02'],
      [4, 'south', 'jam', 2, Number.NaN, null, '2024-01-04'],
      [5, null, 'tea', 5, -0, '1.10', '2024-01-05'],
      [6, 'north', null, 3, 4, '9.99', null],
      [7, 'west', 'jam', 1, 0, '0.85', '2024-01-08'],
    ],
    options,
  ),
  shops: table(
    'shop STRING, city STRING, size INT',
    [
      ['north', 'Oslo', 10],
      ['south', 'Rome', 20],
      ['south', 'Bari', null],
      ['east', 'Kyiv', 5],
      [null, 'Lima', 1],
    ],
    options,
  ),
};

/** The rows of a query as arrays, as columns can have the same name. */
export async function rowsOf(sql: string): Promise<unknown[][]> {
  const { schema, batch } = await runQuery(sql, { tables });
  const numbered = schema.fields.map((field, i) => ({ ...field, name: String(i) }));
  const rows = await Dataset.fromBatches(numbered, () => [batch]).toRows();
  return rows.map((row) => Object.values(row));
}

/** The names and types of the columns of a query. */
export async function columnsOf(sql: string): Promise<string[]> {
  const { schema } = await runQuery(sql, { tables });
  return schema.fields.map(({ name, type }) => `${name} ${sqlTypeName(type)}`);
}

/** Tests that a query over the tables `sales` and `shops` gives the rows that Spark gives. */
export function check(sql: string, expected: readonly (readonly unknown[])[]): void {
  test(sql.replace(/\s+/g, ' ').trim(), async () => {
    assert.deepEqual(await rowsOf(sql), expected);
  });
}
