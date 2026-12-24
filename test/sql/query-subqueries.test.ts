import { describe } from 'node:test';
import { check } from './sales.ts';

describe('subqueries: values', () => {
  check('SELECT id FROM sales WHERE amount = (SELECT max(amount) FROM sales)', [[5]]);
  check(
    `
      SELECT id, (SELECT sum(size) FROM shops AS t WHERE t.shop = s.shop) AS size FROM sales AS s
      ORDER BY id
    `,
    [[1, 10], [2, 10], [3, 20], [4, 20], [5, null], [6, 10], [7, null]],
  );
  check(
    `
      SELECT id, (SELECT count(*) FROM shops AS t WHERE t.shop = s.shop) AS n FROM sales AS s
      ORDER BY id
    `,
    [[1, 1], [2, 1], [3, 2], [4, 2], [5, 0], [6, 1], [7, 0]],
  );
  check(
    `
      SELECT id,
      (SELECT max(size) FROM shops AS t WHERE t.shop = s.shop AND t.size > s.id * 5) AS size
      FROM sales AS s ORDER BY id
    `,
    [[1, 10], [2, null], [3, 20], [4, null], [5, null], [6, null], [7, null]],
  );
  check(
    `
      SELECT id FROM sales AS s
      WHERE price >= (SELECT avg(price) FROM sales AS t WHERE t.item = s.item) ORDER BY id
    `,
    [[1], [2], [3], [4]],
  );
  check('SELECT (SELECT city FROM shops WHERE size > 100) AS city', [[null]]);
  check(
    `
      SELECT shop, count(*) FROM sales AS s GROUP BY shop
      HAVING count(*) >= (SELECT max(size) / 20 FROM shops) ORDER BY shop
    `,
    [[null, 1], ['north', 3], ['south', 2], ['west', 1]],
  );
});

describe('subqueries: EXISTS', () => {
  check(
    `
      SELECT id FROM sales AS s
      WHERE EXISTS (SELECT 1 FROM shops AS t WHERE t.shop = s.shop AND t.size > 10) ORDER BY id
    `,
    [[3], [4]],
  );
  check(
    `
      SELECT id FROM sales AS s WHERE NOT EXISTS (SELECT 1 FROM shops AS t WHERE t.shop = s.shop)
      ORDER BY id
    `,
    [[5], [7]],
  );
  check(
    `
      SELECT id, EXISTS (SELECT 1 FROM shops AS t WHERE t.size < s.id * 2) AS small
      FROM sales AS s ORDER BY id
    `,
    [[1, true], [2, true], [3, true], [4, true], [5, true], [6, true], [7, true]],
  );
  check(
    `
      SELECT id FROM sales AS s
      WHERE EXISTS (SELECT 1 FROM shops AS t WHERE t.shop = s.shop) OR id = 5 ORDER BY id
    `,
    [[1], [2], [3], [4], [5], [6]],
  );
  check('SELECT count(*) FROM sales WHERE EXISTS (SELECT 1 FROM shops WHERE size > 100)', [[0]]);
});

describe('subqueries: IN', () => {
  check('SELECT id FROM sales WHERE shop IN (SELECT shop FROM shops WHERE size > 5) ORDER BY id', [
    [1], [2], [3], [4], [6],
  ]);
  check('SELECT id FROM sales WHERE shop NOT IN (SELECT shop FROM shops) ORDER BY id', []);
  check(
    `
      SELECT id FROM sales WHERE shop NOT IN (SELECT shop FROM shops WHERE shop IS NOT NULL)
      ORDER BY id
    `,
    [[7]],
  );
  check(
    `
      SELECT id FROM sales WHERE (shop, amount) IN (SELECT shop, size / 10 + 2 FROM shops)
      ORDER BY id
    `,
    [[1], [6]],
  );
  check('SELECT id, amount IN (SELECT size FROM shops) AS found FROM sales ORDER BY id', [
    [1, false], [2, true], [3, false], [4, false], [5, true], [6, false], [7, true],
  ]);
  check(
    `
      SELECT id FROM sales AS s WHERE id IN (SELECT max(id) FROM sales AS t WHERE t.shop = s.shop)
      ORDER BY id
    `,
    [[4], [6], [7]],
  );
  check(
    `
      SELECT id FROM sales AS s
      WHERE amount NOT IN (SELECT size FROM shops AS t WHERE t.shop = s.shop) ORDER BY id
    `,
    [[1], [2], [5], [6], [7]],
  );
  check(
    'SELECT id FROM sales AS s WHERE NOT (shop IN (SELECT shop FROM shops) OR id = 7) ORDER BY id',
    [],
  );
});

describe('subqueries: nested', () => {
  check(
    `
      SELECT id FROM sales AS s
      WHERE EXISTS (SELECT 1 FROM shops AS t WHERE t.shop = s.shop
      AND t.size IN (SELECT max(size) FROM shops)) ORDER BY id
    `,
    [[3], [4]],
  );
  check(
    `
      SELECT CASE WHEN EXISTS (SELECT 1 FROM shops AS t
      WHERE t.shop = s.shop) THEN 'known' ELSE 'new' END AS k, count(*) FROM sales AS s GROUP BY k
      ORDER BY k
    `,
    [['known', 5], ['new', 2]],
  );
});

