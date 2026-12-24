import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { SqlError } from '../../src/errors.ts';
import { rowsOf } from './sales.ts';

function fails(cases: Readonly<Record<string, string>>): void {
  for (const [sql, message] of Object.entries(cases)) {
    test(sql, async () => {
      await assert.rejects(rowsOf(sql), (error) => {
        assert.ok(error instanceof SqlError);
        assert.ok(error.message.startsWith(message), error.message);
        return true;
      });
    });
  }
}

describe('names that cannot be resolved', () => {
  fails({
    'SELECT id FROM sale': 'There is no table named sale. Did you mean one of: sales, shops?',
    'SELECT amont FROM sales': 'Cannot resolve the column `amont`. Did you mean one of: amount,',
    'SELECT t.id FROM sales': 'Cannot resolve the column `t`.`id`. Did you mean one of: sales.id,',
    'SELECT s.itm FROM sales AS s, shops AS t':
      'Cannot resolve the column `s`.`itm`. Did you mean one of: s.item,',
    'SELECT foo(id) FROM sales': 'Cannot resolve the function `foo`',
    'SELECT summ(id) FROM sales': 'Cannot resolve the function `summ`. Did you mean one of: sum,',
    'SELECT rnk() OVER (ORDER BY id) FROM sales':
      'Cannot resolve the function `rnk`. Did you mean one of: rank,',
    'SELECT shop FROM sales, shops': 'The column shop is ambiguous: sales.shop, shops.shop',
    'SELECT * FROM sales JOIN shops USING (id)':
      'The column id of USING is not on both sides of the join',
    'SELECT id FROM sales GROUP BY 2':
      'Position 2 in GROUP BY is not one of the 1 selected columns',
    'SELECT id FROM sales ORDER BY 0':
      'Position 0 in ORDER BY is not one of the 1 selected columns',
  });
});

describe('tables of WITH', () => {
  fails({
    'WITH a AS (SELECT 1), a AS (SELECT 2) SELECT * FROM a': 'WITH defines the table a twice',
    'WITH a AS (SELECT nope FROM sales) SELECT id FROM sales': 'Cannot resolve the column `nope`',
    'WITH a AS (SELECT * FROM b), b AS (SELECT 1) SELECT * FROM b': 'There is no table named b',
  });
});

describe('stars in the wrong place', () => {
  fails({
    'SELECT count(s.*) FROM sales AS s': 'count(s.*) is not possible',
    'SELECT count(DISTINCT s.*) FROM sales AS s': 'count(s.*) is not possible',
  });
});

describe('aggregates in the wrong place', () => {
  const ungrouped = 'is neither in GROUP BY nor inside an aggregate function';
  fails({
    'SELECT id, count(*) FROM sales': `The column id ${ungrouped}`,
    'SELECT id FROM sales GROUP BY shop': `The column id ${ungrouped}`,
    'SELECT shop FROM sales GROUP BY shop ORDER BY id': `The column id ${ungrouped}`,
    'SELECT id FROM sales HAVING id > 1': `The column id ${ungrouped}`,
    'SELECT id FROM sales WHERE count(*) > 1': 'The aggregate count is not possible in WHERE',
    'SELECT sum(count(*)) FROM sales':
      'The aggregate count is not possible in the argument of an aggregate',
    'SELECT id FROM sales WHERE rank() OVER (ORDER BY id) = 1':
      'The window function rank is not possible in WHERE',
    'SELECT grouping(shop) FROM sales GROUP BY shop':
      'grouping needs a GROUP BY with GROUPING SETS, CUBE or ROLLUP',
    'SELECT DISTINCT id FROM sales ORDER BY amount':
      'With SELECT DISTINCT, ORDER BY can only use selected columns, not amount',
  });
});

describe('arguments that do not fit', () => {
  fails({
    'SELECT sum(id, amount) FROM sales': 'sum does not take 2 arguments',
    'SELECT sum(day) FROM sales': 'Argument 1 of sum cannot be of type DATE',
    'SELECT bool_and(id) FROM sales': 'Argument 1 of bool_and cannot be of type INT',
    "SELECT max(map('a', id)) FROM sales": 'max cannot compare values of type MAP<STRING, INT>',
    'SELECT percentile(id, 1.5) FROM sales':
      'The percentage of percentile must be between 0.0 and 1.0',
    'SELECT percentile(id, price) FROM sales': 'The percentage of percentile must be a constant',
    'SELECT percentile_approx(id, 0.5, 0) FROM sales':
      'The accuracy of percentile_approx must be a constant between 1 and 2147483647',
    'SELECT percentile_cont(0.5) FROM sales':
      'percentile_cont needs WITHIN GROUP (ORDER BY ...)',
  });
});

describe('windows that are not possible', () => {
  fails({
    'SELECT rank() FROM sales': 'rank needs an OVER clause',
    'SELECT rank() OVER () FROM sales': 'rank needs a window with ORDER BY',
    'SELECT upper(shop) OVER () FROM sales': 'upper is not an aggregate or window function',
    'SELECT count(DISTINCT id) OVER () FROM sales': 'DISTINCT is not possible in count with OVER',
    'SELECT sum(id) OVER (ROWS BETWEEN 1 FOLLOWING AND 1 PRECEDING) FROM sales':
      'The start of a window frame must be before its end',
    'SELECT sum(id) OVER (ORDER BY shop RANGE 1 PRECEDING) FROM sales':
      'A window ordered by STRING cannot have offsets of INT',
    'SELECT sum(id) OVER a FROM sales WINDOW a AS (b), b AS (a)':
      'The window a is defined by itself',
    'SELECT sum(id) OVER a FROM sales WINDOW a AS (ORDER BY id), a AS (ORDER BY shop)':
      'WINDOW defines a twice',
  });
});

describe('queries that do not fit together', () => {
  fails({
    'SELECT * FROM shops WHERE size': 'WHERE must be a condition, not INT',
    'SELECT id FROM sales LIMIT -1': 'LIMIT must be 0 or more',
    'SELECT id FROM sales UNION SELECT id, shop FROM sales':
      'UNION needs equally many columns, not 1 and 2',
    'SELECT id FROM sales UNION SELECT day FROM sales':
      'Column 1 of UNION has the types INT and DATE',
    'SELECT (SELECT id, shop FROM sales)':
      'A subquery that is used as a value must have one column, not 2',
    'SELECT (SELECT id FROM sales)': 'A subquery that is used as a value has more than one row',
    'SELECT id FROM sales WHERE id IN (SELECT id, shop FROM sales)':
      'The number of columns in the subquery of IN must be 1, not 2',
    'SELECT id FROM sales WHERE day IN (SELECT size FROM shops)':
      'IN cannot compare DATE with INT',
  });
});
