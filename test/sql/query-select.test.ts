import { describe } from 'node:test';
import { check } from './sales.ts';

describe('SELECT', () => {
  check(`SELECT 1 AS one, 'x' AS text`, [[1, 'x']]);
  check(
    'SELECT id, amount * 2 AS twice, twice + 1 AS more FROM sales WHERE amount > 2 ORDER BY id',
    [[1, 6, 7], [5, 10, 11], [6, 6, 7]],
  );
  check('SELECT s.*, id + 1 AS next FROM shops AS s JOIN sales USING (shop) WHERE id = 1', [
    ['north', 'Oslo', 10, 2],
  ]);
  check('SELECT x + y AS total FROM (VALUES (1, 2), (3, 4)) AS t(x, y)', [[3], [7]]);
  check('SELECT t.a, t.c FROM (SELECT 1 AS a, 2 AS b) AS t(a, c)', [[1, 2]]);
  check('SELECT count(*) FROM sales WHERE price = 0', [[2]]);
  check('SELECT DISTINCT shop FROM sales ORDER BY shop', [[null], ['north'], ['south'], ['west']]);
  check('SELECT DISTINCT price FROM sales ORDER BY price DESC', [[NaN], [4], [2.5], [0.5], [0]]);
  check(
    `
      SELECT DISTINCT shop, amount > 2 AS big FROM sales WHERE amount IS NOT NULL
      ORDER BY 1 NULLS LAST, big
    `,
    [['north', false], ['north', true], ['south', false], ['west', false], [null, true]],
  );
});

describe('ORDER BY and LIMIT', () => {
  check('SELECT id FROM sales ORDER BY amount DESC, id', [[5], [1], [6], [4], [2], [7], [3]]);
  check('SELECT id FROM sales ORDER BY amount DESC NULLS FIRST, -id', [
    [3], [5], [6], [1], [4], [7], [2],
  ]);
  check('SELECT id FROM sales ORDER BY shop NULLS LAST, price DESC, id LIMIT 3', [[6], [1], [2]]);
  check('SELECT id FROM sales ORDER BY day, id LIMIT 3 OFFSET 2', [[2], [3], [4]]);
  check('SELECT shop AS id, id AS n FROM sales ORDER BY id NULLS LAST, n LIMIT 2', [
    ['north', 1], ['north', 2],
  ]);
  check('SELECT amount, id FROM sales ORDER BY ALL LIMIT 3', [[null, 3], [1, 2], [1, 7]]);
  check('SELECT shop, count(*) FROM sales GROUP BY shop ORDER BY count(*) DESC, shop', [
    ['north', 3], ['south', 2], [null, 1], ['west', 1],
  ]);
  check('SELECT id FROM sales LIMIT 0', []);
});

describe('GROUP BY', () => {
  check('SELECT shop, count(*), sum(amount), avg(price) FROM sales GROUP BY shop ORDER BY shop', [
    [null, 1, 5, 0], ['north', 3, 7, 2.3333333333333335], ['south', 2, 2, NaN], ['west', 1, 1, 0],
  ]);
  check('SELECT price, count(*) FROM sales GROUP BY price ORDER BY price', [
    [0, 2], [0.5, 1], [2.5, 2], [4, 1], [NaN, 1],
  ]);
  check(
    'SELECT amount % 2 AS odd, count(*) AS n FROM sales GROUP BY odd HAVING n > 1 ORDER BY odd',
    [[1, 5]],
  );
  check('SELECT upper(shop), max(amount) + 1 FROM sales GROUP BY 1 ORDER BY 1', [
    [null, 6], ['NORTH', 4], ['SOUTH', 3], ['WEST', 2],
  ]);
  check('SELECT shop, item, sum(amount) FROM sales WHERE id < 5 GROUP BY ALL ORDER BY ALL', [
    ['north', 'milk', 1], ['north', 'tea', 3], ['south', 'jam', 2], ['south', 'tea', null],
  ]);
  check('SELECT amount + 1 + id FROM sales WHERE id < 3 GROUP BY amount + 1, id ORDER BY id', [
    [5], [4],
  ]);
  check('SELECT max(id) FROM sales WHERE id > 100', [[null]]);
  check('SELECT shop, max(id) FROM sales WHERE id > 100 GROUP BY shop', []);
  check('SELECT count(*) FROM sales HAVING count(*) > 100', []);
  check(
    'SELECT shop FROM sales GROUP BY shop HAVING min(amount) >= 1 AND count(*) > 1 ORDER BY shop',
    [['north'], ['south']],
  );
});

describe('grouping sets', () => {
  check(
    `
      SELECT shop, item, count(*), grouping(item), grouping_id() FROM sales WHERE id < 4
      GROUP BY ROLLUP (shop, item) ORDER BY 5, 1, 2
    `,
    [
      ['north', 'milk', 1, 0, 0], ['north', 'tea', 1, 0, 0], ['south', 'tea', 1, 0, 0],
      ['north', null, 2, 1, 1], ['south', null, 1, 1, 1], [null, null, 3, 1, 3],
    ],
  );
  check(
    `
      SELECT shop, amount, count(*) FROM sales WHERE id IN (1, 4) GROUP BY CUBE (shop, amount)
      ORDER BY 1, 2, 3
    `,
    [
      [null, null, 2], [null, 2, 1], [null, 3, 1], ['north', null, 1], ['north', 3, 1],
      ['south', null, 1], ['south', 2, 1],
    ],
  );
  check(
    `
      SELECT shop, item, sum(id) FROM sales WHERE id < 4
      GROUP BY GROUPING SETS ((shop), (item), ()) ORDER BY 1, 2, 3
    `,
    [
      [null, null, 6], [null, 'milk', 2], [null, 'tea', 4], ['north', null, 3], ['south', null, 3],
    ],
  );
  check(
    `
      SELECT shop, item, grouping_id(shop, item) AS gid, sum(id) FROM sales WHERE id < 3
      GROUP BY shop, ROLLUP (item) ORDER BY gid, item
    `,
    [['north', 'milk', 0, 2], ['north', 'tea', 0, 1], ['north', null, 1, 3]],
  );
  check('SELECT item, count(*) FROM sales WHERE id > 100 GROUP BY item WITH ROLLUP', []);
});

