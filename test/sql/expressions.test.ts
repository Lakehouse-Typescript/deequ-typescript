import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Dataset } from '../../src/data/dataset.ts';
import { parseExpression } from '../../src/sql/parser.ts';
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

describe('integer comparisons with decimal literals', () => {
  const tiny = '0.00000000000000000000000000000000000001';
  gives({
    [`big > ${tiny}`]: ['true', 'false', null],
    [`${tiny} >= big`]: ['false', 'true', null],
    [`big < -${tiny}`]: ['false', 'true', null],
    [`-${tiny} <= big`]: ['true', 'false', null],
    [`big BETWEEN -${tiny} AND ${tiny}`]: ['false', 'false', null],
    'big <= 9007199254740992.9': ['false', 'true', null],
    'big >= -0.9': ['true', 'false', null],
    'big < 9223372036854775807.1': 'true',
    '-9223372036854775808.1 >= big': 'false',
  });
});

describe('intervals with different units', () => {
  gives({
    "TIMESTAMP '2024-01-05 03:00:00' - TIMESTAMP '2024-01-01' <= INTERVAL 5 DAYS": 'true',
    "TIMESTAMP '2024-01-05 03:00:00' - TIMESTAMP '2024-01-01' > INTERVAL 1 WEEK": 'false',
    "INTERVAL 1 DAY = INTERVAL 24 HOURS": 'true',
    "INTERVAL 1 YEAR BETWEEN INTERVAL 11 MONTHS AND INTERVAL 13 MONTHS": 'true',
    "INTERVAL 1 DAY + INTERVAL 2 HOURS": "INTERVAL '1 02' DAY TO HOUR",
    "INTERVAL 1 YEAR - INTERVAL 1 MONTH": "INTERVAL '0-11' YEAR TO MONTH",
    "typeof(array(INTERVAL 1 HOUR, INTERVAL 5 SECONDS))": 'array<interval hour to second>',
  });
  fails(['INTERVAL 1 DAY < INTERVAL 1 MONTH', 'INTERVAL 1 DAY + INTERVAL 1 MONTH']);
});

describe('intervals that are too long', () => {
  gives({
    'try_add(INTERVAL 106751990 DAYS, INTERVAL 5 DAYS)': null,
    'try_multiply(INTERVAL 1000 DAYS, 9999999999)': null,
    'try_divide(INTERVAL 1 DAY, 0)': null,
    "try_add(TIMESTAMP '2024-01-01', INTERVAL 106751990 DAYS)": null,
    "try_subtract(DATE '2024-01-06', INTERVAL 5 DAYS)": '2024-01-01',
  });
  fails([
    'INTERVAL 106751990 DAYS + INTERVAL 5 DAYS',
    'INTERVAL 1000 DAYS * 9999999999',
    'INTERVAL 1 DAY / 0',
    "TIMESTAMP '2024-01-01' + INTERVAL 106751990 DAYS",
    "DATE '2024-01-01' + INTERVAL 99999999 YEARS",
  ]);
});

describe('casts of intervals', () => {
  gives({
    "CAST(TIMESTAMP '2024-01-05 03:00:00' - TIMESTAMP '2024-01-01' AS BIGINT)": '356400',
    "CAST(DATE '2024-01-05' - DATE '2024-01-01' AS INT)": '4',
    'CAST(INTERVAL 1 YEAR 3 MONTHS AS INT)': '15',
    'CAST(INTERVAL 90 MINUTES AS TINYINT)': '90',
    'CAST(INTERVAL 200 MINUTES AS TINYINT)': null,
    'CAST(INTERVAL 1.25 SECONDS AS DECIMAL(5,1))': '1.3',
    'CAST(3 AS INTERVAL HOUR)': "INTERVAL '03' HOUR",
    'CAST(1.5 AS INTERVAL DAY TO MINUTE)': "INTERVAL '0 00:01' DAY TO MINUTE",
    "CAST('1 02:03' AS INTERVAL DAY TO MINUTE)": "INTERVAL '1 02:03' DAY TO MINUTE",
    "CAST(\"interval -'2-3' year to month\" AS INTERVAL YEAR TO MONTH)":
      "INTERVAL '-2-3' YEAR TO MONTH",
    "CAST('1 24:00' AS INTERVAL DAY TO MINUTE)": null,
    "CAST('3' AS INTERVAL YEAR TO MONTH)": null,
    "CAST(INTERVAL '1 02:03:04' DAY TO SECOND AS INTERVAL HOUR)": "INTERVAL '26' HOUR",
    "CAST(INTERVAL '2-3' YEAR TO MONTH AS INTERVAL YEAR)": "INTERVAL '2' YEAR",
  });
  fails([
    'CAST(1 AS INTERVAL)',
    'CAST(INTERVAL 1 DAY AS INTERVAL MONTH)',
    'CAST(INTERVAL 1 DAY AS DOUBLE)',
    'CAST(1 AS INTERVAL SECOND TO DAY)',
    'CAST(1 AS INTERVAL MONTH TO DAY)',
  ]);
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

it('parses wide function calls without treating argument count as nesting depth', () => {
  const expr = parseExpression(`array(${'1,'.repeat(200_000)}2)`);
  assert.equal(expr.kind, 'call');
  assert.equal(expr.args.length, 200_001);
  assert.deepEqual(expr.args[0], parseExpression('1'));
  assert.deepEqual(expr.args.at(-1), parseExpression('2'));
});
