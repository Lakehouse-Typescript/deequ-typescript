import { describe } from 'node:test';
import { check } from './sales.ts';

describe('window functions: rankings', () => {
  check(
    `
      SELECT id, row_number() OVER (PARTITION BY shop ORDER BY amount DESC, id) AS n FROM sales
      ORDER BY id
    `,
    [[1, 1], [2, 3], [3, 2], [4, 1], [5, 1], [6, 2], [7, 1]],
  );
  check(
    `
      SELECT id, rank() OVER w AS r, dense_rank() OVER w AS d, percent_rank()
      OVER w AS p, cume_dist() OVER w AS c FROM sales WINDOW w AS (ORDER BY amount) ORDER BY id
    `,
    [
      [1, 5, 4, 0.6666666666666666, 0.8571428571428571],
      [2, 2, 2, 0.16666666666666666, 0.42857142857142855], [3, 1, 1, 0, 0.14285714285714285],
      [4, 4, 3, 0.5, 0.5714285714285714], [5, 7, 5, 1, 1],
      [6, 5, 4, 0.6666666666666666, 0.8571428571428571],
      [7, 2, 2, 0.16666666666666666, 0.42857142857142855],
    ],
  );
  check('SELECT id, ntile(3) OVER (ORDER BY id) AS t FROM sales ORDER BY id', [
    [1, 1], [2, 1], [3, 1], [4, 2], [5, 2], [6, 3], [7, 3],
  ]);
  check(
    `
      SELECT id
      FROM (SELECT id, row_number() OVER (PARTITION BY shop ORDER BY id DESC) AS n FROM sales)
      WHERE n = 1 ORDER BY id
    `,
    [[4], [5], [6], [7]],
  );
});

describe('window functions: neighbours', () => {
  check(
    `
      SELECT id, lag(amount) OVER (ORDER BY id) AS a, lead(amount, 2, 0)
      OVER (ORDER BY id) AS b, lag(amount) IGNORE NULLS OVER (ORDER BY id) AS c FROM sales
      ORDER BY id
    `,
    [
      [1, null, null, null], [2, 3, 2, 3], [3, 1, 5, 1], [4, null, 3, 1], [5, 2, 1, 2],
      [6, 5, 0, 5], [7, 3, 0, 3],
    ],
  );
  check(
    `
      SELECT id, first_value(item) OVER w AS f, last_value(item) OVER w AS l, nth_value(item, 2)
      OVER w AS n FROM sales WINDOW w AS (PARTITION BY shop ORDER BY id) ORDER BY id
    `,
    [
      [1, 'tea', 'tea', null], [2, 'tea', 'milk', 'milk'], [3, 'tea', 'tea', null],
      [4, 'tea', 'jam', 'jam'], [5, 'tea', 'tea', null], [6, 'tea', null, 'milk'],
      [7, 'jam', 'jam', null],
    ],
  );
});

describe('window functions: frames', () => {
  check(
    `
      SELECT id, sum(amount) OVER (ORDER BY id) AS a, sum(amount)
      OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING) AS b, sum(amount)
      OVER (PARTITION BY shop) AS c FROM sales ORDER BY id
    `,
    [
      [1, 3, 4, 7], [2, 4, 4, 7], [3, 4, 3, 2], [4, 6, 7, 2], [5, 11, 10, 5], [6, 14, 9, 7],
      [7, 15, 4, 1],
    ],
  );
  check(
    `
      SELECT id, count(*) OVER (ORDER BY amount) AS a, count(*)
      OVER (ORDER BY amount RANGE BETWEEN 1 PRECEDING AND CURRENT ROW) AS b FROM sales ORDER BY id
    `,
    [[1, 6, 3], [2, 3, 2], [3, 1, 1], [4, 4, 3], [5, 7, 1], [6, 6, 3], [7, 3, 2]],
  );
  check(
    `
      SELECT id, count(*)
      OVER (ORDER BY day RANGE BETWEEN 1 PRECEDING AND 1 FOLLOWING) AS a, max(id)
      OVER (ORDER BY id ROWS BETWEEN 2 FOLLOWING AND 3 FOLLOWING) AS b FROM sales ORDER BY id
    `,
    [[1, 3, 4], [2, 3, 5], [3, 3, 6], [4, 2, 7], [5, 2, 7], [6, 1, null], [7, 1, null]],
  );
  check(
    `
      SELECT id, avg(cost) OVER (PARTITION BY shop ORDER BY id DESC ROWS UNBOUNDED PRECEDING) AS a
      FROM sales ORDER BY id
    `,
    [
      [1, '3.830000'], [2, '5.145000'], [3, '1.250000'], [4, null], [5, '1.100000'],
      [6, '9.990000'], [7, '0.850000'],
    ],
  );
  check(
    `
      SELECT id, count(*)
      OVER (ORDER BY CAST(day AS TIMESTAMP) RANGE BETWEEN INTERVAL 1 DAY PRECEDING
      AND CURRENT ROW) AS a FROM sales ORDER BY id
    `,
    [[1, 2], [2, 2], [3, 3], [4, 1], [5, 2], [6, 1], [7, 1]],
  );
  check(
    `
      SELECT id, stddev(amount) OVER (ORDER BY id) AS s, median(amount)
      OVER (PARTITION BY shop) AS m FROM sales ORDER BY id
    `,
    [
      [1, null, 3], [2, 1.4142135623730951, 3], [3, 1.4142135623730951, 2], [4, 1, 2],
      [5, 1.707825127659933, 5], [6, 1.4832396974191326, 3], [7, 1.51657508881031, 1],
    ],
  );
});