describe('set operations', () => {
  check('SELECT shop FROM sales UNION SELECT shop FROM shops ORDER BY shop', [
    [null], ['east'], ['north'], ['south'], ['west'],
  ]);
  check(
    `
      SELECT shop FROM sales WHERE id < 3 UNION ALL SELECT city FROM shops WHERE size > 5
      ORDER BY shop
    `,
    [['Oslo'], ['Rome'], ['north'], ['north']],
  );
  check('SELECT shop FROM sales EXCEPT SELECT shop FROM shops', [['west']]);
  check('SELECT shop FROM sales EXCEPT ALL SELECT shop FROM shops ORDER BY shop', [
    ['north'], ['north'], ['west'],
  ]);
  check('SELECT shop FROM sales INTERSECT SELECT shop FROM shops ORDER BY shop', [
    [null], ['north'], ['south'],
  ]);
  check('SELECT shop FROM shops INTERSECT ALL SELECT shop FROM sales ORDER BY shop', [
    [null], ['north'], ['south'], ['south'],
  ]);
  check('SELECT 1 AS x UNION SELECT 2.5 UNION SELECT NULL ORDER BY x', [[null], ['1.0'], ['2.5']]);
  check(
    'SELECT amount FROM sales UNION SELECT size FROM shops INTERSECT SELECT 10 ORDER BY amount',
    [[null], [1], [2], [3], [5], [10]],
  );
});

describe('WITH', () => {
  check(
    `
      WITH big AS (SELECT * FROM sales WHERE amount >= 3), n AS (SELECT count(*) AS c FROM big)
      SELECT id, c FROM big, n ORDER BY id
    `,
    [[1, 3], [5, 3], [6, 3]],
  );
  check('WITH sales AS (SELECT 7 AS id) SELECT id FROM sales', [[7]]);
  check(
    `
      WITH t(a, b) AS (SELECT shop, count(*) FROM sales GROUP BY shop) SELECT x.a, y.b FROM t AS x
      JOIN t AS y ON x.a = y.a ORDER BY x.a
    `,
    [['north', 3], ['south', 2], ['west', 1]],
  );
});

describe('conditions that guard others', () => {
  check(
    `
      SELECT id FROM sales WHERE amount > 1 AND element_at(array('a', 'b'), amount - 1) = 'a'
      ORDER BY id
    `,
    [[4]],
  );
  check(
    `
      SELECT id FROM sales WHERE id % 2 = 0 AND split_part('x,y', ',', id % 2 - 1) = 'y'
      ORDER BY id
    `,
    [[2], [4], [6]],
  );
  check(
    `
      SELECT amount, count(*) FROM sales GROUP BY amount
      HAVING amount > 1 AND element_at(array(10, 20, 30, 40), amount - 1) > 10 ORDER BY amount
    `,
    [[3, 2], [5, 1]],
  );
  check(
    `
      SELECT s.id, t.city FROM sales AS s JOIN shops AS t ON s.shop = t.shop
      WHERE t.size > 10 AND element_at(array(1, 3, 5), t.size - 19) = 1 ORDER BY id
    `,
    [[3, 'Rome'], [4, 'Rome']],
  );
  check(
    `
      SELECT id FROM sales WHERE amount > 1
      AND element_at(array(3, 20), amount - 1) IN (SELECT size FROM shops) ORDER BY id
    `,
    [[1], [6]],
  );
});

describe('long conditions keep their order', () => {
  check(
    `
      SELECT id FROM sales WHERE id < 7 AND amount IS NOT NULL AND amount > 1
        AND element_at(array('a', 'b', 'c', 'd'), amount - 1) >= 'b' AND id > 0 ORDER BY id
    `,
    [[1], [5], [6]],
  );
  check(
    `
      SELECT id FROM sales WHERE amount IS NULL OR amount = 1 OR id = 1
        OR element_at(array('a', 'b', 'c', 'd'), amount - 1) = 'a' OR id = 6 ORDER BY id
    `,
    [[1], [2], [3], [4], [6], [7]],
  );
});

describe('GROUP BY with sides in another order', () => {
  check(
    `
      SELECT amount + id AS a, id * amount AS b, count(*) FROM sales
      GROUP BY id + amount, amount * id ORDER BY b
    `,
    [[null, null, 1], [3, 2, 1], [4, 3, 1], [8, 7, 1], [6, 8, 1], [9, 18, 1], [10, 25, 1]],
  );
  check(
    `
      SELECT shop = 'north' OR id > 3 AS a, count(*) FROM sales
      GROUP BY 3 < id OR 'north' = shop ORDER BY 2
    `,
    [[false, 1], [true, 6]],
  );
});
