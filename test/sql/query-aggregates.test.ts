import { describe } from 'node:test';
import { check } from './sales.ts';

describe('aggregates: counts', () => {
  check(
    `
      SELECT count(*), count(amount), count(shop, amount), count(DISTINCT amount),
      count(DISTINCT shop, item) FROM sales
    `,
    [[7, 6, 5, 4, 5]],
  );
  check(
    `
      SELECT count_if(amount > 1), count(*) FILTER (WHERE shop = 'north'),
      sum(amount) FILTER (WHERE id > 100) FROM sales
    `,
    [[4, 3, null]],
  );
  check('SELECT approx_count_distinct(item), approx_count_distinct(price) FROM sales', [[3, 5]]);
});

describe('aggregates: sums and averages', () => {
  check(
    `
      SELECT sum(amount), avg(amount), sum(cost), avg(cost), sum(DISTINCT amount),
      avg(DISTINCT cost) FROM sales
    `,
    [[15, 2.5, '14.69', '2.448333', 11, '2.448333']],
  );
  check(
    'SELECT sum(price), avg(price), try_sum(amount), try_avg(amount) FROM sales WHERE id <> 4',
    [[9.5, 1.5833333333333333, 13, 2.6]],
  );
  check('SELECT sum(x), avg(x), try_sum(x) FROM (VALUES (9223372036854775807), (1)) AS t(x)', [
    [-9223372036854775808n, 4611686018427388000, null],
  ]);
  check(
    `
      SELECT sum(x), avg(x)
      FROM (SELECT CAST('99999999999999999999999999999999999999' AS DECIMAL(38, 0)) AS x
      FROM sales) AS t
    `,
    [[null, null]],
  );
  check('SELECT sum(x) FROM (VALUES (0.1D), (0.2D), (0.3D), (-0.6D)) AS t(x)', [
    [1.1102230246251565e-16],
  ]);
  check(`SELECT sum(shop), avg('3') FROM sales`, [[null, 3]]);
  check(
    `
      SELECT CAST(sum(x) AS STRING), CAST(avg(x) AS STRING)
      FROM (VALUES (INTERVAL '1' DAY), (INTERVAL '2' DAY)) AS t(x)
    `,
    [["INTERVAL '3' DAY", "INTERVAL '1 12:00:00' DAY TO SECOND"]],
  );
  check(
    `
      SELECT CAST(try_sum(x) AS STRING), CAST(avg(x) AS STRING)
      FROM (VALUES (INTERVAL 100000000 DAYS), (INTERVAL 100000002 DAYS)) AS t(x)
    `,
    [[null, "INTERVAL '100000001 00:00:00' DAY TO SECOND"]],
  );
});

describe('aggregates: extremes', () => {
  check('SELECT min(amount), max(item), min(price), max(price), max(day), max(cost) FROM sales', [
    [1, 'tea', -0, NaN, '2024-01-08', '9.99'],
  ]);
  check(
    `
      SELECT min_by(item, cost), max_by(id, amount), min_by(shop, id), max_by(id, id > 100)
      FROM sales
    `,
    [['milk', 5, 'north', 7]],
  );
  check(
    `
      SELECT first(item), last(item), first(shop, true), last(item) IGNORE NULLS, any_value(id)
      FROM (SELECT * FROM sales ORDER BY id DESC)
    `,
    [['jam', 'tea', 'west', 'tea', 7]],
  );
});

describe('aggregates: logic and bits', () => {
  check(
    `
      SELECT bool_and(amount > 0), every(amount > 1), bool_or(amount > 4), any(amount > 5),
      some(amount IS NULL) FROM sales
    `,
    [[true, false, true, false, true]],
  );
  check('SELECT bit_and(id), bit_or(id), bit_xor(id) FROM sales', [[0, 7, 0]]);
});