describe('subqueries: conditions beyond equal keys', () => {
  check(
    `
      SELECT city FROM shops AS t
      WHERE EXISTS (
        SELECT 1 FROM sales AS s
        WHERE if(s.amount = 1, false, element_at(array(10, 20), s.amount - 1) = t.size)
      ) ORDER BY city
    `,
    [['Oslo'], ['Rome']],
  );
  check(
    `
      SELECT city FROM shops AS t
      WHERE EXISTS (
        SELECT 1 FROM sales AS s WHERE t.size > 5 AND s.id = element_at(array(3), t.size - 9)
      ) ORDER BY city
    `,
    [['Oslo']],
  );
  check(
    `
      SELECT id, if(amount = 1, 0, element_at(array(10, 20, 30, 40), amount - 1)
      + (SELECT max(size) FROM shops AS t WHERE t.shop = s.shop)) AS size FROM sales AS s
      ORDER BY id
    `,
    [[1, 30], [2, 0], [3, null], [4, 30], [5, null], [6, 30], [7, 0]],
  );
  check(
    `
      SELECT id FROM sales AS s
      WHERE EXISTS (SELECT 1 FROM sales AS t WHERE t.item = s.item AND t.id > s.id + 1) ORDER BY id
    `,
    [[1], [3], [4]],
  );
  check(
    `
      SELECT id FROM sales AS s
      WHERE NOT EXISTS (SELECT 1 FROM sales AS t WHERE t.item = s.item AND t.amount <> s.amount)
      ORDER BY id
    `,
    [[2], [3], [6]],
  );
  check(
    `
      SELECT id FROM sales AS s LEFT SEMI JOIN sales AS t ON t.item = s.item AND t.id > s.id + 1
      ORDER BY id
    `,
    [[1], [3], [4]],
  );
  check(
    `
      SELECT id FROM sales AS s LEFT ANTI JOIN shops AS t ON t.size > s.id * 3 ORDER BY id
    `,
    [[7]],
  );
});

describe('subqueries: aggregates for every outer row', () => {
  check(
    `
      SELECT shop, (SELECT count(*) FROM sales AS s WHERE s.shop = t.shop HAVING count(*) <> 2) AS n
      FROM shops AS t ORDER BY city
    `,
    [['south', null], ['east', 0], [null, 0], ['north', 3], ['south', null]],
  );
  check(
    `
      SELECT city, (SELECT count(*) FROM sales AS s WHERE s.shop = t.shop HAVING count(*) < 1) AS n
      FROM shops AS t ORDER BY city
    `,
    [['Bari', null], ['Kyiv', 0], ['Lima', 0], ['Oslo', null], ['Rome', null]],
  );
  check(
    `
      SELECT city, (SELECT max(s.id) FROM sales AS s WHERE s.shop = t.shop AND t.size > 10) AS n
      FROM shops AS t ORDER BY city
    `,
    [['Bari', null], ['Kyiv', null], ['Lima', null], ['Oslo', null], ['Rome', 4]],
  );
  check(
    `
      SELECT city FROM shops AS t WHERE NOT EXISTS (
        SELECT max(s.id) FROM sales AS s WHERE s.shop = t.shop AND t.size > 10
      ) ORDER BY city
    `,
    [['Bari'], ['Kyiv'], ['Lima'], ['Oslo']],
  );
  check(
    `
      SELECT city FROM shops AS t WHERE EXISTS (SELECT max(id) FROM sales WHERE t.size > 5)
      ORDER BY city
    `,
    [['Oslo'], ['Rome']],
  );
  check(
    `
      SELECT city, (SELECT DISTINCT max(s.id) FROM sales AS s WHERE s.shop = t.shop) AS last
      FROM shops AS t ORDER BY city
    `,
    [['Bari', 4], ['Kyiv', null], ['Lima', null], ['Oslo', 6], ['Rome', 4]],
  );
  check(
    `
      SELECT city FROM shops AS t
      WHERE 4 IN (SELECT DISTINCT max(s.id) FROM sales AS s WHERE s.shop = t.shop) ORDER BY city
    `,
    [['Bari'], ['Rome']],
  );
});

describe('subqueries: WITH inside', () => {
  check(
    `
      SELECT city, (
        WITH own AS (SELECT * FROM sales AS s WHERE s.shop = t.shop)
        SELECT max(a.id) + count(*) FROM own AS a CROSS JOIN own AS b
      ) AS n FROM shops AS t ORDER BY city
    `,
    [['Bari', 8], ['Kyiv', null], ['Lima', null], ['Oslo', 15], ['Rome', 8]],
  );
  check(
    `
      SELECT city FROM shops AS t WHERE EXISTS (
        WITH own AS (SELECT id FROM sales AS s WHERE s.shop = t.shop) SELECT * FROM own WHERE id > 5
      ) ORDER BY city
    `,
    [['Oslo']],
  );
});
