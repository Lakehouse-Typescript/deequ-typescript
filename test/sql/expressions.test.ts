import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Dataset } from '../../src/data/dataset.ts';
import { fails, gives } from './functions.ts';

describe('casts of texts', () => {
  gives({
    "cast(' 12.5 ' AS decimal(5,1))": '12.5',
    "cast('１２.５' AS decimal(5,1))": '12.5',
    "cast('٣४' AS decimal(5,1))": '34.0',
    "cast('１２' AS int)": null,
    "cast(concat(repeat(' ', 50000), '1', repeat(' ', 50000), 'x') AS double)": null,
    "cast(concat(repeat(' ', 50000), '1.5d', repeat(' ', 50000)) AS double)": '1.5',
    "cast('2024-01-05 10:00:00 Mars/Base' AS timestamp)": null,
    "cast('2024-01-05 10:00:00 Europe/Paris' AS timestamp)": '2024-01-05 09:00:00',
  });
});

describe('quotes in texts', () => {
  gives({
    "'O''Brien'": "O'Brien",
    "'O\\'Brien'": "O'Brien",
    '"say ""hi"" now"': 'say "hi" now',
    "''''": "'",
    "''": '',
    "'a' 'b'": 'ab',
  });
});

describe('LIKE', () => {
  gives({
    "'a-b.c' LIKE 'a-b.c'": 'true',
    "'a-b.c' LIKE 'a-b_c'": 'true',
    "'2024-01-05' LIKE '2024-__-%'": 'true',
    "'2024/01/05' LIKE '2024-__-%'": 'false',
    "'x-Y-z' ILIKE '%-y-_'": 'true',
    "'a-b' LIKE ANY ('_-c', '_-b')": 'true',
    "'(a|b)^[c]$' LIKE '(a|_)^[%]$'": 'true',
  });
});

describe('IN with rows', () => {
  gives({
    "(1, 'a') IN ((1, 'b'), (1, 'a'))": 'true',
    '(n, n) IN ((42, 42L), (1, 2))': ['true', 'false', 'false'],
    "(1, (2, 'x')) NOT IN ((1, (2, 'x')))": 'false',
    'struct(1 AS a) IN (struct(1 AS b))': 'true',
  });
  fails(['(1, 2) IN ((1, 2, 3))']);
});

describe('intervals times numbers', () => {
  gives({
    "INTERVAL 1 DAY * 2": "INTERVAL '2 00:00:00' DAY TO SECOND",
    "1.5 * INTERVAL '01:30' HOUR TO MINUTE": "INTERVAL '0 02:15:00' DAY TO SECOND",
    "INTERVAL 1 DAY / 7": "INTERVAL '0 03:25:42.857143' DAY TO SECOND",
    "INTERVAL 5 MONTHS * 2.5D": "INTERVAL '1-1' YEAR TO MONTH",
    "INTERVAL -5 MONTHS / 2": "INTERVAL '-0-3' YEAR TO MONTH",
    "INTERVAL '1-3' YEAR TO MONTH * '2'": "INTERVAL '2-6' YEAR TO MONTH",
    'make_interval(1, 1, 0, 3) * 1.5': '1 years 7 months 4 days 12 hours',
    'make_interval(1) / 0': null,
    'INTERVAL 1 DAY * NULL': null,
    'INTERVAL 1 DAY + NULL': null,
    'coalesce(NULL - INTERVAL 1 DAY, INTERVAL 2 DAYS)': "INTERVAL '2' DAY",
    "DATE '2024-01-31' + INTERVAL 1 MONTH * 2": '2024-03-31',
    "TIMESTAMP '2024-01-31 10:00:00' - INTERVAL 3 HOURS / 2": '2024-01-31 08:30:00',
    'day + n * INTERVAL 1 DAY': ['2024-04-11 00:00:00', '1969-12-24 00:00:00', null],
  });
  fails([
    'INTERVAL 1 DAY / 0',
    'INTERVAL 1 MONTH / 0.0',
    'INTERVAL 100000000 YEARS * 100',
    'INTERVAL 1 DAY * 1e300',
    '2 / INTERVAL 1 DAY',
    'INTERVAL 1 DAY * INTERVAL 1 DAY',
    'INTERVAL 1 DAY * true',
  ]);
});

describe('deep nesting', () => {
  const data = Dataset.fromRows([{ i: 1 }, { i: 2 }]);
  const valuesOf = async (sql: string) =>
    (await data.selectExpr(`${sql} AS x`).toRows()).map(({ x }) => x);

  it('is read in one go', async () => {
    let text = "'abc'";
    for (let depth = 0; depth < 40; depth++) {
      text = `substring(trim(overlay(${text}, 'a', 1)), 1)`;
    }
    assert.deepEqual(await valuesOf(text), ['abc', 'abc']);
  });

  it('computes branches that fail only for the rows that need them', async () => {
    const branches = Array.from({ length: 40 }, (_, n) => `CASE WHEN i = ${n + 2} THEN ${n} ELSE `);
    const guarded = "CASE WHEN i = 1 THEN -1 ELSE raise_error('reached') END";
    const sql = `${branches.join('')}${guarded}${' END'.repeat(40)}`;
    assert.deepEqual(await valuesOf(sql), [-1, 0]);
    await assert.rejects(valuesOf(sql.replace('i = 1 ', 'i = 9 ')), /reached/);
  });

  it('has an end', async () => {
    const message = 'The SQL is nested too deeply';
    for (const sql of [`${'('.repeat(1e5)}i${')'.repeat(1e5)}`, `i${' + i'.repeat(1e5)}`]) {
      await assert.rejects(valuesOf(sql), { code: 'INVALID_SQL', message });
    }
  });

  it('reports the first part of a condition that fails', async () => {
    await assert.rejects(valuesOf("raise_error('first') IS NULL AND i = 1"), /first/);
  });
});