describe('window functions: over groups', () => {
  check(
    `
      SELECT shop, sum(amount) AS total, rank()
      OVER (ORDER BY sum(amount) DESC) AS r, count(*) / sum(count(*)) OVER () AS share FROM sales
      GROUP BY shop ORDER BY r, shop
    `,
    [
      ['north', 7, 1, 0.42857142857142855], [null, 5, 2, 0.14285714285714285],
      ['south', 2, 3, 0.2857142857142857], ['west', 1, 4, 0.14285714285714285],
    ],
  );
});

describe('window functions: frames at the limits', () => {
  check(
    `
      SELECT id, sum(amount) OVER rest AS s, max(item) OVER after AS m FROM sales
      WINDOW rest AS (ORDER BY id ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING),
        after AS (PARTITION BY shop ORDER BY id ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING)
      ORDER BY id
    `,
    [
      [1, 15, 'milk'],
      [2, 12, null],
      [3, 11, 'jam'],
      [4, 11, null],
      [5, 9, null],
      [6, 4, null],
      [7, 1, null],
    ],
  );
  check(
    `
      SELECT id, count(*) OVER rest AS n, count(cost) OVER after AS c FROM sales
      WINDOW rest AS (ORDER BY amount RANGE BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING),
        after AS (ORDER BY amount RANGE BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING)
      ORDER BY id
    `,
    [[1, 3, 1], [2, 6, 3], [3, 7, 6], [4, 4, 3], [5, 1, 0], [6, 3, 1], [7, 6, 3]],
  );
  check(
    `
      SELECT id, percentile(price, 0.5) OVER (ORDER BY id) AS p,
        percentile(amount, 0.5, id) OVER (ORDER BY id) AS w FROM sales ORDER BY id
    `,
    [[1, 2.5, 3], [2, 1.5, 1], [3, 2.5, 1], [4, 2.5, 2], [5, 2.5, 2.5], [6, 2.5, 3], [7, 2.5, 2]],
  );
  check(
    `
      SELECT size, count(*) OVER (
        ORDER BY CAST(size AS DECIMAL(38,18)) RANGE BETWEEN 5 PRECEDING AND 5 FOLLOWING
      ) AS n FROM shops ORDER BY size
    `,
    [[null, 1], [1, 2], [5, 3], [10, 2], [20, 1]],
  );
  check(
    `
      SELECT x, count(*) OVER (ORDER BY x RANGE BETWEEN 1 PRECEDING AND 1 FOLLOWING) AS n
      FROM VALUES (-2147483648), (1), (2), (3) AS t(x) ORDER BY x
    `,
    [[-2147483648, 0], [1, 2], [2, 3], [3, 2]],
  );
  check(
    `
      SELECT x, sum(x) OVER (ORDER BY x DESC RANGE BETWEEN 1 PRECEDING AND CURRENT ROW) AS s
      FROM VALUES (2147483647), (2147483646), (1) AS t(x) ORDER BY x
    `,
    [[1, 1], [2147483646, 2147483646], [2147483647, null]],
  );
});

describe('window functions: inside windows', () => {
  check(
    `
      SELECT id, max(row_number() OVER (ORDER BY id)) OVER (PARTITION BY shop) AS last,
        sum(lag(amount, 1, 0) OVER (ORDER BY id)) OVER (ORDER BY id) AS before
      FROM sales ORDER BY id
    `,
    [[1, 6, 0], [2, 6, 3], [3, 4, 4], [4, 4, 4], [5, 5, 6], [6, 6, 11], [7, 7, 14]],
  );
  check(
    `
      SELECT shop, max(sum(count(*)) OVER (ORDER BY shop)) OVER () AS n,
        rank() OVER (ORDER BY sum(max(id)) OVER (PARTITION BY shop IS NULL) DESC) AS r
      FROM sales GROUP BY shop ORDER BY shop
    `,
    [[null, 7, 4], ['north', 7, 1], ['south', 7, 1], ['west', 7, 1]],
  );
  check(
    `
      SELECT shop, row_number() OVER w AS n FROM sales GROUP BY shop
      WINDOW w AS (
        ORDER BY max(amount) > 9, min(amount) > 9, sum(id) > 99, min(id) > 9,
          transform(array(0), x -> x - max(id))
      ) ORDER BY n
    `,
    [['west', 1], ['north', 2], [null, 3], ['south', 4]],
  );
});

describe('window functions: names in subqueries', () => {
  check(
    `
      SELECT
        (SELECT sum(id) OVER w AS s FROM sales WINDOW w AS (ORDER BY id) ORDER BY s LIMIT 1) AS a,
        (SELECT sum(id) OVER w AS s FROM sales WINDOW w AS () ORDER BY s LIMIT 1) AS b
    `,
    [[1, 28]],
  );
});
