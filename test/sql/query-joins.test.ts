import { describe } from 'node:test';
import { check } from './sales.ts';

describe('JOIN ON', () => {
  check('SELECT id, city FROM sales AS s JOIN shops AS t ON s.shop = t.shop ORDER BY id, city', [
    [1, 'Oslo'], [2, 'Oslo'], [3, 'Bari'], [3, 'Rome'], [4, 'Bari'], [4, 'Rome'], [6, 'Oslo'],
  ]);
  check(
    `
      SELECT id, city FROM sales AS s LEFT JOIN shops AS t ON s.shop = t.shop AND size > 10
      ORDER BY id
    `,
    [[1, null], [2, null], [3, 'Rome'], [4, 'Rome'], [5, null], [6, null], [7, null]],
  );
  check(
    'SELECT id, city FROM sales AS s RIGHT JOIN shops AS t ON s.shop = t.shop ORDER BY city, id',
    [
      [3, 'Bari'], [4, 'Bari'], [null, 'Kyiv'], [null, 'Lima'], [1, 'Oslo'], [2, 'Oslo'],
      [6, 'Oslo'], [3, 'Rome'], [4, 'Rome'],
    ],
  );
  check(
    `
      SELECT id, city FROM sales AS s FULL JOIN shops AS t ON s.shop = t.shop AND id < 3
      ORDER BY id, city
    `,
    [
      [null, 'Bari'], [null, 'Kyiv'], [null, 'Lima'], [null, 'Rome'], [1, 'Oslo'], [2, 'Oslo'],
      [3, null], [4, null], [5, null], [6, null], [7, null],
    ],
  );
  check(
    `
      SELECT id, city FROM sales AS s JOIN shops AS t ON s.shop <=> t.shop WHERE id > 3
      ORDER BY id, city
    `,
    [[4, 'Bari'], [4, 'Rome'], [5, 'Lima'], [6, 'Oslo']],
  );
  check(
    'SELECT id, city FROM sales AS s JOIN shops AS t ON s.amount * 2 > t.size ORDER BY id, city',
    [
      [1, 'Kyiv'], [1, 'Lima'], [2, 'Lima'], [4, 'Lima'], [5, 'Kyiv'], [5, 'Lima'], [6, 'Kyiv'],
      [6, 'Lima'], [7, 'Lima'],
    ],
  );
  check('SELECT id FROM sales AS s LEFT SEMI JOIN shops AS t ON s.shop = t.shop ORDER BY id', [
    [1], [2], [3], [4], [6],
  ]);
  check('SELECT id FROM sales AS s LEFT ANTI JOIN shops AS t ON s.shop = t.shop ORDER BY id', [
    [5], [7],
  ]);
  check(
    `
      SELECT a.id, b.id FROM sales AS a JOIN sales AS b ON a.item = b.item AND a.id < b.id
      ORDER BY 1, 2
    `,
    [[1, 3], [1, 5], [3, 5], [4, 7]],
  );
  check('SELECT id, x FROM sales JOIN (VALUES (2.5), (4)) AS t(x) ON price = x ORDER BY id', [
    [1, '2.5'], [3, '2.5'], [6, '4.0'],
  ]);
});

describe('JOIN USING and NATURAL', () => {
  check(
    'SELECT * FROM shops LEFT JOIN (SELECT id, shop FROM sales) USING (shop) ORDER BY city, id',
    [
      ['south', 'Bari', null, 3], ['south', 'Bari', null, 4], ['east', 'Kyiv', 5, null],
      [null, 'Lima', 1, null], ['north', 'Oslo', 10, 1], ['north', 'Oslo', 10, 2],
      ['north', 'Oslo', 10, 6], ['south', 'Rome', 20, 3], ['south', 'Rome', 20, 4],
    ],
  );
  check(
    `
      SELECT shop, id, city FROM sales FULL JOIN shops USING (shop) WHERE coalesce(id, 7) > 6
      ORDER BY city
    `,
    [['west', 7, null], ['east', null, 'Kyiv'], [null, null, 'Lima']],
  );
  check('SELECT * FROM (SELECT 1 AS a, 2 AS b) NATURAL JOIN (SELECT 1 AS a, 3 AS c)', [[1, 2, 3]]);
});

describe('JOIN several tables', () => {
  check('SELECT count(*) FROM sales, shops', [[35]]);
  check(
    `
      SELECT id, city, x FROM sales AS s, shops AS t, (SELECT 5 AS x) AS u WHERE s.shop = t.shop
      AND t.size = x * 2 ORDER BY id
    `,
    [[1, 'Oslo', 5], [2, 'Oslo', 5], [6, 'Oslo', 5]],
  );
  check(
    `
      SELECT t.city, sum(s.amount) FROM shops AS t LEFT JOIN sales AS s ON s.shop = t.shop
      GROUP BY t.city ORDER BY 1
    `,
    [['Bari', 2], ['Kyiv', null], ['Lima', null], ['Oslo', 7], ['Rome', 2]],
  );
  check(
    `
      SELECT a.id, c.city FROM sales AS a LEFT JOIN sales AS b ON b.id = a.id + 1
      LEFT JOIN shops AS c ON c.shop = b.shop AND c.size IS NOT NULL ORDER BY a.id
    `,
    [[1, 'Oslo'], [2, 'Rome'], [3, 'Rome'], [4, null], [5, 'Oslo'], [6, null], [7, null]],
  );
  check('SELECT count(*) FROM sales AS s JOIN shops AS t ON s.shop = t.shop WHERE false', [[0]]);
});
