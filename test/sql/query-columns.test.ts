import assert from 'node:assert/strict';
import { test } from 'node:test';
import { columnsOf } from './sales.ts';

const cases: Readonly<Record<string, readonly string[]>> = {
  'SELECT id AS key, sales.shop, amount + 1, upper(shop), 1.50 FROM sales': [
    'key INT',
    'shop STRING',
    '(amount + 1) INT',
    'upper(shop) STRING',
    '1.50 DECIMAL(3,2)',
  ],
  'SELECT CAST(id AS STRING), CAST(id + 1 AS DOUBLE), id > 1 AND NOT shop IS NULL FROM sales': [
    'id STRING',
    'CAST((id + 1) AS DOUBLE) DOUBLE',
    '((id > 1) AND (NOT (shop IS NULL))) BOOLEAN',
  ],
  'SELECT id>1 AND id>2 AND id>3 AND id>4 AND id>5, id=1 OR id=2 OR id=3 FROM sales': [
    '((((id > 1) AND (id > 2)) AND (id > 3)) AND ((id > 4) AND (id > 5))) BOOLEAN',
    '(((id = 1) OR (id = 2)) OR (id = 3)) BOOLEAN',
  ],
  'SELECT count(*), count(DISTINCT id), max(day) FILTER (WHERE id > 1) FROM sales': [
    'count(1) BIGINT',
    'count(DISTINCT id) BIGINT',
    'max(day) FILTER (WHERE (id > 1)) DATE',
  ],
  'SELECT sum(id), sum(price), sum(cost), avg(id), avg(cost), min(cost) FROM sales': [
    'sum(id) BIGINT',
    'sum(price) DOUBLE',
    'sum(cost) DECIMAL(20,2)',
    'avg(id) DOUBLE',
    'avg(cost) DECIMAL(14,6)',
    'min(cost) DECIMAL(10,2)',
  ],
  'SELECT collect_list(id), percentile(id, 0.5), percentile_approx(id, 0.5) FROM sales': [
    'collect_list(id) ARRAY<INT>',
    'percentile(id, 0.5, 1) DOUBLE',
    'percentile_approx(id, 0.5, 10000) INT',
  ],
  'SELECT sum(id) OVER (PARTITION BY shop ORDER BY id), ntile(2) OVER (ORDER BY id) FROM sales': [
    'sum(id) OVER (PARTITION BY shop ORDER BY id ASC NULLS FIRST ' +
      'RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) BIGINT',
    'ntile(2) OVER (ORDER BY id ASC NULLS FIRST ' +
      'ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) INT',
  ],
  'SELECT * FROM sales JOIN shops USING (shop)': [
    'shop STRING',
    'id INT',
    'item STRING',
    'amount INT',
    'price DOUBLE',
    'cost DECIMAL(10,2)',
    'day DATE',
    'city STRING',
    'size INT',
  ],
  'SELECT id FROM sales UNION ALL SELECT 1.5': ['id DECIMAL(11,1)'],
  'SELECT price FROM sales UNION ALL SELECT cost FROM sales': ['price DOUBLE'],
  "SELECT 1 AS x UNION ALL SELECT 'a'": ['x STRING'],
  "SELECT day FROM sales UNION ALL SELECT TIMESTAMP '2024-01-01 00:00:00'": ['day TIMESTAMP'],
  "SELECT * FROM (VALUES (1, NULL), (2.5, 'a'))": ['col1 DECIMAL(11,1)', 'col2 STRING'],
  'SELECT grouping(shop), grouping_id() FROM sales GROUP BY CUBE (shop)': [
    'grouping(shop) TINYINT',
    'grouping_id() BIGINT',
  ],
};

for (const [sql, expected] of Object.entries(cases)) {
  test(sql, async () => {
    assert.deepEqual(await columnsOf(sql), expected);
  });
}