describe('aggregates: statistics', () => {
  check('SELECT regr_r2(5, id), regr_r2(id, 5), regr_r2(5, 5) FROM sales', [[1, null, null]]);
  for (const scale of ['1e100', '1e-100']) {
    check(
      `SELECT round(corr(x, y), 12), round(regr_r2(y, x), 12), corr(x, 0)
       FROM (VALUES (0D, 0D), (${scale}, -${scale})) AS t(x, y)`,
      [[-1, 1, null]],
    );
  }
  check('SELECT stddev(amount), stddev_pop(amount), variance(amount), var_pop(amount) FROM sales', [
    [1.51657508881031, 1.3844373104863459, 2.3, 1.9166666666666667],
  ]);
  check(
    `
      SELECT skewness(amount), kurtosis(amount), stddev(id), var_pop(id) FROM sales
      WHERE id IN (1, 2, 5, 6)
    `,
    [[0, -1, 2.3804761428476167, 4.25]],
  );
  check(
    `
      SELECT corr(id, amount), covar_pop(id, amount), covar_samp(id, amount), corr(id, 1)
      FROM sales
    `,
    [[0.02846320307425993, 0.08333333333333348, 0.10000000000000017, null]],
  );
  check(
    `
      SELECT regr_count(amount, id), regr_slope(amount, id), regr_intercept(amount, id),
      regr_r2(amount, id) FROM sales
    `,
    [[6, 0.018633540372670843, 2.422360248447205, 0.00081015392924656]],
  );
  check(
    `
      SELECT regr_avgx(amount, id), regr_avgy(amount, id), regr_sxx(amount, id),
      regr_sxy(amount, id), regr_syy(amount, id) FROM sales
    `,
    [[4.166666666666667, 2.5, 26.833333333333332, 0.5000000000000009, 11.5]],
  );
  check(
    'SELECT stddev(id), variance(id), covar_samp(id, id), stddev_pop(id) FROM sales WHERE id = 1',
    [[null, null, null, 0]],
  );
});

describe('aggregates: percentiles', () => {
  check(
    `
      SELECT percentile_approx(price, array(0, 0.5, 1)),
      approx_percentile(price, array(0, 0.5, 1), 4) FROM sales WHERE id IN (1, 4)
    `,
    [[[2.5, 2.5, NaN], [2.5, 2.5, NaN]]],
  );
  check(
    `
      SELECT percentile(amount, 0.3), percentile(amount, 0.5, id), median(amount), median(price)
      FROM sales
    `,
    [[1.5, 2, 2.5, 2.5]],
  );
  check(
    `
      SELECT percentile_cont(0.25) WITHIN GROUP (ORDER BY amount DESC),
      percentile_disc(0.5) WITHIN GROUP (ORDER BY amount) FROM sales
    `,
    [[3, 2]],
  );
  check(
    `
      SELECT percentile_approx(amount, 0.5), approx_percentile(cost, 0.9, 100),
      percentile_approx(day, 0) FROM sales
    `,
    [[2, '9.99', '2024-01-01']],
  );
  check(
    `
      SELECT percentile(amount, array(0, 1)), percentile_approx(id, array(0.5, 0.1)),
      percentile_approx(id, 0.5, 2) FROM sales
    `,
    [[[1, 5], [4, 1], 1]],
  );
});

describe('aggregates: collections', () => {
  check(
    `
      SELECT shop, collect_list(amount), size(collect_set(amount)) FROM sales GROUP BY shop
      ORDER BY shop
    `,
    [[null, [5], 1], ['north', [3, 1, 3], 2], ['south', [2], 1], ['west', [1], 1]],
  );
  check(
    `
      SELECT collect_list(id) FILTER (WHERE id > 5), array_agg(shop), size(collect_set(price))
      FROM sales
    `,
    [[[6, 7], ['north', 'north', 'south', 'south', 'north', 'west'], 5]],
  );
  check('SELECT mode(item), mode(shop) FROM sales', [['tea', 'north']]);
  check('SELECT mode(day), max(struct(amount, id)), count(DISTINCT struct(shop)) FROM sales', [
    ['2024-01-01', { amount: 5, id: 5 }, 4],
  ]);
});

describe('aggregates: no rows', () => {
  check(
    `
      SELECT count(id), sum(id), avg(id), min(id), first(id), collect_list(id), median(id),
      approx_count_distinct(id) FROM sales WHERE id > 100
    `,
    [[0, null, null, null, null, [], null, 0]],
  );
});

describe('count with a star among other arguments', () => {
  check(
    `
      SELECT count(*, amount) AS a, count(DISTINCT *) AS b, count(1, *) AS c FROM sales
    `,
    [[3, 3, 3]],
  );
});
